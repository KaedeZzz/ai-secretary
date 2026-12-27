import { useEffect, useState } from 'react'
import { CalendarClock, Check, MessageCircle, Plus, Trash2 } from 'lucide-react'
import type { LoopKind, OpenLoopItem } from '../../shared/types'
import { formatDueLabel, formatRelativeTime, nora } from '../lib/nora'

interface LoopsPageProps {
  onAskInChat: (prompt: string) => void
  onDataChanged: () => void
  onToast: (msg: string) => void
}

const KIND_LABELS: Record<string, string> = {
  event: '日程',
  task: '待办',
  waiting: '等待回复',
  habit: '习惯',
  goal: '目标',
}

export function LoopsPage({ onAskInChat, onDataChanged, onToast }: LoopsPageProps) {
  const [statusFilter, setStatusFilter] = useState<'open' | 'done' | 'all'>('open')
  const [loops, setLoops] = useState<OpenLoopItem[]>([])
  const [showAdd, setShowAdd] = useState(false)
  const [title, setTitle] = useState('')
  const [detail, setDetail] = useState('')
  const [kind, setKind] = useState<LoopKind>('task')
  const [dueAt, setDueAt] = useState('')
  const [priority, setPriority] = useState(2)

  const loadLoops = async (st = statusFilter) => {
    const list = await nora.listLoops(st)
    setLoops(list)
  }

  useEffect(() => {
    void loadLoops(statusFilter)
  }, [statusFilter])

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!title.trim()) return
    await nora.createLoop({
      title: title.trim(),
      detail: detail.trim(),
      kind,
      due_at: dueAt ? dueAt : null,
      priority,
    })
    setTitle('')
    setDetail('')
    setDueAt('')
    setShowAdd(false)
    await loadLoops()
    onDataChanged()
    onToast('已加入关注与日程')
  }

  const handleToggleDone = async (lp: OpenLoopItem) => {
    const nextStatus = lp.status === 'done' ? 'open' : 'done'
    await nora.updateLoop(lp.id, { status: nextStatus })
    await loadLoops()
    onDataChanged()
    onToast(nextStatus === 'done' ? `已完成：${lp.title}` : `已重新开启：${lp.title}`)
  }

  const handleDelete = async (id: string) => {
    await nora.deleteLoop(id)
    await loadLoops()
    onDataChanged()
    onToast('已删除该事项')
  }

  return (
    <div className="page-scroll">
      <div className="page-container">
        <header className="page-header">
          <div>
            <h1 className="page-title">关注与日程</h1>
            <p className="page-subtitle">
              自动汇总 Google Calendar 真实日程、重要邮件待办与对话承诺——仅在真正临近时推送桌面通知，无日程时保持清静。
            </p>
          </div>
          <button
            type="button"
            id="btn-add-loop-toggle"
            className="btn btn-primary"
            onClick={() => setShowAdd((v) => !v)}
          >
            <Plus size={14} />
            新增关注事项
          </button>
        </header>

        {showAdd && (
          <form className="card" onSubmit={handleCreate} id="add-loop-form">
            <div className="settings-grid">
              <div className="full-span">
                <label className="field-label" htmlFor="new-loop-title">标题</label>
                <input
                  id="new-loop-title"
                  className="input"
                  placeholder="例如：周五下午和导师对齐论文结构"
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  required
                />
              </div>
              <div className="full-span">
                <label className="field-label" htmlFor="new-loop-detail">补充上下文（可选）</label>
                <input
                  id="new-loop-detail"
                  className="input"
                  value={detail}
                  onChange={(e) => setDetail(e.target.value)}
                />
              </div>
              <div>
                <label className="field-label" htmlFor="new-loop-kind">类型</label>
                <select
                  id="new-loop-kind"
                  className="select"
                  value={kind}
                  onChange={(e) => setKind(e.target.value as LoopKind)}
                >
                  {Object.entries(KIND_LABELS).map(([k, label]) => (
                    <option key={k} value={k}>{label}</option>
                  ))}
                </select>
              </div>
              <div>
                <label className="field-label" htmlFor="new-loop-due">时间 / 截止日（可选）</label>
                <input
                  id="new-loop-due"
                  type="datetime-local"
                  className="input"
                  value={dueAt}
                  onChange={(e) => setDueAt(e.target.value)}
                />
              </div>
              <div>
                <label className="field-label" htmlFor="new-loop-priority">优先级</label>
                <select
                  id="new-loop-priority"
                  className="select"
                  value={priority}
                  onChange={(e) => setPriority(Number(e.target.value))}
                >
                  <option value={3}>高优先级</option>
                  <option value={2}>普通</option>
                  <option value={1}>低优先级</option>
                </select>
              </div>
              <div style={{ display: 'flex', alignItems: 'flex-end', gap: 8 }}>
                <button type="submit" id="btn-save-loop" className="btn btn-primary">保存</button>
                <button type="button" className="btn" onClick={() => setShowAdd(false)}>取消</button>
              </div>
            </div>
          </form>
        )}

        <div className="filter-bar">
          {([
            ['open', '进行中'],
            ['done', '已完成'],
            ['all', '全部'],
          ] as const).map(([key, label]) => (
            <button
              key={key}
              type="button"
              className={`filter-pill ${statusFilter === key ? 'active' : ''}`}
              onClick={() => setStatusFilter(key)}
            >
              {label}
            </button>
          ))}
        </div>

        <div className="loop-list" id="loops-list">
          {loops.length === 0 ? (
            <div className="empty-state">
              {statusFilter === 'open'
                ? '目前没有悬而未决的事项——享受此刻的清静，不需要机器人每天来报“今日无日程”。'
                : '暂无记录。'}
            </div>
          ) : (
            loops.map((lp) => (
              <article key={lp.id} className={`loop-item ${lp.status === 'done' ? 'done' : ''}`}>
                <button
                  type="button"
                  className={`loop-check-btn ${lp.status === 'done' ? 'checked' : ''}`}
                  aria-label={lp.status === 'done' ? '标为未完成' : '标为已完成'}
                  onClick={() => void handleToggleDone(lp)}
                >
                  <Check size={13} />
                </button>

                <div className="item-body">
                  <div className="loop-title">{lp.title}</div>
                  {lp.detail && <div className="loop-detail">{lp.detail}</div>}
                  <div className="item-meta-row">
                    <span className={`chip ${lp.kind === 'event' ? 'chip-accent' : ''}`}>
                      {KIND_LABELS[lp.kind] || lp.kind}
                    </span>
                    {lp.source_tag !== 'chat' && lp.source_tag !== 'manual' && (
                      <span className="chip chip-sage">{lp.source_tag}</span>
                    )}
                    {lp.priority === 3 && <span className="chip chip-amber">高优先</span>}
                    {lp.due_at && (
                      <span className="chip chip-accent">
                        <CalendarClock size={12} />
                        {formatDueLabel(lp.due_at)}
                      </span>
                    )}
                    <span>更新于 {formatRelativeTime(lp.updated_at)}</span>
                  </div>
                </div>

                <div className="item-actions">
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={() => onAskInChat(`关于「${lp.title}」这件事，我们一起看看下一步怎么推进？`)}
                  >
                    <MessageCircle size={14} />
                    聊聊
                  </button>
                  <button
                    type="button"
                    className="icon-btn danger"
                    title="删除事项"
                    onClick={() => void handleDelete(lp.id)}
                  >
                    <Trash2 size={15} />
                  </button>
                </div>
              </article>
            ))
          )}
        </div>
      </div>
    </div>
  )
}
