import { useEffect, useMemo, useState } from 'react'
import { useWorkbenchStore } from '../../stores/workbench'
import { confirmAsk } from '../../stores/confirmDialog'
import { toast } from '../../stores/toast'
import { useTeamNames } from '../../lib/teamNames'
import { fmtTimeShort as fmtTime } from '../../../../shared/monitorMetrics'
import { statusChip } from '../../lib/monitorChips'
import { TeamMarkButton } from '../TeamMarkButton'
import { SenderMarkFold } from './SenderMarkFold'
import type {
  FeedbackIssue,
  FeedbackIssueDetail,
  FeedbackIssueStatus
} from '../../../../shared/types'
import { findBatchSignals } from '../../../../shared/batchSignals'

/**
 * 群问题面板（右栏「群问题」视图，仅群会话展示）。
 * 数据：issue_feedback（与看板同源同状态）。
 * 结构：待处理(open) 为主列表；已处理(done/stalled) 与 已忽略/归档(archived) 各自折叠收纳。
 * 交互：点行展开证据时间线（首现→最新）；处理/重开/搁置/误报忽略；自动闭环(检测到客服回复)有徽标；
 *      可从展开区一键「在聊天中定位」。
 */

const DAYS_OPTIONS = [1, 2, 3, 7]
const DAYS_KEY = 'cs.gipDays'

/** 展开区状态操作 */
function StatusActions({
  issue
}: {
  issue: FeedbackIssue | FeedbackIssueDetail
}): React.JSX.Element {
  const setStatus = useWorkbenchStore((s) => s.setGroupIssueStatus)
  const confirmIssue = useWorkbenchStore((s) => s.confirmGroupIssue)
  const st = issue.status
  const act = (status: FeedbackIssueStatus): void => {
    void setStatus(issue.id, status)
  }
  return (
    <div className="gip-actions">
      {issue.needConfirm && st === 'open' && (
        <button
          type="button"
          className="ui-btn is-primary gip-btn"
          title="核实为真实问题：移出疑似桶并计入正式待办"
          onClick={() => void confirmIssue(issue.id)}
        >
          ✓ 核实为真问题
        </button>
      )}
      {(st === 'open' || st === 'stalled') && (
        <button type="button" className="ui-btn is-primary gip-btn" onClick={() => act('done')}>
          ✓ 标记已解决
        </button>
      )}
      {st === 'open' && (
        <>
          <button type="button" className="ui-btn gip-btn" onClick={() => act('stalled')}>
            暂搁置
          </button>
          <button
            type="button"
            className="ui-btn is-ghost gip-btn"
            title="误报/无需处理：归档后同一问题不再提醒"
            onClick={() => act('archived')}
          >
            不是问题
          </button>
        </>
      )}
      {(st === 'done' || st === 'stalled' || st === 'archived') && (
        <button type="button" className="ui-btn gip-btn" onClick={() => act('open')}>
          ↺ 重新打开
        </button>
      )}
    </div>
  )
}

/** 展开详情：摘要 + 证据时间线 + 状态说明与操作 */
function IssueTimeline({
  detail,
  issue,
  onLocate,
  wxid,
  teamUsernames,
  onMarkTeam
}: {
  detail: FeedbackIssueDetail | null
  issue: FeedbackIssue
  onLocate: (ts: number) => void
  wxid: string
  teamUsernames: string[]
  onMarkTeam: () => void
}): React.JSX.Element {
  const msgs = detail?.related ?? []
  const cur = detail ?? issue
  return (
    <div className="gip-detail">
      {cur.summary && <div className="gip-summary">{cur.summary}</div>}
      {/* 处理备注来自飞书多维表格（同事在手机上填的结论），本地只读展示 */}
      {cur.note && (
        <div className="gip-note" title="同事在飞书多维表格里填写的处理备注">
          <b>处理备注</b>
          <span>{cur.note}</span>
        </div>
      )}
      <div className="gip-tl-caption">
        问题过程 · {msgs.length} 条消息
        <span className="gip-method">{cur.method === 'llm' ? 'AI 提炼' : '规则匹配'}</span>
        {cur.occurAt ? <span className="gip-when">首现 {fmtTime(cur.occurAt)}</span> : null}
      </div>
      <div className="gip-tl">
        {msgs.length === 0 && <div className="gip-empty">无关联消息记录</div>}
        {msgs.map((m, i) => (
          <div key={i} className={`gip-tl-item${m.isSend || m.senderIsTeam ? ' is-my' : ''}`}>
            <span className="gip-tl-dot" />
            <div className="gip-tl-body">
              <div className="gip-tl-head">
                <b>
                  {m.isSend
                    ? `我方 · ${m.senderName}`
                    : m.senderIsTeam
                      ? `团队 · ${m.senderName}`
                      : m.senderName}
                </b>
                {!m.isSend && !m.senderIsTeam && (
                  <TeamMarkButton
                    wxid={wxid}
                    username={m.senderUsername}
                    displayName={m.senderName}
                    marked={!!m.senderUsername && teamUsernames.includes(m.senderUsername)}
                    onMarked={onMarkTeam}
                  />
                )}
                <time>{fmtTime(m.time)}</time>
                {i === 0 && <em className="gip-tag-mark">首现</em>}
                {i === msgs.length - 1 && msgs.length > 1 && <em className="gip-tag-mark">最新</em>}
              </div>
              <div className="gip-tl-text">{m.text || '[非文本消息]'}</div>
            </div>
          </div>
        ))}
      </div>
      <div className="gip-detail-foot">
        <StatusActions issue={cur} />
        <button
          type="button"
          className="ui-btn is-ghost gip-btn"
          onClick={() => onLocate(cur.occurAt)}
          title="切到该群聊天并滚动到问题发生时间附近"
        >
          ◎ 在聊天中定位
        </button>
        <span className="gip-sync">
          {cur.autoDone && cur.status === 'done'
            ? '系统判定已闭环，自动关闭（可重新打开复核）'
            : cur.status === 'open' && cur.followUp
              ? cur.followUpOverdue
                ? '客服回复已超 12 小时未闭环，建议主动跟进'
                : '客服已介入回复，客户未确认闭环 —— 确认处理后请标记已解决'
              : '处理结果与看板「问题反馈」同步'}
        </span>
      </div>
    </div>
  )
}

function GroupIssuesPanel(): React.JSX.Element {
  const issues = useWorkbenchStore((s) => s.groupIssues)
  const loading = useWorkbenchStore((s) => s.groupIssueLoading)
  const analyzing = useWorkbenchStore((s) => s.groupAnalyzing)
  const error = useWorkbenchStore((s) => s.groupIssueError)
  const analyzedAt = useWorkbenchStore((s) => s.groupAnalyzedAt)
  const days = useWorkbenchStore((s) => s.groupDays)
  const coverage = useWorkbenchStore((s) => s.groupCoverage)
  /**
   * 覆盖条数：状态行可能只带 truncated 而没带 msgs（历史行 / 半截状态 / 老库迁移过来的行），
   * 直接拼进文案会把「覆盖 undefined 条」打到界面上（实测复现）。
   * 取不到就整段不显示，title 也退回通用说明。
   */
  const covMsgs = Number.isFinite(coverage?.msgs) ? Number(coverage?.msgs) : null
  const setDays = useWorkbenchStore((s) => s.setGroupDays)
  const activeDetail = useWorkbenchStore((s) => s.groupActiveDetail)
  const detailLoading = useWorkbenchStore((s) => s.groupDetailLoading)
  const analyzeNow = useWorkbenchStore((s) => s.analyzeGroupNow)
  const excluded = useWorkbenchStore((s) => s.groupExcluded)
  const setScope = useWorkbenchStore((s) => s.setGroupScope)
  const clearGroupAll = useWorkbenchStore((s) => s.clearGroupAll)
  const openDetail = useWorkbenchStore((s) => s.openGroupIssue)
  const locateIssueAt = useWorkbenchStore((s) => s.locateIssueAt)
  const activeSessionId = useWorkbenchStore((s) => s.activeSessionId)
  const wxid = useWorkbenchStore((s) => s.wxid)
  const [teamReloadKey, setTeamReloadKey] = useState(0)
  const { members } = useTeamNames(wxid, teamReloadKey)
  const teamUsernames = useMemo(() => members.map((m) => m.username), [members])
  const [expandedId, setExpandedId] = useState<number | null>(null)
  const [feishuSending, setFeishuSending] = useState(false)
  const [collapsed, setCollapsed] = useState<{
    resolved: boolean
    auto: boolean
    ignored: boolean
  }>({
    resolved: true,
    auto: true,
    ignored: true
  })

  // 切换会话时收起展开态（防旧展开行错位到新群）
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- 会话切换时同步复位 UI（全仓同款模式）
    setExpandedId(null)
  }, [activeSessionId])

  /**
   * 「发到飞书」：把本群未闭环问题摘要发给设置里配置的飞书目标（写审计、受日限额）。
   * 目标为空时主进程会返回可行动提示，这里原样 toast 出来，不静默失败。
   */
  const sendToFeishu = async (): Promise<void> => {
    const api = window.api?.cs?.feishuNotify
    if (!api?.sendGroupIssues || !wxid || !activeSessionId) {
      toast.error('当前会话不可发送（缺少账号或会话）')
      return
    }
    setFeishuSending(true)
    try {
      const res = await api.sendGroupIssues(wxid, activeSessionId)
      if (!res.ok) {
        toast.error(res.error ?? '发送到飞书失败')
        return
      }
      const who = (res.targets ?? []).filter(Boolean).join('、')
      toast.success(`已发到飞书${who ? `（${who}）` : ''} · 未闭环 ${res.count ?? 0} 条`)
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '发送到飞书失败')
    } finally {
      setFeishuSending(false)
    }
  }

  /**
   * 展开的那条被处置/归档后已不在列表里 → 收起展开态。
   * 否则 expandedId 会一直挂着一条看不见的记录：一旦它以后又回到列表（被重开/取消归档），
   * 会在没有任何点击的情况下**自己展开**，看起来像"点了没反应"或"面板乱跳"。
   */
  useEffect(() => {
    if (expandedId === null) return
    if (issues.some((i) => i.id === expandedId)) return
    // eslint-disable-next-line react-hooks/set-state-in-effect -- 展开的那条已不在列表里,收起展开态(全仓同款模式)
    setExpandedId(null)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 只在列表变化时校验，展开本身不触发
  }, [issues])

  // 记忆分析窗口（localStorage），首次挂载与已记忆值不同步时生效
  useEffect(() => {
    try {
      const saved = Number(localStorage.getItem(DAYS_KEY))
      if (Number.isInteger(saved) && saved >= 1 && saved <= 7 && saved !== days) {
        setDays(saved)
      }
    } catch {
      /* ignore */
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const groups = useMemo(() => {
    const open: FeedbackIssue[] = []
    const doubt: FeedbackIssue[] = []
    const resolved: FeedbackIssue[] = []
    const autoClosed: FeedbackIssue[] = []
    const stalled: FeedbackIssue[] = []
    const ignored: FeedbackIssue[] = []
    for (const it of issues) {
      if (it.status === 'open' && it.needConfirm) {
        doubt.push(it)
      } else if (it.status === 'open') {
        open.push(it)
      } else if (it.status === 'archived') {
        ignored.push(it)
      } else if (it.status === 'stalled') {
        stalled.push(it)
      } else if (it.status === 'done') {
        // close_kind 区分「真解决 / AI 判定」与「客户静默自动归档」；老数据回退 autoDone
        if (
          it.closeKind === 'auto_silent' ||
          it.closeKind === 'auto_legacy' ||
          (!it.closeKind && it.autoDone)
        ) {
          autoClosed.push(it)
        } else {
          resolved.push(it)
        }
      }
    }
    return { open, doubt, resolved, autoClosed, stalled, ignored }
  }, [issues])

  // 「已解决」只算人工解决与无 close_kind 的老数据；AI 判定单独一个数字，
  // 自动归档/已搁置不进解决率（客户沉默或超时都不等于解决）
  const confirmedCount = groups.resolved.filter((i) => i.closeKind !== 'ai_resolved').length
  const aiCount = groups.resolved.length - confirmedCount

  // 共性问题：同商品、同类型、7 天内、≥2 个不同客户。只做提示，不自动合并。
  const batchSignals = useMemo(
    () =>
      findBatchSignals(
        issues
          .filter((i) => i.status === 'open' && !i.needConfirm)
          .map((i) => ({
            id: i.id,
            type: i.type,
            title: i.title,
            occurAt: i.occurAt,
            customers: i.customers,
            groupUsername: i.groupUsername,
            groupName: i.groupName
          }))
      ),
    [issues]
  )

  const toggle = (id: number): void => {
    const next = expandedId === id ? null : id
    setExpandedId(next)
    if (next) void openDetail(next)
    else void openDetail(null)
  }

  /** 分析进行中时的统一反馈：按钮虽已置灰，键盘/快速点击仍可能命中，别让它「像没反应」 */
  const busyHint = (): boolean => {
    if (!analyzing) return false
    toast.info('本群正在分析中，请稍候再操作')
    return true
  }

  /** 「重新分析」= 重算本群:有待处理时先确认是否清空重建(避免旧结果累加) */
  const onReanalyze = (): void => {
    if (busyHint()) return
    const openCount = issues.filter((i) => i.status === 'open').length
    if (openCount > 0) {
      void confirmAsk({
        title: '重新分析本群',
        message: `将先清空本群 ${openCount} 条待处理/跟进中记录(含证据),再按近 ${days} 天重新提取。已解决、已搁置与已归档的历史记录会保留。`,
        confirmText: '清空并重析',
        danger: true
      }).then((ok) => {
        if (ok) void analyzeNow({ reset: true })
      })
    } else {
      void analyzeNow()
    }
  }

  /** 群级参与开关：采购/供应链/内部群不该产出客户问题；排除时可选顺带归档现有待处理 */
  const onToggleScope = (): void => {
    if (busyHint()) return
    if (!excluded) {
      const openCount = issues.filter((i) => i.status === 'open').length
      void confirmAsk({
        title: '本群不再纳入问题监控',
        message:
          `排除后：本群不再自动提取问题、也不做跟进/收尾判定（不再占用待办提醒）。` +
          (openCount > 0
            ? `\n\n现有 ${openCount} 条待处理/跟进中记录将一并归档（可在「已归档」里重新打开）。`
            : '') +
          `\n\n适合采购群、供应链/叫货群、内部协作群这类没有客户诉求的群。手动「重新分析」不受影响。`,
        confirmText: openCount > 0 ? '排除并归档' : '排除监控',
        danger: true
      }).then((ok) => {
        if (ok) void setScope(true, { archiveOpen: true })
      })
    } else {
      void setScope(false)
    }
  }

  /** 「清空本群」:删除该群全部记录并自动重新提取(含历史,不可恢复) */
  const onClearAll = (): void => {
    if (busyHint()) return
    void confirmAsk({
      title: '清空本群记录',
      message: `将删除本群全部问题记录(共 ${issues.length} 条,含已解决/已归档与证据消息),此操作不可恢复。确认后将立即按近 ${days} 天从零重新分析提取。`,
      confirmText: '清空并重析',
      danger: true
    }).then((ok) => {
      if (ok) void clearGroupAll()
    })
  }

  const locate = (ts: number): void => {
    if (activeSessionId) void locateIssueAt(activeSessionId, ts)
  }

  const methodHint = issues.find((i) => i.method === 'llm')
    ? 'AI 提炼'
    : issues.find((i) => i.method === 'rule')
      ? '规则匹配'
      : ''

  /** 单组问题列表（行 + 展开详情） */
  const renderList = (rows: FeedbackIssue[], stateLabel: string): React.JSX.Element => (
    <div className="gip-table">
      <div className="gip-tr gip-th">
        <span className="gip-cell-st">{stateLabel}</span>
        <span className="gip-cell-main">问题（点击展开完整过程）</span>
        <span className="gip-cell-x">展开</span>
      </div>
      {rows.map((it) => {
        const expanded = expandedId === it.id
        const detail = activeDetail && activeDetail.id === it.id ? activeDetail : null
        // 状态文案与配色走全仓唯一口径（此前这里内联重写了一遍，且把「跟进超时」和「跟进中」涂成同一个色）
        const chip = statusChip(it)
        return (
          <div key={it.id}>
            <div
              className={`gip-tr gip-row${expanded ? ' is-expanded' : ''}`}
              role="button"
              tabIndex={0}
              onClick={() => toggle(it.id)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault()
                  toggle(it.id)
                }
              }}
            >
              <span className={`gip-cell-st gip-st ${chip.cls}`}>{chip.label}</span>
              <span className="gip-cell-main">
                <span className="gip-title-line">
                  <i className={`gip-type t-${it.type}`}>{it.type}</i>
                  {it.severity && it.severity !== '一般' && (
                    <em className={`gip-sev is-${it.severity === '紧急' ? 'urgent' : 'high'}`}>
                      {it.severity}
                    </em>
                  )}
                  {(it.reopenCount ?? 0) > 0 && (
                    <em className="gip-sev is-reopen">复发×{it.reopenCount}</em>
                  )}
                  {/* 标题给两行：右栏是窄栏（336~440px），单行省略会把「问题到底是什么」整个吃掉 */}
                  <b>{it.title}</b>
                </span>
                <span className="gip-sub-line">
                  <span className="gip-sub-text">
                    首现 {fmtTime(it.occurAt)} · 证据 {it.msgCount} 条
                    {it.method === 'llm' ? ' · AI 提炼' : ' · 规则'}
                  </span>
                </span>
              </span>
              <span className="gip-cell-x gip-caret">{expanded ? '▾' : '▸'}</span>
            </div>
            {expanded && (
              <div className="gip-detail-wrap">
                {detailLoading && !detail ? (
                  <div className="gip-empty-box">加载证据中…</div>
                ) : (
                  <IssueTimeline
                    detail={detail}
                    issue={it}
                    onLocate={locate}
                    wxid={wxid ?? ''}
                    teamUsernames={teamUsernames}
                    onMarkTeam={() => setTeamReloadKey((k) => k + 1)}
                  />
                )}
              </div>
            )}
          </div>
        )
      })}
    </div>
  )

  return (
    <div className="gip">
      {/* 头部：窗口 + 重新分析 */}
      <div className="gip-head">
        <div className="gip-head-line">
          <span className="gip-title">本群问题</span>
          {/* 分析窗口是「设置」：放标题行右侧，和下面一排「动作」分开，5 个控件就不必挤一行折行 */}
          <select
            className="ui-select gip-select"
            value={days}
            title="分析窗口（自然日）：切窗后立即按新窗口重新分析"
            onChange={(e) => {
              const d = Number(e.target.value)
              setDays(d)
              try {
                localStorage.setItem(DAYS_KEY, String(d))
              } catch {
                /* ignore */
              }
            }}
          >
            {DAYS_OPTIONS.map((d) => (
              <option key={d} value={d}>
                近 {d} 天
              </option>
            ))}
          </select>
        </div>
        <div className="gip-tools">
          <button
            type="button"
            className="ui-btn is-ghost gip-btn"
            disabled={feishuSending || !wxid || !activeSessionId}
            onClick={() => void sendToFeishu()}
            title="把本群未闭环问题摘要发到飞书（接收目标在 设置 → 飞书通知 里配置）"
          >
            {feishuSending ? '发送中…' : '发到飞书'}
          </button>
          <button
            type="button"
            className={`ui-btn gip-btn${excluded ? '' : ' is-ghost'}`}
            disabled={analyzing}
            onClick={onToggleScope}
            title={
              excluded
                ? '本群已排除监控：不自动提取、不做跟进判定；点击恢复监控'
                : '本群没有客户诉求（采购/供应链/叫货/内部群）？点击把本群移出监控，现有待处理会一并归档，避免堆出无法跟进的假待办'
            }
          >
            {excluded ? '✓ 恢复监控' : '⊘ 不监控本群'}
          </button>
          <button
            type="button"
            className="ui-btn is-ghost gip-btn"
            disabled={analyzing}
            onClick={onReanalyze}
            title="重算本群问题:清空待处理记录后按当前窗口重新分析(历史已解决/归档保留)"
          >
            {analyzing ? '分析中…' : '重新分析'}
          </button>
          <button
            type="button"
            className="ui-btn is-danger gip-btn"
            disabled={analyzing || issues.length === 0}
            onClick={onClearAll}
            title="删除本群全部问题记录(含历史/证据)并立即重新提取,不可恢复"
          >
            清空重析
          </button>
        </div>
        {/* 一次标完本群同事：名单缺人会让议题永远停在「待处理」 */}
        <SenderMarkFold teamUsernames={teamUsernames} />
      </div>

      {/* 共性问题：同商品多客户，提示可能的批次/系统性问题 */}
      {batchSignals.length > 0 && (
        <div className="gip-batch">
          <div className="gip-batch-title">共性问题 · 同商品多客户</div>
          {batchSignals.map((s) => (
            <div className="gip-batch-row" key={s.token + s.type}>
              <b>{s.token}</b>
              <span className="gip-batch-type">{s.type}</span>
              <em>
                {s.issueIds.length} 条 · {s.customers.length} 个客户
              </em>
            </div>
          ))}
        </div>
      )}

      {/* 统计 */}
      <div className="gip-stats">
        {groups.doubt.length > 0 && (
          <span className="gip-stat is-doubt">
            疑似 <b className="gip-stat-n ui-num">{groups.doubt.length}</b>
          </span>
        )}
        <span className="gip-stat is-open">
          待处理{' '}
          <b className="gip-stat-n ui-num">
            {issues.filter((i) => i.status === 'open' && !i.followUp && !i.needConfirm).length}
          </b>
        </span>
        <span className="gip-stat is-follow">
          跟进中{' '}
          <b className="gip-stat-n ui-num">
            {issues.filter((i) => i.status === 'open' && i.followUp && !i.needConfirm).length}
          </b>
        </span>
        <span className="gip-stat is-done">
          已解决 <b className="gip-stat-n ui-num">{confirmedCount}</b>
        </span>
        {aiCount > 0 && (
          <span className="gip-stat is-done" title="LLM 判定已闭环（非人工确认），单独统计">
            AI 判定 <b className="gip-stat-n ui-num">{aiCount}</b>
          </span>
        )}
        {groups.autoClosed.length > 0 && (
          <span className="gip-stat is-auto" title="客服回复后客户静默超阈值，规则自动收尾">
            自动归档 <b className="gip-stat-n ui-num">{groups.autoClosed.length}</b>
          </span>
        )}
        {groups.stalled.length > 0 && (
          <span className="gip-stat is-stalled" title="锚点超期，规则自动搁置或人工暂搁置">
            已搁置 <b className="gip-stat-n ui-num">{groups.stalled.length}</b>
          </span>
        )}
        {(analyzedAt || methodHint || coverage) && (
          <span
            className="gip-meta"
            title={
              coverage?.truncated && covMsgs !== null
                ? `本群消息超过单次扫描上限，本次只分析了最新的 ${String(covMsgs)} 条：窗口内更早的消息未覆盖，可用「重新分析」缩小窗口或分批处理`
                : covMsgs !== null
                  ? '本次分析实际读取并参与提取的消息条数'
                  : '本次分析覆盖的情况（条数未知）'
            }
          >
            {analyzedAt ? `${fmtTime(analyzedAt)} · ` : ''}
            {methodHint}
            {covMsgs !== null ? ` · 覆盖 ${String(covMsgs)} 条` : ''}
            {coverage?.truncated ? ' · 条数超限未覆盖全窗口' : ''}
          </span>
        )}
      </div>

      {/* 提示与错误 */}
      {excluded && (
        <div className="gip-busy">
          本群已排除监控：不再自动提取与跟进判定（手动「重新分析」仍可用）
        </div>
      )}
      {analyzing && <div className="gip-busy">正在提炼近 {days} 天消息中的问题…</div>}
      {!analyzing && error && (
        <div className="gip-error">
          <span>{error}</span>
        </div>
      )}

      {/* 空态 */}
      {!loading && !analyzing && issues.length === 0 && (
        <div className="gip-empty-box">
          {error ? (
            <span>分析未完成，请点击「重新分析」重试</span>
          ) : analyzedAt ? (
            <span>近 {days} 天未发现需要处理的问题 ✓</span>
          ) : (
            <span>点击「重新分析」提炼本群近 {days} 天的待处理问题</span>
          )}
        </div>
      )}

      {/* 疑似待确认（规则弱命中，核实后计入待办） */}
      {groups.doubt.length > 0 && (
        <div className="gip-doubt-head">
          疑似待确认 {groups.doubt.length} 条 · 规则弱命中，展开核实为真问题或归档
        </div>
      )}
      {groups.doubt.length > 0 && renderList(groups.doubt, '状态')}

      {/* 待处理组 */}
      {groups.open.length > 0 && renderList(groups.open, '状态')}

      {/* 已解决（人工 + AI 判定，折叠） */}
      {groups.resolved.length > 0 && (
        <div className="gip-fold">
          <button
            type="button"
            className="gip-fold-btn"
            onClick={() => setCollapsed((c) => ({ ...c, resolved: !c.resolved }))}
          >
            <span>已解决（{groups.resolved.length}）</span>
            <span className="gip-caret">{collapsed.resolved ? '▸' : '▾'}</span>
          </button>
          {!collapsed.resolved && renderList(groups.resolved, '状态')}
        </div>
      )}

      {/* 自动归档 / 已搁置：客户沉默或超时，不算「已解决」 */}
      {groups.autoClosed.length + groups.stalled.length > 0 && (
        <div className="gip-fold">
          <button
            type="button"
            className="gip-fold-btn"
            onClick={() => setCollapsed((c) => ({ ...c, auto: !c.auto }))}
          >
            <span>自动归档 / 已搁置（{groups.autoClosed.length + groups.stalled.length}）</span>
            <span className="gip-caret">{collapsed.auto ? '▸' : '▾'}</span>
          </button>
          {!collapsed.auto && (
            <>
              {groups.autoClosed.length > 0 && (
                <>
                  <div className="gip-fold-sub">自动归档（客户静默收尾，未确认解决）</div>
                  {renderList(groups.autoClosed, '状态')}
                </>
              )}
              {groups.stalled.length > 0 && (
                <>
                  <div className="gip-fold-sub">已搁置（超期或人工暂搁置）</div>
                  {renderList(groups.stalled, '状态')}
                </>
              )}
            </>
          )}
        </div>
      )}

      {/* 已忽略/归档（折叠） */}
      {groups.ignored.length > 0 && (
        <div className="gip-fold">
          <button
            type="button"
            className="gip-fold-btn"
            onClick={() => setCollapsed((c) => ({ ...c, ignored: !c.ignored }))}
          >
            <span>已忽略 / 归档（{groups.ignored.length}）</span>
            <span className="gip-caret">{collapsed.ignored ? '▸' : '▾'}</span>
          </button>
          {!collapsed.ignored && renderList(groups.ignored, '状态')}
        </div>
      )}

      {loading && <div className="gip-empty-box">加载中…</div>}
    </div>
  )
}

export default GroupIssuesPanel
