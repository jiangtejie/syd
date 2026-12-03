/**
 * 摘要时间窗（纯函数，可离线自检）。
 *
 * 为什么单独成文件：`today` / `yesterday` / `YYYY-MM-DD` 三种写法的边界（本地时区、
 * 昨天到今天 00:00 的结束点）最容易写错一毫秒，而错了的表现只是「少算/多算几小时」，
 * 没人会立刻发现。自检用固定 now 钉住边界。
 */

export interface DigestWindow {
  sinceMs: number
  untilMs: number
  label: string
  ok: boolean
  error?: string
}

const DAY = 86_400_000

function startOfLocalDay(ms: number): number {
  const d = new Date(ms)
  d.setHours(0, 0, 0, 0)
  return d.getTime()
}

/** 'YYYY-MM-DD' → 本地当天 00:00；格式/日期非法返回 null */
export function parseLocalDate(text: string): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text.trim())
  if (!m) return null
  const y = Number(m[1])
  const mo = Number(m[2])
  const d = Number(m[3])
  const dt = new Date(y, mo - 1, d, 0, 0, 0, 0)
  if (dt.getFullYear() !== y || dt.getMonth() !== mo - 1 || dt.getDate() !== d) return null
  return dt.getTime()
}

/**
 * @param days 优先于 date：>0 表示「最近 N 天（含今天，按 24h 回溯）」
 * @param date 'today' | 'yesterday' | 'YYYY-MM-DD'；空等价 today
 */
export function resolveDigestWindow(opts: {
  date?: string
  days?: number
  now?: number
}): DigestWindow {
  const now = opts.now ?? Date.now()
  const days = Number(opts.days)
  if (Number.isFinite(days) && days > 0) {
    const n = Math.min(Math.floor(days), 90)
    return { sinceMs: now - n * DAY, untilMs: now, label: `最近 ${n} 天`, ok: true }
  }
  const raw = (opts.date ?? '').trim().toLowerCase()
  if (!raw || raw === 'today' || raw === '今天') {
    return { sinceMs: startOfLocalDay(now), untilMs: now, label: '今天', ok: true }
  }
  if (raw === 'yesterday' || raw === '昨天') {
    const todayStart = startOfLocalDay(now)
    return { sinceMs: todayStart - DAY, untilMs: todayStart - 1, label: '昨天', ok: true }
  }
  const start = parseLocalDate(raw)
  if (start === null) {
    return {
      sinceMs: startOfLocalDay(now),
      untilMs: now,
      label: '今天',
      ok: false,
      error: `无法识别的时间「${opts.date}」：用 today / yesterday / YYYY-MM-DD，或传 days`
    }
  }
  return { sinceMs: start, untilMs: start + DAY - 1, label: raw, ok: true }
}
