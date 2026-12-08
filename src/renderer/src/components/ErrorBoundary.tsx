import { Component, type ReactNode } from 'react'

/**
 * 渲染端错误边界：任一组件崩溃时展示兜底页而不是白屏，
 * 可一键重新加载渲染进程。
 */
interface Props {
  children: ReactNode
  /** 出错上下文（页面名）。分页边界用它区分"哪一页崩了"，全局边界不传 */
  label?: string
}

interface State {
  error: Error | null
}

class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null }

  static getDerivedStateFromError(error: Error): State {
    return { error }
  }

  componentDidCatch(error: Error, info: React.ErrorInfo): void {
    console.error(
      '[ErrorBoundary] renderer crashed',
      this.props.label ?? 'app',
      error,
      info.componentStack
    )
    // 落主进程日志：用户端白屏时，「设置 → 日志」里能看到这次异常的摘要
    try {
      void window.api?.cs?.logs
        ?.report?.({
          message: error.message,
          stack: error.stack ?? '',
          where: this.props.label ?? 'app'
        })
        ?.catch?.(() => undefined)
    } catch {
      /* 上报失败不影响兜底页 */
    }
  }

  /** 重试：清掉错误状态重新挂载子树（不用整页刷新，其它页面不受影响） */
  private reset = (): void => {
    this.setState({ error: null })
  }

  render(): ReactNode {
    if (this.state.error) {
      return (
        <div className="eb-fallback">
          <div className="eb-title">
            {this.props.label ? `「${this.props.label}」页面出现异常` : '页面出现异常'}
          </div>
          <div className="eb-message">{this.state.error.message}</div>
          <div className="eb-actions">
            <button type="button" className="eb-reload" onClick={this.reset}>
              重试
            </button>
            <button type="button" className="eb-reload" onClick={() => window.location.reload()}>
              重新加载
            </button>
          </div>
        </div>
      )
    }
    return this.props.children
  }
}

export default ErrorBoundary
