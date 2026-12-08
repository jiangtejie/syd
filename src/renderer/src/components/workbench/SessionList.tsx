import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useWorkbenchStore } from '../../stores/workbench'
import { avatarColor, formatSessionTime, formatWait, previewSummary } from '../../lib/ui'
import { useSessionAvatar } from '../../lib/sessionAvatar'
import type { PendingReplyView, SearchHitView, SessionSummary } from '../../../../shared/types'

/** 线性置顶图标（替换 emoji 📌，跟随 currentColor） */
function PinIcon(): React.JSX.Element {
  return (
    <svg
      width="11"
      height="11"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M12 17v5" />
      <path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V6h1a2 2 0 0 0 0-4H8a2 2 0 0 0 0 4h1z" />
    </svg>
  )
}

/** 折叠夹图标（替换 emoji 🗂️） */
function FolderIcon(): React.JSX.Element {
  return (
    <svg
      width="18"
      height="18"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z" />
    </svg>
  )
}

const SessionItem = memo(function SessionItem({
  session,
  active,
  isChild,
  waitMs,
  kb,
  onSelect
}: {
  session: SessionSummary
  active: boolean
  isChild?: boolean
  /** 搜索结果里被键盘选中的行（↑/↓） */
  kb?: boolean
  /** 待回复视图：客户已经等了多少毫秒（不传则不显示） */
  waitMs?: number
  onSelect: (id: string) => void
}): React.JSX.Element {
  const name = session.displayName || session.username
  const { avatarUrl, markUrlFailed } = useSessionAvatar(session)
  // 群会话「待运营问题」计数（右栏群问题分析的 open 问题）
  const issueOpen = useWorkbenchStore((s) =>
    session.isGroup ? (s.groupBadges[session.username] ?? 0) : 0
  )
  // 仅屏蔽当前 URL 的加载失败；头像源变更（如本地兜底）后可自动重试
  const [broken, setBroken] = useState<string | null>(null)
  const showImg = !!avatarUrl && /^(https?:|data:image)/.test(avatarUrl) && broken !== avatarUrl
  const summaryText = previewSummary(session.summary)
  const sessionTime = session.lastTimestamp || session.sortTimestamp
  return (
    <div
      className={`wb-session ${active ? 'is-active' : ''} ${isChild ? 'is-child' : ''}${kb ? ' is-kb' : ''}`}
      role="button"
      tabIndex={0}
      onClick={() => onSelect(session.username)}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          onSelect(session.username)
        }
      }}
    >
      {showImg ? (
        <img
          className="wb-session-avatar wb-session-avatar-img"
          src={avatarUrl}
          alt={name.slice(0, 1)}
          referrerPolicy="no-referrer"
          onError={() => {
            setBroken(avatarUrl ?? null)
            markUrlFailed()
          }}
        />
      ) : (
        <div className="wb-session-avatar" style={{ background: avatarColor(name) }}>
          {name.slice(0, 1)}
        </div>
      )}
      <div className="wb-session-body">
        <div className="wb-session-top">
          <span className="wb-session-name">
            {session.isPinned && (
              <span className="wb-pin">
                <PinIcon />
              </span>
            )}
            {session.isGroup && <span className="wb-group-tag">群</span>}
            {/* 名称单独一层：只有它允许被省略，群标记/待办徽标必须始终可见
                （此前徽标和名称挤在同一个省略容器里，徽标被 overflow:hidden 整个裁掉，
                 「本群有几个待办」在列表上根本看不到） */}
            <span className="wb-session-name-text">{name}</span>
          </span>
          {typeof waitMs === 'number' && (
            <span className="wb-wait-chip" title="客户最后一条消息后等待的时长">
              等 {formatWait(waitMs)}
            </span>
          )}
          <span className="ui-num wb-session-time">{formatSessionTime(sessionTime)}</span>
        </div>
        <div className="wb-session-bottom">
          <span className="wb-session-summary">{summaryText || '暂无消息'}</span>
          {/* 待办徽标挪到底行与未读并排：名称行腾出来给群名（8 个汉字的群名正好放得下） */}
          {issueOpen > 0 && (
            <span
              className="wb-issue-badge"
              title={`${issueOpen} 个问题待运营处理（点击进入，右侧「群问题」查看）`}
            >
              {issueOpen > 99 ? '99+' : issueOpen} 待办
            </span>
          )}
          {session.unreadCount > 0 && (
            <span className="wb-session-unread">
              {session.unreadCount > 99 ? '99+' : session.unreadCount}
            </span>
          )}
        </div>
      </div>
    </div>
  )
})

/** 折叠夹虚拟项（@placeholder_foldgroup）：显示聚合未读 + 最新子会话摘要 + 展开箭头 */
const FoldGroupItem = memo(function FoldGroupItem({
  session,
  expanded,
  unreadTotal,
  summary,
  onToggle
}: {
  session: SessionSummary
  expanded: boolean
  unreadTotal: number
  summary: string
  onToggle: () => void
}): React.JSX.Element {
  return (
    <div
      className={`wb-session wb-session-foldgroup ${expanded ? 'is-expanded' : ''}`}
      role="button"
      tabIndex={0}
      onClick={onToggle}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          onToggle()
        }
      }}
    >
      <div className="wb-session-avatar wb-session-foldicon">
        <FolderIcon />
      </div>
      <div className="wb-session-body">
        <div className="wb-session-top">
          <span className="wb-session-name">
            <span className={`wb-fold-arrow ${expanded ? 'is-open' : ''}`}>▸</span>
            折叠的聊天
          </span>
          <span className="ui-num wb-session-time">
            {formatSessionTime(session.lastTimestamp || session.sortTimestamp)}
          </span>
        </div>
        <div className="wb-session-bottom">
          <span className="wb-session-summary">{summary}</span>
          {unreadTotal > 0 && (
            <span className="wb-session-unread">{unreadTotal > 99 ? '99+' : unreadTotal}</span>
          )}
        </div>
      </div>
    </div>
  )
})

function SessionList(): React.JSX.Element {
  const sessions = useWorkbenchStore((s) => s.sessions)
  const activeSessionId = useWorkbenchStore((s) => s.activeSessionId)
  const selectSession = useWorkbenchStore((s) => s.selectSession)
  const refreshSessions = useWorkbenchStore((s) => s.refreshSessions)
  const [keyword, setKeyword] = useState('')
  /** 搜索结果里键盘选中的下标（↑/↓）；-1 = 未选中 */
  const [kbIdx, setKbIdx] = useState(-1)
  const [foldExpanded, setFoldExpanded] = useState(false)
  const wxid = useWorkbenchStore((s) => s.wxid)
  /** 待回复视图：只列「最后一条是客户发的」会话（来自索引，索引未就绪时用未读估算） */
  const [pendingMode, setPendingMode] = useState(false)
  const [pending, setPending] = useState<PendingReplyView[]>([])
  const [pendingReady, setPendingReady] = useState(true)
  /** 等待时长每分钟刷新一次（渲染期不读 Date.now） */
  const [nowMs, setNowMs] = useState(() => Date.now())
  const locateIssueAt = useWorkbenchStore((s) => s.locateIssueAt)
  /** 历史消息命中（本地 FTS 索引；≥2 字才查，1 个字噪音太大）。q 用于丢弃过期结果 */
  const [hitState, setHitState] = useState<{
    q: string
    hits: SearchHitView[]
    busy: boolean
    err: string | null
  }>({ q: '', hits: [], busy: false, err: null })

  // 稳定回调（配合行组件 memo：非目标行的 active/session 未变时不重渲染）
  const handleSelect = useCallback((id: string) => void selectSession(id), [selectSession])
  const handleFoldToggle = useCallback(() => setFoldExpanded((v) => !v), [])

  // 关键词 ≥2 字时检索历史消息（300ms 防抖；命中行点击跳到该会话对应时间）。
  // 注意：effect 体内不做同步 setState —— 只在定时器/回调里写，避免级联渲染。
  useEffect(() => {
    const q = keyword.trim()
    if (q.length < 2 || !wxid) return
    let alive = true
    const timer = window.setTimeout(() => {
      setHitState({ q, hits: [], busy: true, err: null })
      void window.api?.cs?.search
        ?.messages(wxid, q, { limit: 20 })
        .then((r) => {
          if (!alive) return
          setHitState((prev) =>
            prev.q !== q
              ? prev
              : {
                  q,
                  hits: r?.ok ? (r.hits ?? []) : [],
                  busy: false,
                  err: r?.ok ? null : '检索失败'
                }
          )
        })
        .catch(() => {
          if (alive)
            setHitState((prev) => (prev.q === q ? { ...prev, busy: false, err: '检索失败' } : prev))
        })
    }, 300)
    return () => {
      alive = false
      window.clearTimeout(timer)
    }
  }, [keyword, wxid])

  const pendingBusyRef = useRef(false)
  const lastPendingAtRef = useRef(0)

  /** 拉一次待回复列表；dbChanged 会高频触发，15s 内不重复打 */
  const refreshPending = useCallback(async (): Promise<void> => {
    if (!wxid) return
    if (pendingBusyRef.current) return
    pendingBusyRef.current = true
    try {
      const r = await window.api?.cs?.search
        ?.pending?.(wxid, { days: 7, limit: 50 })
        .catch(() => null)
      if (!r?.ok) return
      if (r.indexReady === false) {
        // 索引还没建好：退成「有未读且最后一条不是我」的估算口径，并标注出来
        const list = useWorkbenchStore.getState().sessions
        const fallback: PendingReplyView[] = list
          .filter(
            (s) =>
              !s.isFoldGroup &&
              !s.isOfficialAccount &&
              !s.isWeCom &&
              s.unreadCount > 0 &&
              s.lastMsgIsSend !== true
          )
          .sort((a, b) => (a.lastTimestamp || 0) - (b.lastTimestamp || 0))
          .map((s) => ({
            sessionId: s.username,
            sessionName: s.displayName || s.username,
            lastTs: s.lastTimestamp,
            senderName: s.displayName || '',
            text: ''
          }))
        setPending(fallback)
        setPendingReady(false)
      } else {
        setPending(r.pending ?? [])
        setPendingReady(true)
      }
    } finally {
      pendingBusyRef.current = false
    }
  }, [wxid])

  const refreshPendingThrottled = useCallback((): void => {
    if (Date.now() - lastPendingAtRef.current < 15_000) return
    lastPendingAtRef.current = Date.now()
    void refreshPending()
  }, [refreshPending])

  // 首次拉一次 + 每 2 分钟刷新（等待时长与队列会变）
  useEffect(() => {
    void refreshPending()
    const timer = window.setInterval(() => void refreshPending(), 120_000)
    return () => window.clearInterval(timer)
  }, [refreshPending])

  // 等待时长每分钟重算（只影响文案，不重查）
  useEffect(() => {
    const timer = window.setInterval(() => setNowMs(Date.now()), 60_000)
    return () => window.clearInterval(timer)
  }, [])

  // 订阅微信库变化：会话库变化时刷新列表（T5 监控桥）
  useEffect(() => {
    const unsubscribe = window.api?.cs?.wx?.onDbChanged?.((payload) => {
      if (payload.info.sessionChanged) {
        void refreshSessions()
        refreshPendingThrottled()
      }
    })
    return unsubscribe
  }, [refreshSessions, refreshPendingThrottled])

  const filtered = useMemo(() => {
    const kw = keyword.trim().toLowerCase()
    if (!kw) return sessions
    return sessions.filter((s) => {
      const hay =
        `${s.displayName} ${s.nickname ?? ''} ${s.remark ?? ''} ${s.alias ?? ''} ${s.summary}`.toLowerCase()
      return hay.includes(kw)
    })
  }, [sessions, keyword])

  // 键盘选中的行滚进视口（block:'nearest'：已经在视野里就不动）
  useEffect(() => {
    if (kbIdx < 0) return
    const el = document.querySelector('.wb-session.is-kb')
    el?.scrollIntoView({ block: 'nearest' })
  }, [kbIdx])

  const isSearching = keyword.trim().length > 0

  // 分组：折叠夹子会话（isCollapsed 且非虚拟项）收进折叠夹，不参与主列表
  // 主列表：置顶在前，其余（含折叠夹虚拟项）按最后消息时间(sortTimestamp)倒序
  const { pinnedItems, normalItems, foldGroup, foldChildren } = useMemo(() => {
    const children: SessionSummary[] = []
    const pinned: SessionSummary[] = []
    const normal: SessionSummary[] = []
    let fold: SessionSummary | null = null
    for (const s of filtered) {
      if (s.isFoldGroup) {
        fold = s
      } else if (s.isCollapsed) {
        children.push(s)
      } else if (s.isPinned) {
        pinned.push(s)
      } else {
        normal.push(s)
      }
    }
    const byTime = (a: SessionSummary, b: SessionSummary): number =>
      (b.sortTimestamp || b.lastTimestamp || 0) - (a.sortTimestamp || a.lastTimestamp || 0)
    pinned.sort(byTime)
    normal.sort(byTime)
    children.sort(byTime)
    // 折叠夹虚拟项按时间混排进 normal（无虚拟项但有折叠子会话时，在最前插一个锚点）
    if (fold) {
      normal.push(fold)
      normal.sort(byTime)
    }
    return { pinnedItems: pinned, normalItems: normal, foldGroup: fold, foldChildren: children }
  }, [filtered])

  // 折叠夹聚合：未读总和 + 最新子会话摘要（取首行预览）
  const foldUnreadTotal = foldChildren.reduce((sum, s) => sum + (s.unreadCount || 0), 0)
  const firstPreview = foldChildren.length > 0 ? previewSummary(foldChildren[0].summary) : ''
  const foldSummary =
    foldChildren.length === 0
      ? '暂无消息'
      : foldChildren.length === 1
        ? firstPreview || '暂无消息'
        : `${foldChildren[0].displayName || foldChildren[0].username}: ${firstPreview || '暂无消息'}`

  // 渲染行项：置顶在前，normal 按时间倒序；折叠夹虚拟项处插入折叠夹（+展开子项）
  const renderFoldGroup = (): React.JSX.Element[] => {
    const anchor = foldGroup ?? foldChildren[0]
    if (!anchor) return []
    const items: React.JSX.Element[] = [
      <FoldGroupItem
        key="__foldgroup__"
        session={anchor}
        expanded={foldExpanded}
        unreadTotal={foldUnreadTotal}
        summary={foldSummary}
        onToggle={handleFoldToggle}
      />
    ]
    if (foldExpanded) {
      for (const c of foldChildren) {
        items.push(
          <SessionItem
            key={c.username}
            session={c}
            isChild
            active={c.username === activeSessionId}
            onSelect={handleSelect}
          />
        )
      }
    }
    return items
  }

  const renderSession = (s: SessionSummary, waitMs?: number, kb?: boolean): React.JSX.Element => (
    <SessionItem
      key={s.username}
      session={s}
      active={s.username === activeSessionId}
      waitMs={waitMs}
      kb={kb}
      onSelect={handleSelect}
    />
  )

  // 待回复视图：索引里的会话按等待时长排序；索引里没有的会话（例如超过 30 天）不参与
  const pendingSessions = useMemo(() => {
    if (!pendingMode) return [] as Array<{ p: PendingReplyView; s: SessionSummary }>
    const byId = new Map(sessions.map((s) => [s.username, s]))
    return pending
      .map((p) => ({ p, s: byId.get(p.sessionId) }))
      .filter((x): x is { p: PendingReplyView; s: SessionSummary } => !!x.s)
  }, [pendingMode, pending, sessions])

  let rows: React.JSX.Element[]
  if (isSearching) {
    // 搜索时平铺所有匹配（含折叠子会话），不按组折叠
    rows = filtered.map((s, i) => renderSession(s, undefined, i === kbIdx))
  } else if (pendingMode) {
    rows = pendingSessions.map(({ p, s: session }) => renderSession(session, nowMs - p.lastTs))
  } else {
    rows = []
    for (const s of pinnedItems) rows.push(renderSession(s))
    for (const s of normalItems) {
      if (s.isFoldGroup) {
        rows.push(...renderFoldGroup())
      } else {
        rows.push(renderSession(s))
      }
    }
    // 无折叠夹虚拟项但有折叠子会话：折叠夹附在列表末尾
    if (!foldGroup && foldChildren.length > 0) rows.push(...renderFoldGroup())
  }

  return (
    <div className="wb-session-list">
      <div className="wb-session-header">
        会话
        <span className="wb-session-count">（{sessions.length}）</span>
        <button
          type="button"
          className={`wb-pending-btn${pendingMode ? ' is-on' : ''}`}
          onClick={() => {
            setPendingMode((v) => !v)
            void refreshPending()
          }}
          title={`${pendingReady ? '最后一条是客户发的会话（按等待时长排序）' : '索引建立中：按未读估算'}`}
        >
          待回复 {pending.length}
          {!pendingReady && '*'}
        </button>
      </div>
      <div className="wb-session-search">
        <input
          className="ui-input wb-session-search-input"
          placeholder="搜索会话与聊天记录"
          title="搜索会话与聊天记录（Ctrl+K）· ↑/↓ 选择 · Enter 打开"
          value={keyword}
          onChange={(e) => {
            setKeyword(e.target.value)
            setKbIdx(-1)
          }}
          onKeyDown={(e) => {
            if (!isSearching) return
            const n = filtered.length
            if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
              if (n === 0) return
              e.preventDefault()
              setKbIdx((i) => (e.key === 'ArrowDown' ? (i + 1) % n : i <= 0 ? n - 1 : i - 1))
              return
            }
            if (e.key === 'Enter') {
              const target = filtered[kbIdx >= 0 ? kbIdx : 0]
              if (!target) return
              e.preventDefault()
              handleSelect(target.username)
              return
            }
            if (e.key === 'Escape') {
              setKeyword('')
              setKbIdx(-1)
            }
          }}
        />
      </div>
      {keyword.trim().length >= 2 && hitState.q === keyword.trim() && (
        <div className="wb-hit-section">
          <div className="wb-hit-head">
            聊天记录
            <span className="ui-num wb-hit-count">
              {hitState.busy ? '检索中…' : hitState.hits.length}
            </span>
          </div>
          {hitState.err && <div className="wb-hit-empty">{hitState.err}</div>}
          {!hitState.err && !hitState.busy && hitState.hits.length === 0 && (
            <div className="wb-hit-empty">最近 30 天没有匹配的消息</div>
          )}
          {hitState.hits.map((h) => {
            const d = new Date(h.ts)
            const stamp = `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
            return (
              <div
                key={h.id}
                className="wb-hit"
                role="button"
                tabIndex={0}
                title={`${h.sessionName} · ${h.senderName} · 点击跳到这条消息`}
                onClick={() => void locateIssueAt(h.sessionId, h.ts)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault()
                    void locateIssueAt(h.sessionId, h.ts)
                  }
                }}
              >
                <div className="wb-hit-top">
                  <span className="wb-hit-session">{h.sessionName}</span>
                  <span className="ui-num wb-hit-time">{stamp}</span>
                </div>
                <div className="wb-hit-text">
                  <span className="wb-hit-sender">{h.senderName}</span>：{h.snippet}
                </div>
              </div>
            )
          })}
        </div>
      )}
      {pendingMode && !pendingReady && (
        <div className="wb-pending-note">索引建立中：待回复按「有未读且最后一条不是我」估算</div>
      )}
      {rows}
      {!pendingMode && filtered.length === 0 && (
        <div className="wb-session-empty">
          {keyword ? '没有匹配的会话' : '暂无会话，请先在 设置 → 微信数据与密钥 连接'}
        </div>
      )}
      {pendingMode && !isSearching && pendingSessions.length === 0 && (
        <div className="wb-session-empty">
          {pendingReady ? '最近 7 天没有等你回复的会话' : '暂无估算的待回复'}
        </div>
      )}
    </div>
  )
}

export default SessionList
