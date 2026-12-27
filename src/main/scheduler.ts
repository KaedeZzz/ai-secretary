import type { ScheduledJobInfo } from '../shared/types'
import type { ConnectorSyncManager } from './connectors/manager'
import type { MemoryConsolidator } from './memory'
import { getLocalHourMinute, type ProactiveEngine } from './proactive'
import type { Repository } from './repository'

/**
 * Sleep-resilient local desktop scheduler running inside Electron main process.
 * Checks wall-clock elapsed time every 60s so laptop lid sleep/wake never causes drift or missed jobs.
 */
export class DesktopScheduler {
  private tickHandle: NodeJS.Timeout | null = null
  private lastSyncAt = 0
  private lastProactiveAt = 0
  private lastConsolidatedDate = ''
  private busyJobs = new Set<string>()
  private onDataUpdated?: () => void

  constructor(
    private readonly repo: Repository,
    private readonly connectors: ConnectorSyncManager,
    private readonly consolidator: MemoryConsolidator,
    private readonly proactive: ProactiveEngine,
  ) {}

  setOnDataUpdated(cb: () => void): void {
    this.onDataUpdated = cb
  }

  start(): void {
    if (this.tickHandle) return
    const now = Date.now()
    this.lastSyncAt = now
    this.lastProactiveAt = now
    this.tickHandle = setInterval(() => {
      void this.tick()
    }, 60_000)
  }

  stop(): void {
    if (this.tickHandle) {
      clearInterval(this.tickHandle)
      this.tickHandle = null
    }
  }

  private getIntervals() {
    const s = this.repo.getAllSettings()
    return {
      syncMs: Math.max(5, Number(s.sync_interval_minutes || '30') || 30) * 60_000,
      proactiveMs: Math.max(15, Number(s.proactive_interval_minutes || '120') || 120) * 60_000,
      consolidationHour: Math.max(0, Math.min(23, Number(s.consolidation_hour || '23') || 23)),
      tz: s.timezone || 'Asia/Shanghai',
    }
  }

  private async runGuarded(jobId: string, fn: () => Promise<void>): Promise<void> {
    if (this.busyJobs.has(jobId)) return
    this.busyJobs.add(jobId)
    try {
      await fn()
      this.onDataUpdated?.()
    } finally {
      this.busyJobs.delete(jobId)
    }
  }

  private async tick(): Promise<void> {
    const now = Date.now()
    const cfg = this.getIntervals()

    if (now - this.lastSyncAt >= cfg.syncMs) {
      this.lastSyncAt = now
      void this.runGuarded('source_sync', async () => {
        await this.connectors.sync('all', 'scheduler')
      })
    }

    if (now - this.lastProactiveAt >= cfg.proactiveMs) {
      this.lastProactiveAt = now
      void this.runGuarded('proactive_checkin', async () => {
        await this.proactive.evaluateAndMaybeCheckin('scheduler', false)
      })
    }

    const { hour, minute } = getLocalHourMinute(cfg.tz)
    const todayKey = new Intl.DateTimeFormat('en-CA', { timeZone: cfg.tz }).format(new Date())
    if (hour === cfg.consolidationHour && minute >= 15 && this.lastConsolidatedDate !== todayKey) {
      this.lastConsolidatedDate = todayKey
      void this.runGuarded('memory_consolidation', async () => {
        await this.consolidator.run('scheduler')
      })
    }
  }

  getJobsInfo(): ScheduledJobInfo[] {
    const cfg = this.getIntervals()
    const nextSync = new Date((this.lastSyncAt || Date.now()) + cfg.syncMs).toISOString()
    const nextProactive = new Date((this.lastProactiveAt || Date.now()) + cfg.proactiveMs).toISOString()
    return [
      {
        id: 'source_sync',
        name: '数据源静默同步（Google / Git / GitHub）',
        interval_label: `每 ${Math.round(cfg.syncMs / 60_000)} 分钟`,
        next_run_at: nextSync,
      },
      {
        id: 'proactive_checkin',
        name: '主动关怀评估（静默门控）',
        interval_label: `每 ${Math.round(cfg.proactiveMs / 60_000)} 分钟`,
        next_run_at: nextProactive,
      },
      {
        id: 'memory_consolidation',
        name: '夜间动态画像整合',
        interval_label: `每日 ${String(cfg.consolidationHour).padStart(2, '0')}:15`,
        next_run_at: null,
      },
    ]
  }
}
