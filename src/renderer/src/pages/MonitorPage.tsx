import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { DEFAULT_PAGE_SIZE, PAGE_SIZE_OPTIONS } from '../lib/paging'
import { useWorkbenchStore } from '../stores/workbench'
import CountUp from '../components/ui/CountUp'
import { useAsyncEffect } from '../lib/useAsyncEffect'
import { toast } from '../stores/toast'
import ConnectGuide from '../components/ConnectGuide'
import { IssueDrawer } from '../components/monitor/IssueDrawer'
import { StatusChip } from '../components/monitor/IssueBits'
import { useTeamNames } from '../lib/teamNames'
import { ageText, fmtTimeShort } from '../../../shared/monitorMetrics'
import { findBatchSignals } from '../../../shared/batchSignals'
import type {
  FeedbackIssue,
  FeedbackIssueDetail,
  FeedbackIssueStatus,
  FeedbackIssueType
} from '../../../shared/types'
import './monitor.css'

/**
 * 监控页（P1 瘦身后的「问题清单」）。
 *
 * 保留：筛选（状态/类型/群/关键词）、列表、证据抽屉、已解决/搁置/不是问题、疑似核实、在聊天中定位。
 * 删除：KPI 大卡、趋势/类型/群榜/积压年龄图表、全量重析、指派跟进人、盯办升级、合并重复、归档历史、快照导出。
 *
 * 为什么这么改：这些能力属于「客服团队工单系统」，与「承接聊天记录的助理」不是同一个产品；
 * 助理需要的是「哪些客户的事还没处理完」，而不是一张管理者看板。
 */

const TYPE_OPTIONS: FeedbackIssueType[] = ['客诉', '售后', '物流', '价格', '咨询', '建议', '其他']

type StatusTab = 'open' | 'done' | 'archived' | 'all'

const STATUS_TABS: Array<{ key: StatusTab; label: string }> = [
  { key: 'open', label: '待处理' },
  { key: 'done', label: '已处理' },
  { key: 'archived', label: '已忽略' },
  { key: 'all', label: '全部' }
]

function MonitorPage(): React.JSX.Element {
  const wxid = useWorkbenchStore((s) => s.wxid)
  const source = useWorkbenchStore((s) => s.source)
  const locateIssueAt = useWorkbenchStore((s) => s.locateIssueAt)
  const connected = !!wxid && source === 'wx' && wxid !== 'wxid_demo'
  const issueApi = window.api?.cs?.issue

  const [issues, setIssues] = useState<FeedbackIssue[]>([])
  const [issueTotal, setIssueTotal] = useState(0)
  const [issuesTruncated, setIssuesTruncated] = useState(false)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [statusTab, setStatusTab] = useState<StatusTab>('open')
  /** 首现/等待 排序：auto = 待处理按最久优先、其余最近优先；old/new 为用户手动指定 */
  const [sortDir, setSortDir] = useState<'auto' | 'old' | 'new'>('auto')
  /** 批量处置：勾选的问题 id + 待确认的动作（两段式，避免误点直接改状态） */
  const [picked, setPicked] = useState<Set<number>>(new Set())
  const [confirmAction, setConfirmAction] = useState<'done' | 'archived' | null>(null)
  const [typeFilter, setTypeFilter] = useState<'all' | FeedbackIssueType>('all')
  const [groupFilter, setGroupFilter] = useState('')
  const [keyword, setKeyword] = useState('')
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState(DEFAULT_PAGE_SIZE)

  const [active, setActive] = useState<FeedbackIssue | null>(null)
  const [detail, setDetail] = useState<FeedbackIssueDetail | null>(null)
  const [detailLoading, setDetailLoading] = useState(false)
  const detailSeqRef = useRef(0)
  const [teamReloadKey, setTeamReloadKey] = useState(0)
  const { members } = useTeamNames(wxid, teamReloadKey)
  const teamUsernames = useMemo(() => members.map((m) => m.username), [members])

  const load = useCallback(async (): Promise<void> => {
    if (!wxid) {
      setIssues([])
      return
    }
    setLoading(true)
    setError(null)
    try {
      const res = await issueApi?.list(wxid, { limit: 2000 }).catch(() => null)
      if (res?.ok && res.issues) {
        setIssues(res.issues)
        setIssueTotal(res.total ?? res.issues.length)
        setIssuesTruncated(!!res.truncated)
      } else setError('读取问题失败')
    } finally {
      setLoading(false)
    }
  }, [wxid, issueApi])

  useAsyncEffect(load, [load])

  // 后台提取/处置落库后刷新（400ms 防抖：一次分析会连发多条 changed）
  useEffect(() => {
    if (!issueApi?.onChanged) return undefined
    let timer: number | null = null
    const unsub = issueApi.onChanged(() => {
      if (timer !== null) window.clearTimeout(timer)
      timer = window.setTimeout(() => {
        timer = null
        void load()
      }, 400)
    })
    return () => {
      if (timer !== null) window.clearTimeout(timer)
      unsub?.()
    }
  }, [issueApi, load])

  // 跨群共性问题：同商品、同类型、7 天内、≥2 个不同客户。只做提示，点击按商品词过滤列表。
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
          })),
        { maxSignals: 3 }
      ),
    [issues]
  )

  const groups = useMemo(() => {
    const m = new Map<string, string>()
    for (const it of issues) {
      if (it.groupUsername) m.set(it.groupUsername, it.groupName || it.groupUsername)
    }
    return [...m.entries()].map(([username, name]) => ({ username, name }))
  }, [issues])

  const counts = useMemo(() => {
    let open = 0
    let done = 0
    let archived = 0
    for (const it of issues) {
      if (it.status === 'open') open += 1
      else if (it.status === 'archived') archived += 1
      else done += 1
    }
    return { open, done, archived, total: issues.length }
  }, [issues])

  const filtered = useMemo(() => {
    const kw = keyword.trim().toLowerCase()
    const rows = issues.filter((it) => {
      if (statusTab === 'open' && it.status !== 'open') return false
      if (statusTab === 'done' && it.status !== 'done' && it.status !== 'stalled') return false
      if (statusTab === 'archived' && it.status !== 'archived') return false
      if (typeFilter !== 'all' && it.type !== typeFilter) return false
      if (groupFilter && it.groupUsername !== groupFilter) return false
      if (!kw) return true
      return (
        it.title.toLowerCase().includes(kw) ||
        (it.summary ?? '').toLowerCase().includes(kw) ||
        (it.groupName ?? '').toLowerCase().includes(kw)
      )
    })
    // 待处理：等最久的在前（先处理最急的）；其余：最近的在前；手动排序覆盖默认
    const dir = sortDir === 'auto' ? (statusTab === 'open' ? 'old' : 'new') : sortDir
    rows.sort((a, b) => (dir === 'old' ? a.occurAt - b.occurAt : b.occurAt - a.occurAt))
    return rows
  }, [issues, statusTab, typeFilter, groupFilter, keyword, sortDir])

  const pageTotal = Math.max(1, Math.ceil(filtered.length / pageSize))
  const curPage = Math.min(page, pageTotal)
  const pageItems = filtered.slice((curPage - 1) * pageSize, curPage * pageSize)

  const togglePicked = (id: number): void => {
    setConfirmAction(null)
    setPicked((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const batchSetStatus = async (status: 'done' | 'archived'): Promise<void> => {
    if (picked.size === 0) return
    // 两段式：第一次点只进入"确认"态，再点一次才真的写库
    if (confirmAction !== status) {
      setConfirmAction(status)
      return
    }
    const ids = [...picked]
    setConfirmAction(null)
    for (const id of ids) {
      await issueApi?.setStatus(id, status).catch(() => null)
    }
    setPicked(new Set())
    await load()
  }

  const openDetail = async (it: FeedbackIssue): Promise<void> => {
    setActive(it)
    setDetail(null)
    setDetailLoading(true)
    const seq = ++detailSeqRef.current
    const res = await issueApi?.detail(it.id).catch(() => null)
    if (seq !== detailSeqRef.current) return
    if (res?.ok && res.issue) setDetail(res.issue)
    setDetailLoading(false)
  }

  const applyStatus = useCallback(
    async (id: number, status: FeedbackIssueStatus): Promise<void> => {
      const res = await issueApi?.setStatus(id, status).catch(() => null)
      if (!res?.ok) {
        toast.error(res?.error || '更新状态失败')
        return
      }
      setIssues((prev) => prev.map((it) => (it.id === id ? { ...it, status } : it)))
      setActive((prev) => (prev && prev.id === id ? { ...prev, status } : prev))
      toast.success('状态已更新')
    },
    [issueApi]
  )

  const applyConfirmDoubt = useCallback(
    async (id: number): Promise<void> => {
      const res = await issueApi?.confirmDoubt(id).catch(() => null)
      if (!res?.ok) {
        toast.error(res?.error || '操作失败')
        return
      }
      setIssues((prev) => prev.map((it) => (it.id === id ? { ...it, needConfirm: false } : it)))
      setActive((prev) => (prev && prev.id === id ? { ...prev, needConfirm: false } : prev))
    },
    [issueApi]
  )

  if (!connected) {
    return (
      <div className="page-scroll mon-page">
        <div className="mon-head">
          <div className="mon-head-main">
            <h2 className="page-title">监控</h2>
            <div className="page-subtitle mon-subtitle">客户的事，还没处理完。</div>
          </div>
        </div>
        <ConnectGuide what="问题清单与证据" detail="连接后按时间列出客户问题，点开看证据。" />
      </div>
    )
  }

  return (
    <div className="page-scroll mon-page">
      <div className="mon-head">
        <div className="mon-head-main">
          <h2 className="page-title">监控</h2>
          <div className="page-subtitle mon-subtitle">客户的事，还没处理完。</div>
        </div>
      </div>

      <div className="mon-slim-bar">
        <div className="ui-seg mon-slim-seg" role="group" aria-label="按状态筛选">
          {STATUS_TABS.map((t) => {
            // 计数就住在页签上：页头再写一遍「待处理 N 条」是同一件事说两次
            const n = t.key === 'all' ? counts.total : counts[t.key]
            return (
              <button
                key={t.key}
                type="button"
                className={`ui-seg-btn${statusTab === t.key ? ' is-on' : ''}`}
                aria-pressed={statusTab === t.key}
                onClick={() => {
                  setStatusTab(t.key)
                  setPage(1)
                }}
              >
                {t.label}
                {n > 0 && (
                  <>
                    {' '}
                    <CountUp value={n} />
                  </>
                )}
              </button>
            )
          })}
        </div>
        <select
          className="ui-select mon-select"
          value={typeFilter}
          onChange={(e) => {
            setTypeFilter(e.target.value as 'all' | FeedbackIssueType)
            setPage(1)
          }}
          title="按类型筛选"
        >
          <option value="all">全部类型</option>
          {TYPE_OPTIONS.map((t) => (
            <option key={t} value={t}>
              {t}
            </option>
          ))}
        </select>
        <select
          className="ui-select mon-select mon-slim-group"
          value={groupFilter}
          onChange={(e) => {
            setGroupFilter(e.target.value)
            setPage(1)
          }}
          title="按群筛选"
        >
          <option value="">全部群</option>
          {groups.map((g) => (
            <option key={g.username} value={g.username}>
              {g.name}
            </option>
          ))}
        </select>
        <input
          className="ui-input mon-slim-search"
          placeholder="搜索标题 / 摘要 / 群名"
          value={keyword}
          onChange={(e) => {
            setKeyword(e.target.value)
            setPage(1)
          }}
        />
        <button
          type="button"
          className="ui-btn is-ghost is-sm"
          disabled={loading}
          onClick={() => void load()}
        >
          {loading ? '刷新中…' : '刷新'}
        </button>
      </div>

      {batchSignals.length > 0 && (
        <div className="mon-batch">
          <span className="mon-batch-head">共性问题 · 同商品多客户</span>
          {batchSignals.map((s) => (
            <button
              key={s.token + s.type}
              type="button"
              className="mon-batch-row"
              title="点击按该商品词筛选问题"
              onClick={() => {
                setKeyword(s.token)
                setStatusTab('open')
                setPage(1)
              }}
            >
              <b>{s.token}</b>
              <span>{s.type}</span>
              <em>
                {s.count} 条 · {s.customers.length} 客户
                {s.groups.length > 1 ? ' · ' + s.groups.length + ' 群' : ''}
              </em>
            </button>
          ))}
        </div>
      )}

      {error && <div className="mon-slim-error">{error}</div>}
      {issuesTruncated && (
        <div className="mon-slim-note">
          仅加载最近 {issues.length} 条（共 {issueTotal} 条）。请用状态/类型/群/关键词缩小范围。
        </div>
      )}

      <div className="mon-slim-layout">
        <div className="page-card mon-slim-list">
          {picked.size > 0 && (
            <div className="mon-batch-bar">
              <span className="mon-batch-count">
                已选 <b className="ui-num">{picked.size}</b> 条
              </span>
              <button
                type="button"
                className={`ui-btn is-sm${confirmAction === 'done' ? ' is-primary' : ''}`}
                onClick={() => void batchSetStatus('done')}
              >
                {confirmAction === 'done' ? '再点一次确认' : '标记已处理'}
              </button>
              <button
                type="button"
                className={`ui-btn is-sm${confirmAction === 'archived' ? ' is-primary' : ''}`}
                onClick={() => void batchSetStatus('archived')}
              >
                {confirmAction === 'archived' ? '再点一次确认' : '标记已忽略'}
              </button>
              <button
                type="button"
                className="ui-link"
                onClick={() => {
                  setPicked(new Set())
                  setConfirmAction(null)
                }}
              >
                取消选择
              </button>
            </div>
          )}
          <div className="mon-slim-row is-head">
            <span className="mon-check">
              <input
                type="checkbox"
                aria-label="全选当前页"
                checked={pageItems.length > 0 && pageItems.every((it) => picked.has(it.id))}
                onChange={(e) => {
                  setConfirmAction(null)
                  setPicked(e.target.checked ? new Set(pageItems.map((it) => it.id)) : new Set())
                }}
              />
            </span>
            <span>状态</span>
            <span>类型</span>
            <span>问题</span>
            <span>群</span>
            <button
              type="button"
              className={`mon-th-sort${sortDir === 'auto' ? '' : ' is-on'}`}
              title="按首现时间排序（点一下切换 最早/最近 在前）"
              onClick={() =>
                setSortDir((d) => (d === 'auto' ? 'old' : d === 'old' ? 'new' : 'auto'))
              }
            >
              首现 / 等待{sortDir === 'auto' ? '' : sortDir === 'old' ? ' ↑' : ' ↓'}
            </button>
          </div>
          {pageItems.map((it) => (
            <div
              key={it.id}
              role="button"
              tabIndex={0}
              className={`mon-slim-row${active?.id === it.id ? ' is-active' : ''}`}
              onClick={() => void openDetail(it)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault()
                  void openDetail(it)
                }
              }}
            >
              <span
                className="mon-check"
                onClick={(e) => e.stopPropagation()}
                onKeyDown={(e) => e.stopPropagation()}
              >
                <input
                  type="checkbox"
                  aria-label={'选择：' + it.title}
                  checked={picked.has(it.id)}
                  onChange={() => togglePicked(it.id)}
                />
              </span>
              <StatusChip issue={it} />
              <span className="mon-slim-type">{it.type}</span>
              <span className="mon-slim-title">
                {it.title}
                {it.needConfirm && <em className="ui-chip is-sm is-warn mon-slim-doubt">疑似</em>}
              </span>
              <span className="mon-slim-group-name">{it.groupName || it.groupUsername}</span>
              <span className="ui-num mon-slim-time" title={`首现 ${fmtTimeShort(it.occurAt)}`}>
                {fmtTimeShort(it.occurAt)}
                {it.status === 'open' && <em className="mon-slim-age">等 {ageText(it.occurAt)}</em>}
              </span>
            </div>
          ))}
          {pageItems.length === 0 && !loading && (
            <div className="ui-empty mon-slim-empty">
              {statusTab === 'open'
                ? '没有待处理问题。新消息会由后台提取自动进来。'
                : '这个筛选下没有问题。'}
            </div>
          )}
        </div>

        <IssueDrawer
          active={active}
          detail={detail}
          detailLoading={detailLoading}
          wxid={wxid ?? ''}
          teamUsernames={teamUsernames}
          onMarkTeam={() => setTeamReloadKey((n) => n + 1)}
          onClose={() => setActive(null)}
          onSetStatus={(id, s) => void applyStatus(id, s)}
          onConfirmDoubt={(id) => void applyConfirmDoubt(id)}
          onLocate={(sessionUsername, occurAt) => void locateIssueAt(sessionUsername, occurAt)}
        />
      </div>

      {filtered.length > pageSize && (
        <div className="mon-slim-pager">
          <div className="ui-seg">
            {PAGE_SIZE_OPTIONS.map((n) => (
              <button
                key={n}
                type="button"
                className={`ui-seg-btn${pageSize === n ? ' is-on' : ''}`}
                onClick={() => {
                  setPageSize(n)
                  setPage(1)
                }}
              >
                {n}/页
              </button>
            ))}
          </div>
          <div className="mon-slim-pages">
            <button
              type="button"
              className="ui-btn is-ghost is-sm"
              disabled={curPage <= 1}
              onClick={() => setPage(curPage - 1)}
            >
              上一页
            </button>
            <span className="ui-num">
              {curPage} / {pageTotal}
            </span>
            <button
              type="button"
              className="ui-btn is-ghost is-sm"
              disabled={curPage >= pageTotal}
              onClick={() => setPage(curPage + 1)}
            >
              下一页
            </button>
          </div>
        </div>
      )}
    </div>
  )
}

export default MonitorPage
