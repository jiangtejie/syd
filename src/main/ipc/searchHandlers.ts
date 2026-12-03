import { ipcMain } from 'electron'
import { getDb } from '../db/database'
import { indexStats, pendingReplies, searchMessages } from '../db/searchStore'
import { ensureSearchIndex, rebuildSearchIndex, searchStatus } from '../services/search/indexer'
import { fail } from './_util'

/**
 * 历史消息检索 IPC（对话页搜索框用；助手工具走同一条 searchMessages）。
 *
 * 为什么单独开命名空间：`cs:wx:*` 是「读微信库」的语义（每次都要开加密库），
 * 检索读的是本地索引，不需要密钥；混在一起会让排障时分不清「打不开库」和「索引为空」。
 */
export function registerSearchHandlers(): void {
  ipcMain.handle(
    'cs:search:messages',
    (
      _e,
      wxid: string,
      query: string,
      opts?: { sessionId?: string; days?: number; limit?: number }
    ) => {
      try {
        const q = String(query ?? '').trim()
        if (!q) return { ok: true as const, hits: [] }
        const days = Math.min(Math.max(Math.floor(Number(opts?.days) || 30), 1), 365)
        const limit = Math.min(Math.max(Math.floor(Number(opts?.limit) || 20), 1), 50)
        return searchMessages(getDb(), String(wxid ?? ''), {
          query: q,
          sessionId: opts?.sessionId ? String(opts.sessionId) : undefined,
          sinceMs: Date.now() - days * 86_400_000,
          limit
        })
      } catch (err) {
        return fail(err, '检索失败')
      }
    }
  )

  ipcMain.handle(
    'cs:search:pending',
    (_e, wxid: string, opts?: { days?: number; limit?: number }) => {
      try {
        const id = String(wxid ?? '')
        const days = Math.min(Math.max(Math.floor(Number(opts?.days) || 7), 1), 90)
        const limit = Math.min(Math.max(Math.floor(Number(opts?.limit) || 50), 1), 100)
        const pending = pendingReplies(getDb(), id, {
          sinceMs: Date.now() - days * 86_400_000,
          limit
        })
        // 索引为空时前端要能区分「真没人找我」与「索引还没建好」，回落成未读口径
        return { ok: true as const, pending, indexReady: indexStats(getDb(), id).messages > 0 }
      } catch (err) {
        return fail(err, '读取待回复失败')
      }
    }
  )

  ipcMain.handle('cs:search:ensure', (_e, wxid: string) => {
    try {
      ensureSearchIndex(String(wxid ?? ''))
      return { ok: true as const }
    } catch (err) {
      return fail(err, '启动索引失败')
    }
  })

  ipcMain.handle('cs:search:status', (_e, wxid: string) => {
    try {
      return { ok: true as const, status: searchStatus(String(wxid ?? '')) }
    } catch (err) {
      return fail(err, '读取索引状态失败')
    }
  })

  ipcMain.handle('cs:search:rebuild', (_e, wxid: string) => {
    try {
      const r = rebuildSearchIndex(String(wxid ?? ''))
      return { ok: true as const, removed: r.removed }
    } catch (err) {
      return fail(err, '重建索引失败')
    }
  })
}
