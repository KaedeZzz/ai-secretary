import { useCallback, useEffect, useState } from 'react'
import {
  Brain,
  CalendarClock,
  Database,
  MessageCircle,
  Moon,
  Plus,
  Settings,
  Sun,
  Trash2,
} from 'lucide-react'
import type { Conversation, OpenLoopItem, SystemStatus } from '../shared/types'
import { nora } from './lib/nora'
import { ChatPage } from './pages/ChatPage'
import { LoopsPage } from './pages/LoopsPage'
import { MemoryPage } from './pages/MemoryPage'
import { QuickCaptureWindow } from './pages/QuickCaptureWindow'
import { SettingsPage } from './pages/SettingsPage'
import { SourcesPage } from './pages/SourcesPage'

type Tab = 'chat' | 'memory' | 'loops' | 'sources' | 'settings'

export default function App() {
  const isQuickMode = typeof window !== 'undefined' && window.location.hash === '#quick'

  const [tab, setTab] = useState<Tab>('chat')
  const [theme, setTheme] = useState<'light' | 'dark'>(() => {
    const saved = localStorage.getItem('nora_theme')
    return saved === 'dark' ? 'dark' : 'light'
  })
  const [companionName, setCompanionName] = useState('Nora')
  const [llmConfigured, setLlmConfigured] = useState(true)
  const [conversations, setConversations] = useState<Conversation[]>([])
  const [activeConvId, setActiveConvId] = useState('main')
  const [openLoops, setOpenLoops] = useState<OpenLoopItem[]>([])
  const [stats, setStats] = useState<SystemStatus['stats']>({
    memories: 0,
    open_loops: 0,
    messages: 0,
    signals: 0,
    proactive_checkins: 0,
  })
  const [prefillPrompt, setPrefillPrompt] = useState<string | null>(null)
  const [toast, setToast] = useState<string | null>(null)

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme)
    localStorage.setItem('nora_theme', theme)
  }, [theme])

  useEffect(() => {
    if (!isQuickMode) {
      document.title = `${companionName} · 个人记忆与伴侣空间`
    }
  }, [companionName, isQuickMode])

  const showToast = useCallback((msg: string) => setToast(msg), [])

  useEffect(() => {
    if (!toast) return
    const t = setTimeout(() => setToast(null), 3200)
    return () => clearTimeout(t)
  }, [toast])

  const refreshGlobal = useCallback(async () => {
    try {
      const [convs, loops, sys, sRes] = await Promise.all([
        nora.listConversations(),
        nora.listLoops('open'),
        nora.getSystemStatus(),
        nora.getSettings(),
      ])
      setConversations(convs)
      setOpenLoops(loops)
      setStats(sys.stats)
      setLlmConfigured(sys.llm_configured)
      setCompanionName(sRes.settings.companion_name || 'Nora')
    } catch {
      // ignore transient startup error
    }
  }, [])

  useEffect(() => {
    if (isQuickMode) return
    void refreshGlobal()
    const offNav = nora.onNavigateTab((target) => {
      if (['chat', 'memory', 'loops', 'sources', 'settings'].includes(target)) {
        setTab(target as Tab)
      }
    })
    const offData = nora.onDataUpdated(() => {
      void refreshGlobal()
    })
    return () => {
      offNav()
      offData()
    }
  }, [isQuickMode, refreshGlobal])

  if (isQuickMode) {
    return <QuickCaptureWindow />
  }

  const handleCreateTopic = async () => {
    const label = window.prompt('输入新话题名称（日常对话建议留在主空间）：', '新话题')
    if (label === null) return
    const conv = await nora.createConversation(label.trim() || '新话题')
    await refreshGlobal()
    setActiveConvId(conv.id)
    setTab('chat')
  }

  const handleDeleteTopic = async (id: string, e: React.MouseEvent) => {
    e.stopPropagation()
    await nora.deleteConversation(id)
    if (activeConvId === id) setActiveConvId('main')
    await refreshGlobal()
    showToast('已删除话题')
  }

  const handleAskInChat = (prompt: string) => {
    setActiveConvId('main')
    setPrefillPrompt(prompt)
    setTab('chat')
  }

  const activeConv = conversations.find((c) => c.id === activeConvId)
  const activeConvTitle = activeConv?.title || '主空间'

  return (
    <div className="app-shell">
      <aside className="sidebar" aria-label="主导航">
        <div className="brand-header drag-region">
          <div className="companion-orb no-drag" />
          <div className="brand-meta no-drag">
            <div className="brand-name">{companionName}</div>
            <div className="brand-subtitle">桌面常驻 · 活记忆伴侣</div>
          </div>
        </div>

        <nav className="nav-group">
          <button
            type="button"
            id="nav-chat"
            className={`nav-item ${tab === 'chat' ? 'active' : ''}`}
            onClick={() => setTab('chat')}
          >
            <span className="nav-item-left">
              <MessageCircle size={16} />
              对话空间
            </span>
          </button>

          <button
            type="button"
            id="nav-memory"
            className={`nav-item ${tab === 'memory' ? 'active' : ''}`}
            onClick={() => setTab('memory')}
          >
            <span className="nav-item-left">
              <Brain size={16} />
              记忆与画像
            </span>
            <span className="nav-badge">{stats.memories}</span>
          </button>

          <button
            type="button"
            id="nav-loops"
            className={`nav-item ${tab === 'loops' ? 'active' : ''}`}
            onClick={() => setTab('loops')}
          >
            <span className="nav-item-left">
              <CalendarClock size={16} />
              关注与日程
            </span>
            <span className="nav-badge">{stats.open_loops}</span>
          </button>

          <button
            type="button"
            id="nav-sources"
            className={`nav-item ${tab === 'sources' ? 'active' : ''}`}
            onClick={() => setTab('sources')}
          >
            <span className="nav-item-left">
              <Database size={16} />
              数据源中心
            </span>
            <span className="nav-badge">{stats.signals}</span>
          </button>

          <button
            type="button"
            id="nav-settings"
            className={`nav-item ${tab === 'settings' ? 'active' : ''}`}
            onClick={() => setTab('settings')}
          >
            <span className="nav-item-left">
              <Settings size={16} />
              设置与运行
            </span>
          </button>
        </nav>

        <div className="sidebar-section">
          <div className="sidebar-section-header">
            <span>对话流</span>
            <button
              type="button"
              id="btn-new-topic"
              className="icon-btn"
              style={{ width: 22, height: 22 }}
              title="新建独立话题"
              onClick={() => void handleCreateTopic()}
            >
              <Plus size={13} />
            </button>
          </div>
          <div className="conv-list">
            {conversations.map((conv) => (
              <button
                key={conv.id}
                type="button"
                className={`conv-item ${tab === 'chat' && activeConvId === conv.id ? 'active' : ''}`}
                onClick={() => {
                  setActiveConvId(conv.id)
                  setTab('chat')
                }}
              >
                <span className="conv-title">{conv.title}</span>
                {conv.is_primary === 0 && (
                  <span
                    role="button"
                    tabIndex={0}
                    className="icon-btn danger"
                    style={{ width: 20, height: 20 }}
                    onClick={(e) => void handleDeleteTopic(conv.id, e)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') void handleDeleteTopic(conv.id, e as unknown as React.MouseEvent)
                    }}
                  >
                    <Trash2 size={12} />
                  </span>
                )}
              </button>
            ))}
          </div>
        </div>

        <div className="sidebar-footer">
          <button
            type="button"
            id="btn-toggle-theme"
            className="btn btn-ghost btn-sm"
            onClick={() => setTheme((t) => (t === 'light' ? 'dark' : 'light'))}
          >
            {theme === 'light' ? <Moon size={14} /> : <Sun size={14} />}
            {theme === 'light' ? '夜间模式' : '日间纸感'}
          </button>
        </div>
      </aside>

      <main className="main-pane">
        {tab === 'chat' && (
          <ChatPage
            conversationId={activeConvId}
            conversationTitle={activeConvTitle}
            companionName={companionName}
            llmConfigured={llmConfigured}
            openLoops={openLoops}
            prefillPrompt={prefillPrompt}
            onConsumePrefill={() => setPrefillPrompt(null)}
            onGoSettings={() => setTab('settings')}
            onGoLoops={() => setTab('loops')}
            onDataChanged={() => void refreshGlobal()}
            onToast={showToast}
          />
        )}
        {tab === 'memory' && (
          <MemoryPage
            companionName={companionName}
            onDataChanged={() => void refreshGlobal()}
            onToast={showToast}
          />
        )}
        {tab === 'loops' && (
          <LoopsPage
            onAskInChat={handleAskInChat}
            onDataChanged={() => void refreshGlobal()}
            onToast={showToast}
          />
        )}
        {tab === 'sources' && (
          <SourcesPage onDataChanged={() => void refreshGlobal()} onToast={showToast} />
        )}
        {tab === 'settings' && (
          <SettingsPage onSettingsUpdated={() => void refreshGlobal()} onToast={showToast} />
        )}
      </main>

      {toast && (
        <div className="toast" role="status">
          {toast}
        </div>
      )}
    </div>
  )
}
