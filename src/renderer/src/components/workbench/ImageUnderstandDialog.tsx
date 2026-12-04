import { createPortal } from 'react-dom'
import { toast } from '../../stores/toast'

export interface ImageAiState {
  loading: boolean
  title?: string
  text?: string
  error?: string
}

/**
 * 图片内容理解结果弹层。
 *
 * 三态：识别中 / 结果 / 失败。结果按纯文本展示（服务端输出固定三段：
 * 图片内容 / 想表达的意思 / 建议跟进），附「复制全文」方便贴到跟进记录里。
 */
export default function ImageUnderstandDialog({
  state,
  onClose
}: {
  state: ImageAiState
  onClose: () => void
}): React.JSX.Element {
  const copy = async (): Promise<void> => {
    if (!state.text) return
    try {
      await navigator.clipboard.writeText(state.text)
      toast.success('已复制')
    } catch {
      toast.error('复制失败')
    }
  }

  return createPortal(
    <div className="img-ai-mask" onClick={onClose}>
      <div className="img-ai-dialog" onClick={(e) => e.stopPropagation()}>
        <header className="img-ai-head">
          <div className="img-ai-title">
            <strong>图片内容理解</strong>
            {state.title && <span>{state.title}</span>}
          </div>
          <button type="button" className="img-ai-close" onClick={onClose} aria-label="关闭">
            ×
          </button>
        </header>
        <div className="img-ai-body">
          {state.loading ? (
            <div className="img-ai-loading">
              <span className="img-ai-pulse" />
              <p>正在识别图片文字，并结合上下文理解…</p>
              <em>单据类图片通常 5–15 秒；首次识别会稍慢</em>
            </div>
          ) : state.error ? (
            <div className="img-ai-error">{state.error}</div>
          ) : (
            <pre className="img-ai-text">{state.text}</pre>
          )}
        </div>
        {!state.loading && state.text && (
          <footer className="img-ai-foot">
            <button type="button" className="ui-btn" onClick={() => void copy()}>
              复制全文
            </button>
          </footer>
        )}
      </div>
    </div>,
    document.body
  )
}
