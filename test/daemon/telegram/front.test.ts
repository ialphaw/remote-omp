import { describe, expect, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Hub } from '../../../src/daemon/hub'
import { Conn } from '../../../src/daemon/socketServer'
import { SessionRegistry } from '../../../src/daemon/registry'
import { TelegramFront } from '../../../src/daemon/telegram/front'
import { TelegramError, type BotApi } from '../../../src/daemon/telegram/api'
import { EditThrottle, type Timers } from '../../../src/daemon/throttle'
import { TopicStore } from '../../../src/daemon/topics'
import type { Ack, Command } from '../../../src/protocol/messages'

const CHAT = 1000
const info = { sessionId: 's1', title: 'jange', cwd: '/p/jange', model: 'a/opus', thinking: 'high' }
const immediate: Timers = { setTimeout: fn => { fn(); return 0 }, clearTimeout: () => {} }

let calls: { method: string; params: Record<string, unknown> }[]
let commands: [string, Command][]
let ackFor: (c: Command) => Ack
let menuTarget: string | null
let nextMessageId: number

function setup(onCall: (method: string) => void = () => {}) {
  calls = []
  commands = []
  menuTarget = null
  nextMessageId = 500
  ackFor = () => ({ ok: true })
  const api = {
    call: async (method: string, params: Record<string, unknown> = {}) => {
      calls.push({ method, params })
      onCall(method)
      if (method === 'createForumTopic') return { message_thread_id: 77, name: params.name }
      if (method === 'sendMessage') return { message_id: nextMessageId++ }
      return true
    },
  } as unknown as BotApi
  const registry = new SessionRegistry(() => 0)
  const topics = new TopicStore(join(mkdtempSync(join(tmpdir(), 'romp-')), 'topics.json'))
  const front = new TelegramFront({
    api, registry, topics, throttle: new EditThrottle(3000, () => 0, immediate), chatId: CHAT,
    sendCommand: async (id, c) => { commands.push([id, c]); return ackFor(c) },
    setMenuTarget: id => { menuTarget = id },
    now: () => 0,
  })
  return { front, registry, topics }
}

const msg = (text: string, thread?: number, from = CHAT) => ({
  update_id: 1,
  message: { message_id: 9, message_thread_id: thread, from: { id: from }, chat: { id: from, type: 'private' as const }, text },
})
const sent = (method = 'sendMessage') => calls.filter(c => c.method === method)
const lastText = () => String(sent().at(-1)?.params.text ?? '')


describe('topics and notifications', () => {
  test('a session running older extension code gets a restart notice in its topic', async () => {
    const { front, registry } = setup()
    const rec = registry.connect(info)
    rec.stale = true
    await front.sessionConnected(rec)
    expect(lastText()).toContain('omp -r')
    const fresh = registry.connect({ ...info, sessionId: 's2' })
    await front.sessionConnected(fresh)
    expect(lastText()).toStartWith('🟢 remote on')
  })

  test('history on remote on posts one silent recap of the last turns; reconnect posts nothing', async () => {
    const { front, registry } = setup()
    const rec = registry.connect(info)
    await front.sessionConnected(rec)
    const items = [
      { at: 1, kind: 'user' as const, text: 'first <prompt>' },
      { at: 2, kind: 'tool' as const, text: 'bash ls' },
      { at: 3, kind: 'assistant' as const, text: 'first reply' },
      { at: 4, kind: 'user' as const, text: 'second prompt' },
      { at: 5, kind: 'assistant' as const, text: 'second reply' },
    ]
    const before = sent().length
    await front.sessionEvent(rec, { kind: 'history', reason: 'reconnect', items })
    expect(sent().length).toBe(before)
    await front.sessionEvent(rec, { kind: 'history', reason: 'remote_on', items })
    const recap = sent().at(-1)!.params
    expect(recap).toMatchObject({ parse_mode: 'HTML', disable_notification: true })
    const text = String(recap.text)
    expect(text).toContain('first &lt;prompt&gt;')
    expect(text.indexOf('first reply')).toBeLessThan(text.indexOf('second prompt'))
    expect(text).not.toContain('bash ls')
    const buttons = (recap.reply_markup as { inline_keyboard: { text: string }[][] }).inline_keyboard.flat().map(b => b.text)
    expect(buttons).toEqual(['📱 Open full history'])
  })

  test('history recap keeps the newest turns and stays under the Telegram limit', async () => {
    const { front, registry } = setup()
    const rec = registry.connect(info)
    await front.sessionConnected(rec)
    const items = Array.from({ length: 40 }, (_, i) => [
      { at: i, kind: 'user' as const, text: `prompt ${i} ${'p'.repeat(400)}` },
      { at: i, kind: 'assistant' as const, text: `reply ${i} ${'r'.repeat(900)}` },
    ]).flat()
    await front.sessionEvent(rec, { kind: 'history', reason: 'switch', items })
    const text = String(sent().at(-1)!.params.text)
    expect(text.length).toBeLessThanOrEqual(4096)
    expect(text).toContain('prompt 39')
    expect(text).not.toContain('prompt 0 ')
  })

  test('empty history posts nothing', async () => {
    const { front, registry } = setup()
    const rec = registry.connect(info)
    await front.sessionConnected(rec)
    const before = sent().length
    await front.sessionEvent(rec, { kind: 'history', reason: 'remote_on', items: [] })
    expect(sent().length).toBe(before)
  })

  test('first connect creates a topic once; reconnect reuses it', async () => {
    const { front, registry } = setup()
    const rec = registry.connect(info)
    await front.sessionConnected(rec)
    await front.sessionConnected(rec)
    expect(sent('createForumTopic')).toHaveLength(1)
    expect(sent('createForumTopic')[0]!.params).toEqual({ chat_id: CHAT, name: 'jange · jange' })
    expect(sent()[0]!.params).toMatchObject({ chat_id: CHAT, message_thread_id: 77, disable_notification: true })
  })
  test('reconnect expires old request and approval buttons', async () => {
    const { front, registry } = setup()
    const rec = registry.connect(info)
    await front.sessionConnected(rec)
    const req = registry.addRequest('s1', 'q1', { kind: 'ask', html: '<form></form>' })!
    await front.request(rec, req)
    const approval = { kind: 'approval_waiting' as const, toolCallId: 'tool1', toolName: 'bash' }
    registry.applyEvent('s1', approval)
    await front.sessionEvent(rec, approval)

    registry.connect(info)
    await front.sessionConnected(rec)

    const edits = sent('editMessageText').map(call => call.params)
    expect(edits).toHaveLength(2)
    expect(edits.map(edit => String(edit.text))).toEqual([
      expect.stringContaining('expired (reconnected)'),
      expect.stringContaining('expired (reconnected)'),
    ])
    expect(edits.map(edit => edit.reply_markup)).toEqual([
      { inline_keyboard: [] },
      { inline_keyboard: [] },
    ])
  })
  test('hello and an immediate event create only one topic', async () => {
    let sends = 0
    let resolveTwoSends!: () => void
    const sentTwice = new Promise<void>(resolve => { resolveTwoSends = resolve })
    const { front, registry } = setup(method => {
      if (method === 'sendMessage' && ++sends === 2) resolveTwoSends()
    })
    const hub = new Hub(registry, front, () => {})
    const conn = new Conn(() => {})
    conn.sessionId = 's1'
    hub.hello(conn, info)
    hub.event(conn, { kind: 'run_start', at: 0 })

    await sentTwice

    expect(sent('createForumTopic')).toHaveLength(1)
  })

  test('run start posts a silent status message that later edits replace; turn done notifies', async () => {
    const { front, registry } = setup()
    const rec = registry.connect(info)
    await front.sessionConnected(rec)
    const runStart = { kind: 'run_start' as const, at: 0 }
    registry.applyEvent('s1', runStart)
    await front.sessionEvent(rec, runStart)
    const statusId = 501
    expect(sent().at(-1)?.params).toMatchObject({ text: expect.stringContaining('⏳ working'), disable_notification: true })
    const tool = { kind: 'tool_start' as const, toolCallId: 't', toolName: 'bash', summary: 'ls', detail: 'ls' }
    registry.applyEvent('s1', tool)
    await front.sessionEvent(rec, tool)
    expect(sent('editMessageText').at(-1)?.params).toMatchObject({ message_id: statusId, text: expect.stringContaining('🔧 bash ls') })
    const done = { kind: 'turn_done' as const, summary: 'Fixed', fullText: 'Fixed', costUsd: 0.38, durationMs: 252_000 }
    registry.applyEvent('s1', done)
    await front.sessionEvent(rec, done)
    expect(sent('editMessageText').at(-1)?.params).toMatchObject({ message_id: statusId, text: '✔ done · 4m12s · $0.38' })
    const notify = sent().at(-1)!.params
    expect(notify).toMatchObject({ parse_mode: 'HTML', disable_notification: false })
    expect(String(notify.text)).toStartWith('✅ <b>jange</b> · turn done')
    const buttons = (notify.reply_markup as { inline_keyboard: { text: string }[][] }).inline_keyboard.flat().map(b => b.text)
    expect(buttons).toEqual(['🗜 Compact', '🧠 Model', '📄 Full reply', '📱 Open'])
  })

  test('approval waiting notifies with Stop and is edited when resolved on the Mac', async () => {
    const { front, registry } = setup()
    const rec = registry.connect(info)
    await front.sessionConnected(rec)
    const wait = { kind: 'approval_waiting' as const, toolCallId: 't9', toolName: 'bash' }
    registry.applyEvent('s1', wait)
    await front.sessionEvent(rec, wait)
    const notice = sent().at(-1)!
    expect(String(notice.params.text)).toContain('waiting for approval on Mac · bash')
    expect(notice.params.disable_notification).toBe(false)
    const resolved = { kind: 'approval_resolved' as const, toolCallId: 't9', approved: true }
    registry.applyEvent('s1', resolved)
    await front.sessionEvent(rec, resolved)
    expect(sent('editMessageText').at(-1)?.params.text).toContain('approved on Mac')
  })

  test('single-choice ask gets one button per option; tapping answers it', async () => {
    const { front, registry } = setup()
    const rec = registry.connect(info)
    await front.sessionConnected(rec)
    const html = '<form><fieldset><legend>Store</legend><label><input type="radio" name="s" value="redis"> Redis</label><label><input type="radio" name="s" value="pg"> Postgres</label></fieldset></form>'
    const req = registry.addRequest('s1', 'q1', { kind: 'ask', html })!
    await front.request(rec, req)
    const markup = sent().at(-1)!.params.reply_markup as { inline_keyboard: { text: string; callback_data: string }[][] }
    const flat = markup.inline_keyboard.flat()
    expect(flat.map(b => b.text)).toEqual(['Redis', 'Postgres'])
    await front.handleUpdate({ update_id: 2, callback_query: { id: 'cq', from: { id: CHAT }, data: flat[0]!.callback_data } })
    expect(commands).toEqual([['s1', { kind: 'answer_ask', requestId: 'q1', answer: 'User answers: {"s":"redis"}' }]])
  })

  test('requestSettled edits the request message and removes buttons', async () => {
    const { front, registry } = setup()
    const rec = registry.connect(info)
    await front.sessionConnected(rec)
    const req = registry.addRequest('s1', 'q1', { kind: 'ask', html: '<form><label>Name <input name="n"></label></form>' })!
    await front.request(rec, req)
    await front.requestSettled(rec, 'q1', 'mac')
    const edit = sent('editMessageText').at(-1)!.params
    expect(String(edit.text)).toContain('✔ answered on Mac')
    expect(edit.reply_markup).toEqual({ inline_keyboard: [] })
  })

  test('plan review buttons resolve; refine asks for feedback then uses the next text', async () => {
    const { front, registry } = setup()
    const rec = registry.connect(info)
    await front.sessionConnected(rec)
    const req = registry.addRequest('s1', 'p1', { kind: 'plan', reviewId: 'r', title: 'Plan', planContent: '# x', choices: [{ id: 'execute', label: 'Execute' }, { id: 'refine', label: 'Refine' }] })!
    await front.request(rec, req)
    const flat = (sent().at(-1)!.params.reply_markup as { inline_keyboard: { text: string; callback_data: string }[][] }).inline_keyboard.flat()
    await front.handleUpdate({ update_id: 3, callback_query: { id: 'cq', from: { id: CHAT }, data: flat[1]!.callback_data } })
    expect(lastText()).toContain('Reply with your feedback')
    await front.handleUpdate(msg('smaller steps', 77))
    expect(commands.at(-1)).toEqual(['s1', { kind: 'resolve_plan', requestId: 'p1', choice: 'refine', feedback: 'smaller steps' }])
  })

  test('offline edits nothing when no status and posts a silent notice', async () => {
    const { front, registry } = setup()
    const rec = registry.connect(info)
    await front.sessionConnected(rec)
    registry.disconnect('s1')
    await front.sessionOffline(rec)
    expect(sent().at(-1)?.params).toMatchObject({ text: '⚫ session offline', disable_notification: true })
  })
})

describe('incoming updates', () => {
  test('a message Telegram cannot parse as HTML is resent as plain text', async () => {
    let rejected = 0
    const { front, registry } = setup(method => {
      const last = calls.at(-1)!
      if (method === 'sendMessage' && last.params.parse_mode === 'HTML' && rejected === 0) {
        rejected++
        throw new TelegramError('sendMessage', 400, "Bad Request: can't parse entities: unexpected end tag")
      }
    })
    const rec = registry.connect(info)
    await front.sessionConnected(rec)
    await front.sessionEvent(rec, { kind: 'turn_done', summary: '**bold [x**](https://a.b)', fullText: '', costUsd: 0, durationMs: 0 })
    const last = sent().at(-1)!.params
    expect(rejected).toBe(1)
    expect(last.parse_mode).toBeUndefined()
    expect(String(last.text)).toStartWith('✅ jange · turn done')
    expect(String(last.text)).not.toContain('<b>')
  })

  test('ignores updates from anyone else', async () => {
    const { front, registry } = setup()
    await front.sessionConnected(registry.connect(info))
    calls = []
    await front.handleUpdate(msg('hi', 77, 999))
    expect(calls).toEqual([])
    expect(commands).toEqual([])
  })

  test('plain text in a topic prompts and reacts 👀', async () => {
    const { front, registry } = setup()
    await front.sessionConnected(registry.connect(info))
    await front.handleUpdate(msg('fix the test', 77))
    expect(commands).toEqual([['s1', { kind: 'prompt', text: 'fix the test' }]])
    expect(sent('setMessageReaction').at(-1)?.params).toEqual({ chat_id: CHAT, message_id: 9, reaction: [{ type: 'emoji', emoji: '👀' }] })
  })

  test('plain text answers a pending ask instead of prompting', async () => {
    const { front, registry } = setup()
    const rec = registry.connect(info)
    await front.sessionConnected(rec)
    registry.addRequest('s1', 'q1', { kind: 'ask', html: '<form></form>' })
    await front.handleUpdate(msg('use redis', 77))
    expect(commands).toEqual([['s1', { kind: 'answer_ask', requestId: 'q1', answer: 'User answers (free text): use redis' }]])
  })

  test('failed command acks are reported in the topic', async () => {
    const { front, registry } = setup()
    await front.sessionConnected(registry.connect(info))
    ackFor = () => ({ ok: false, error: 'session offline' })
    await front.handleUpdate(msg('hello', 77))
    expect(lastText()).toBe('✗ session offline')
  })

  test('slash commands map to protocol commands', async () => {
    const { front, registry } = setup()
    const rec = registry.connect(info)
    await front.sessionConnected(rec)
    for (const t of ['/stop', '/compact tests only', '/model haiku', '/think low', '/plan', '/goal ship it', '/goal pause', '/remote_off@my_bot']) {
      await front.handleUpdate(msg(t, 77))
    }
    expect(commands.map(c => c[1])).toEqual([
      { kind: 'abort' },
      { kind: 'compact', focus: 'tests only' },
      { kind: 'set_model', spec: 'haiku' },
      { kind: 'set_thinking', level: 'low' },
      { kind: 'mode', request: { mode: 'plan', action: 'enter' } },
      { kind: 'mode', request: { mode: 'goal', action: 'enter', objective: 'ship it' } },
      { kind: 'mode', request: { mode: 'goal', action: 'pause' } },
      { kind: 'remote_off' },
    ])
  })

  test('/model without args offers a model keyboard', async () => {
    const { front, registry } = setup()
    await front.sessionConnected(registry.connect(info))
    ackFor = c => (c.kind === 'list_models' ? { ok: true, data: { models: ['a/x', 'b/y'] } } : { ok: true })
    await front.handleUpdate(msg('/model', 77))
    const kb = (sent().at(-1)!.params.reply_markup as { inline_keyboard: { text: string }[][] }).inline_keyboard.flat()
    expect(kb.map(b => b.text)).toEqual(['a/x', 'b/y'])
  })

  test('Open sets the menu target', async () => {
    const { front, registry } = setup()
    const rec = registry.connect(info)
    await front.sessionConnected(rec)
    const done = { kind: 'turn_done' as const, summary: 'x', fullText: 'x', costUsd: 0, durationMs: 0 }
    await front.sessionEvent(rec, done)
    const open = (sent().at(-1)!.params.reply_markup as { inline_keyboard: { text: string; callback_data: string }[][] }).inline_keyboard.flat().find(b => b.text === '📱 Open')!
    await front.handleUpdate({ update_id: 4, callback_query: { id: 'cq', from: { id: CHAT }, data: open.callback_data } })
    expect(menuTarget).toBe('s1')
    expect(sent('answerCallbackQuery').at(-1)?.params).toMatchObject({ callback_query_id: 'cq', text: expect.stringContaining('menu button') })
  })

  test('root chat text lists sessions', async () => {
    const { front, registry } = setup()
    await front.sessionConnected(registry.connect(info))
    await front.handleUpdate(msg('/sessions'))
    expect(lastText()).toContain('⚪ jange')
  })
  test('/help and unknown commands in a topic reply with the help text', async () => {
    const { front, registry } = setup()
    await front.sessionConnected(registry.connect(info))
    await front.handleUpdate(msg('/help', 77))
    expect(lastText()).toContain('/stop')
    await front.handleUpdate(msg('/nope', 77))
    expect(lastText()).toContain('/stop')
  })
  test('/sessions lists sessions inside a topic', async () => {
    const { front, registry } = setup()
    await front.sessionConnected(registry.connect(info))
    await front.handleUpdate(msg('/sessions', 77))
    expect(lastText()).toContain('⚪ jange')
  })
  test('/loop starts and stops loop mode', async () => {
    const { front, registry } = setup()
    await front.sessionConnected(registry.connect(info))
    await front.handleUpdate(msg('/loop keep fixing tests', 77))
    await front.handleUpdate(msg('/loop', 77))
    await front.handleUpdate(msg('/loop off', 77))
    expect(commands.map(c => c[1])).toEqual([
      { kind: 'mode', request: { mode: 'loop', action: 'enter', prompt: 'keep fixing tests' } },
      { kind: 'mode', request: { mode: 'loop', action: 'enter' } },
      { kind: 'mode', request: { mode: 'loop', action: 'exit' } },
    ])
  })

})
