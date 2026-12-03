#!/usr/bin/env node
/**
 * 历史消息索引自检（临时真库，不碰用户数据）：
 *   node --experimental-strip-types scripts/search-index-selftest.mjs
 *
 * 钉住的事故形态：
 *  ① 中文没有空格 → unicode61 分词完全查不到，必须 trigram（≥3 字）；
 *  ② 2 字查询 trigram 必然为空 → 必须有 LIKE 兜底，否则用户搜「发票」永远 0 结果；
 *  ③ 同一条消息重复索引会让结果重复 → 唯一键 + INSERT OR IGNORE；
 *  ④ FTS 与元数据表必须一一对应：只写一张表，搜得到但点不开 / 点得开但搜不到。
 */
import Database from 'better-sqlite3-multiple-ciphers'
import { buildSync } from 'esbuild'
import { createRequire } from 'module'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { dirname, join } from 'path'
import { fileURLToPath } from 'url'

const require = createRequire(import.meta.url)
const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const workDir = mkdtempSync(join(tmpdir(), 'dsh-search-bundle-'))
const bundle = join(workDir, 'searchStore.cjs')
buildSync({
  entryPoints: [join(root, 'src/main/db/searchStore.ts')],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  outfile: bundle,
  external: ['better-sqlite3-multiple-ciphers']
})
const textBundle = join(workDir, 'searchText.cjs')
buildSync({
  entryPoints: [join(root, 'src/main/services/search/text.ts')],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  outfile: textBundle
})
const timeBundle = join(workDir, 'timeWindow.cjs')
buildSync({
  entryPoints: [join(root, 'src/main/services/search/timeWindow.ts')],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  outfile: timeBundle
})
const {
  clearIndex,
  ensureSearchSchema,
  getCursor,
  indexStats,
  insertMessageRows,
  searchMessages,
  setCursor,
  toFtsPhrase,
  digestSessions,
  pendingReplies
} = require(bundle)
const { indexableText } = require(textBundle)
const { resolveDigestWindow } = require(timeBundle)

let failed = 0
const ok = (cond, label, extra = '') => {
  console.log((cond ? '  ok  ' : ' FAIL ') + label + (extra ? ' — ' + extra : ''))
  if (!cond) failed++
}

const work = workDir
const wxid = 'wxid_test'
let db = null
try {
  db = new Database(join(work, 'search.db'))
  ensureSearchSchema(db)

  const rows = [
    {
      sessionId: 'g1@chatroom',
      sessionName: '保利星荟店对接群',
      sortSeq: 101,
      createTime: 1_700_000_000_000,
      senderUsername: 'wxid_a',
      senderName: '陈西西',
      isSend: false,
      localType: 1,
      text: '王姐说那批孜然粉明天到'
    },
    {
      sessionId: 'g1@chatroom',
      sessionName: '保利星荟店对接群',
      sortSeq: 102,
      createTime: 1_700_000_100_000,
      senderUsername: null,
      senderName: '我',
      isSend: true,
      localType: 1,
      text: '好的，我查一下到货进度'
    },
    {
      sessionId: 'g2@chatroom',
      sessionName: '南部店物配对接群',
      sortSeq: 201,
      createTime: 1_700_000_200_000,
      senderUsername: 'wxid_b',
      senderName: '黄巧',
      isSend: false,
      localType: 1,
      text: '鸡爪今天到不了，换供应商'
    },
    {
      sessionId: 'u1',
      sessionName: '王姐',
      sortSeq: 301,
      createTime: 1_700_000_300_000,
      senderUsername: 'wxid_w',
      senderName: '王姐',
      isSend: false,
      localType: 34,
      text: '发票开好了拍照发你'
    }
  ]

  console.log('\n[1] 写入与去重')
  const added = insertMessageRows(db, wxid, rows)
  ok(added === 4, '四条全部入库', String(added))
  const again = insertMessageRows(db, wxid, rows)
  ok(again === 0, '同一批重复写入被唯一键忽略', String(again))
  const st = indexStats(db, wxid)
  ok(st.messages === 4, '统计条数正确', JSON.stringify(st))
  ok(st.sessions === 3, '会话数正确（群 2 + 单聊 1）', String(st.sessions))

  console.log('\n[2] 中文检索：≥3 字走 FTS')
  const r1 = searchMessages(db, wxid, { query: '孜然粉' })
  ok(r1.ok && r1.hits.length === 1, '「孜然粉」命中 1 条', String(r1.hits.length))
  ok(r1.hits[0]?.sessionName === '保利星荟店对接群', '带出会话名', r1.hits[0]?.sessionName ?? '')
  ok(/孜然粉/.test(r1.hits[0]?.snippet ?? ''), '摘要里高亮命中词', r1.hits[0]?.snippet ?? '')
  const r2 = searchMessages(db, wxid, { query: '到不了' })
  ok(r2.ok && r2.hits.length === 1, '「到不了」命中 1 条', String(r2.hits.length))

  console.log('\n[3] 2 字查询走 LIKE 兜底')
  const r3 = searchMessages(db, wxid, { query: '发票' })
  ok(r3.ok && r3.hits.length === 1, '「发票」命中 1 条（trigram 做不到）', String(r3.hits.length))
  ok((r3.hits[0]?.snippet ?? '').includes('发票'), 'LIKE 兜底也生成摘要', r3.hits[0]?.snippet ?? '')

  console.log('\n[4] 过滤与排序')
  const r4 = searchMessages(db, wxid, { query: '到货', sessionId: 'g1@chatroom' })
  ok(r4.hits.length === 1, '按会话过滤', String(r4.hits.length))
  const r5 = searchMessages(db, wxid, { query: '到', sinceMs: 1_700_000_150_000 })
  ok(
    r5.hits.length === 1 && r5.hits[0].sessionId === 'g2@chatroom',
    '按时间下限过滤',
    String(r5.hits.length)
  )
  const r6 = searchMessages(db, wxid, { query: '我', limit: 1 })
  ok(r6.hits.length === 1, 'limit 生效（单字查询）', String(r6.hits.length))
  const r7 = searchMessages(db, wxid, { query: '不存在的词' })
  ok(r7.ok && r7.hits.length === 0, '无结果不报错')

  console.log('\n[5] 输入健壮性')
  ok(toFtsPhrase('a"b') === '"a""b"', '引号转义成短语', toFtsPhrase('a"b'))
  const rq = searchMessages(db, wxid, { query: 'a"b OR *' })
  ok(rq.ok === true, 'FTS 语法字符不炸（异常时回落 LIKE）')
  const re = searchMessages(db, wxid, { query: '   ' })
  ok(re.ok === false, '空检索词明确报错')

  console.log('\n[6] 游标单调')
  setCursor(db, wxid, 'g1@chatroom', { lastSortSeq: 102, lastTs: 1_700_000_100_000 })
  ok(getCursor(db, wxid, 'g1@chatroom')?.lastSortSeq === 102, '游标写入')
  setCursor(db, wxid, 'g1@chatroom', { lastSortSeq: 50, lastTs: 1 })
  ok(getCursor(db, wxid, 'g1@chatroom')?.lastSortSeq === 102, '旧游标不会把新游标推回去')
  setCursor(db, wxid, 'g1@chatroom', {
    lastSortSeq: 103,
    lastTs: 1_700_000_110_000,
    backfillDone: true
  })
  ok(getCursor(db, wxid, 'g1@chatroom')?.backfillDone === true, 'backfill_done 保留')

  console.log('\n[7] 哪些消息该进索引（纯函数）')
  const m = (patch) => ({
    localId: 1,
    serverId: '',
    serverSeq: 0,
    localType: 1,
    createTime: 1,
    sortSeq: 9,
    isSend: false,
    senderUsername: null,
    parsedContent: '',
    rawContent: '',
    ...patch
  })
  ok(
    indexableText(m({ localType: 1, parsedContent: '孜然粉明天到' })) === '孜然粉明天到',
    '普通文本'
  )
  ok(
    indexableText(m({ localType: 34, parsedContent: '[语音] 8″ 鸡爪到不了' })) === '鸡爪到不了',
    '语音取转写正文'
  )
  ok(
    indexableText(m({ localType: 34, parsedContent: '[语音] 8″' })) === '',
    '没转写的语音：空正文但保留行（待回复要看最后发送方）'
  )
  ok(indexableText(m({ localType: 3, parsedContent: '[图片]' })) === '', '纯图片：空正文但保留行')
  ok(
    indexableText(m({ localType: 49, parsedContent: '[文件] 合同.pdf' })) === '合同.pdf',
    '文件保留文件名'
  )
  ok(
    indexableText(m({ localType: 10000, parsedContent: '撤回了一条消息' })) === null,
    '系统消息跳过'
  )
  ok(
    indexableText(m({ localType: 1, parsedContent: '你好', sortSeq: 0 })) === null,
    'sort_seq 缺失不入索引（游标依赖它）'
  )

  console.log('\n[8] 重建（清空索引）')
  const removed = clearIndex(db, wxid)
  ok(removed === 4, '清掉 4 条', String(removed))
  ok(indexStats(db, wxid).messages === 0, '元数据清空')
  ok(searchMessages(db, wxid, { query: '孜然粉' }).hits.length === 0, 'FTS 表同步清空（不留孤儿）')
  ok(getCursor(db, wxid, 'g1@chatroom') === null, '游标一起清（否则重建会跳过历史）')
  console.log('\n[9] 摘要时间窗（固定 now=2026-12-03 18:00 本地）')
  const NOW = new Date(2026, 11, 3, 18, 0, 0, 0).getTime()
  const wToday = resolveDigestWindow({ now: NOW })
  ok(
    wToday.ok &&
      wToday.sinceMs === new Date(2026, 11, 3, 0, 0, 0, 0).getTime() &&
      wToday.untilMs === NOW,
    '今天 = 本地零点到现在'
  )
  const wYest = resolveDigestWindow({ now: NOW, date: 'yesterday' })
  ok(wYest.sinceMs === new Date(2026, 11, 2, 0, 0, 0, 0).getTime(), '昨天从 00:00 开始')
  ok(
    wYest.untilMs === new Date(2026, 11, 3, 0, 0, 0, 0).getTime() - 1,
    '昨天到今天 00:00 前 1ms 结束'
  )
  const wDays = resolveDigestWindow({ now: NOW, days: 7 })
  ok(wDays.sinceMs === NOW - 7 * 86400000, '最近 N 天按 24h 回溯')
  const wDay = resolveDigestWindow({ now: NOW, date: '2026-11-30' })
  ok(
    wDay.sinceMs === new Date(2026, 10, 30, 0, 0, 0, 0).getTime() &&
      wDay.untilMs === new Date(2026, 11, 1, 0, 0, 0, 0).getTime() - 1,
    '指定日期 = 本地整天'
  )
  ok(resolveDigestWindow({ now: NOW, date: '2026-02-30' }).ok === false, '非法日期明确报错')
  ok(resolveDigestWindow({ now: NOW, date: 'nonsense' }).ok === false, '无法识别的写法报错')

  console.log('\n[10] 跨会话摘要（每会话只取尾部）')
  insertMessageRows(db, wxid, rows) // [8] 清过索引，这里重新灌一份
  const since = 1_700_000_000_000
  const until = 1_700_000_400_000
  const dg = digestSessions(db, wxid, { sinceMs: since, untilMs: until })
  ok(dg.length === 3, '按会话分组', String(dg.length))
  ok(dg[0].sessionId === 'u1' && dg[1].sessionId === 'g2@chatroom', '按最后消息时间倒序')
  const g1 = dg.find((g) => g.sessionId === 'g1@chatroom')
  ok(
    g1 && g1.count === 2 && g1.messages.length === 2,
    'g1 两条全在',
    JSON.stringify(g1 && { c: g1.count, m: g1.messages.length })
  )
  ok(
    g1 && g1.messages[0].text.includes('孜然粉') && g1.messages[1].isSend === true,
    '消息按时间升序，带是否我方'
  )
  const dg1 = digestSessions(db, wxid, { sinceMs: since, untilMs: until, perSession: 1 })
  ok(
    dg1.find((g) => g.sessionId === 'g1@chatroom').messages.length === 1,
    'perSession 只留最后一条'
  )
  const dgUn = digestSessions(db, wxid, { sinceMs: since, untilMs: until, onlyUnanswered: true })
  ok(
    dgUn.length === 2 && dgUn.every((g) => g.lastIsSend === false),
    'onlyUnanswered 过滤掉已回会话',
    String(dgUn.length)
  )
  ok(
    digestSessions(db, wxid, { sinceMs: until + 1, untilMs: until + 1000 }).length === 0,
    '空窗口返回空数组'
  )
  console.log('\n[11] 待回复队列（最后一条是客户）')
  const pend = pendingReplies(db, wxid, { sinceMs: since, limit: 10 })
  ok(pend.length === 2, '只保留最后一条是客户的会话', String(pend.length))
  ok(
    pend[0].sessionId === 'g2@chatroom' && pend[1].sessionId === 'u1',
    '按等待时长升序（等最久的在前）'
  )
  ok(pend[0].senderName === '黄巧' && pend[0].text.includes('鸡爪'), '带出最后一条的发送人与正文')
  ok(!pend.some((x) => x.sessionId === 'g1@chatroom'), '最后一条是我方 → 不在队列里')
  ok(pendingReplies(db, wxid, { sinceMs: until + 1, limit: 10 }).length === 0, '空窗口无待回复')

  // 媒体回复边界：客户发文字、我方只回图 → 索引里有「我方图片」空正文行，队列不应再把该会话算作待回复
  insertMessageRows(db, wxid, [
    {
      sessionId: 'g3@chatroom',
      sessionName: '媒体群',
      sortSeq: 401,
      createTime: 1_700_000_500_000,
      senderUsername: 'wxid_c',
      senderName: '客户C',
      isSend: false,
      localType: 1,
      text: '在吗'
    },
    {
      sessionId: 'g3@chatroom',
      sessionName: '媒体群',
      sortSeq: 402,
      createTime: 1_700_000_510_000,
      senderUsername: null,
      senderName: '我',
      isSend: true,
      localType: 3,
      text: ''
    }
  ])
  const pend2 = pendingReplies(db, wxid, { sinceMs: since, limit: 10 })
  ok(
    !pend2.some((x) => x.sessionId === 'g3@chatroom'),
    '我方只回图（空正文）也算已回，不误报待回复'
  )
  ok(searchMessages(db, wxid, { query: '在吗' }).hits.length >= 1, '空正文行不影响文本检索')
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
