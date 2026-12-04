import { useEffect, useState } from 'react'
import WorkbenchChatPage from '../pages/WorkbenchChatPage'
import { useWorkbenchChatStore } from '../stores/workbenchChat'
import './AssistantBrain.css'

/**
 * 助理：产品里唯一的 AI 入口。
 *
 * 不占导航、不是一页「聊天工具」——它是一个随时唤起的极简大脑：
 * 右下角悬浮触发，Ctrl/⌘+K 开关；面板里只留对话流 + 输入框，
 * 会话列表/工作区/导出/清空全部不出现（数据仍在，只是不打扰）。
 */

function BrainIcon(): React.JSX.Element {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
      <circle cx="12" cy="12" r="2.6" />
      <circle cx="5.5" cy="7" r="1.6" />
      <circle cx="18.5" cy="7" r="1.6" />
      <circle cx="5.5" cy="17" r="1.6" />
      <circle cx="18.5" cy="17" r="1.6" />
      <path d="m7 8 3 2.6M17 8l-3 2.6M7 16l3-2.6M17 16l-3-2.6" strokeLinecap="round" />
    </svg>
  )
}

export function AssistantBrain(): React.JSX.Element {
  const [open, setOpen] = useState(false)
  const [historyOpen, setHistoryOpen] = useState(false)
  const chats = useWorkbenchChatStore((s) => s.chats)
  const activeId = useWorkbenchChatStore((s) => s.activeId)
  const selectChat = useWorkbenchChatStore((s) => s.select)

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        setOpen((v) => !v)
      } else if (e.key === 'Escape' && open) {
        setOpen(false)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open])

  useEffect(() => {
    if (!open) return
    const prev = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => {
      document.body.style.overflow = prev
    }
  }, [open])

  return (
    <>
      <button
        type="button"
        className="brain-trigger"
        aria-label="打开助理（Ctrl+K）"
        title="助理 · Ctrl+K"
        onClick={() => setOpen(true)}
      >
        <BrainIcon />
      </button>

      {open && (
        <div
          className="brain-overlay"
          role="dialog"
          aria-modal="true"
          aria-label="助理"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) setOpen(false)
          }}
        >
          <div className="brain-panel">
            <header className="brain-head">
              <span className="brain-mark" aria-hidden="true">
                <BrainIcon />
              </span>
              <div className="brain-title">
                <b>助理</b>
                <span>跨全部聊天 · 结果带原文</span>
              </div>
              <span className="brain-scope">全部会话</span>
              <div className="brain-actions">
                <div className="brain-history-wrap">
                  <button
                    type="button"
                    className={`brain-icon-btn${historyOpen ? ' is-on' : ''}`}
                    title="历史对话"
                    aria-label="历史对话"
                    onClick={() => setHistoryOpen((v) => !v)}
                  >
                    <svg
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.7"
                      aria-hidden="true"
                    >
                      <circle cx="12" cy="12" r="8" />
                      <path d="M12 7.5V12l3 2" strokeLinecap="round" strokeLinejoin="round" />
                    </svg>
                  </button>
                  {historyOpen && (
                    <div className="brain-history">
                      {(chats ?? []).length === 0 && (
                        <div className="brain-history-empty">还没有历史对话</div>
                      )}
                      {(chats ?? []).map((c) => (
                        <button
                          key={c.id}
                          type="button"
                          className={`brain-history-item${c.id === activeId ? ' is-active' : ''}`}
                          onClick={() => {
                            setHistoryOpen(false)
                            void selectChat(c.id)
                          }}
                        >
                          <b>{c.title}</b>
                          <span>
                            {new Date(c.updatedAt).toLocaleDateString('zh-CN', {
                              month: 'numeric',
                              day: 'numeric'
                            })}
                          </span>
                        </button>
                      ))}
                    </div>
                  )}
                </div>
                <button
                  type="button"
                  className="ui-btn is-ghost is-sm"
                  onClick={() => {
                    setHistoryOpen(false)
                    void useWorkbenchChatStore.getState().create('新对话')
                  }}
                >
                  新对话
                </button>
                <button
                  type="button"
                  className="brain-close"
                  aria-label="关闭助理"
                  onClick={() => setOpen(false)}
                >
                  ✕
                </button>
              </div>
            </header>
            <div className="brain-body">
              <WorkbenchChatPage minimal />
            </div>
          </div>
        </div>
      )}
    </>
  )
}
