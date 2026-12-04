import type { LandedResult } from './guard'

/**
 * 发送后轮询"到底落地了没有"（纯逻辑 + 注入依赖，可离线自检）。
 *
 * 抽出来的原因：这段循环是整条链路里最"接得错就出错"的一层——它决定一次发送被记成
 * verified / unverified / missing / unverifiable 中的哪一种，而这四种结论分别对应
 * "成功"、"成功但没确认"、"失败并计熔断"、"无法校验且不计数"。以前它埋在 sendService 里，
 * 只能靠真机试，现在读库函数与时钟都由调用方注入，四种结论都能用假数据钉住。
 *
 * 两条硬规则：
 * 1. **读不到 ≠ 没变化**：read() 返回 null 只代表这一次看不见，全部轮询都看不见才算
 *    unverifiable（不计熔断）；
 * 2. **判据只看"水位之后有没有新我方消息"**，不看 create_time 与本地时钟的差值——微信的
 *    create_time 是服务端时间，机器时钟差几秒就会把刚发的消息筛掉。
 */

export type LandedStatus = 'verified' | 'unverified' | 'missing' | 'unverifiable'

export interface LandedOutcome {
  status: LandedStatus
  reason?: string
  /** 轮询了几次（日志/自检用：判断该不该调间隔） */
  polls: number
}

export interface PollLandedOptions<M> {
  /** 读一次该会话最近消息；返回 null 表示这一次读失败（库不可读） */
  read: () => M[] | null
  /** 对一批消息做判定（纯函数，见 guard.ts 的 checkTextLanded / checkFileLanded） */
  judge: (msgs: M[]) => LandedResult
  now: () => number
  sleep: (ms: number) => Promise<void>
  /** 轮询间隔；调用方负责别设得太小（每次读库都要开关 SQLCipher 库） */
  intervalMs: number
  /** 总预算；0 表示只读一次 */
  timeoutMs: number
}

export async function pollLanded<M>(opts: PollLandedOptions<M>): Promise<LandedOutcome> {
  const interval = Math.max(1, opts.intervalMs)
  const timeout = Math.max(0, opts.timeoutMs)
  const deadline = opts.now() + timeout
  let polls = 0
  let last: LandedResult | null = null
  let readable = false

  for (;;) {
    polls += 1
    let msgs: M[] | null = null
    try {
      msgs = opts.read()
    } catch {
      msgs = null // 读失败按"这一轮没看见"处理，不把异常当成"没发出去"
    }
    if (msgs) {
      last = opts.judge(msgs)
      readable = true
    }
    if (last && last.matched) return { status: 'verified', polls }

    const left = deadline - opts.now()
    if (left <= 0) break
    await opts.sleep(Math.min(interval, left))
  }

  if (!readable) return { status: 'unverifiable', reason: '发送后微信库不可读，无法确认', polls }
  if (last && last.newOutgoing) {
    return { status: 'unverified', reason: '会话里出现了新的我方消息，但内容未精确匹配', polls }
  }
  return {
    status: 'missing',
    reason: '发送后 ' + Math.round(timeout / 1000) + ' 秒内该会话没有出现新的我方消息',
    polls
  }
}
