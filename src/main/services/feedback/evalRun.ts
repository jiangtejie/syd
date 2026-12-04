import { analyzeLlmIssues } from './llmExtract'
import { fmtRow, type LlmRow } from './shared'
import {
  scoreEvalCase,
  summarizeEval,
  type EvalCaseScore,
  type EvalExpectation,
  type EvalPrediction,
  type EvalSummary
} from './evalScore'
import { createAiProvider, readProviderConfig } from '../ai/provider'
import type { ChatMessage, FeedbackIssueType } from '../../../shared/types'

/**
 * 群问题提取评测跑批（需要 AI 通道，不写库）。
 *
 * 输入是一组「固定聊天样本 + 期望议题」，逐样本调用生产同一条 analyzeLlmIssues，
 * 再按 evalScore 的同一性判据打分。用于 prompt/模型变更前后的离线回归；
 * 不参与启动与调度，只能由 IPC/脚本显式触发。
 */

export interface EvalMessageInput {
  /** ISO 时间或毫秒时间戳 */
  time: string | number
  sender: string
  text: string
  isSend?: boolean
  /** 是否我方同事（用于把消息标成「我方同事」而不是客户） */
  team?: boolean
}

export interface EvalCaseInput {
  id: string
  groupName?: string
  messages: EvalMessageInput[]
  expected: Array<{
    type: FeedbackIssueType | string
    title: string
    customers?: string[]
    status?: string
    /** 期望命中的消息行号（0 基） */
    evidence?: number[]
  }>
}

export interface EvalCaseResult {
  id: string
  score: EvalCaseScore
  expected: EvalExpectation[]
  predicted: EvalPrediction[]
  error?: string
}

export interface EvalRunResult {
  ok: boolean
  cases?: EvalCaseResult[]
  summary?: EvalSummary
  model?: string
  error?: string
}

function timeOf(t: string | number): number {
  if (typeof t === 'number') return t
  const parsed = Date.parse(t)
  return Number.isFinite(parsed) ? parsed : 0
}

function toChatMessage(m: EvalMessageInput, i: number): ChatMessage {
  const sender = (m.sender || '').trim() || '客户'
  const username = m.team ? 'team:' + sender : m.isSend ? 'me' : sender
  return {
    localId: i,
    serverId: 'eval-' + i,
    sortSeq: i,
    createTime: timeOf(m.time),
    localType: 1,
    isSend: !!m.isSend,
    senderUsername: username,
    senderNickname: sender,
    parsedContent: m.text,
    senderIsTeam: m.team ? true : undefined
  } as unknown as ChatMessage
}

export async function runFeedbackEval(cases: EvalCaseInput[]): Promise<EvalRunResult> {
  if (!Array.isArray(cases) || cases.length === 0) {
    return { ok: false, error: '没有评测样本' }
  }
  if (!createAiProvider('feedback-eval')) {
    return { ok: false, error: 'AI 未启用或未配置，评测需要真实模型通道' }
  }

  const results: EvalCaseResult[] = []
  for (const c of cases) {
    if (!c || !Array.isArray(c.messages) || c.messages.length === 0) {
      results.push({
        id: String(c?.id ?? '?'),
        score: scoreEvalCase([], []),
        expected: [],
        predicted: [],
        error: '样本为空'
      })
      continue
    }
    try {
      const team = new Set<string>()
      for (const m of c.messages) {
        if (m.team) team.add('team:' + ((m.sender || '').trim() || '客户'))
      }
      const msgs = c.messages.map((m, i) => toChatMessage(m, i))
      const rows: LlmRow[] = msgs.map((m) => fmtRow(m, team))
      const issues = await analyzeLlmIssues('eval', c.id, c.groupName || c.id, rows, [], [], [], [])
      const predicted: EvalPrediction[] = issues.map((it) => ({
        type: it.type,
        title: it.title,
        customers: it.customers,
        status: it.resolved ? '已解决' : it.followUp ? '跟进中' : '未处理',
        evidenceTimes: it.msgs.map((x) => x.time)
      }))
      const expected: EvalExpectation[] = c.expected.map((e) => ({
        type: e.type,
        title: e.title,
        customers: e.customers,
        status: e.status,
        evidenceTimes: (e.evidence ?? [])
          .filter((idx) => Number.isInteger(idx) && idx >= 0 && idx < msgs.length)
          .map((idx) => msgs[idx].createTime)
      }))
      results.push({
        id: c.id,
        score: scoreEvalCase(expected, predicted),
        expected,
        predicted
      })
    } catch (e) {
      results.push({
        id: c.id,
        score: scoreEvalCase([], []),
        expected: [],
        predicted: [],
        error: e instanceof Error ? e.message : String(e)
      })
    }
  }

  const healthy = results.filter((r) => !r.error)
  return {
    ok: true,
    cases: results,
    // 出错样本不计入汇总，避免把「调用失败」当成「没有误报」而抬高准确率
    summary: summarizeEval(healthy.map((r) => r.score)),
    model: readProviderConfig().model
  }
}
