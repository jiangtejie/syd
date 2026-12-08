import { useEffect, useRef } from 'react'
import { useWorkbenchStore } from '../stores/workbench'
import SessionList from '../components/workbench/SessionList'
import MessagePanel from '../components/workbench/MessagePanel'
import SidePanel from '../components/workbench/SidePanel'
import './workbench.css'
import './workbench/scrollbars.css'
import './workbench/list.css'
import './workbench/messages.css'
import './workbench/side.css'
import './workbench/overlays.css'
import './workbench/issues.css'
import './workbench/misc.css'

/**
 * 客服工作台（T6）。
 * 布局：左栏会话列表 | 中栏消息区 | 右栏（群问题 / 回复建议 双视图）
 */
function Workbench(): React.JSX.Element {
  const fallbackReason = useWorkbenchStore((s) => s.fallbackReason)

  useEffect(() => {
    /**
     * 启动引导：冷启动时先把上次的账号接回来。
     * 之前只初始化 wxid（空则退回 demo），所以每次重启都要手动去设置里点一次「连接」——
     * 数据其实都在，只是没人去连。这里按"唯一已存账号"自动恢复：连接 + 启动监控
     * （与设置页的连接流程同序），失败才退回 demo 占位。
     */
    const boot = async (): Promise<void> => {
      let target = useWorkbenchStore.getState().wxid
      if (!target) {
        const accounts = await window.api?.cs?.keyStore
          ?.list?.()
          .catch(() => null as Array<{ wxid?: string }> | null)
        const one = Array.isArray(accounts) && accounts.length === 1 ? accounts[0] : null
        const id = one?.wxid
        if (id) {
          const r = await window.api?.cs?.wx?.connect?.(id).catch(() => null)
          if (r?.ok) {
            await window.api?.cs?.wx?.startWatch?.(id).catch(() => null)
            target = id
          }
        }
      }
      void useWorkbenchStore.getState().init(target || 'wxid_demo')
    }
    void boot()
  }, [])

  /**
   * 键盘可达（全局，工作台挂载期间生效）：
   *  - Ctrl/Cmd+K：聚焦会话搜索（搜完 Enter 跳转、Esc 清空由输入框自己处理）；
   *  - Alt+↑/↓：在会话列表里上下切换（只在非输入态，避免和输入法/光标键打架）；
   *  - End：回到底部（输入框内不劫持，End 在那里是光标移到行尾）。
   */
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent): void => {
      // 对话页常驻挂载（切页只隐藏不卸载）：不在对话页时这些快捷键不该生效
      if (useWorkbenchStore.getState().page !== 'chat') return
      const el = e.target as HTMLElement | null
      const typing =
        !!el &&
        (el.tagName === 'INPUT' ||
          el.tagName === 'TEXTAREA' ||
          el.tagName === 'SELECT' ||
          el.isContentEditable)

      if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 'k') {
        const box = document.querySelector<HTMLInputElement>('.wb-session-search-input')
        if (box) {
          e.preventDefault()
          box.focus()
          box.select()
        }
        return
      }

      if (e.altKey && !typing && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
        const st = useWorkbenchStore.getState()
        if (st.sessions.length === 0) return
        e.preventDefault()
        const idx = st.sessions.findIndex((x) => x.username === st.activeSessionId)
        const dir = e.key === 'ArrowDown' ? 1 : -1
        const next = idx < 0 ? 0 : Math.min(st.sessions.length - 1, Math.max(0, idx + dir))
        if (next !== idx) void st.selectSession(st.sessions[next].username)
        return
      }

      if (e.key === 'End' && !typing && !e.ctrlKey && !e.metaKey && !e.altKey) {
        const body = document.querySelector<HTMLElement>('.wb-chat-body')
        if (body) {
          e.preventDefault()
          body.scrollTo({ top: body.scrollHeight, behavior: 'smooth' })
        }
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])

  // 群消息变化 → 90s 静默后自动增量分析当前打开的群（水位与 2 分钟防抖在主进程兜底，
  // 无新消息时零 LLM 成本；用户离开该会话则放弃）
  const debounceRef = useRef<number | null>(null)
  const msgTimerRef = useRef<number | null>(null)
  useEffect(() => {
    const unsub = window.api?.cs?.wx?.onDbChanged?.(() => {
      const st = useWorkbenchStore.getState()
      const cur = st.sessions.find((s) => s.username === st.activeSessionId)
      // 1) 当前会话消息增量刷新（300ms 防抖）：收到新消息自动出现在聊天窗口
      if (st.activeSessionId) {
        if (msgTimerRef.current !== null) window.clearTimeout(msgTimerRef.current)
        msgTimerRef.current = window.setTimeout(() => {
          msgTimerRef.current = null
          const now = useWorkbenchStore.getState()
          if (now.activeSessionId) void now.refreshCurrentMessages()
        }, 300)
      }
      // 2) 当前打开的群：90s 静默后水位增量分析
      if (!cur?.isGroup) return
      if (debounceRef.current !== null) window.clearTimeout(debounceRef.current)
      debounceRef.current = window.setTimeout(() => {
        debounceRef.current = null
        const now = useWorkbenchStore.getState()
        if (now.activeSessionId === cur.username) void now.loadGroupIssues(cur.username)
      }, 90_000)
    })
    return () => {
      if (debounceRef.current !== null) window.clearTimeout(debounceRef.current)
      if (msgTimerRef.current !== null) window.clearTimeout(msgTimerRef.current)
      unsub?.()
    }
  }, [])

  // 问题数据变化(任意页面处置/分析/后台调度落库):刷新各群徽标;
  // 后台调度新增问题且窗口未聚焦时桌面提醒(30s 节流),点击直达监控中心
  const issueTimerRef = useRef<number | null>(null)
  const issueNotifyAtRef = useRef(0)
  useEffect(() => {
    const unsub = window.api?.cs?.issue?.onChanged?.((p) => {
      if (issueTimerRef.current !== null) window.clearTimeout(issueTimerRef.current)
      issueTimerRef.current = window.setTimeout(() => {
        issueTimerRef.current = null
        const st = useWorkbenchStore.getState()
        if (p?.wxid && st.wxid && st.wxid !== p.wxid) return
        // 当前打开的群直接刷新面板与徽标；其他群只刷徽标
        const cur = st.sessions.find((s) => s.username === st.activeSessionId)
        if (cur?.isGroup) void st.refreshGroupIssues()
        else void st.refreshGroupBadges()
        const added = p && typeof p.added === 'number' ? p.added : 0
        const now = Date.now()
        if (added > 0 && !document.hasFocus() && now - issueNotifyAtRef.current >= 30_000) {
          issueNotifyAtRef.current = now
          if ('Notification' in window && Notification.permission === 'granted') {
            const n = new Notification('群问题监控', {
              body: `后台自动分析发现 ${added} 条新问题，点击查看监控`
            })
            n.onclick = (): void => {
              useWorkbenchStore.getState().setPage('monitor')
              window.focus()
            }
          }
        }
      }, 400)
    })
    return () => {
      if (issueTimerRef.current !== null) window.clearTimeout(issueTimerRef.current)
      unsub?.()
    }
  }, [])

  return (
    <div className="workbench">
      <aside className="wb-sessions">
        <SessionList />
      </aside>
      <main className="wb-chat">
        <MessagePanel />
      </main>
      <aside className="wb-suggest">
        <SidePanel />
      </aside>
      {fallbackReason && (
        <div className="wb-banner">
          <span className="wb-banner-dot" />
          {fallbackReason}
        </div>
      )}
    </div>
  )
}

export default Workbench
