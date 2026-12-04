import type { ChatMessage, SendResult, SendStatusInfo } from '../../../shared/types'
import { sendToChat, sendFileToChat, injectEnabled, type InjectContext } from '../wechat/injector'
import * as wxService from '../wechat/wxService'
import {
  insertSendLog,
  countTodaySent,
  recentSentTimesForSession,
  recentSentRows
} from '../../db/repos/sendLog'
import { getConfigNumber, getConfigBoolean, setConfig } from '../../db/repos/config'
import {
  pickUniqueTarget,
  retryPolicyFor,
  shouldReuseChat,
  pickWatermark,
  checkTextLanded,
  checkFileLanded,
  sessionBurstCheck,
  contentDupCheck,
  type GuardSession,
  type SendWatermark,
  type LandedResult,
  type OpenedChat
} from './guard'
import { createLogger } from '../logging'
import { acquireSendLock } from './lock'

const sendLog = createLogger('send')

/**
 * 发送执行层（T8，方案 §4.5）。
 * - 全局串行队列：注入是独占资源，多任务排队逐个执行
 * - 拟人化延迟：发送前随机 0.9~2.6s
 * - 频控：每日上限（默认 200）
 * - 闭环校验：发完查微信库确认发出/发对，失败熔断
 * - 审计：send_log 落库
 */

export type SendMode = 'manual' | 'confirm' | 'auto'

/** 文件任务载荷(一次一条:图片或普通文件) */
export interface SendFilePayload {
  path: string
  kind: 'image' | 'file'
  /** 用于审计与提示的展示名 */
  name: string
}

interface SendJob {
  wxid: string
  sessionId: string
  targetName: string
  text: string
  file?: SendFilePayload
  mode: SendMode
  source: string
  resolve: (r: SendResult) => void
}

/** 连续校验失败熔断阈值 */
const FAIL_THRESHOLD = 2
/** 队列上限：人工 + AI 工具 + 值班通道都可能入队，堆太多只会雪崩 */
const MAX_QUEUE = 20
/**
 * 闭环校验（水位）。
 *
 * 发送前拍 {最大 sort_seq + 该序号上的身份集合}，发送后轮询，只认**严格越过水位**的
 * 新我方消息——注入返回时微信往往还没落库，所以必须等；而「两分钟内任意我方消息」这种
 * 时间窗兜底会把失败记成成功，已删除（见 guard.ts 的 checkTextLanded）。
 *
 * 间隔/上限可配置：微信库是 SQLCipher，每次读都要开关库，间隔不要调到 200ms 以下。
 */
function verifyIntervalMs(): number {
  return Math.max(200, getConfigNumber('send.verifyIntervalMs', 1000))
}
function verifyTimeoutMs(): number {
  return Math.max(0, getConfigNumber('send.verifyTimeoutMs', 10_000))
}
/** 文件比文本落库慢，给更长的上限 */
function verifyFileTimeoutMs(): number {
  return Math.max(0, getConfigNumber('send.verifyFileTimeoutMs', 12_000))
}

type LandedStatus = 'verified' | 'unverified' | 'missing' | 'unverifiable'

interface LandedOutcome {
  status: LandedStatus
  reason?: string
  /** 轮询了几次（写日志，便于判断该不该调间隔） */
  polls: number
}

const queue: SendJob[] = []
let draining = false
let halted = false
let failStreak = 0
/** 熔断状态是否已从配置读回（模块加载时数据库可能还没就绪，用惰性读数） */
let hydrated = false

/** 熔断是持久状态：重启后必须还在（以前只写不读，重启就自动复活继续发） */
function hydrateOnce(): void {
  if (hydrated) return
  hydrated = true
  try {
    if (getConfigBoolean('send.halted', false)) {
      halted = true
      sendLog.warn('读取到上次的熔断状态：发送保持拦截，确认无误后到「设置 → 发送」复位')
    }
  } catch {
    /* 数据库尚未就绪：下一次调用再试 */
    hydrated = false
  }
}

/**
 * 上一次真正打开的会话（用于"同一会话连发"跳过搜索）。
 * 只在注入成功时记录、失败时清空：窗口状态未明时不该拿旧标题去赌一次复用。
 */
let lastOpenedChat: OpenedChat | null = null

/** 复用窗口秒数（0 = 关闭复用，每次都重新搜索） */
function reuseTtlMs(): number {
  return Math.max(0, getConfigNumber('send.reuseChatSec', 60)) * 1000
}

/** 会话列表短缓存：一轮批量发送不必每个任务都读一次库 */
let sessionsCache: { wxid: string; at: number; list: GuardSession[] } | null = null
const SESSIONS_TTL_MS = 30_000

function guardSessions(wxid: string): GuardSession[] {
  if (
    sessionsCache &&
    sessionsCache.wxid === wxid &&
    Date.now() - sessionsCache.at < SESSIONS_TTL_MS
  ) {
    return sessionsCache.list
  }
  const res = wxService.getSessions(wxid)
  const list: GuardSession[] = res.ok
    ? (res.sessions ?? []).map((s) => ({
        username: s.username,
        displayName: s.displayName || s.nickname || s.remark || s.username
      }))
    : []
  sessionsCache = { wxid, at: Date.now(), list }
  return list
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}

/** 拟人化延迟毫秒（可配置关闭） */
function humanDelay(): number {
  if (!getConfigBoolean('send.humanizeDelay', true)) return 0
  return Math.floor(900 + Math.random() * 1700)
}

function dailyLimit(): number {
  return getConfigNumber('send.dailyLimit', 200)
}

/**
 * 发送前拍水位。读不到库返回 null：调用方据此判「无法校验」，既不误报成功也不计入熔断。
 * skipEnrich=true：只要元信息，别为了校验去开联系人库。
 */
function readWatermark(wxid: string, sessionId: string): SendWatermark | null {
  try {
    const res = wxService.getMessages(wxid, sessionId, 20, undefined, true)
    if (!res.ok || !res.messages) return null
    return pickWatermark(res.messages)
  } catch {
    return null
  }
}

/**
 * 发送后轮询水位，直到判据满足或超时。
 *
 * 判据只看「水位之后有没有出现新我方消息」，不看 create_time 与本地时钟的差值——微信的
 * create_time 是服务端时间，机器时钟有几秒偏差就会把刚发的消息筛掉。
 *
 * 返回四种状态，调用方据此决定「成功 / 未确认 / 失败 / 无法校验」：
 * - verified    : 内容/类型匹配（唯一算真正成功的一种）
 * - unverified  : 有新我方消息但内容没对上 → 记为已发送未确认，不计熔断
 * - missing     : 超时了会话里仍没有新我方消息 → 真失败，计熔断
 * - unverifiable: 发送前没拍成水位，或发送后库一直读不出来 → 乐观记未确认，不计熔断
 */
async function pollLanded(
  wxid: string,
  sessionId: string,
  wm: SendWatermark | null,
  timeoutMs: number,
  judge: (msgs: ChatMessage[]) => LandedResult
): Promise<LandedOutcome> {
  if (!wm) return { status: 'unverifiable', reason: '发送前未能拍下会话水位，无法确认', polls: 0 }
  const interval = verifyIntervalMs()
  const deadline = Date.now() + timeoutMs
  let polls = 0
  let last: LandedResult | null = null
  let readable = false
  for (;;) {
    polls += 1
    try {
      const res = wxService.getMessages(wxid, sessionId, 30, undefined, true)
      if (res.ok && res.messages) {
        last = judge(res.messages)
        readable = true
      }
    } catch {
      /* 这一轮读失败：继续等到 deadline，读库失败本身不算发送失败 */
    }
    if (last && last.matched) return { status: 'verified', polls }
    const left = deadline - Date.now()
    if (left <= 0) break
    await sleep(Math.min(interval, left))
  }
  if (!readable) return { status: 'unverifiable', reason: '发送后微信库不可读，无法确认', polls }
  if (last && last.newOutgoing) {
    return { status: 'unverified', reason: '会话里出现了新的我方消息，但内容未精确匹配', polls }
  }
  return {
    status: 'missing',
    reason: '发送后 ' + Math.round(timeoutMs / 1000) + ' 秒内该会话没有出现新的我方消息',
    polls
  }
}

/**
 * 注入失败里哪些可以安全重试：
 * 只重试「还没进入粘贴正文」的错误（焦点被抢 / 剪贴板占用 / 窗口没找到）——
 * 这类重试不会造成重复发送；而「注入返回成功但校验失败」绝不能重试（可能已经发出去了）。
 */
function isRetryableInjectError(error: string | undefined): boolean {
  if (!error) return false
  // 状态未知(可能已经发出去了)绝不重试:那样就是重复消息
  if (/状态未知/.test(error)) return false
  // 「正文没进输入框」「窗口不可点击」都发生在回车之前 → 重试是安全的；
  // 锁屏不算错误而是环境问题,重试多半还是锁着,交人工。
  return /焦点被抢|剪贴板|未检测到微信窗口|未在限时内响应|超时|微信搜索框没能打开|截图\/识别失败|正文没能进到聊天输入框|微信窗口不可点击|focus stolen|clipboard busy|window not found|search box did not open|wrong chat opened|screenshot failed|ocr failed|body text is not in the chat input|not clickable|timed? ?out/i.test(
    error
  )
}

/**
 * 带一次安全重试的注入。
 *
 * 能不能重试、等多久，一律查 code 表（guard.ts 的 retryPolicyFor）；只有拿不到 code 的
 * 情况（老脚本 / 解析失败）才退回字符串判据。这样改一句提示文案不会悄悄改掉重试语义。
 */
async function injectWithRetry<T extends { ok: boolean; error?: string; code?: string }>(
  run: () => Promise<T>,
  label: string
): Promise<T> {
  const first = await run()
  if (first.ok) return first
  const policy = retryPolicyFor(first.code)
  const retryable = policy ? policy.retryable : isRetryableInjectError(first.error)
  if (!retryable) return first
  const wait = policy ? policy.retryAfterMs : 1500
  sendLog.warn(`注入失败将重试一次（${label}，${first.code ?? 'no-code'}）: ${first.error}`)
  await sleep(wait)
  return run()
}

/**
 * 注入失败是否计入熔断，也只看 code 表。
 *
 * 用户正在操作 / 锁屏 / 被遮挡是一次性的环境问题，拿它们计数会让通道停在一个无解的状态；
 * 而"缺 OCR 组件""正文进不了输入框"说明链路根本干不了活，连续两次就该停下来让人看。
 */
function noteInjectFailure(code: string | undefined): void {
  const policy = retryPolicyFor(code)
  if (!policy?.countsTowardsBreaker) return
  failStreak += 1
  if (failStreak >= FAIL_THRESHOLD) {
    halted = true
    setConfig('send.halted', '1')
    sendLog.error(`注入连续失败（${code}），已熔断：确认环境后到「设置 → 发送」复位`)
  }
}

/**
 * 校验结果 → 发送结果。
 *
 * 只有 missing（超时且确认会话里没有新我方消息）才算失败并计入熔断；读库失败/没拍成水位
 * 记「已发送未确认」——那是我们的观测能力问题，不是微信没发出去，不能拿它触发熔断。
 */
function settleOutcome(v: LandedOutcome, label: string, target: string): SendResult {
  const at = Date.now()
  if (v.status === 'verified') {
    failStreak = 0
    return { ok: true, status: 'sent', verified: true, at }
  }
  if (v.status === 'unverified' || v.status === 'unverifiable') {
    failStreak = 0
    sendLog.info(
      `发送未确认（${v.status}：${v.reason ?? ''}；polls=${v.polls}）${label} target=${target.slice(0, 24)}`
    )
    return {
      ok: true,
      status: 'sent',
      verified: false,
      code: v.status === 'unverified' ? 'VERIFY_UNMATCHED' : 'VERIFY_UNAVAILABLE',
      at
    }
  }
  failStreak += 1
  if (failStreak >= FAIL_THRESHOLD) {
    halted = true
    setConfig('send.halted', '1')
  }
  return {
    ok: false,
    status: 'failed',
    code: 'VERIFY_MISSING',
    error: v.reason || '发送未确认',
    verified: false,
    at
  }
}

/** 审计用失败原因：`CODE · 中文提示`，看板按 code 分组（提示里带窗口标题等诊断信息） */
function formatErrorReason(result: SendResult): string | undefined {
  if (result.code && result.error) return result.code + ' · ' + result.error
  return result.code || result.error
}

async function drain(): Promise<void> {
  if (draining) return
  hydrateOnce()
  draining = true
  while (queue.length > 0) {
    const job = queue.shift()!
    const at = Date.now()
    // 熔断检查
    if (halted) {
      job.resolve({
        ok: false,
        status: 'halted',
        error: '系统已熔断，发送被拦截',
        verified: false,
        at
      })
      continue
    }
    // 频控检查
    if (countTodaySent() >= dailyLimit()) {
      job.resolve({
        ok: false,
        status: 'rejected',
        error: `今日发送已达上限（${dailyLimit()} 条）`,
        verified: false,
        at
      })
      continue
    }
    if (!injectEnabled()) {
      job.resolve({
        ok: false,
        status: 'rejected',
        error: '注入发送已手动关闭',
        verified: false,
        at
      })
      continue
    }

    // 目标唯一性预检：搜索结果第一行未必是目标群，重名/前缀撞车时必须拒绝（否则发错群收不回）
    // 会话名清单同时交给注入脚本：它读完「实际打开的会话标题」后拿这张表做最近邻比对，
    // 比目标更接近别的会话名就中止——这是发错群前的最后一道闸门。
    const sessions = guardSessions(job.wxid)
    const decision = pickUniqueTarget(sessions, job.sessionId, job.targetName)
    const injectCtx: InjectContext = {
      names: sessions.map((s) => s.displayName),
      isGroup: /@chatroom$/i.test(job.sessionId),
      // 同一会话连发：先只读一帧会话标题，证明是它就直接粘贴（省掉两次点击 + 三张截图）；
      // 证明不了就退回完整搜索，一个字都不会打出去。
      assumeOpen: shouldReuseChat(lastOpenedChat, job.wxid, job.sessionId, at, reuseTtlMs())
        ? lastOpenedChat!.title
        : undefined
    }
    if (!decision.ok) {
      sendLog.warn(`发送已拦截（目标不唯一）: ${decision.error ?? ''}`)
      job.resolve({
        ok: false,
        status: 'rejected',
        error: decision.error,
        verified: false,
        at
      })
      continue
    }

    // 审计文案（文件任务记为 [图片]/[文件] + 文件名）：风控两个闸门都要用它
    const auditText = job.file
      ? `[${job.file.kind === 'image' ? '图片' : '文件'}] ${job.file.name}`
      : job.text

    // 风控闸门 1：同会话连发。窗口内最多连发 N 条——机器连发是特征，正常客服（追问/补一条）不会被挡。
    const burstWindowSec = getConfigNumber('send.sessionBurstWindowSec', 90)
    const burstMax = getConfigNumber('send.sessionBurstMax', 3)
    if (burstWindowSec > 0 && burstMax > 0) {
      const burst = sessionBurstCheck(
        recentSentTimesForSession(job.sessionId, at - burstWindowSec * 1000),
        at,
        burstWindowSec,
        burstMax
      )
      if (!burst.ok) {
        const msg =
          '已拦截：该会话 ' +
          burstWindowSec +
          ' 秒内已连发 ' +
          burst.count +
          ` 条（上限 ${burstMax} 条），请 ${burst.waitSec} 秒后再发`
        sendLog.warn(
          `发送已拦截（同会话连发） session=${job.sessionId} count=${burst.count} wait=${burst.waitSec}s`
        )
        job.resolve({ ok: false, status: 'rejected', error: msg, verified: false, at })
        continue
      }
    }

    // 风控闸门 2：内容重复率。同一条文案短时间发给大量会话是风控第一触发点。
    const dupMax = getConfigNumber('send.dupMaxSessions', 20)
    const dupWindowHours = getConfigNumber('send.dupWindowHours', 24)
    if (dupMax > 0) {
      const since = at - Math.max(1, dupWindowHours) * 3600_000
      const dup = contentDupCheck(recentSentRows(since), auditText, dupMax)
      if (!dup.ok) {
        const msg =
          '已拦截：同一内容已在 ' +
          dup.sessions +
          ` 个会话发出（上限 ${dupMax} 个 / ${dupWindowHours} 小时）。如确需群发，请人工逐条发送或调整阈值`
        sendLog.warn(`发送已拦截（内容重复） sessions=${dup.sessions} limit=${dupMax}`)
        job.resolve({ ok: false, status: 'rejected', error: msg, verified: false, at })
        continue
      }
    }

    // 拟人化延迟
    await sleep(humanDelay())

    // 跨进程互斥：注入是"抢键盘 + 改剪贴板"的独占动作。requestSingleInstanceLock 只能防
    // "同一个安装包开两份"，打包版 + 开发版（或两个 Windows 会话）照样会同时驱动同一块桌面，
    // 两边互相抢焦点、互相覆盖剪贴板。拿不到锁就让路——宁可少发一条，也不两个实例同时打字。
    const sendLock = acquireSendLock()
    if (!sendLock) {
      sendLog.warn('另一个实例正在发送，本条让路')
      job.resolve({
        ok: false,
        status: 'rejected',
        code: 'LOCKED_BY_PEER',
        error: '另一个实例正在发送微信消息（发送锁被占用），本条未执行',
        verified: false,
        at
      })
      continue
    }

    let result: SendResult
    /** 注入脚本 OCR 读回的「实际打开会话」,写进日志便于事后审计 */
    let openedChat = ''

    try {
      // 水位必须在注入之前拍：消息一旦发出，库里的顶部就已经包含新行了
      const watermark = readWatermark(job.wxid, job.sessionId)

      if (job.file) {
        const inject = await injectWithRetry(
          () => sendFileToChat(decision.name, job.file!.path, job.file!.kind, injectCtx),
          'file'
        )
        openedChat = inject.opened ?? ''
        // 记住这次真正打开的会话：下一条同会话消息据此决定"读一帧标题就发"还是重新搜索。
        // 注入失败说明窗口状态未明，直接清空——宁可多搜一次，也不拿旧标题去赌。
        lastOpenedChat = inject.ok
          ? {
              wxid: job.wxid,
              sessionId: job.sessionId,
              title: openedChat || decision.name,
              at: Date.now()
            }
          : null
        if (!inject.ok) {
          noteInjectFailure(inject.code)
          result = {
            ok: false,
            status: 'failed',
            code: inject.code,
            error: inject.error || '注入失败',
            verified: false,
            at: Date.now()
          }
        } else {
          const v = await pollLanded(
            job.wxid,
            job.sessionId,
            watermark,
            verifyFileTimeoutMs(),
            (msgs) => checkFileLanded(msgs, watermark, job.file!.kind, job.file!.name)
          )
          result = settleOutcome(v, 'file', decision.name)
        }
      } else {
        const inject = await injectWithRetry(
          () => sendToChat(decision.name, job.text, injectCtx),
          'text'
        )
        openedChat = inject.opened ?? ''
        // 记住这次真正打开的会话：下一条同会话消息据此决定"读一帧标题就发"还是重新搜索。
        // 注入失败说明窗口状态未明，直接清空——宁可多搜一次，也不拿旧标题去赌。
        lastOpenedChat = inject.ok
          ? {
              wxid: job.wxid,
              sessionId: job.sessionId,
              title: openedChat || decision.name,
              at: Date.now()
            }
          : null
        if (!inject.ok) {
          noteInjectFailure(inject.code)
          result = {
            ok: false,
            status: 'failed',
            code: inject.code,
            error: inject.error || '注入失败',
            verified: false,
            at: Date.now()
          }
        } else {
          const v = await pollLanded(
            job.wxid,
            job.sessionId,
            watermark,
            verifyTimeoutMs(),
            (msgs) => checkTextLanded(msgs, watermark, job.text)
          )
          result = settleOutcome(v, 'text', decision.name)
        }
      }
    } catch (e) {
      result = {
        ok: false,
        status: 'failed',
        code: 'SCRIPT_ERROR',
        error: e instanceof Error ? e.message : '发送执行异常',
        verified: false,
        at: Date.now()
      }
    } finally {
      sendLock.release()
    }

    // 审计落库(auditText 在闸门前就算好了,风控用同一份文案)
    insertSendLog({
      sessionId: job.sessionId,
      message: auditText,
      mode: job.mode,
      source: job.source,
      result: result.status,
      errorReason: formatErrorReason(result),
      verified: result.verified,
      createdAt: at
    })
    sendLog.info(
      `发送完成 ${job.source}/${job.mode} target=${job.targetName.slice(0, 24)} item=${auditText.slice(
        0,
        100
      )} => status=${result.status} verified=${result.verified ?? 'n/a'} elapsed=${Date.now() - at}ms${
        openedChat ? ` opened=${openedChat.slice(0, 40)}` : ''
      }${result.error ? ` err=${result.error.slice(0, 200)}` : ''}`
    )

    // 会话间间隔（随机 2.5~7s，仅当还有排队任务时）
    if (queue.length > 0 && getConfigBoolean('send.humanizeDelay', true)) {
      await sleep(Math.floor(2500 + Math.random() * 4500))
    }

    job.resolve(result)
  }
  draining = false
}

/** 入队发送（人工/确认/自动统一走此链路）；队列有上限，满了直接拒绝而不是无限堆积 */
export function enqueueSend(job: Omit<SendJob, 'resolve'>): Promise<SendResult> {
  return new Promise<SendResult>((resolve) => {
    hydrateOnce()
    if (queue.length >= MAX_QUEUE) {
      sendLog.warn(`发送队列已满（${MAX_QUEUE}），拒绝入队 source=${job.source}`)
      resolve({
        ok: false,
        status: 'rejected',
        error: `发送队列已满（${MAX_QUEUE} 条排队中），请稍后再试`,
        verified: false,
        at: Date.now()
      })
      return
    }
    queue.push({ ...job, resolve })
    void drain()
  })
}

/** 入队单条文件/图片发送(与文本同一队列,独占注入资源,统一频控/延迟/审计) */
export function enqueueSendFile(job: Omit<SendJob, 'resolve' | 'text'>): Promise<SendResult> {
  return enqueueSend({ ...job, text: '' })
}

export function resetCircuit(): void {
  halted = false
  failStreak = 0
  setConfig('send.halted', '0')
  sendLog.info('熔断已复位')
}

export function getSendStatus(): SendStatusInfo {
  hydrateOnce()
  return {
    halted,
    queued: queue.length,
    todayCount: countTodaySent(),
    dailyLimit: dailyLimit()
  }
}

/** 关停（退出/用户手动停止）：清空队列，并让每个排队任务都 settle（否则渲染端 invoke 永久挂起） */
export function stopSending(): void {
  halted = true
  for (const job of queue.splice(0)) {
    job.resolve({
      ok: false,
      status: 'halted',
      error: '已停止发送队列',
      verified: false,
      at: Date.now()
    })
  }
}
