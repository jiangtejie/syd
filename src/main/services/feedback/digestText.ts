/**
 * 日报文案渲染（纯函数，零 IO，可自检）。
 *
 * 为什么单独抽出来：日报是**唯一**每天主动出现在管理层眼前的东西，文案里的数字口径必须能单独验证 ——
 * 它错了没人会发现（不像看板点一下就能核对）。
 *
 * 版式约束：手机上要能一眼看完（≤ 20 行）；空的口径直接不出现，避免满屏 0。
 */

export interface DigestItem {
  group: string
  type: string
  title: string
  /** 已等待时长文案，如「2天3小时」 */
  waitText: string
}

export interface DigestData {
  /** 展示用日期，如 09-11 */
  dateLabel: string
  /** 昨日新增 */
  created: number
  /** 昨日人工确认解决 */
  resolved: number
  /** 昨日 AI 判定闭环（非人工确认，单独展示） */
  aiResolved: number
  /** 昨日客户静默自动归档（不算解决） */
  autoClosed: number
  /** 昨日超期/人工暂搁置（不算解决） */
  stalled: number
  /** 当前待处理（不含疑似） */
  open: number
  /** 无人应（客户在等，群里没人回过） */
  noReply: number
  /** 跟进中（有人回过、未闭环） */
  following: number
  /** 跟进超时 */
  overdue: number
  /** 疑似待确认 */
  doubt: number
  /** 积压最久的几条 */
  topBacklog: DigestItem[]
  /** 无人应清单 */
  waiting: DigestItem[]
}

/** 等待时长文案：2天3小时 / 5小时20分 / 18分钟 */
export function waitText(ms: number): string {
  const m = Math.max(0, Math.floor(ms / 60_000))
  if (m < 60) return `${m}分钟`
  const h = Math.floor(m / 60)
  if (h < 24) return m % 60 === 0 ? `${h}小时` : `${h}小时${m % 60}分`
  const d = Math.floor(h / 24)
  const rh = h % 24
  return rh === 0 ? `${d}天` : `${d}天${rh}小时`
}

function itemLine(n: number, it: DigestItem): string {
  return `${n}. [${it.group || '-'}] ${it.type}·${it.title}（等了 ${it.waitText}）`
}

export function renderDigest(d: DigestData): string {
  const out: string[] = [`📋 群问题日报 · ${d.dateLabel}`]

  const stats: string[] = [`新增 ${d.created}`, `已解决 ${d.resolved}`]
  if (d.aiResolved > 0) stats.push(`AI 判定 ${d.aiResolved}`)
  if (d.autoClosed > 0) stats.push(`自动归档 ${d.autoClosed}`)
  if (d.stalled > 0) stats.push(`已搁置 ${d.stalled}`)
  stats.push(`待处理 ${d.open}`)
  if (d.noReply > 0) stats.push(`其中无人应 ${d.noReply}`)
  if (d.following > 0) stats.push(`跟进中 ${d.following}`)
  if (d.overdue > 0) stats.push(`跟进超时 ${d.overdue}`)
  if (d.doubt > 0) stats.push(`疑似 ${d.doubt}`)
  out.push(stats.join(' · '))

  if (d.topBacklog.length > 0) {
    out.push('', '⏰ 积压最久')
    d.topBacklog.forEach((it, i) => out.push(itemLine(i + 1, it)))
  }

  if (d.waiting.length > 0) {
    out.push('', '🙋 无人应（客户在等）')
    d.waiting.forEach((it, i) => out.push(itemLine(i + 1, it)))
  }

  if (
    d.created + d.resolved + d.aiResolved + d.autoClosed + d.stalled + d.open + d.overdue === 0 &&
    d.topBacklog.length === 0 &&
    d.waiting.length === 0
  ) {
    out.push('', '今天没有待处理问题 ✓')
  }

  out.push('', '打开客服工作台查看详情')
  return out.join('\n')
}
