#!/usr/bin/env node
/**
 * 共性问题聚合自检（纯函数，零依赖）：
 *   node --experimental-strip-types scripts/batch-signals-selftest.mjs
 */
import { findBatchSignals } from '../src/shared/batchSignals.ts'

let failed = 0
const log = (ok, name, detail) => {
  if (!ok) failed++
  console.log(`${ok ? '  ok  ' : ' FAIL '} ${name}${detail ? ' — ' + detail : ''}`)
}
const day = 24 * 3600_000
const base = Date.parse('2026-10-17T09:00:00+08:00')
const it = (id, title, customers, over = {}) => ({
  id,
  type: '售后',
  title,
  occurAt: base + id * day,
  customers,
  ...over
})

console.log('\n[1] 同商品多客户 → 命中')
{
  const s = findBatchSignals([
    it(1, '猪蹄包装破损', ['客户A']),
    it(2, '猪蹄偏小过烂', ['客户B']),
    it(3, '猪蹄胀气', ['客户C'])
  ])
  log(
    s.length === 1 && s[0].token === '猪蹄',
    'top signal 猪蹄',
    JSON.stringify(s.map((x) => x.token))
  )
  log(s[0].customers.length === 3 && s[0].count === 3, '3 客户 / 3 条')
}

console.log('\n[2] 只有同一客户 → 不是共性问题')
{
  const s = findBatchSignals([it(1, '猪蹄包装破损', ['客户A']), it(2, '猪蹄偏小过烂', ['客户A'])])
  log(s.length === 0, '单客户不聚类')
}

console.log('\n[3] 不同商品/不同类型 → 不合并')
{
  const s = findBatchSignals([
    it(1, '猪蹄包装破损', ['客户A']),
    it(2, '鸡爪包装破损', ['客户B']),
    it(3, '猪蹄价格太贵', ['客户C'], { type: '价格' })
  ])
  log(s.length === 0, '不把泛化词「包装」/不同商品硬并')
}

console.log('\n[4] 超过 7 天窗口 → 不聚类')
{
  const s = findBatchSignals([
    it(1, '猪蹄包装破损', ['客户A']),
    { ...it(2, '猪蹄偏小过烂', ['客户B']), occurAt: base + 10 * day }
  ])
  log(s.length === 0, '跨 10 天不算同一批')
}

console.log('\n[5] 重叠信号只留一条')
{
  const s = findBatchSignals([it(1, '猪蹄包装破损', ['客户A']), it(2, '猪蹄偏小过烂', ['客户B'])])
  log(s.length === 1, '同组议题的多个 bigram 只出一条', JSON.stringify(s.map((x) => x.token)))
}

console.log(failed === 0 ? '\n全部通过 ✅' : '\n' + failed + ' 项未通过 ❌')
process.exit(failed === 0 ? 0 : 1)
