#!/usr/bin/env node
/**
 * 评测打分器自检（纯函数，零依赖）：
 *   node --experimental-strip-types scripts/feedback-eval-selftest.mjs
 */
import { scoreEvalCase, summarizeEval } from '../src/main/services/feedback/evalScore.ts'

let failed = 0
const log = (ok, name, detail) => {
  if (!ok) failed++
  console.log(`${ok ? '  ok  ' : ' FAIL '} ${name}${detail ? ' — ' + detail : ''}`)
}
const near = (a, b) => Math.abs(a - b) < 0.001

const exp = (over = {}) => ({
  type: '售后',
  title: '猪蹄包装破损待补发',
  status: '跟进中',
  evidenceTimes: [1000, 2000],
  ...over
})
const pred = (over = {}) => ({
  type: '售后',
  title: '猪蹄包装破损待补发',
  status: '跟进中',
  evidenceTimes: [1000, 2000],
  ...over
})

console.log('\n[1] 完全命中')
{
  const s = scoreEvalCase([exp()], [pred()])
  log(near(s.precision, 1) && near(s.recall, 1) && near(s.f1, 1), 'P/R/F1 = 1')
  log(s.typeHits === 1 && s.statusHits === 1, '类型/状态命中')
  log(near(s.evidenceRecall, 1), '证据全覆盖')
}

console.log('\n[2] 多提一条 → 精确率下降')
{
  const s = scoreEvalCase([exp()], [pred(), pred({ title: '另一个问题', evidenceTimes: [3000] })])
  log(near(s.precision, 0.5) && near(s.recall, 1), 'P=0.5 R=1', `P=${s.precision} R=${s.recall}`)
}

console.log('\n[3] 漏提一条 → 召回下降')
{
  const s = scoreEvalCase([exp(), exp({ title: '鸡爪化冻', evidenceTimes: [4000] })], [pred()])
  log(near(s.precision, 1) && near(s.recall, 0.5), 'P=1 R=0.5', `P=${s.precision} R=${s.recall}`)
}

console.log('\n[4] 类型错了但仍在同一条')
{
  const s = scoreEvalCase([exp()], [pred({ type: '物流' })])
  log(s.matched === 1 && s.typeHits === 0, '匹配成功但类型不加分')
}

console.log('\n[5] 状态错了')
{
  const s = scoreEvalCase([exp()], [pred({ status: '未处理' })])
  log(s.statusHits === 0 && s.statusChecked === 1, '状态准确率 0')
}

console.log('\n[6] 不是问题却提了 → 噪音误报')
{
  const s = scoreEvalCase([], [pred()])
  log(
    near(s.precision, 0) && near(s.recall, 1) && s.noiseFalsePositives === 1,
    'precision=0 + noiseFP=1'
  )
}

console.log('\n[7] 标题不同，同客户+同类型+证据重叠仍能匹配')
{
  const s = scoreEvalCase(
    [exp({ title: '猪蹄有问题', customers: ['牛厨'] })],
    [pred({ title: '猪蹄需要补发', customers: ['牛厨'] })]
  )
  log(s.matched === 1, '按同一性判据匹配', s.matched)
}

console.log('\n[8] 汇总按条数加权')
{
  const s = summarizeEval([
    scoreEvalCase([exp()], [pred()]),
    scoreEvalCase([exp(), exp({ title: '鸡爪化冻', evidenceTimes: [4000] })], [pred()])
  ])
  log(s.expected === 3 && s.predicted === 2 && s.matched === 2, '期望3/提取2/命中2')
  log(
    near(s.precision, 1) && near(s.recall, 2 / 3),
    'P=1 R=0.667',
    `P=${s.precision} R=${s.recall}`
  )
}

console.log(failed === 0 ? '\n全部通过 ✅' : '\n' + failed + ' 项未通过 ❌')
process.exit(failed === 0 ? 0 : 1)
