import { describe, expect, test } from 'bun:test'
import { CodexTranscriber } from '../../src/daemon/stt'

/** A JWT-shaped token carrying the ChatGPT account claim and expiry the endpoint needs. */
const jwt = (account: string, exp: number) =>
  `h.${Buffer.from(JSON.stringify({ exp, 'https://api.openai.com/auth': { chatgpt_account_id: account } })).toString('base64url')}.s`

type Sent = { url: string; auth: string | null; account: string | null; redirect?: string; file: File }

function fakeChatGPT(statuses: number[], text = 'سلام deploy it') {
  const sent: Sent[] = []
  const fetch = (async (url: string, init: RequestInit) => {
    const headers = new Headers(init.headers)
    sent.push({ url, auth: headers.get('authorization'), account: headers.get('chatgpt-account-id'), redirect: init.redirect, file: (init.body as FormData).get('file') as File })
    const status = statuses.shift() ?? 200
    return new Response(status === 200 ? JSON.stringify({ text: ` ${text} `, asset_ttl: '30d' }) : 'denied', { status })
  }) as unknown as typeof globalThis.fetch
  return { sent, fetch }
}

describe('Codex (ChatGPT) transcription', () => {
  test('posts the recording as a file with OMP\'s Codex token and account, never following redirects', async () => {
    const chat = fakeChatGPT([200])
    const t = new CodexTranscriber({ token: async () => jwt('acct-1', 2_000_000), fetch: chat.fetch, now: () => 1_000_000 })
    expect(await t.transcribe(new Uint8Array([1, 2]), 'audio/mp4')).toEqual({ text: 'سلام deploy it' })
    const [req] = chat.sent
    expect(req!.url).toBe('https://chatgpt.com/backend-api/transcribe')
    expect(req!.auth).toBe(`Bearer ${jwt('acct-1', 2_000_000)}`)
    expect(req!.account).toBe('acct-1')
    expect(req!.redirect).toBe('manual')
    expect(req!.file.name).toBe('dictation.m4a')
    expect(req!.file.type).toBe('audio/mp4')
    expect([...new Uint8Array(await req!.file.arrayBuffer())]).toEqual([1, 2])
  })

  test('reuses the token until it nears expiry, and forces one refresh when ChatGPT says 401', async () => {
    const asked: boolean[] = []
    let now = 1_000_000
    const chat = fakeChatGPT([200, 200, 401, 200])
    const t = new CodexTranscriber({ token: async force => { asked.push(force); return jwt('a', 1_200) }, fetch: chat.fetch, now: () => now })
    await t.transcribe(new Uint8Array([1]), 'audio/webm')
    await t.transcribe(new Uint8Array([1]), 'audio/webm')
    expect(asked).toEqual([false])
    now = 1_150_000 // within a minute of expiry
    await t.transcribe(new Uint8Array([1]), 'audio/webm')
    expect(asked).toEqual([false, false, true])
    expect(chat.sent).toHaveLength(4)
  })

  test('a refusal comes back as a readable error', async () => {
    const chat = fakeChatGPT([403])
    const t = new CodexTranscriber({ token: async () => jwt('a', 9e9), fetch: chat.fetch })
    await expect(t.transcribe(new Uint8Array([1]), 'audio/mp4')).rejects.toThrow('ChatGPT answered 403 (this plan or client was refused): denied')
  })
})
