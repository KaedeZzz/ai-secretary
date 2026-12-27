import { useEffect, useState } from 'react'
import { Activity, CheckCircle2, Cpu, Laptop, Play, Save, Sparkles } from 'lucide-react'
import type { AppSettings, ProviderPreset, SystemStatus } from '../../shared/types'
import { formatRelativeTime, nora } from '../lib/nora'

interface SettingsPageProps {
  onSettingsUpdated: () => void
  onToast: (msg: string) => void
}

const JOB_STATUS_CHIP: Record<string, string> = {
  success: 'chip-sage',
  sent: 'chip-accent',
  silent: 'chip',
  skipped: 'chip-amber',
  error: 'chip-danger',
}

export function SettingsPage({ onSettingsUpdated, onToast }: SettingsPageProps) {
  const [settings, setSettings] = useState<AppSettings | null>(null)
  const [presets, setPresets] = useState<ProviderPreset[]>([])
  const [status, setStatus] = useState<SystemStatus | null>(null)
  const [apiKeyInput, setApiKeyInput] = useState('')
  const [saving, setSaving] = useState(false)
  const [testing, setTesting] = useState(false)
  const [testResult, setTestResult] = useState<string | null>(null)
  const [runningJob, setRunningJob] = useState<string | null>(null)

  const loadAll = async () => {
    const [sRes, sysRes] = await Promise.all([nora.getSettings(), nora.getSystemStatus()])
    setSettings(sRes.settings)
    setPresets(sRes.presets)
    setStatus(sysRes)
  }

  useEffect(() => {
    void loadAll()
  }, [])

  if (!settings) {
    return (
      <div className="page-scroll">
        <div className="page-container">
          <div className="empty-state">正在读取桌面配置…</div>
        </div>
      </div>
    )
  }

  const patchLocal = (key: keyof AppSettings, value: string) => {
    setSettings((prev) => (prev ? { ...prev, [key]: value } : prev))
  }

  const applyPreset = (preset: ProviderPreset) => {
    setSettings((prev) =>
      prev
        ? {
            ...prev,
            llm_provider_preset: preset.id,
            llm_base_url: preset.base_url || prev.llm_base_url,
            llm_chat_model: preset.default_chat_model || prev.llm_chat_model,
            llm_fast_model: preset.default_fast_model || prev.llm_fast_model,
          }
        : prev,
    )
  }

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault()
    setSaving(true)
    setTestResult(null)
    try {
      const updates: Record<string, string> = {
        companion_name: settings.companion_name,
        companion_persona: settings.companion_persona,
        user_name: settings.user_name,
        timezone: settings.timezone,
        llm_provider_preset: settings.llm_provider_preset,
        llm_base_url: settings.llm_base_url,
        llm_chat_model: settings.llm_chat_model,
        llm_fast_model: settings.llm_fast_model,
        llm_fallback_model: settings.llm_fallback_model,
        quiet_hours_start: settings.quiet_hours_start,
        quiet_hours_end: settings.quiet_hours_end,
        proactive_mode: settings.proactive_mode,
        proactive_interval_minutes: settings.proactive_interval_minutes,
        proactive_cooldown_hours: settings.proactive_cooldown_hours,
        consolidation_hour: settings.consolidation_hour,
        sync_interval_minutes: settings.sync_interval_minutes,
        global_shortcut: settings.global_shortcut,
        launch_at_login: settings.launch_at_login,
        native_notifications: settings.native_notifications,
        webhook_url: settings.webhook_url,
      }
      if (apiKeyInput.trim()) updates.llm_api_key = apiKeyInput.trim()

      const res = await nora.updateSettings(updates)
      setSettings(res.settings)
      setApiKeyInput('')
      await loadAll()
      onSettingsUpdated()
      onToast('桌面配置已保存并即时生效')
    } catch (err) {
      onToast(err instanceof Error ? err.message : '保存失败')
    } finally {
      setSaving(false)
    }
  }

  const handleTestLLM = async () => {
    setTesting(true)
    setTestResult(null)
    try {
      const res = await nora.testLLM()
      setTestResult(`连接正常 · 模型 ${res.model} · 延迟 ${res.latency_ms}ms`)
    } catch (err) {
      setTestResult(`连接失败：${err instanceof Error ? err.message : '未知错误'}`)
    } finally {
      setTesting(false)
    }
  }

  const handleRunJob = async (jobName: string, force = false) => {
    setRunningJob(jobName)
    try {
      const run = await nora.runJobNow(jobName, force)
      onToast(run.summary || '任务执行完成')
      await loadAll()
      onSettingsUpdated()
    } catch (err) {
      onToast(err instanceof Error ? err.message : '执行失败')
    } finally {
      setRunningJob(null)
    }
  }

  return (
    <div className="page-scroll">
      <div className="page-container">
        <header className="page-header">
          <div>
            <h1 className="page-title">设置与运行脉搏</h1>
            <p className="page-subtitle">
              配置多模型、桌面快捷键与开机自启、静默提醒规则，并实时掌控本机后台调度器。
            </p>
          </div>
          <button
            type="button"
            id="btn-save-settings-top"
            className="btn btn-primary"
            onClick={handleSave}
            disabled={saving}
          >
            <Save size={14} />
            {saving ? '保存中…' : '保存全部设置'}
          </button>
        </header>

        <form onSubmit={handleSave} style={{ display: 'flex', flexDirection: 'column', gap: 20 }}>
          {/* Multi-LLM Config */}
          <section className="card">
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 14 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <Cpu size={17} />
                <h2 style={{ margin: 0, fontSize: 16, fontWeight: 600 }}>多模型配置（换模型不丢记忆）</h2>
              </div>
              <button
                type="button"
                id="btn-test-llm"
                className="btn btn-sm"
                onClick={handleTestLLM}
                disabled={testing}
              >
                <CheckCircle2 size={14} />
                {testing ? '测试中…' : '测试连接'}
              </button>
            </div>

            <div className="preset-row">
              {presets.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  className={`filter-pill ${settings.llm_provider_preset === p.id ? 'active' : ''}`}
                  onClick={() => applyPreset(p)}
                >
                  {p.label}
                </button>
              ))}
            </div>

            <div className="settings-grid">
              <div className="full-span">
                <label className="field-label" htmlFor="setting-base-url">API Base URL</label>
                <input
                  id="setting-base-url"
                  className="input"
                  value={settings.llm_base_url}
                  onChange={(e) => patchLocal('llm_base_url', e.target.value)}
                />
              </div>
              <div className="full-span">
                <label className="field-label" htmlFor="setting-api-key">
                  API Key {settings.llm_api_key_configured ? `（已保存：${settings.llm_api_key_masked}）` : '（未配置）'}
                </label>
                <input
                  id="setting-api-key"
                  type="password"
                  className="input"
                  value={apiKeyInput}
                  onChange={(e) => setApiKeyInput(e.target.value)}
                  placeholder={settings.llm_api_key_configured ? '留空保持不变，输入新值即覆盖' : '粘贴 API Key（本地 Ollama 可留空）'}
                />
              </div>
              <div>
                <label className="field-label" htmlFor="setting-chat-model">主对话模型（Chat Model）</label>
                <input
                  id="setting-chat-model"
                  className="input"
                  value={settings.llm_chat_model}
                  onChange={(e) => patchLocal('llm_chat_model', e.target.value)}
                />
              </div>
              <div>
                <label className="field-label" htmlFor="setting-fast-model">后台提炼模型（Fast Model）</label>
                <input
                  id="setting-fast-model"
                  className="input"
                  value={settings.llm_fast_model}
                  onChange={(e) => patchLocal('llm_fast_model', e.target.value)}
                />
              </div>
              <div className="full-span">
                <label className="field-label" htmlFor="setting-fallback-model">降级备用模型（可选）</label>
                <input
                  id="setting-fallback-model"
                  className="input"
                  value={settings.llm_fallback_model}
                  onChange={(e) => patchLocal('llm_fallback_model', e.target.value)}
                />
              </div>
            </div>

            {testResult && (
              <div style={{ marginTop: 12, fontSize: 13, color: 'var(--ink-secondary)' }}>{testResult}</div>
            )}
          </section>

          {/* Desktop OS Integration */}
          <section className="card">
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 14 }}>
              <Laptop size={17} />
              <h2 style={{ margin: 0, fontSize: 16, fontWeight: 600 }}>Windows & macOS 桌面行为</h2>
            </div>

            <div className="settings-grid">
              <div>
                <label className="field-label" htmlFor="setting-shortcut">全局快捷浮窗热键</label>
                <input
                  id="setting-shortcut"
                  className="input"
                  value={settings.global_shortcut}
                  onChange={(e) => patchLocal('global_shortcut', e.target.value)}
                  placeholder="CommandOrControl+Shift+Space"
                />
                <div className="field-hint">macOS 上为 Cmd+Shift+Space，Windows 为 Ctrl+Shift+Space</div>
              </div>
              <div>
                <label className="field-label" htmlFor="setting-sync-interval">数据源静默同步间隔（分钟）</label>
                <input
                  id="setting-sync-interval"
                  type="number"
                  min={5}
                  max={360}
                  className="input"
                  value={settings.sync_interval_minutes}
                  onChange={(e) => patchLocal('sync_interval_minutes', e.target.value)}
                />
              </div>
              <div>
                <label className="field-label" htmlFor="setting-launch-login">开机静默自启（托盘常驻）</label>
                <select
                  id="setting-launch-login"
                  className="select"
                  value={settings.launch_at_login}
                  onChange={(e) => patchLocal('launch_at_login', e.target.value)}
                >
                  <option value="true">开启</option>
                  <option value="false">关闭</option>
                </select>
              </div>
              <div>
                <label className="field-label" htmlFor="setting-native-notif">主动提醒时发送原生桌面通知</label>
                <select
                  id="setting-native-notif"
                  className="select"
                  value={settings.native_notifications}
                  onChange={(e) => patchLocal('native_notifications', e.target.value)}
                >
                  <option value="true">开启</option>
                  <option value="false">关闭（仅写入对话流）</option>
                </select>
              </div>
              {status && (
                <div className="full-span">
                  <div className="field-label">本地私有数据库路径</div>
                  <div className="folder-tag">{status.db_path}</div>
                </div>
              )}
            </div>
          </section>

          {/* Persona & Silence Gate */}
          <section className="card">
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 14 }}>
              <Sparkles size={17} />
              <h2 style={{ margin: 0, fontSize: 16, fontWeight: 600 }}>伴侣性格与静默门控</h2>
            </div>

            <div className="settings-grid">
              <div>
                <label className="field-label" htmlFor="setting-companion-name">伴侣名字</label>
                <input
                  id="setting-companion-name"
                  className="input"
                  value={settings.companion_name}
                  onChange={(e) => patchLocal('companion_name', e.target.value)}
                />
              </div>
              <div>
                <label className="field-label" htmlFor="setting-user-name">对你的称呼（可选）</label>
                <input
                  id="setting-user-name"
                  className="input"
                  value={settings.user_name}
                  onChange={(e) => patchLocal('user_name', e.target.value)}
                />
              </div>
              <div className="full-span">
                <label className="field-label" htmlFor="setting-persona">性格与说话风格</label>
                <textarea
                  id="setting-persona"
                  className="textarea"
                  rows={4}
                  value={settings.companion_persona}
                  onChange={(e) => patchLocal('companion_persona', e.target.value)}
                />
              </div>
              <div>
                <label className="field-label" htmlFor="setting-proactive-mode">主动开口灵敏度</label>
                <select
                  id="setting-proactive-mode"
                  className="select"
                  value={settings.proactive_mode}
                  onChange={(e) => patchLocal('proactive_mode', e.target.value)}
                >
                  <option value="quiet">极简安静（仅临近截止/高优事项）</option>
                  <option value="balanced">平衡克制（推荐）</option>
                  <option value="active">温暖积极</option>
                </select>
              </div>
              <div>
                <label className="field-label" htmlFor="setting-timezone">时区</label>
                <input
                  id="setting-timezone"
                  className="input"
                  value={settings.timezone}
                  onChange={(e) => patchLocal('timezone', e.target.value)}
                />
              </div>
              <div>
                <label className="field-label" htmlFor="setting-quiet-start">免打扰开始</label>
                <input
                  id="setting-quiet-start"
                  type="time"
                  className="input"
                  value={settings.quiet_hours_start}
                  onChange={(e) => patchLocal('quiet_hours_start', e.target.value)}
                />
              </div>
              <div>
                <label className="field-label" htmlFor="setting-quiet-end">免打扰结束</label>
                <input
                  id="setting-quiet-end"
                  type="time"
                  className="input"
                  value={settings.quiet_hours_end}
                  onChange={(e) => patchLocal('quiet_hours_end', e.target.value)}
                />
              </div>
              <div className="full-span">
                <label className="field-label" htmlFor="setting-webhook">可选：离桌手机推送 Webhook（Bark / ntfy / 飞书 / Discord）</label>
                <input
                  id="setting-webhook"
                  className="input"
                  value={settings.webhook_url}
                  onChange={(e) => patchLocal('webhook_url', e.target.value)}
                  placeholder="留空则仅发桌面原生通知"
                />
              </div>
            </div>
          </section>
        </form>

        {/* Local Scheduler Observability */}
        <section className="card" id="scheduler-pulse-card">
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 12 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <Activity size={17} />
              <h2 style={{ margin: 0, fontSize: 16, fontWeight: 600 }}>本机常驻调度器（彻底告别 GitHub Actions）</h2>
            </div>
            <span className="chip chip-sage">本机运行 · 抗休眠唤醒</span>
          </div>

          {status && (
            <>
              <div>
                {status.jobs.map((job) => (
                  <div key={job.id} className="job-row">
                    <div>
                      <div style={{ fontWeight: 500, fontSize: 14 }}>{job.name}</div>
                      <div style={{ fontSize: 12, color: 'var(--ink-muted)' }}>
                        频率：{job.interval_label}
                        {job.next_run_at ? ` · 下次运行 ${new Date(job.next_run_at).toLocaleTimeString('zh-CN')}` : ''}
                      </div>
                    </div>
                    <div style={{ display: 'flex', gap: 6 }}>
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={runningJob === job.id}
                        onClick={() => void handleRunJob(job.id, false)}
                      >
                        <Play size={13} />
                        {runningJob === job.id ? '运行中…' : '立即运行'}
                      </button>
                      {job.id === 'proactive_checkin' && (
                        <button
                          type="button"
                          className="btn btn-sm"
                          disabled={runningJob === job.id}
                          onClick={() => void handleRunJob(job.id, true)}
                        >
                          强制评估
                        </button>
                      )}
                    </div>
                  </div>
                ))}
              </div>

              <div style={{ marginTop: 16 }}>
                <div className="field-label">最近运行日志</div>
                {status.recent_runs.length === 0 ? (
                  <div style={{ fontSize: 13, color: 'var(--ink-muted)', padding: '8px 0' }}>
                    暂无后台执行记录。
                  </div>
                ) : (
                  status.recent_runs.slice(0, 8).map((run) => (
                    <div key={run.id} className="run-log-item">
                      <div>
                        <span className={`chip ${JOB_STATUS_CHIP[run.status] || ''}`} style={{ marginRight: 8 }}>
                          {run.status}
                        </span>
                        <span style={{ fontSize: 13 }}>{run.summary}</span>
                      </div>
                      <span style={{ color: 'var(--ink-muted)', whiteSpace: 'nowrap', fontSize: 12 }}>
                        {formatRelativeTime(run.started_at)} · {run.duration_ms}ms
                      </span>
                    </div>
                  ))
                )}
              </div>
            </>
          )}
        </section>
      </div>
    </div>
  )
}
