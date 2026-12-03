import Database from 'better-sqlite3-multiple-ciphers'
import { buildSync } from 'esbuild'
import { createRequire } from 'module'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { dirname, join } from 'path'
import { fileURLToPath } from 'url'

/**
 * 启动对账自检（临时真库，不碰用户数据）。
 *
 * 钉住的事实：断电 / 杀进程 / 升级重启后，停在 running 的任务行不会被任何东西收尾，
 * 界面一直显示「运行中」，运营以为通道还在跑。这里断言：
 *   ① 上一进程遗留的 running 行被改判 interrupted；
 *   ② **本进程自己新起**的 running 行不许被动（否则正在跑的任务会被误判中断）；
 *   ③ 终态行（ok/failed）一律不动。
 *
 * 覆盖范围随模块收缩：IM 通道下线（P1-C2）后只剩 report_run 一类；
 * 上报模块下线（P1-C4）后本脚本与 reconcile.ts 一并删除。
 */

const require = createRequire(import.meta.url)
const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const work = mkdtempSync(join(tmpdir(), 'dsh-reconcile-'))

let failed = 0
const ok = (cond, label, extra = '') => {
  console.log((cond ? '  ✔ ' : '  ✖ ') + label + (extra ? ' — ' + extra : ''))
  if (!cond) failed++
}

let db = null
try {
  const bundle = join(work, 'reconcile.cjs')
  buildSync({
    entryPoints: [join(root, 'src/main/db/reconcile.ts')],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    outfile: bundle,
    external: ['better-sqlite3-multiple-ciphers']
  })
  const { reconcileInterruptedTasks, INTERRUPTED } = require(bundle)

  db = new Database(join(work, 'reconcile.db'))
  db.exec(
    'CREATE TABLE report_run (id INTEGER PRIMARY KEY, status TEXT, errors TEXT, started_at INTEGER, ended_at INTEGER)'
  )

  const started = 1_000_000
  const old = started - 60_000
  const fresh = started + 60_000
  // 按真实 DDL 插（errors/started_at/ended_at 三个列名都不能写错，写错这里就测不出来）
  const insRun = db.prepare('INSERT INTO report_run (status, errors, started_at) VALUES (?, NULL, ?)')
  insRun.run('running', old)
  insRun.run('ok', old)
  insRun.run('running', fresh)

  const r = reconcileInterruptedTasks(db, started)
  const statusOf = (st) => db.prepare('SELECT COUNT(*) AS n FROM report_run WHERE status = ?').get(st).n

  console.log('改判范围：')
  ok(r.reportRun === 1, '只改上一进程遗留的 running（1 条）', 'got ' + r.reportRun)

  console.log('不许误伤：')
  const rrFresh = db
    .prepare('SELECT COUNT(*) AS n FROM report_run WHERE started_at = ? AND status = ?')
    .get(fresh, 'running').n
  ok(rrFresh === 1, '本进程新起的上报运行保持不动', 'got ' + rrFresh)
  ok(statusOf('ok') === 1, '终态 ok 不动')

  console.log('改判内容：')
  ok(statusOf(INTERRUPTED) === 1, '状态写成 interrupted')
  const note = db.prepare('SELECT errors FROM report_run WHERE status = ? LIMIT 1').get(INTERRUPTED)
  ok(!!note && !!note.errors, '补了可读原因（不留空 errors）', note ? String(note.errors).slice(0, 20) : 'null')
  const fin = db.prepare('SELECT ended_at FROM report_run WHERE status = ? LIMIT 1').get(INTERRUPTED)
  ok(!!fin && typeof fin.ended_at === 'number' && fin.ended_at > 0, '补了 ended_at')

  console.log('幂等：')
  const again = reconcileInterruptedTasks(db, started)
  ok(again.reportRun === 0, '再跑一轮不再改任何行（幂等）')
} finally {
  try {
    if (db) db.close()
  } catch {
    /* ignore */
  }
  try {
    rmSync(work, { recursive: true, force: true })
  } catch {
    /* Windows 偶发占用 */
  }
}

console.log(failed === 0 ? '\n全部通过 ✅' : '\n' + failed + ' 项失败 ❌')
process.exit(failed === 0 ? 0 : 1)
