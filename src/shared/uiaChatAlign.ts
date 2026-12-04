/**
 * 图片消息定位的**纯逻辑**（对齐 / 滚动规划 / 候选排序），零依赖、可离线自检。
 *
 * 思路直接来自参考实现（wechatauto-replica/media.py）：
 *   1. 可视行与 DB 消息序列做滑窗对齐（文本行当锚点，至少 2 条才算数）；
 *   2. 目标不在可视区时，按"目标与窗口的行差"滚动，滚完重新对齐；
 *   3. 对不齐（纯图屏/锚点不够）才退回"目标下面压着几张更新的图"的计数法排定尝试顺序；
 *   4. 每一步都返回可执行的原因（align / scroll-limit / ...），不做"猜着点"。
 *
 * 放在 shared：主进程定位、自检脚本共用同一套判定。
 */

import type { UiaChatRow } from './uiaImageOpen'

export type AlignKind = 'text' | 'image'

export interface AlignMsg {
  /** DB 侧稳定 id（serverId 或 sortSeq:localId） */
  id: string
  kind: AlignKind
  /** 文本正文（图片为空） */
  text: string
  imageMd5?: string
  isSend?: boolean
}

export interface AlignRow {
  kind: AlignKind
  /** 可视行 Name（文本被微信截断；图片是"图片"） */
  text: string
  row: UiaChatRow
}

function normText(s: string | undefined | null): string {
  return (s || '')
    .replace(/[\u200b-\u200d\ufeff]/g, '')
    .replace(/\s+/g, '')
    .toLowerCase()
}

/** 可视行 → 参与对齐的行（系统提示、时间分隔不参与，和参考实现一致） */
export function toAlignRows(rows: UiaChatRow[] | null | undefined): AlignRow[] {
  const out: AlignRow[] = []
  for (const row of rows || []) {
    if (row.cls === 'mmui::ChatTextItemView') {
      out.push({ kind: 'text', text: row.name, row })
    } else if (
      row.cls === 'mmui::ChatImageItemView' ||
      (row.cls === 'mmui::ChatBubbleReferItemView' && row.name === '图片')
    ) {
      out.push({ kind: 'image', text: '图片', row })
    }
  }
  return out
}

/** 文本行与 DB 正文是否同一条：微信会截断，按前 10 字（去空白）比 */
function sameText(rowText: string, dbText: string): boolean {
  const a = normText(rowText)
  const b = normText(dbText)
  if (!a || !b) return false
  const n = Math.min(10, a.length, b.length)
  if (n < 3) return false
  return a.slice(0, n) === b.slice(0, n)
}

export interface AlignWindow {
  /** ui[0] 对应 db 里的下标 */
  offset: number
  /** 逐行种类吻合率 0..1 */
  score: number
  /** 文本锚点数 */
  anchors: number
  /** 并列最优的 offset（可视区只有几行时很常见） */
  ties: number[]
}

/**
 * 滑窗对齐：在 DB 序列里找一段与可视行序列最吻合的窗口。
 * 要求：种类吻合率 ≥ 0.7，且**至少 2 条文本锚点**（少于 2 条时宁可不算，
 * 否则"一张图 + 一句无关文字"就会被当成完美匹配）。
 */
export function alignWindow(ui: AlignRow[], db: AlignMsg[]): AlignWindow | null {
  const n = ui.length
  const m = db.length
  if (n === 0 || m < n) return null
  const textRows = ui.filter((r) => r.kind === 'text').length
  if (textRows < 2) return null

  let bestScore = -1
  let bestAnchors = -1
  const scored: Array<{ offset: number; score: number; anchors: number }> = []
  for (let o = 0; o <= m - n; o++) {
    let hit = 0
    let anchors = 0
    for (let i = 0; i < n; i++) {
      const a = ui[i]
      const b = db[o + i]
      if (a.kind !== b.kind) continue
      if (a.kind === 'text' && !sameText(a.text, b.text)) continue
      hit += 1
      if (a.kind === 'text') anchors += 1
    }
    const score = hit / n
    scored.push({ offset: o, score, anchors })
    if (score > bestScore || (score === bestScore && anchors > bestAnchors)) {
      bestScore = score
      bestAnchors = anchors
    }
  }
  if (bestScore < 0.7 || bestAnchors < 2) return null
  const ties = scored
    .filter((s) => Math.abs(s.score - bestScore) < 1e-9 && s.anchors === bestAnchors)
    .map((s) => s.offset)
  return { offset: ties[0], score: bestScore, anchors: bestAnchors, ties }
}

/**
 * 目标消息在可视行里的下标。
 * 并列最优的窗口只要都指向同一行就接受；指向不同行 → 认不出（返回 null），
 * 交给计数回退或报错，绝不"挑一个最像的"点下去。
 */
export function alignTargetRow(ui: AlignRow[], db: AlignMsg[], targetId: string): number | null {
  const w = alignWindow(ui, db)
  if (!w) return null
  const ti = db.findIndex((m) => m.id === targetId)
  if (ti < 0) return null
  const rows = new Set<number>()
  for (const o of w.ties.length > 0 ? w.ties : [w.offset]) {
    const idx = ti - o
    if (idx < 0 || idx >= ui.length) continue
    if (ui[idx].kind !== 'image') continue
    rows.add(idx)
  }
  return rows.size === 1 ? [...rows][0] : null
}

/**
 * 滚轮规划：deltaRows > 0 表示目标在可视窗口**之后（更新，下面）**，要往下滚。
 * 每格滚动行数由调用方实测反推（不同 DPI/窗口高度不预设常量）。
 */
export function planScroll(
  deltaRows: number,
  rowsPerNotch: number
): { sign: -1 | 1; notches: number } | null {
  if (!Number.isFinite(deltaRows) || deltaRows === 0) return null
  const per = Math.max(0.2, Number.isFinite(rowsPerNotch) ? rowsPerNotch : 1)
  const notches = Math.max(1, Math.min(12, Math.ceil(Math.abs(deltaRows) / per)))
  return { sign: deltaRows > 0 ? -1 : 1, notches }
}

/**
 * 计数回退：把可视图片按"最可能是目标"的顺序排列。
 * 会话按最新在底部渲染，目标 = 从底部往上数第 nNewer+1 张；先试它，再试邻近的。
 * 计数越界（目标不在可视区）返回空数组——不猜。
 */
export function orderCandidates<T>(items: T[], nNewer: number): T[] {
  const n = items.length
  if (n === 0) return []
  const idx = n - 1 - Math.max(0, Math.floor(nNewer || 0))
  if (idx < 0 || idx >= n) return []
  // 先试最可能的那张，其余按可视顺序（自旧到新）——与参考实现的 _order_bubbles 一致
  return [items[idx], ...items.filter((_, i) => i !== idx)]
}
