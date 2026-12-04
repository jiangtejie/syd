import type { SnsMoment, SnsStatus, SnsTimelineQuery, SnsTimelineResult } from '../../../shared/sns'
import { getKey } from '../../db/repos/keyStore'
import { resolveKeyForFile } from '../keyStoreService'
import { findSnsDbFile, locateWeChatDbs } from './dbLocator'
import { openWxDbFile } from './decrypt'
import { parseSnsRow } from './snsParse'
import { getContactNames } from './wxService'

/**
 * 朋友圈只读服务（sns.db）。
 *
 * 路线与消息库一致：定位账号下的 sns/sns.db → 用该账号的密钥解出明文副本
 * （openWxDbFile，复用页级 HMAC 校验/WAL 合并）→ 查 SnsTimeLine → 纯函数解析 XML。
 * 不写库、不碰微信进程、不调用原生 WCDB。
 */

function clampLimit(v: unknown): number {
  const n = Number(v)
  if (!Number.isFinite(n) || n <= 0) return 20
  return Math.min(Math.floor(n), 100)
}

function clampOffset(v: unknown): number {
  const n = Number(v)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0
}

interface SnsRow {
  tid: string
  user_name: string
  content: string
}

interface OpenedSns {
  dbPath: string
  plaintext: boolean
  db: import('better-sqlite3-multiple-ciphers').Database
}

function openSns(wxid: string): { ok: true; opened: OpenedSns } | { ok: false; error: string } {
  const id = String(wxid || '').trim()
  if (!id) return { ok: false, error: '请先选择微信账号' }
  const profile = getKey(id)
  if (!profile?.dbPath) return { ok: false, error: '该账号还没有保存微信数据目录' }

  const paths = locateWeChatDbs(profile.dbPath, id)
  if (!paths.dbStoragePath) return { ok: false, error: '未找到微信 db_storage 目录' }
  const dbPath = findSnsDbFile(paths.dbStoragePath)
  if (!dbPath) return { ok: false, error: '未找到 sns/sns.db（当前微信版本可能没有朋友圈缓存）' }

  const key = resolveKeyForFile(id, dbPath)
  if (!key) return { ok: false, error: '未配置可用的微信数据库密钥' }

  const opened = openWxDbFile(dbPath, key)
  if (!opened.db) return { ok: false, error: opened.error || 'sns.db 解密失败' }
  return {
    ok: true,
    opened: { dbPath, plaintext: !!opened.plaintext, db: opened.db }
  }
}

function hasSnsTable(db: OpenedSns['db']): boolean {
  try {
    return !!db
      .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='SnsTimeLine'")
      .get()
  } catch {
    return false
  }
}

/** 只看库是否可读、有多少条，不返回正文；用于设置页诊断/自检 */
export function getSnsStatus(wxid: string): SnsStatus {
  const r = openSns(wxid)
  if (!r.ok) return { ok: false, found: false, error: r.error }
  const { db, dbPath } = r.opened
  try {
    if (!hasSnsTable(db))
      return { ok: false, found: true, dbPath, error: 'sns.db 中没有 SnsTimeLine 表' }
    const row = db.prepare('SELECT count(*) AS n FROM SnsTimeLine').get() as { n: number }
    return {
      ok: true,
      found: true,
      dbPath,
      readable: true,
      count: Number(row?.n ?? 0)
    }
  } catch (e) {
    return { ok: false, found: true, dbPath, error: e instanceof Error ? e.message : String(e) }
  } finally {
    try {
      db.close()
    } catch {
      /* ignore */
    }
  }
}

export function listSnsMoments(wxid: string, query: SnsTimelineQuery = {}): SnsTimelineResult {
  const r = openSns(wxid)
  if (!r.ok) return { ok: false, error: r.error }
  const { db, dbPath, plaintext } = r.opened
  try {
    if (!hasSnsTable(db)) {
      return { ok: false, error: 'sns.db 中没有 SnsTimeLine 表' }
    }

    const limit = clampLimit(query.limit)
    const offset = clampOffset(query.offset)
    const where: string[] = []
    const params: Array<string | number> = []
    if (query.username) {
      where.push('user_name = ?')
      params.push(String(query.username))
    }
    if (query.keyword) {
      where.push('content LIKE ?')
      params.push(`%${String(query.keyword)}%`)
    }
    const whereSql = where.length > 0 ? ` WHERE ${where.join(' AND ')}` : ''
    const total =
      Number(
        (
          db.prepare(`SELECT count(*) AS n FROM SnsTimeLine${whereSql}`).get(...params) as {
            n: number
          }
        )?.n ?? 0
      ) || 0

    const rows = db
      .prepare(
        `SELECT CAST(tid AS TEXT) AS tid, user_name, content
         FROM SnsTimeLine${whereSql}
         ORDER BY tid DESC
         LIMIT ? OFFSET ?`
      )
      .all(...params, limit, offset) as SnsRow[]

    const moments: SnsMoment[] = []
    for (const row of rows) {
      const parsed = parseSnsRow(row)
      if (parsed) moments.push(parsed)
    }

    // 联系人展示名（备注>昵称>alias）；读取失败不影响 timeline
    try {
      const names = Array.from(new Set(moments.map((m) => m.username).filter(Boolean)))
      if (names.length > 0) {
        const res = getContactNames(wxid, names)
        if (res.ok && res.names) {
          for (const m of moments) {
            const display = res.names[m.username]
            if (display) m.nickname = display
          }
        }
      }
    } catch {
      /* 读联系人失败时保留 XML/username */
    }

    return {
      ok: true,
      moments,
      total,
      hasMore: offset + rows.length < total,
      source: { dbPath, plaintext, count: total }
    }
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) }
  } finally {
    try {
      db.close()
    } catch {
      /* ignore */
    }
  }
}

/** 供后续助理工具/搜索复用：一次取全量并解析（有上限，避免误拉爆） */
export function listAllSnsMoments(wxid: string, max = 1000): SnsTimelineResult {
  const out: SnsMoment[] = []
  const page = 100
  let offset = 0
  let total = 0
  while (out.length < max) {
    const r = listSnsMoments(wxid, { limit: page, offset })
    if (!r.ok) return r
    total = r.total ?? 0
    out.push(...(r.moments ?? []))
    if (!r.hasMore || (r.moments ?? []).length === 0) break
    offset += page
  }
  return { ok: true, moments: out.slice(0, max), total, hasMore: out.length < total }
}
