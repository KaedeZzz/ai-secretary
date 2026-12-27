import fs from 'fs'
import os from 'os'
import path from 'path'
import { execFileSync } from 'child_process'
import { afterEach, describe, expect, it } from 'vitest'
import { ConnectorSyncManager } from '../src/main/connectors/manager'
import { discoverGitRepos, syncGitAndGitHub } from '../src/main/connectors/git'
import { LocalDatabase } from '../src/main/db'
import { sanitizeSettings } from '../src/main/settings'
import type { ChatTurnMessage, LLMClientLike } from '../src/main/llm'
import { MemoryConsolidator, MemoryExtractor, MemoryRetriever } from '../src/main/memory'
import { isInQuietHours, ProactiveEngine } from '../src/main/proactive'
import { Repository } from '../src/main/repository'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length) {
    const d = tempDirs.pop()!
    try {
      fs.rmSync(d, { recursive: true, force: true })
    } catch {
      // ignore
    }
  }
})

class MockLLM implements LLMClientLike {
  public proactiveReachOut = true

  isConfigured(): boolean {
    return true
  }

  async chatComplete(opts: { messages: ChatTurnMessage[] }): Promise<{ text: string; model: string }> {
    const sys = opts.messages[0]?.content || ''
    if (sys.includes('记忆提炼引擎')) {
      return {
        model: 'mock-fast',
        text: JSON.stringify({
          new_memories: [
            {
              content: '用户习惯在深夜安静环境中深度编码',
              category: 'preference',
              importance: 4,
              confidence: 0.9,
            },
          ],
          supersede_memory_ids: [],
          new_loops: [
            {
              title: '提交多模态记忆论文初稿',
              detail: '发给导师审阅',
              kind: 'task',
              due_at: new Date(Date.now() + 8 * 3600_000).toISOString(),
              follow_up_at: null,
              priority: 3,
            },
          ],
          completed_loop_ids: [],
        }),
      }
    }

    if (sys.includes('信号提炼引擎')) {
      return {
        model: 'mock-fast',
        text: JSON.stringify({
          memories: [
            {
              content: '用户近期正在推进 demo-project 的桌面架构重构',
              category: 'event',
              importance: 4,
              source_tag: 'local_git',
            },
          ],
          loops: [],
        }),
      }
    }

    if (sys.includes('记忆整合器')) {
      return {
        model: 'mock-fast',
        text: JSON.stringify({
          summary: '用户最近专注推进论文与桌面端重构，偏好深夜安静工作，不喜欢无意义的机械日程打卡。',
          focus_areas: ['论文初稿', '桌面端重构'],
          communication_notes: '克制真诚，有实质进展或临近截止时才提醒。',
        }),
      }
    }

    if (sys.includes('主动关怀门控引擎')) {
      const payload = JSON.parse(opts.messages[1]?.content || '{}') as {
        candidate_open_loops?: Array<{ id: string }>
      }
      const firstId = payload.candidate_open_loops?.[0]?.id
      return {
        model: 'mock-fast',
        text: JSON.stringify({
          should_reach_out: this.proactiveReachOut,
          reason: this.proactiveReachOut ? '论文初稿临近截止' : '暂无需要打扰的紧急事项',
          message: this.proactiveReachOut
            ? '看你之前提到论文初稿快到截止日了，今晚进展顺吗？需要一起过一下结构随时喊我。'
            : '',
          related_loop_ids: firstId ? [firstId] : [],
        }),
      }
    }

    return { text: '收到，我会记住这件事。', model: 'mock-chat' }
  }

  async chatStream(opts: {
    messages: ChatTurnMessage[]
    onToken: (delta: string, model: string) => void
  }): Promise<{ text: string; model: string }> {
    opts.onToken('收到，', 'mock-chat')
    opts.onToken('我会记住。', 'mock-chat')
    return { text: '收到，我会记住。', model: 'mock-chat' }
  }

  async testConnection() {
    return { ok: true, model: 'mock-chat', latency_ms: 5, reply_preview: 'OK' }
  }
}

describe('Nora Desktop Core Engine', () => {
  it('persists SQLite data across reloads and runs CJK hybrid memory search', async () => {
    const dir = makeTempDir('nora-db-')
    const dbPath = path.join(dir, 'nora.db')

    const db1 = new LocalDatabase(dbPath)
    await db1.init()
    const repo1 = new Repository(db1)
    const mem = repo1.createMemory({
      content: '用户非常喜欢在雨天喝手冲耶加雪菲咖啡',
      category: 'preference',
      importance: 4,
      pinned: true,
    })
    repo1.createMemory({
      content: '下个月计划去京都看红叶',
      category: 'event',
      importance: 3,
    })
    db1.close()

    // Reload from disk to verify atomic persistence
    const db2 = new LocalDatabase(dbPath)
    await db2.init()
    const repo2 = new Repository(db2)
    const hits = repo2.searchMemories('手冲咖啡', 5)
    expect(hits.length).toBeGreaterThan(0)
    expect(hits[0].id).toBe(mem.id)
    db2.close()
  })

  it('extracts memories/loops, consolidates profile, and enforces proactive silence gate with native notify', async () => {
    const dir = makeTempDir('nora-engine-')
    const db = new LocalDatabase(path.join(dir, 'nora.db'))
    await db.init()
    const repo = new Repository(db)
    const llm = new MockLLM()

    const extractor = new MemoryExtractor(repo, llm)
    const consolidator = new MemoryConsolidator(repo, llm)
    const retriever = new MemoryRetriever(repo)

    const userMsg = repo.addMessage('main', 'user', '我习惯深夜编码，明天要交多模态记忆论文初稿')
    const assistantMsg = repo.addMessage('main', 'assistant', '我记住啦')
    const delta = await extractor.extractFromTurn(userMsg.content, assistantMsg.content, assistantMsg.id)

    expect(delta.memories_added.length).toBe(1)
    expect(delta.loops_added.length).toBe(1)

    const consRun = await consolidator.run('manual')
    expect(consRun.status).toBe('success')
    expect(repo.getLatestProfile()?.focus_areas).toContain('论文初稿')

    // Context retriever weaves profile + memories + open loops into system prompt
    const ctx = retriever.buildChatContext('论文进展', 'main')
    expect(ctx.messages[0].content).toContain('多模态记忆论文初稿')
    expect(ctx.messages[0].content).toContain('深度编码')

    // Proactive silence gate checks
    const notifications: Array<{ title: string; body: string }> = []
    const proactive = new ProactiveEngine(repo, llm, (title, body) =>
      notifications.push({ title, body }),
    )

    // 1. Right after user message -> hard gate keeps quiet
    const hardSilent = await proactive.evaluateAndMaybeCheckin('scheduler', false)
    expect(hardSilent.status).toBe('silent')
    expect(notifications.length).toBe(0)

    // 2. Forced check when LLM says no -> LLM gate keeps quiet
    llm.proactiveReachOut = false
    const llmSilent = await proactive.evaluateAndMaybeCheckin('manual', true)
    expect(llmSilent.status).toBe('silent')
    expect(notifications.length).toBe(0)

    // 3. Forced check when LLM says yes -> saves proactive message & fires native desktop notification
    llm.proactiveReachOut = true
    const sent = await proactive.evaluateAndMaybeCheckin('manual', true)
    expect(sent.status).toBe('sent')
    expect(notifications.length).toBe(1)
    expect(repo.listMessages('main').some((m) => m.kind === 'proactive')).toBe(true)

    db.close()
  })

  it('scans a real local Git repository and distills commit activity into memory', async () => {
    const dir = makeTempDir('nora-git-')
    const repoDir = path.join(dir, 'demo-project')
    fs.mkdirSync(repoDir, { recursive: true })
    execFileSync('git', ['init'], { cwd: repoDir })
    execFileSync('git', ['config', 'user.email', 'dev@example.com'], { cwd: repoDir })
    execFileSync('git', ['config', 'user.name', 'Developer'], { cwd: repoDir })
    fs.writeFileSync(path.join(repoDir, 'README.md'), '# Demo\n')
    execFileSync('git', ['add', '.'], { cwd: repoDir })
    execFileSync('git', ['commit', '-m', 'feat: initial desktop architecture'], { cwd: repoDir })

    const discovered = discoverGitRepos([dir], 2)
    expect(discovered).toContain(path.resolve(repoDir))

    const db = new LocalDatabase(path.join(dir, 'nora.db'))
    await db.init()
    const repo = new Repository(db)
    const llm = new MockLLM()
    repo.updateSettings({ git_local_paths: JSON.stringify([dir]), git_enabled: 'true' })

    const rawRes = await syncGitAndGitHub(repo)
    expect(rawRes.status).toBe('success')
    expect(rawRes.signals_added).toBe(1)

    const manager = new ConnectorSyncManager(repo, llm)
    const distilled = await manager.distillPendingSignals()
    expect(distilled.memoriesAdded).toBe(1)
    expect(repo.listMemories().some((m) => m.source_tag === 'local_git')).toBe(true)

    db.close()
  })

  it('handles quiet hours wraparound and masks secrets properly', () => {
    expect(isInQuietHours(23, 30, '23:00', '08:30')).toBe(true)
    expect(isInQuietHours(7, 15, '23:00', '08:30')).toBe(true)
    expect(isInQuietHours(14, 0, '23:00', '08:30')).toBe(false)

    const sanitized = sanitizeSettings({
      llm_api_key: 'sk-live-abcdef1234',
      google_client_secret: 'GOCSPX-secret9876',
      github_token: 'ghp_1234567890abcd',
    })
    expect(sanitized.llm_api_key_configured).toBe(true)
    expect(sanitized.llm_api_key_masked).toBe('sk-l...1234')
    expect(sanitized.google_client_secret_masked).toBe('GOCS...9876')
    expect(sanitized.github_token_masked).toBe('ghp_...abcd')
  })
})
