export interface Transcript {
  text: string
}

export interface Transcriber {
  transcribe(audio: Uint8Array<ArrayBuffer>, mime: string): Promise<Transcript>
}

/** File extension for the upload's name: iPhone records audio/mp4 (AAC), Chrome audio/webm (Opus). */
export function audioExtension(mime: string): string {
  const type = mime.split(';')[0]!.trim().toLowerCase()
  return { 'audio/mp4': 'm4a', 'audio/x-m4a': 'm4a', 'audio/aac': 'aac', 'audio/webm': 'webm', 'audio/ogg': 'ogg', 'audio/wav': 'wav', 'audio/mpeg': 'mp3' }[type] ?? 'bin'
}

/** Runs `omp token openai-codex [--force-refresh]` and returns the access token. */
export type TokenSource = (forceRefresh: boolean) => Promise<string>

/** Not a public OpenAI API: the dictation endpoint ChatGPT and Codex Desktop use, paid for by the ChatGPT plan. */
const TRANSCRIBE_URL = 'https://chatgpt.com/backend-api/transcribe'

export function ompTokenSource(ompBin: string): TokenSource {
  return async forceRefresh => {
    const proc = Bun.spawn([ompBin, 'token', 'openai-codex', ...forceRefresh ? ['--force-refresh'] : []], { stdout: 'pipe', stderr: 'pipe', stdin: 'ignore' })
    const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()])
    if ((await proc.exited) !== 0) throw new Error(`no Codex login in OMP (${err.trim().split('\n').at(-1) || `omp token exited ${proc.exitCode}`}); run: omp login openai-codex`)
    return out.trim()
  }
}

/** The ChatGPT account the token belongs to, from its JWT claims; the endpoint wants it as a header. */
function claimsOf(token: string): { account?: string; expiresAt: number } {
  try {
    const claims = JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8')) as { exp?: number; 'https://api.openai.com/auth'?: { chatgpt_account_id?: string } }
    return { account: claims['https://api.openai.com/auth']?.chatgpt_account_id, expiresAt: (claims.exp ?? 0) * 1000 }
  } catch {
    return { expiresAt: 0 }
  }
}

/**
 * Speech-to-text through the Codex (ChatGPT) subscription OMP is logged in with: OMP owns the login and refreshes
 * it, so this only borrows the current token. One round trip, about a second for a sentence, English and Persian.
 */
export class CodexTranscriber implements Transcriber {
  private token: { value: string; account?: string; expiresAt: number } | null = null

  constructor(private readonly o: { token: TokenSource; fetch?: typeof fetch; timeoutMs?: number; now?: () => number; log?: (line: string) => void }) {}

  async transcribe(audio: Uint8Array<ArrayBuffer>, mime: string): Promise<Transcript> {
    const started = performance.now()
    const log = (what: string) => this.o.log?.(`stt ${audio.byteLength} B ${mime || '?'}: ${what} in ${Math.round(performance.now() - started)} ms`)
    try {
      let res = await this.post(audio, mime, await this.currentToken(false))
      // A token revoked or refreshed elsewhere: one forced refresh, then give up.
      if (res.status === 401) res = await this.post(audio, mime, await this.currentToken(true))
      const body = await res.text()
      if (!res.ok) throw new Error(`ChatGPT answered ${res.status}${res.status === 403 ? ' (this plan or client was refused)' : ''}: ${body.replace(/\s+/g, ' ').slice(0, 160)}`)
      const text = (JSON.parse(body) as { text?: unknown }).text
      if (typeof text !== 'string') throw new Error('ChatGPT sent no text back')
      log(`${text.length} chars`)
      return { text: text.trim() }
    } catch (err) {
      log(`failed (${err instanceof Error ? err.message : String(err)})`)
      throw err
    }
  }

  private async currentToken(forceRefresh: boolean): Promise<{ value: string; account?: string }> {
    const now = (this.o.now ?? Date.now)()
    if (!forceRefresh && this.token && this.token.expiresAt - 60_000 > now) return this.token
    const value = await this.o.token(forceRefresh)
    this.token = { value, ...claimsOf(value) }
    return this.token
  }

  private post(audio: Uint8Array<ArrayBuffer>, mime: string, token: { value: string; account?: string }): Promise<Response> {
    const form = new FormData()
    const type = mime || 'audio/mp4'
    form.append('file', new File([audio], `dictation.${audioExtension(type)}`, { type }))
    return (this.o.fetch ?? fetch)(TRANSCRIBE_URL, {
      method: 'POST',
      body: form,
      // Never carry the token anywhere else.
      redirect: 'manual',
      signal: AbortSignal.timeout(this.o.timeoutMs ?? 60_000),
      headers: {
        authorization: `Bearer ${token.value}`,
        ...token.account ? { 'chatgpt-account-id': token.account } : {},
        originator: 'Codex Desktop',
      },
    })
  }
}
