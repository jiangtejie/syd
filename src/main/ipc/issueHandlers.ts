import { BrowserWindow, ipcMain } from 'electron'
import {
  analyzeGroupIssues,
  clearGroupRunState,
  listFeedbackIssues,
  updateIssueStatus
} from '../services/feedback/analyzer'
import {
  archiveOpenIssuesByGroup,
  getIssueDetail,
  groupSenders,
  listIssuesByGroup,
  countOpenByGroup,
  clearIssuesByGroup,
  confirmIssueDoubt
} from '../db/repos/issueRepo'
import { isGroupExcluded, setGroupExcluded } from '../services/feedback/groupScope'
import { runFeedbackEval, type EvalCaseInput } from '../services/feedback/evalRun'
import type { FeedbackIssueStatus } from '../../shared/types'
import { createLogger } from '../services/logging'
import { fail } from './_util'

/** 维护类操作的调用留痕：按钮点了没反应时，先看「设置 → 日志」里 IPC 有没有到主进程 */
const issueLog = createLogger('issue')

/**
 * 群问题反馈 IPC（问题清单 + 工作台群问题面板）。
 * 瘦身后只保留：list / analyzeGroup / listGroup / groupSenders / setGroupScope / clearGroup /
 * setStatus / detail / confirmDoubt / groupBadges
 */

export function registerIssueHandlers(): void {
  /** 数据变更通知:监控/看板等页面据此同步刷新;added>0 表示本次新落库问题数(渲染端提醒用) */
  const notifyChanged = (extra: { wxid?: string; added?: number } = {}): void => {
    for (const win of BrowserWindow.getAllWindows()) {
      win.webContents.send('cs:issue:changed', { at: Date.now(), ...extra })
    }
  }

  ipcMain.handle('cs:issue:list', (_e, wxid: string, opts?: { limit?: number }) => {
    if (!wxid) return { ok: false as const, error: '缺少账号' }
    try {
      const all = listFeedbackIssues(wxid)
      // 归档功能已删，问题只增不减：给 IPC 一个上限，避免几年后一次拉几万行
      const limit = Math.min(Math.max(Math.floor(Number(opts?.limit) || 2000), 1), 5000)
      return {
        ok: true as const,
        issues: all.slice(0, limit),
        total: all.length,
        truncated: all.length > limit
      }
    } catch (err) {
      return {
        ok: false as const,
        error: err instanceof Error ? err.message : String(err)
      }
    }
  })

  /**
   * 监控总览：KPI/趋势/分布**在主进程按全量数据算**，只把上限内的明细行过 IPC。
   * 之前渲染端每收到一次数据变更通知就拉一次全量问题（历史累积后单次可达数 MB）。
   */

  // 单群窗口分析（工作台「群问题」视图）：days 自然日窗口、自动触发带节流;reset=先清空该群待处理再重扫
  ipcMain.handle(
    'cs:issue:analyzeGroup',
    async (
      _e,
      wxid: string,
      groupUsername: string,
      groupName?: string,
      opts?: { days?: number; force?: boolean; reset?: boolean }
    ) => {
      if (!wxid || !groupUsername) return { ok: false as const, error: '缺少账号或群标识' }
      return analyzeGroupIssues(wxid, groupUsername, groupName ?? '', opts ?? {}).then((r) => {
        notifyChanged({
          wxid,
          added: r.ok && !r.skipped && r.count && r.count > 0 ? r.count : undefined
        })
        return r
      })
    }
  )

  // 离线评测：固定聊天样本 + 期望议题 → 用生产同一条提取链路跑批并打分（不写库）
  ipcMain.handle('cs:issue:evalRun', async (_e, cases: EvalCaseInput[]) => {
    try {
      return await runFeedbackEval(cases)
    } catch (err) {
      issueLog.error('evalRun failed', err)
      return { ok: false as const, error: err instanceof Error ? err.message : String(err) }
    }
  })

  // 某群的问题列表（工作台「群问题」视图本地读取，秒开）；excluded=该群是否已排除监控
  ipcMain.handle('cs:issue:listGroup', (_e, wxid: string, groupUsername: string) => {
    if (!wxid || !groupUsername) return { ok: false as const, error: '缺少账号或群标识' }
    try {
      return {
        ok: true as const,
        issues: listIssuesByGroup(wxid, groupUsername),
        excluded: isGroupExcluded(wxid, groupUsername)
      }
    } catch (err) {
      return {
        ok: false as const,
        error: err instanceof Error ? err.message : String(err)
      }
    }
  })

  // 本群发言人（非我方、非团队）：供「批量标记同事」，未标记的同事会被当成客户
  ipcMain.handle('cs:issue:groupSenders', (_e, wxid: string, groupUsername: string) => {
    if (!wxid || !groupUsername) return { ok: false as const, error: '缺少账号或群标识' }
    try {
      return { ok: true as const, senders: groupSenders(wxid, groupUsername) }
    } catch (err) {
      return fail(err)
    }
  })

  /**
   * 群级参与开关：excluded=true 该群不再参与自动分析（后台增量 / 收尾巡检）；
   * archiveOpen=true 时顺带把现有 open 记录归档（archived_from='excluded'，可重新打开）。
   */
  ipcMain.handle(
    'cs:issue:setGroupScope',
    (
      _e,
      wxid: string,
      groupUsername: string,
      excluded: boolean,
      opts?: { archiveOpen?: boolean }
    ) => {
      if (!wxid || !groupUsername) return { ok: false as const, error: '缺少账号或群标识' }
      try {
        setGroupExcluded(wxid, groupUsername, !!excluded)
        const archived =
          excluded && opts?.archiveOpen
            ? archiveOpenIssuesByGroup(wxid, groupUsername, 'excluded')
            : 0
        issueLog.info(
          `群级监控开关 ${wxid} ${groupUsername} excluded=${!!excluded} 归档=${archived}`
        )
        notifyChanged({ wxid })
        return { ok: true as const, archived, excluded: !!excluded }
      } catch (err) {
        return fail(err)
      }
    }
  )

  // 清空某群全部记录(含历史/证据)并复位该群分析状态——「从零开始」,不可恢复
  ipcMain.handle('cs:issue:clearGroup', (_e, wxid: string, groupUsername: string) => {
    if (!wxid || !groupUsername) return { ok: false as const, error: '缺少账号或群标识' }
    try {
      clearIssuesByGroup(wxid, groupUsername)
      clearGroupRunState(wxid, groupUsername)
      notifyChanged()
      return { ok: true as const }
    } catch (err) {
      return {
        ok: false as const,
        error: err instanceof Error ? err.message : String(err)
      }
    }
  })

  ipcMain.handle('cs:issue:setStatus', (_e, id: number, status: FeedbackIssueStatus) => {
    if (!Number.isInteger(id)) return { ok: false as const, error: '参数错误' }
    const valid: FeedbackIssueStatus[] = ['open', 'done', 'stalled', 'archived']
    if (!valid.includes(status)) return { ok: false as const, error: '非法状态' }
    try {
      updateIssueStatus(id, status)
      notifyChanged()
      return { ok: true as const }
    } catch (err) {
      return fail(err)
    }
  })

  ipcMain.handle('cs:issue:detail', (_e, id: number) => {
    if (!Number.isInteger(id)) return { ok: false as const, error: '参数错误' }
    const detail = getIssueDetail(id)
    return detail
      ? { ok: true as const, issue: detail }
      : { ok: false as const, error: '问题不存在' }
  })

  // 疑似确认：人工核实为真问题 → 清除疑似标记，正式进入待办口径
  ipcMain.handle('cs:issue:confirmDoubt', (_e, id: number) => {
    if (!Number.isInteger(id)) return { ok: false as const, error: '参数错误' }
    try {
      if (!confirmIssueDoubt(id)) return { ok: false as const, error: '问题不存在' }
      notifyChanged()
      return { ok: true as const }
    } catch (err) {
      return fail(err)
    }
  })

  // 按群聚合 open 计数（工作台会话列表「待处理」徽标）
  ipcMain.handle('cs:issue:groupBadges', (_e, wxid: string) => {
    if (!wxid) return { ok: false as const, error: '缺少账号' }
    try {
      return { ok: true as const, badges: countOpenByGroup(wxid) }
    } catch (err) {
      return {
        ok: false as const,
        error: err instanceof Error ? err.message : String(err)
      }
    }
  })
}
