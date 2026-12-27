import type { AppSettings } from '../shared/types'

export const SECRET_KEYS = new Set([
  'llm_api_key',
  'google_client_secret',
  'google_refresh_token',
  'github_token',
])

export const EDITABLE_KEYS = new Set([
  'companion_name',
  'companion_persona',
  'user_name',
  'timezone',
  'llm_provider_preset',
  'llm_base_url',
  'llm_api_key',
  'llm_chat_model',
  'llm_fast_model',
  'llm_fallback_model',
  'quiet_hours_start',
  'quiet_hours_end',
  'proactive_mode',
  'proactive_interval_minutes',
  'proactive_cooldown_hours',
  'consolidation_hour',
  'sync_interval_minutes',
  'global_shortcut',
  'launch_at_login',
  'native_notifications',
  'webhook_url',
  'theme',
  'google_enabled',
  'google_client_id',
  'google_client_secret',
  'google_calendar_days',
  'google_ignore_calendars',
  'git_enabled',
  'git_local_paths',
  'github_username',
  'github_token',
  'github_repos',
])

export function maskSecret(val: string | undefined): string {
  const clean = (val || '').trim()
  if (!clean) return ''
  if (clean.length <= 8) return '*'.repeat(clean.length)
  return `${clean.slice(0, 4)}...${clean.slice(-4)}`
}

export function sanitizeSettings(raw: Record<string, string>): AppSettings {
  return {
    companion_name: raw.companion_name || 'Nora',
    companion_persona: raw.companion_persona || '',
    user_name: raw.user_name || '',
    timezone: raw.timezone || 'Asia/Shanghai',
    llm_provider_preset: raw.llm_provider_preset || 'openai',
    llm_base_url: raw.llm_base_url || 'https://api.openai.com/v1',
    llm_api_key_configured: Boolean((raw.llm_api_key || '').trim()),
    llm_api_key_masked: maskSecret(raw.llm_api_key),
    llm_chat_model: raw.llm_chat_model || 'gpt-4o-mini',
    llm_fast_model: raw.llm_fast_model || 'gpt-4o-mini',
    llm_fallback_model: raw.llm_fallback_model || '',
    quiet_hours_start: raw.quiet_hours_start || '23:00',
    quiet_hours_end: raw.quiet_hours_end || '08:30',
    proactive_mode: (raw.proactive_mode as AppSettings['proactive_mode']) || 'balanced',
    proactive_interval_minutes: raw.proactive_interval_minutes || '120',
    proactive_cooldown_hours: raw.proactive_cooldown_hours || '6',
    consolidation_hour: raw.consolidation_hour || '23',
    sync_interval_minutes: raw.sync_interval_minutes || '30',
    global_shortcut: raw.global_shortcut || 'CommandOrControl+Shift+Space',
    launch_at_login: raw.launch_at_login || 'false',
    native_notifications: raw.native_notifications || 'true',
    webhook_url: raw.webhook_url || '',
    theme: raw.theme === 'dark' ? 'dark' : 'light',
    google_enabled: raw.google_enabled || 'false',
    google_client_id: raw.google_client_id || '',
    google_client_secret_configured: Boolean((raw.google_client_secret || '').trim()),
    google_client_secret_masked: maskSecret(raw.google_client_secret),
    google_connected: Boolean((raw.google_refresh_token || '').trim()),
    google_account_email: raw.google_account_email || '',
    google_calendar_days: raw.google_calendar_days || '7',
    google_ignore_calendars: raw.google_ignore_calendars || '',
    git_enabled: raw.git_enabled || 'true',
    git_local_paths: raw.git_local_paths || '[]',
    github_username: raw.github_username || '',
    github_token_configured: Boolean((raw.github_token || '').trim()),
    github_token_masked: maskSecret(raw.github_token),
    github_repos: raw.github_repos || '',
  }
}
