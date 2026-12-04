#!/usr/bin/env node
/**
 * 日报文案自检（纯函数，零依赖不联网）：
 *   node --experimental-strip-types scripts/digest-selftest.mjs
 *
 * 日报是唯一「每天主动出现在管理层眼前」的东西，数字口径错了没人会去核对 —— 所以在这里钉死：
 * 等待时长换行、空口径不出现、空日报也要发得出一句话、条数与顺序稳定。
 */
import { waitText, renderDigest } from '../src/main/services/feedback/digestText.ts'

let failed = 0
const log = (ok, name, detail) => {
  if (!ok) failed++
  console.log(`${ok ? '  ok  ' : ' FAIL '} ${name}${detail ? ' — ' + detail : ''}`)
}

console.log('\n[1] 等待时长文案')
log(waitText(0) === '0分钟', '0 → 0分钟', waitText(0))
log(waitText(18 * 60_000) === '18分钟', '18 分钟', waitText(18 * 60_000))
log(waitText(60 * 60_000) === '1小时', '整点不带分钟', waitText(60 * 60_000))
log(waitText(5 * 3600_000 + 20 * 60_000) === '5小时20分', '小时+分钟', waitText(5 * 3600_000 + 20 * 60_000))
log(waitText(26 * 3600_000) === '1天2小时', '跨天', waitText(26 * 3600_000))
log(waitText(48 * 3600_000) === '2天', '整两天', waitText(48 * 3600_000))
log(waitText(-1000) === '0分钟', '负数兜底为 0')

const base = {
  dateLabel: '09-12',
  created: 3,
  resolved: 5,
  aiResolved: 2,
  autoClosed: 3,
  stalled: 1,
  open: 12,
  noReply: 4,
  following: 6,
  overdue: 2,
  doubt: 1,
  topBacklog: [
    { group: '保利星荟店对接群', type: '物流', title: '孜然粉到货', waitText: '2天3小时' },
    { group: '南部店物配对接群', type: '售后', title: '鸡爪到不了', waitText: '1天5小时' }
  ],
  waiting: [{ group: '南部店物配对接群', type: '售后', title: '鸡爪到不了', waitText: '1天5小时' }]
}

console.log('\n[2] 完整日报')
const text = renderDigest(base)
const lines = text.split('\n')
log(lines[0] === '📋 群问题日报 · 09-12', '标题带日期', lines[0])
log(text.includes('新增 3') && text.includes('已解决 5') && text.includes('待处理 12'), '第一行含新增/已解决/待处理')
log(text.includes('AI 判定 2'), 'AI 判定单独计数')
log(text.includes('自动归档 3'), '自动归档单独计数（不混进已解决）')
log(text.includes('已搁置 1'), '搁置单独计数')
log(text.includes('其中无人应 4'), '含无人应')
log(text.includes('跟进超时 2'), '含跟进超时')
log(text.includes('疑似 1'), '含疑似')
log(text.includes('⏰ 积压最久') && text.includes('1. [保利星荟店对接群] 物流·孜然粉到货（等了 2天3小时）'), '积压条目格式')
log(text.includes('🙋 无人应（客户在等）'), '无人应小节')
log(lines.length <= 22, `整体不超过 22 行（手机可读）`, String(lines.length))
log(!text.includes('undefined'), '不出现 undefined')

console.log('\n[3] 空口径不出现 / 空日报也要发')
const quiet = renderDigest({
  ...base,
  created: 0,
  resolved: 0,
  aiResolved: 0,
  autoClosed: 0,
  stalled: 0,
  open: 0,
  noReply: 0,
  following: 0,
  overdue: 0,
  doubt: 0,
  topBacklog: [],
  waiting: []
})
log(!quiet.includes('其中无人应'), '无人应 0 → 不出现')
log(!quiet.includes('AI 判定'), 'AI 判定 0 → 不出现')
log(!quiet.includes('自动归档'), '自动归档 0 → 不出现')
log(!quiet.includes('已搁置'), '搁置 0 → 不出现')
log(!quiet.includes('跟进超时'), '超时 0 → 不出现')
log(!quiet.includes('⏰'), '没有积压 → 不出小节')
log(quiet.includes('今天没有待处理问题 ✓'), '全空时给一句「今天没问题」（证明任务还活着）')

console.log('\n[4] 极端值')
const neg = renderDigest({ ...base, created: -1 })
log(neg.includes('新增 -1'), '异常数字原样透出（便于发现统计 bug，不静默吞掉）')

console.log('\n[5] 稳定性')
log(renderDigest(base) === renderDigest(base), '同输入同输出（无随机/无时间依赖）')

console.log(failed === 0 ? '\n全部通过 ✅' : `\n${failed} 项未通过 ❌`)
process.exit(failed === 0 ? 0 : 1)