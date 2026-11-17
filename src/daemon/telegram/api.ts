export class TelegramError extends Error {
  constructor(
    readonly method: string,
    readonly code: number,
    readonly description: string,
  ) {
    super(`${method}: ${code} ${description}`)
  }
}

export interface BotApiOptions {
  token: string
  baseUrl?: string
  fetch?: typeof fetch
  sleep?: (ms: number) => Promise<void>
  maxRetries?: number
}

interface TgResponse<T> {
  ok: boolean
  result?: T
  error_code?: number
  description?: string
  parameters?: { retry_after?: number }
}

export class BotApi {
  constructor(private readonly o: BotApiOptions) {}

  async call<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    const doFetch = this.o.fetch ?? fetch
    const sleep = this.o.sleep ?? ((ms: number) => Bun.sleep(ms))
    const base = this.o.baseUrl ?? 'https://api.telegram.org'
    const timeoutMs = method === 'getUpdates' ? 70_000 : 15_000
    for (let attempt = 0; ; attempt++) {
      const res = await doFetch(`${base}/bot${this.o.token}/${method}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(params),
        signal: AbortSignal.timeout(timeoutMs),
      })
      const body = (await res.json()) as TgResponse<T>
      if (body.ok) return body.result as T
      const retryAfter = body.parameters?.retry_after
      if (body.error_code === 429 && retryAfter !== undefined && attempt < (this.o.maxRetries ?? 3)) {
        await sleep(retryAfter * 1000)
        continue
      }
      throw new TelegramError(method, body.error_code ?? res.status, body.description ?? 'unknown error')
    }
  }
}
