import crypto from 'crypto'
import { app, BrowserWindow, dialog, ipcMain, shell } from 'electron'
import type {
  ChatStreamEvent,
  LoopKind,
  MemoryCategory,
  MemoryItem,
  OpenLoopItem,
} from '../shared/types'
import { runDesktopGoogleOAuth } from './connectors/google'
import type { ConnectorSyncManager } from './connectors/manager'
import { LLMConfigError, PROVIDER_PRESETS, type LLMClient } from './llm'
import type { MemoryConsolidator, MemoryExtractor, MemoryRetriever } from './memory'
import type { ProactiveEngine } from './proactive'
import type { Repository } from './repository'
import type { DesktopScheduler } from './scheduler'
import { EDITABLE_KEYS, sanitizeSettings, SECRET_KEYS } from './settings'

export interface IPCContext {
  dbPath: string
  repo: Repository
  llm: LLMClient
  retriever: MemoryRetriever
  extractor: MemoryExtractor
  consolidator: MemoryConsolidator
  proactive: ProactiveEngine
  connectors: ConnectorSyncManager
  scheduler: DesktopScheduler
  openMainWindow: (targetTab?: string) => void
  hideQuickWindow: () => void
  rebindGlobalShortcut: (accelerator: string) => boolean
  broadcastDataUpdated: () => void
}

export function registerIpcHandlers(ctx: IPCContext): void {
  // Conversations & Chat
  ipcMain.handle('nora:listConversations', () => ctx.repo.listConversations())
  ipcMain.handle('nora:createConversation', (_e, title: string) => ctx.repo.createConversation(title))
  ipcMain.handle('nora:deleteConversation', (_e, id: string) => ctx.repo.deleteConversation(id))
  ipcMain.handle('nora:listMessages', (_e, conversationId: string, limit = 120) =>
    ctx.repo.listMessages(conversationId, limit),
  )

  ipcMain.handle('nora:startChatStream', (event, conversationId: string, content: string) => {
    const streamId = `stream_${crypto.randomBytes(6).toString('hex')}`
    const convId = conversationId || ctx.repo.getPrimaryConversationId()
    const clean = (content || '').trim()
    const sender = event.sender

    const emit = (payload: Omit<ChatStreamEvent, 'streamId'>) => {
      if (!sender.isDestroyed()) {
        sender.send('nora:chatStreamEvent', { streamId, ...payload })
      }
    }

    void (async () => {
      if (!clean) {
        emit({ type: 'error', error: '消息内容不能为空' })
        emit({ type: 'done' })
        return
      }

      const userMsg = ctx.repo.addMessage(convId, 'user', clean, 'chat')
      emit({ type: 'user_message', message: userMsg })

      const { messages, recalledIds } = ctx.retriever.buildChatContext(clean, convId)

      try {
        const res = await ctx.llm.chatStream({
          messages,
          role: 'chat',
          onToken: (delta, model) => emit({ type: 'token', delta, model }),
        })

        const assistantMsg = ctx.repo.addMessage(convId, 'assistant', res.text, 'chat', {
          model: res.model,
          recalled_memory_ids: recalledIds,
        })
        emit({ type: 'assistant_message', message: assistantMsg })

        const extraction = await ctx.extractor.extractFromTurn(clean, res.text, assistantMsg.id)
        if (
          extraction.memories_added.length ||
          extraction.loops_added.length ||
          extraction.loops_completed.length
        ) {
          emit({ type: 'memory_delta', message_id: assistantMsg.id, extraction })
        }

        ctx.broadcastDataUpdated()
        emit({ type: 'done' })
      } catch (err) {
        const code = err instanceof LLMConfigError ? 'llm_not_configured' : 'llm_error'
        emit({
          type: 'error',
          code,
          error: err instanceof Error ? err.message : String(err),
        })
        emit({ type: 'done' })
      }
    })()

    return { streamId }
  })

  // Memories & Living Profile
  ipcMain.handle('nora:listMemories', (_e, params?: { category?: string; q?: string }) =>
    ctx.repo.listMemories({ category: params?.category, q: params?.q }),
  )
  ipcMain.handle(
    'nora:createMemory',
    (_e, payload: { content: string; category: MemoryCategory; importance: number; pinned?: boolean }) => {
      const m = ctx.repo.createMemory({ ...payload, confidence: 1.0, source_tag: 'manual' })
      ctx.broadcastDataUpdated()
      return m
    },
  )
  ipcMain.handle('nora:updateMemory', (_e, id: string, patch: Partial<MemoryItem>) => {
    const m = ctx.repo.updateMemory(id, patch)
    ctx.broadcastDataUpdated()
    return m
  })
  ipcMain.handle('nora:deleteMemory', (_e, id: string) => {
    const ok = ctx.repo.deleteMemory(id)
    ctx.broadcastDataUpdated()
    return ok
  })

  ipcMain.handle('nora:getProfile', () => ({
    profile: ctx.repo.getLatestProfile(),
    history: ctx.repo.listProfiles(8),
  }))
  ipcMain.handle(
    'nora:saveManualProfile',
    (_e, payload: { summary: string; focus_areas: string[]; communication_notes: string }) => {
      const snap = ctx.repo.saveProfileSnapshot({ ...payload, source: 'manual' })
      ctx.broadcastDataUpdated()
      return snap
    },
  )
  ipcMain.handle('nora:consolidateProfile', async () => {
    const job_run = await ctx.consolidator.run('manual')
    ctx.broadcastDataUpdated()
    return { job_run, profile: ctx.repo.getLatestProfile() }
  })

  // Open Loops & Synced Schedule
  ipcMain.handle('nora:listLoops', (_e, statusFilter = 'open') =>
    ctx.repo.listOpenLoops(statusFilter === 'all' ? undefined : statusFilter),
  )
  ipcMain.handle(
    'nora:createLoop',
    (_e, payload: { title: string; detail?: string; kind: LoopKind; due_at?: string | null; priority?: number }) => {
      const lp = ctx.repo.createOpenLoop({ ...payload, source_tag: 'manual' })
      ctx.broadcastDataUpdated()
      return lp
    },
  )
  ipcMain.handle('nora:updateLoop', (_e, id: string, patch: Partial<OpenLoopItem>) => {
    const lp = ctx.repo.updateOpenLoop(id, patch)
    ctx.broadcastDataUpdated()
    return lp
  })
  ipcMain.handle('nora:deleteLoop', (_e, id: string) => {
    const ok = ctx.repo.deleteOpenLoop(id)
    ctx.broadcastDataUpdated()
    return ok
  })

  // Data Sources
  ipcMain.handle('nora:listSignals', (_e, source = 'all', limit = 60) =>
    ctx.repo.listSignals(source, limit),
  )
  ipcMain.handle('nora:syncSourcesNow', async (_e, source: 'all' | 'google' | 'git' = 'all') => {
    const { results } = await ctx.connectors.sync(source, 'manual')
    ctx.broadcastDataUpdated()
    return results
  })
  ipcMain.handle('nora:pickLocalGitFolders', async (event) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    const res = await dialog.showOpenDialog(win || undefined!, {
      title: '选择本地 Git 代码文件夹（支持一次多选）',
      properties: ['openDirectory', 'multiSelections'],
    })
    if (res.canceled || !res.filePaths.length) return []

    let existing: string[] = []
    try {
      const parsed = JSON.parse(ctx.repo.getSetting('git_local_paths', '[]'))
      if (Array.isArray(parsed)) existing = parsed.map(String)
    } catch {
      existing = []
    }
    const merged = Array.from(new Set([...existing, ...res.filePaths]))
    ctx.repo.updateSettings({ git_local_paths: JSON.stringify(merged), git_enabled: 'true' })
    ctx.broadcastDataUpdated()
    return merged
  })
  ipcMain.handle('nora:connectGoogleOAuth', async () => {
    const result = await runDesktopGoogleOAuth(ctx.repo, (url) => shell.openExternal(url))
    ctx.broadcastDataUpdated()
    return result
  })
  ipcMain.handle('nora:disconnectGoogleOAuth', () => {
    ctx.repo.updateSettings({
      google_enabled: 'false',
      google_refresh_token: '',
      google_account_email: '',
    })
    ctx.broadcastDataUpdated()
    return { connected: false }
  })

  // Settings & System Pulse
  ipcMain.handle('nora:getSettings', () => ({
    settings: sanitizeSettings(ctx.repo.getAllSettings()),
    presets: PROVIDER_PRESETS,
  }))

  ipcMain.handle(
    'nora:updateSettings',
    (_e, updates: Record<string, string>, clearSecrets: string[] = []) => {
      const filtered: Record<string, string> = {}
      for (const [key, value] of Object.entries(updates || {})) {
        if (!EDITABLE_KEYS.has(key)) continue
        if (SECRET_KEYS.has(key) && !String(value || '').trim()) continue
        filtered[key] = String(value)
      }
      for (const key of clearSecrets || []) {
        if (SECRET_KEYS.has(key)) filtered[key] = ''
      }

      const updated = ctx.repo.updateSettings(filtered)

      if (filtered.global_shortcut) {
        ctx.rebindGlobalShortcut(filtered.global_shortcut)
      }
      if (filtered.launch_at_login !== undefined && (process.platform === 'darwin' || process.platform === 'win32')) {
        try {
          app.setLoginItemSettings({
            openAtLogin: filtered.launch_at_login === 'true',
            openAsHidden: true,
          })
        } catch {
          // ignore in dev unsigned environments
        }
      }

      ctx.broadcastDataUpdated()
      return {
        settings: sanitizeSettings(updated),
        llm_configured: ctx.llm.isConfigured(),
      }
    },
  )

  ipcMain.handle('nora:testLLM', () => ctx.llm.testConnection())

  ipcMain.handle('nora:getSystemStatus', () => ({
    stats: ctx.repo.getStats(),
    llm_configured: ctx.llm.isConfigured(),
    platform: process.platform,
    db_path: ctx.dbPath,
    jobs: ctx.scheduler.getJobsInfo(),
    recent_runs: ctx.repo.listJobRuns(25),
  }))

  ipcMain.handle('nora:runJobNow', async (_e, jobName: string, force = false) => {
    let run
    if (jobName === 'source_sync') {
      const res = await ctx.connectors.sync('all', 'manual')
      run = res.jobRun
    } else if (jobName === 'memory_consolidation') {
      run = await ctx.consolidator.run('manual')
    } else if (jobName === 'proactive_checkin') {
      run = await ctx.proactive.evaluateAndMaybeCheckin('manual', force)
    } else {
      throw new Error(`未知任务：${jobName}`)
    }
    ctx.broadcastDataUpdated()
    return run
  })

  // Desktop Window Controls
  ipcMain.handle('nora:openMainWindow', (_e, targetTab?: string) => {
    ctx.openMainWindow(targetTab)
  })
  ipcMain.handle('nora:hideQuickWindow', () => {
    ctx.hideQuickWindow()
  })
}
