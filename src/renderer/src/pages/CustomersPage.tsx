import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useWorkbenchStore } from '../stores/workbench'
import { avatarColor, formatSessionTime } from '../lib/ui'
import { useSessionAvatar } from '../lib/sessionAvatar'
import { deriveCustomers, secondaryLabel, TAG_ORDER, type CustomerProfile } from '../lib/customers'
import { toast } from '../stores/toast'
import ConnectGuide from '../components/ConnectGuide'
import CountUp from '../components/ui/CountUp'
import type { CustomerStored } from '../../../shared/customerProfile'
import type {
  SnsAnalysisResult,
  SnsMediaResult,
  SnsMoment,
  SnsTimelineResult
} from '../../../shared/sns'
import './customers.css'
import { useAsyncEffect } from '../lib/useAsyncEffect'

/**
 * 客户页：私域客户列表（状态标签筛选）+ 画像抽屉。
 * 列表与标签全部来自微信真实会话数据（未读/最后消息时间/会话类型/置顶），无示例算法。
 */

/**
 * 状态标签 → ui-chip 语气。
 * 列表与抽屉共用同一套映射：同一个标签在任何位置颜色一致，颜色本身就能读状态。
 * （超时未回=红 / 待回复=琥珀 / 近期互动=绿 / 其余=中性）
 */
function statusTone(tag: string): string {
  if (tag === '超时未回') return 'is-bad is-line'
  if (tag === '待回复') return 'is-warn is-line'
  if (tag === '今日互动' || tag === '近7日互动') return 'is-ok is-line'
  return ''
}

/** preload 是进程启动时加载的：旧进程需要用通用 IPC 兜底，缺 handler 时提示重启 */
function snsInvoke(): ((channel: string, ...args: unknown[]) => Promise<unknown>) | null {
  const fn = window.electron?.ipcRenderer?.invoke
  return typeof fn === 'function'
    ? (fn as unknown as (channel: string, ...args: unknown[]) => Promise<unknown>)
    : null
}

function snsErrText(error?: string): string {
  const text = String(error || '').trim()
  if (!text) return '朋友圈读取失败'
  if (/No handler registered|no handler/i.test(text)) {
    return '朋友圈接口未加载，请完全退出应用后重新启动（刷新页面无效）'
  }
  return text
}

/** 真实头像：会话自带 URL 优先，失败/缺失时经 IPC 取本地 head_image，最后回退首字块 */
function CustomerAvatar({
  profile,
  size
}: {
  profile: CustomerProfile
  size?: 'lg'
}): React.JSX.Element {
  const { avatarUrl, markUrlFailed } = useSessionAvatar(profile.session)
  // 仅屏蔽当前 URL 的加载失败；头像源变更（如本地兜底）后可自动重试
  const [broken, setBroken] = useState<string | null>(null)
  const cls = size === 'lg' ? 'cu-avatar lg' : 'cu-avatar'
  if (avatarUrl && /^(https?:|data:image)/.test(avatarUrl) && broken !== avatarUrl) {
    return (
      <img
        className={`${cls} cu-avatar-img`}
        src={avatarUrl}
        alt={profile.name.slice(0, 1)}
        referrerPolicy="no-referrer"
        onError={() => {
          setBroken(avatarUrl ?? null)
          markUrlFailed()
        }}
      />
    )
  }
  return (
    <div className={cls} style={{ background: avatarColor(profile.name) }}>
      {profile.name.slice(0, 1)}
    </div>
  )
}

/** 朋友圈缩略图：进入视口才拉取，后端下载/解密后走 ct-media 缓存 */
function MomentThumb({
  wxid,
  media
}: {
  wxid: string
  media: SnsMoment['media'][number]
}): React.JSX.Element {
  const ref = useRef<HTMLSpanElement>(null)
  const [src, setSrc] = useState('')
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    let alive = true
    const el = ref.current
    if (!el) return
    const load = async (): Promise<void> => {
      const api = window.api?.cs?.sns
      const invoke = snsInvoke()
      if (!api?.media && !invoke) {
        setFailed(true)
        return
      }
      try {
        const r = api?.media
          ? await api.media(wxid, media.thumb || media.url, media.thumbKey || media.key)
          : ((await invoke?.(
              'cs:sns:media',
              wxid,
              media.thumb || media.url,
              media.thumbKey || media.key
            )) as SnsMediaResult | undefined)
        if (!alive) return
        if (r?.ok && r.url) setSrc(r.url)
        else setFailed(true)
      } catch {
        if (alive) setFailed(true)
      }
    }
    if (typeof IntersectionObserver === 'undefined') {
      void load()
      return
    }
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          io.disconnect()
          void load()
        }
      },
      { root: el.closest('.cu-drawer-body'), rootMargin: '160px' }
    )
    io.observe(el)
    return () => {
      alive = false
      io.disconnect()
    }
  }, [wxid, media.url, media.thumb, media.key, media.thumbKey])

  return (
    <span ref={ref} className="cu-moment-thumb">
      {src ? (
        <img src={src} alt="" loading="lazy" />
      ) : failed ? (
        <span>图</span>
      ) : (
        <span className="ui-spin" />
      )}
    </span>
  )
}

function ProfileDrawer({
  customer,
  wxid,
  onSaved,
  onClose,
  onPrev,
  onNext,
  hasPrev,
  hasNext
}: {
  customer: CustomerProfile
  /** 账号（档案按账号作用域存） */
  wxid: string
  onSaved: () => void | Promise<void>
  onClose: () => void
  /** 按列表顺序切换上/下一个客户（键盘 ←/→ 同效）；没有邻居时按钮禁用 */
  onPrev?: () => void
  onNext?: () => void
  hasPrev?: boolean
  hasNext?: boolean
}): React.JSX.Element {
  const gotoSession = useWorkbenchStore((s) => s.gotoSession)
  // 表单初值来自客户；调用方用 key={wxid} 保证换客户时重挂载（否则会残留上一个客户的草稿）
  const [source, setSource] = useState(customer.source)
  const [note, setNote] = useState(customer.note)
  const [newTag, setNewTag] = useState('')
  const [busy, setBusy] = useState(false)
  const [pane, setPane] = useState<'profile' | 'moments'>('profile')
  const [moments, setMoments] = useState<SnsMoment[] | null>(null)
  const [momentsLoading, setMomentsLoading] = useState(false)
  const [momentsError, setMomentsError] = useState('')
  const [analysis, setAnalysis] = useState('')
  const [analysisLoading, setAnalysisLoading] = useState(false)
  const [analysisError, setAnalysisError] = useState('')

  const api = window.api?.cs?.customers

  const saveFields = async (): Promise<void> => {
    if (!api?.setFields || !wxid) return
    setBusy(true)
    try {
      const res = await api.setFields(wxid, customer.wxid, { source, note })
      if (!res.ok) {
        toast.error(res.error || '保存失败')
        return
      }
      toast.success('已保存到客户档案')
      await onSaved()
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '保存失败')
    } finally {
      setBusy(false)
    }
  }

  const addTag = async (): Promise<void> => {
    const tag = newTag.trim()
    if (!api?.setTag || !wxid || !tag) return
    setBusy(true)
    try {
      const res = await api.setTag(wxid, customer.wxid, tag)
      if (!res.ok) {
        toast.error(res.error || '打标签失败')
        return
      }
      setNewTag('')
      await onSaved()
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '打标签失败')
    } finally {
      setBusy(false)
    }
  }

  const removeTag = async (tag: string): Promise<void> => {
    if (!api?.removeTag || !wxid) return
    try {
      const res = await api.removeTag(wxid, customer.wxid, tag)
      if (!res.ok) {
        toast.error(res.error || '删除标签失败')
        return
      }
      await onSaved()
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '删除标签失败')
    }
  }

  const loadMoments = useCallback(async (): Promise<void> => {
    if (customer.isGroup) return
    const sns = window.api?.cs?.sns
    const invoke = snsInvoke()
    if (!sns?.timeline && !invoke) {
      setMoments([])
      setMomentsError(snsErrText('No handler registered'))
      return
    }
    setMomentsLoading(true)
    setMomentsError('')
    setAnalysis('')
    setAnalysisError('')
    try {
      const res = sns?.timeline
        ? await sns.timeline(wxid, { username: customer.wxid, limit: 20 })
        : ((await invoke?.('cs:sns:timeline', wxid, {
            username: customer.wxid,
            limit: 20
          })) as SnsTimelineResult | undefined)
      if (res?.ok) {
        setMoments(res.moments ?? [])
      } else {
        setMoments([])
        setMomentsError(snsErrText(res?.error) || '朋友圈读取失败')
      }
    } catch (e) {
      setMoments([])
      setMomentsError(e instanceof Error ? e.message : '朋友圈读取失败')
    } finally {
      setMomentsLoading(false)
    }
  }, [customer.isGroup, customer.wxid, wxid])

  const analyzeMoments = async (): Promise<void> => {
    const sns = window.api?.cs?.sns
    const invoke = snsInvoke()
    if ((!sns?.analyze && !invoke) || (moments?.length ?? 0) === 0) return
    setAnalysisLoading(true)
    setAnalysisError('')
    try {
      const r = sns?.analyze
        ? await sns.analyze(wxid, customer.wxid, 20)
        : ((await invoke?.('cs:sns:analyze', wxid, customer.wxid, 20)) as
            SnsAnalysisResult | undefined)
      if (r?.ok && r.text) setAnalysis(r.text)
      else setAnalysisError(snsErrText(r?.error) || 'AI 分析失败')
    } catch (e) {
      setAnalysisError(e instanceof Error ? e.message : 'AI 分析失败')
    } finally {
      setAnalysisLoading(false)
    }
  }

  useAsyncEffect(async () => {
    if (pane !== 'moments' || moments !== null) return
    await loadMoments()
  }, [pane, moments, loadMoments])

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        onClose()
        return
      }
      // ←/→ 切换上/下一个客户：输入框里不劫持（那里方向键是移动光标）
      const tag = (e.target as HTMLElement | null)?.tagName
      const typing = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT'
      if (typing || (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight')) return
      const go = e.key === 'ArrowLeft' ? onPrev : onNext
      const can = e.key === 'ArrowLeft' ? hasPrev : hasNext
      if (go && can) {
        e.preventDefault()
        go()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose, onPrev, onNext, hasPrev, hasNext])

  return (
    <div className="cu-drawer-mask" onClick={onClose}>
      <aside className="cu-drawer" onClick={(e) => e.stopPropagation()}>
        <header className="cu-drawer-head">
          <CustomerAvatar profile={customer} size="lg" />
          <div className="cu-drawer-title">
            <div className="cu-name-row">
              <span className="cu-name">{customer.name}</span>
              <span className={`ui-chip is-sm${customer.isGroup ? ' is-line cu-kind-group' : ''}`}>
                {customer.isGroup ? '群聊' : '个人'}
              </span>
              {customer.unreadCount > 0 && (
                <span className="cu-unread ui-num">{customer.unreadCount}</span>
              )}
            </div>
            <div className="cu-wxid ui-num">{customer.wxid}</div>
          </div>
          <div className="cu-drawer-nav">
            <button
              type="button"
              className="ui-btn is-ghost is-sm"
              disabled={!hasPrev}
              onClick={onPrev}
              title="上一个客户（←）"
              aria-label="上一个客户"
            >
              ‹
            </button>
            <button
              type="button"
              className="ui-btn is-ghost is-sm"
              disabled={!hasNext}
              onClick={onNext}
              title="下一个客户（→）"
              aria-label="下一个客户"
            >
              ›
            </button>
          </div>
          <button
            type="button"
            className="ui-btn is-ghost is-sm cu-drawer-close"
            onClick={onClose}
            aria-label="关闭客户画像"
          >
            ✕
          </button>
        </header>

        <div className="cu-drawer-tabs" role="tablist" aria-label="客户画像">
          <button
            type="button"
            role="tab"
            aria-selected={pane === 'profile'}
            className={`cu-drawer-tab${pane === 'profile' ? ' is-on' : ''}`}
            onClick={() => setPane('profile')}
          >
            资料
          </button>
          {!customer.isGroup && (
            <button
              type="button"
              role="tab"
              aria-selected={pane === 'moments'}
              className={`cu-drawer-tab${pane === 'moments' ? ' is-on' : ''}`}
              onClick={() => setPane('moments')}
            >
              朋友圈
            </button>
          )}
        </div>

        <div className="cu-drawer-body">
          {pane === 'profile' && (
            <>
              <section className="cu-section">
                <div className="ui-label cu-section-title">状态标签</div>
                <div className="cu-tags">
                  {customer.statusTags.map((t) => (
                    <span key={t} className={`ui-chip is-sm ${statusTone(t)}`}>
                      {t}
                    </span>
                  ))}
                </div>
              </section>

              <section className="cu-section">
                <div className="ui-label cu-section-title">资料</div>
                <div className="cu-kv">
                  <span>备注</span>
                  <span>{customer.remark || '—'}</span>
                </div>
                <div className="cu-kv">
                  <span>微信昵称</span>
                  <span>{customer.nickname || '—'}</span>
                </div>
              </section>

              <section className="cu-section">
                <div className="ui-label cu-section-title">活跃情况</div>
                <div className="cu-kv">
                  <span>最近活跃</span>
                  <span className="ui-num">{formatSessionTime(customer.lastActive)}</span>
                </div>
                <div className="cu-kv">
                  <span>未读消息</span>
                  <span className="ui-num">{customer.unreadCount}</span>
                </div>
                <div className="cu-kv cu-kv-block">
                  <span>最近消息</span>
                  <span className="cu-summary-cell">{customer.summary || '—'}</span>
                </div>
              </section>

              <section className="cu-section">
                <div className="ui-label cu-section-title">客户档案</div>
                <div className="cu-kv">
                  <span>建档时间</span>
                  <span className="ui-num">
                    {customer.firstSeenAt ? formatSessionTime(customer.firstSeenAt) : '未建档'}
                  </span>
                </div>
                <label className="cu-field">
                  <span>来源</span>
                  <input
                    className="ui-input"
                    value={source}
                    disabled={busy}
                    placeholder={'如：抖音探店视频 / 门店扫码 / 老客介绍'}
                    onChange={(e) => setSource(e.target.value)}
                  />
                </label>
                <label className="cu-field">
                  <span>内部备注</span>
                  <textarea
                    className="ui-textarea"
                    rows={2}
                    value={note}
                    disabled={busy}
                    placeholder={'大客户 / 账期客户 / 慎报价…（微信备注里放不下这些）'}
                    onChange={(e) => setNote(e.target.value)}
                  />
                </label>
                <button
                  type="button"
                  className="ui-btn is-primary cu-save"
                  disabled={busy || (source === customer.source && note === customer.note)}
                  onClick={() => void saveFields()}
                >
                  {busy ? '保存中…' : '保存来源与备注'}
                </button>

                <div className="ui-label cu-section-title cu-sub-title">
                  人工标签 <span className="ui-num">{customer.manualTags.length}</span>
                </div>
                <div className="cu-tags">
                  {customer.manualTags.length === 0 && (
                    <span className="cu-hint-inline">还没有人工标签</span>
                  )}
                  {customer.manualTags.map((t) => (
                    <span key={t} className="ui-chip is-sm is-warn cu-manual-tag">
                      {t}
                      <button
                        type="button"
                        title={'删除标签'}
                        className="cu-tag-x"
                        onClick={() => void removeTag(t)}
                      >
                        ✕
                      </button>
                    </span>
                  ))}
                </div>
                <div className="cu-tag-add">
                  <input
                    className="ui-input"
                    value={newTag}
                    disabled={busy}
                    placeholder={'打一个标签（回车添加）'}
                    onChange={(e) => setNewTag(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') void addTag()
                    }}
                  />
                  <button
                    type="button"
                    className="ui-btn"
                    disabled={busy || newTag.trim() === ''}
                    onClick={() => void addTag()}
                  >
                    添加
                  </button>
                </div>
                <div className="cu-drawer-hint">来源与标签用于触达筛选和归因。</div>
              </section>
            </>
          )}

          {pane === 'moments' && (
            <section className="cu-section cu-moments">
              <div className="cu-moments-head">
                <span className="cu-hint-inline">本机缓存</span>
                <div className="cu-moments-actions">
                  {(moments?.length ?? 0) > 0 && (
                    <button
                      type="button"
                      className="ui-link"
                      disabled={analysisLoading || momentsLoading}
                      onClick={() => void analyzeMoments()}
                      title="把当前动态文本发给已配置的模型做总结"
                    >
                      {analysisLoading ? '分析中…' : 'AI 分析'}
                    </button>
                  )}
                  <button
                    type="button"
                    className="ui-link"
                    disabled={momentsLoading || analysisLoading}
                    onClick={() => void loadMoments()}
                  >
                    {momentsLoading ? '读取中…' : '刷新'}
                  </button>
                </div>
              </div>
              {analysisError && <div className="cu-moments-empty is-error">{analysisError}</div>}
              {analysis && <div className="cu-moment-analysis">{analysis}</div>}
              {momentsLoading && (
                <div className="cu-moments-empty">
                  <span className="ui-spin" />
                  正在读取本机朋友圈…
                </div>
              )}
              {!momentsLoading && momentsError && (
                <div className="cu-moments-empty is-error">{momentsError}</div>
              )}
              {!momentsLoading && !momentsError && moments?.length === 0 && (
                <div className="cu-moments-empty">
                  <b>本机没有缓存到 TA 的朋友圈</b>
                  <span>只显示 PC 微信已同步的动态，不代表全量。</span>
                </div>
              )}
              {!momentsLoading && !momentsError && (moments?.length ?? 0) > 0 && (
                <div className="cu-moment-list">
                  {moments!.map((m) => {
                    const videos = m.media.filter((x) => x.kind === 'video').length
                    const images = m.media.length - videos
                    const d = new Date(m.createTime * 1000)
                    const time = Number.isNaN(d.getTime())
                      ? ''
                      : `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
                    const thumb = m.media.find((x) => x.kind === 'image')
                    return (
                      <article key={m.id} className="cu-moment">
                        <div className="cu-moment-main">
                          <div className="cu-moment-meta">
                            <span className="ui-num">{time}</span>
                            {m.media.length > 0 && (
                              <span className="ui-num">
                                {images > 0 ? `${images} 图` : ''}
                                {images > 0 && videos > 0 ? ' · ' : ''}
                                {videos > 0 ? `${videos} 视频` : ''}
                              </span>
                            )}
                          </div>
                          {m.content && <p className="cu-moment-text">{m.content}</p>}
                          {!m.content && m.share && (
                            <p className="cu-moment-text">[分享] {m.share.title}</p>
                          )}
                          {!m.content && !m.share && m.media.length > 0 && (
                            <p className="cu-moment-text">[图片/视频]</p>
                          )}
                          {(m.likes.length > 0 || m.comments.length > 0) && (
                            <div className="cu-moment-social">
                              {m.likes.length > 0 && (
                                <span>
                                  赞 {m.likes.slice(0, 8).join('、')}
                                  {m.likes.length > 8 ? '…' : ''}
                                </span>
                              )}
                              {m.comments.slice(0, 3).map((c, i) => (
                                <span key={`${m.id}-c${i}`}>
                                  {c.nickname}：{c.content}
                                </span>
                              ))}
                            </div>
                          )}
                        </div>
                        {thumb && <MomentThumb wxid={wxid} media={thumb} />}
                      </article>
                    )
                  })}
                </div>
              )}
            </section>
          )}
        </div>

        <footer className="cu-drawer-foot">
          <button
            type="button"
            className="ui-btn is-primary cu-goto"
            onClick={() => {
              onClose()
              gotoSession(customer.wxid)
            }}
          >
            进入会话
          </button>
          <div className="cu-drawer-hint">标签基于微信会话数据（未读/时间/类型）实时判断</div>
        </footer>
      </aside>
    </div>
  )
}

function CustomersPage(): React.JSX.Element {
  const sessions = useWorkbenchStore((s) => s.sessions)
  const source = useWorkbenchStore((s) => s.source)
  const refreshSessions = useWorkbenchStore((s) => s.refreshSessions)
  const [tagFilter, setTagFilter] = useState<string | null>(null)
  const [keyword, setKeyword] = useState('')
  /** 排序：默认 = 待回复优先（deriveCustomers 的口径）；点列头改成指定列排序 */
  const [sortKey, setSortKey] = useState<'default' | 'name' | 'active' | 'unread'>('default')
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('desc')
  /** 批量打标签：勾选的客户 + 待打的标签 */
  const [picked, setPicked] = useState<Set<string>>(new Set())
  const [batchTag, setBatchTag] = useState('')
  const [batchBusy, setBatchBusy] = useState(false)
  /** 分组折叠状态（与微信一致：组头可点开点合） */
  const [collapsed, setCollapsed] = useState<{ group: boolean; person: boolean }>({
    group: false,
    person: false
  })
  /** 抽屉里展示哪个客户:只记 id,渲染时从实时列表取(见下方 selected) */
  const [selectedId, setSelectedId] = useState<string | null>(null)
  /** 当前时间（mount 后异步测量 + 每分钟校准，避免渲染期取 Date.now） */
  const [nowMs, setNowMs] = useState<number>(0)

  const wxid = useWorkbenchStore((s) => s.wxid)

  useEffect(() => {
    const tick = window.setTimeout(() => setNowMs(Date.now()), 0)
    const timer = window.setInterval(() => setNowMs(Date.now()), 60_000)
    return () => {
      window.clearTimeout(tick)
      window.clearInterval(timer)
    }
  }, [])

  // 会话变化（新消息/已读状态）时刷新会话列表
  useEffect(() => {
    const unsubscribe = window.api?.cs?.wx?.onDbChanged?.((payload) => {
      if (payload.info.sessionChanged) void refreshSessions()
    })
    return unsubscribe
  }, [refreshSessions])

  // ── 客户档案（持久层）──
  // 会话是微信给的实时列表，档案是我们自己攒的（来源/备注/人工标签）。
  // 先 sync 把微信侧事实并进来（幂等、不碰用户字段），再 list 取回合并。
  const [storedProfiles, setStoredProfiles] = useState<Map<string, CustomerStored>>(new Map())
  const reloadProfiles = useCallback(async (): Promise<void> => {
    const api = window.api?.cs?.customers
    if (!api || !wxid) return
    await api.sync(wxid).catch(() => null)
    const res = await api.list(wxid).catch(() => null)
    if (res?.ok && res.items) {
      setStoredProfiles(new Map(res.items.map((i) => [i.username, i])))
    }
  }, [wxid])

  // 档案只随「用户改动 / 账号切换」变化，不必跟着每条新消息刷新
  useAsyncEffect(reloadProfiles, [reloadProfiles])

  const customers = useMemo(
    () => deriveCustomers(sessions, nowMs, storedProfiles),
    [sessions, nowMs, storedProfiles]
  )

  /**
   * 抽屉的客户按 id 从**实时列表**取:
   * 之前存的是对象快照 —— 列表刷新后抽屉还显示旧数据;客户消失(清空数据/会话被删)时抽屉也不关。
   * 现在客户不存在就自然变成 null,抽屉自己收起来。
   */
  const selected = useMemo(
    () => (selectedId ? (customers.find((c) => c.wxid === selectedId) ?? null) : null),
    [selectedId, customers]
  )

  const tagCounts = useMemo(() => {
    const m = new Map<string, number>()
    for (const c of customers) {
      for (const t of c.statusTags) m.set(t, (m.get(t) ?? 0) + 1)
    }
    return m
  }, [customers])
  // 「群聊 / 个人」不再进筛选条：列表已经按这两组分开，组头就是入口。
  // 同一条信息出现在两处，用户还得选一次，纯属冗余。
  const tagOptions = useMemo(
    () => TAG_ORDER.filter((t) => t !== '群聊' && t !== '个人' && tagCounts.has(t)),
    [tagCounts]
  )
  // 已选标签若已从可选集合消失（时间窗口/会话更新导致），按未筛选处理，避免残留空筛选
  const effectiveTag = tagFilter !== null && tagOptions.includes(tagFilter) ? tagFilter : null
  const hasFilters = keyword.trim() !== '' || effectiveTag !== null

  const filtered = useMemo(() => {
    const kw = keyword.trim().toLowerCase()
    return customers.filter((c) => {
      if (effectiveTag && !c.statusTags.includes(effectiveTag)) return false
      if (!kw) return true
      return (
        c.name.toLowerCase().includes(kw) ||
        c.remark.toLowerCase().includes(kw) ||
        c.nickname.toLowerCase().includes(kw) ||
        c.wxid.toLowerCase().includes(kw) ||
        c.statusTags.some((t) => t.includes(kw))
      )
    })
  }, [customers, effectiveTag, keyword])

  /**
   * 按会话类型分组：与微信的交互一致——群聊在上、个人在下，每组一条可折叠的组头。
   * 组内沿用列表本身的顺序（最近活跃倒序），筛选/搜索对两组同时生效。
   */
  const togglePicked = (id: string): void => {
    setPicked((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  /** 批量打标签：逐个写，失败的单独计数（不因为一个失败就中断整批） */
  const applyBatchTag = async (): Promise<void> => {
    const tag = batchTag.trim()
    const api = window.api?.cs?.customers
    if (!api?.setTag || !wxid || !tag || picked.size === 0 || batchBusy) return
    setBatchBusy(true)
    let ok = 0
    let fail = 0
    for (const username of picked) {
      const res = await api.setTag(wxid, username, tag).catch(() => null)
      if (res?.ok) ok += 1
      else fail += 1
    }
    setBatchBusy(false)
    setPicked(new Set())
    setBatchTag('')
    await reloadProfiles()
    if (fail === 0) toast.success(`已为 ${ok} 个客户打上「${tag}」`)
    else toast.error(`${ok} 个成功，${fail} 个失败`)
  }

  /** 点同一列头在 升/降 之间切换；不同列则从该列的默认方向开始 */
  const toggleSort = (key: 'name' | 'active' | 'unread'): void => {
    if (sortKey !== key) {
      setSortKey(key)
      setSortDir(key === 'name' ? 'asc' : 'desc')
      return
    }
    setSortDir((d) => (d === 'asc' ? 'desc' : 'asc'))
  }

  const ordered = useMemo(() => {
    if (sortKey === 'default') return filtered
    const dir = sortDir === 'asc' ? 1 : -1
    return [...filtered].sort((a, b) => {
      if (sortKey === 'name') return a.name.localeCompare(b.name, 'zh-Hans-CN') * dir
      if (sortKey === 'unread') return (a.unreadCount - b.unreadCount) * dir
      return (a.lastActive - b.lastActive) * dir
    })
  }, [filtered, sortKey, sortDir])

  const sections = useMemo(
    () =>
      [
        { key: 'group' as const, label: '群聊', rows: ordered.filter((c) => c.isGroup) },
        { key: 'person' as const, label: '个人', rows: ordered.filter((c) => !c.isGroup) }
      ].filter((sec) => sec.rows.length > 0),
    [ordered]
  )

  // 注: 原 replyCount（待回复人数）只被页头那行统计用过；统计已并进筛选胶囊，
  // 胶囊上的数字由 tagCounts 直接渲染，这里不再需要一份中间变量。

  return (
    <div className="page-scroll cu-page">
      {/* 页头：左侧标题 + 右侧 HUD 读数。统计只出现在这里与筛选胶囊上，不另起一行。 */}
      <div className="cu-head">
        <div className="cu-head-main">
          <h2 className="page-title">客户</h2>
          <span className="cu-head-meta">标签由微信数据实时判断 · 档案随会话自动并档</span>
        </div>
        <div className="cu-hud" aria-label="客户概览">
          <div className="cu-hud-item">
            <span className="cu-hud-k">客户总数</span>
            <span className="cu-hud-v ui-num">
              <CountUp value={customers.length} />
            </span>
          </div>
          <div className="cu-hud-item">
            <span className="cu-hud-k">待回复</span>
            <span className="cu-hud-v ui-num cu-hud-warn">
              <CountUp value={tagCounts.get('待回复') ?? 0} />
            </span>
          </div>
        </div>
      </div>

      <div className="cu-toolbar">
        <div className="cu-search-wrap">
          <svg
            className="cu-search-icon"
            width="14"
            height="14"
            viewBox="0 0 16 16"
            fill="none"
            aria-hidden="true"
          >
            <circle cx="7" cy="7" r="4.5" stroke="currentColor" strokeWidth="1.4" />
            <path d="M10.5 10.5 14 14" stroke="currentColor" strokeWidth="1.4" />
          </svg>
          <input
            className="ui-input cu-search"
            placeholder="搜索客户名 / 备注 / wxid / 标签"
            value={keyword}
            onChange={(e) => setKeyword(e.target.value)}
          />
        </div>
        <div className="cu-filters">
          <button
            type="button"
            className={`ui-pill cu-filter${effectiveTag === null ? ' is-on' : ''}`}
            onClick={() => setTagFilter(null)}
          >
            全部
          </button>
          {tagOptions.map((t) => (
            <Fragment key={t}>
              {/* 分三段：待处理（待回复/超时未回）｜活跃度（今日/近7日/沉睡/久未）｜置顶 */}
              {(t === '今日互动' || t === '置顶') && (
                <span className="cu-filter-sep" aria-hidden="true" />
              )}
              <button
                type="button"
                className={`ui-pill cu-filter${effectiveTag === t ? ' is-on' : ''}`}
                onClick={() => setTagFilter(effectiveTag === t ? null : t)}
              >
                {t}
                <span className="cu-filter-n ui-num">{tagCounts.get(t)}</span>
              </button>
            </Fragment>
          ))}
          {hasFilters && (
            <button
              type="button"
              className="ui-btn is-ghost is-sm cu-filter-clear"
              onClick={() => {
                setKeyword('')
                setTagFilter(null)
              }}
            >
              ✕ 清空条件
            </button>
          )}
        </div>
      </div>

      <div className="cu-list page-card">
        {picked.size > 0 && (
          <div className="cu-batch-bar">
            <span className="cu-batch-count">
              已选 <b className="ui-num">{picked.size}</b> 个客户
            </span>
            <input
              className="ui-input cu-batch-input"
              placeholder="标签名，如：老客户"
              value={batchTag}
              disabled={batchBusy}
              onChange={(e) => setBatchTag(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void applyBatchTag()
              }}
            />
            <button
              type="button"
              className="ui-btn is-sm is-primary"
              disabled={batchBusy || !batchTag.trim()}
              onClick={() => void applyBatchTag()}
            >
              {batchBusy ? '打标签中…' : '批量打标签'}
            </button>
            <button
              type="button"
              className="ui-link"
              disabled={batchBusy}
              onClick={() => {
                setPicked(new Set())
                setBatchTag('')
              }}
            >
              取消选择
            </button>
          </div>
        )}
        <div className="cu-row cu-row-head">
          <span className="cu-check">
            <input
              type="checkbox"
              aria-label="全选当前筛选"
              checked={ordered.length > 0 && ordered.every((c) => picked.has(c.wxid))}
              onChange={(e) =>
                setPicked(e.target.checked ? new Set(ordered.map((c) => c.wxid)) : new Set())
              }
            />
          </span>
          <button
            type="button"
            className={`cu-th-sort${sortKey === 'name' ? ' is-on' : ''}`}
            title="按客户名排序"
            onClick={() => toggleSort('name')}
          >
            客户{sortKey === 'name' ? (sortDir === 'asc' ? ' ↑' : ' ↓') : ''}
          </button>
          <span>状态标签</span>
          <span>最近消息</span>
          <button
            type="button"
            className={`cu-th-sort cu-th-num${sortKey === 'active' ? ' is-on' : ''}`}
            title="按最近活跃排序"
            onClick={() => toggleSort('active')}
          >
            最近活跃{sortKey === 'active' ? (sortDir === 'asc' ? ' ↑' : ' ↓') : ''}
          </button>
          <button
            type="button"
            className={`cu-th-sort cu-th-num${sortKey === 'unread' ? ' is-on' : ''}`}
            title="按未读排序"
            onClick={() => toggleSort('unread')}
          >
            未读{sortKey === 'unread' ? (sortDir === 'asc' ? ' ↑' : ' ↓') : ''}
          </button>
        </div>
        {sections.map((sec) => (
          <Fragment key={sec.key}>
            <button
              type="button"
              className="cu-section-head"
              aria-expanded={!collapsed[sec.key]}
              onClick={() => setCollapsed((p) => ({ ...p, [sec.key]: !p[sec.key] }))}
            >
              <svg
                className={`cu-section-arrow${collapsed[sec.key] ? ' is-collapsed' : ''}`}
                width="10"
                height="10"
                viewBox="0 0 10 10"
                aria-hidden="true"
              >
                <path
                  d="M2 3.5 5 6.5 8 3.5"
                  stroke="currentColor"
                  strokeWidth="1.4"
                  fill="none"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
              <span className="cu-section-label">{sec.label}</span>
              <span className="cu-section-count ui-num">{sec.rows.length}</span>
            </button>
            {!collapsed[sec.key] &&
              sec.rows.map((c) => {
                // 群聊/个人已经由组头交代，状态列只展示真正的状态，避免同一行说两遍
                const statusOnly = c.statusTags.filter((t) => t !== '群聊' && t !== '个人')
                return (
                  <div
                    key={c.wxid}
                    className="cu-row"
                    role="button"
                    tabIndex={0}
                    onClick={() => setSelectedId(c.wxid)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault()
                        setSelectedId(c.wxid)
                      }
                    }}
                  >
                    <span
                      className="cu-check"
                      onClick={(e) => e.stopPropagation()}
                      onKeyDown={(e) => e.stopPropagation()}
                    >
                      <input
                        type="checkbox"
                        aria-label={'选择 ' + c.name}
                        checked={picked.has(c.wxid)}
                        onChange={() => togglePicked(c.wxid)}
                      />
                    </span>
                    <span className="cu-cell-name">
                      <CustomerAvatar profile={c} />
                      <span className="cu-name-stack">
                        <span className="cu-name-text">{c.name}</span>
                        {secondaryLabel(c) && (
                          <span className="cu-name-sub">{secondaryLabel(c)}</span>
                        )}
                      </span>
                    </span>
                    <span className="cu-cell-tags">
                      {statusOnly.slice(0, 2).map((t) => (
                        <span key={t} className={`ui-chip is-sm cu-status-chip ${statusTone(t)}`}>
                          {t}
                        </span>
                      ))}
                      {statusOnly.length > 2 && (
                        <span className="cu-muted cu-tag-more">+{statusOnly.length - 2}</span>
                      )}
                      {statusOnly.length === 0 && <span className="cu-muted">—</span>}
                    </span>
                    <span className="cu-cell-sum" title={c.summary || undefined}>
                      {c.summary || '—'}
                    </span>
                    <span className="cu-time ui-num">{formatSessionTime(c.lastActive)}</span>
                    <span className="cu-cell-unread">
                      {c.unreadCount > 0 ? (
                        <span className="cu-unread ui-num">{c.unreadCount}</span>
                      ) : (
                        <span className="cu-muted">—</span>
                      )}
                    </span>
                  </div>
                )
              })}
          </Fragment>
        ))}
        {filtered.length === 0 &&
          (hasFilters ? (
            <div className="ui-empty cu-empty">
              <span className="ui-empty-glyph">
                <svg width="20" height="20" viewBox="0 0 20 20" fill="none" aria-hidden="true">
                  <circle cx="8.5" cy="8.5" r="5.5" stroke="currentColor" strokeWidth="1.5" />
                  <path d="m13 13 4 4" stroke="currentColor" strokeWidth="1.5" />
                </svg>
              </span>
              <div className="ui-empty-title">没有匹配的客户</div>
              <div className="ui-empty-desc">
                当前筛选条件{effectiveTag ? `（标签：${effectiveTag}）` : ''}
                下没有客户，换个标签或清空条件再试。
              </div>
              <button
                type="button"
                className="ui-btn is-sm"
                onClick={() => {
                  setKeyword('')
                  setTagFilter(null)
                }}
              >
                清空条件
              </button>
            </div>
          ) : source === 'empty' ? (
            <ConnectGuide what="客户列表与他们的档案（来源/备注/标签）" />
          ) : (
            <div className="ui-empty cu-empty">
              <span className="ui-empty-glyph">
                <svg width="20" height="20" viewBox="0 0 20 20" fill="none" aria-hidden="true">
                  <path
                    d="M3 5.5h14v9H3z"
                    stroke="currentColor"
                    strokeWidth="1.5"
                    strokeLinejoin="round"
                  />
                  <path d="M3 9h14" stroke="currentColor" strokeWidth="1.5" />
                </svg>
              </span>
              <div className="ui-empty-title">当前账号还没有会话数据</div>
              <div className="ui-empty-desc">微信里产生会话后，客户会自动出现在这里。</div>
            </div>
          ))}
        {filtered.length > 0 && (
          <div className="cu-list-foot">
            <span className="cu-pager-info">
              共 <b className="ui-num">{filtered.length}</b> 条 · 群聊{' '}
              <b className="ui-num">{sections.find((x) => x.key === 'group')?.rows.length ?? 0}</b>{' '}
              · 个人{' '}
              <b className="ui-num">{sections.find((x) => x.key === 'person')?.rows.length ?? 0}</b>
            </span>
          </div>
        )}
      </div>

      {selected &&
        (() => {
          // 邻居按"当前可见顺序"算（排序 + 分组前），翻页方向和列表一致
          const idx = ordered.findIndex((c) => c.wxid === selected.wxid)
          const prev = idx > 0 ? ordered[idx - 1] : null
          const next = idx >= 0 && idx < ordered.length - 1 ? ordered[idx + 1] : null
          return (
            <ProfileDrawer
              key={selected.wxid}
              customer={selected}
              wxid={wxid ?? ''}
              onSaved={reloadProfiles}
              onClose={() => setSelectedId(null)}
              onPrev={prev ? () => setSelectedId(prev.wxid) : undefined}
              onNext={next ? () => setSelectedId(next.wxid) : undefined}
              hasPrev={!!prev}
              hasNext={!!next}
            />
          )
        })()}
    </div>
  )
}

export default CustomersPage
