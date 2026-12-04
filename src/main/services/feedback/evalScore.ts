import {
  evidenceOverlap,
  identityOverlap,
  titleSimilarity,
  topicSame,
  type TopicFacts
} from './issueSimilarity.ts'
import type { FeedbackIssueType } from '../../../shared/types'

/**
 * 群问题提取评测（纯函数，零 IO）。
 *
 * 为什么要有它：此前「准确度」靠注释里的几次人工观察（37 条 open、阈值 0.40/0.60），
 * prompt 或模型一换就没人知道变好还是变差。这里把「期望议题」与「模型提取结果」
 * 做一对一匹配，产出 precision / recall / F1 / 类型准确率 / 状态准确率 / 证据召回，
 * 供 scripts/feedback-eval-run.mjs 在固定样本上跑回归。
 *
 * 匹配复用生产同一条同一性判据（topicSame），避免评测口径与合并口径分叉。
 */

export interface EvalExpectation {
  type: FeedbackIssueType | string
  title: string
  customers?: string[]
  /** 未处理 | 跟进中 | 已解决（缺省 = 不考核状态） */
  status?: string
  /** 期望命中的消息时间（由样本里的 evidence 行号映射而来） */
  evidenceTimes: number[]
}

export interface EvalPrediction {
  type: FeedbackIssueType | string
  title: string
  customers?: string[]
  status?: string
  evidenceTimes: number[]
}

export interface EvalCaseScore {
  expected: number
  predicted: number
  matched: number
  precision: number
  recall: number
  f1: number
  /** 匹配上的议题里类型正确的条数 */
  typeHits: number
  /** 匹配上的议题里状态正确的条数 */
  statusHits: number
  /** 参与状态考核的条数（期望里给了 status 的） */
  statusChecked: number
  /** 期望证据行被预测证据覆盖的比例（0~1；期望无 evidence 时记 1） */
  evidenceRecall: number
  /** 期望为空（不是问题）却提取出议题的条数 */
  noiseFalsePositives: number
}

function facts(x: {
  type: string
  title: string
  customers?: string[]
  evidenceTimes: number[]
}): TopicFacts {
  const times = x.evidenceTimes.filter((t) => Number.isFinite(t))
  return {
    title: x.title,
    type: x.type,
    customers: x.customers,
    evidenceTimes: times,
    // 同一性判据的「同客户+同类型+时间邻近」兜底需要 occurAt；评测里取最早证据时间
    occurAt: times.length > 0 ? Math.min(...times) : undefined
  }
}

function pct(n: number, d: number): number {
  return d > 0 ? n / d : 1
}

/**
 * 单样本打分。匹配规则：同一条同一性判据（标题相似 / 证据重叠 / 同客户+同类型），
 * 且一期望最多匹配一预测、一预测最多匹配一期望（一对一，避免一条预测被重复计分）。
 */
export function scoreEvalCase(
  expected: EvalExpectation[],
  predicted: EvalPrediction[]
): EvalCaseScore {
  const used = new Set<number>()
  let matched = 0
  let typeHits = 0
  let statusHits = 0
  let statusChecked = 0
  let evidenceHit = 0
  let evidenceTotal = 0

  for (const e of expected) {
    const eTimes = Array.from(new Set(e.evidenceTimes))
    evidenceTotal += eTimes.length
    let best = -1
    let bestScore = -1
    for (let i = 0; i < predicted.length; i++) {
      if (used.has(i)) continue
      const p = predicted[i]
      const ef = facts(e)
      const pf = facts(p)
      // 与生产默认一致：允许「同客户+同类型+6h 内」的措辞漂移；跨客户仍不靠时间硬并
      const m = topicSame(ef, pf, { maxTimeGapMs: 6 * 3600_000 })
      // 评测补充：生产判据偏保守（标题必须≥0.40），但「同类型 + 同客户/证据 + 6h 内」
      // 已足以认定是同一条；否则 r20 这类措辞差异会被误记成漏提。
      let same = m.same
      let strong = m.strong
      // 类型是否一致交给 typeAccuracy 单独扣分；这里只要「同客户/证据/标题 + 6h 内」
      // 足以认定是同一条，避免把「类型判错」同时算成漏提 + 误报（双重扣分）。
      if (!same) {
        const title = titleSimilarity(e.title, p.title)
        const shared = evidenceOverlap(ef.evidenceTimes, pf.evidenceTimes).shared
        const identity = identityOverlap(ef, pf)
        const near =
          ef.occurAt !== undefined &&
          pf.occurAt !== undefined &&
          Math.abs(ef.occurAt - pf.occurAt) <= 6 * 3600_000
        if (near && (shared >= 1 || (identity && title >= 0.2) || title >= 0.3)) {
          same = true
          strong = false
        }
      }
      if (!same) continue
      // 类型一致优先；其次强判据；最后证据覆盖更多者优先
      const shared = eTimes.filter((t) => p.evidenceTimes.includes(t)).length
      const score =
        (p.type === e.type ? 4 : 0) + (strong ? 2 : 1) + pct(shared, Math.max(eTimes.length, 1))
      if (score > bestScore) {
        bestScore = score
        best = i
      }
    }
    if (best < 0) {
      // 未匹配的期望：证据完全没被覆盖
      continue
    }
    used.add(best)
    matched++
    const p = predicted[best]
    if (p.type === e.type) typeHits++
    if (e.status) {
      statusChecked++
      if ((p.status ?? '') === e.status) statusHits++
    }
    const pTimes = new Set(p.evidenceTimes)
    evidenceHit += eTimes.filter((t) => pTimes.has(t)).length
  }

  const precision = pct(matched, predicted.length)
  const recall = pct(matched, expected.length)
  const f1 = precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : 0
  return {
    expected: expected.length,
    predicted: predicted.length,
    matched,
    precision,
    recall,
    f1,
    typeHits,
    statusHits,
    statusChecked,
    evidenceRecall: pct(evidenceHit, evidenceTotal),
    noiseFalsePositives: expected.length === 0 ? predicted.length : 0
  }
}

export interface EvalSummary {
  cases: number
  expected: number
  predicted: number
  matched: number
  precision: number
  recall: number
  f1: number
  typeAccuracy: number
  statusAccuracy: number
  evidenceRecall: number
  noiseFalsePositives: number
}

/** 跨样本汇总（micro 平均：按条数加权，而不是按样本平均） */
export function summarizeEval(scores: EvalCaseScore[]): EvalSummary {
  if (scores.length === 0) {
    return {
      cases: 0,
      expected: 0,
      predicted: 0,
      matched: 0,
      precision: 0,
      recall: 0,
      f1: 0,
      typeAccuracy: 0,
      statusAccuracy: 0,
      evidenceRecall: 0,
      noiseFalsePositives: 0
    }
  }
  const sum = scores.reduce(
    (a, s) => ({
      expected: a.expected + s.expected,
      predicted: a.predicted + s.predicted,
      matched: a.matched + s.matched,
      typeHits: a.typeHits + s.typeHits,
      statusHits: a.statusHits + s.statusHits,
      statusChecked: a.statusChecked + s.statusChecked,
      evidenceRecall: a.evidenceRecall + s.evidenceRecall,
      noiseFalsePositives: a.noiseFalsePositives + s.noiseFalsePositives,
      cases: a.cases + 1
    }),
    {
      cases: 0,
      expected: 0,
      predicted: 0,
      matched: 0,
      typeHits: 0,
      statusHits: 0,
      statusChecked: 0,
      evidenceRecall: 0,
      noiseFalsePositives: 0
    }
  )
  const precision = pct(sum.matched, sum.predicted)
  const recall = pct(sum.matched, sum.expected)
  return {
    cases: sum.cases,
    expected: sum.expected,
    predicted: sum.predicted,
    matched: sum.matched,
    precision,
    recall,
    f1: precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : 0,
    typeAccuracy: pct(sum.typeHits, sum.matched),
    statusAccuracy: pct(sum.statusHits, sum.statusChecked),
    evidenceRecall: pct(sum.evidenceRecall, sum.cases),
    noiseFalsePositives: sum.noiseFalsePositives
  }
}

/** 百分比展示（评测脚本/日志共用） */
export function fmtPct(v: number): string {
  return (v * 100).toFixed(1) + '%'
}
