export type MemoryCategory = 'profile' | 'preference' | 'person' | 'event' | 'insight'
export type LoopKind = 'event' | 'task' | 'waiting' | 'habit' | 'goal'
export type LoopStatus = 'open' | 'done' | 'dismissed'
export type SignalSource = 'google_calendar' | 'gmail' | 'local_git' | 'github'

export interface Conversation {
  id: string
  title: string
  is_primary: number
  created_at: string
  updated_at: string
  message_count?: number
  last_message?: string | null
}

export interface ExtractionDelta {
  memories_added: Array<{ id: string; content: string; category: string }>
  loops_added: Array<{ id: string; title: string; kind: string; due_at: string | null }>
  loops_completed: Array<{ id: string; title: string }>
}

export interface ChatMessage {
  id: string
  conversation_id: string
  role: 'user' | 'assistant' | 'system'
  content: string
  kind: 'chat' | 'proactive' | 'system'
  metadata: {
    model?: string
    reason?: string
    extraction?: ExtractionDelta
    recalled_memory_ids?: string[]
    related_loop_ids?: string[]
  }
  created_at: string
}

export interface MemoryItem {
  id: string
  content: string
  category: MemoryCategory
  importance: number
  confidence: number
  pinned: boolean
  archived: boolean
  superseded_by: string | null
  source_message_id: string | null
  source_tag: string
  recall_count: number
  last_recalled_at: string | null
  created_at: string
  updated_at: string
}

export interface OpenLoopItem {
  id: string
  title: string
  detail: string
  kind: LoopKind
  due_at: string | null
  follow_up_at: string | null
  status: LoopStatus
  priority: number
  source_tag: string
  external_id: string | null
  source_message_id: string | null
  last_nudged_at: string | null
  created_at: string
  updated_at: string
}

export interface ProfileSnapshot {
  id: string
  summary: string
  focus_areas: string[]
  communication_notes: string
  source: string
  created_at: string
}

export interface ContextSignal {
  id: string
  source: SignalSource
  external_id: string
  title: string
  summary: string
  occurred_at: string
  metadata: Record<string, unknown>
  distilled: boolean
  created_at: string
}

export interface ProviderPreset {
  id: string
  label: string
  base_url: string
  default_chat_model: string
  default_fast_model: string
  requires_key: boolean
}

export interface AppSettings {
  companion_name: string
  companion_persona: string
  user_name: string
  timezone: string
  llm_provider_preset: string
  llm_base_url: string
  llm_api_key_configured: boolean
  llm_api_key_masked: string
  llm_chat_model: string
  llm_fast_model: string
  llm_fallback_model: string
  quiet_hours_start: string
  quiet_hours_end: string
  proactive_mode: 'quiet' | 'balanced' | 'active'
  proactive_interval_minutes: string
  proactive_cooldown_hours: string
  consolidation_hour: string
  sync_interval_minutes: string
  global_shortcut: string
  launch_at_login: string
  native_notifications: string
  webhook_url: string
  theme: 'light' | 'dark'
  // Connector settings (secrets masked)
  google_enabled: string
  google_client_id: string
  google_client_secret_configured: boolean
  google_client_secret_masked: string
  google_connected: boolean
  google_account_email: string
  google_calendar_days: string
  google_ignore_calendars: string
  git_enabled: string
  git_local_paths: string // JSON string array of folders
  github_username: string
  github_token_configured: boolean
  github_token_masked: string
  github_repos: string // comma-separated owner/repo (optional)
}

export interface JobRun {
  id: string
  job_name: string
  status: string
  summary: string
  detail: Record<string, unknown>
  duration_ms: number
  started_at: string
  finished_at: string | null
}

export interface ScheduledJobInfo {
  id: string
  name: string
  interval_label: string
  next_run_at: string | null
}

export interface SystemStatus {
  stats: {
    memories: number
    open_loops: number
    messages: number
    signals: number
    proactive_checkins: number
  }
  llm_configured: boolean
  platform: string
  db_path: string
  jobs: ScheduledJobInfo[]
  recent_runs: JobRun[]
}

export interface ChatStreamEvent {
  streamId: string
  type: 'user_message' | 'token' | 'assistant_message' | 'memory_delta' | 'error' | 'done'
  message?: ChatMessage
  delta?: string
  model?: string
  message_id?: string
  extraction?: ExtractionDelta
  error?: string
  code?: string
}

export interface ConnectorSyncSummary {
  source: string
  status: 'success' | 'skipped' | 'error'
  signals_added: number
  loops_synced: number
  memories_added: number
  summary: string
}

export interface NoraBridgeAPI {
  // Conversations & Chat
  listConversations: () => Promise<Conversation[]>
  createConversation: (title: string) => Promise<Conversation>
  deleteConversation: (id: string) => Promise<boolean>
  listMessages: (conversationId: string, limit?: number) => Promise<ChatMessage[]>
  startChatStream: (conversationId: string, content: string) => Promise<{ streamId: string }>
  onChatStreamEvent: (cb: (event: ChatStreamEvent) => void) => () => void

  // Memories & Living Profile
  listMemories: (params?: { category?: string; q?: string }) => Promise<MemoryItem[]>
  createMemory: (payload: {
    content: string
    category: MemoryCategory
    importance: number
    pinned?: boolean
  }) => Promise<MemoryItem>
  updateMemory: (id: string, patch: Partial<MemoryItem>) => Promise<MemoryItem | null>
  deleteMemory: (id: string) => Promise<boolean>
  getProfile: () => Promise<{ profile: ProfileSnapshot | null; history: ProfileSnapshot[] }>
  saveManualProfile: (payload: {
    summary: string
    focus_areas: string[]
    communication_notes: string
  }) => Promise<ProfileSnapshot>
  consolidateProfile: () => Promise<{ job_run: JobRun; profile: ProfileSnapshot | null }>

  // Open Loops & Synced Schedule
  listLoops: (statusFilter?: string) => Promise<OpenLoopItem[]>
  createLoop: (payload: {
    title: string
    detail?: string
    kind: LoopKind
    due_at?: string | null
    priority?: number
  }) => Promise<OpenLoopItem>
  updateLoop: (id: string, patch: Partial<OpenLoopItem>) => Promise<OpenLoopItem | null>
  deleteLoop: (id: string) => Promise<boolean>

  // Data Sources (Gmail/Calendar + Local Git/GitHub)
  listSignals: (source?: string, limit?: number) => Promise<ContextSignal[]>
  syncSourcesNow: (source?: 'all' | 'google' | 'git') => Promise<ConnectorSyncSummary[]>
  pickLocalGitFolders: () => Promise<string[]>
  connectGoogleOAuth: () => Promise<{ connected: boolean; email: string }>
  disconnectGoogleOAuth: () => Promise<{ connected: boolean }>

  // Settings & System Pulse
  getSettings: () => Promise<{ settings: AppSettings; presets: ProviderPreset[] }>
  updateSettings: (
    updates: Record<string, string>,
    clearSecrets?: string[],
  ) => Promise<{ settings: AppSettings; llm_configured: boolean }>
  testLLM: () => Promise<{ ok: boolean; model: string; latency_ms: number; reply_preview: string }>
  getSystemStatus: () => Promise<SystemStatus>
  runJobNow: (jobName: string, force?: boolean) => Promise<JobRun>

  // Desktop Window Controls
  openMainWindow: (targetTab?: string) => Promise<void>
  hideQuickWindow: () => Promise<void>
  onNavigateTab: (cb: (tab: string) => void) => () => void
  onDataUpdated: (cb: () => void) => () => void
}
