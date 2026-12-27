import type { ProviderPreset } from '../shared/types'
import type { Repository } from './repository'

export const PROVIDER_PRESETS: ProviderPreset[] = [
  {
    id: 'openai',
    label: 'OpenAI',
    base_url: 'https://api.openai.com/v1',
    default_chat_model: 'gpt-4o',
    default_fast_model: 'gpt-4o-mini',
    requires_key: true,
  },
  {
    id: 'gemini',
    label: 'Google Gemini',
    base_url: 'https://generativelanguage.googleapis.com/v1beta/openai',
    default_chat_model: 'gemini-2.5-flash',
    default_fast_model: 'gemini-2.5-flash-lite',
    requires_key: true,
  },
  {
    id: 'deepseek',
    label: 'DeepSeek',
    base_url: 'https://api.deepseek.com/v1',
    default_chat_model: 'deepseek-chat',
    default_fast_model: 'deepseek-chat',
    requires_key: true,
  },
  {
    id: 'openrouter',
    label: 'OpenRouter (Claude / GPT / Gemini)',
    base_url: 'https://openrouter.ai/api/v1',
    default_chat_model: 'anthropic/claude-sonnet-4',
    default_fast_model: 'google/gemini-2.5-flash-lite',
    requires_key: true,
  },
  {
    id: 'ollama',
    label: 'Ollama (本地隐私模型)',
    base_url: 'http://localhost:11434/v1',
    default_chat_model: 'qwen2.5:14b',
    default_fast_model: 'qwen2.5:7b',
    requires_key: false,
  },
  {
    id: 'custom',
    label: '自定义 OpenAI 兼容端点',
    base_url: '',
    default_chat_model: '',
    default_fast_model: '',
    requires_key: true,
  },
]

export class LLMError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'LLMError'
  }
}

export class LLMConfigError extends LLMError {
  constructor(message: string) {
    super(message)
    this.name = 'LLMConfigError'
  }
}

export interface ChatTurnMessage {
  role: 'system' | 'user' | 'assistant'
  content: string
}

export interface LLMClientLike {
  isConfigured(): boolean
  chatComplete(opts: {
    messages: ChatTurnMessage[]
    role?: 'chat' | 'fast'
    model?: string
    temperature?: number
    maxTokens?: number
    jsonMode?: boolean
  }): Promise<{ text: string; model: string }>
  chatStream(opts: {
    messages: ChatTurnMessage[]
    role?: 'chat' | 'fast'
    model?: string
    temperature?: number
    onToken: (delta: string, model: string) => void
  }): Promise<{ text: string; model: string }>
  testConnection(): Promise<{ ok: boolean; model: string; latency_ms: number; reply_preview: string }>
}

const RETRYABLE_STATUS = new Set([408, 429, 500, 502, 503, 504])
const BACKOFF_MS = [1500, 3500]

export function extractJsonObject(raw: string): Record<string, unknown> {
  const trimmed = (raw || '').trim()
  if (!trimmed) return {}
  let candidate = trimmed
  const fence = trimmed.match(/```(?:json)?\s*(\{[\s\S]*?\})\s*```/)
  if (fence) {
    candidate = fence[1].trim()
  } else {
    const start = trimmed.indexOf('{')
    const end = trimmed.lastIndexOf('}')
    if (start !== -1 && end > start) {
      candidate = trimmed.slice(start, end + 1)
    }
  }
  try {
    const parsed = JSON.parse(candidate)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {}
  } catch {
    return {}
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export class LLMClient implements LLMClientLike {
  constructor(private readonly repo: Repository) {}

  private resolveConfig(role: 'chat' | 'fast' = 'chat', modelOverride?: string) {
    const s = this.repo.getAllSettings()
    const baseUrl = (s.llm_base_url || 'https://api.openai.com/v1').trim().replace(/\/+$/, '')
    const apiKey = (s.llm_api_key || '').trim()
    const preset = (s.llm_provider_preset || 'openai').trim().toLowerCase()
    const chatModel = (s.llm_chat_model || 'gpt-4o-mini').trim()
    const fastModel = (s.llm_fast_model || chatModel).trim()
    const fallbackModel = (s.llm_fallback_model || '').trim()

    const isLocal =
      preset === 'ollama' ||
      baseUrl.includes('localhost') ||
      baseUrl.includes('127.0.0.1')

    if (!apiKey && !isLocal) {
      throw new LLMConfigError('尚未配置 LLM API Key，请前往「设置」页填入 OpenAI / Gemini / DeepSeek / OpenRouter 密钥或选择本地 Ollama。')
    }

    const primary = (modelOverride || (role === 'fast' ? fastModel : chatModel)).trim()
    if (!primary) {
      throw new LLMConfigError('尚未配置模型名称，请前往「设置」页填写。')
    }

    const models = [primary]
    if (fallbackModel && !models.includes(fallbackModel)) {
      models.push(fallbackModel)
    }

    const headers: Record<string, string> = { 'Content-Type': 'application/json' }
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`
    else if (isLocal) headers.Authorization = 'Bearer ollama'

    return {
      endpoint: `${baseUrl}/chat/completions`,
      headers,
      models,
    }
  }

  isConfigured(): boolean {
    try {
      this.resolveConfig('chat')
      return true
    } catch {
      return false
    }
  }

  async chatComplete(opts: {
    messages: ChatTurnMessage[]
    role?: 'chat' | 'fast'
    model?: string
    temperature?: number
    maxTokens?: number
    jsonMode?: boolean
  }): Promise<{ text: string; model: string }> {
    const cfg = this.resolveConfig(opts.role ?? 'chat', opts.model)
    let lastError: unknown = null

    for (const targetModel of cfg.models) {
      const payload: Record<string, unknown> = {
        model: targetModel,
        messages: opts.messages,
        temperature: opts.temperature ?? 0.35,
        stream: false,
      }
      if (opts.maxTokens) payload.max_tokens = opts.maxTokens
      if (opts.jsonMode) payload.response_format = { type: 'json_object' }

      for (let attempt = 0; attempt <= BACKOFF_MS.length; attempt++) {
        try {
          let resp = await fetch(cfg.endpoint, {
            method: 'POST',
            headers: cfg.headers,
            body: JSON.stringify(payload),
            signal: AbortSignal.timeout(90_000),
          })

          if (resp.status === 400 && opts.jsonMode) {
            const errTxt = await resp.text()
            if (errTxt.toLowerCase().includes('response_format')) {
              delete payload.response_format
              resp = await fetch(cfg.endpoint, {
                method: 'POST',
                headers: cfg.headers,
                body: JSON.stringify(payload),
                signal: AbortSignal.timeout(90_000),
              })
            } else {
              throw new LLMError(`HTTP 400: ${errTxt.slice(0, 260)}`)
            }
          }

          if (RETRYABLE_STATUS.has(resp.status)) {
            const txt = await resp.text()
            throw new LLMError(`HTTP ${resp.status}: ${txt.slice(0, 240)}`)
          }
          if (!resp.ok) {
            const txt = await resp.text()
            throw new LLMError(`HTTP ${resp.status}: ${txt.slice(0, 280)}`)
          }

          const data = (await resp.json()) as {
            choices?: Array<{ message?: { content?: string } }>
          }
          const content = data.choices?.[0]?.message?.content || ''
          return { text: content.trim(), model: targetModel }
        } catch (err) {
          lastError = err
          const msg = err instanceof Error ? err.message : String(err)
          const retryable =
            msg.includes('timeout') ||
            msg.includes('fetch failed') ||
            Array.from(RETRYABLE_STATUS).some((c) => msg.includes(`HTTP ${c}`))
          if (retryable && attempt < BACKOFF_MS.length) {
            await sleep(BACKOFF_MS[attempt])
            continue
          }
          break
        }
      }
    }

    throw new LLMError(`所有模型请求均失败：${lastError instanceof Error ? lastError.message : String(lastError)}`)
  }

  async chatStream(opts: {
    messages: ChatTurnMessage[]
    role?: 'chat' | 'fast'
    model?: string
    temperature?: number
    onToken: (delta: string, model: string) => void
  }): Promise<{ text: string; model: string }> {
    const cfg = this.resolveConfig(opts.role ?? 'chat', opts.model)
    let lastError: unknown = null

    for (const targetModel of cfg.models) {
      const payload = {
        model: targetModel,
        messages: opts.messages,
        temperature: opts.temperature ?? 0.65,
        stream: true,
      }
      try {
        const resp = await fetch(cfg.endpoint, {
          method: 'POST',
          headers: cfg.headers,
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(90_000),
        })
        if (!resp.ok || !resp.body) {
          const txt = await resp.text()
          throw new LLMError(`HTTP ${resp.status}: ${txt.slice(0, 260)}`)
        }

        const reader = resp.body.getReader()
        const decoder = new TextDecoder('utf-8')
        let buffer = ''
        let fullText = ''

        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          buffer += decoder.decode(value, { stream: true })
          const lines = buffer.split('\n')
          buffer = lines.pop() || ''

          for (const rawLine of lines) {
            const line = rawLine.trim()
            if (!line || !line.startsWith('data:')) continue
            const dataStr = line.slice(5).trim()
            if (dataStr === '[DONE]') break
            try {
              const parsed = JSON.parse(dataStr) as {
                choices?: Array<{ delta?: { content?: string } }>
              }
              const delta = parsed.choices?.[0]?.delta?.content
              if (delta) {
                fullText += delta
                opts.onToken(delta, targetModel)
              }
            } catch {
              // ignore partial/keepalive JSON
            }
          }
        }

        if (fullText.trim()) {
          return { text: fullText.trim(), model: targetModel }
        }
      } catch (err) {
        lastError = err
        continue
      }
    }

    // Fallback to non-streaming completion
    const fallback = await this.chatComplete({
      messages: opts.messages,
      role: opts.role,
      model: opts.model,
      temperature: opts.temperature,
    })
    if (fallback.text) {
      opts.onToken(fallback.text, fallback.model)
      return fallback
    }
    throw new LLMError(`流式输出失败：${lastError instanceof Error ? lastError.message : String(lastError)}`)
  }

  async testConnection(): Promise<{
    ok: boolean
    model: string
    latency_ms: number
    reply_preview: string
  }> {
    const start = Date.now()
    const res = await this.chatComplete({
      messages: [{ role: 'user', content: 'Reply with exactly: OK' }],
      role: 'chat',
      temperature: 0,
      maxTokens: 16,
    })
    return {
      ok: true,
      model: res.model,
      latency_ms: Date.now() - start,
      reply_preview: res.text.slice(0, 60),
    }
  }
}
