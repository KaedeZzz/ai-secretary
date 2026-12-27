import type {
  AppSettings,
  ChatMessage,
  ChatStreamEvent,
  ContextSignal,
  Conversation,
  JobRun,
  MemoryItem,
  NoraBridgeAPI,
  OpenLoopItem,
  ProfileSnapshot,
  ProviderPreset,
} from '../../shared/types'

declare global {
  interface Window {
    nora?: NoraBridgeAPI
  }
}

const PREVIEW_PRESETS: ProviderPreset[] = [
  { id: 'openai', label: 'OpenAI', base_url: 'https://api.openai.com/v1', default_chat_model: 'gpt-4o', default_fast_model: 'gpt-4o-mini', requires_key: true },
  { id: 'gemini', label: 'Google Gemini', base_url: 'https://generativelanguage.googleapis.com/v1beta/openai', default_chat_model: 'gemini-2.5-flash', default_fast_model: 'gemini-2.5-flash-lite', requires_key: true },
  { id: 'deepseek', label: 'DeepSeek', base_url: 'https://api.deepseek.com/v1', default_chat_model: 'deepseek-chat', default_fast_model: 'deepseek-chat', requires_key: true },
  { id: 'openrouter', label: 'OpenRouter (Claude / GPT / Gemini)', base_url: 'https://openrouter.ai/api/v1', default_chat_model: 'anthropic/claude-sonnet-4', default_fast_model: 'google/gemini-2.5-flash-lite', requires_key: true },
  { id: 'ollama', label: 'Ollama (本地隐私模型)', base_url: 'http://localhost:11434/v1', default_chat_model: 'qwen2.5:14b', default_fast_model: 'qwen2.5:7b', requires_key: false },
]

/**
 * Browser preview fallback when running `npm run dev:web` outside Electron.
 * Inside the real macOS/Windows desktop app, `window.nora` IPC bridge is always used.
 */
function createPreviewFallback(): NoraBridgeAPI {
  const now = () => new Date().toISOString()
  let settings: AppSettings = {
    companion_name: 'Nora',
    companion_persona: '温暖、敏锐、克制，像一位有长期记忆的挚友兼私人参谋。',
    user_name: '',
    timezone: 'Asia/Shanghai',
    llm_provider_preset: 'openai',
    llm_base_url: 'https://api.openai.com/v1',
    llm_api_key_configured: false,
    llm_api_key_masked: '',
    llm_chat_model: 'gpt-4o-mini',
    llm_fast_model: 'gpt-4o-mini',
    llm_fallback_model: '',
    quiet_hours_start: '23:00',
    quiet_hours_end: '08:30',
    proactive_mode: 'balanced',
    proactive_interval_minutes: '120',
    proactive_cooldown_hours: '6',
    consolidation_hour: '23',
    sync_interval_minutes: '30',
    global_shortcut: 'CommandOrControl+Shift+Space',
    launch_at_login: 'false',
    native_notifications: 'true',
    webhook_url: '',
    theme: 'light',
    google_enabled: 'false',
    google_client_id: '',
    google_client_secret_configured: false,
    google_client_secret_masked: '',
    google_connected: false,
    google_account_email: '',
    google_calendar_days: '7',
    google_ignore_calendars: 'Holidays,节假日',
    git_enabled: 'true',
    git_local_paths: '[]',
    github_username: '',
    github_token_configured: false,
    github_token_masked: '',
    github_repos: '',
  }
  const conversations: Conversation[] = [
    { id: 'main', title: '主空间', is_primary: 1, created_at: now(), updated_at: now() },
  ]
  const messages: ChatMessage[] = [
    {
      id: 'msg_welcome',
      conversation_id: 'main',
      role: 'assistant',
      content: '你好，我是 Nora（浏览器预览模式）。在 Windows / macOS 桌面客户端中，我会常驻托盘并接入你的本地 Git、GitHub、Gmail 与 Google Calendar。',
      kind: 'system',
      metadata: {},
      created_at: now(),
    },
  ]
  let memories: MemoryItem[] = []
  let loops: OpenLoopItem[] = []
  let signals: ContextSignal[] = []
  let profile: ProfileSnapshot | null = null
  const jobRuns: JobRun[] = []
  const streamListeners = new Set<(e: ChatStreamEvent) => void>()

  return {
    listConversations: async () => [...conversations],
    createConversation: async (title) => {
      const c: Conversation = { id: `conv_${Date.now()}`, title, is_primary: 0, created_at: now(), updated_at: now() }
      conversations.push(c)
      return c
    },
    deleteConversation: async (id) => {
      const idx = conversations.findIndex((c) => c.id === id && c.is_primary === 0)
      if (idx >= 0) conversations.splice(idx, 1)
      return idx >= 0
    },
    listMessages: async (cid) => messages.filter((m) => m.conversation_id === cid),
    startChatStream: async (cid, content) => {
      const streamId = `s_${Date.now()}`
      const u: ChatMessage = { id: `u_${Date.now()}`, conversation_id: cid, role: 'user', content, kind: 'chat', metadata: {}, created_at: now() }
      messages.push(u)
      setTimeout(() => {
        streamListeners.forEach((cb) => cb({ streamId, type: 'user_message', message: u }))
        streamListeners.forEach((cb) =>
          cb({ streamId, type: 'error', code: 'llm_not_configured', error: '当前为浏览器预览模式，请通过 Electron 客户端运行并配置模型密钥。' }),
        )
        streamListeners.forEach((cb) => cb({ streamId, type: 'done' }))
      }, 60)
      return { streamId }
    },
    onChatStreamEvent: (cb) => {
      streamListeners.add(cb)
      return () => streamListeners.delete(cb)
    },
    listMemories: async (p) =>
      memories.filter((m) => (!p?.category || p.category === 'all' || m.category === p.category) && (!p?.q || m.content.includes(p.q))),
    createMemory: async (p) => {
      const m: MemoryItem = {
        id: `mem_${Date.now()}`,
        content: p.content,
        category: p.category,
        importance: p.importance,
        confidence: 1,
        pinned: Boolean(p.pinned),
        archived: false,
        superseded_by: null,
        source_message_id: null,
        source_tag: 'manual',
        recall_count: 0,
        last_recalled_at: null,
        created_at: now(),
        updated_at: now(),
      }
      memories = [m, ...memories]
      return m
    },
    updateMemory: async (id, patch) => {
      memories = memories.map((m) => (m.id === id ? { ...m, ...patch, updated_at: now() } : m))
      return memories.find((m) => m.id === id) || null
    },
    deleteMemory: async (id) => {
      memories = memories.filter((m) => m.id !== id)
      return true
    },
    getProfile: async () => ({ profile, history: profile ? [profile] : [] }),
    saveManualProfile: async (p) => {
      profile = { id: `prof_${Date.now()}`, ...p, source: 'manual', created_at: now() }
      return profile
    },
    consolidateProfile: async () => ({
      job_run: { id: `j_${Date.now()}`, job_name: 'memory_consolidation', status: 'skipped', summary: '预览模式', detail: {}, duration_ms: 2, started_at: now(), finished_at: now() },
      profile,
    }),
    listLoops: async (st) => loops.filter((lp) => !st || st === 'all' || lp.status === st),
    createLoop: async (p) => {
      const lp: OpenLoopItem = {
        id: `loop_${Date.now()}`,
        title: p.title,
        detail: p.detail || '',
        kind: p.kind,
        due_at: p.due_at || null,
        follow_up_at: null,
        status: 'open',
        priority: p.priority ?? 2,
        source_tag: 'manual',
        external_id: null,
        source_message_id: null,
        last_nudged_at: null,
        created_at: now(),
        updated_at: now(),
      }
      loops = [lp, ...loops]
      return lp
    },
    updateLoop: async (id, patch) => {
      loops = loops.map((l) => (l.id === id ? { ...l, ...patch, updated_at: now() } : l))
      return loops.find((l) => l.id === id) || null
    },
    deleteLoop: async (id) => {
      loops = loops.filter((l) => l.id !== id)
      return true
    },
    listSignals: async (src) => signals.filter((s) => !src || src === 'all' || s.source === src),
    syncSourcesNow: async () => {
      signals = [
        {
          id: `sig_${Date.now()}`,
          source: 'local_git',
          external_id: 'demo',
          title: '本地代码 · ai-secretary (main, 3 次提交)',
          summary: '重构为 Electron 桌面端并接入本地 Git/Google 数据源',
          occurred_at: now(),
          metadata: {},
          distilled: false,
          created_at: now(),
        },
      ]
      return [{ source: 'git', status: 'success', signals_added: 1, loops_synced: 0, memories_added: 0, summary: '预览同步成功' }]
    },
    pickLocalGitFolders: async () => ['/Users/demo/Projects/ai-secretary'],
    connectGoogleOAuth: async () => ({ connected: true, email: 'demo@gmail.com' }),
    disconnectGoogleOAuth: async () => ({ connected: false }),
    getSettings: async () => ({ settings, presets: PREVIEW_PRESETS }),
    updateSettings: async (updates) => {
      settings = { ...settings, ...(updates as Partial<AppSettings>) }
      return { settings, llm_configured: settings.llm_api_key_configured }
    },
    testLLM: async () => ({ ok: true, model: settings.llm_chat_model, latency_ms: 42, reply_preview: 'OK' }),
    getSystemStatus: async () => ({
      stats: { memories: memories.length, open_loops: loops.length, messages: messages.length, signals: signals.length, proactive_checkins: 0 },
      llm_configured: settings.llm_api_key_configured,
      platform: 'browser-preview',
      db_path: '~/Library/Application Support/Nora/nora.db',
      jobs: [
        { id: 'source_sync', name: '数据源静默同步（Google / Git / GitHub）', interval_label: '每 30 分钟', next_run_at: now() },
        { id: 'proactive_checkin', name: '主动关怀评估（静默门控）', interval_label: '每 120 分钟', next_run_at: now() },
        { id: 'memory_consolidation', name: '夜间动态画像整合', interval_label: '每日 23:15', next_run_at: null },
      ],
      recent_runs: jobRuns,
    }),
    runJobNow: async (jobName) => {
      const r: JobRun = {
        id: `job_${Date.now()}`,
        job_name: jobName,
        status: 'silent',
        summary: '当前无临近事项，按静默原则不打扰',
        detail: {},
        duration_ms: 5,
        started_at: now(),
        finished_at: now(),
      }
      jobRuns.unshift(r)
      return r
    },
    openMainWindow: async () => {},
    hideQuickWindow: async () => {},
    onNavigateTab: () => () => {},
    onDataUpdated: () => () => {},
  }
}

export const nora: NoraBridgeAPI =
  typeof window !== 'undefined' && window.nora ? window.nora : createPreviewFallback()

export function formatRelativeTime(iso: string | null | undefined): string {
  if (!iso) return ''
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  const diffMin = Math.floor((Date.now() - d.getTime()) / 60000)
  if (diffMin < 1) return '刚刚'
  if (diffMin < 60) return `${diffMin} 分钟前`
  const diffHr = Math.floor(diffMin / 60)
  if (diffHr < 24) return `${diffHr} 小时前`
  const diffDay = Math.floor(diffHr / 24)
  if (diffDay < 7) return `${diffDay} 天前`
  return d.toLocaleDateString('zh-CN', { month: 'short', day: 'numeric' })
}

export function formatDueLabel(dueAt: string | null | undefined): string {
  if (!dueAt) return ''
  if (dueAt.length === 10) return dueAt
  const d = new Date(dueAt)
  if (Number.isNaN(d.getTime())) return dueAt
  return d.toLocaleString('zh-CN', {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  })
}
