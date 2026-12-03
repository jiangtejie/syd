import { app } from 'electron'
import { clipMultiline } from '../../../util/text'
import { getDb } from '../../../db/database'
import { getConfig } from '../../../db/repos/config'
import { listAccounts as listKeyAccounts } from '../../keyStoreService'
import { fmtStamp } from '../../../../shared/monitorMetrics'
import { getSessions } from '../../wechat/wxService'
import type { ToolCtx, ToolDef } from '../chat/skills'

/**
 * L2「软件能力」:把软件自身信息/只读数据做成大模型可调用的工具。
 * - 全部只读,失败降级为“读取失败:…”,绝不让异常中断对话;
 * - 均不依赖 AI 引擎,直接读 repo/服务;无 wxid 依赖的项 IM 通道也可用;
 * - 注册表元数据见 cap/registry.ts SOFTWARE_CAPS,此处只提供可执行 def。
 */

interface WxSessionLite {
  username: string
  displayName?: string
  nickname?: string
  remark?: string
  isGroup?: boolean
  isOfficialAccount?: boolean
  unreadCount?: number
  lastTimestamp?: number
}

/** 安全的只读区段:读取失败返回占位,不抛错 */
function readSessions(wxid: string): {
  ok?: boolean
  sessions?: WxSessionLite[]
  error?: string
} {
  try {
    const res = getSessions(wxid) as unknown as {
      ok?: boolean
      error?: string
      sessions?: WxSessionLite[]
    }
    return res ?? { ok: false, error: '无返回' }
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) }
  }
}

function aiChannelText(): string {
  const enabled = getConfig('ai.enabled') === '1' || getConfig('ai.enabled') === 'true'
  const model = (getConfig('ai.model') || '').trim()
  const baseUrl = (getConfig('ai.baseUrl') || '').trim()
  const hasKey = !!(getConfig('ai.apiKey') || '').trim()
  let host = '-'
  try {
    host = new URL(baseUrl).host || baseUrl || '-'
  } catch {
    host = baseUrl || '-'
  }
  return `AI 通道:${enabled ? '已启用' : '未启用'};模型:${model || '(未配置)'};服务:${host};密钥:${hasKey ? '已配置' : '缺失'}`
}

function csStats(): { chats: number; msgs: number; issues: number } {
  const db = getDb()
  const one = (sql: string, ...args: unknown[]): number => {
    const row = db.prepare(sql).get(...args) as { n?: number } | undefined
    return row?.n ?? 0
  }
  return {
    chats: one(`SELECT COUNT(*) AS n FROM chat_session`),
    msgs: one(`SELECT COUNT(*) AS n FROM chat_message`),
    issues: one(`SELECT COUNT(*) AS n FROM issue_feedback`)
  }
}

function defOf(
  name: string,
  needsWx: boolean,
  description: string,
  run: (wxid: string) => Promise<string> | string
): ToolDef {
  return {
    name,
    kind: 'builtin',
    needsWx,
    description,
    run: async (ctx: ToolCtx) => {
      try {
        return clipMultiline(await run((ctx.wxid || '').trim()), 4000)
      } catch (e) {
        return `执行失败:${e instanceof Error ? e.message : String(e)}`
      }
    }
  }
}

/** 全部软件能力 defs(注册表目录与执行链共用) */
export function softwareToolDefs(): ToolDef[] {
  return [softwareStatusDef(), dataScopeDef()]
}

export function findSoftwareTool(name: string): ToolDef | undefined {
  return softwareToolDefs().find((d) => d.name === name)
}

function softwareStatusDef(): ToolDef {
  return defOf(
    'software_status',
    false,
    '软件自身状态摘要:版本/微信账号绑定/AI 通道/监控开关。args:{}',
    async () => {
      const accs = listKeyAccounts()
      const cs = csStats()
      const lines = [
        `软件版本:${app.getVersion?.() ?? '-'}`,
        aiChannelText(),
        `微信账号:${accs.length} 个(有效 ${accs.filter((a) => a.status === 'valid').length} 个)` +
          (accs.length > 0
            ? '\n' +
              accs
                .map((a) => `- ${a.wxid} 状态:${a.status ?? '-'} 来源:${a.source ?? '-'}`)
                .join('\n')
            : ''),
        `监控调度:自动扫描 ${getConfig('issue.autoScan.enabled') === '1' ? '开' : '关'};超时盯办 ${getConfig('issue.escalate.enabled') === '1' ? '开' : '关'}(未指派 ${getConfig('issue.escalateUnassignedHours') || 4}h/紧急 ${getConfig('issue.escalateUrgentHours') || 1}h)`,
        `CS 库规模:AI 会话 ${cs.chats}、消息 ${cs.msgs}、问题记录 ${cs.issues}`
      ]
      return lines.join('\n')
    }
  )
}

function dataScopeDef(): ToolDef {
  return defOf(
    'data_scope',
    true,
    '微信侧与本地库数据覆盖范围(只读):会话构成/未读/活跃度/AI 会话与问题记录量/时间跨度。args:{}',
    async (wxid) => {
      const sessions = readSessions(wxid)
      const db = getDb()
      let chatSpan = ''
      try {
        const row = db
          .prepare(
            `SELECT COUNT(*) AS n, MIN(created_at) AS lo, MAX(created_at) AS hi FROM issue_feedback WHERE wxid = ?`
          )
          .get(wxid) as { n: number; lo: number | null; hi: number | null }
        chatSpan = `问题记录 ${row.n} 条(${fmtStamp(row.lo ?? 0)} ~ ${fmtStamp(row.hi ?? 0)})`
      } catch {
        chatSpan = '问题记录:(读取失败)'
      }
      const cs = csStats()
      if (!sessions.ok || !sessions.sessions) {
        return (
          `微信数据:(未就绪 ${sessions.error ?? '账号未连接或数据未解密'})\n` +
          `CS 库:AI 会话 ${cs.chats}、消息 ${cs.msgs}\n${chatSpan}`
        )
      }
      const all = sessions.sessions
      const groups = all.filter((s) => s.isGroup)
      const users = all.filter((s) => !s.isGroup && !s.isOfficialAccount)
      const unread = all.reduce((n, s) => n + (s.unreadCount ?? 0), 0)
      const lastAct = all.reduce((m, s) => Math.max(m, s.lastTimestamp ?? 0), 0)
      return (
        `微信会话:共 ${all.length}(群 ${groups.length} / 个人 ${users.length} / 其它 ${all.length - groups.length - users.length});未读合计 ${unread};最近活跃 ${fmtStamp(lastAct)}\n` +
        `(口径:仅能列出已解密会话及其最后消息时间,无法全量扫描历史最早时间)\n` +
        `CS 库:AI 会话 ${cs.chats}、消息 ${cs.msgs}\n${chatSpan}`
      )
    }
  )
}
