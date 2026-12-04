import { getConfig, getConfigBoolean, setConfig } from '../../db/repos/config'
import { listIssues } from '../../db/repos/issueRepo'
import { getFeishuNotifyConfig, sendDigestText } from '../lark/notify'
import { waitText, renderDigest, type DigestData, type DigestItem } from './digestText'
import { startOfDay } from '../../../shared/monitorMetrics'
import { createLogger } from '../logging'
import type { FeedbackIssue } from '../../../shared/types'

const digestLog = createLogger('issue')

/**
 * 每日日报：把「昨天发生了什么 + 现在卡在哪」推到飞书群，让不在电脑前的人也能看到。
 *
 * 三个设计取舍：
 * 1. **不受告警开关影响**：日报有自己的开关（有人只想要日报、不要实时告警），但共用接收目标与日限额；
 * 2. **幂等按天**：`lark.digest.lastDate` 记住已发日期，重启/多轮 tick 都不会重复发；
 * 3. **空也发**：没有待办也发一句「今天没有待处理问题 ✓」—— 定时任务静默死掉是最难发现的事故。
 */

export const CFG_DIGEST_ENABLED = 'lark.digest.enabled'
export const CFG_DIGEST_TIME = 'lark.digest.time'
export const CFG_DIGEST_LAST_DATE = 'lark.digest.lastDate'

const DEFAULT_TIME = '09:00'
/** 日报里最多列几条（手机上要一眼看完） */
const TOP_N = 3

export interface DigestConfig {
  enabled: boolean
  /** HH:mm */
  time: string
  /** 上次成功发送的日期（YYYY-MM-DD） */
  lastDate: string
  /** 接收目标数（复用飞书通知的目标；为 0 时发不出去） */
  targets: number
}

export function digestTimeValid(t: string): boolean {
  return /^([01]\d|2[0-3]):[0-5]\d$/.test((t || '').trim())
}

export function getDigestConfig(): DigestConfig {
  const time = (getConfig(CFG_DIGEST_TIME) ?? '').trim() || DEFAULT_TIME
  return {
    enabled: getConfigBoolean(CFG_DIGEST_ENABLED, false),
    time: digestTimeValid(time) ? time : DEFAULT_TIME,
    lastDate: (getConfig(CFG_DIGEST_LAST_DATE) ?? '').trim(),
    targets: getFeishuNotifyConfig().targets.length
  }
}

export function setDigestConfig(patch: { enabled?: boolean; time?: string }): {
  ok: boolean
  error?: string
  config: DigestConfig
} {
  if (patch.time !== undefined) {
    const t = (patch.time || '').trim()
    if (!digestTimeValid(t))
      return { ok: false, error: '时间格式应为 HH:mm（如 09:00）', config: getDigestConfig() }
    setConfig(CFG_DIGEST_TIME, t)
  }
  if (patch.enabled !== undefined) setConfig(CFG_DIGEST_ENABLED, patch.enabled ? '1' : '0')
  return { ok: true, config: getDigestConfig() }
}

function dateKey(ts: number): string {
  const d = new Date(ts)
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

function label(ts: number): string {
  const d = new Date(ts)
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

function toItem(i: FeedbackIssue, now: number): DigestItem {
  return {
    group: i.groupName || i.groupUsername,
    type: i.type,
    title: (i.title ?? '').slice(0, 30),
    waitText: waitText(now - i.occurAt)
  }
}

/** 汇总成日报数据（纯读库，不发消息；预览与定时发送共用同一份口径） */
export function collectDigestData(wxid: string, now = Date.now()): DigestData {
  const issues = listIssues(wxid)
  const today0 = startOfDay(now)
  const yStart = today0 - 86_400_000

  const created = issues.filter((i) => i.createdAt >= yStart && i.createdAt < today0).length
  const closedInWindow = issues.filter(
    (i) => !!i.resolvedAt && i.resolvedAt >= yStart && i.resolvedAt < today0
  )
  /** close_kind 缺失的老数据按状态/auto_done 回退，保证口径不因迁移未跑而失真 */
  const kindOf = (i: (typeof issues)[number]): string | undefined =>
    i.closeKind ??
    (i.status === 'done'
      ? i.autoDone
        ? 'auto_legacy'
        : 'manual'
      : i.status === 'stalled'
        ? 'auto_stalled'
        : undefined)
  const countKind = (kinds: string[]): number =>
    closedInWindow.filter((i) => {
      const k = kindOf(i)
      return !!k && kinds.includes(k)
    }).length
  // 「已解决」只算人工确认；AI 判定、静默归档、搁置各自单列（客户沉默/超时 != 解决）
  const resolved = countKind(['manual'])
  const aiResolved = countKind(['ai_resolved'])
  const autoClosed = countKind(['auto_silent', 'auto_legacy'])
  const stalled = countKind(['auto_stalled', 'manual_stalled'])
  const openList = issues.filter((i) => i.status === 'open' && !i.needConfirm)
  const noReplyList = openList.filter((i) => !i.followUp)
  const following = openList.filter((i) => i.followUp && !i.followUpOverdue).length
  const overdue = openList.filter((i) => i.followUpOverdue).length
  const doubt = issues.filter((i) => i.status === 'open' && i.needConfirm).length

  // 积压最久 / 无人应：都按首现时间升序取前 N（最早的最急）
  const byOldest = [...openList].sort((a, b) => a.occurAt - b.occurAt).slice(0, TOP_N)
  const waiting = [...noReplyList].sort((a, b) => a.occurAt - b.occurAt).slice(0, TOP_N)

  return {
    dateLabel: label(now),
    created,
    resolved,
    aiResolved,
    autoClosed,
    stalled,
    open: openList.length,
    noReply: noReplyList.length,
    following,
    overdue,
    doubt,
    topBacklog: byOldest.map((i) => toItem(i, now)),
    waiting: waiting.map((i) => toItem(i, now))
  }
}

/** 立即发送一条（手动「立即发送」与定时共用）；返回文案便于设置页预览 */
export async function sendDigestNow(
  wxid: string,
  opts: { now?: number; markSent?: boolean } = {}
): Promise<{ ok: boolean; sent: number; error?: string; text: string }> {
  const now = opts.now ?? Date.now()
  const text = renderDigest(collectDigestData(wxid, now))
  const r = await sendDigestText(text, `digest-${dateKey(now)}`)
  if (r.ok && opts.markSent !== false) setConfig(CFG_DIGEST_LAST_DATE, dateKey(now))
  return { ok: r.ok, sent: r.sent, error: r.error, text }
}

/**
 * 到点就发（挂在既有 60s tick 上）：同一天只发一次。
 * 返回 true 表示本次真的发了。
 */
export async function maybeSendDailyDigest(wxid: string, now = Date.now()): Promise<boolean> {
  const cfg = getDigestConfig()
  if (!cfg.enabled) return false
  if (cfg.lastDate === dateKey(now)) return false
  const [hh, mm] = cfg.time.split(':').map((x) => Number.parseInt(x, 10))
  const d = new Date(now)
  if (d.getHours() * 60 + d.getMinutes() < hh * 60 + mm) return false
  const r = await sendDigestNow(wxid, { now })
  if (!r.ok) {
    digestLog.warn(`日报发送失败: ${r.error ?? '未知原因'}`)
    return false
  }
  digestLog.info(`日报已推送（目标 ${r.sent} 个）`)
  return true
}
