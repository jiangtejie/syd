import { useEffect, useState } from 'react'
import { useWorkbenchStore } from '../stores/workbench'
import { APP_NAME } from '../../../shared/appInfo'

/**
 * 自定义标题栏（36px）。
 * 配合主进程 titleBarStyle:'hidden' + titleBarOverlay（原生窗控按钮在右上）。
 * 整栏为拖拽区（-webkit-app-region: drag），双击切换最大化。
 */

const PAGE_NAMES: Record<string, string> = {
  workbench: 'AI',
  monitor: '监控',
  chat: '对话',
  customers: '客户',
  // 「运营看板」已并入「监控」页签（见 pages/MonitorShell.tsx），不再有独立页面键
  export: '数据',
  settings: '设置'
}

function TitleBar(): React.JSX.Element {
  const page = useWorkbenchStore((s) => s.page)
  const sessions = useWorkbenchStore((s) => s.sessions)
  const unread = sessions.reduce((n, s) => n + s.unreadCount, 0)
  const source = useWorkbenchStore((s) => s.source)
  /** AI 是否在干活：建议生成 / 群问题提炼。放在标题栏是为了"切到别的页面也知道它在跑" */
  const suggestLoading = useWorkbenchStore((s) => s.suggestLoading)
  const groupAnalyzing = useWorkbenchStore((s) => s.groupAnalyzing)
  const aiBusy = suggestLoading || groupAnalyzing
  /** 正在监控的账号数：标题栏状态灯读主进程的真实状态（10s 轮询，不推送） */
  const [watching, setWatching] = useState(0)

  useEffect(() => {
    let alive = true
    const load = (): void => {
      window.api?.cs?.wx
        ?.watchState?.()
        .then((r) => {
          if (alive) setWatching(r?.watching?.length ?? 0)
        })
        .catch(() => undefined)
    }
    load()
    const timer = window.setInterval(load, 10_000)
    return () => {
      alive = false
      window.clearInterval(timer)
    }
  }, [])

  const status =
    watching > 0
      ? { tone: 'is-live', text: '监控中' }
      : source === 'wx'
        ? { tone: 'is-idle', text: '已连接' }
        : null

  return (
    <div className="app-titlebar">
      {/* 品牌标记：一小颗霓虹菱形，替代原来纯文字的重心 */}
      <span className="app-titlebar-mark" aria-hidden="true" />
      <span className="app-titlebar-name">{APP_NAME}</span>
      <span className="app-titlebar-page">{PAGE_NAMES[page] ?? ''}</span>
      {aiBusy && (
        <span className="app-titlebar-status is-busy" title="AI 正在生成建议 / 提炼问题">
          <i className="app-titlebar-led" aria-hidden="true" />
          AI 生成中
        </span>
      )}
      {status && (
        <span className={`app-titlebar-status ${status.tone}`} title="微信库监控状态">
          <i className="app-titlebar-led" aria-hidden="true" />
          {status.text}
        </span>
      )}
      {unread > 0 && <span className="app-titlebar-badge">{unread > 99 ? '99+' : unread}</span>}
    </div>
  )
}

export default TitleBar
