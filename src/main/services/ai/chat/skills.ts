import { listFeedbackIssues } from '../../feedback/analyzer'
import { listIssuesByGroup, searchIssues, setIssueStatus } from '../../../db/repos/issueRepo'
import { listTeamMembers } from '../../../db/repos/teamRepo'
import { issueStatusLabel } from '../issueLabel'
import { getSessions, getMessages } from '../../wechat/wxService'
import { listSnsMoments } from '../../wechat/snsService'
import { getDb } from '../../../db/database'
import { digestSessions, searchMessages } from '../../../db/searchStore'
import { resolveDigestWindow } from '../../search/timeWindow'
import { searchStatus } from '../../search/indexer'
import { enqueueSend } from '../../send/sendService'
import { fmtStamp } from '../../../../shared/monitorMetrics'
import { sendAgentEnabled } from '../sendGate'
import type { ChatMessage } from '../../../../shared/types'

/**
 * AI 助手工具注册表(内置业务 skill)。
 * 查询工具全部只读;唯一写工具 send_message 需人工确认(总开关/审批开关见 sendGate)。
 * MCP(P1)将注册为 kind:'mcp' 的同一形态工具。
 */

export interface ToolCtx {
  wxid: string
  /** 当前正在对话的微信会话 id(群聊时用于读取该群问题/消息) */
  sessionId?: string
  /**
   * 本轮的取消信号（用户点「停止」时中止）。
   *
   * 为什么工具要拿到它：LLM 流的 abort 只能停住「模型还在说话」这一段；
   * 生图 / 子模型调用 / 封面渲染这类**工具内部的慢动作**不接信号的话，
   * 用户点了停止还要干等十几秒到两分钟 —— 实测就是「点了停止没停」。
   */
  signal?: AbortSignal
}

/** 轻量参数声明(原生 function-calling 生成精确 JSON Schema;JSON 协议仍靠 description) */
export interface ToolParamDecl {
  type?: 'string' | 'number' | 'boolean' | 'enum' | 'number_array' | 'string_array' | 'json'
  required?: boolean
  desc?: string
  /** type='enum' 时的可选值 */
  enum?: string[]
}

export interface ToolDef {
  name: string
  kind: 'builtin' | 'skill' | 'mcp'
  /** 给 LLM 的描述(含 args 示例) */
  description: string
  /** 参数声明(可选;缺省则原生通道给宽松 object schema) */
  params?: Record<string, ToolParamDecl>
  /** 需要人工确认后执行(发消息/外部写类) */
  confirm?: boolean
  /** 依赖微信账号上下文:wxid 为空的会话(IM 等外部渠道)执行时返回占位说明 */
  needsWx?: boolean
  run: (ctx: ToolCtx, args: Record<string, unknown>) => Promise<string>
}

/** 由轻量声明生成 OpenAI function-calling 参数 schema */
export function schemaFromParams(
  params: Record<string, ToolParamDecl> | undefined
): Record<string, unknown> {
  if (!params || Object.keys(params).length === 0) {
    // 无声明:仅声明 object 类型即可。不写 additionalProperties(true),
    // 部分 OpenAI 兼容网关会拒绝显式的 additionalProperties 字段(400)。
    return { type: 'object' }
  }
  const properties: Record<string, unknown> = {}
  const required: string[] = []
  for (const [name, p] of Object.entries(params)) {
    const prop: Record<string, unknown> = {}
    if (p.type === 'enum') {
      prop.type = 'string'
      if (p.enum && p.enum.length > 0) prop.enum = p.enum
    } else if (p.type === 'number_array') {
      prop.type = 'array'
      prop.items = { type: 'number' }
    } else if (p.type === 'string_array') {
      prop.type = 'array'
      prop.items = { type: 'string' }
    } else if (p.type) {
      prop.type = p.type
    }
    if (p.desc) prop.description = p.desc
    properties[name] = prop
    if (p.required) required.push(name)
  }
  const schema: Record<string, unknown> = { type: 'object', properties }
  if (required.length > 0) schema.required = required
  return schema
}

/** 单条微信消息转可读文本(助手展示用,不依赖解析对象内部形态) */
function msgText(m: ChatMessage): string {
  const p = m.parsedContent
  if (typeof p === 'string') return p || '[文本]'
  if (p && typeof p === 'object') {
    const t = (p as { text?: unknown }).text
    if (typeof t === 'string' && t) return t
  }
  if (m.localType === 3) return '[图片]'
  if (m.localType === 34) return '[语音]'
  if (m.localType === 43) return '[视频]'
  if (m.localType === 47) return '[表情]'
  return '[消息]'
}

function issueLine(
  it: {
    status: string
    type: string
    severity?: string
    needConfirm?: boolean
    title: string
    occurAt: number
    groupName?: string
    groupUsername?: string
    msgCount?: number
    assignee?: string
    autoDone?: boolean
    followUp?: boolean
    followUpOverdue?: boolean
    archivedFrom?: string
  },
  withGroup: boolean
): string {
  const sev = it.severity && it.severity !== '一般' ? `【${it.severity}】` : ''
  const g = withGroup ? `(群:${it.groupName || it.groupUsername || '-'})` : ''
  return `- [${issueStatusLabel(it)}] ${sev}${it.type} ${it.title} ${g} 首现 ${fmtStamp(it.occurAt)}${
    it.msgCount ? `,${it.msgCount} 条证据` : ''
  }${it.assignee ? `,跟进人 ${it.assignee}` : ',未指派'}`
}

export const BUILTIN_TOOLS: ToolDef[] = [
  {
    name: 'query_issues',
    kind: 'builtin',
    needsWx: true,
    params: {
      q: { type: 'string', desc: '关键词(标题/摘要/类型)' },
      status: { type: 'string', desc: 'open|done|stalled|archived' },
      severity: { type: 'string', desc: '紧急|高|一般' },
      limit: { type: 'number', desc: '最多返回条数(1-15)' }
    },
    description:
      '按关键词/类型/状态/严重度查询本账号记录的问题(监控/群问题同源)。' +
      'args: {"q":"关键词(可空)","status":"open|done|stalled|archived(可空)","severity":"紧急|高|一般(可空)","limit":5}',
    run: async (ctx, args) => {
      const limit = Math.min(Math.max(Math.floor(Number(args.limit) || 5), 1), 15)
      const q = String(args.q || '').trim()
      let list = listFeedbackIssues(ctx.wxid)
      const status = String(args.status || '')
      if (status) list = list.filter((i) => i.status === status)
      const sev = String(args.severity || '')
      if (sev) list = list.filter((i) => (i.severity ?? '一般') === sev)
      if (q) {
        const k = q.toLowerCase()
        list = list.filter(
          (i) =>
            i.title.toLowerCase().includes(k) ||
            (i.summary ?? '').toLowerCase().includes(k) ||
            i.type.includes(q)
        )
      }
      if (list.length === 0) return '没有匹配的问题记录。'
      return list
        .slice(0, limit)
        .map((it) => issueLine(it, true))
        .join('\n')
    }
  },
  {
    name: 'query_group_issues',
    kind: 'builtin',
    needsWx: true,
    params: {
      group: { type: 'string', desc: '群 username(空=当前会话)' },
      limit: { type: 'number', desc: '最多返回条数(1-15)' }
    },
    description:
      '读取指定群(或当前聊天对象)记录的问题,待处理优先。' +
      'args: {"group":"群username(可空,空=当前会话)","limit":8}',
    run: async (ctx, args) => {
      const group = String(args.group || '') || ctx.sessionId || ''
      if (!group || !group.includes('@chatroom')) {
        return '未指定有效群会话(需 @chatroom 形式的 username)。'
      }
      const limit = Math.min(Math.max(Math.floor(Number(args.limit) || 8), 1), 15)
      const issues = listIssuesByGroup(ctx.wxid, group)
      if (issues.length === 0) return '该群近期没有记录到问题。'
      const score: Record<string, number> = { open: 0, stalled: 1, done: 2, archived: 3 }
      return issues
        .sort((a, b) => score[a.status] - score[b.status] || b.occurAt - a.occurAt)
        .slice(0, limit)
        .map((it) => issueLine(it, false))
        .join('\n')
    }
  },
  {
    name: 'search_issue_history',
    kind: 'builtin',
    needsWx: true,
    params: {
      q: { type: 'string', required: true, desc: '搜索关键词' },
      limit: { type: 'number', desc: '最多返回条数(1-10)' }
    },
    description:
      '关键词搜索历史客户问题(跨群),用于判断客户是否提过类似诉求、上次怎么处理。' +
      'args: {"q":"关键词","limit":5}',
    run: async (ctx, args) => {
      const q = String(args.q || '').trim()
      if (!q) return '缺少关键词 q。'
      const limit = Math.min(Math.max(Math.floor(Number(args.limit) || 5), 1), 10)
      const issues = searchIssues(ctx.wxid, q, limit)
      if (issues.length === 0) return `没有找到与「${q}」相关的历史问题。`
      return issues.map((it) => issueLine(it, true)).join('\n')
    }
  },
  {
    name: 'list_team_members',
    kind: 'builtin',
    needsWx: true,
    description: '列出已标记的团队客服成员名单(我方同事,其发言不是客户诉求)。args: {}',
    run: async (ctx) => {
      const members = listTeamMembers(ctx.wxid)
      if (members.length === 0) return '当前没有标记任何团队客服成员。'
      return members
        .map((m) => `- ${m.label || m.username}${m.label ? `（${m.username}）` : ''}`)
        .join('\n')
    }
  },
  {
    name: 'monitor_summary',
    kind: 'builtin',
    needsWx: true,
    params: { limit: { type: 'number', desc: '最多列出关注条目数' } },
    description:
      '读取问题监控概览(正式口径,排除疑似):待处理/跟进中/跟进超时/紧急与高危数/今日新增/疑似数,并列出最需关注的若干条。args: {"limit":5}',
    run: async (ctx, args) => {
      const limit = Math.min(Math.max(Math.floor(Number(args.limit) || 5), 1), 10)
      const all = listFeedbackIssues(ctx.wxid)
      const formal = all.filter((i) => !i.needConfirm)
      const open = formal.filter((i) => i.status === 'open')
      const urgent = open.filter((i) => i.severity === '紧急')
      const high = open.filter((i) => i.severity === '高')
      const followOverdue = open.filter((i) => i.followUpOverdue)
      const pending = open.filter((i) => !i.followUp)
      const following = open.filter((i) => i.followUp && !i.followUpOverdue)
      const doubt = all.filter((i) => i.needConfirm && i.status === 'open')
      const dayStart = new Date()
      dayStart.setHours(0, 0, 0, 0)
      const todayNew = formal.filter((i) => i.createdAt >= dayStart.getTime()).length
      const lines = [
        `待处理(未回复) ${pending.length} 条;跟进中 ${following.length} 条;跟进超时 ${followOverdue.length} 条;`,
        `紧急待办 ${urgent.length} 条;高危 ${high.length} 条;今日新增 ${todayNew} 条;疑似待确认 ${doubt.length} 条。`
      ]
      const focus = [...urgent, ...high, ...followOverdue]
      if (focus.length > 0) {
        lines.push('最需关注:')
        const seen = new Set<number>()
        for (const it of [...urgent, ...high, ...followOverdue]) {
          if (seen.has(it.id)) continue
          seen.add(it.id)
          lines.push(issueLine(it, true))
          if (lines.length >= limit + 4) break
        }
      }
      return lines.join('\n')
    }
  },
  {
    name: 'customer_lookup',
    kind: 'builtin',
    needsWx: true,
    params: { name: { type: 'string', desc: '客户名称或 username(空=当前会话对象)' } },
    description:
      '按名称或 username 查询客户/群资料(微信会话派生):显示名/备注/未读/最后消息时间/消息摘要。' +
      'args: {"name":"客户名称或username(可空,空=当前会话对象)"}',
    run: async (ctx, args) => {
      const res = getSessions(ctx.wxid)
      if (!res.ok || !res.sessions) return '无法读取会话列表(账号未连接或数据未就绪)。'
      const name = String(args.name || '')
        .trim()
        .toLowerCase()
      const session =
        (name
          ? res.sessions.find(
              (s) =>
                (s.displayName || '').toLowerCase() === name ||
                (s.nickname || '').toLowerCase() === name ||
                (s.remark || '').toLowerCase() === name ||
                s.username.toLowerCase() === name
            )
          : ctx.sessionId
            ? res.sessions.find((s) => s.username === ctx.sessionId)
            : undefined) || undefined
      if (!session) {
        return name ? `未找到与「${name}」匹配的会话。` : '未指定名称且当前不在会话中。'
      }
      return [
        `- 显示名:${session.displayName || session.username}`,
        session.nickname ? `- 昵称:${session.nickname}` : '',
        session.remark ? `- 备注:${session.remark}` : '',
        `- 类型:${session.isGroup ? '群聊' : session.isOfficialAccount ? '公众号' : '个人'}${
          session.isWeCom ? '(企微)' : ''
        }`,
        `- 未读 ${session.unreadCount} 条;最后消息时间 ${fmtStamp(session.lastTimestamp)}`,
        session.summary ? `- 最近消息摘要:${session.summary}` : ''
      ]
        .filter(Boolean)
        .join('\n')
    }
  },
  {
    name: 'recent_messages',
    kind: 'builtin',
    needsWx: true,
    params: {
      sessionId: { type: 'string', desc: '会话 username(空=当前会话)' },
      limit: { type: 'number', desc: '最近 N 条(1-30)' }
    },
    description:
      '读取指定会话(或当前聊天对象)最近消息文本,用于了解刚发生/正在讨论的内容。' +
      'args: {"sessionId":"会话username(可空,空=当前会话)","limit":10}',
    run: async (ctx, args) => {
      const sessionId = String(args.sessionId || '') || ctx.sessionId || ''
      if (!sessionId) return '未指定会话。'
      const limit = Math.min(Math.max(Math.floor(Number(args.limit) || 10), 1), 30)
      const res = getMessages(ctx.wxid, sessionId, limit)
      if (!res.ok || !res.messages || res.messages.length === 0) return '该会话暂无消息。'
      return res.messages
        .map((m) => {
          const who = m.isSend ? '我方' : m.senderNickname || m.senderUsername || '未知'
          const t = new Date(m.createTime)
          const hm = `${String(t.getHours()).padStart(2, '0')}:${String(t.getMinutes()).padStart(
            2,
            '0'
          )}:${String(t.getSeconds()).padStart(2, '0')}`
          return `${hm} ${who}: ${msgText(m)}`
        })
        .join('\n')
    }
  },
  {
    name: 'search_messages',
    kind: 'builtin',
    needsWx: true,
    params: {
      query: {
        type: 'string',
        required: true,
        desc: '检索词（中文 ≥2 字；2 字走 LIKE，3 字以上走全文索引）'
      },
      session: { type: 'string', desc: '限定会话：显示名/备注/username（空=整个账号）' },
      days: { type: 'number', desc: '只看最近 N 天（默认 30，最大 365）' },
      sender: { type: 'string', desc: '限定发送人（显示名/username）' },
      limit: { type: 'number', desc: '最多返回几条（1-30，默认 12）' }
    },
    description:
      '检索历史聊天记录（跨会话，按时间倒序）。用于回答「之前谁说过…」「上周关于…的消息」' +
      '「这个客户以前提过什么」这类需要翻历史的问题。返回行含时间/会话/发送人/命中摘要，可直接引用。' +
      'args: {"query":"孜然粉","days":30,"limit":12}',
    run: async (ctx, args) => {
      const query = String(args.query ?? '').trim()
      if (!query) return '缺少参数 query（要检索的关键词）。'
      const days = Math.min(Math.max(Math.floor(Number(args.days) || 30), 1), 365)
      const limit = Math.min(Math.max(Math.floor(Number(args.limit) || 12), 1), 30)
      const sinceMs = Date.now() - days * 86_400_000

      // session 允许传显示名/备注，转成 username 再进 SQL
      let sessionId: string | undefined
      const wanted = String(args.session ?? '').trim()
      if (wanted) {
        if (wanted.includes('@chatroom') || wanted.startsWith('wxid_')) sessionId = wanted
        else {
          const res = getSessions(ctx.wxid)
          const hit = res.ok
            ? res.sessions?.find(
                (s) =>
                  s.displayName === wanted ||
                  s.nickname === wanted ||
                  s.remark === wanted ||
                  s.displayName?.includes(wanted) ||
                  s.username === wanted
              )
            : undefined
          if (!hit) return `未找到与「${wanted}」匹配的会话（可先用 search 不带 session 检索）。`
          sessionId = hit.username
        }
      }

      const r = searchMessages(getDb(), ctx.wxid, { query, sessionId, sinceMs, limit: limit * 3 })
      if (!r.ok) return `检索失败：${r.error ?? '未知原因'}`
      const sender = String(args.sender ?? '')
        .trim()
        .toLowerCase()
      const hits = (
        sender
          ? r.hits.filter(
              (h) =>
                h.senderName.toLowerCase().includes(sender) || (h.isSend && 'my'.includes(sender))
            )
          : r.hits
      ).slice(0, limit)

      if (hits.length === 0) {
        const st = searchStatus(ctx.wxid)
        if (st.messages === 0) {
          return '历史消息索引还没建立（刚连接账号时会后台回填最近 30 天）。请稍后再试，或告诉用户「索引正在建立」。'
        }
        return `最近 ${days} 天内没有匹配「${query}」的消息（索引现有 ${st.messages} 条，可放大 days 再试）。`
      }
      const pad = (n: number): string => String(n).padStart(2, '0')
      return hits
        .map((h) => {
          const d = new Date(h.ts)
          const stamp = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
          return `${stamp} [${h.sessionName}] ${h.senderName}: ${h.snippet}`
        })
        .join('\n')
    }
  },
  {
    name: 'messages_digest',
    kind: 'builtin',
    needsWx: true,
    params: {
      date: { type: 'string', desc: 'today / yesterday / YYYY-MM-DD（默认今天）' },
      days: { type: 'number', desc: '最近 N 天（优先于 date，1-90）' },
      only_unanswered: { type: 'boolean', desc: '只列「最后一条是客户发的」会话（谁在等我回）' },
      max_sessions: { type: 'number', desc: '最多几个会话（1-20，默认 6）' },
      per_session: { type: 'number', desc: '每会话最多几条消息（1-50，默认 12）' }
    },
    description:
      '按时间窗汇总每个会话最近的消息（跨会话）。用于回答「今天谁找过我」「今天发生了什么」' +
      '「哪些客户在等我回」这类需要先扫一遍再总结的问题。only_unanswered=true 时只保留最后一条是客户发的会话。' +
      'args: {"date":"today","only_unanswered":true}',
    run: async (ctx, args) => {
      const days = Number(args.days) || 0
      const win = resolveDigestWindow({ date: String(args.date ?? ''), days })
      if (!win.ok) return win.error ?? '时间范围无效'
      const maxSessions = Math.min(Math.max(Math.floor(Number(args.max_sessions) || 6), 1), 20)
      const perSession = Math.min(Math.max(Math.floor(Number(args.per_session) || 12), 1), 50)
      const onlyUnanswered = args.only_unanswered === true
      const idxState = searchStatus(ctx.wxid)
      if (idxState.messages === 0) {
        return idxState.pending > 0
          ? '历史消息索引正在建立（还有 ' + idxState.pending + ' 个会话待回填），稍后再试。'
          : '历史消息索引为空：请先连接微信账号，后台会回填最近 30 天。'
      }
      const sessions = digestSessions(getDb(), ctx.wxid, {
        sinceMs: win.sinceMs,
        untilMs: win.untilMs,
        maxSessions,
        perSession,
        onlyUnanswered
      })
      if (sessions.length === 0) {
        return `${win.label}没有${onlyUnanswered ? '等你回复的' : ''}消息。`
      }
      const total = sessions.reduce((n, s) => n + s.count, 0)
      const lines: string[] = [
        `时间范围：${win.label} · ${sessions.length} 个会话 · ${total} 条消息` +
          (onlyUnanswered ? '（只列最后一条是客户的会话）' : '')
      ]
      const clip = (t: string, n: number): string => (t.length > n ? t.slice(0, n) + '…' : t)
      sessions.forEach((sg, i) => {
        const isGroup = sg.sessionId.includes('@chatroom')
        lines.push(
          '',
          `[${i + 1}] ${sg.sessionName}（${isGroup ? '群' : '单聊'}，${sg.count} 条，最后：${sg.lastIsSend ? '我方' : '客户'}）`
        )
        for (const m of sg.messages) {
          if (!m.text) continue // 图片/视频等只用于判定最后发送方，不进摘要正文
          const d = new Date(m.ts)
          const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
          lines.push(`${hm} ${m.senderName}: ${clip(m.text, 120)}`)
        }
      })
      // 工作台的证据/工具输出上限是 4000 字符；这里主动收口，避免尾部被静默截断
      let text = lines.join('\n')
      if (text.length > 3800) text = `${text.slice(0, 3800)}\n…（已截断：缩小时间窗或减少会话数）`
      return text
    }
  },
  {
    name: 'search_status',
    kind: 'builtin',
    needsWx: true,
    description:
      '查看历史消息索引状态：已索引条数/会话数/还有多少会话在回填。用户问「历史能搜到吗/索引好了吗」时用。args: {}',
    run: async (ctx) => {
      const st = searchStatus(ctx.wxid)
      if (!st.enabled)
        return '历史消息索引已在设置里关闭（search.enabled=0），只能读每个会话最近的消息。'
      if (st.messages === 0) {
        return st.pending > 0
          ? `索引正在建立：还有 ${st.pending} 个会话待回填，稍后再试。`
          : '索引为空：请先在设置里连接微信账号（连接后会后台回填最近 30 天）。'
      }
      return `历史消息索引：${st.messages} 条 / ${st.sessions} 个会话；待回填 ${st.pending} 个；最近一条 ${fmtStamp(st.lastTs)}`
    }
  },
  {
    name: 'query_moments',
    kind: 'builtin',
    needsWx: true,
    params: {
      username: { type: 'string', desc: '发布者 wxid（先用 customer_lookup 解析客户）' },
      keyword: { type: 'string', desc: '动态正文关键词' },
      days: { type: 'number', desc: '最近 N 天（1-365，可空）' },
      limit: { type: 'number', desc: '最多返回条数（1-15，默认 8）' }
    },
    description:
      '只读查询本机缓存的微信朋友圈动态（发布者/关键词/时间），返回时间、作者、正文摘要、' +
      '图片/视频数量、点赞与评论数。用于回答“某人最近发过什么/朋友圈里提到 X/最近谁有动态”。' +
      '只读：不会点赞、评论或发送；朋友圈数据来自本机 sns.db，可能不完整。' +
      'args: {"username":"wxid_xxx(可空)","keyword":"新品(可空)","days":7,"limit":8}',
    run: async (ctx, args) => {
      const limit = Math.min(Math.max(Math.floor(Number(args.limit) || 8), 1), 15)
      const username = String(args.username || '').trim()
      const keyword = String(args.keyword || '').trim()
      const days = Math.min(Math.max(Math.floor(Number(args.days) || 0), 0), 365)
      const now = Math.floor(Date.now() / 1000)
      const since = days > 0 ? now - days * 86400 : 0

      // days 过滤在解析后做：先多取一些（本机一般只有几十到几百条）
      const fetchLimit = days > 0 ? 100 : limit
      const res = listSnsMoments(ctx.wxid, {
        limit: fetchLimit,
        offset: 0,
        username: username || undefined,
        keyword: keyword || undefined
      })
      if (!res.ok) return `朋友圈读取失败：${res.error || '未知错误'}`
      const all = res.moments ?? []
      const matched = (since > 0 ? all.filter((m) => m.createTime >= since) : all).slice(0, limit)
      if (matched.length === 0) {
        return days > 0
          ? `最近 ${days} 天没有匹配的朋友圈动态（本机 sns.db 只含已同步的缓存）。`
          : '没有匹配的朋友圈动态（本机 sns.db 只含已同步的缓存）。'
      }
      const clip = (t: string, n: number): string => (t.length > n ? t.slice(0, n) + '…' : t)
      const fmtTime = (ts: number): string => {
        const d = new Date(ts * 1000)
        const p = (n: number): string => String(n).padStart(2, '0')
        return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
      }
      const lines: string[] = [
        `朋友圈（本机缓存 ${res.total ?? all.length} 条，本次展示 ${matched.length} 条）` +
          (days > 0 ? `，最近 ${days} 天` : '')
      ]
      matched.forEach((m, i) => {
        const video = m.media.filter((x) => x.kind === 'video').length
        const image = m.media.length - video
        const media = m.media.length > 0 ? `图片${image}/视频${video}` : ''
        const body =
          m.content ||
          (m.share ? `[分享] ${m.share.title}` : m.media.length > 0 ? '[图片/视频]' : '[空]')
        const counts = `赞${m.likes.length}/评${m.comments.length}`
        lines.push(
          `${i + 1}. ${fmtTime(m.createTime)} ${m.nickname}：${clip(body, 120)}` +
            `（${[media, counts].filter(Boolean).join('，')}）`
        )
      })
      let text = lines.join('\n')
      if (text.length > 3800) text = `${text.slice(0, 3800)}\n…（已截断：缩小时间窗或减少条数）`
      return text
    }
  },
  {
    name: 'send_message',
    kind: 'builtin',
    needsWx: true,
    confirm: true,
    params: {
      target: { type: 'string', required: true, desc: '接收方:客户/群的显示名或 username' },
      text: { type: 'string', required: true, desc: '要发送的文本内容(≤2000 字)' }
    },
    description:
      '向指定客户/群发送一条文本消息(写操作,执行前需人工确认;受发送频控/熔断/审计约束)。' +
      'target 用客户或群的显示名/备注/昵称或 username(不确定时先用 customer_lookup/recent_messages 确认)。' +
      'args: {"target":"客户显示名","text":"消息内容"}',
    run: async (ctx, args) => {
      if (!sendAgentEnabled()) {
        return '智能体发送未开启(设置 → 发送 → 智能体发送开关)。请告知用户需先在软件中开启。'
      }
      const target = String(args.target || '').trim()
      const text = String(args.text || '').trim()
      if (!target) return '缺少参数 target(接收方)。'
      if (!text) return '缺少参数 text(消息内容)。'
      if (text.length > 2000) return 'text 过长(最多 2000 字),请精简后重试。'
      if (!(ctx.wxid || '').trim()) return '当前未绑定微信账号,无法发送消息。'
      const res = getSessions(ctx.wxid)
      if (!res.ok || !res.sessions) {
        return '无法读取会话列表(账号未连接或数据未就绪),暂不能发送。'
      }
      const k = target.toLowerCase()
      const hit = res.sessions.find(
        (s) =>
          (s.displayName || '').toLowerCase() === k ||
          (s.nickname || '').toLowerCase() === k ||
          (s.remark || '').toLowerCase() === k ||
          s.username.toLowerCase() === k
      )
      if (!hit) {
        const names = res.sessions
          .slice(0, 60)
          .filter((s) =>
            ((s.displayName || '') + (s.remark || '') + (s.nickname || ''))
              .toLowerCase()
              .includes(k)
          )
          .slice(0, 3)
          .map((s) => s.displayName || s.username)
        return `未找到会话「${target}」。${names.length > 0 ? `相近的会话:${names.join('、')}` : '可先用 customer_lookup 确认名称后重试。'}`
      }
      const targetName = hit.displayName || hit.remark || hit.nickname || hit.username
      const r = await enqueueSend({
        wxid: ctx.wxid,
        sessionId: hit.username,
        targetName,
        text,
        mode: 'confirm',
        source: 'agent'
      })
      if (r.ok && r.status === 'sent') {
        return `已发送给「${targetName}」${r.verified ? '(校验通过)' : '(待校验)'}。`
      }
      return `发送失败:${r.error ?? '未知原因'}`
    }
  },

  /* ── 问题处理(写操作;执行前按「工具审批策略」确认,完全访问模式直通) ── */

  {
    name: 'resolve_issue',
    kind: 'builtin',
    needsWx: true,
    confirm: true,
    params: {
      issue_id: {
        type: 'number',
        required: true,
        desc: '问题 id(来自 query_issues/monitor_summary)'
      },
      note: { type: 'string', desc: '处理说明(可空)' }
    },
    description:
      '把一条问题标记为「已解决」(写操作,需按审批策略确认)。' +
      'args: {"issue_id":12,"note":"已电话沟通"}',
    run: async (ctx, args) => {
      const id = Number(args?.issue_id)
      if (!Number.isFinite(id) || id <= 0) return '缺少参数 issue_id(问题 id)。'
      let hit: { type: string; title: string } | null = null
      try {
        hit = listFeedbackIssues(ctx.wxid).find((i) => i.id === id) ?? null
      } catch {
        /* 读取失败不影响标记 */
      }
      setIssueStatus(id, 'done')
      const note = String(args?.note ?? '').trim()
      return `问题 #${id}${hit ? `(${hit.type} ${hit.title})` : ''} 已标记为已解决${note ? `,说明:${note}` : ''}。`
    }
  },
  {
    name: 'stall_issue',
    kind: 'builtin',
    needsWx: true,
    confirm: true,
    params: {
      issue_id: { type: 'number', required: true, desc: '问题 id' },
      note: { type: 'string', desc: '搁置原因(可空)' }
    },
    description:
      '把一条问题标记为「已搁置」(写操作,需按审批策略确认)。args: {"issue_id":12,"note":"客户暂不需要"}',
    run: async (_ctx, args) => {
      const id = Number(args?.issue_id)
      if (!Number.isFinite(id) || id <= 0) return '缺少参数 issue_id(问题 id)。'
      setIssueStatus(id, 'stalled')
      const note = String(args?.note ?? '').trim()
      return `问题 #${id} 已标记为已搁置${note ? `,原因:${note}` : ''}。`
    }
  }
]

export const ALL_TOOLS: ToolDef[] = BUILTIN_TOOLS

export function findTool(name: string): ToolDef | undefined {
  return ALL_TOOLS.find((t) => t.name === name)
}
