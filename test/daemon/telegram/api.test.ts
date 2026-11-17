import { expect, test } from 'bun:test'
import { BotApi, TelegramError } from '../../../src/daemon/telegram/api'

function fakeFetch(responses: unknown[]) {
  const calls: { url: string; body: unknown }[] = []
  const f = (async (url: string, init: RequestInit) => {
    calls.push({ url, body: JSON.parse(String(init.body)) })
    return new Response(JSON.stringify(responses.shift()))
  }) as unknown as typeof fetch
  return { f, calls }
}

test('posts JSON to the method URL and returns result', async () => {
  const { f, calls } = fakeFetch([{ ok: true, result: { message_id: 5 } }])
  const api = new BotApi({ token: 'T', baseUrl: 'http://x', fetch: f })
  expect(await api.call('sendMessage', { chat_id: 1, text: 'hi' })).toEqual({ message_id: 5 })
  expect(calls).toEqual([{ url: 'http://x/botT/sendMessage', body: { chat_id: 1, text: 'hi' } }])
})

test('honors 429 retry_after then succeeds', async () => {
  const { f, calls } = fakeFetch([
    { ok: false, error_code: 429, description: 'Too Many Requests', parameters: { retry_after: 2 } },
    { ok: true, result: true },
  ])
  const slept: number[] = []
  const api = new BotApi({ token: 'T', baseUrl: 'http://x', fetch: f, sleep: async ms => { slept.push(ms) } })
  expect(await api.call('editMessageText', {})).toBe(true)
  expect(slept).toEqual([2000])
  expect(calls).toHaveLength(2)
})

test('throws TelegramError on other failures', async () => {
  const { f } = fakeFetch([{ ok: false, error_code: 400, description: 'Bad Request: chat not found' }])
  const api = new BotApi({ token: 'T', baseUrl: 'http://x', fetch: f })
  const err = await api.call('sendMessage', {}).catch(e => e)
  expect(err).toBeInstanceOf(TelegramError)
  if (!(err instanceof TelegramError)) throw err
  expect(err.code).toBe(400)
  expect(err.description).toBe('Bad Request: chat not found')
})
