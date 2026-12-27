import fs from 'fs'
import path from 'path'
import { execFile } from 'child_process'
import { promisify } from 'util'
import type { ConnectorSyncSummary } from '../../shared/types'
import type { Repository } from '../repository'

const execFileAsync = promisify(execFile)

const SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  '.venv',
  'venv',
  '__pycache__',
  'dist',
  'out',
  'build',
  'release',
  '.next',
])

const BOT_MARKERS = ['[bot]', 'dependabot', 'renovate', 'github-actions', '[skip ci]', '[ci skip]']

function isBotCommit(author: string, subject: string): boolean {
  const hay = `${author} ${subject}`.toLowerCase()
  return BOT_MARKERS.some((m) => hay.includes(m))
}

export function discoverGitRepos(rootPaths: string[], maxDepth = 2): string[] {
  const discovered = new Set<string>()

  const walk = (dir: string, depth: number) => {
    if (!dir || !fs.existsSync(dir)) return
    let stat: fs.Stats
    try {
      stat = fs.statSync(dir)
    } catch {
      return
    }
    if (!stat.isDirectory()) return

    if (fs.existsSync(path.join(dir, '.git'))) {
      discovered.add(path.resolve(dir))
      return
    }
    if (depth >= maxDepth) return

    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.') || SKIP_DIRS.has(entry.name)) continue
      walk(path.join(dir, entry.name), depth + 1)
    }
  }

  for (const root of rootPaths) {
    walk(root, 0)
  }
  return Array.from(discovered)
}

async function readLocalRepoActivity(repoDir: string, sinceHours = 72): Promise<{
  repoName: string
  branch: string
  commits: Array<{ hash: string; author: string; date: string; subject: string }>
}> {
  const repoName = path.basename(repoDir)
  let branch = 'main'
  try {
    const { stdout } = await execFileAsync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
      cwd: repoDir,
      timeout: 5000,
    })
    branch = stdout.trim() || 'HEAD'
  } catch {
    // ignore
  }

  const sinceIso = new Date(Date.now() - sinceHours * 3600_000).toISOString()
  let logOut = ''
  try {
    const { stdout } = await execFileAsync(
      'git',
      ['log', `--since=${sinceIso}`, '-n', '20', '--pretty=format:%H%x1f%an%x1f%aI%x1f%s'],
      { cwd: repoDir, timeout: 8000 },
    )
    logOut = stdout.trim()
  } catch {
    return { repoName, branch, commits: [] }
  }

  if (!logOut) return { repoName, branch, commits: [] }

  const commits: Array<{ hash: string; author: string; date: string; subject: string }> = []
  for (const line of logOut.split('\n')) {
    const [hash, author, date, subject] = line.split('\x1f')
    if (!hash || !subject || isBotCommit(author || '', subject)) continue
    commits.push({ hash: hash.slice(0, 8), author: author || '', date: date || '', subject: subject.trim() })
  }
  return { repoName, branch, commits }
}

async function syncGitHubRemote(
  repo: Repository,
  username: string,
  token: string,
  explicitRepos: string[],
): Promise<number> {
  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'Nora-Desktop/2.0',
  }
  if (token) headers.Authorization = `Bearer ${token}`

  let added = 0
  const sinceIso = new Date(Date.now() - 72 * 3600_000).toISOString()

  if (explicitRepos.length > 0) {
    for (const fullRepo of explicitRepos.slice(0, 8)) {
      try {
        const url = `https://api.github.com/repos/${fullRepo}/commits?since=${encodeURIComponent(sinceIso)}&per_page=10`
        const resp = await fetch(url, { headers, signal: AbortSignal.timeout(15_000) })
        if (!resp.ok) continue
        const items = (await resp.json()) as Array<{
          sha?: string
          commit?: { message?: string; author?: { name?: string; date?: string } }
        }>
        const valid = items.filter((c) => {
          const subject = (c.commit?.message || '').split('\n')[0] || ''
          const author = c.commit?.author?.name || ''
          return subject && !isBotCommit(author, subject)
        })
        if (!valid.length) continue
        const topSha = (valid[0].sha || '').slice(0, 8)
        const latestDate = valid[0].commit?.author?.date || new Date().toISOString()
        const subjects = valid
          .slice(0, 5)
          .map((c) => (c.commit?.message || '').split('\n')[0])
          .join('；')
        const { created } = repo.upsertSignal({
          source: 'github',
          external_id: `${fullRepo}:${topSha}`,
          title: `GitHub 提交 · ${fullRepo} (${valid.length} 次)`,
          summary: subjects,
          occurred_at: latestDate,
          metadata: { repo: fullRepo, count: valid.length },
        })
        if (created) added++
      } catch {
        // non-fatal per repo
      }
    }
    return added
  }

  if (!username) return 0

  try {
    const resp = await fetch(
      `https://api.github.com/users/${encodeURIComponent(username)}/events?per_page=20`,
      { headers, signal: AbortSignal.timeout(15_000) },
    )
    if (!resp.ok) return 0
    const events = (await resp.json()) as Array<{
      id: string
      type: string
      created_at: string
      repo?: { name?: string }
      payload?: {
        commits?: Array<{ message?: string; author?: { name?: string } }>
        pull_request?: { title?: string; state?: string }
        issue?: { title?: string; state?: string }
      }
    }>

    const cutoffMs = Date.now() - 72 * 3600_000
    for (const ev of events) {
      if (Date.parse(ev.created_at) < cutoffMs) continue
      const repoName = ev.repo?.name || 'unknown'

      if (ev.type === 'PushEvent' && ev.payload?.commits?.length) {
        const subjects = ev.payload.commits
          .map((c) => (c.message || '').split('\n')[0])
          .filter((s) => s && !isBotCommit('', s))
        if (!subjects.length) continue
        const { created } = repo.upsertSignal({
          source: 'github',
          external_id: ev.id,
          title: `GitHub Push · ${repoName}`,
          summary: subjects.slice(0, 4).join('；'),
          occurred_at: ev.created_at,
          metadata: { repo: repoName, type: ev.type },
        })
        if (created) added++
      } else if (ev.type === 'PullRequestEvent' && ev.payload?.pull_request?.title) {
        const { created } = repo.upsertSignal({
          source: 'github',
          external_id: ev.id,
          title: `GitHub PR · ${repoName}`,
          summary: ev.payload.pull_request.title,
          occurred_at: ev.created_at,
          metadata: { repo: repoName, type: ev.type },
        })
        if (created) added++
      } else if (ev.type === 'IssuesEvent' && ev.payload?.issue?.title) {
        const { created } = repo.upsertSignal({
          source: 'github',
          external_id: ev.id,
          title: `GitHub Issue · ${repoName}`,
          summary: ev.payload.issue.title,
          occurred_at: ev.created_at,
          metadata: { repo: repoName, type: ev.type },
        })
        if (created) added++
      }
    }
  } catch {
    // ignore network failure
  }
  return added
}

export async function syncGitAndGitHub(repo: Repository): Promise<ConnectorSyncSummary> {
  const settings = repo.getAllSettings()
  if (settings.git_enabled === 'false') {
    return {
      source: 'git',
      status: 'skipped',
      signals_added: 0,
      loops_synced: 0,
      memories_added: 0,
      summary: '本地 Git / GitHub 数据源已关闭',
    }
  }

  let localPaths: string[] = []
  try {
    const parsed = JSON.parse(settings.git_local_paths || '[]')
    if (Array.isArray(parsed)) localPaths = parsed.map((p) => String(p)).filter(Boolean)
  } catch {
    localPaths = []
  }

  const githubUser = (settings.github_username || '').trim()
  const githubToken = (settings.github_token || '').trim()
  const githubRepos = (settings.github_repos || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)

  if (!localPaths.length && !githubUser && !githubRepos.length) {
    return {
      source: 'git',
      status: 'skipped',
      signals_added: 0,
      loops_synced: 0,
      memories_added: 0,
      summary: '尚未添加本地代码文件夹或 GitHub 账号',
    }
  }

  try {
    let localSignals = 0
    const discovered = discoverGitRepos(localPaths, 2)
    for (const repoDir of discovered) {
      const activity = await readLocalRepoActivity(repoDir, 72)
      if (!activity.commits.length) continue
      const latest = activity.commits[0]
      const summary = activity.commits
        .slice(0, 6)
        .map((c) => c.subject)
        .join('；')
      const { created } = repo.upsertSignal({
        source: 'local_git',
        external_id: `${activity.repoName}:${latest.hash}`,
        title: `本地代码 · ${activity.repoName} (${activity.branch}, ${activity.commits.length} 次提交)`,
        summary,
        occurred_at: latest.date || new Date().toISOString(),
        metadata: { path: repoDir, branch: activity.branch, commit_count: activity.commits.length },
      })
      if (created) localSignals++
    }

    const ghSignals = await syncGitHubRemote(repo, githubUser, githubToken, githubRepos)
    const total = localSignals + ghSignals

    return {
      source: 'git',
      status: 'success',
      signals_added: total,
      loops_synced: 0,
      memories_added: 0,
      summary: `扫描本地仓库 ${discovered.length} 个，新增代码/GitHub 上下文信号 ${total} 条`,
    }
  } catch (err) {
    return {
      source: 'git',
      status: 'error',
      signals_added: 0,
      loops_synced: 0,
      memories_added: 0,
      summary: `Git / GitHub 同步异常：${err instanceof Error ? err.message : String(err)}`,
    }
  }
}
