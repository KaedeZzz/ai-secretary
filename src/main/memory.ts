import type { ExtractionDelta, JobRun } from '../shared/types'
import { DEFAULT_COMPANION_PERSONA, utcNowIso } from './db'
import { LLMConfigError, extractJsonObject, type ChatTurnMessage, type LLMClientLike } from './llm'
import type { Repository } from './repository'

export function formatLocalTime(tzName: string, date = new Date()): string {
  try {
    return new Intl.DateTimeFormat('zh-CN', {
      timeZone: tzName || 'Asia/Shanghai',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      weekday: 'long',
      hour12: false,
    }).format(date)
  } catch {
    return date.toISOString()
  }
}

export class MemoryRetriever {
  constructor(private readonly repo: Repository) {}

  buildChatContext(
    userMessage: string,
    conversationId: string,
    historyLimit = 16,
  ): { messages: ChatTurnMessage[]; recalledIds: string[] } {
    const s = this.repo.getAllSettings()
    const companionName = s.companion_name || 'Nora'
    const userName = (s.user_name || '').trim()
    const persona = (s.companion_persona || DEFAULT_COMPANION_PERSONA).trim()
    const tzName = s.timezone || 'Asia/Shanghai'

    const profile = this.repo.getLatestProfile()
    const openLoops = this.repo.listOpenLoops('open', 12)
    const recentSignals = this.repo.listSignals('all', 10)

    const activeMemories = this.repo.listMemories({ limit: 30 })
    const pinned = activeMemories.filter((m) => m.pinned).slice(0, 6)
    const highImportance = activeMemories.filter((m) => !m.pinned && m.importance >= 4).slice(0, 4)
    const recalled = this.repo.searchMemories(userMessage, 8)
    const merged = []
    const seen = new Set<string>()
    for (const m of [...pinned, ...recalled, ...highImportance]) {
      if (!seen.has(m.id)) {
        seen.add(m.id)
        merged.push(m)
      }
    }
    const topMemories = merged.slice(0, 12)
    const recalledIds = topMemories.map((m) => m.id)
    if (recalledIds.length) {
      this.repo.markMemoriesRecalled(recalledIds)
    }

    const sections: string[] = [
      `你的名字：${companionName}`,
      `当前当地时间：${formatLocalTime(tzName)} [${tzName}]`,
    ]
    if (userName) sections.push(`用户的称呼：${userName}`)
    sections.push(`## 你的角色与风格\n${persona}`)

    if (profile?.summary) {
      const focus = profile.focus_areas.join('、')
      let block = `## 你对用户的动态画像\n${profile.summary}`
      if (focus) block += `\n- 近期核心关注点：${focus}`
      if (profile.communication_notes) block += `\n- 沟通默契：${profile.communication_notes}`
      sections.push(block)
    }

    if (topMemories.length) {
      const lines = topMemories.map((m) => `- [${m.category}] ${m.content}`)
      sections.push(`## 相关长期记忆（自然融入理解，绝不生硬背诵）\n${lines.join('\n')}`)
    }

    if (openLoops.length) {
      const lines = openLoops.map((lp) => {
        const due = lp.due_at ? `（时间/截止：${lp.due_at}）` : ''
        const detail = lp.detail ? ` — ${lp.detail}` : ''
        const src = lp.source_tag !== 'chat' ? ` [${lp.source_tag}]` : ''
        return `- [${lp.kind}]${src} ${lp.title}${due}${detail}`
      })
      sections.push(`## 当前活跃的日程与未决事项（Open Loops）\n${lines.join('\n')}`)
    }

    if (recentSignals.length) {
      const lines = recentSignals.map(
        (sig) => `- [${sig.source}] ${sig.title}${sig.summary ? `：${sig.summary.slice(0, 120)}` : ''}`,
      )
      sections.push(
        `## 近期自动感知的真实工作与生活信号（日历/邮件/本地代码/GitHub）\n${lines.join('\n')}`,
      )
    }

    const history = this.repo.listMessages(conversationId, historyLimit)
    const messages: ChatTurnMessage[] = [{ role: 'system', content: sections.join('\n\n') }]
    for (const msg of history) {
      if (msg.role === 'user' || msg.role === 'assistant') {
        messages.push({ role: msg.role, content: msg.content })
      }
    }
    const last = messages[messages.length - 1]
    if (!last || last.role !== 'user' || last.content !== userMessage) {
      messages.push({ role: 'user', content: userMessage })
    }

    return { messages, recalledIds }
  }
}

export class MemoryExtractor {
  constructor(
    private readonly repo: Repository,
    private llm: LLMClientLike,
  ) {}

  setLLM(llm: LLMClientLike): void {
    this.llm = llm
  }

  async extractFromTurn(
    userMessage: string,
    assistantMessage: string,
    sourceMessageId: string,
  ): Promise<ExtractionDelta> {
    const empty: ExtractionDelta = { memories_added: [], loops_added: [], loops_completed: [] }
    if (userMessage.trim().length < 4 || !this.llm.isConfigured()) {
      return empty
    }

    const tzName = this.repo.getSetting('timezone', 'Asia/Shanghai')
    const existingMemories = this.repo.searchMemories(userMessage, 12)
    const existingLoops = this.repo.listOpenLoops('open', 15)

    const systemPrompt = [
      '你是桌面端 AI 伴侣的后台记忆提炼引擎。请从刚结束的一轮对话中，克制、精准地提取真正值得长期记住的个人事实（memories）和未决事项/日程（open_loops）。',
      '严格只输出一个合法 JSON 对象：',
      '{',
      '  "new_memories": [{"content": "简洁的一句话陈述", "category": "profile|preference|person|event|insight", "importance": 1-5, "confidence": 0.6-1.0}],',
      '  "supersede_memory_ids": ["若新记忆推翻/更新了旧记忆，填旧记忆 id"],',
      '  "new_loops": [{"title": "15字内简短标题", "detail": "必要上下文", "kind": "event|task|waiting|habit|goal", "due_at": "YYYY-MM-DDTHH:MM 或 YYYY-MM-DD 或 null", "follow_up_at": "YYYY-MM-DDTHH:MM 或 null", "priority": 1-3}],',
      '  "completed_loop_ids": ["若用户明确说明某条已有 open_loop 已完成/取消，填其 id"]',
      '}',
      '铁律：宁缺毋滥，普通寒暄或无增量信息全部返回空数组 []；不重复已有记忆或 open_loops；将明天/下周三等相对时间换算为具体日期。',
    ].join('\n')

    const payload = {
      current_local_time: formatLocalTime(tzName),
      timezone: tzName,
      existing_related_memories: existingMemories.map((m) => ({
        id: m.id,
        category: m.category,
        content: m.content,
      })),
      existing_open_loops: existingLoops.map((lp) => ({
        id: lp.id,
        title: lp.title,
        kind: lp.kind,
        due_at: lp.due_at,
      })),
      latest_turn: {
        user: userMessage,
        assistant: assistantMessage.slice(0, 1200),
      },
    }

    let raw = ''
    try {
      const res = await this.llm.chatComplete({
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: JSON.stringify(payload) },
        ],
        role: 'fast',
        temperature: 0.1,
        jsonMode: true,
      })
      raw = res.text
    } catch {
      return empty
    }

    const parsed = extractJsonObject(raw)
    const validMemIds = new Set(existingMemories.map((m) => m.id))
    const validLoopIds = new Set(existingLoops.map((lp) => lp.id))

    const memoriesAdded: ExtractionDelta['memories_added'] = []
    const loopsAdded: ExtractionDelta['loops_added'] = []
    const loopsCompleted: ExtractionDelta['loops_completed'] = []

    const rawMems = Array.isArray(parsed.new_memories) ? parsed.new_memories.slice(0, 4) : []
    for (const item of rawMems) {
      if (!item || typeof item !== 'object') continue
      const obj = item as Record<string, unknown>
      const content = String(obj.content || '').trim()
      if (content.length < 4 || this.repo.findSimilarMemory(content)) continue
      const created = this.repo.createMemory({
        content,
        category: String(obj.category || 'insight'),
        importance: Number(obj.importance || 3),
        confidence: Number(obj.confidence || 0.85),
        source_message_id: sourceMessageId,
        source_tag: 'chat',
      })
      memoriesAdded.push({ id: created.id, content: created.content, category: created.category })
    }

    const supersedeIds = Array.isArray(parsed.supersede_memory_ids) ? parsed.supersede_memory_ids : []
    for (const oidRaw of supersedeIds) {
      const oid = String(oidRaw || '').trim()
      if (validMemIds.has(oid)) {
        this.repo.updateMemory(oid, {
          archived: true,
          superseded_by: memoriesAdded[0]?.id ?? null,
        })
      }
    }

    const rawLoops = Array.isArray(parsed.new_loops) ? parsed.new_loops.slice(0, 3) : []
    for (const item of rawLoops) {
      if (!item || typeof item !== 'object') continue
      const obj = item as Record<string, unknown>
      const title = String(obj.title || '').trim()
      if (title.length < 2 || this.repo.findSimilarOpenLoop(title)) continue
      const dueStr = obj.due_at && String(obj.due_at).toLowerCase() !== 'null' ? String(obj.due_at).trim() : null
      const followStr =
        obj.follow_up_at && String(obj.follow_up_at).toLowerCase() !== 'null'
          ? String(obj.follow_up_at).trim()
          : null
      const created = this.repo.createOpenLoop({
        title,
        detail: String(obj.detail || ''),
        kind: String(obj.kind || 'task'),
        due_at: dueStr,
        follow_up_at: followStr,
        priority: Number(obj.priority || 2),
        source_message_id: sourceMessageId,
        source_tag: 'chat',
      })
      loopsAdded.push({
        id: created.id,
        title: created.title,
        kind: created.kind,
        due_at: created.due_at,
      })
    }

    const completedIds = Array.isArray(parsed.completed_loop_ids) ? parsed.completed_loop_ids : []
    for (const lidRaw of completedIds) {
      const lid = String(lidRaw || '').trim()
      if (validLoopIds.has(lid)) {
        const updated = this.repo.updateOpenLoop(lid, { status: 'done' })
        if (updated) loopsCompleted.push({ id: updated.id, title: updated.title })
      }
    }

    const delta: ExtractionDelta = {
      memories_added: memoriesAdded,
      loops_added: loopsAdded,
      loops_completed: loopsCompleted,
    }
    if (memoriesAdded.length || loopsAdded.length || loopsCompleted.length) {
      this.repo.updateMessageMetadata(sourceMessageId, { extraction: delta })
    }
    return delta
  }
}

export class MemoryConsolidator {
  constructor(
    private readonly repo: Repository,
    private llm: LLMClientLike,
  ) {}

  setLLM(llm: LLMClientLike): void {
    this.llm = llm
  }

  async run(triggerSource = 'scheduler'): Promise<JobRun> {
    const startedAt = utcNowIso()
    const t0 = Date.now()
    try {
      const memories = this.repo.listMemories({ limit: 60 })
      const loops = this.repo.listOpenLoops('open', 20)
      const recentMessages = this.repo.getRecentMessagesAcrossAll(24)
      const recentSignals = this.repo.listSignals('all', 20)
      const prevProfile = this.repo.getLatestProfile()

      if (!memories.length && !loops.length && !recentMessages.length && !recentSignals.length) {
        return this.repo.recordJobRun({
          job_name: 'memory_consolidation',
          status: 'skipped',
          summary: '暂无对话、记忆或外部信号素材，跳过画像整合',
          detail: { trigger: triggerSource },
          duration_ms: Date.now() - t0,
          started_at: startedAt,
        })
      }

      const systemPrompt = [
        '你是个人 AI 伴侣的记忆整合器（Memory Consolidator）。',
        '请将原子记忆、未决事项、近期对话以及真实数据源信号（日历、邮件、本地 Git 代码与 GitHub 活动）整合成一份鲜活、克制、像挚友视角写下的用户动态画像。',
        '严格只输出合法 JSON 对象：',
        '{',
        '  "summary": "300~550字自然流畅的中文画像：涵盖用户当前阶段、近期真正在推进的项目与生活节奏、偏好与重要人际，少套话",',
        '  "focus_areas": ["当前最核心的 2~5 个关注主题短语"],',
        '  "communication_notes": "1~2 句话说明和用户沟通的最佳节奏与边界"',
        '}',
      ].join('\n')

      const payload = {
        previous_profile: prevProfile,
        active_memories: memories.map((m) => ({
          category: m.category,
          content: m.content,
          pinned: m.pinned,
          importance: m.importance,
        })),
        open_loops: loops.map((lp) => ({
          title: lp.title,
          kind: lp.kind,
          due_at: lp.due_at,
          source: lp.source_tag,
        })),
        recent_signals: recentSignals.map((sig) => ({
          source: sig.source,
          title: sig.title,
          summary: sig.summary.slice(0, 160),
          at: sig.occurred_at,
        })),
        recent_messages: recentMessages.map((m) => ({
          role: m.role,
          content: m.content.slice(0, 350),
          at: m.created_at,
        })),
      }

      const res = await this.llm.chatComplete({
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: JSON.stringify(payload) },
        ],
        role: 'fast',
        temperature: 0.3,
        jsonMode: true,
      })

      const parsed = extractJsonObject(res.text)
      const summary = String(parsed.summary || '').trim()
      if (!summary) throw new Error('模型未返回有效画像摘要')

      const focusAreas = Array.isArray(parsed.focus_areas)
        ? parsed.focus_areas.map((x) => String(x || '').trim()).filter(Boolean).slice(0, 6)
        : []
      const commNotes = String(parsed.communication_notes || '').trim()

      const snap = this.repo.saveProfileSnapshot({
        summary,
        focus_areas: focusAreas,
        communication_notes: commNotes,
        source: triggerSource,
      })

      return this.repo.recordJobRun({
        job_name: 'memory_consolidation',
        status: 'success',
        summary: `已更新动态画像（${summary.length} 字，提炼 ${focusAreas.length} 个关注点）`,
        detail: { profile_id: snap.id, model: res.model, trigger: triggerSource },
        duration_ms: Date.now() - t0,
        started_at: startedAt,
      })
    } catch (err) {
      return this.repo.recordJobRun({
        job_name: 'memory_consolidation',
        status: err instanceof LLMConfigError ? 'skipped' : 'error',
        summary: err instanceof Error ? err.message : String(err),
        detail: { trigger: triggerSource },
        duration_ms: Date.now() - t0,
        started_at: startedAt,
      })
    }
  }
}
