import type { ChatMessage } from '../../../shared/types'

/**
 * 发送后的本地乐观行与真实消息的合并（纯函数，可离线自检）。
 *
 * 为什么单独一层：文本发送成功会先在消息列表里追加一条 serverId 为 local-* 的占位行，
 * 1.6 秒后再用「增量拉取」把真实消息并进来。两边的 identity 天然不同（local-* vs 真实
 * serverId），纯追加会让同一条消息**显示两遍**；而只有占位行、没有真实历史时水位又算不出来，
 * 占位行会永远留着。这两件事都不该散在 store 的副作用里，抽出来才好钉住。
 */

/** 本地乐观行的 serverId 前缀（主进程不会产生这种 id） */
export const LOCAL_ID_PREFIX = 'local-'

export function isLocalOptimistic(m: { serverId?: string | null }): boolean {
  return typeof m.serverId === 'string' && m.serverId.startsWith(LOCAL_ID_PREFIX)
}

/** 微信系统消息（撤回/入群/时间提示等）：localType 10000，正文是灰色提示行 */
export function isSystemNotice(m: ChatMessage): boolean {
  if (m.localType === 10000) return true
  return /撤回了一条消息$/.test((m.parsedContent || m.rawContent || '').trim())
}

/**
 * 撤回：微信客户端的行为是「气泡消失，只留一行系统提示」。
 *
 * 消息表是追加式的：撤回后原消息行可能被删、也可能还在。两种情况下界面都必须只显示提示，
 * 否则用户会同时看到"被撤回的那条"和"你撤回了一条消息"——撤回等于没撤回。
 *
 * 规则：找到提示之前最近的一条同侧消息（自己撤回 → 上一条我方；对方撤回 → 上一条该发送人），
 * 从列表里摘掉。只摘一条，且跳过系统行，避免误伤更早的历史消息。
 */
export function applyRecallNotices(messages: ChatMessage[]): ChatMessage[] {
  const list = messages || []
  const drop = new Set<number>()
  for (let i = 0; i < list.length; i++) {
    const m = list[i]
    const text = (m.parsedContent || m.rawContent || '').trim()
    if (!/撤回了一条消息/.test(text)) continue
    // "你撤回了一条消息" = 自己撤回；"「昵称」撤回了一条消息" = 对方撤回
    const own = text.startsWith('你')
    for (let j = i - 1; j >= 0; j--) {
      if (drop.has(j)) continue
      const prev = list[j]
      if (isSystemNotice(prev)) continue
      if (own ? !prev.isSend : prev.isSend) continue
      if (
        !own &&
        m.senderUsername &&
        prev.senderUsername &&
        prev.senderUsername !== m.senderUsername
      ) {
        continue
      }
      drop.add(j)
      break
    }
  }
  if (drop.size === 0) return list
  return list.filter((_, i) => !drop.has(i))
}

/** 归一化：去空白与零宽，只比前 80 字（与主进程 textMatchesSent 同口径） */
export function normalizeForMatch(text: string | undefined | null): string {
  return (text || '')
    .replace(/[\u200b-\u200d\ufeff]/g, '')
    .replace(/\s+/g, '')
    .slice(0, 80)
}

/** 两条「我方消息」是不是同一句（双向包含，容忍微信截断/换行差异） */
export function sameSentText(a: string | undefined | null, b: string | undefined | null): boolean {
  const x = normalizeForMatch(a)
  const y = normalizeForMatch(b)
  if (!x || !y) return false
  return x === y || x.includes(y) || y.includes(x)
}

export interface MergeResult {
  messages: ChatMessage[]
  /** 被真实消息顶掉的本地占位行数 */
  droppedOptimistic: number
  /** 实际追加的真实消息数 */
  appended: number
}

/**
 * 把增量拉到的真实消息并进当前列表。
 *
 * - 真实消息按 identity（serverId，退化为 localId）去重，重复拉取不会长出第二行；
 * - 本地占位行在「对应真实消息到达」后摘掉——只认**我方且文本对得上**的真行，
 *   对方消息再多也不会把占位行顶掉（那是没发出去的情况，要让用户看见）。
 */
export function mergeIncoming(existing: ChatMessage[], incoming: ChatMessage[]): MergeResult {
  const have = new Set(existing.map((m) => m.serverId || `l:${m.localId}`))
  const fresh = (incoming || []).filter((m) => !have.has(m.serverId || `l:${m.localId}`))

  let droppedOptimistic = 0
  const kept: ChatMessage[] = []
  for (const m of existing) {
    if (!isLocalOptimistic(m)) {
      kept.push(m)
      continue
    }
    const text = m.parsedContent || m.rawContent || ''
    const replaced = fresh.some(
      (f) => f.isSend === true && sameSentText(f.parsedContent || f.rawContent || '', text)
    )
    if (replaced) {
      droppedOptimistic += 1
      continue
    }
    kept.push(m)
  }

  return {
    messages: applyRecallNotices([...kept, ...fresh]),
    droppedOptimistic,
    appended: fresh.length
  }
}
