import { useEffect, useRef, useState } from 'react'
import ReactMarkdown from 'react-markdown'
import { ArrowUp, BookmarkCheck, CalendarClock, Maximize2, X } from 'lucide-react'
import type { ChatMessage, ExtractionDelta } from '../../shared/types'
import { nora } from '../lib/nora'

export function QuickCaptureWindow() {
  const [companionName, setCompanionName] = useState('Nora')
  const [input, setInput] = useState('')
  const [streaming, setStreaming] = useState(false)
  const [draft, setDraft] = useState('')
  const [lastUser, setLastUser] = useState<string | null>(null)
  const [reply, setReply] = useState<ChatMessage | null>(null)
  const [extraction, setExtraction] = useState<ExtractionDelta | null>(null)
  const [error, setError] = useState<string | null>(null)
  const activeStreamId = useRef<string | null>(null)
  const inputRef = useRef<HTMLTextAreaElement | null>(null)

  useEffect(() => {
    nora.getSettings().then((res) => setCompanionName(res.settings.companion_name || 'Nora')).catch(() => {})
    inputRef.current?.focus()

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        void nora.hideQuickWindow()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])

  useEffect(() => {
    return nora.onChatStreamEvent((ev) => {
      if (ev.streamId !== activeStreamId.current) return
      if (ev.type === 'token' && ev.delta) {
        setDraft((prev) => prev + ev.delta)
      } else if (ev.type === 'assistant_message' && ev.message) {
        setDraft('')
        setReply(ev.message)
      } else if (ev.type === 'memory_delta' && ev.extraction) {
        setExtraction(ev.extraction)
      } else if (ev.type === 'error') {
        setDraft('')
        setError(ev.error || '发送失败')
      } else if (ev.type === 'done') {
        setStreaming(false)
      }
    })
  }, [])

  const handleSend = async () => {
    const text = input.trim()
    if (!text || streaming) return
    setInput('')
    setError(null)
    setReply(null)
    setExtraction(null)
    setDraft('')
    setLastUser(text)
    setStreaming(true)
    const { streamId } = await nora.startChatStream('main', text)
    activeStreamId.current = streamId
  }

  return (
    <div className="quick-shell">
      <header className="quick-header drag-region">
        <div style={{ display: 'flex', alignItems: 'center', gap: 9 }}>
          <div className={`companion-orb sm ${streaming ? 'breathing' : ''}`} />
          <span style={{ fontFamily: 'var(--font-serif)', fontSize: 16, fontWeight: 600 }}>
            {companionName} 快捷对话
          </span>
        </div>
        <div className="no-drag" style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={() => {
              void nora.hideQuickWindow()
              void nora.openMainWindow('chat')
            }}
          >
            <Maximize2 size={13} />
            展开主窗口
          </button>
          <button
            type="button"
            className="icon-btn"
            aria-label="关闭浮窗"
            onClick={() => void nora.hideQuickWindow()}
          >
            <X size={15} />
          </button>
        </div>
      </header>

      <div className="quick-body">
        {!lastUser && !reply && !error && (
          <div style={{ color: 'var(--ink-muted)', fontSize: 13.5, padding: '26px 8px', textAlign: 'center' }}>
            随手记一个想法、安排，或者问我你最近在忙的事。
            <br />
            <span style={{ fontSize: 12 }}>按 Esc 随时隐藏，对话会自动同步回主空间并沉淀记忆。</span>
          </div>
        )}

        {lastUser && (
          <div className="message-row user">
            <div className="message-bubble">{lastUser}</div>
          </div>
        )}

        {(draft || reply) && (
          <div className="message-row assistant">
            <div className="message-bubble">
              <div className="assistant-markdown">
                <ReactMarkdown>{draft || reply?.content || ''}</ReactMarkdown>
              </div>
            </div>
            {extraction && (extraction.memories_added.length > 0 || extraction.loops_added.length > 0) && (
              <div className="memory-delta-bar">
                {extraction.memories_added.map((m) => (
                  <span key={m.id} className="delta-pill memory">
                    <BookmarkCheck size={12} /> 已记住：{m.content}
                  </span>
                ))}
                {extraction.loops_added.map((lp) => (
                  <span key={lp.id} className="delta-pill loop">
                    <CalendarClock size={12} /> 已追踪：{lp.title}
                  </span>
                ))}
              </div>
            )}
          </div>
        )}

        {error && (
          <div className="setup-banner" style={{ width: '100%', margin: 0 }}>
            <span>{error}</span>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => {
                void nora.hideQuickWindow()
                void nora.openMainWindow('settings')
              }}
            >
              去配置
            </button>
          </div>
        )}
      </div>

      <div className="quick-footer">
        <form
          className="chat-composer"
          style={{ maxWidth: '100%', boxShadow: 'none' }}
          onSubmit={(e) => {
            e.preventDefault()
            void handleSend()
          }}
        >
          <textarea
            ref={inputRef}
            id="quick-input"
            className="chat-input"
            rows={1}
            placeholder={`向 ${companionName} 随口说一句… (Enter 发送 / Esc 隐藏)`}
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault()
                void handleSend()
              }
            }}
            disabled={streaming}
          />
          <button type="submit" className="send-btn" disabled={!input.trim() || streaming} aria-label="发送">
            <ArrowUp size={17} />
          </button>
        </form>
      </div>
    </div>
  )
}
