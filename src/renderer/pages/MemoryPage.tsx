import { useEffect, useState } from 'react'
import { Check, Edit3, Pin, Plus, RefreshCw, Search, Sparkles, Trash2, X } from 'lucide-react'
import type { MemoryCategory, MemoryItem, ProfileSnapshot } from '../../shared/types'
import { formatRelativeTime, nora } from '../lib/nora'

interface MemoryPageProps {
  companionName: string
  onDataChanged: () => void
  onToast: (msg: string) => void
}

const CATEGORIES: Array<{ id: string; label: string }> = [
  { id: 'all', label: '全部' },
  { id: 'profile', label: '身份背景' },
  { id: 'preference', label: '习惯偏好' },
  { id: 'person', label: '重要人物' },
  { id: 'event', label: '近期经历' },
  { id: 'insight', label: '模式洞察' },
]

const CATEGORY_LABELS: Record<string, string> = {
  profile: '身份背景',
  preference: '习惯偏好',
  person: '重要人物',
  event: '近期经历',
  insight: '模式洞察',
}

export function MemoryPage({ companionName, onDataChanged, onToast }: MemoryPageProps) {
  const [profile, setProfile] = useState<ProfileSnapshot | null>(null)
  const [memories, setMemories] = useState<MemoryItem[]>([])
  const [category, setCategory] = useState('all')
  const [search, setSearch] = useState('')
  const [consolidating, setConsolidating] = useState(false)

  const [showAdd, setShowAdd] = useState(false)
  const [newContent, setNewContent] = useState('')
  const [newCategory, setNewCategory] = useState<MemoryCategory>('preference')
  const [newImportance, setNewImportance] = useState(4)

  const [editingId, setEditingId] = useState<string | null>(null)
  const [editDraft, setEditDraft] = useState('')

  const [editingProfile, setEditingProfile] = useState(false)
  const [profileSummaryDraft, setProfileSummaryDraft] = useState('')
  const [profileFocusDraft, setProfileFocusDraft] = useState('')
  const [profileNotesDraft, setProfileNotesDraft] = useState('')

  const loadMemories = async (cat = category, q = search) => {
    const list = await nora.listMemories({ category: cat, q })
    setMemories(list)
  }

  const loadProfile = async () => {
    const res = await nora.getProfile()
    setProfile(res.profile)
  }

  useEffect(() => {
    void loadProfile()
  }, [])

  useEffect(() => {
    const timer = setTimeout(() => {
      void loadMemories(category, search)
    }, 120)
    return () => clearTimeout(timer)
  }, [category, search])

  const handleConsolidate = async () => {
    setConsolidating(true)
    try {
      const res = await nora.consolidateProfile()
      setProfile(res.profile)
      onToast(res.job_run.summary || '已完成动态画像整理')
      onDataChanged()
    } catch (err) {
      onToast(err instanceof Error ? err.message : '画像整理失败')
    } finally {
      setConsolidating(false)
    }
  }

  const handleAddMemory = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!newContent.trim()) return
    await nora.createMemory({
      content: newContent.trim(),
      category: newCategory,
      importance: newImportance,
    })
    setNewContent('')
    setShowAdd(false)
    await loadMemories()
    onDataChanged()
    onToast('已写入本地记忆库')
  }

  const handleTogglePin = async (mem: MemoryItem) => {
    await nora.updateMemory(mem.id, { pinned: !mem.pinned })
    await loadMemories()
    onToast(mem.pinned ? '已取消置顶' : '已置顶为核心记忆')
  }

  const handleSaveEdit = async (memId: string) => {
    if (!editDraft.trim()) return
    await nora.updateMemory(memId, { content: editDraft.trim() })
    setEditingId(null)
    await loadMemories()
    onToast('记忆已更新')
  }

  const handleDelete = async (memId: string) => {
    await nora.deleteMemory(memId)
    await loadMemories()
    onDataChanged()
    onToast('已删除该条记忆')
  }

  const startEditProfile = () => {
    setProfileSummaryDraft(profile?.summary || '')
    setProfileFocusDraft((profile?.focus_areas || []).join('、'))
    setProfileNotesDraft(profile?.communication_notes || '')
    setEditingProfile(true)
  }

  const handleSaveProfile = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!profileSummaryDraft.trim()) return
    const focusList = profileFocusDraft
      .split(/[、,，\n]/)
      .map((s) => s.trim())
      .filter(Boolean)
    const snap = await nora.saveManualProfile({
      summary: profileSummaryDraft.trim(),
      focus_areas: focusList,
      communication_notes: profileNotesDraft.trim(),
    })
    setProfile(snap)
    setEditingProfile(false)
    onToast('动态画像已保存')
  }

  return (
    <div className="page-scroll">
      <div className="page-container">
        <header className="page-header">
          <div>
            <h1 className="page-title">记忆与画像</h1>
            <p className="page-subtitle">
              {companionName} 结合对话、邮件、日程与代码活动沉淀的个人认知——完全存在你本机 SQLite，透明可控。
            </p>
          </div>
          <div style={{ display: 'flex', gap: 8 }}>
            <button
              type="button"
              id="btn-consolidate-profile"
              className="btn"
              onClick={handleConsolidate}
              disabled={consolidating}
            >
              <RefreshCw size={14} />
              {consolidating ? '整理中…' : '立即整理画像'}
            </button>
            <button
              type="button"
              id="btn-add-memory-toggle"
              className="btn btn-primary"
              onClick={() => setShowAdd((v) => !v)}
            >
              <Plus size={14} />
              手动补充记忆
            </button>
          </div>
        </header>

        <section className="profile-narrative-card" aria-label="实时动态画像">
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12 }}>
            <span className="chip chip-accent">
              <Sparkles size={13} />
              动态画像 · {profile ? `更新于 ${formatRelativeTime(profile.created_at)}` : '尚未生成'}
            </span>
            {!editingProfile && (
              <button type="button" className="btn btn-ghost btn-sm" onClick={startEditProfile}>
                <Edit3 size={14} />
                编辑画像
              </button>
            )}
          </div>

          {editingProfile ? (
            <form onSubmit={handleSaveProfile} style={{ marginTop: 14, display: 'flex', flexDirection: 'column', gap: 12 }}>
              <div>
                <label className="field-label" htmlFor="profile-summary-input">画像正文</label>
                <textarea
                  id="profile-summary-input"
                  className="textarea"
                  rows={5}
                  value={profileSummaryDraft}
                  onChange={(e) => setProfileSummaryDraft(e.target.value)}
                />
              </div>
              <div>
                <label className="field-label" htmlFor="profile-focus-input">近期关注点（顿号或逗号分隔）</label>
                <input
                  id="profile-focus-input"
                  className="input"
                  value={profileFocusDraft}
                  onChange={(e) => setProfileFocusDraft(e.target.value)}
                />
              </div>
              <div>
                <label className="field-label" htmlFor="profile-notes-input">沟通默契</label>
                <input
                  id="profile-notes-input"
                  className="input"
                  value={profileNotesDraft}
                  onChange={(e) => setProfileNotesDraft(e.target.value)}
                />
              </div>
              <div style={{ display: 'flex', gap: 8 }}>
                <button type="submit" className="btn btn-primary btn-sm">保存画像</button>
                <button type="button" className="btn btn-sm" onClick={() => setEditingProfile(false)}>取消</button>
              </div>
            </form>
          ) : profile ? (
            <>
              <p className="profile-narrative-text">{profile.summary}</p>
              {profile.focus_areas.length > 0 && (
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 10 }}>
                  {profile.focus_areas.map((area, i) => (
                    <span key={i} className="chip chip-sage">#{area}</span>
                  ))}
                </div>
              )}
              {profile.communication_notes && (
                <p style={{ margin: 0, fontSize: 13.5, color: 'var(--ink-secondary)' }}>
                  沟通默契：{profile.communication_notes}
                </p>
              )}
            </>
          ) : (
            <p className="profile-narrative-text" style={{ color: 'var(--ink-muted)', fontSize: 15 }}>
              聊上几轮或同步一次你的本地 Git / Google 数据源后，夜间整合器会自动编织出对你的动态画像；也可以现在手动点击「立即整理画像」。
            </p>
          )}
        </section>

        {showAdd && (
          <form className="card" onSubmit={handleAddMemory} id="add-memory-form">
            <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              <div>
                <label className="field-label" htmlFor="new-memory-content">记忆内容</label>
                <textarea
                  id="new-memory-content"
                  className="textarea"
                  rows={2}
                  placeholder="例如：偏好深夜深度编码，早上 9 点前不想被琐事打扰"
                  value={newContent}
                  onChange={(e) => setNewContent(e.target.value)}
                  required
                />
              </div>
              <div className="settings-grid">
                <div>
                  <label className="field-label" htmlFor="new-memory-category">分类</label>
                  <select
                    id="new-memory-category"
                    className="select"
                    value={newCategory}
                    onChange={(e) => setNewCategory(e.target.value as MemoryCategory)}
                  >
                    {CATEGORIES.filter((c) => c.id !== 'all').map((c) => (
                      <option key={c.id} value={c.id}>{c.label}</option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="field-label" htmlFor="new-memory-importance">重要度（1~5）</label>
                  <select
                    id="new-memory-importance"
                    className="select"
                    value={newImportance}
                    onChange={(e) => setNewImportance(Number(e.target.value))}
                  >
                    {[5, 4, 3, 2, 1].map((n) => (
                      <option key={n} value={n}>{n} 级</option>
                    ))}
                  </select>
                </div>
              </div>
              <div style={{ display: 'flex', gap: 8 }}>
                <button type="submit" id="btn-save-memory" className="btn btn-primary btn-sm">保存记忆</button>
                <button type="button" className="btn btn-sm" onClick={() => setShowAdd(false)}>取消</button>
              </div>
            </div>
          </form>
        )}

        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div style={{ position: 'relative' }}>
            <Search
              size={15}
              style={{
                position: 'absolute',
                left: 12,
                top: '50%',
                transform: 'translateY(-50%)',
                color: 'var(--ink-muted)',
              }}
            />
            <input
              id="memory-search-input"
              className="input"
              style={{ paddingLeft: 35 }}
              placeholder="搜索记忆（支持中文关键词检索）…"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </div>

          <div className="filter-bar">
            {CATEGORIES.map((c) => (
              <button
                key={c.id}
                type="button"
                className={`filter-pill ${category === c.id ? 'active' : ''}`}
                onClick={() => setCategory(c.id)}
              >
                {c.label}
              </button>
            ))}
          </div>
        </div>

        <div className="memory-list" id="memory-list">
          {memories.length === 0 ? (
            <div className="empty-state">还没有匹配的原子记忆。</div>
          ) : (
            memories.map((mem) => (
              <article key={mem.id} className={`memory-item ${mem.pinned ? 'pinned' : ''}`}>
                <div className="item-body">
                  {editingId === mem.id ? (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                      <textarea
                        className="textarea"
                        rows={2}
                        value={editDraft}
                        onChange={(e) => setEditDraft(e.target.value)}
                      />
                      <div style={{ display: 'flex', gap: 6 }}>
                        <button type="button" className="btn btn-primary btn-sm" onClick={() => void handleSaveEdit(mem.id)}>
                          <Check size={14} /> 保存
                        </button>
                        <button type="button" className="btn btn-sm" onClick={() => setEditingId(null)}>
                          <X size={14} /> 取消
                        </button>
                      </div>
                    </div>
                  ) : (
                    <>
                      <div className="item-content">{mem.content}</div>
                      <div className="item-meta-row">
                        <span className="chip">{CATEGORY_LABELS[mem.category] || mem.category}</span>
                        {mem.source_tag !== 'chat' && mem.source_tag !== 'manual' && (
                          <span className="chip chip-accent">来源：{mem.source_tag}</span>
                        )}
                        {mem.pinned && <span className="chip chip-sage">核心置顶</span>}
                        <span>重要度 {mem.importance}/5</span>
                        <span>· 召回 {mem.recall_count} 次</span>
                        <span>· {formatRelativeTime(mem.updated_at)}</span>
                      </div>
                    </>
                  )}
                </div>

                {editingId !== mem.id && (
                  <div className="item-actions">
                    <button
                      type="button"
                      className="icon-btn"
                      title={mem.pinned ? '取消置顶' : '置顶为核心记忆'}
                      onClick={() => void handleTogglePin(mem)}
                    >
                      <Pin size={15} style={mem.pinned ? { color: 'var(--sage)' } : undefined} />
                    </button>
                    <button
                      type="button"
                      className="icon-btn"
                      title="编辑记忆"
                      onClick={() => {
                        setEditingId(mem.id)
                        setEditDraft(mem.content)
                      }}
                    >
                      <Edit3 size={15} />
                    </button>
                    <button
                      type="button"
                      className="icon-btn danger"
                      title="删除记忆"
                      onClick={() => void handleDelete(mem.id)}
                    >
                      <Trash2 size={15} />
                    </button>
                  </div>
                )}
              </article>
            ))
          )}
        </div>
      </div>
    </div>
  )
}
