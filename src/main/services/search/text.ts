import type { ChatMessage } from '../../../shared/types'

/**
 * 消息 → 可检索正文（纯函数，零依赖，可离线自检）。
 *
 * 规则：
 * - 返回 `null` = 这条消息不进索引；
 * - 返回 `''` = 进索引但**没有可检索正文**（图片/视频/表情/未转写语音等）：
 *   这些行必须留下，因为「待回复」要看每个会话**最后一条消息**是谁发的——
 *   只索引文本的话，客户发图、我方只回图，队列会永远显示「客户在等」；
 * - 系统消息（10000/10002）是噪音，跳过；
 * - 语音只索引**转写文本**（`[语音] 8″ 文本` 里的正文）：没转写就是空正文；
 * - 图片/视频/表情/文件等占位保留占位后的补充文本（如文件名），纯占位为空正文；
 * - sort_seq 缺失（0）的行不进索引：游标与去重都依赖它单调。
 */
export function indexableText(m: ChatMessage): string | null {
  if (m.localType === 10000 || m.localType === 10002) return null
  if (!(Number(m.sortSeq) > 0)) return null
  const raw = (m.parsedContent ?? '').trim()
  if (!raw) return ''
  if (m.localType === 34) {
    const mm = /^\[语音\](?:\s*[\d.]+\s*″)?\s*([\s\S]*)$/.exec(raw)
    const text = (mm?.[1] ?? '').trim()
    return text ? text.slice(0, 2000) : ''
  }
  if (raw.startsWith('[')) {
    const rest = raw.replace(/^\[[^\]]+\]\s*/, '').trim()
    return rest ? rest.slice(0, 2000) : ''
  }
  return raw.slice(0, 2000)
}
