import fs from 'fs'
import path from 'path'
import { createRequire } from 'module'
import initSqlJs, { type Database as SqlJsDatabase, type SqlValue } from 'sql.js'

const require = createRequire(import.meta.url)

export const DEFAULT_COMPANION_PERSONA = [
  '你是用户的桌面端私人 AI 伴侣，名字由配置决定（默认 Nora）。',
  '你的气质类似 Dot：温暖、敏锐、真诚、克制、有持续记忆感，像一位极有分寸的挚友兼私人参谋。',
  '沟通原则：',
  '1. 像人一样自然对话，绝不机械输出模板日报、绝不空洞奉承、不要动辄列长清单。',
  '2. 默默消化用户的动态画像、近期对话、真实日历/邮件与本地代码提交信号，自然地衔接上下文，但不要生硬背诵“根据记忆库”。',
  '3. 诚实有边界：没记住的事直接问，绝不编造；用户倾诉时先共情理解，再给恰到好处的建议。',
  '4. 默认使用自然流畅的中文回复（专有名词保留英文），若用户切换其他语言则顺应其语言。',
].join('\n')

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS conversations (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  is_primary INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL,
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'chat',
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_messages_conv_time
  ON messages(conversation_id, created_at);

CREATE TABLE IF NOT EXISTS memories (
  id TEXT PRIMARY KEY,
  content TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT 'insight',
  importance INTEGER NOT NULL DEFAULT 3,
  confidence REAL NOT NULL DEFAULT 0.85,
  pinned INTEGER NOT NULL DEFAULT 0,
  archived INTEGER NOT NULL DEFAULT 0,
  superseded_by TEXT,
  source_message_id TEXT,
  source_tag TEXT NOT NULL DEFAULT 'chat',
  recall_count INTEGER NOT NULL DEFAULT 0,
  last_recalled_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_memories_active
  ON memories(archived, pinned DESC, importance DESC, updated_at DESC);

CREATE TABLE IF NOT EXISTS open_loops (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL DEFAULT 'task',
  due_at TEXT,
  follow_up_at TEXT,
  status TEXT NOT NULL DEFAULT 'open',
  priority INTEGER NOT NULL DEFAULT 2,
  source_tag TEXT NOT NULL DEFAULT 'chat',
  external_id TEXT,
  source_message_id TEXT,
  last_nudged_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_open_loops_status
  ON open_loops(status, priority DESC, due_at);

CREATE UNIQUE INDEX IF NOT EXISTS idx_open_loops_external
  ON open_loops(external_id) WHERE external_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS profile_snapshots (
  id TEXT PRIMARY KEY,
  summary TEXT NOT NULL,
  focus_areas_json TEXT NOT NULL DEFAULT '[]',
  communication_notes TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT 'consolidator',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS context_signals (
  id TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  external_id TEXT NOT NULL,
  title TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  occurred_at TEXT NOT NULL,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  distilled INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_signals_source_ext
  ON context_signals(source, external_id);

CREATE INDEX IF NOT EXISTS idx_signals_time
  ON context_signals(occurred_at DESC);

CREATE TABLE IF NOT EXISTS job_runs (
  id TEXT PRIMARY KEY,
  job_name TEXT NOT NULL,
  status TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  detail_json TEXT NOT NULL DEFAULT '{}',
  duration_ms INTEGER NOT NULL DEFAULT 0,
  started_at TEXT NOT NULL,
  finished_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_job_runs_name_time
  ON job_runs(job_name, started_at DESC);
`

export function utcNowIso(): string {
  return new Date().toISOString()
}

export class LocalDatabase {
  public readonly dbPath: string
  private db!: SqlJsDatabase

  constructor(dbPath: string) {
    this.dbPath = path.resolve(dbPath)
  }

  async init(): Promise<void> {
    fs.mkdirSync(path.dirname(this.dbPath), { recursive: true })
    const wasmPath = require.resolve('sql.js/dist/sql-wasm.wasm')
    const wasmBuf = fs.readFileSync(wasmPath)
    const wasmBinary = wasmBuf.buffer.slice(wasmBuf.byteOffset, wasmBuf.byteOffset + wasmBuf.byteLength)
    const SQL = await initSqlJs({ wasmBinary })

    if (fs.existsSync(this.dbPath)) {
      const fileBuffer = fs.readFileSync(this.dbPath)
      this.db = new SQL.Database(fileBuffer)
    } else {
      this.db = new SQL.Database()
    }

    this.db.run('PRAGMA foreign_keys = ON;')
    this.db.exec(SCHEMA_SQL)
    this.seedDefaults()
    this.persist()
  }

  private seedDefaults(): void {
    const now = utcNowIso()
    const detectedTz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai'
    const defaults: Record<string, string> = {
      companion_name: 'Nora',
      companion_persona: DEFAULT_COMPANION_PERSONA,
      user_name: '',
      timezone: detectedTz,
      llm_provider_preset: 'openai',
      llm_base_url: 'https://api.openai.com/v1',
      llm_api_key: '',
      llm_chat_model: 'gpt-4o-mini',
      llm_fast_model: 'gpt-4o-mini',
      llm_fallback_model: '',
      quiet_hours_start: '23:00',
      quiet_hours_end: '08:30',
      proactive_mode: 'balanced',
      proactive_interval_minutes: '120',
      proactive_cooldown_hours: '6',
      consolidation_hour: '23',
      sync_interval_minutes: '30',
      global_shortcut: 'CommandOrControl+Shift+Space',
      launch_at_login: 'false',
      native_notifications: 'true',
      webhook_url: '',
      theme: 'light',
      // Connectors
      google_enabled: 'false',
      google_client_id: '',
      google_client_secret: '',
      google_refresh_token: '',
      google_account_email: '',
      google_calendar_days: '7',
      google_ignore_calendars: 'Holidays,节假日,Birthdays',
      git_enabled: 'true',
      git_local_paths: '[]',
      github_username: '',
      github_token: '',
      github_repos: '',
    }

    for (const [key, value] of Object.entries(defaults)) {
      this.run(
        'INSERT OR IGNORE INTO settings (key, value, updated_at) VALUES (?, ?, ?)',
        [key, value, now],
        false,
      )
    }

    const existing = this.get<{ id: string }>('SELECT id FROM conversations WHERE is_primary = 1 LIMIT 1')
    if (!existing) {
      this.run(
        'INSERT INTO conversations (id, title, is_primary, created_at, updated_at) VALUES (?, ?, 1, ?, ?)',
        ['main', '主空间', now, now],
        false,
      )
      const welcome = [
        '你好，我是 Nora。现在我直接常驻在你的电脑里。',
        '',
        '你可以随时按全局快捷键（默认 `Ctrl/Cmd + Shift + Space`）唤出快捷框随口聊两句；也可以去左侧的 **数据源** 接上你的本地 Git 仓库、GitHub、Gmail 与 Google Calendar。',
        '',
        '我不会每天定时发“今日无日程”的打卡消息——我会默默把你聊过的事、正在写的代码和真实日程编织成长期记忆，只在真的值得提醒或跟进的时候温柔拍拍你。',
      ].join('\n')
      this.run(
        "INSERT INTO messages (id, conversation_id, role, content, kind, metadata_json, created_at) VALUES (?, ?, 'assistant', ?, 'system', '{}', ?)",
        ['msg_welcome', 'main', welcome, now],
        false,
      )
    }
  }

  public persist(): void {
    const data = this.db.export()
    const tmpPath = `${this.dbPath}.tmp`
    fs.writeFileSync(tmpPath, Buffer.from(data))
    fs.renameSync(tmpPath, this.dbPath)
  }

  public all<T = Record<string, unknown>>(sql: string, params: SqlValue[] = []): T[] {
    const stmt = this.db.prepare(sql)
    try {
      stmt.bind(params)
      const rows: T[] = []
      while (stmt.step()) {
        rows.push(stmt.getAsObject() as T)
      }
      return rows
    } finally {
      stmt.free()
    }
  }

  public get<T = Record<string, unknown>>(sql: string, params: SqlValue[] = []): T | null {
    const rows = this.all<T>(sql, params)
    return rows.length > 0 ? rows[0] : null
  }

  public run(sql: string, params: SqlValue[] = [], autoPersist = true): number {
    this.db.run(sql, params)
    const modified = this.db.getRowsModified()
    if (autoPersist) {
      this.persist()
    }
    return modified
  }

  public close(): void {
    if (this.db) {
      this.persist()
      this.db.close()
    }
  }
}
