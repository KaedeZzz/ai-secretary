import http from 'http'
import crypto from 'crypto'
import type { ConnectorSyncSummary } from '../../shared/types'
import type { Repository } from '../repository'

const GOOGLE_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth'
const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token'
const GOOGLE_USERINFO_URL = 'https://www.googleapis.com/oauth2/v2/userinfo'
const GCAL_API = 'https://www.googleapis.com/calendar/v3'
const GMAIL_API = 'https://gmail.googleapis.com/gmail/v1/users/me'

const OAUTH_SCOPES = [
  'https://www.googleapis.com/auth/calendar.readonly',
  'https://www.googleapis.com/auth/gmail.readonly',
  'https://www.googleapis.com/auth/userinfo.email',
].join(' ')

const NOISE_PATTERNS = [
  'verification code',
  '验证码',
  'one-time password',
  'otp',
  'unsubscribe',
  'no-reply',
  'noreply',
  'newsletter',
  'promotional',
]

function isObviousNoiseEmail(from: string, subject: string, snippet: string): boolean {
  const hay = `${from} ${subject} ${snippet}`.toLowerCase()
  const hits = NOISE_PATTERNS.filter((p) => hay.includes(p))
  return hits.length >= 2 || hay.includes('验证码') || hay.includes('verification code')
}

export async function runDesktopGoogleOAuth(
  repo: Repository,
  openExternalUrl: (url: string) => Promise<void> | void,
): Promise<{ connected: boolean; email: string }> {
  const settings = repo.getAllSettings()
  const clientId = (settings.google_client_id || '').trim()
  const clientSecret = (settings.google_client_secret || '').trim()

  if (!clientId || !clientSecret) {
    throw new Error('请先在「数据源」中填入 Google OAuth Client ID 和 Client Secret（桌面应用类型）。')
  }

  const state = crypto.randomBytes(16).toString('hex')

  return new Promise((resolve, reject) => {
    const server = http.createServer()
    let settled = false

    const finish = (err: Error | null, result?: { connected: boolean; email: string }) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try {
        server.close()
      } catch {
        // ignore
      }
      if (err) reject(err)
      else resolve(result!)
    }

    const timer = setTimeout(() => {
      finish(new Error('Google 授权超时（3 分钟内未完成浏览器确认），请重试。'))
    }, 180_000)

    server.on('request', async (req, res) => {
      try {
        const reqUrl = new URL(req.url || '/', 'http://127.0.0.1')
        if (reqUrl.pathname !== '/oauth2callback') {
          res.writeHead(404)
          res.end('Not found')
          return
        }

        const returnedState = reqUrl.searchParams.get('state')
        const errorParam = reqUrl.searchParams.get('error')
        const code = reqUrl.searchParams.get('code')

        if (errorParam || !code || returnedState !== state) {
          res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' })
          res.end('<h3>Google 授权未完成，请关闭此页面后在 Nora 中重试。</h3>')
          finish(new Error(`Google 授权失败：${errorParam || '状态校验不匹配'}`))
          return
        }

        const address = server.address()
        const port = typeof address === 'object' && address ? address.port : 0
        const redirectUri = `http://127.0.0.1:${port}/oauth2callback`

        const tokenResp = await fetch(GOOGLE_TOKEN_URL, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            code,
            client_id: clientId,
            client_secret: clientSecret,
            redirect_uri: redirectUri,
            grant_type: 'authorization_code',
          }),
        })
        if (!tokenResp.ok) {
          const errText = await tokenResp.text()
          throw new Error(`换取 OAuth Token 失败：${errText.slice(0, 240)}`)
        }
        const tokenData = (await tokenResp.json()) as {
          access_token?: string
          refresh_token?: string
        }

        const refreshToken = (tokenData.refresh_token || '').trim()
        const accessToken = (tokenData.access_token || '').trim()
        if (!refreshToken && !settings.google_refresh_token) {
          throw new Error('Google 未返回 refresh_token，请在 Google 账号权限页移除旧授权后重新连接。')
        }

        let email = settings.google_account_email || ''
        if (accessToken) {
          try {
            const uiResp = await fetch(GOOGLE_USERINFO_URL, {
              headers: { Authorization: `Bearer ${accessToken}` },
            })
            if (uiResp.ok) {
              const ui = (await uiResp.json()) as { email?: string }
              if (ui.email) email = ui.email
            }
          } catch {
            // optional
          }
        }

        repo.updateSettings({
          google_enabled: 'true',
          ...(refreshToken ? { google_refresh_token: refreshToken } : {}),
          google_account_email: email,
        })

        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
        res.end(`
          <!doctype html>
          <html lang="zh-CN">
          <body style="font-family:-apple-system,sans-serif;background:#f6f3ec;color:#1f1c18;display:flex;align-items:center;justify-content:center;height:100vh;margin:0;">
            <div style="background:#fdfbf7;padding:32px 36px;border-radius:16px;border:1px solid rgba(0,0,0,0.08);text-align:center;max-width:420px;">
              <h2 style="margin:0 0 10px;">Google 账号连接成功</h2>
              <p style="color:#5c554b;margin:0;line-height:1.6;">已以只读安全模式连接 ${email || '你的 Google 账号'}。<br/>现在可以关闭此浏览器标签页，回到 Nora。</p>
            </div>
          </body>
          </html>
        `)
        finish(null, { connected: true, email })
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'text/html; charset=utf-8' })
        res.end('<h3>授权处理出错，请返回 Nora 查看详情。</h3>')
        finish(err instanceof Error ? err : new Error(String(err)))
      }
    })

    server.listen(0, '127.0.0.1', async () => {
      const address = server.address()
      const port = typeof address === 'object' && address ? address.port : 0
      const redirectUri = `http://127.0.0.1:${port}/oauth2callback`
      const authUrl = new URL(GOOGLE_AUTH_URL)
      authUrl.searchParams.set('client_id', clientId)
      authUrl.searchParams.set('redirect_uri', redirectUri)
      authUrl.searchParams.set('response_type', 'code')
      authUrl.searchParams.set('scope', OAUTH_SCOPES)
      authUrl.searchParams.set('access_type', 'offline')
      authUrl.searchParams.set('prompt', 'consent')
      authUrl.searchParams.set('state', state)

      try {
        await openExternalUrl(authUrl.toString())
      } catch (err) {
        finish(err instanceof Error ? err : new Error(String(err)))
      }
    })
  })
}

async function fetchAccessToken(settings: Record<string, string>): Promise<string> {
  const clientId = (settings.google_client_id || '').trim()
  const clientSecret = (settings.google_client_secret || '').trim()
  const refreshToken = (settings.google_refresh_token || '').trim()
  if (!clientId || !clientSecret || !refreshToken) {
    throw new Error('Google 账号尚未连接')
  }

  const resp = await fetch(GOOGLE_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      refresh_token: refreshToken,
      grant_type: 'refresh_token',
    }),
    signal: AbortSignal.timeout(20_000),
  })
  if (!resp.ok) {
    const txt = await resp.text()
    if (txt.includes('invalid_grant')) {
      throw new Error('Google 授权已过期（若 OAuth 应用处于 Testing 模式会在 7 天后失效），请在「数据源」重新连接。')
    }
    throw new Error(`刷新 Google Access Token 失败：HTTP ${resp.status}`)
  }
  const data = (await resp.json()) as { access_token?: string }
  if (!data.access_token) throw new Error('Google 未返回 access_token')
  return data.access_token
}

export async function syncGoogleWorkspace(repo: Repository): Promise<ConnectorSyncSummary> {
  const settings = repo.getAllSettings()
  if (settings.google_enabled !== 'true' || !settings.google_refresh_token) {
    return {
      source: 'google',
      status: 'skipped',
      signals_added: 0,
      loops_synced: 0,
      memories_added: 0,
      summary: 'Google（Gmail / 日历）未连接，已跳过',
    }
  }

  try {
    const token = await fetchAccessToken(settings)
    const headers = { Authorization: `Bearer ${token}` }

    const ignoreKeywords = (settings.google_ignore_calendars || '')
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean)
    const lookaheadDays = Math.max(1, Math.min(30, Number(settings.google_calendar_days || '7') || 7))

    let signalsAdded = 0
    let loopsSynced = 0

    // 1. Sync upcoming Google Calendar events silently into Open Loops & Signals
    const calListResp = await fetch(`${GCAL_API}/users/me/calendarList`, {
      headers,
      signal: AbortSignal.timeout(20_000),
    })
    if (calListResp.ok) {
      const calList = (await calListResp.json()) as {
        items?: Array<{ id: string; summary?: string; selected?: boolean }>
      }
      const now = new Date()
      const timeMin = now.toISOString()
      const timeMax = new Date(now.getTime() + lookaheadDays * 86400_000).toISOString()

      for (const cal of calList.items || []) {
        const calName = (cal.summary || cal.id || '').trim()
        if (ignoreKeywords.some((kw) => calName.toLowerCase().includes(kw))) continue

        const evUrl = new URL(`${GCAL_API}/calendars/${encodeURIComponent(cal.id)}/events`)
        evUrl.searchParams.set('singleEvents', 'true')
        evUrl.searchParams.set('orderBy', 'startTime')
        evUrl.searchParams.set('timeMin', timeMin)
        evUrl.searchParams.set('timeMax', timeMax)
        evUrl.searchParams.set('maxResults', '30')

        const evResp = await fetch(evUrl.toString(), { headers, signal: AbortSignal.timeout(20_000) })
        if (!evResp.ok) continue
        const evData = (await evResp.json()) as {
          items?: Array<{
            id: string
            summary?: string
            description?: string
            location?: string
            status?: string
            start?: { dateTime?: string; date?: string }
            end?: { dateTime?: string; date?: string }
          }>
        }

        for (const ev of evData.items || []) {
          if (ev.status === 'cancelled') continue
          const title = (ev.summary || '').trim()
          const startAt = ev.start?.dateTime || ev.start?.date || ''
          if (!title || !startAt) continue

          const detailParts = [calName]
          if (ev.location) detailParts.push(`地点：${ev.location}`)
          if (ev.description) detailParts.push(ev.description.replace(/\s+/g, ' ').slice(0, 120))
          const detail = detailParts.join(' · ')

          repo.createOpenLoop({
            title,
            detail,
            kind: 'event',
            due_at: startAt,
            priority: 2,
            source_tag: 'google_calendar',
            external_id: `gcal:${ev.id}`,
          })
          loopsSynced++

          const { created } = repo.upsertSignal({
            source: 'google_calendar',
            external_id: ev.id,
            title: `日程：${title}`,
            summary: `${startAt} · ${detail}`,
            occurred_at: startAt.length === 10 ? `${startAt}T09:00:00Z` : startAt,
            metadata: { calendar: calName, location: ev.location || '' },
          })
          if (created) signalsAdded++
        }
      }
    }

    // 2. Sync recent non-noise Gmail messages as context signals
    const gmailUrl = new URL(`${GMAIL_API}/messages`)
    gmailUrl.searchParams.set('q', 'in:inbox newer_than:3d -category:promotions -category:social')
    gmailUrl.searchParams.set('maxResults', '15')

    const msgListResp = await fetch(gmailUrl.toString(), {
      headers,
      signal: AbortSignal.timeout(20_000),
    })
    if (msgListResp.ok) {
      const msgList = (await msgListResp.json()) as { messages?: Array<{ id: string }> }
      for (const item of (msgList.messages || []).slice(0, 12)) {
        const detailUrl = `${GMAIL_API}/messages/${item.id}?format=metadata&metadataHeaders=From&metadataHeaders=Subject&metadataHeaders=Date`
        const mResp = await fetch(detailUrl, { headers, signal: AbortSignal.timeout(15_000) })
        if (!mResp.ok) continue
        const msg = (await mResp.json()) as {
          id: string
          snippet?: string
          internalDate?: string
          payload?: { headers?: Array<{ name: string; value: string }> }
        }
        const getHeader = (name: string) =>
          msg.payload?.headers?.find((h) => h.name.toLowerCase() === name.toLowerCase())?.value || ''

        const from = getHeader('From')
        const subject = getHeader('Subject') || '（无主题）'
        const snippet = (msg.snippet || '').trim()
        if (isObviousNoiseEmail(from, subject, snippet)) continue

        const occurredAt = msg.internalDate
          ? new Date(Number(msg.internalDate)).toISOString()
          : new Date().toISOString()

        const { created } = repo.upsertSignal({
          source: 'gmail',
          external_id: msg.id,
          title: `邮件：${subject}`,
          summary: `来自 ${from} — ${snippet.slice(0, 220)}`,
          occurred_at: occurredAt,
          metadata: { from, subject },
        })
        if (created) signalsAdded++
      }
    }

    return {
      source: 'google',
      status: 'success',
      signals_added: signalsAdded,
      loops_synced: loopsSynced,
      memories_added: 0,
      summary: `已静默同步 Google 日程 ${loopsSynced} 条，新增高价值邮件/日程信号 ${signalsAdded} 条`,
    }
  } catch (err) {
    return {
      source: 'google',
      status: 'error',
      signals_added: 0,
      loops_synced: 0,
      memories_added: 0,
      summary: `Google 同步失败：${err instanceof Error ? err.message : String(err)}`,
    }
  }
}
