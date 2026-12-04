/**
 * 发送前的目标校验与发送后文本比对（**纯函数**，可自检）。
 *
 * 为什么必须有这一层：发消息靠「微信搜索框粘会话名 → 回车」打开会话，
 * 而回车打开的是**第一个匹配结果** —— 群名重名/前缀相同/改名时会直接发进错群，发出去收不回。
 * 这里在注入之前把「这次搜索会不会命中别的会话」判掉；判定完全离线，便于回归。
 */

export interface GuardSession {
  username: string
  displayName: string
}

/** 微信搜索框对超长会话名会截断，所以注入用的搜索词也截断到 30 字（与 injector 保持一致） */
export const SEARCH_MAX = 30

export interface TargetDecision {
  ok: boolean
  /** 实际用于注入的会话名（优先取会话列表里的真实展示名） */
  name: string
  error?: string
  /** 通过时的说明（写日志，便于事后复盘） */
  note?: string
}

/** 归一化会话名：去空白/零宽字符，统一全角空格 */
export function normalizeName(name: string): string {
  return (name || '')
    .replace(/[\u200b-\u200d\ufeff]/g, '')
    .replace(/[\s\u3000]+/g, ' ')
    .trim()
}

/** 注入用的搜索词（与 injector.ts 的截断口径一致） */
export function searchKey(name: string): string {
  const n = normalizeName(name)
  return n.length > SEARCH_MAX ? n.slice(0, SEARCH_MAX) : n
}

/**
 * 选择要发送的目标会话名，并判断「这次搜索唯一吗」。
 *
 * 判定规则（任一命中即拒绝，宁可让人手动发，也不能发错群）：
 * 1. 存在**同名**会话（归一化后完全一致，但不是同一个会话）；
 * 2. 存在**截断后撞车**的会话（前 30 字相同，如两个长名群共享前缀）；
 * 3. 存在**包含关系**的会话（别的会话名包含搜索词，或搜索词包含别的会话名）——
 *    微信搜索是模糊匹配，这种最容易误命中；短名群（如「宜家」）尤其危险。
 */
export function pickUniqueTarget(
  sessions: GuardSession[],
  sessionId: string,
  requestedName: string
): TargetDecision {
  const key = searchKey(requestedName)
  if (!key) return { ok: false, name: requestedName, error: '会话名为空，无法定位目标会话' }

  const hit = sessions.find((s) => s.username === sessionId)
  const resolved = normalizeName(hit?.displayName || '') || normalizeName(requestedName)
  const keyOfResolved = searchKey(resolved)
  const others = sessions.filter((s) => s.username !== sessionId)

  const sameName = others.filter((s) => normalizeName(s.displayName) === resolved)
  if (sameName.length > 0) {
    return {
      ok: false,
      name: resolved,
      error: `有 ${sameName.length} 个同名会话（${sameName
        .slice(0, 3)
        .map((s) => s.displayName)
        .join('、')}），搜索会命中第一个 —— 为避免发错群，请手动发送或先给会话改名`
    }
  }

  const prefixClash = others.filter((s) => searchKey(s.displayName) === keyOfResolved)
  if (prefixClash.length > 0) {
    return {
      ok: false,
      name: resolved,
      error: `会话名前 ${SEARCH_MAX} 字与其它会话相同（${prefixClash
        .slice(0, 3)
        .map((s) => s.displayName)
        .join('、')}），搜索无法区分 —— 请手动发送`
    }
  }

  const contained = others.filter((s) => {
    const n = normalizeName(s.displayName)
    if (!n) return false
    return n.includes(keyOfResolved) || keyOfResolved.includes(n)
  })
  if (contained.length > 0) {
    return {
      ok: false,
      name: resolved,
      error: `搜索词「${keyOfResolved}」可能命中别的会话（${contained
        .slice(0, 3)
        .map((s) => s.displayName)
        .join('、')}）—— 请手动发送或给会话改名`
    }
  }

  return {
    ok: true,
    name: keyOfResolved,
    note: hit
      ? '目标会话在当前列表中且搜索唯一'
      : '目标会话不在当前列表（可能刚建/已改名），按搜索唯一性放行'
  }
}

/* ── 风控闸门（同样是纯函数，可自检） ──
 *
 * 发得对不对（上面）之外，还要管「发得像不像人」：同一会话连发、同一条文案群发，
 * 是服务器侧最容易识别为营销号的两个特征。两者都只做**拒绝**，不做排队等待——
 * 队列是串行的，等 90 秒会把后面所有任务一起拖住，而且渲染端 60s 就超时了。
 */

/**
 * 同会话连发判定。
 *
 * 为什么不是「两条之间必须隔 N 秒」：客户追问、客服补一条，人 20 秒内回两条完全正常，
 * 硬间隔会把正常客服一起挡住。反过来，机器在同一会话里短时间内连发很多条才是特征。
 * 口径因此是「窗口内最多连发 maxInWindow 条」：窗口 90 秒 + 上限 3 条，人不会被挡，
 * 机器连发第 4 条即拦截。
 */
export interface BurstDecision {
  ok: boolean
  /** 窗口内已发出的条数（不含本次） */
  count: number
  /** 窗口内最早那条滑出窗口还需多少秒（拦截时提示「再等 N 秒」） */
  waitSec: number
}

export function sessionBurstCheck(
  sentTimes: number[],
  now: number,
  windowSec: number,
  maxInWindow: number
): BurstDecision {
  const times = (sentTimes || []).filter((t) => typeof t === 'number' && Number.isFinite(t))
  if (!windowSec || windowSec <= 0 || !maxInWindow || maxInWindow <= 0) {
    return { ok: true, count: times.length, waitSec: 0 }
  }
  const windowMs = windowSec * 1000
  const inWindow = times.filter((t) => now - t < windowMs).sort((a, b) => a - b)
  if (inWindow.length < maxInWindow) return { ok: true, count: inWindow.length, waitSec: 0 }
  // 最早那条滑出窗口后，就能再发一条
  const waitSec = Math.max(1, Math.ceil((inWindow[0] + windowMs - now) / 1000))
  return { ok: false, count: inWindow.length, waitSec }
}

/** 内容重复率判定：窗口内同一内容已发往多少个会话 */
export interface DupDecision {
  ok: boolean
  /** 窗口内已收到该内容的会话数（不含本次目标） */
  sessions: number
}

/**
 * 比较用 normalizeForCompare（去空白/零宽、只比前 80 字）：同一条文案换个称呼前缀
 * 也会被认成同一条，正合风控口径。maxSessions<=0 表示不限制。
 */
export function contentDupCheck(
  rows: Array<{ sessionId: string; message: string }>,
  message: string,
  maxSessions: number
): DupDecision {
  const key = normalizeForCompare(message)
  if (!key) return { ok: true, sessions: 0 }
  const seen = new Set<string>()
  for (const r of rows) {
    if (!r || !r.sessionId) continue
    const other = normalizeForCompare(r.message)
    if (!other || other !== key) continue
    seen.add(r.sessionId)
  }
  const sessions = seen.size
  if (!maxSessions || maxSessions <= 0) return { ok: true, sessions }
  return { ok: sessions < maxSessions, sessions }
}

/** 发送后比对的归一化：去空白与零宽字符，只比前 80 字（微信可能截断/换行） */
export function normalizeForCompare(text: string): string {
  return (text || '')
    .replace(/[\u200b-\u200d\ufeff]/g, '')
    .replace(/\s+/g, '')
    .slice(0, 80)
}

/** 库里最近的我方消息是否就是这条（双向包含，容忍前缀/尾注差异） */
export function textMatchesSent(outgoing: string, sent: string): boolean {
  const a = normalizeForCompare(outgoing)
  const b = normalizeForCompare(sent)
  if (!a || !b) return false
  return a.includes(b) || b.includes(a)
}

/* ── 发送后校验：水位（watermark） ──
 *
 * 为什么不是"发完立刻查最近 30 条里有没有相似文本"：微信落库是异步的，注入返回时新行
 * 往往还没进库，于是"刚发完"被记成失败、连发两条就触发熔断。也不能用"两分钟内这个会话
 * 有我方任意一条消息"兜底——那是把失败记成成功，比误报更危险。
 *
 * 正确做法是发送前拍一个水位，发送后只认**严格越过水位**的新行。水位必须同时记"最大
 * sort_seq"和"该序号上的身份集合"：真实库里 sort_seq 大量并列（同一会话实测最多 8 行
 * 同值），只比 ">" 会把刚发出、恰好落在同一序号上的新行判成旧消息。
 */

export interface WatermarkMessage {
  sortSeq: number
  localId: number
  isSend: boolean
  localType: number
  parsedContent?: string
  rawContent?: string
  fileName?: string
}

export interface SendWatermark {
  /** 基线里的最大 sort_seq */
  maxSeq: number
  /** 基线里 maxSeq 上的 "sortSeq:localId"，用于排除并列序号 */
  ids: string[]
}

export interface LandedResult {
  /** 水位之后出现了内容/类型匹配的我方消息 */
  matched: boolean
  /** 水位之后出现了任意我方消息（内容未必匹配） */
  newOutgoing: boolean
  /** 水位之后的我方消息条数（写日志用） */
  count: number
}

export function messageKey(m: { sortSeq: number; localId: number }): string {
  return m.sortSeq + ':' + m.localId
}

/** 拍水位：最近一批消息的最大序号 + 该序号上的身份集合；空列表返回 null */
export function pickWatermark(msgs: WatermarkMessage[]): SendWatermark | null {
  const list = (msgs || []).filter((m) => m && Number.isFinite(m.sortSeq))
  if (list.length === 0) return null
  let maxSeq = Number.NEGATIVE_INFINITY
  for (const m of list) if (m.sortSeq > maxSeq) maxSeq = m.sortSeq
  const ids: string[] = []
  for (const m of list) {
    if (m.sortSeq === maxSeq) {
      const key = messageKey(m)
      if (!ids.includes(key)) ids.push(key)
    }
  }
  return { maxSeq, ids }
}

/** 这条消息是否严格晚于水位（同序号时靠身份集合区分"本来就有"与"新来的"） */
export function isAfterWatermark(
  m: { sortSeq: number; localId: number },
  wm: SendWatermark | null
): boolean {
  if (!wm || !m || !Number.isFinite(m.sortSeq)) return false
  if (m.sortSeq > wm.maxSeq) return true
  if (m.sortSeq < wm.maxSeq) return false
  return !wm.ids.includes(messageKey(m))
}

/** 水位之后的我方消息 */
export function newOutgoingSince(
  msgs: WatermarkMessage[],
  wm: SendWatermark | null
): WatermarkMessage[] {
  return (msgs || []).filter((m) => m && m.isSend === true && isAfterWatermark(m, wm))
}

/** 文本是否落地：水位之后有我方消息，且正文归一化后能对上 */
export function checkTextLanded(
  msgs: WatermarkMessage[],
  wm: SendWatermark | null,
  text: string
): LandedResult {
  const fresh = newOutgoingSince(msgs, wm)
  const matched = fresh.some((m) => textMatchesSent(m.parsedContent || m.rawContent || '', text))
  return { matched, newOutgoing: fresh.length > 0, count: fresh.length }
}

/**
 * 文件名比较用的键：去空白/零宽、小写、去掉 "[文件]" 前缀、去掉扩展名、去掉微信给同名文件
 * 加的 "(1)" 后缀。
 *
 * 只所以不直接比全名：同名文件会被微信改名成 "报价单(1).xlsx"，全名比不中就把成功记成失败。
 */
function fileKey(s?: string): string {
  let v = (s || '')
    .replace(/[\u200b-\u200d\ufeff]/g, '')
    .replace(/\s+/g, '')
    .toLowerCase()
    .slice(0, 120)
  if (!v) return ''
  if (v.startsWith('[文件]')) v = v.slice(4)
  const dot = v.lastIndexOf('.')
  if (dot > 0) v = v.slice(0, dot)
  v = v.replace(/\((\d+)\)$/, '')
  return v
}

function fileMessageMatches(m: WatermarkMessage, fileName: string): boolean {
  const want = fileKey(fileName)
  if (want.length < 2) return false
  // 只比结构化字段：rawContent 是 XML，拿它比会把整段报文当成名字，误判成"匹配上了"。
  for (const c of [m.fileName, m.parsedContent]) {
    const got = fileKey(c)
    if (got.length < 2) continue
    if (got === want) return true
    if (got.includes(want)) return true
    if (want.includes(got)) return true
  }
  return false
}

/**
 * 附件是否落地。
 * - 图片：库里只有类型与序号，没有文件名 → 只能认"水位之后有我方图片消息"；
 * - 文件：再比对文件名（content / fileName 都可能带着它）；文件名对不上但类型对了，
 *   返回 newOutgoing=true / matched=false，由调用方记"未确认"，不记失败。
 */
export function checkFileLanded(
  msgs: WatermarkMessage[],
  wm: SendWatermark | null,
  kind: 'image' | 'file',
  fileName: string
): LandedResult {
  const fresh = newOutgoingSince(msgs, wm)
  const typed = fresh.filter((m) => (kind === 'image' ? m.localType === 3 : m.localType === 49))
  const matched =
    kind === 'image' ? typed.length > 0 : typed.some((m) => fileMessageMatches(m, fileName))
  return { matched, newOutgoing: fresh.length > 0, count: fresh.length }
}

/* ── 会话复用：上一次打开过、且还没失效的会话 ── */

export interface OpenedChat {
  wxid: string
  sessionId: string
  /** 打开时 OCR 读回的会话标题 */
  title: string
  at: number
}

/**
 * 能不能跳过搜索，直接在"当前已打开的会话"里发。
 *
 * 只放行三条同时成立的情况：同一账号同一会话、有可读标题、还在 TTL 内。TTL 不是安全边界
 * ——脚本命中后仍会重读会话标题并做最近邻比对——它只是"别在明显过期的缓存上白赌一帧"。
 */
export function shouldReuseChat(
  cache: OpenedChat | null | undefined,
  wxid: string,
  sessionId: string,
  now: number,
  ttlMs: number
): boolean {
  if (!cache || ttlMs <= 0) return false
  if (cache.wxid !== wxid || cache.sessionId !== sessionId) return false
  if (!cache.title || !cache.title.trim()) return false
  const age = now - cache.at
  return Number.isFinite(age) && age >= 0 && age <= ttlMs
}

/* ── 失败码 → 重试策略 ──
 *
 * 为什么不再靠字符串正则：旧实现先由 injector 把英文错误翻成中文提示，再由 sendService
 * 用「中英混合正则」反推能不能重试——改一句提示就静默改了重试语义，而且英文分支一条都
 * 命中不了（因为那时已经被翻译过了）。现在脚本给出稳定 code，策略只按 code 查表。
 *
 * retryable 的口径：**只有在"还没按回车"的前提下**才允许重试。脚本的所有失败点都在回车
 * 之前；一旦状态未知（STATE_UNKNOWN/TIMEOUT），重试就等于可能重复发消息。
 *
 * countsTowardsBreaker 的口径：只有"这条链路根本干不了活"的失败才计数。
 * 用户正在操作、锁屏、被遮挡都是一次性的环境问题，计数会让通道停在一个无解的状态。
 */

export interface RetryPolicy {
  /** 这次失败是否可以安全重试 */
  retryable: boolean
  /** 重试前等多久（毫秒） */
  retryAfterMs: number
  /** 是否计入熔断 */
  countsTowardsBreaker: boolean
}

const RETRY_POLICY: Record<string, RetryPolicy> = {
  CLIPBOARD_BUSY: { retryable: true, retryAfterMs: 800, countsTowardsBreaker: false },
  SCREENSHOT_FAILED: { retryable: true, retryAfterMs: 1500, countsTowardsBreaker: false },
  OCR_FAILED: { retryable: true, retryAfterMs: 1500, countsTowardsBreaker: false },
  SEARCH_BOX_UNAVAILABLE: { retryable: true, retryAfterMs: 1500, countsTowardsBreaker: false },
  SEARCH_ROW_UNAVAILABLE: { retryable: true, retryAfterMs: 1500, countsTowardsBreaker: false },
  // 搜索结果是 OCR 读出来的，漏读一行是最常见的瞬时失败：重试一次往往就好了
  SEARCH_ROW_MISSING: { retryable: true, retryAfterMs: 1200, countsTowardsBreaker: false },
  WRONG_CHAT: { retryable: true, retryAfterMs: 1200, countsTowardsBreaker: false },
  FOCUS_STOLEN: { retryable: true, retryAfterMs: 3000, countsTowardsBreaker: false },
  MOUSE_STOLEN: { retryable: true, retryAfterMs: 3000, countsTowardsBreaker: false },
  // 正文没进输入框 = 剪贴板/焦点链路坏了，重试一次之外还要计数：连续两次说明整条链路不可信
  BODY_NOT_IN_INPUT: { retryable: true, retryAfterMs: 1500, countsTowardsBreaker: true },
  // 系统缺中文 OCR 组件：重试无意义，而且每条都等满超时，直接计死
  OCR_MISSING: { retryable: false, retryAfterMs: 0, countsTowardsBreaker: true },
  FOCUS_FAILED: { retryable: false, retryAfterMs: 0, countsTowardsBreaker: false },
  WINDOW_COVERED: { retryable: false, retryAfterMs: 0, countsTowardsBreaker: false },
  USER_ACTIVE: { retryable: false, retryAfterMs: 0, countsTowardsBreaker: false },
  WORKSTATION_LOCKED: { retryable: false, retryAfterMs: 0, countsTowardsBreaker: false },
  MULTI_INSTANCE: { retryable: false, retryAfterMs: 0, countsTowardsBreaker: false },
  WINDOW_NOT_FOUND: { retryable: false, retryAfterMs: 0, countsTowardsBreaker: false },
  FILE_MISSING: { retryable: false, retryAfterMs: 0, countsTowardsBreaker: false },
  // 附件没进输入框（回车未按下）：重试一次往往就能粘上，且这一次什么都没发出去
  ATTACHMENT_MISSING: { retryable: true, retryAfterMs: 1500, countsTowardsBreaker: false },
  // 进程层：回车可能已经按下过，重试 = 可能重复发送
  STATE_UNKNOWN: { retryable: false, retryAfterMs: 0, countsTowardsBreaker: false },
  TIMEOUT: { retryable: false, retryAfterMs: 0, countsTowardsBreaker: false },
  SCRIPT_ERROR: { retryable: false, retryAfterMs: 0, countsTowardsBreaker: false }
}

/** 未知 code 返回 null：调用方据此走"没有 code"的老兜底，而不是猜一个策略 */
export function retryPolicyFor(code?: string | null): RetryPolicy | null {
  if (!code) return null
  const key = code.trim()
  return Object.prototype.hasOwnProperty.call(RETRY_POLICY, key) ? RETRY_POLICY[key] : null
}
