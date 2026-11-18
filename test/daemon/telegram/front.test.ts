import { afterEach, describe, expect, test } from 'bun:test'
import { SessionRegistry } from '../../../src/daemon/registry'
import { TelegramFront } from '../../../src/daemon/telegram/front'
import { TelegramError, type BotApi } from '../../../src/daemon/telegram/api'
import type { SessionEvent } from '../../../src/protocol/messages'

const CHAT = 1000
const info = { sessionId: 's1', title: 'jange', cwd: '/p/jange', model: 'a/opus', thinking: 'high' }

let calls: { method: string; params: Record<string, unknown> }[]
let menuTarget: string | null
let now: number
let summarize: (text: string) => Promise<string>
let onApiCall: (method: string, params: Record<string, unknown>) => void

function setup(app: string | null = 'https://x/', apiCall: (method: string, params: Record<string, unknown>) => void = () => {}) {
  calls = []
  menuTarget = null
  now = 100_000
  summarize = async () => 'One-line summary'
  onApiCall = apiCall
  let nextMessageId = 500
  const api = {
    call: async (method: string, params: Record<string, unknown> = {}) => {
      calls.push({ method, params })
      onApiCall(method, params)
      if (method === 'sendMessage') return { message_id: nextMessageId++ }
      return true
    },
  } as unknown as BotApi
  const registry = new SessionRegistry(() => now)
  const front = new TelegramFront({
    api,
    registry,
    chatId: CHAT,
    summarize: text => summarize(text),
    appUrl: () => app,
    setMenuTarget: id => { menuTarget = id },
    now: () => now,
    log: () => {},
  })
  return { front, registry }
}

const message = (text: string, from = CHAT) => ({
  update_id: 1,
  message: { message_id: 9, from: { id: from }, chat: { id: from, type: 'private' as const }, text },
})
const sent = (method = 'sendMessage') => calls.filter(c => c.method === method)
const lastCall = (method = 'sendMessage') => sent(method).at(-1)!
const noForumCalls = () => {
  expect(calls.some(c => c.method === 'createForumTopic')).toBe(false)
  expect(calls.every(c => !('message_thread_id' in c.params))).toBe(true)
}
const keyboard = (params: Record<string, unknown>) =>
  (params.reply_markup as { inline_keyboard: { text: string; callback_data?: string; web_app?: { url: string } }[][] }).inline_keyboard

afterEach(noForumCalls)

describe('Telegram pager cards', () => {
  test('turn_done summarizes, stores summary, and deep-links to the Mini App', async () => {
    const { front, registry } = setup()
    const rec = registry.connect(info)
    rec.lastTurnText = 'The agent reply'
    let summarized = ''
    summarize = async text => { summarized = text; return 'Fixed the header.' }
    await front.sessionEvent(rec, { kind: 'turn_done', summary: 'event summary', fullText: '', costUsd: 0.38, durationMs: 252_000 })

    const params = lastCall().params
    expect(summarized).toBe('The agent reply')
    expect(registry.get('s1')?.lastSummary).toBe('Fixed the header.')
    expect(params.text).toBe('✅ <b>jange</b> finished · 4m12s · $0.38\nFixed the header.')
    expect(params.disable_notification).toBe(false)
    expect(keyboard(params)[0]![0]!.web_app?.url).toBe('https://x/?s=s1')
  })

  test('finished card is silent only when the session was recently viewed', async () => {
    const { front, registry } = setup()
    const rec = registry.connect(info)
    rec.viewedAt = now - 10_000
    await front.sessionEvent(rec, { kind: 'turn_done', summary: 'done', fullText: '', costUsd: 0, durationMs: 0 })
    expect(lastCall().params.disable_notification).toBe(true)

    calls = []
    rec.viewedAt = 0
    await front.sessionEvent(rec, { kind: 'turn_done', summary: 'done', fullText: '', costUsd: 0, durationMs: 0 })
    expect(lastCall().params.disable_notification).toBe(false)
  })

  test('a finished compaction sends a card with the result and how long it took; a failure is loud', async () => {
    const { front, registry } = setup()
    const rec = registry.connect(info)
    const start = { kind: 'compaction', phase: 'start' } as const
    registry.applyEvent('s1', start)
    await front.sessionEvent(rec, start)
    expect(calls).toEqual([])
    now += 95_000
    const end = { kind: 'compaction', phase: 'end', tokensBefore: 189_000, tokensAfter: 40_000 } as const
    registry.applyEvent('s1', end)
    await front.sessionEvent(rec, end)
    expect(lastCall().params).toMatchObject({ text: '🗜 <b>jange</b>\nCompaction done · 1m35s · 189K → 40K', disable_notification: false })
    const failed = { kind: 'compaction', phase: 'end', error: 'Already compacted' } as const
    rec.viewedAt = now
    registry.applyEvent('s1', failed)
    await front.sessionEvent(rec, failed)
    expect(lastCall().params).toMatchObject({ text: '🔴 <b>jange</b>\nCompaction failed: Already compacted', disable_notification: false })
  })

  test('ignores activity events and non-stale connect/offline events', async () => {
    const { front, registry } = setup()
    const rec = registry.connect(info)
    await front.sessionConnected(rec)
    const events: SessionEvent[] = [
      { kind: 'tool_start', toolCallId: 't', toolName: 'bash', summary: 'ls', detail: 'ls' },
      { kind: 'run_start', at: 0 },
      { kind: 'usage', usage: { costUsd: 0, contextPercent: null } },
      { kind: 'history', reason: 'remote_on', items: [] },
      { kind: 'compaction', phase: 'start' },
      { kind: 'todos', phases: [] },
    ]
    for (const event of events) await front.sessionEvent(rec, event)
    await front.sessionOffline(rec)
    expect(calls).toEqual([])
  })

  test('stale sessions get one silent restart card on /remote on, none on reconnects', async () => {
    const { front, registry } = setup()
    const rec = registry.connect(info)
    rec.stale = true
    await front.sessionConnected(rec)
    await front.sessionEvent(rec, { kind: 'history', reason: 'reconnect', items: [] })
    expect(calls).toEqual([])
    await front.sessionEvent(rec, { kind: 'history', reason: 'remote_on', items: [] })
    expect(calls).toHaveLength(1)
    expect(lastCall().params).toMatchObject({
      text: '⚠️ <b>jange</b> runs older remote-omp code. On the Mac: <code>omp -r</code>, then <code>/remote on</code>',
      parse_mode: 'HTML',
      disable_notification: true,
    })
  })

  test('ask cards are loud and settling edits the card without buttons', async () => {
    const { front, registry } = setup()
    const rec = registry.connect(info)
    const req = registry.addRequest('s1', 'q1', { kind: 'ask', html: '<form><label>Name <input name="n"></label></form>' })!
    await front.request(rec, req)
    const sentParams = lastCall().params
    expect(sentParams.text).toBe('🟡 <b>jange</b> needs you\nName')
    expect(sentParams.disable_notification).toBe(false)

    await front.requestSettled(rec, 'q1', 'remote')
    expect(lastCall('editMessageText').params.text).toEndWith('✔ answered from phone')
    expect(lastCall('editMessageText').params.reply_markup).toEqual({ inline_keyboard: [] })
  })

  test('approval cards name the tool and settle with the correct result', async () => {
    const { front, registry } = setup()
    const rec = registry.connect(info)
    const waiting = { kind: 'approval_waiting' as const, toolCallId: 'tool-1', toolName: 'bash' }
    await front.sessionEvent(rec, waiting)
    expect(lastCall().params.text).toBe('🟡 <b>jange</b> needs you\nApprove bash on the Mac')
    expect(lastCall().params.disable_notification).toBe(false)

    await front.sessionEvent(rec, { kind: 'approval_resolved', toolCallId: 'tool-1', approved: true })
    expect(lastCall('editMessageText').params.text).toEndWith('✔ approved on Mac')
    expect(lastCall('editMessageText').params.reply_markup).toEqual({ inline_keyboard: [] })
  })

  test('errors are redacted and limited to 200 body characters', async () => {
    const { front, registry } = setup()
    const rec = registry.connect(info)
    await front.sessionEvent(rec, { kind: 'error', message: `API_KEY=abcdef123 ${'x'.repeat(500)}` })
    const params = lastCall().params
    const text = String(params.text)
    expect(text).toStartWith('🔴 <b>jange</b> error\n')
    expect(text.split('\n')[1]!.length).toBeLessThanOrEqual(200)
    expect(text).not.toContain('abcdef123')
    expect(params.disable_notification).toBe(false)
  })

  test('settled plan cards and offline reconnects expire pending cards', async () => {
    const { front, registry } = setup()
    const rec = registry.connect(info)
    const req = registry.addRequest('s1', 'p1', {
      kind: 'plan', reviewId: 'r', title: 'Ship it', planContent: '# Plan', choices: [{ id: 'execute', label: 'Execute' }],
    })!
    await front.request(rec, req)
    expect(lastCall().params.text).toBe('🟡 <b>jange</b> needs you\nReview plan: Ship it')
    await front.sessionConnected(rec)
    expect(lastCall('editMessageText').params.text).toEndWith('⚫ expired')
    expect(lastCall('editMessageText').params.reply_markup).toEqual({ inline_keyboard: [] })
  })

  test('HTML parse failures fall back to readable plain text', async () => {
    let rejected = false
    const { front, registry } = setup('https://x/', (method, params) => {
      if (method === 'sendMessage' && params.parse_mode === 'HTML' && !rejected) {
        rejected = true
        throw new TelegramError('sendMessage', 400, "Bad Request: can't parse entities")
      }
    })
    await front.sessionEvent(registry.connect(info), { kind: 'error', message: 'Broken <payload>' })
    expect(rejected).toBe(true)
    expect(lastCall().params.parse_mode).toBeUndefined()
    expect(String(lastCall().params.text)).toContain('jange error')
  })
})

describe('incoming Telegram messages', () => {
  test('start, sessions, and ordinary text all list sessions with Open buttons', async () => {
    const { front, registry } = setup()
    registry.connect(info)
    await front.handleUpdate(message('/start'))
    await front.handleUpdate(message('/sessions'))
    await front.handleUpdate(message('hi'))
    expect(sent()).toHaveLength(3)
    expect(String(lastCall().params.text)).toContain('jange')
    expect(keyboard(lastCall().params)[0]![0]!.web_app?.url).toBe('https://x/?s=s1')
  })

  test('messages from other users are ignored', async () => {
    const { front, registry } = setup()
    registry.connect(info)
    await front.handleUpdate(message('hi', 999))
    expect(calls).toEqual([])
  })

  test('callback Open falls back to the menu target when the tunnel is unavailable', async () => {
    const { front, registry } = setup(null)
    registry.connect(info)
    await front.handleUpdate(message('hi'))
    const open = keyboard(lastCall().params)[0]![0]!
    expect(open.callback_data).toBeDefined()
    await front.handleUpdate({ update_id: 2, callback_query: { id: 'cq', from: { id: CHAT }, data: open.callback_data } })
    expect(menuTarget).toBe('s1')
    expect(lastCall('answerCallbackQuery').params.text).toBe('Tap the menu button to open it.')
  })

  test('Open buttons are limited to eight connected sessions', async () => {
    const { front, registry } = setup()
    for (let i = 0; i < 10; i++) registry.connect({ ...info, sessionId: `s${i}`, title: `session ${i}` })
    await front.handleUpdate(message('/sessions'))
    expect(keyboard(lastCall().params).flat()).toHaveLength(8)
  })
})
