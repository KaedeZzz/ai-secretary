import { useEffect, useState } from 'react'
import {
  Calendar,
  CheckCircle2,
  FolderGit2,
  FolderPlus,
  GitBranch,
  Link2,
  Mail,
  RefreshCw,
  Save,
  Unlink,
  X,
} from 'lucide-react'
import type { AppSettings, ContextSignal } from '../../shared/types'
import { formatRelativeTime, nora } from '../lib/nora'

interface SourcesPageProps {
  onDataChanged: () => void
  onToast: (msg: string) => void
}

const SOURCE_LABELS: Record<string, string> = {
  google_calendar: 'Google 日历',
  gmail: 'Gmail',
  local_git: '本地 Git',
  github: 'GitHub',
}

export function SourcesPage({ onDataChanged, onToast }: SourcesPageProps) {
  const [settings, setSettings] = useState<AppSettings | null>(null)
  const [signals, setSignals] = useState<ContextSignal[]>([])
  const [signalFilter, setSignalFilter] = useState('all')

  const [googleSecretInput, setGoogleSecretInput] = useState('')
  const [githubTokenInput, setGithubTokenInput] = useState('')
  const [connectingGoogle, setConnectingGoogle] = useState(false)
  const [syncing, setSyncing] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)

  const loadAll = async (filter = signalFilter) => {
    const [sRes, sigs] = await Promise.all([nora.getSettings(), nora.listSignals(filter, 50)])
    setSettings(sRes.settings)
    setSignals(sigs)
  }

  useEffect(() => {
    void loadAll(signalFilter)
  }, [signalFilter])

  if (!settings) {
    return (
      <div className="page-scroll">
        <div className="page-container">
          <div className="empty-state">正在加载数据源配置…</div>
        </div>
      </div>
    )
  }

  let localFolders: string[] = []
  try {
    const parsed = JSON.parse(settings.git_local_paths || '[]')
    if (Array.isArray(parsed)) localFolders = parsed.map(String)
  } catch {
    localFolders = []
  }

  const patchLocal = (key: keyof AppSettings, value: string) => {
    setSettings((prev) => (prev ? { ...prev, [key]: value } : prev))
  }

  const handleSaveSourceConfig = async () => {
    setSaving(true)
    try {
      const updates: Record<string, string> = {
        google_client_id: settings.google_client_id,
        google_calendar_days: settings.google_calendar_days,
        google_ignore_calendars: settings.google_ignore_calendars,
        git_enabled: settings.git_enabled,
        git_local_paths: settings.git_local_paths,
        github_username: settings.github_username,
        github_repos: settings.github_repos,
        sync_interval_minutes: settings.sync_interval_minutes,
      }
      if (googleSecretInput.trim()) updates.google_client_secret = googleSecretInput.trim()
      if (githubTokenInput.trim()) updates.github_token = githubTokenInput.trim()

      const res = await nora.updateSettings(updates)
      setSettings(res.settings)
      setGoogleSecretInput('')
      setGithubTokenInput('')
      onToast('数据源配置已保存')
    } catch (err) {
      onToast(err instanceof Error ? err.message : '保存失败')
    } finally {
      setSaving(false)
    }
  }

  const handleConnectGoogle = async () => {
    setConnectingGoogle(true)
    try {
      // Save any freshly typed client id/secret first
      await handleSaveSourceConfig()
      const res = await nora.connectGoogleOAuth()
      await loadAll()
      onDataChanged()
      onToast(`已安全连接 Google 账号：${res.email || '只读授权成功'}`)
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Google 授权失败')
    } finally {
      setConnectingGoogle(false)
    }
  }

  const handleDisconnectGoogle = async () => {
    await nora.disconnectGoogleOAuth()
    await loadAll()
    onDataChanged()
    onToast('已断开 Google 连接')
  }

  const handlePickGitFolders = async () => {
    const updatedPaths = await nora.pickLocalGitFolders()
    if (updatedPaths.length > 0) {
      await loadAll()
      onDataChanged()
      onToast(`已挂载 ${updatedPaths.length} 个本地代码目录`)
    }
  }

  const handleRemoveFolder = async (folder: string) => {
    const next = localFolders.filter((f) => f !== folder)
    const res = await nora.updateSettings({ git_local_paths: JSON.stringify(next) })
    setSettings(res.settings)
    onToast('已移除代码目录')
  }

  const handleSync = async (target: 'all' | 'google' | 'git') => {
    setSyncing(target)
    try {
      const results = await nora.syncSourcesNow(target)
      await loadAll()
      onDataChanged()
      onToast(results.map((r) => r.summary).join('；') || '同步完成')
    } catch (err) {
      onToast(err instanceof Error ? err.message : '同步失败')
    } finally {
      setSyncing(null)
    }
  }

  return (
    <div className="page-scroll">
      <div className="page-container">
        <header className="page-header">
          <div>
            <h1 className="page-title">数据源中心</h1>
            <p className="page-subtitle">
              接上你的真实生活与工作信号——所有同步在本地静默完成，只把真正有价值的日程、邮件与代码进展融入记忆，绝不发机械日报。
            </p>
          </div>
          <div style={{ display: 'flex', gap: 8 }}>
            <button
              type="button"
              id="btn-save-sources"
              className="btn"
              onClick={handleSaveSourceConfig}
              disabled={saving}
            >
              <Save size={14} />
              保存配置
            </button>
            <button
              type="button"
              id="btn-sync-all-sources"
              className="btn btn-primary"
              onClick={() => void handleSync('all')}
              disabled={syncing !== null}
            >
              <RefreshCw size={14} />
              {syncing === 'all' ? '同步中…' : '立即同步全部'}
            </button>
          </div>
        </header>

        {/* Card 1: Gmail & Google Calendar */}
        <section className="card" id="source-google-card">
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, marginBottom: 14 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 9 }}>
              <Calendar size={18} />
              <Mail size={17} />
              <div>
                <h2 style={{ margin: 0, fontSize: 16, fontWeight: 600 }}>Gmail + Google Calendar（只读感知）</h2>
                <div style={{ fontSize: 12.5, color: 'var(--ink-muted)' }}>
                  自动同步未来真实日程进「关注与日程」，并过滤验证码/广告后提炼重要来信
                </div>
              </div>
            </div>
            {settings.google_connected ? (
              <span className="chip chip-sage">
                <CheckCircle2 size={12} />
                已连接 · {settings.google_account_email || 'Google'}
              </span>
            ) : (
              <span className="chip">未连接</span>
            )}
          </div>

          <div className="settings-grid">
            <div>
              <label className="field-label" htmlFor="google-client-id">Google OAuth Client ID（桌面应用类型）</label>
              <input
                id="google-client-id"
                className="input"
                value={settings.google_client_id}
                onChange={(e) => patchLocal('google_client_id', e.target.value)}
                placeholder="xxx.apps.googleusercontent.com"
              />
            </div>
            <div>
              <label className="field-label" htmlFor="google-client-secret">
                Google OAuth Client Secret {settings.google_client_secret_configured ? `（已保存：${settings.google_client_secret_masked}）` : ''}
              </label>
              <input
                id="google-client-secret"
                type="password"
                className="input"
                value={googleSecretInput}
                onChange={(e) => setGoogleSecretInput(e.target.value)}
                placeholder={settings.google_client_secret_configured ? '留空保持不变' : '粘贴 Client Secret'}
              />
            </div>
            <div>
              <label className="field-label" htmlFor="google-cal-days">日程同步天数</label>
              <input
                id="google-cal-days"
                type="number"
                min={1}
                max={30}
                className="input"
                value={settings.google_calendar_days}
                onChange={(e) => patchLocal('google_calendar_days', e.target.value)}
              />
            </div>
            <div>
              <label className="field-label" htmlFor="google-ignore-cals">忽略的日历关键词（逗号分隔）</label>
              <input
                id="google-ignore-cals"
                className="input"
                value={settings.google_ignore_calendars}
                onChange={(e) => patchLocal('google_ignore_calendars', e.target.value)}
                placeholder="Holidays,节假日,Birthdays"
              />
            </div>
          </div>

          <div style={{ display: 'flex', gap: 8, marginTop: 14, flexWrap: 'wrap' }}>
            {!settings.google_connected ? (
              <button
                type="button"
                id="btn-connect-google"
                className="btn btn-primary btn-sm"
                onClick={handleConnectGoogle}
                disabled={connectingGoogle}
              >
                <Link2 size={14} />
                {connectingGoogle ? '等待浏览器确认…' : '一键连接 Google 账号'}
              </button>
            ) : (
              <>
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => void handleSync('google')}
                  disabled={syncing !== null}
                >
                  <RefreshCw size={13} />
                  {syncing === 'google' ? '同步中…' : '同步 Google'}
                </button>
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={handleDisconnectGoogle}
                >
                  <Unlink size={13} />
                  断开连接
                </button>
              </>
            )}
          </div>
        </section>

        {/* Card 2: Local Git Repositories & GitHub */}
        <section className="card" id="source-git-card">
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, marginBottom: 14 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 9 }}>
              <FolderGit2 size={18} />
              <GitBranch size={17} />
              <div>
                <h2 style={{ margin: 0, fontSize: 16, fontWeight: 600 }}>本地 Git 仓库 + GitHub 动态</h2>
                <div style={{ fontSize: 12.5, color: 'var(--ink-muted)' }}>
                  直接扫描你本机目录里的 Git 仓库提交（离线可用），叠加 GitHub 远端动态，让 Nora 知道你这周真正在推进什么项目
                </div>
              </div>
            </div>
            <button
              type="button"
              id="btn-pick-git-folders"
              className="btn btn-sm"
              onClick={handlePickGitFolders}
            >
              <FolderPlus size={14} />
              添加本地代码目录
            </button>
          </div>

          <div style={{ marginBottom: 14 }}>
            <div className="field-label">已挂载的本地扫描目录</div>
            {localFolders.length === 0 ? (
              <div style={{ fontSize: 13, color: 'var(--ink-muted)' }}>
                尚未添加本地文件夹。点击右上角「添加本地代码目录」选择你的项目根目录（自动发现子目录中的 Git 仓库）。
              </div>
            ) : (
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                {localFolders.map((folder) => (
                  <span key={folder} className="folder-tag">
                    <span>{folder}</span>
                    <button
                      type="button"
                      className="icon-btn"
                      style={{ width: 20, height: 20 }}
                      onClick={() => void handleRemoveFolder(folder)}
                      title="移除此目录"
                    >
                      <X size={12} />
                    </button>
                  </span>
                ))}
              </div>
            )}
          </div>

          <div className="settings-grid">
            <div>
              <label className="field-label" htmlFor="github-username">GitHub 用户名（可选）</label>
              <input
                id="github-username"
                className="input"
                value={settings.github_username}
                onChange={(e) => patchLocal('github_username', e.target.value)}
                placeholder="例如：KaedeZzz"
              />
            </div>
            <div>
              <label className="field-label" htmlFor="github-token">
                GitHub Token（可选，私有仓库需要）{settings.github_token_configured ? ` · 已保存 ${settings.github_token_masked}` : ''}
              </label>
              <input
                id="github-token"
                type="password"
                className="input"
                value={githubTokenInput}
                onChange={(e) => setGithubTokenInput(e.target.value)}
                placeholder={settings.github_token_configured ? '留空保持不变' : 'ghp_...（只读 repo/public_repo 权限即可）'}
              />
            </div>
            <div className="full-span">
              <label className="field-label" htmlFor="github-repos">指定关注的 GitHub 仓库（可选，逗号分隔）</label>
              <input
                id="github-repos"
                className="input"
                value={settings.github_repos}
                onChange={(e) => patchLocal('github_repos', e.target.value)}
                placeholder="例如：KaedeZzz/ai-secretary, owner/research-repo（留空则自动拉取用户近期活动）"
              />
            </div>
          </div>

          <div style={{ marginTop: 14 }}>
            <button
              type="button"
              id="btn-sync-git"
              className="btn btn-sm"
              onClick={() => void handleSync('git')}
              disabled={syncing !== null}
            >
              <RefreshCw size={13} />
              {syncing === 'git' ? '扫描中…' : '立即扫描本地 Git & GitHub'}
            </button>
          </div>
        </section>

        {/* Signals Feed */}
        <section>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12, flexWrap: 'wrap', gap: 10 }}>
            <h2 style={{ margin: 0, fontSize: 16, fontWeight: 600 }}>最近感知的真实信号（{signals.length}）</h2>
            <div className="filter-bar">
              {[
                ['all', '全部'],
                ['google_calendar', 'Google 日历'],
                ['gmail', 'Gmail'],
                ['local_git', '本地 Git'],
                ['github', 'GitHub'],
              ].map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  className={`filter-pill ${signalFilter === id ? 'active' : ''}`}
                  onClick={() => setSignalFilter(id)}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          <div className="signal-list" id="signals-list">
            {signals.length === 0 ? (
              <div className="empty-state">
                暂无同步信号。添加你的本地代码目录或连接 Google 后，点击「立即同步全部」即可看到 Nora 感知到的上下文。
              </div>
            ) : (
              signals.map((sig) => (
                <article key={sig.id} className="signal-item">
                  <div className="item-body">
                    <div className="loop-title">{sig.title}</div>
                    {sig.summary && <div className="loop-detail">{sig.summary}</div>}
                    <div className="item-meta-row">
                      <span className="chip chip-accent">{SOURCE_LABELS[sig.source] || sig.source}</span>
                      {sig.distilled && <span className="chip chip-sage">已融入记忆</span>}
                      <span>{formatRelativeTime(sig.occurred_at)}</span>
                    </div>
                  </div>
                </article>
              ))
            )}
          </div>
        </section>
      </div>
    </div>
  )
}
