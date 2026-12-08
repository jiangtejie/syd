import { ipcMain } from 'electron'
import * as wxService from '../services/wechat/wxService'
import { startWatch, watchState } from '../services/wechat/watchService'
import { ensure as ensureIssueScheduler } from '../services/feedback/scheduler'
import { ensureSearchIndex } from '../services/search/indexer'
import { getKeyStatus } from '../services/keyStoreService'
import { deriveImageKeys } from '../services/media/imageKeys'
import {
  cachedUiaCapability,
  ensureUiaCapability,
  probeUiaCapability
} from '../services/wechat/uiaCapability'
import type { MessageCursor } from '../../shared/types'

export function registerWechatHandlers(): void {
  ipcMain.handle('cs:wx:connect', (_e, wxid: string) => {
    const r = wxService.connect(wxid)
    if (r.ok) {
      ensureIssueScheduler(wxid)
      ensureSearchIndex(wxid)
      // UIA 能力探测：身份没变就什么都不做（不写内存）；微信升级后自动重测一次
      void ensureUiaCapability()
    }
    return r
  })

  ipcMain.handle('cs:wx:getSessions', (_e, wxid: string) => wxService.getSessions(wxid))

  ipcMain.handle(
    'cs:wx:getMessages',
    (_e, wxid: string, sessionId: string, limit?: number, before?: MessageCursor) =>
      wxService.getMessages(wxid, sessionId, limit ?? 50, before)
  )

  ipcMain.handle(
    'cs:wx:getMessagesSince',
    (_e, wxid: string, sessionId: string, sinceSortSeq: number) =>
      wxService.getMessagesSince(wxid, sessionId, sinceSortSeq)
  )

  ipcMain.handle('cs:wx:getRedEnvelopeStatuses', (_e, wxid: string, sessionId: string) =>
    wxService.getRedEnvelopeStatuses(wxid, sessionId)
  )

  ipcMain.handle('cs:wx:getAvatar', (_e, wxid: string, username: string, localOnly?: boolean) =>
    wxService.getAvatarForUser(wxid, username, localOnly === true)
  )

  // 批量解析联系人展示名(备注>昵称>alias)，供「跟进人」等按 username 落库的数据回显；库不可读时返回空表
  ipcMain.handle('cs:wx:contactNames', (_e, wxid: string, usernames: string[]) =>
    wxService.getContactNames(wxid, usernames ?? [])
  )

  /** 监控状态：标题栏状态灯读它（10s 轮询，不推送） */
  ipcMain.handle('cs:wx:watchState', () => watchState())

  ipcMain.handle('cs:wx:startWatch', (_e, wxid: string) => {
    const r = startWatch(wxid)
    if (r.ok) {
      ensureIssueScheduler(wxid)
      ensureSearchIndex(wxid)
    }
    return r
  })

  /**
   * 图片密钥：从账号目录的 *_t.dat 模板本地推导 XOR，并用模板探测段校验 AES。
   * 不需要任何原生依赖（不读内存、不调 DLL）；失败信息直接给「为什么推不出来」。
   */
  ipcMain.handle('cs:wx:deriveImageKeys', (_e, wxid: string, knownAesKey?: string) => {
    if (!wxid) return { ok: false as const, error: '缺少账号' }
    const info = getKeyStatus(wxid)
    const accountDir = info.dbPath ?? ''
    if (!accountDir) {
      return { ok: false as const, error: '还没导入微信密钥/数据目录，无法定位账号目录' }
    }
    try {
      return deriveImageKeys(accountDir, knownAesKey)
    } catch (e) {
      return { ok: false as const, error: e instanceof Error ? e.message : '推导失败' }
    }
  })

  /** UIA 能力：读缓存结论（不碰微信进程） */
  ipcMain.handle('cs:wx:uiaState', () => ({ ok: true as const, capability: cachedUiaCapability() }))

  /** UIA 能力：手动重新探测（写 1 字节后立刻回滚） */
  ipcMain.handle('cs:wx:uiaProbe', async (_e, force?: boolean) =>
    probeUiaCapability(force === true)
  )

  ipcMain.handle('cs:wx:opsStats', (_e, wxid: string, rangeDays?: number) =>
    wxService.getOpsStats(wxid, rangeDays ?? 7)
  )
}
