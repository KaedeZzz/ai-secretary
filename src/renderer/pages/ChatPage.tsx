import { useEffect, useRef, useState } from 'react'
import ReactMarkdown from 'react-markdown'
import { ArrowUp, BookmarkCheck, CalendarClock, Settings, Sparkles } from 'lucide-react'
import type { ChatMessage, OpenLoopItem } from '../../shared/types'
import { formatDueLabel, formatRelativeTime, nora } from '../lib/nora'

interface ChatPageProps {
  conversationId: string
  conversationTitle: string
  companionName: string
  llmConfigured: boolean
  openLoops: OpenLoopItem[]
  prefillPrompt: string | null
  onConsumePrefill: () => void
  onGoSettings: () => void
  onGoLoops: () => void
  onDataChanged: () => void
  onToast: (msg: string) => void
}

const STARTER_PROMPTS = [
  '看看我最近同步进来的代码提交和日程，帮我理一下这周最核心的重点。',
  '记住几个我的工作习惯和免打扰边界，以后沟通按这个节奏来。',
  '下周有件一直悬在心里的事还没定下来，帮我记到关注列表里。',
]

export function ChatPage({
  conversationId,
  conversationTitle,
  companionName,
  llmConfigured,
  openLoops,
  prefillPrompt,
  onConsumePrefill,
  onGoSettings,
  onGoLoops,
  onDataChanged,
  onToast,
}: ChatPageProps) {
  const [messages, setMessages] = useState<ChatMessage[]>([])
  const [loading, setLoading] = useState(true)
  const [input, setInput] = useState('')
  const [streaming, setStreaming] = useState(false)
  const [streamingDraft, setStreamingDraft] = useState('')
  const [errorBanner, setErrorBanner] = useState<string | null>(null)
  const activeStreamId = useRef<string | null>(null)
  const optimisticIdRef = useRef<string | null>(null)
  const endRef = useRef<HTMLDivElement | null>(null)
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)

  const reloadMessages = () => {
    nora
      .listMessages(conversationId)
      .then((list) => setMessages(list))
      .catch((err) => setErrorBanner(err instanceof Error ? err.message : '加载消息失败'))
      .finally(() => setLoading(false))
  }

  useEffect(() => {
    setLoading(true)
    reloadMessages()
  }, [conversationId])

  useEffect(() => {
    return nora.onDataUpdated(() => {
      if (!streaming) reloadMessages()
    })
  }, [conversationId, streaming])

  useEffect(() => {
    return nora.onChatStreamEvent((ev) => {
      if (ev.streamId !== activeStreamId.current) return
      if (ev.type === 'user_message' && ev.message) {
        const tempId = optimisticIdRef.current
        setMessages((prev) => prev.map((m) => (m.id === tempId ? ev.message! : m)))
      } else if (ev.type === 'token' && ev.delta) {
        setStreamingDraft((prev) => prev + ev.delta)
      } else if (ev.type === 'assistant_message' && ev.message) {
        setStreamingDraft('')
        setMessages((prev) => [...prev, ev.message!])
      } else if (ev.type === 'memory_delta' && ev.message_id && ev.extraction) {
        setMessages((prev) =>
          prev.map((m) =>
            m.id === ev.message_id ? { ...m, metadata: { ...m.metadata, extraction: ev.extraction } } : m,
          ),
        )
        onDataChanged()
      } else if (ev.type === 'error') {
        setStreamingDraft('')
        setErrorBanner(
          ev.code === 'llm_not_configured'
            ? '还没有配置模型密钥，请先前往「设置与运行」填写 API Key 或选择本地 Ollama。'
            : ev.error || '发送失败',
        )
      } else if (ev.type === 'done') {
        setStreaming(false)
        setStreamingDraft('')
        onDataChanged()
      }
    })
  }, [onDataChanged])

  useEffect(() => {
    if (prefillPrompt) {
      setInput(prefillPrompt)
      onConsumePrefill()
      textareaRef.current?.focus()
    }
  }, [prefillPrompt, onConsumePrefill])

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: 'smooth' })
  }, [messages, streamingDraft])

  const handleSend = async (overrideText?: string) => {
    const text = (overrideText ?? input).trim()
    if (!text || streaming) return

    setErrorBanner(null)
    setInput('')
    setStreaming(true)
    setStreamingDraft('')

    const tempId = `temp_${Date.now()}`
    optimisticIdRef.current = tempId
    const optimistic: ChatMessage = {
      id: tempId,
      conversation_id: conversationId,
      role: 'user',
      content: text,
      kind: 'chat',
      metadata: {},
      created_at: new Date().toISOString(),
    }
    setMessages((prev) => [...prev, optimistic])

    const { streamId } = await nora.startChatStream(conversationId, text)
    activeStreamId.current = streamId
  }

  const handleUndoMemory = async (messageId: string, memoryId: string) => {
    await nora.deleteMemory(memoryId)
    setMessages((prev) =>
      prev.map((m) => {
        if (m.id !== messageId || !m.metadata.extraction) return m
        return {
          ...m,
          metadata: {
            ...m.metadata,
            extraction: {
              ...m.metadata.extraction,
              memories_added: m.metadata.extraction.memories_added.filter((x) => x.id !== memoryId),
            },
          },
        }
      }),
    )
    onDataChanged()
    onToast('已撤销该条记忆')
  }

  const handleUndoLoop = async (messageId: string, loopId: string) => {
    await nora.deleteLoop(loopId)
    setMessages((prev) =>
      prev.map((m) => {
        if (m.id !== messageId || !m.metadata.extraction) return m
        return {
          ...m,
          metadata: {
            ...m.metadata,
            extraction: {
              ...m.metadata.extraction,
              loops_added: m.metadata.extraction.loops_added.filter((x) => x.id !== loopId),
            },
          },
        }
      }),
    )
    onDataChanged()
    onToast('已移除该条关注事项')
  }

  const topLoops = openLoops.slice(0, 3)
  const showStarters = !loading && messages.filter((m) => m.role === 'user').length === 0

  return (
    <section className="chat-layout" aria-label="对话空间">
      <header className="chat-topbar drag-region">
        <div className="chat-topbar-title no-drag">
          <div className={`companion-orb sm ${streaming ? 'breathing' : ''}`} />
          <h1>{conversationTitle}</h1>
        </div>
        <span className="chip no-drag">
          {streaming ? `${companionName} 正在思考…` : `${companionName} 本地常驻`}
        </span>
      </header>

      {!llmConfigured && (
        <div className="setup-banner" id="llm-setup-banner">
          <span>尚未配置大模型密钥：支持 OpenAI / Gemini / DeepSeek / OpenRouter 或本地 Ollama。</span>
          <button type="button" className="btn btn-primary btn-sm" id="banner-go-settings" onClick={onGoSettings}>
            <Settings size={14} />
            去配置模型
          </button>
        </div>
      )}

      {topLoops.length > 0 && (
        <div className="focus-strip" id="chat-focus-strip">
          <div className="focus-strip-items">
            <CalendarClock size={15} />
            <span>正在关注：</span>
            {topLoops.map((lp) => (
              <span key={lp.id} className="chip chip-accent">
                {lp.title}
                {lp.due_at ? ` · ${formatDueLabel(lp.due_at)}` : ''}
              </span>
            ))}
          </div>
          <button type="button" className="btn btn-ghost btn-sm" onClick={onGoLoops}>
            全部 ({openLoops.length})
          </button>
        </div>
      )}

      <div className="chat-stream" id="chat-message-list">
        <div className="chat-stream-inner">
          {loading ? (
            <div className="empty-state">正在加载对话…</div>
          ) : (
            messages.map((msg) => {
              const extraction = msg.metadata?.extraction
              const isProactive = msg.kind === 'proactive'
              return (
                <article key={msg.id} className={`message-row ${msg.role} ${isProactive ? 'proactive' : ''}`}>
                  <div className="message-bubble">
                    {isProactive && (
                      <div className="proactive-tag">
                        <Sparkles size={13} />
                        <span>
                          {companionName} 主动想起
                          {msg.metadata?.reason ? ` · ${msg.metadata.reason}` : ''}
                        </span>
                      </div>
                    )}
                    {msg.role === 'assistant' ? (
                      <div className="assistant-markdown">
                        <ReactMarkdown>{msg.content}</ReactMarkdown>
                      </div>
                    ) : (
                      msg.content
                    )}
                  </div>

                  {extraction &&
                    (extraction.memories_added.length > 0 ||
                      extraction.loops_added.length > 0 ||
                      extraction.loops_completed.length > 0) && (
                      <div className="memory-delta-bar">
                        {extraction.memories_added.map((m) => (
                          <span key={m.id} className="delta-pill memory">
                            <BookmarkCheck size={13} />
                            <span>已记住：{m.content}</span>
                            <button
                              type="button"
                              className="delta-undo-btn"
                              onClick={() => void handleUndoMemory(msg.id, m.id)}
                            >
                              撤销
                            </button>
                          </span>
                        ))}
                        {extraction.loops_added.map((lp) => (
                          <span key={lp.id} className="delta-pill loop">
                            <CalendarClock size={13} />
                            <span>已追踪：{lp.title}</span>
                            <button
                              type="button"
                              className="delta-undo-btn"
                              onClick={() => void handleUndoLoop(msg.id, lp.id)}
                            >
                              移除
                            </button>
                          </span>
                        ))}
                        {extraction.loops_completed.map((lp) => (
                          <span key={lp.id} className="delta-pill memory">
                            <BookmarkCheck size={13} />
                            <span>已自动完结：{lp.title}</span>
                          </span>
                        ))}
                      </div>
                    )}

                  <div className="message-meta">
                    <span>{formatRelativeTime(msg.created_at)}</span>
                    {msg.metadata?.model && <span>· {msg.metadata.model}</span>}
                  </div>
                </article>
              )
            })
          )}

          {streamingDraft && (
            <article className="message-row assistant">
              <div className="message-bubble">
                <div className="assistant-markdown">
                  <ReactMarkdown>{streamingDraft}</ReactMarkdown>
                </div>
              </div>
            </article>
          )}

          {errorBanner && (
            <div className="setup-banner" role="alert">
              <span>{errorBanner}</span>
              <button type="button" className="btn btn-sm" onClick={onGoSettings}>
                检查设置
              </button>
            </div>
          )}

          {showStarters && (
            <div className="starter-grid">
              {STARTER_PROMPTS.map((prompt, idx) => (
                <button key={idx} type="button" className="starter-card" onClick={() => void handleSend(prompt)}>
                  {prompt}
                </button>
              ))}
            </div>
          )}

          <div ref={endRef} />
        </div>
      </div>

      <div className="chat-composer-wrap">
        <form
          className="chat-composer"
          onSubmit={(e) => {
            e.preventDefault()
            void handleSend()
          }}
        >
          <textarea
            ref={textareaRef}
            id="chat-input-box"
            className="chat-input"
            rows={1}
            placeholder={`和 ${companionName} 随便聊聊今天的想法、项目或安排…`}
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
          <button
            type="submit"
            id="chat-send-btn"
            className="send-btn"
            aria-label="发送消息"
            disabled={!input.trim() || streaming}
          >
            <ArrowUp size={18} />
          </button>
        </form>
        <div className="composer-hint">
          <span>Enter 发送 · Shift + Enter 换行</span>
          <span>全局快捷键随时呼出快捷浮窗 · 长期事实自动沉淀</span>
        </div>
      </div>
    </section>
  )
}
