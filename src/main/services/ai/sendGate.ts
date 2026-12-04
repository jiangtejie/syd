import { getConfig } from '../../db/repos/config'
import { getToolApprovalPrefs } from './workbench/approval'

/**
 * 智能体发送微信消息的统一闸门。
 * - send.agentEnabled:总开关(默认开);关闭后 send_message 工具直接返回未开启
 * - 逐次审批跟随「工具审批策略」(wb.approval.*),不再单独维护 send.approve:
 *   同一件事只有一个开关,避免「发送关了确认、其它工具还在问」。
 *   legacy: 旧配置 send.approve=0 仍视为已关闭确认，避免升级后突然开始弹窗。
 */

export const SEND_TOOL_NAME = 'send_message'

export function sendAgentEnabled(): boolean {
  return getConfig('send.agentEnabled') !== '0'
}

export function sendApproveEnabled(): boolean {
  if (getConfig('send.approve') === '0') return false
  const { mode, allow } = getToolApprovalPrefs()
  if (mode === 'allow') return false
  if (allow.includes(SEND_TOOL_NAME)) return false
  return true
}
