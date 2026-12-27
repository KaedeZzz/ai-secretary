import type { ConnectorSyncSummary, JobRun } from '../../shared/types'
import { utcNowIso } from '../db'
import { extractJsonObject, type LLMClientLike } from '../llm'
import { formatLocalTime } from '../memory'
import type { Repository } from '../repository'
import { syncGitAndGitHub } from './git'
import { syncGoogleWorkspace } from './google'

export class ConnectorSyncManager {
  constructor(
    private readonly repo: Repository,
    private llm: LLMClientLike,
  ) {}

  setLLM(llm: LLMClientLike): void {
    this.llm = llm
  }

  async distillPendingSignals(): Promise<{ memoriesAdded: number; loopsAdded: number }> {
    const pending = this.repo.listUndistilledSignals(20)
    if (!pending.length) return { memoriesAdded: 0, loopsAdded: 0 }

    // Calendar events are already directly synced into open_loops; focus LLM distillation on gmail & git/github
    const calendarIds = pending.filter((s) => s.source === 'google_calendar').map((s) => s.id)
    const toDistill = pending.filter((s) => s.source !== 'google_calendar')
    if (calendarIds.length) {
      this.repo.markSignalsDistilled(calendarIds)
    }
    if (!toDistill.length || !this.llm.isConfigured()) {
      return { memoriesAdded: 0, loopsAdded: 0 }
    }

    const tzName = this.repo.getSetting('timezone', 'Asia/Shanghai')
    const existingLoops = this.repo.listOpenLoops('open', 15)

    const systemPrompt = [
      '你是桌面端 AI 伴侣的后台信号提炼引擎。以下是刚刚同步进来的真实外部信号（邮件、本地 Git 提交、GitHub 动态）。',
      '请克制地从中提炼：',
      '1. 真正值得写入个人记忆的工作主线或重要人际/进展（memories）',
      '2. 需要跟进或等待回复的具体事项（open_loops，例如需回复的重要邮件、临近截止任务）',
      '严格只输出合法 JSON 对象：',
      '{',
      '  "memories": [{"content": "简洁的一句话进展或事实", "category": "event|insight|person|profile", "importance": 1-5, "source_tag": "gmail|local_git|github"}],',
      '  "loops": [{"title": "15字内待办或等待回复", "detail": "上下文", "kind": "task|waiting|event", "due_at": "YYYY-MM-DD 或 null", "priority": 1-3, "source_tag": "gmail|local_git|github"}]',
      '}',
      '宁缺毋滥：常规琐碎提交或纯通知邮件不要生成记忆或待办，直接返回空数组。',
    ].join('\n')

    const payload = {
      current_local_time: formatLocalTime(tzName),
      existing_open_loops: existingLoops.map((lp) => lp.title),
      signals: toDistill.map((sig) => ({
        source: sig.source,
        title: sig.title,
        summary: sig.summary,
        occurred_at: sig.occurred_at,
      })),
    }

    let memoriesAdded = 0
    let loopsAdded = 0
    try {
      const res = await this.llm.chatComplete({
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: JSON.stringify(payload) },
        ],
        role: 'fast',
        temperature: 0.15,
        jsonMode: true,
      })
      const parsed = extractJsonObject(res.text)

      const rawMems = Array.isArray(parsed.memories) ? parsed.memories.slice(0, 4) : []
      for (const item of rawMems) {
        if (!item || typeof item !== 'object') continue
        const obj = item as Record<string, unknown>
        const content = String(obj.content || '').trim()
        if (content.length < 6 || this.repo.findSimilarMemory(content)) continue
        this.repo.createMemory({
          content,
          category: String(obj.category || 'event'),
          importance: Number(obj.importance || 3),
          source_tag: String(obj.source_tag || 'connector'),
        })
        memoriesAdded++
      }

      const rawLoops = Array.isArray(parsed.loops) ? parsed.loops.slice(0, 3) : []
      for (const item of rawLoops) {
        if (!item || typeof item !== 'object') continue
        const obj = item as Record<string, unknown>
        const title = String(obj.title || '').trim()
        if (title.length < 3 || this.repo.findSimilarOpenLoop(title)) continue
        const dueStr =
          obj.due_at && String(obj.due_at).toLowerCase() !== 'null' ? String(obj.due_at).trim() : null
        this.repo.createOpenLoop({
          title,
          detail: String(obj.detail || ''),
          kind: String(obj.kind || 'task'),
          due_at: dueStr,
          priority: Number(obj.priority || 2),
          source_tag: String(obj.source_tag || 'connector'),
        })
        loopsAdded++
      }

      this.repo.markSignalsDistilled(toDistill.map((s) => s.id))
    } catch {
      // keep signals undistilled so next run can retry when LLM is available
    }

    return { memoriesAdded, loopsAdded }
  }

  async sync(
    target: 'all' | 'google' | 'git' = 'all',
    triggerSource = 'manual',
  ): Promise<{ results: ConnectorSyncSummary[]; jobRun: JobRun }> {
    const startedAt = utcNowIso()
    const t0 = Date.now()
    const results: ConnectorSyncSummary[] = []

    if (target === 'all' || target === 'google') {
      results.push(await syncGoogleWorkspace(this.repo))
    }
    if (target === 'all' || target === 'git') {
      results.push(await syncGitAndGitHub(this.repo))
    }

    const distilled = await this.distillPendingSignals()
    if (distilled.memoriesAdded > 0 && results.length > 0) {
      results[0].memories_added += distilled.memoriesAdded
    }

    const totalSignals = results.reduce((acc, r) => acc + r.signals_added, 0)
    const totalLoops = results.reduce((acc, r) => acc + r.loops_synced, 0) + distilled.loopsAdded
    const hasError = results.some((r) => r.status === 'error')
    const allSkipped = results.every((r) => r.status === 'skipped')

    const status = hasError ? 'error' : allSkipped ? 'skipped' : 'success'
    const summary = results.map((r) => r.summary).join('；') +
      (distilled.memoriesAdded > 0 ? `（提炼新记忆 ${distilled.memoriesAdded} 条）` : '')

    const jobRun = this.repo.recordJobRun({
      job_name: 'source_sync',
      status,
      summary,
      detail: {
        trigger: triggerSource,
        target,
        signals_added: totalSignals,
        loops_synced: totalLoops,
        memories_added: distilled.memoriesAdded,
      },
      duration_ms: Date.now() - t0,
      started_at: startedAt,
    })

    return { results, jobRun }
  }
}
