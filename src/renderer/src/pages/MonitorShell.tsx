import './monitor-shell.css'
import { Suspense, lazy } from 'react'

/**
 * 「监控」页外壳：只挂一个问题监控面板。
 *
 * 运营看板 P1-C5 下线后不再有第二个页签，页签机制（与 cs.monitorTab 记忆）一并删除；
 * 外壳保留是为了给 lazy 面板一个稳定的加载态与页面标题。
 */
const MonitorPage = lazy(() => import('./MonitorPage'))

export default function MonitorShell(): React.JSX.Element {
  return (
    <div className="page-scroll mon-page">
      <div className="mon-head">
        <h2 className="page-title">监控</h2>
      </div>
      <div className="page-subtitle mon-subtitle">
        客诉闭环：KPI 口径（待处理 / 跟进超时 / 疑似） · 追踪列表与处置指派 · 趋势图表
      </div>
      <Suspense
        fallback={
          <div className="mon-loading">
            <span className="ui-spin" aria-hidden="true" />
            加载中…
          </div>
        }
      >
        <MonitorPage />
      </Suspense>
    </div>
  )
}
