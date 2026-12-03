#!/usr/bin/env node
/**
 * 历史检索体检（只读，不写库）：合并前真机回归的第一站。
 *
 *   npm run doctor:search
 *   npm run doctor:search -- --db "D:/path/to/cs.db"
 *
 * 只输出聚合数字，不打印消息正文；找不到库时告诉你去哪开一次应用。
 */
import Database from 'better-sqlite3-multiple-ciphers'
import { existsSync, statSync } from 'fs'
import { homedir, platform } from 'os'
import { join } from 'path'

function defaultDbPath() {
  const app = 'wechat-cs-desktop'
  if (platform() === 'win32') {
    const appData = process.env.APPDATA || join(homedir(), 'AppData', 'Roaming')
    return join(appData, app, 'cs.db')
  }
  if (platform() === 'darwin')
    return join(homedir(), 'Library', 'Application Support', app, 'cs.db')
  return join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), app, 'cs.db')
}

const arg = process.argv.indexOf('--db')
const dbPath = arg > 0 && process.argv[arg + 1] ? process.argv[arg + 1] : defaultDbPath()

console.log('库文件:', dbPath)
if (!existsSync(dbPath)) {
  console.log('\n找不到 cs.db —— 先启动一次应用（连接账号后会自动建表并开始回填），再运行本脚本。')
  process.exit(0)
}
console.log('大小:', (statSync(dbPath).size / 1024 / 1024).toFixed(2), 'MB')

let db
try {
  db = new Database(dbPath, { readonly: true, fileMustExist: true })
  db.pragma('busy_timeout = 3000')
  const one = (sql, ...args) => {
    try {
      return db.prepare(sql).get(...args)
    } catch (e) {
      return { error: e.message }
    }
  }
  const all = (sql, ...args) => {
    try {
      return db.prepare(sql).all(...args)
    } catch (e) {
      return [{ error: e.message }]
    }
  }

  const tables = all("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'msg_%'")
    .map((r) => r.name)
    .filter(Boolean)
  console.log('\n[1] 索引表')
  console.log(
    tables.length ? '  ' + tables.join(', ') : '  还没有 msg_* 表（应用还没用新版启动过）'
  )

  if (tables.includes('msg_index')) {
    const idx = one(
      'SELECT COUNT(*) n, COUNT(DISTINCT session_id) s, MIN(create_time) first, MAX(create_time) last FROM msg_index'
    )
    console.log('\n[2] 索引内容（只报数字）')
    console.log('  消息', idx.n, '条 / 会话', idx.s, '个')
    console.log(
      '  时间跨度',
      idx.first ? new Date(idx.first).toLocaleString() : '—',
      '→',
      idx.last ? new Date(idx.last).toLocaleString() : '—'
    )

    const cursor = one(
      'SELECT COUNT(*) n, SUM(backfill_done = 1) done, SUM(backfill_done = 0) pending FROM msg_index_cursor'
    )
    console.log('\n[3] 回填进度')
    console.log(
      '  会话游标',
      cursor.n,
      '个；已完成',
      cursor.done ?? 0,
      '，待回填',
      cursor.pending ?? 0
    )

    // 不打印命中正文，只验证 FTS 可查询（取索引里第一条文本的前 3 个字符做查询词）
    const sample = one('SELECT substr(text, 1, 3) q FROM msg_index WHERE length(text) >= 3 LIMIT 1')
    if (sample?.q) {
      try {
        const hit = db
          .prepare('SELECT COUNT(*) n FROM msg_fts WHERE msg_fts MATCH ?')
          .get('"' + String(sample.q).replace(/"/g, '""') + '"')
        console.log('\n[4] FTS 自测')
        console.log('  用索引内样本前 3 字查询 → 命中', hit.n, '条（≥1 说明 FTS 与元数据对齐）')
      } catch (e) {
        console.log('\n[4] FTS 自测失败:', e.message)
      }
    } else {
      console.log('\n[4] FTS 自测跳过：索引里还没有 ≥3 字的文本')
    }

    const pend = one(`
      SELECT COUNT(*) n FROM (
        SELECT session_id, is_send,
               ROW_NUMBER() OVER (PARTITION BY session_id ORDER BY create_time DESC, id DESC) rn
          FROM msg_index
      ) WHERE rn = 1 AND is_send = 0
    `)
    console.log('\n[5] 待回复（按当前索引口径）')
    console.log('  最后一条是客户发的会话', pend.n, '个')
  } else {
    console.log('\n[2] 索引尚未建立：启动应用并连接账号后，会自动回填最近 30 天。')
  }

  const issues = one("SELECT COUNT(*) n, SUM(status='open') open FROM issue_feedback")
  if (!issues.error) console.log('\n[6] 问题库\n  共', issues.n, '条，待处理', issues.open ?? 0)

  console.log('\n[7] 关键配置')
  const keys = ['search.enabled', 'search.indexDays', 'monitor.scope', 'issue.autoScan.enabled']
  const rows = all(
    'SELECT key, substr(value, 1, 40) v FROM app_config WHERE key IN (' +
      keys.map(() => '?').join(',') +
      ')',
    ...keys
  )
  const map = new Map(rows.filter((r) => r.key).map((r) => [r.key, r.v]))
  for (const k of keys) console.log('  ' + k + ' =', map.get(k) ?? '(默认)')
} catch (e) {
  console.error('读取失败:', e.message)
  process.exitCode = 1
} finally {
  try {
    db?.close()
  } catch {
    /* ignore */
  }
}
