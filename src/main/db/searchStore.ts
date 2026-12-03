import type { Database } from 'better-sqlite3-multiple-ciphers'
import { SEARCH_TABLES } from './schema/search'

/**
 * 历史消息索引的 SQL 层：**db 由调用方传入**。
 *
 * 为什么要单独一层：自检脚本要能用临时库跑真 DDL/真 FTS，而不是 mock；同时把
 * 「哪些消息值得索引 / 怎么拼 FTS 查询」这类容易写坏的细节集中在一处。
 */

export interface IndexRow {
  sessionId: string
  sessionName: string
  sortSeq: number
  createTime: number
  senderUsername: string | null
  senderName: string
  isSend: boolean
  localType: number
  text: string
}

export interface SearchQuery {
  query: string
  /** 限定某个会话（username） */
  sessionId?: string
  /** 起止时间（毫秒，含） */
  sinceMs?: number
  untilMs?: number
  limit?: number
}

export interface SearchHit {
  id: number
  sessionId: string
  sessionName: string
  ts: number
  senderName: string
  isSend: boolean
  snippet: string
}

export interface IndexCursor {
  lastSortSeq: number
  lastTs: number
  /** 回填断点（keyset 游标）；三个都为 0 表示从最新一页开始 */
  beforeSortSeq: number
  beforeTime: number
  beforeLocal: number
  backfillDone: boolean
}

/** 临时库/自检用：按当前形状建索引表（应用启动走 schema.ts 的 migrate） */
export function ensureSearchSchema(db: Database.Database): void {
  for (const sql of SEARCH_TABLES) db.exec(sql)
}

/**
 * 批量写入索引。返回真正新增的条数（重复消息靠唯一键忽略）。
 * 正文只进 FTS 表：msg_index 存元数据，msg_fts.rowid = msg_index.id 一一对应。
 */
export function insertMessageRows(db: Database.Database, wxid: string, rows: IndexRow[]): number {
  if (rows.length === 0) return 0
  const ins = db.prepare(
    `INSERT OR IGNORE INTO msg_index
       (wxid, session_id, session_name, sort_seq, create_time, sender_username, sender_name, is_send, local_type, text)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
  const insFts = db.prepare('INSERT INTO msg_fts (rowid, text) VALUES (?, ?)')
  let added = 0
  db.transaction(() => {
    for (const r of rows) {
      const info = ins.run(
        wxid,
        r.sessionId,
        r.sessionName.slice(0, 120),
        r.sortSeq,
        r.createTime,
        r.senderUsername ?? null,
        r.senderName.slice(0, 80),
        r.isSend ? 1 : 0,
        r.localType,
        r.text
      )
      if (info.changes > 0) {
        insFts.run(info.lastInsertRowid, r.text)
        added += 1
      }
    }
  })()
  return added
}

export function getCursor(
  db: Database.Database,
  wxid: string,
  sessionId: string
): IndexCursor | null {
  const row = db
    .prepare(
      `SELECT last_sort_seq, last_ts, before_sort_seq, before_time, before_local, backfill_done
         FROM msg_index_cursor WHERE wxid = ? AND session_id = ?`
    )
    .get(wxid, sessionId) as
    | {
        last_sort_seq: number
        last_ts: number
        before_sort_seq: number
        before_time: number
        before_local: number
        backfill_done: number
      }
    | undefined
  if (!row) return null
  return {
    lastSortSeq: Number(row.last_sort_seq) || 0,
    lastTs: Number(row.last_ts) || 0,
    beforeSortSeq: Number(row.before_sort_seq) || 0,
    beforeTime: Number(row.before_time) || 0,
    beforeLocal: Number(row.before_local) || 0,
    backfillDone: Number(row.backfill_done) === 1
  }
}

export function setCursor(
  db: Database.Database,
  wxid: string,
  sessionId: string,
  patch: {
    lastSortSeq?: number
    lastTs?: number
    before?: { sortSeq: number; createTime: number; localId: number } | null
    backfillDone?: boolean
  }
): void {
  const prev = getCursor(db, wxid, sessionId)
  const lastSortSeq = Math.max(prev?.lastSortSeq ?? 0, Math.floor(patch.lastSortSeq ?? 0))
  const lastTs = Math.max(prev?.lastTs ?? 0, Math.floor(patch.lastTs ?? 0))
  const before: { sortSeq: number; createTime: number; localId: number } | null =
    patch.before !== undefined
      ? patch.before
      : prev
        ? { sortSeq: prev.beforeSortSeq, createTime: prev.beforeTime, localId: prev.beforeLocal }
        : null
  db.prepare(
    `INSERT INTO msg_index_cursor
       (wxid, session_id, last_sort_seq, last_ts, before_sort_seq, before_time, before_local, backfill_done, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(wxid, session_id) DO UPDATE SET
       last_sort_seq = excluded.last_sort_seq,
       last_ts = excluded.last_ts,
       before_sort_seq = excluded.before_sort_seq,
       before_time = excluded.before_time,
       before_local = excluded.before_local,
       backfill_done = MAX(msg_index_cursor.backfill_done, excluded.backfill_done),
       updated_at = excluded.updated_at`
  ).run(
    wxid,
    sessionId,
    lastSortSeq,
    lastTs,
    Math.max(0, Math.floor(before?.sortSeq ?? 0)),
    Math.max(0, Math.floor(before?.createTime ?? 0)),
    Math.max(0, Math.floor(before?.localId ?? 0)),
    patch.backfillDone === true || prev?.backfillDone ? 1 : 0,
    Date.now()
  )
}

/** 2 字以内 trigram 命中不了：退化成 LIKE；长查询走 FTS。 */
const MIN_FTS_LEN = 3

/** 把用户输入变成 FTS5 的短语查询：整体加引号，内部引号转义，避免 * / - / OR 被当语法 */
export function toFtsPhrase(q: string): string {
  return '"' + q.replace(/"/g, '""') + '"'
}

function snippetOf(text: string, q: string, max = 120): string {
  const i = text.toLowerCase().indexOf(q.toLowerCase())
  if (i < 0) return text.length > max ? text.slice(0, max) + '…' : text
  const start = Math.max(0, i - 30)
  const end = Math.min(text.length, i + q.length + 60)
  return (start > 0 ? '…' : '') + text.slice(start, end) + (end < text.length ? '…' : '')
}

export function searchMessages(
  db: Database.Database,
  wxid: string,
  q: SearchQuery
): { ok: boolean; hits: SearchHit[]; error?: string } {
  const query = (q.query || '').trim()
  if (!query) return { ok: false, hits: [], error: '检索词为空' }
  const limit = Math.min(Math.max(Math.floor(q.limit ?? 20), 1), 50)
  const where: string[] = ['i.wxid = ?']
  const args: unknown[] = [wxid]
  if (q.sessionId) {
    where.push('i.session_id = ?')
    args.push(q.sessionId)
  }
  if (typeof q.sinceMs === 'number' && Number.isFinite(q.sinceMs)) {
    where.push('i.create_time >= ?')
    args.push(Math.floor(q.sinceMs))
  }
  if (typeof q.untilMs === 'number' && Number.isFinite(q.untilMs)) {
    where.push('i.create_time <= ?')
    args.push(Math.floor(q.untilMs))
  }
  const filter = where.join(' AND ')

  if (query.length >= MIN_FTS_LEN) {
    try {
      const rows = db
        .prepare(
          `SELECT i.id, i.session_id, i.session_name, i.create_time, i.sender_name, i.is_send,
                  snippet(msg_fts, 0, '[', ']', '…', 14) AS snip
             FROM msg_fts JOIN msg_index i ON i.id = msg_fts.rowid
            WHERE msg_fts MATCH ? AND ${filter}
            ORDER BY i.create_time DESC
            LIMIT ?`
        )
        .all(toFtsPhrase(query), ...args, limit) as Array<{
        id: number
        session_id: string
        session_name: string
        create_time: number
        sender_name: string
        is_send: number
        snip: string
      }>
      return {
        ok: true,
        hits: rows.map((r) => ({
          id: r.id,
          sessionId: r.session_id,
          sessionName: r.session_name,
          ts: r.create_time,
          senderName: r.sender_name,
          isSend: r.is_send === 1,
          snippet: r.snip
        }))
      }
    } catch {
      // FTS 查询语法异常（极端输入）时退回 LIKE，不让工具直接失败
    }
  }

  // 短查询 / FTS 异常：LIKE 扫描（本地库通常几十万行以内，短词检索不是热路径）
  const rows = db
    .prepare(
      `SELECT i.id, i.session_id, i.session_name, i.create_time, i.sender_name, i.is_send, i.text
         FROM msg_index i
        WHERE ${filter} AND i.text LIKE ? ESCAPE '\\'
        ORDER BY i.create_time DESC
        LIMIT ?`
    )
    .all(...args, '%' + query.replace(/[\\%_]/g, (c) => '\\' + c) + '%', limit) as Array<{
    id: number
    session_id: string
    session_name: string
    create_time: number
    sender_name: string
    is_send: number
    text: string
  }>
  return {
    ok: true,
    hits: rows.map((r) => ({
      id: r.id,
      sessionId: r.session_id,
      sessionName: r.session_name,
      ts: r.create_time,
      senderName: r.sender_name,
      isSend: r.is_send === 1,
      snippet: snippetOf(r.text, query)
    }))
  }
}

export function indexStats(
  db: Database.Database,
  wxid: string
): { messages: number; sessions: number; lastTs: number } {
  const row = db
    .prepare(
      'SELECT COUNT(*) AS n, COUNT(DISTINCT session_id) AS s, COALESCE(MAX(create_time), 0) AS t FROM msg_index WHERE wxid = ?'
    )
    .get(wxid) as { n: number; s: number; t: number }
  return {
    messages: Number(row?.n) || 0,
    sessions: Number(row?.s) || 0,
    lastTs: Number(row?.t) || 0
  }
}

export interface DigestMessage {
  ts: number
  senderName: string
  isSend: boolean
  text: string
}

export interface DigestSession {
  sessionId: string
  sessionName: string
  count: number
  firstTs: number
  lastTs: number
  /** 该会话最后一条是否我方发出（false = 客户在等） */
  lastIsSend: boolean
  messages: DigestMessage[]
}

/**
 * 按时间窗取「每个会话最近若干条」用于跨会话摘要（今天谁找过我 / 今天发生了什么）。
 *
 * 只返回摘要需要的字段，并且**每会话只取最后 N 条**：模型要的是「谁在说什么」，
 * 不是完整记录；全量会把上下文吃光，也会把成本打上去。
 */
export function digestSessions(
  db: Database.Database,
  wxid: string,
  opts: {
    sinceMs: number
    untilMs: number
    maxSessions?: number
    perSession?: number
    /** true = 只保留「最后一条是客户发的」会话（谁在等我回） */
    onlyUnanswered?: boolean
  }
): DigestSession[] {
  const maxSessions = Math.min(Math.max(Math.floor(opts.maxSessions ?? 6), 1), 20)
  const perSession = Math.min(Math.max(Math.floor(opts.perSession ?? 12), 1), 50)
  const groups = db
    .prepare(
      `SELECT session_id, MAX(session_name) AS session_name, COUNT(*) AS n,
              MIN(create_time) AS first_ts, MAX(create_time) AS last_ts
         FROM msg_index
        WHERE wxid = ? AND create_time >= ? AND create_time <= ?
        GROUP BY session_id
        ORDER BY last_ts DESC`
    )
    .all(wxid, Math.floor(opts.sinceMs), Math.floor(opts.untilMs)) as Array<{
    session_id: string
    session_name: string
    n: number
    first_ts: number
    last_ts: number
  }>

  const tailStmt = db.prepare(
    `SELECT create_time, sender_name, is_send, text
       FROM msg_index
      WHERE wxid = ? AND session_id = ? AND create_time >= ? AND create_time <= ?
      ORDER BY create_time DESC, id DESC
      LIMIT ?`
  )

  const out: DigestSession[] = []
  // 只看窗口内最近的若干会话：即便过滤掉「已回」的，也不至于为一条答案扫几百个会话
  const groupsScanned = groups.slice(0, maxSessions * 5)
  for (const g of groupsScanned) {
    const raw = tailStmt.all(
      wxid,
      g.session_id,
      Math.floor(opts.sinceMs),
      Math.floor(opts.untilMs),
      perSession
    ) as Array<{ create_time: number; sender_name: string; is_send: number; text: string }>
    if (raw.length === 0) continue
    const messages = raw
      .map((r) => ({
        ts: r.create_time,
        senderName: r.sender_name,
        isSend: r.is_send === 1,
        text: r.text
      }))
      .reverse()
    const lastIsSend = messages[messages.length - 1]?.isSend === true
    if (opts.onlyUnanswered && lastIsSend) continue
    out.push({
      sessionId: g.session_id,
      sessionName: g.session_name || g.session_id,
      count: Number(g.n) || messages.length,
      firstTs: Number(g.first_ts) || messages[0].ts,
      lastTs: Number(g.last_ts) || messages[messages.length - 1].ts,
      lastIsSend,
      messages
    })
    if (out.length >= maxSessions) break
  }
  return out
}

export interface PendingReply {
  sessionId: string
  sessionName: string
  /** 客户最后一条消息的时间（等待从这个时刻算起） */
  lastTs: number
  senderName: string
  text: string
}

/**
 * 待回复会话：每个会话取**最后一条**消息，只保留「客户发的」，按等待时长倒序（等最久的在前）。
 *
 * 为什么不复用 sessions 里的 unread：微信未读数会被「点开看了一眼」清零，但业务上
 * 「客户说了话、我们还没回」并不因此消失；索引里的 is_send 是更可靠的口径。
 */
export function pendingReplies(
  db: Database.Database,
  wxid: string,
  opts: { sinceMs: number; limit?: number }
): PendingReply[] {
  const limit = Math.min(Math.max(Math.floor(opts.limit ?? 50), 1), 100)
  const rows = db
    .prepare(
      `SELECT session_id, session_name, create_time, sender_name, text
         FROM (
           SELECT session_id, session_name, create_time, sender_name, text, is_send,
                  ROW_NUMBER() OVER (PARTITION BY session_id ORDER BY create_time DESC, id DESC) AS rn
             FROM msg_index
            WHERE wxid = ? AND create_time >= ?
         )
        WHERE rn = 1 AND is_send = 0
        ORDER BY create_time ASC
        LIMIT ?`
    )
    .all(wxid, Math.floor(opts.sinceMs), limit) as Array<{
    session_id: string
    session_name: string
    create_time: number
    sender_name: string
    text: string
  }>
  return rows.map((r) => ({
    sessionId: r.session_id,
    sessionName: r.session_name || r.session_id,
    lastTs: r.create_time,
    senderName: r.sender_name,
    text: r.text
  }))
}

/** 清掉某账号的索引（可重建：派生数据，不是用户资产） */
export function clearIndex(db: Database.Database, wxid: string): number {
  let removed = 0
  db.transaction(() => {
    db.prepare('DELETE FROM msg_fts WHERE rowid IN (SELECT id FROM msg_index WHERE wxid = ?)').run(
      wxid
    )
    removed = db.prepare('DELETE FROM msg_index WHERE wxid = ?').run(wxid).changes
    db.prepare('DELETE FROM msg_index_cursor WHERE wxid = ?').run(wxid)
  })()
  return removed
}
