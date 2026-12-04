#!/usr/bin/env node
/**
 * 群问题提取评测（需要先以调试端口启动应用）：
 *   node scripts/feedback-eval-run.mjs [fixture.json] [--only id1,id2] [--repeat N] [--out result.json]
 *
 * 前置：应用以 --remote-debugging-port=9223 启动。
 * 逐样本调用生产同一条 LLM 提取链路（不写库），输出 P/R/F1、类型/状态准确率、证据召回。
 * --repeat 用于抵消模型随机性；--out 落一份趋势 JSON（多轮汇总 + 每轮 summary）。
 */
import { mkdirSync, readFileSync, writeFileSync } from 'fs'
import { dirname, resolve } from 'path'

const argv = process.argv.slice(2)
let fixtureArg = ''
let onlyArg = ''
let repeat = 1
let outArg = ''
for (let i = 0; i < argv.length; i++) {
  const a = argv[i]
  if (a === '--repeat') {
    repeat = Math.max(1, Math.min(10, Math.floor(Number(argv[++i]) || 1)))
    continue
  }
  if (a === '--out') {
    outArg = argv[++i] || ''
    continue
  }
  if (a === '--only') {
    onlyArg = argv[++i] || ''
    continue
  }
  if (!fixtureArg) fixtureArg = a
  else if (!onlyArg) onlyArg = a
}

const fixturePath = resolve(fixtureArg || 'scripts/fixtures/feedback-eval-cases.json')
let cases
try {
  cases = JSON.parse(readFileSync(fixturePath, 'utf8'))
} catch (e) {
  console.error('读取样本失败：' + (e instanceof Error ? e.message : String(e)))
  process.exit(2)
}

const selected = onlyArg ? cases.filter((c) => onlyArg.split(',').includes(c.id)) : cases
if (selected.length === 0) {
  console.error('没有匹配的样本 id：' + onlyArg)
  process.exit(2)
}

const pct = (v) => (Number(v) * 100).toFixed(1) + '%'

async function runOnce() {
  const targets = await (await fetch('http://127.0.0.1:9223/json')).json().catch(() => null)
  const page = targets?.find((x) => x.type === 'page')
  if (!page) throw new Error('连不上 9223 的渲染进程：请先用 --remote-debugging-port=9223 启动应用')

  const ws = new WebSocket(page.webSocketDebuggerUrl)
  await new Promise((res, rej) => {
    ws.onopen = res
    ws.onerror = rej
  })
  let id = 0
  const pending = new Map()
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data)
    if (m.id && pending.has(m.id)) {
      pending.get(m.id)(m)
      pending.delete(m.id)
    }
  }
  const send = (method, params) =>
    new Promise((res) => {
      const i = ++id
      pending.set(i, res)
      ws.send(JSON.stringify({ id: i, method, params }))
    })

  const expr = `(async () => {
    const cases = ${JSON.stringify(selected)}
    return await window.api.cs.issue.runEval(cases)
  })()`
  const r = await send('Runtime.evaluate', {
    expression: expr,
    awaitPromise: true,
    returnByValue: true,
    timeout: 900000
  })
  ws.close()

  const out = r.result?.result?.value
  if (!out) throw new Error('评测调用没有返回：' + JSON.stringify(r).slice(0, 800))
  if (!out.ok) throw new Error('评测失败：' + (out.error || '未知错误'))
  return out
}

const runs = []
let model = ''
for (let n = 1; n <= repeat; n++) {
  console.log(`\n===== 第 ${n}/${repeat} 轮 =====`)
  const out = await runOnce()
  model = out.model || model
  runs.push(out)
  const s = out.summary
  console.log(
    `P=${pct(s.precision)} R=${pct(s.recall)} F1=${pct(s.f1)} 类型=${pct(
      s.typeAccuracy
    )} 状态=${pct(s.statusAccuracy)} 证据=${pct(s.evidenceRecall)} 噪音=${s.noiseFalsePositives}`
  )
  if (repeat === 1) {
    for (const c of out.cases || []) {
      const sc = c.score
      console.log(
        `[${c.id}] P=${pct(sc.precision)} R=${pct(sc.recall)} F1=${pct(sc.f1)} 期望=${sc.expected} 提取=${sc.predicted} 命中=${sc.matched}`
      )
      if (c.error) console.log('  ! ' + c.error)
      console.log(
        '  期望：' + (c.expected.map((e) => `${e.type}·${e.title}`).join(' / ') || '（不是问题）')
      )
      console.log(
        '  提取：' + (c.predicted.map((p) => `${p.type}·${p.title}`).join(' / ') || '（无）')
      )
    }
  } else {
    for (const c of out.cases || []) {
      if (c.error || c.score.f1 < 1) {
        console.log(
          `  [${c.id}] F1=${pct(c.score.f1)} 期望=${c.score.expected} 提取=${c.score.predicted}${
            c.error ? ' ! ' + c.error : ''
          }`
        )
      }
    }
  }
}

const keys = [
  'precision',
  'recall',
  'f1',
  'typeAccuracy',
  'statusAccuracy',
  'evidenceRecall',
  'noiseFalsePositives'
]
const average = {}
for (const k of keys) {
  average[k] = runs.reduce((sum, r) => sum + Number(r.summary[k] || 0), 0) / runs.length
}
if (runs.length > 1) {
  console.log('\n===== 多轮平均 =====')
  console.log(
    `P=${pct(average.precision)} R=${pct(average.recall)} F1=${pct(average.f1)} 类型=${pct(
      average.typeAccuracy
    )} 状态=${pct(average.statusAccuracy)} 证据=${pct(average.evidenceRecall)} 噪音=${average.noiseFalsePositives.toFixed(
      2
    )}`
  )
}

if (outArg) {
  const outPath = resolve(outArg)
  mkdirSync(dirname(outPath), { recursive: true })
  const archive = {
    at: new Date().toISOString(),
    fixture: fixturePath,
    only: onlyArg || null,
    model,
    repeat,
    runs: runs.map((r) => ({
      summary: r.summary,
      failures: (r.cases || [])
        .filter((c) => c.error || c.score.f1 < 1)
        .map((c) => ({ id: c.id, f1: c.score.f1, error: c.error || null }))
    })),
    average: runs.length > 1 ? average : undefined
  }
  writeFileSync(outPath, JSON.stringify(archive, null, 2) + '\n')
  console.log('\n结果已写入：' + outPath)
}
