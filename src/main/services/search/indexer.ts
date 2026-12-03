import { getDb } from '../../db/database'
import {
  clearIndex,
  getCursor,
  indexStats,
  insertMessageRows,
  setCursor,
  type IndexRow
} from '../../db/searchStore'
import { getConfig, getConfigBoolean, getConfigNumber, setConfig } from '../../db/repos/config'
import { addDbChangeHook } from '../wechat/watchService'
import * as wxService from '../wechat/wxService'
import { createLogger } from '../logging'
import { indexableText } from './text'
import type { ChatMessage, MessageCursor, SessionSummary } from '../../../shared/types'

const searchLog = createLogger('search')

/**
 * 历史消息索引器：把微信库里的消息正文抽到本地 FTS 索引，供 `search_messages` 检索。
 *
 * 节奏与边界（为什么不是「连上就全量扫」）：
 * - **只回填最近 N 天**（`search.indexDays`，默认 30）：索引是可重建的派生数据，
 *   全量历史对「问上周/上个月」没有增益，却会让首次接入卡几分钟；
 * - **每轮只推进几个会话、每会话最多几页**：读取要逐个开微信库（加密库打开成本高），
 *   放进一个长任务会堵住主进程；剩余部分记在会话游标里，下一轮从断点继续；
 * - **会话级游标**：回填完成后只读 `sort_seq` 之后的新消息；
 * - **库变更事件驱动**：只做节流（默认 60s），不轮询。
 */

const PAGE = 200
/** 每轮最多推进的会话数（剩下的留给下一轮） */
const SESSIONS_PER_PASS = 6
/** 每会话每轮最多翻几页（回填大群时防止一次卡太久） */
const PAGES_PER_PASS = 4
/** 库变更触发的索引节流 */
const EVENT_MIN_GAP_MS = 60_000

export interface SearchStatus {
  enabled: boolean
  messages: number
  sessions: number
  lastTs: number
  /** 还没回填完的会话数（首次接入后会从总数降到 0） */
  pending: number
}

const running = new Set<string>()
const queued = new Set<string>()
const lastEventAt = new Map<string, number>()
let uninstallHook: (() => void) | null = null
let stopped = false

export function searchEnabled(): boolean {
  return getConfigBoolean('search.enabled', true)
}

function indexDays(): number {
  const n = getConfigNumber('search.indexDays', 30)
  return Math.min(Math.max(Math.floor(n) || 30, 1), 365)
}

function toRows(session: SessionSummary, messages: ChatMessage[]): IndexRow[] {
  const rows: IndexRow[] = []
  for (const m of messages) {
    const text = indexableText(m)
    if (text === null) continue
    rows.push({
      sessionId: session.username,
      sessionName: session.displayName || session.username,
      sortSeq: Number(m.sortSeq) || 0,
      createTime: Number(m.createTime) || 0,
      senderUsername: m.senderUsername ?? null,
      senderName: m.isSend
        ? '我'
        : m.senderNickname || m.senderUsername || session.displayName || '',
      isSend: m.isSend,
      localType: m.localType,
      text
    })
  }
  return rows
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

/** 回填一个会话：从断点（或最新）往前翻到 cutoff / 翻完。返回是否已完成 */
async function backfillSession(
  wxid: string,
  session: SessionSummary,
  cutoff: number
): Promise<boolean> {
  const db = getDb()
  const cursor = getCursor(db, wxid, session.username)
  let before: MessageCursor | undefined =
    cursor && !cursor.backfillDone && cursor.beforeSortSeq > 0
      ? {
          sortSeq: cursor.beforeSortSeq,
          createTime: cursor.beforeTime,
          localId: cursor.beforeLocal
        }
      : undefined
  let lastSortSeq = cursor?.lastSortSeq ?? 0
  let lastTs = cursor?.lastTs ?? 0
  let done = false

  for (let page = 0; page < PAGES_PER_PASS; page++) {
    const res = wxService.getMessages(wxid, session.username, PAGE, before)
    if (!res.ok || !res.messages) {
      searchLog.warn(`回填读取失败 ${session.displayName}: ${res.error ?? '未知'}`)
      break
    }
    const batch = res.messages.filter((m) => m.createTime >= cutoff && Number(m.sortSeq) > 0)
    if (batch.length > 0) {
      insertMessageRows(db, wxid, toRows(session, batch))
      lastSortSeq = Math.max(lastSortSeq, ...batch.map((m) => Number(m.sortSeq) || 0))
      lastTs = Math.max(lastTs, ...batch.map((m) => Number(m.createTime) || 0))
    }
    const oldest = res.messages[0]?.createTime ?? 0
    if (!res.hasMore || !res.nextCursor || (oldest > 0 && oldest < cutoff)) {
      done = true
      break
    }
    before = res.nextCursor
    // 每页让出一次事件循环：getMessages 是同步开库，连续翻页会堵住主进程（界面卡顿）
    await sleep(0)
    // 每页落一次断点：中途退出/重启后从这一页继续，不会把已扫过的页重扫一遍
    setCursor(db, wxid, session.username, {
      lastSortSeq,
      lastTs,
      before: { sortSeq: before.sortSeq, createTime: before.createTime, localId: before.localId }
    })
  }

  setCursor(db, wxid, session.username, {
    lastSortSeq,
    lastTs,
    before: done ? null : (before ?? null),
    backfillDone: done
  })
  return done
}

/** 增量：只读上次游标之后的新消息 */
async function indexSince(
  wxid: string,
  session: SessionSummary,
  lastSortSeq: number
): Promise<void> {
  const db = getDb()
  let since = lastSortSeq
  for (let page = 0; page < 2; page++) {
    const res = wxService.getMessagesSince(wxid, session.username, since, PAGE)
    if (!res.ok || !res.messages || res.messages.length === 0) return
    const fresh = res.messages.filter((m) => Number(m.sortSeq) > since)
    if (fresh.length === 0) return
    insertMessageRows(db, wxid, toRows(session, fresh))
    const maxSeq = Math.max(...fresh.map((m) => Number(m.sortSeq) || 0))
    const maxTs = Math.max(...fresh.map((m) => Number(m.createTime) || 0))
    since = maxSeq
    setCursor(db, wxid, session.username, { lastSortSeq: maxSeq, lastTs: maxTs })
    if (res.messages.length < PAGE) return
  }
}

/** 记录「还有多少会话没回填完」，供 search_status 廉价读取（不必每次开会话库） */
function updatePending(wxid: string, eligible: SessionSummary[]): void {
  const db = getDb()
  let done = 0
  for (const s of eligible) {
    if (getCursor(db, wxid, s.username)?.backfillDone) done += 1
  }
  setConfig('search.pending:' + wxid, String(Math.max(0, eligible.length - done)))
}

async function pass(wxid: string): Promise<void> {
  if (stopped || !searchEnabled()) return
  const sessionsRes = wxService.getSessions(wxid)
  if (!sessionsRes.ok || !sessionsRes.sessions) return
  const cutoff = Date.now() - indexDays() * 86_400_000
  const eligible = sessionsRes.sessions
    .filter((s) => !s.isFoldGroup && (s.lastTimestamp ?? 0) >= cutoff)
    .sort((a, b) => (b.lastTimestamp ?? 0) - (a.lastTimestamp ?? 0))

  const db = getDb()
  // 未回填完的优先（冷启动/新群），其余按最近活跃
  const ordered = [...eligible].sort((a, b) => {
    const da = getCursor(db, wxid, a.username)?.backfillDone ? 1 : 0
    const dbb = getCursor(db, wxid, b.username)?.backfillDone ? 1 : 0
    if (da !== dbb) return da - dbb
    return (b.lastTimestamp ?? 0) - (a.lastTimestamp ?? 0)
  })

  for (const session of ordered.slice(0, SESSIONS_PER_PASS)) {
    if (stopped) return
    const cursor = getCursor(db, wxid, session.username)
    if (!cursor || !cursor.backfillDone) await backfillSession(wxid, session, cutoff)
    else await indexSince(wxid, session, cursor.lastSortSeq)
    await sleep(0)
  }
  updatePending(wxid, eligible)
}

/**
 * 触发一次索引（幂等、可并发调用）：正在跑就排队，跑完再补一轮 ——
 * 库变更钩子与「连接账号」都会调它，不能出现两轮同时开微信库。
 */
export function ensureSearchIndex(wxid: string): void {
  if (!wxid || stopped || !searchEnabled()) return
  if (running.has(wxid)) {
    queued.add(wxid)
    return
  }
  running.add(wxid)
  void pass(wxid)
    .catch((e) => searchLog.warn(`索引失败: ${e instanceof Error ? e.message : String(e)}`))
    .finally(() => {
      running.delete(wxid)
      if (queued.delete(wxid)) ensureSearchIndex(wxid)
    })
}

/** 库变更钩子：按账号节流（默认 60s），避免每次 WAL 变化都开一轮索引 */
export function installSearchHook(): void {
  if (uninstallHook) return
  uninstallHook = addDbChangeHook((payload) => {
    const wxid = payload?.wxid
    if (!wxid) return
    const now = Date.now()
    if (now - (lastEventAt.get(wxid) ?? 0) < EVENT_MIN_GAP_MS) return
    lastEventAt.set(wxid, now)
    ensureSearchIndex(wxid)
  })
}

export function stopSearchIndexer(): void {
  stopped = true
  uninstallHook?.()
  uninstallHook = null
  queued.clear()
}

export function searchStatus(wxid: string): SearchStatus {
  const stats = indexStats(getDb(), wxid)
  return {
    enabled: searchEnabled(),
    ...stats,
    pending: Math.max(0, Number(getConfig('search.pending:' + wxid) ?? 0) || 0)
  }
}

/** 清空并重建（派生数据，随时可丢） */
export function rebuildSearchIndex(wxid: string): { ok: boolean; removed: number } {
  const removed = clearIndex(getDb(), wxid)
  ensureSearchIndex(wxid)
  return { ok: true, removed }
}
