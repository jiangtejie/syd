import './assets/reset.css'
import './assets/main.css'
// 共享弹层/空态基元（.ui-modal/.ui-empty/.ui-spin 等）：全局引入，
// 避免懒加载页里用到它们时样式还没被 Modal/Feedback 的 chunk 带进来。

import './components/ui/ui.css'

import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import App from './App'
import { installRendererErrorReporting } from './lib/reportRendererError'

// 先挂全局异常上报：render 期间的异步异常也要能落到日志里
installRendererErrorReporting()

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>
)
