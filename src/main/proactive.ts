import type { JobRun, OpenLoopItem } from '../shared/types'
import { utcNowIso } from './db'
import { LLMConfigError, extractJsonObject, type LLMClientLike } from './llm'
import { formatLocalTime } from './memory'
import type { Repository } from './repository'

export type NativeNotifyCallback = (title: string, body: string) => void

function parseHHMM(hhmm: string, fallback: [number, number]): [number, number] {
  const parts = (hhmm || '').trim().split(':')
  if (parts.length !== 2) return fallback
  const h = Number(parts[0])
  const m = Number(parts[1])
  if (!Number.isFinite(h) || !Number.isFinite(m)) return fallback
  return [Math.max(0, Math.min(23, Math.floor(h))), Math.max(0, Math.min(59, Math.floor(m)))]
}

export function getLocalHourMinute(tzName: string, now = new Date()): { hour: number; minute: number } {
  try {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: tzName || 'Asia/Shanghai',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).formatToParts(now)
    const hour = Number(parts.find((p) => p.type === 'hour')?.value ?? now.getHours())
    const minute = Number(parts.find((p) => p.type === 'minute')?.value ?? now.getMinutes())
    return { hour: hour % 24, minute }
  } catch {
    return { hour: now.getHours(), minute: now.getMinutes() }
  }
}

export function isInQuietHours(
  hour: number,
  minute: number,
  startStr: string,
  endStr: string,
): boolean {
  const [sh, sm] = parseHHMM(startStr, [23, 0])
  const [eh, em] = parseHHMM(endStr, [8, 30])
  const cur = hour * 60 + minute
  const start = sh * 60 + sm
  const end = eh * 60 + em
  if (start === end) return false
  if (start < end) return cur >= start && cur < end
  return cur >= start || cur < end
}

function parseDateMs(raw: string | null | undefined): number | null {
  if (!raw) return null
  const clean = raw.trim()
  const iso = clean.length === 10 ? `${clean}T09:00:00Z` : clean
  const ms = Date.parse(iso)
  return Number.isNaN(ms) ? null : ms
}

export class ProactiveEngine {
  constructor(
    private readonly repo: Repository,
    private llm: LLMClientLike,
    private onNativeNotify?: NativeNotifyCallback,
  ) {}

  setLLM(llm: LLMClientLike): void {
    this.llm = llm
  }

  setNotifyCallback(cb: NativeNotifyCallback): void {
    this.onNativeNotify = cb
  }

  private evaluateHardGate(
    settings: Record<string, string>,
    openLoops: OpenLoopItem[],
    force: boolean,
  ): { shouldEval: boolean; reason: string; candidates: OpenLoopItem[] } {
    const tzName = settings.timezone || 'Asia/Shanghai'
    const mode = (settings.proactive_mode || 'balanced').trim().toLowerCase()
    const { hour, minute } = getLocalHourMinute(tzName)

    if (
      !force &&
      isInQuietHours(
        hour,
        minute,
        settings.quiet_hours_start || '23:00',
        settings.quiet_hours_end || '08:30',
      )
    ) {
      return { shouldEval: false, reason: '当前处于免打扰时段，静默跳过', candidates: [] }
    }

    const nowMs = Date.now()
    const cooldownHrs = Math.max(1, Number(settings.proactive_cooldown_hours || '6') || 6)
    const times = this.repo.getLastInteractionTimes()
    const lastUserMs = parseDateMs(times.last_user_at)
    const lastProMs = parseDateMs(times.last_proactive_at)

    if (!force) {
      if (lastProMs && nowMs - lastProMs < cooldownHrs * 3600_000) {
        return {
          shouldEval: false,
          reason: `距上次主动提醒不足 ${cooldownHrs} 小时冷却期，静默跳过`,
          candidates: [],
        }
      }
      if (lastUserMs && nowMs - lastUserMs < Math.max(2, Math.floor(cooldownHrs / 2)) * 3600_000) {
        return { shouldEval: false, reason: '刚刚有过交流，无需打扰', candidates: [] }
      }
    }

    const candidates: OpenLoopItem[] = []
    for (const lp of openLoops) {
      const lastNudgedMs = parseDateMs(lp.last_nudged_at)
      if (!force && lastNudgedMs && nowMs - lastNudgedMs < 20 * 3600_000) continue

      const dueMs = parseDateMs(lp.due_at)
      const followMs = parseDateMs(lp.follow_up_at)
      const createdMs = parseDateMs(lp.created_at)

      const isDueSoon = dueMs !== null && dueMs <= nowMs + 24 * 3600_000
      const isFollowReady = followMs !== null && followMs <= nowMs
      const isStaleImportant =
        mode !== 'quiet' &&
        lp.priority >= 2 &&
        createdMs !== null &&
        nowMs - createdMs >= 36 * 3600_000

      if (isDueSoon || isFollowReady || isStaleImportant || force) {
        candidates.push(lp)
      }
    }

    if (candidates.length > 0) {
      return {
        shouldEval: true,
        reason: `发现 ${candidates.length} 项临近或待跟进事项`,
        candidates,
      }
    }

    const silenceHrs = lastUserMs ? (nowMs - lastUserMs) / 3600_000 : 0
    if (mode === 'active' && silenceHrs >= 24 && this.repo.getLatestProfile()) {
      return {
        shouldEval: true,
        reason: '超过 24 小时未互动（积极模式），交由价值门控判断',
        candidates: [],
      }
    }

    return { shouldEval: false, reason: '当前无临近日程或待跟进事项，按静默原则不打扰', candidates: [] }
  }

  async evaluateAndMaybeCheckin(triggerSource = 'scheduler', force = false): Promise<JobRun> {
    const startedAt = utcNowIso()
    const t0 = Date.now()

    try {
      const settings = this.repo.getAllSettings()
      const tzName = settings.timezone || 'Asia/Shanghai'
      const openLoops = this.repo.listOpenLoops('open', 20)
      const gate = this.evaluateHardGate(settings, openLoops, force)

      if (!gate.shouldEval) {
        return this.repo.recordJobRun({
          job_name: 'proactive_checkin',
          status: 'silent',
          summary: gate.reason,
          detail: { stage: 'hard_gate', trigger: triggerSource },
          duration_ms: Date.now() - t0,
          started_at: startedAt,
        })
      }

      const companionName = settings.companion_name || 'Nora'
      const profile = this.repo.getLatestProfile()
      const recentMsgs = this.repo.getRecentMessagesAcrossAll(10)
      const recentSignals = this.repo.listSignals('all', 8)

      const systemPrompt = [
        `你是用户桌面端私人 AI 伴侣「${companionName}」的主动关怀门控引擎。`,
        '核心铁律：**宁可保持安静，绝不发没有价值的打卡问候**（严禁说“今日无日程”“过来打个招呼”）。',
        '只有在你发现结合真实日程、邮件、代码动态或历史承诺确实值得温和提醒的一件事时，才返回 should_reach_out: true。',
        '严格只输出合法 JSON 对象：',
        '{',
        '  "should_reach_out": true 或 false,',
        '  "reason": "1句话说明为什么开口或为什么保持沉默",',
        '  "message": "若为 true，写 2~4 句自然真诚像朋友一样的提醒；否则为空字符串",',
        '  "related_loop_ids": ["关联到的 open_loop id 列表"]',
        '}',
      ].join('\n')

      const payload = {
        current_local_time: formatLocalTime(tzName),
        proactive_mode: settings.proactive_mode || 'balanced',
        user_profile: profile,
        candidate_open_loops: gate.candidates.slice(0, 10).map((lp) => ({
          id: lp.id,
          title: lp.title,
          kind: lp.kind,
          detail: lp.detail,
          due_at: lp.due_at,
          source: lp.source_tag,
          priority: lp.priority,
        })),
        recent_signals: recentSignals.map((sig) => ({
          source: sig.source,
          title: sig.title,
          summary: sig.summary.slice(0, 120),
          at: sig.occurred_at,
        })),
        recent_messages: recentMsgs.map((m) => ({
          role: m.role,
          kind: m.kind,
          content: m.content.slice(0, 260),
          at: m.created_at,
        })),
      }

      const res = await this.llm.chatComplete({
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: JSON.stringify(payload) },
        ],
        role: 'fast',
        temperature: 0.35,
        jsonMode: true,
      })

      const parsed = extractJsonObject(res.text)
      const shouldReachOut = Boolean(parsed.should_reach_out)
      const reason = String(parsed.reason || '').trim() || '模型评估无需打扰'
      const message = String(parsed.message || '').trim()
      const relatedIds = Array.isArray(parsed.related_loop_ids)
        ? parsed.related_loop_ids.map((x) => String(x || '').trim()).filter(Boolean)
        : []

      if (!shouldReachOut || !message) {
        return this.repo.recordJobRun({
          job_name: 'proactive_checkin',
          status: 'silent',
          summary: `静默门控拦截：${reason}`,
          detail: { stage: 'llm_gate', model: res.model, trigger: triggerSource },
          duration_ms: Date.now() - t0,
          started_at: startedAt,
        })
      }

      const convId = this.repo.getPrimaryConversationId()
      const saved = this.repo.addMessage(convId, 'assistant', message, 'proactive', {
        reason,
        related_loop_ids: relatedIds,
        model: res.model,
        trigger: triggerSource,
      })

      const nowIso = utcNowIso()
      const validIds = new Set(gate.candidates.map((c) => c.id))
      for (const lid of relatedIds) {
        if (validIds.has(lid)) {
          this.repo.updateOpenLoop(lid, { last_nudged_at: nowIso })
        }
      }

      // Native macOS / Windows desktop notification
      if (settings.native_notifications !== 'false' && this.onNativeNotify) {
        this.onNativeNotify(`${companionName} · 轻提醒`, message.slice(0, 140))
      }

      // Optional external webhook (e.g. phone Bark/ntfy push when away from desk)
      const webhookUrl = (settings.webhook_url || '').trim()
      if (webhookUrl) {
        try {
          await fetch(webhookUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              title: `${companionName} 发来轻提醒`,
              body: message,
              text: `${companionName}：${message}`,
            }),
            signal: AbortSignal.timeout(10_000),
          })
        } catch {
          // non-fatal
        }
      }

      return this.repo.recordJobRun({
        job_name: 'proactive_checkin',
        status: 'sent',
        summary: `已主动提醒：${reason}`,
        detail: { message_id: saved.id, related_loop_ids: relatedIds, model: res.model, trigger: triggerSource },
        duration_ms: Date.now() - t0,
        started_at: startedAt,
      })
    } catch (err) {
      return this.repo.recordJobRun({
        job_name: 'proactive_checkin',
        status: err instanceof LLMConfigError ? 'skipped' : 'error',
        summary: err instanceof Error ? err.message : String(err),
        detail: { trigger: triggerSource },
        duration_ms: Date.now() - t0,
        started_at: startedAt,
      })
    }
  }
}
