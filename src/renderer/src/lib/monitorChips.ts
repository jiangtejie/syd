import type { FeedbackIssue, FeedbackIssueStatus } from '../../../shared/types'

/**
 * 状态徽标文案与配色（**全仓唯一口径**：监控表格 / 追踪抽屉 / 群问题面板共用）。
 * 疑似桶优先，open 再细分 跟进中 / 跟进超时，done 标注自动闭环。
 * 语气映射见 components/monitor/IssueBits.tsx 的 STATUS_TONE。
 */
const STATUS_CHIP: Record<FeedbackIssueStatus, { label: string; cls: string }> = {
  open: { label: '待处理', cls: 'is-open' },
  done: { label: '已解决', cls: 'is-done' },
  stalled: { label: '已搁置', cls: 'is-stalled' },
  archived: { label: '已归档', cls: 'is-archived' }
}

export function statusChip(it: FeedbackIssue): { label: string; cls: string } {
  // 疑似桶优先展示（不占正式口径文案）
  if (it.needConfirm && it.status === 'open') {
    return { label: '疑似', cls: 'is-doubt' }
  }
  if (it.status === 'open') {
    if (it.followUp) {
      return {
        label: it.followUpOverdue ? '跟进超时' : '跟进中',
        cls: it.followUpOverdue ? 'is-overdue' : 'is-follow'
      }
    }
    return { label: '待处理', cls: 'is-open' }
  }
  if (it.status === 'done') {
    // close_kind 区分真解决 / AI 判定 / 静默归档；没有 close_kind 的老数据回退 autoDone
    if (it.closeKind === 'ai_resolved') return { label: 'AI 判定', cls: 'is-auto' }
    if (it.closeKind === 'auto_silent' || it.closeKind === 'auto_legacy') {
      return { label: '自动归档', cls: 'is-auto' }
    }
    if (!it.closeKind && it.autoDone) return { label: '自动归档', cls: 'is-auto' }
  }
  return STATUS_CHIP[it.status]
}
