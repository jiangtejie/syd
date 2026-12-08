/**
 * 渲染端全局异常上报（配合主进程 crashGuard 的对称面）。
 *
 * 错误边界只兜得住"渲染期"的异常；事件处理里 throw、Promise 未捕获拒绝
 * 都绕过了它，以前只能留在 DevTools console 里，用户端出问题时日志一片空白。
 * 这里挂 window.onerror / unhandledrejection，走 cs:logs:renderer 落到主日志。
 *
 * 两道闸：同一条错误只报一次（避免渲染循环刷屏）、单次运行最多报 20 条。
 */
const MAX_REPORTS = 20
let sent = 0
const seen = new Set<string>()

export function reportRendererError(where: string, err: unknown): void {
  if (sent >= MAX_REPORTS) return
  const message = err instanceof Error ? err.message : String(err)
  const stack = err instanceof Error ? (err.stack ?? '') : ''
  const key = `${where}|${message}|${stack.slice(0, 120)}`
  if (seen.has(key)) return
  seen.add(key)
  sent += 1
  try {
    void window.api?.cs?.logs?.report?.({ message, stack, where })?.catch?.(() => undefined)
  } catch {
    /* 上报失败不影响业务 */
  }
}

/** 在 render 之前调用一次 */
export function installRendererErrorReporting(): void {
  window.addEventListener('error', (e) => {
    // 资源加载失败（img/script）没有 error 对象，退化成 message
    reportRendererError('window.error', (e as ErrorEvent).error ?? (e as ErrorEvent).message)
  })
  window.addEventListener('unhandledrejection', (e) => {
    reportRendererError('unhandledrejection', (e as PromiseRejectionEvent).reason)
  })
}
