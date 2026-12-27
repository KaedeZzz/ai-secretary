import crypto from 'crypto'
import type {
  ChatMessage,
  ContextSignal,
  Conversation,
  JobRun,
  LoopKind,
  LoopStatus,
  MemoryCategory,
  MemoryItem,
  OpenLoopItem,
  ProfileSnapshot,
  SignalSource,
} from '../shared/types'
import { LocalDatabase, utcNowIso } from './db'

const VALID_CATEGORIES = new Set<MemoryCategory>(['profile', 'preference', 'person', 'event', 'insight'])
const VALID_LOOP_KINDS = new Set<LoopKind>(['event', 'task', 'waiting', 'habit', 'goal'])
const VALID_LOOP_STATUSES = new Set<LoopStatus>(['open', 'done', 'dismissed'])

function newId(prefix: string): string {
  return `${prefix}_${crypto.randomBytes(6).toString('hex')}`
}

export function extractSearchTokens(text: string): Set<string> {
  const lowered = (text || '').toLowerCase()
  const tokens = new Set<string>()
  const words = lowered.match(/[a-z0-9_+-]{2,}/g) || []
  for (const w of words) tokens.add(w)

  const cjkRuns = lowered.match(/[\u4e00-\u9fff]+/g) || []
  for (const run of cjkRuns) {
    if (run.length === 1) {
      tokens.add(run)
    } else {
      for (let i = 0; i < run.length - 1; i++) {
        tokens.add(run.slice(i, i + 2))
      }
    }
  }
  return tokens
}

function safeJsonParse<T>(raw: string | undefined | null, fallback: T): T {
  if (!raw) return fallback
  try {
    return JSON.parse(raw) as T
  } catch {
    return fallback
  }
}

export class Repository {
  constructor(private readonly db: LocalDatabase) {}

  // ------------------------------------------------------------------
  // Settings
  // ------------------------------------------------------------------
  getAllSettings(): Record<string, string> {
    const rows = this.db.all<{ key: string; value: string }>('SELECT key, value FROM settings')
    const out: Record<string, string> = {}
    for (const r of rows) out[String(r.key)] = String(r.value)
    return out
  }

  getSetting(key: string, fallback = ''): string {
    const row = this.db.get<{ value: string }>('SELECT value FROM settings WHERE key = ?', [key])
    return row ? String(row.value) : fallback
  }

  updateSettings(updates: Record<string, string>): Record<string, string> {
    const now = utcNowIso()
    for (const [key, value] of Object.entries(updates)) {
      this.db.run(
        `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
        [key, String(value), now],
        false,
      )
    }
    this.db.persist()
    return this.getAllSettings()
  }

  // ------------------------------------------------------------------
  // Conversations & Messages
  // ------------------------------------------------------------------
  listConversations(): Conversation[] {
    return this.db.all<Conversation>(`
      SELECT c.*,
             (SELECT COUNT(*) FROM messages m WHERE m.conversation_id = c.id) AS message_count,
             (SELECT m.content FROM messages m WHERE m.conversation_id = c.id ORDER BY m.created_at DESC LIMIT 1) AS last_message
      FROM conversations c
      ORDER BY c.is_primary DESC, c.updated_at DESC
    `)
  }

  getPrimaryConversationId(): string {
    const row = this.db.get<{ id: string }>('SELECT id FROM conversations WHERE is_primary = 1 LIMIT 1')
    if (row) return String(row.id)
    const now = utcNowIso()
    this.db.run(
      'INSERT INTO conversations (id, title, is_primary, created_at, updated_at) VALUES (?, ?, 1, ?, ?)',
      ['main', '主空间', now, now],
    )
    return 'main'
  }

  createConversation(title = '新话题'): Conversation {
    const id = newId('conv')
    const now = utcNowIso()
    this.db.run(
      'INSERT INTO conversations (id, title, is_primary, created_at, updated_at) VALUES (?, ?, 0, ?, ?)',
      [id, title.trim() || '新话题', now, now],
    )
    return this.db.get<Conversation>('SELECT * FROM conversations WHERE id = ?', [id])!
  }

  deleteConversation(id: string): boolean {
    const row = this.db.get<{ is_primary: number }>('SELECT is_primary FROM conversations WHERE id = ?', [id])
    if (!row || Number(row.is_primary) === 1) return false
    this.db.run('DELETE FROM conversations WHERE id = ?', [id])
    return true
  }

  listMessages(conversationId: string, limit = 100): ChatMessage[] {
    const rows = this.db.all<Record<string, unknown>>(
      `SELECT * FROM (
         SELECT * FROM messages WHERE conversation_id = ? ORDER BY created_at DESC LIMIT ?
       ) sub ORDER BY created_at ASC`,
      [conversationId, limit],
    )
    return rows.map((r) => this.mapMessage(r))
  }

  getRecentMessagesAcrossAll(limit = 20): ChatMessage[] {
    const rows = this.db.all<Record<string, unknown>>(
      `SELECT * FROM messages
       WHERE role IN ('user', 'assistant') AND kind != 'system'
       ORDER BY created_at DESC LIMIT ?`,
      [limit],
    )
    return rows.reverse().map((r) => this.mapMessage(r))
  }

  getLastInteractionTimes(): { last_user_at: string | null; last_proactive_at: string | null } {
    const u = this.db.get<{ created_at: string }>(
      "SELECT created_at FROM messages WHERE role = 'user' ORDER BY created_at DESC LIMIT 1",
    )
    const p = this.db.get<{ created_at: string }>(
      "SELECT created_at FROM messages WHERE kind = 'proactive' ORDER BY created_at DESC LIMIT 1",
    )
    return {
      last_user_at: u ? String(u.created_at) : null,
      last_proactive_at: p ? String(p.created_at) : null,
    }
  }

  addMessage(
    conversationId: string,
    role: 'user' | 'assistant' | 'system',
    content: string,
    kind: 'chat' | 'proactive' | 'system' = 'chat',
    metadata: Record<string, unknown> = {},
  ): ChatMessage {
    const id = newId('msg')
    const now = utcNowIso()
    this.db.run(
      `INSERT INTO messages (id, conversation_id, role, content, kind, metadata_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [id, conversationId, role, content, kind, JSON.stringify(metadata), now],
      false,
    )
    this.db.run('UPDATE conversations SET updated_at = ? WHERE id = ?', [now, conversationId], true)
    return {
      id,
      conversation_id: conversationId,
      role,
      content,
      kind,
      metadata,
      created_at: now,
    }
  }

  updateMessageMetadata(messageId: string, patch: Record<string, unknown>): void {
    const row = this.db.get<{ metadata_json: string }>('SELECT metadata_json FROM messages WHERE id = ?', [
      messageId,
    ])
    if (!row) return
    const current = safeJsonParse<Record<string, unknown>>(row.metadata_json, {})
    const next = { ...current, ...patch }
    this.db.run('UPDATE messages SET metadata_json = ? WHERE id = ?', [JSON.stringify(next), messageId])
  }

  private mapMessage(r: Record<string, unknown>): ChatMessage {
    return {
      id: String(r.id),
      conversation_id: String(r.conversation_id),
      role: String(r.role) as ChatMessage['role'],
      content: String(r.content),
      kind: String(r.kind) as ChatMessage['kind'],
      metadata: safeJsonParse(String(r.metadata_json || '{}'), {}),
      created_at: String(r.created_at),
    }
  }

  // ------------------------------------------------------------------
  // Memories
  // ------------------------------------------------------------------
  private mapMemory(r: Record<string, unknown>): MemoryItem {
    return {
      id: String(r.id),
      content: String(r.content),
      category: String(r.category) as MemoryCategory,
      importance: Number(r.importance ?? 3),
      confidence: Number(r.confidence ?? 0.85),
      pinned: Boolean(Number(r.pinned ?? 0)),
      archived: Boolean(Number(r.archived ?? 0)),
      superseded_by: r.superseded_by ? String(r.superseded_by) : null,
      source_message_id: r.source_message_id ? String(r.source_message_id) : null,
      source_tag: String(r.source_tag || 'chat'),
      recall_count: Number(r.recall_count ?? 0),
      last_recalled_at: r.last_recalled_at ? String(r.last_recalled_at) : null,
      created_at: String(r.created_at),
      updated_at: String(r.updated_at),
    }
  }

  createMemory(input: {
    content: string
    category?: string
    importance?: number
    confidence?: number
    pinned?: boolean
    source_message_id?: string | null
    source_tag?: string
  }): MemoryItem {
    const id = newId('mem')
    const now = utcNowIso()
    const clean = input.content.trim()
    const cat: MemoryCategory = VALID_CATEGORIES.has(input.category as MemoryCategory)
      ? (input.category as MemoryCategory)
      : 'insight'
    const imp = Math.max(1, Math.min(5, Math.round(input.importance ?? 3)))
    const conf = Math.max(0.1, Math.min(1.0, Number(input.confidence ?? 0.85)))
    const pinned = input.pinned ? 1 : 0
    const sourceTag = (input.source_tag || 'chat').trim()

    this.db.run(
      `INSERT INTO memories (
        id, content, category, importance, confidence, pinned, archived,
        source_message_id, source_tag, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)`,
      [id, clean, cat, imp, conf, pinned, input.source_message_id ?? null, sourceTag, now, now],
    )
    return this.getMemory(id)!
  }

  getMemory(id: string): MemoryItem | null {
    const row = this.db.get<Record<string, unknown>>('SELECT * FROM memories WHERE id = ?', [id])
    return row ? this.mapMemory(row) : null
  }

  listMemories(options: { category?: string; q?: string; includeArchived?: boolean; limit?: number } = {}): MemoryItem[] {
    if (options.q && options.q.trim()) {
      return this.searchMemories(options.q.trim(), options.limit ?? 80, options.category)
    }
    const clauses: string[] = []
    const params: (string | number)[] = []
    if (!options.includeArchived) clauses.push('archived = 0')
    if (options.category && VALID_CATEGORIES.has(options.category as MemoryCategory)) {
      clauses.push('category = ?')
      params.push(options.category)
    }
    const whereSql = clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''
    params.push(options.limit ?? 100)
    const rows = this.db.all<Record<string, unknown>>(
      `SELECT * FROM memories ${whereSql} ORDER BY pinned DESC, importance DESC, updated_at DESC LIMIT ?`,
      params,
    )
    return rows.map((r) => this.mapMemory(r))
  }

  searchMemories(query: string, limit = 10, category?: string): MemoryItem[] {
    const q = query.trim()
    if (!q) return this.listMemories({ category, limit })
    const qLower = q.toLowerCase()
    const qTokens = extractSearchTokens(q)

    const rows =
      category && VALID_CATEGORIES.has(category as MemoryCategory)
        ? this.db.all<Record<string, unknown>>(
            'SELECT * FROM memories WHERE archived = 0 AND category = ? ORDER BY updated_at DESC LIMIT 300',
            [category],
          )
        : this.db.all<Record<string, unknown>>(
            'SELECT * FROM memories WHERE archived = 0 ORDER BY updated_at DESC LIMIT 300',
          )

    const nowMs = Date.now()
    const scored: Array<{ score: number; mem: MemoryItem }> = []
    for (const row of rows) {
      const mem = this.mapMemory(row)
      const contentL = mem.content.toLowerCase()
      const memTokens = extractSearchTokens(contentL)

      let overlap = 0
      for (const tok of qTokens) {
        if (memTokens.has(tok)) overlap++
      }
      const exactSub = contentL.includes(qLower) ? 1 : 0
      const lexical = exactSub * 4.5 + overlap * 1.6
      if (lexical <= 0 && !mem.pinned) continue

      const updatedMs = Date.parse(mem.updated_at) || nowMs
      const ageDays = Math.max(0, (nowMs - updatedMs) / 86400000)
      const recency = 1 / (1 + ageDays / 30)
      const score = lexical + (mem.pinned ? 1.2 : 0) + mem.importance * 0.25 + recency * 0.5
      scored.push({ score, mem })
    }

    scored.sort((a, b) => b.score - a.score)
    return scored.slice(0, limit).map((s) => s.mem)
  }

  findSimilarMemory(content: string, threshold = 0.72): MemoryItem | null {
    const candTokens = extractSearchTokens(content)
    if (candTokens.size === 0) return null
    const lowerClean = content.trim().toLowerCase()
    for (const mem of this.listMemories({ limit: 200 })) {
      if (mem.content.trim().toLowerCase() === lowerClean) return mem
      const memTokens = extractSearchTokens(mem.content)
      if (memTokens.size === 0) continue
      let inter = 0
      for (const t of candTokens) if (memTokens.has(t)) inter++
      const union = candTokens.size + memTokens.size - inter
      if (union > 0 && inter / union >= threshold) return mem
    }
    return null
  }

  markMemoriesRecalled(ids: string[]): void {
    if (!ids.length) return
    const now = utcNowIso()
    for (const id of ids) {
      this.db.run(
        'UPDATE memories SET recall_count = recall_count + 1, last_recalled_at = ? WHERE id = ?',
        [now, id],
        false,
      )
    }
    this.db.persist()
  }

  updateMemory(id: string, patch: Partial<MemoryItem>): MemoryItem | null {
    const cols: string[] = []
    const params: (string | number | null)[] = []

    if (patch.content !== undefined) {
      cols.push('content = ?')
      params.push(patch.content.trim())
    }
    if (patch.category !== undefined) {
      const cat = VALID_CATEGORIES.has(patch.category) ? patch.category : 'insight'
      cols.push('category = ?')
      params.push(cat)
    }
    if (patch.importance !== undefined) {
      cols.push('importance = ?')
      params.push(Math.max(1, Math.min(5, Math.round(patch.importance))))
    }
    if (patch.pinned !== undefined) {
      cols.push('pinned = ?')
      params.push(patch.pinned ? 1 : 0)
    }
    if (patch.archived !== undefined) {
      cols.push('archived = ?')
      params.push(patch.archived ? 1 : 0)
    }
    if (patch.superseded_by !== undefined) {
      cols.push('superseded_by = ?')
      params.push(patch.superseded_by)
    }
    if (!cols.length) return this.getMemory(id)

    cols.push('updated_at = ?')
    params.push(utcNowIso())
    params.push(id)

    const changed = this.db.run(`UPDATE memories SET ${cols.join(', ')} WHERE id = ?`, params)
    return changed > 0 ? this.getMemory(id) : null
  }

  deleteMemory(id: string): boolean {
    return this.db.run('DELETE FROM memories WHERE id = ?', [id]) > 0
  }

  // ------------------------------------------------------------------
  // Open Loops (Schedule / Commitments / Waiting-on / Goals)
  // ------------------------------------------------------------------
  private mapLoop(r: Record<string, unknown>): OpenLoopItem {
    return {
      id: String(r.id),
      title: String(r.title),
      detail: String(r.detail || ''),
      kind: String(r.kind) as LoopKind,
      due_at: r.due_at ? String(r.due_at) : null,
      follow_up_at: r.follow_up_at ? String(r.follow_up_at) : null,
      status: String(r.status) as LoopStatus,
      priority: Number(r.priority ?? 2),
      source_tag: String(r.source_tag || 'chat'),
      external_id: r.external_id ? String(r.external_id) : null,
      source_message_id: r.source_message_id ? String(r.source_message_id) : null,
      last_nudged_at: r.last_nudged_at ? String(r.last_nudged_at) : null,
      created_at: String(r.created_at),
      updated_at: String(r.updated_at),
    }
  }

  createOpenLoop(input: {
    title: string
    detail?: string
    kind?: string
    due_at?: string | null
    follow_up_at?: string | null
    priority?: number
    source_tag?: string
    external_id?: string | null
    source_message_id?: string | null
  }): OpenLoopItem {
    const now = utcNowIso()
    const cleanTitle = input.title.trim()
    const kind: LoopKind = VALID_LOOP_KINDS.has(input.kind as LoopKind)
      ? (input.kind as LoopKind)
      : 'task'
    const prio = Math.max(1, Math.min(3, Math.round(input.priority ?? 2)))
    const sourceTag = (input.source_tag || 'chat').trim()

    if (input.external_id) {
      const existing = this.db.get<Record<string, unknown>>(
        'SELECT * FROM open_loops WHERE external_id = ?',
        [input.external_id],
      )
      if (existing) {
        return (
          this.updateOpenLoop(String(existing.id), {
            title: cleanTitle,
            detail: (input.detail || '').trim(),
            due_at: input.due_at ?? null,
            priority: prio,
          }) || this.mapLoop(existing)
        )
      }
    }

    const id = newId('loop')
    this.db.run(
      `INSERT INTO open_loops (
        id, title, detail, kind, due_at, follow_up_at, status, priority,
        source_tag, external_id, source_message_id, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, ?, ?, ?)`,
      [
        id,
        cleanTitle,
        (input.detail || '').trim(),
        kind,
        input.due_at || null,
        input.follow_up_at || null,
        prio,
        sourceTag,
        input.external_id || null,
        input.source_message_id || null,
        now,
        now,
      ],
    )
    return this.getOpenLoop(id)!
  }

  getOpenLoop(id: string): OpenLoopItem | null {
    const row = this.db.get<Record<string, unknown>>('SELECT * FROM open_loops WHERE id = ?', [id])
    return row ? this.mapLoop(row) : null
  }

  listOpenLoops(statusFilter?: string, limit = 100): OpenLoopItem[] {
    if (statusFilter && VALID_LOOP_STATUSES.has(statusFilter as LoopStatus)) {
      const rows = this.db.all<Record<string, unknown>>(
        `SELECT * FROM open_loops
         WHERE status = ?
         ORDER BY CASE WHEN due_at IS NULL THEN 1 ELSE 0 END, due_at ASC, priority DESC, updated_at DESC
         LIMIT ?`,
        [statusFilter, limit],
      )
      return rows.map((r) => this.mapLoop(r))
    }
    const rows = this.db.all<Record<string, unknown>>(
      `SELECT * FROM open_loops
       ORDER BY CASE status WHEN 'open' THEN 0 WHEN 'done' THEN 1 ELSE 2 END, updated_at DESC
       LIMIT ?`,
      [limit],
    )
    return rows.map((r) => this.mapLoop(r))
  }

  findSimilarOpenLoop(title: string, threshold = 0.68): OpenLoopItem | null {
    const cand = extractSearchTokens(title)
    if (cand.size === 0) return null
    for (const lp of this.listOpenLoops('open', 100)) {
      const tokens = extractSearchTokens(lp.title)
      let inter = 0
      for (const t of cand) if (tokens.has(t)) inter++
      const union = cand.size + tokens.size - inter
      if (union > 0 && inter / union >= threshold) return lp
    }
    return null
  }

  updateOpenLoop(id: string, patch: Partial<OpenLoopItem>): OpenLoopItem | null {
    const cols: string[] = []
    const params: (string | number | null)[] = []

    if (patch.title !== undefined) {
      cols.push('title = ?')
      params.push(patch.title.trim())
    }
    if (patch.detail !== undefined) {
      cols.push('detail = ?')
      params.push(patch.detail.trim())
    }
    if (patch.kind !== undefined) {
      cols.push('kind = ?')
      params.push(VALID_LOOP_KINDS.has(patch.kind) ? patch.kind : 'task')
    }
    if (patch.due_at !== undefined) {
      cols.push('due_at = ?')
      params.push(patch.due_at)
    }
    if (patch.follow_up_at !== undefined) {
      cols.push('follow_up_at = ?')
      params.push(patch.follow_up_at)
    }
    if (patch.status !== undefined) {
      cols.push('status = ?')
      params.push(VALID_LOOP_STATUSES.has(patch.status) ? patch.status : 'open')
    }
    if (patch.priority !== undefined) {
      cols.push('priority = ?')
      params.push(Math.max(1, Math.min(3, Math.round(patch.priority))))
    }
    if (patch.last_nudged_at !== undefined) {
      cols.push('last_nudged_at = ?')
      params.push(patch.last_nudged_at)
    }
    if (!cols.length) return this.getOpenLoop(id)

    cols.push('updated_at = ?')
    params.push(utcNowIso())
    params.push(id)

    const changed = this.db.run(`UPDATE open_loops SET ${cols.join(', ')} WHERE id = ?`, params)
    return changed > 0 ? this.getOpenLoop(id) : null
  }

  deleteOpenLoop(id: string): boolean {
    return this.db.run('DELETE FROM open_loops WHERE id = ?', [id]) > 0
  }

  // ------------------------------------------------------------------
  // Context Signals (from Gmail / Google Calendar / Local Git / GitHub)
  // ------------------------------------------------------------------
  private mapSignal(r: Record<string, unknown>): ContextSignal {
    return {
      id: String(r.id),
      source: String(r.source) as SignalSource,
      external_id: String(r.external_id),
      title: String(r.title),
      summary: String(r.summary || ''),
      occurred_at: String(r.occurred_at),
      metadata: safeJsonParse(String(r.metadata_json || '{}'), {}),
      distilled: Boolean(Number(r.distilled ?? 0)),
      created_at: String(r.created_at),
    }
  }

  upsertSignal(input: {
    source: SignalSource
    external_id: string
    title: string
    summary: string
    occurred_at: string
    metadata?: Record<string, unknown>
  }): { signal: ContextSignal; created: boolean } {
    const existing = this.db.get<Record<string, unknown>>(
      'SELECT * FROM context_signals WHERE source = ? AND external_id = ?',
      [input.source, input.external_id],
    )
    if (existing) {
      return { signal: this.mapSignal(existing), created: false }
    }
    const id = newId('sig')
    const now = utcNowIso()
    this.db.run(
      `INSERT INTO context_signals (
        id, source, external_id, title, summary, occurred_at, metadata_json, distilled, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)`,
      [
        id,
        input.source,
        input.external_id,
        input.title.trim(),
        input.summary.trim(),
        input.occurred_at || now,
        JSON.stringify(input.metadata || {}),
        now,
      ],
    )
    const row = this.db.get<Record<string, unknown>>('SELECT * FROM context_signals WHERE id = ?', [id])!
    return { signal: this.mapSignal(row), created: true }
  }

  listSignals(source?: string, limit = 60): ContextSignal[] {
    const rows =
      source && source !== 'all'
        ? this.db.all<Record<string, unknown>>(
            'SELECT * FROM context_signals WHERE source = ? ORDER BY occurred_at DESC LIMIT ?',
            [source, limit],
          )
        : this.db.all<Record<string, unknown>>(
            'SELECT * FROM context_signals ORDER BY occurred_at DESC LIMIT ?',
            [limit],
          )
    return rows.map((r) => this.mapSignal(r))
  }

  listUndistilledSignals(limit = 25): ContextSignal[] {
    const rows = this.db.all<Record<string, unknown>>(
      'SELECT * FROM context_signals WHERE distilled = 0 ORDER BY occurred_at DESC LIMIT ?',
      [limit],
    )
    return rows.map((r) => this.mapSignal(r))
  }

  markSignalsDistilled(ids: string[]): void {
    if (!ids.length) return
    for (const id of ids) {
      this.db.run('UPDATE context_signals SET distilled = 1 WHERE id = ?', [id], false)
    }
    this.db.persist()
  }

  // ------------------------------------------------------------------
  // Profile Snapshots
  // ------------------------------------------------------------------
  private mapProfile(r: Record<string, unknown>): ProfileSnapshot {
    return {
      id: String(r.id),
      summary: String(r.summary),
      focus_areas: safeJsonParse<string[]>(String(r.focus_areas_json || '[]'), []),
      communication_notes: String(r.communication_notes || ''),
      source: String(r.source || 'consolidator'),
      created_at: String(r.created_at),
    }
  }

  getLatestProfile(): ProfileSnapshot | null {
    const row = this.db.get<Record<string, unknown>>(
      'SELECT * FROM profile_snapshots ORDER BY created_at DESC LIMIT 1',
    )
    return row ? this.mapProfile(row) : null
  }

  listProfiles(limit = 10): ProfileSnapshot[] {
    const rows = this.db.all<Record<string, unknown>>(
      'SELECT * FROM profile_snapshots ORDER BY created_at DESC LIMIT ?',
      [limit],
    )
    return rows.map((r) => this.mapProfile(r))
  }

  saveProfileSnapshot(input: {
    summary: string
    focus_areas?: string[]
    communication_notes?: string
    source?: string
  }): ProfileSnapshot {
    const id = newId('prof')
    const now = utcNowIso()
    this.db.run(
      `INSERT INTO profile_snapshots (id, summary, focus_areas_json, communication_notes, source, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [
        id,
        input.summary.trim(),
        JSON.stringify(input.focus_areas || []),
        (input.communication_notes || '').trim(),
        input.source || 'consolidator',
        now,
      ],
    )
    const row = this.db.get<Record<string, unknown>>('SELECT * FROM profile_snapshots WHERE id = ?', [id])!
    return this.mapProfile(row)
  }

  // ------------------------------------------------------------------
  // Job Runs & Stats
  // ------------------------------------------------------------------
  recordJobRun(input: {
    job_name: string
    status: string
    summary: string
    detail?: Record<string, unknown>
    duration_ms?: number
    started_at?: string
  }): JobRun {
    const id = newId('job')
    const now = utcNowIso()
    this.db.run(
      `INSERT INTO job_runs (id, job_name, status, summary, detail_json, duration_ms, started_at, finished_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        input.job_name,
        input.status,
        input.summary.trim(),
        JSON.stringify(input.detail || {}),
        Math.round(input.duration_ms ?? 0),
        input.started_at || now,
        now,
      ],
    )
    const row = this.db.get<Record<string, unknown>>('SELECT * FROM job_runs WHERE id = ?', [id])!
    return {
      id: String(row.id),
      job_name: String(row.job_name),
      status: String(row.status),
      summary: String(row.summary),
      detail: safeJsonParse(String(row.detail_json || '{}'), {}),
      duration_ms: Number(row.duration_ms ?? 0),
      started_at: String(row.started_at),
      finished_at: row.finished_at ? String(row.finished_at) : null,
    }
  }

  listJobRuns(limit = 30): JobRun[] {
    const rows = this.db.all<Record<string, unknown>>(
      'SELECT * FROM job_runs ORDER BY started_at DESC LIMIT ?',
      [limit],
    )
    return rows.map((row) => ({
      id: String(row.id),
      job_name: String(row.job_name),
      status: String(row.status),
      summary: String(row.summary),
      detail: safeJsonParse(String(row.detail_json || '{}'), {}),
      duration_ms: Number(row.duration_ms ?? 0),
      started_at: String(row.started_at),
      finished_at: row.finished_at ? String(row.finished_at) : null,
    }))
  }

  getStats(): {
    memories: number
    open_loops: number
    messages: number
    signals: number
    proactive_checkins: number
  } {
    const count = (sql: string): number => Number(this.db.get<{ c: number }>(sql)?.c ?? 0)
    return {
      memories: count('SELECT COUNT(*) AS c FROM memories WHERE archived = 0'),
      open_loops: count("SELECT COUNT(*) AS c FROM open_loops WHERE status = 'open'"),
      messages: count("SELECT COUNT(*) AS c FROM messages WHERE kind != 'system'"),
      signals: count('SELECT COUNT(*) AS c FROM context_signals'),
      proactive_checkins: count("SELECT COUNT(*) AS c FROM messages WHERE kind = 'proactive'"),
    }
  }
}
