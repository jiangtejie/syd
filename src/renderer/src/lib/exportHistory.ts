/**
 * 导出历史（仅本机 localStorage，最多 8 条）。
 *
 * 为什么存在：导出完成后页面只显示"这次"的结果，切走再回来就什么都不剩；
 * 用户经常需要"上次导到哪了、导了哪些会话"。这里只记结果摘要，不记内容。
 */
export interface ExportHistoryEntry {
  at: number
  files: number
  messages: number
  format: string
  folder: string
}

const KEY = 'cs.export.history'
const MAX = 8

export function readExportHistory(): ExportHistoryEntry[] {
  try {
    const raw = localStorage.getItem(KEY)
    if (!raw) return []
    const arr = JSON.parse(raw)
    if (!Array.isArray(arr)) return []
    return arr
      .filter((e) => e && typeof e.at === 'number' && typeof e.folder === 'string')
      .slice(0, MAX) as ExportHistoryEntry[]
  } catch {
    return []
  }
}

export function pushExportHistory(entry: ExportHistoryEntry): ExportHistoryEntry[] {
  const next = [entry, ...readExportHistory()].slice(0, MAX)
  try {
    localStorage.setItem(KEY, JSON.stringify(next))
  } catch {
    /* 隐私模式/配额满：本次不记，不影响导出本身 */
  }
  return next
}
