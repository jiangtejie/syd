#!/usr/bin/env node
/**
 * 关闭方式标签自检（纯函数，零依赖）：
 *   node --experimental-strip-types scripts/issue-close-kind-selftest.mjs
 *
 * 口径：只有 manual / ai_resolved 算「已解决」；auto_silent / auto_legacy 是「自动归档」，
 * 不能再和「已解决」混在一起（历史上 214 条 auto_done 都被算成解决，解决率虚高）。
 */
import { statusChip } from '../src/renderer/src/lib/monitorChips.ts'

let failed = 0
const log = (ok, name, detail) => {
  if (!ok) failed++
  console.log(`${ok ? '  ok  ' : ' FAIL '} ${name}${detail ? ' — ' + detail : ''}`)
}

const issue = (over) => ({
  status: 'done',
  followUp: false,
  followUpOverdue: false,
  ...over
})

console.log('\n[1] 真解决 / AI 判定')
log(statusChip(issue({ closeKind: 'manual' })).label === '已解决', 'manual → 已解决')
log(statusChip(issue({ closeKind: 'ai_resolved' })).label === 'AI 判定', 'ai_resolved → AI 判定')
log(statusChip(issue({ closeKind: undefined, autoDone: false })).label === '已解决', '老数据无 kind 且非自动 → 已解决')

console.log('\n[2] 自动归档不再冒充已解决')
log(statusChip(issue({ closeKind: 'auto_silent' })).label === '自动归档', 'auto_silent → 自动归档')
log(statusChip(issue({ closeKind: 'auto_legacy' })).label === '自动归档', 'auto_legacy → 自动归档')
log(statusChip(issue({ closeKind: undefined, autoDone: true })).label === '自动归档', '老 autoDone → 自动归档')

console.log('\n[3] 搁置与进行中')
log(statusChip(issue({ status: 'stalled' })).label === '已搁置', 'stalled → 已搁置')
log(
  statusChip(issue({ status: 'open', followUp: true, followUpOverdue: false })).label === '跟进中',
  'open + followUp → 跟进中'
)
log(
  statusChip(issue({ status: 'open', followUp: true, followUpOverdue: true })).label === '跟进超时',
  'open + 超时 → 跟进超时'
)

console.log(failed === 0 ? '\n全部通过 ✅' : '\n' + failed + ' 项未通过 ❌')
process.exit(failed === 0 ? 0 : 1)
