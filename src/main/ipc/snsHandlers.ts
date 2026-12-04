import { ipcMain } from 'electron'
import type { SnsTimelineQuery } from '../../shared/sns'
import { getSnsStatus, listSnsMoments } from '../services/wechat/snsService'
import { getSnsMedia } from '../services/wechat/snsMedia'
import { analyzeSnsMoments } from '../services/wechat/snsAnalyze'

/** 朋友圈只读 IPC：不写库、不发微信消息 */
export function registerSnsHandlers(): void {
  ipcMain.handle('cs:sns:timeline', (_e, wxid: string, query?: SnsTimelineQuery) =>
    listSnsMoments(String(wxid || ''), query ?? {})
  )
  ipcMain.handle('cs:sns:status', (_e, wxid: string) => getSnsStatus(String(wxid || '')))
  ipcMain.handle('cs:sns:media', (_e, wxid: string, url: string, key?: string) =>
    getSnsMedia(String(wxid || ''), String(url || ''), key)
  )
  ipcMain.handle('cs:sns:analyze', (_e, wxid: string, username: string, limit?: number) =>
    analyzeSnsMoments(String(wxid || ''), String(username || ''), Number(limit) || 20)
  )
}
