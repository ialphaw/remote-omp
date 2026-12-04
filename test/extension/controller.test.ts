import { beforeEach, describe, expect, test } from 'bun:test'
import { RemoteController, type Host, type JobSnapshot } from '../../src/extension/controller'
import { readJobs } from '../../src/extension/index'
import type { ExtToDaemon } from '../../src/protocol/messages'

function fakeHost(overrides: Partial<Host> = {}) {
  const calls: unknown[][] = []
  let title = 'jange'
  const host: Host = {
    sessionInfo: () => ({ sessionId: 's1', title, cwd: '/p/jange', model: 'anthropic/opus', thinking: 'high' }),
    modes: () => 'none',
    isIdle: () => true,
    hasPendingMessages: () => false,
    sideQuestion: async q => { calls.push(['sideQuestion', q]); return 'side answer' },
    sendUserMessage: t => { calls.push(['sendUserMessage', t]) },
    abort: () => { calls.push(['abort']) },
    setModel: async s => { calls.push(['setModel', s]); return 'anthropic/haiku' },
    setThinking: l => { calls.push(['setThinking', l]) },
    compact: async f => { calls.push(['compact', f]) },
    setMode: async r => { calls.push(['setMode', r]); return { ok: true, message: 'plan on' } },
    resolvePlan: (id, c, f) => { calls.push(['resolvePlan', id, c, f]); return true },
    listModels: () => ['a/x', 'b/y'],
    rename: async t => { calls.push(['rename', t]); title = t },
    contextUsage: () => ({ contextPercent: 42 }),
    history: () => [],
    sessionCost: () => 0,
    remoteOff: () => { calls.push(['remoteOff']) },
    jobs: () => [],
    newSession: async () => { calls.push(['newSession']); return 's2' },
    listSessions: () => [{ id: 's0', title: 'Payments retry bug', updatedAt: 5 }],
    resumeSession: async id => { calls.push(['resumeSession', id]); return id },
    ...overrides,
  }
  return { host, calls }
}

let sent: ExtToDaemon[]
const send = (m: ExtToDaemon) => { sent.push(m) }
const acks = () => sent.filter(m => m.type === 'ack')
const events = () => sent.flatMap(m => (m.type === 'event' ? [m.event] : []))

beforeEach(() => { sent = [] })

describe('commands', () => {
  test('rename sets the OMP session name (trimmed) and reports the new title; an empty name is refused', async () => {
    const { host, calls } = fakeHost()
    const c = new RemoteController(host, send)
    await c.handleCommand('c1', { kind: 'rename', title: '  Box AI review  ' })
    await c.handleCommand('c2', { kind: 'rename', title: '   ' })
    expect(calls).toEqual([['rename', 'Box AI review']])
    expect(events()).toEqual([{ kind: 'state', model: 'anthropic/opus', thinking: 'high', modes: 'none', title: 'Box AI review' }])
    expect(acks().map(a => a.type === 'ack' && a.ok)).toEqual([true, false])
  })

  test('a rename on the Mac is sent on the next check, once; an unchanged name sends nothing', () => {
    let title = 'jange'
    const { host } = fakeHost({ sessionInfo: () => ({ sessionId: 's1', title, cwd: '/p/jange', model: 'anthropic/opus', thinking: 'high' }) })
    const c = new RemoteController(host, send)
    c.hello()
    sent = []
    c.syncTitle()
    expect(events()).toEqual([])
    title = '📦 MCP: Payments MCP server'
    c.syncTitle()
    c.syncTitle()
    expect(events()).toEqual([{ kind: 'state', model: 'anthropic/opus', thinking: 'high', modes: 'none', title: '📦 MCP: Payments MCP server' }])
  })

  test('what you type in the TUI shows as your message, but not slash commands OMP runs itself (/btw, /rename)', () => {
    const { host } = fakeHost()
    const c = new RemoteController(host, send)
    for (const text of ['/btw what is the ticket for PR 1057', '/rename Box', '/compact', '/skill:review now', 'fix /Users/me/app.ts', '/Users/me/notes.md looks wrong', '  '])
      c.onUserInput(text)
    expect(events()).toEqual([
      { kind: 'user_message', text: 'fix /Users/me/app.ts' },
      { kind: 'user_message', text: '/Users/me/notes.md looks wrong' },
    ])
  })

  test('a prompt while the agent is idle shows at once; while it works it waits queued until the agent reads it', async () => {
    let idle = true
    const { host, calls } = fakeHost({ isIdle: () => idle })
    const c = new RemoteController(host, send)
    await c.handleCommand('c0', { kind: 'prompt', text: 'start' })
    idle = false
    await c.handleCommand('c1', { kind: 'prompt', text: 'fix it' })
    c.onUserInput('and the tests')
    expect(calls).toEqual([['sendUserMessage', 'start'], ['sendUserMessage', 'fix it']])
    expect(acks()).toEqual([
      { type: 'ack', commandId: 'c0', ok: true, data: { steered: false, queued: false } },
      { type: 'ack', commandId: 'c1', ok: true, data: { steered: true, queued: true } },
    ])
    expect(events()).toEqual([
      { kind: 'user_message', text: 'start' },
      { kind: 'queue', items: ['fix it'] },
      { kind: 'queue', items: ['fix it', 'and the tests'] },
    ])
    sent = []
    // The run's own prompt and a tool result are not queued messages; the second queued one is read first.
    c.onMessageEnd({ role: 'user', content: 'start' })
    c.onMessageEnd({ role: 'toolResult', content: 'and the tests' })
    c.onMessageEnd({ role: 'user', content: [{ type: 'text', text: 'and the tests' }] })
    expect(events()).toEqual([{ kind: 'user_message', text: 'and the tests' }, { kind: 'queue', items: ['fix it'] }])
  })

  test('queued messages the agent never read (the run stopped) are reported unsent, but not while OMP still holds them', () => {
    let idle = false
    let pending = true
    const { host } = fakeHost({ isIdle: () => idle, hasPendingMessages: () => pending })
    const c = new RemoteController(host, send)
    c.onUserInput('wait for me')
    c.hello()
    expect(events().filter(e => e.kind === 'queue')).toEqual([{ kind: 'queue', items: ['wait for me'] }, { kind: 'queue', items: ['wait for me'] }])
    sent = []
    idle = true
    c.settleQueue()
    expect(events()).toEqual([])
    pending = false
    c.onAgentEnd([])
    c.settleQueue()
    expect(events().filter(e => e.kind === 'queue')).toEqual([{ kind: 'queue', items: [], unsent: ['wait for me'] }])
  })

  test('hello while the agent works reports the run, so the phone does not show the session idle', () => {
    const { host } = fakeHost({ isIdle: () => false })
    const c = new RemoteController(host, send, () => 7)
    c.hello()
    expect(events().filter(e => e.kind === 'run_start')).toEqual([{ kind: 'run_start', at: 7 }])
    sent = []
    new RemoteController(fakeHost().host, send, () => 7).hello()
    expect(events().filter(e => e.kind === 'run_start')).toEqual([])
  })

  test('new and resume switch the terminal to another session and answer with its id; list gives the saved ones', async () => {
    const { host, calls } = fakeHost()
    const c = new RemoteController(host, send)
    await c.handleCommand('n', { kind: 'new_session' })
    await c.handleCommand('l', { kind: 'list_sessions' })
    await c.handleCommand('r', { kind: 'resume_session', sessionId: 's0' })
    await c.handleCommand('x', { kind: 'resume_session', sessionId: '' })
    expect(calls).toEqual([['newSession'], ['resumeSession', 's0']])
    expect(acks()).toEqual([
      { type: 'ack', commandId: 'n', ok: true, data: { sessionId: 's2' } },
      { type: 'ack', commandId: 'l', ok: true, data: { sessions: [{ id: 's0', title: 'Payments retry bug', updatedAt: 5 }] } },
      { type: 'ack', commandId: 'r', ok: true, data: { sessionId: 's0' } },
      { type: 'ack', commandId: 'x', ok: false, error: 'no session given' },
    ])
  })

  test('a message sent while OMP compacts waits queued (OMP holds it, though it calls itself idle) until the agent reads it', async () => {
    let t = 0
    const { host } = fakeHost()
    const c = new RemoteController(host, send, () => t)
    c.onCompaction('start')
    await c.handleCommand('c1', { kind: 'prompt', text: 'after the compact' })
    c.onUserInput('typed on the Mac meanwhile')
    c.settleQueue()
    t = 60_000
    c.onCompaction('end')
    // The jobs timer between the compaction's end and the agent taking the messages: still not unsent.
    t = 62_000
    c.settleQueue()
    c.onMessageEnd({ role: 'user', content: 'after the compact' })
    expect(acks()).toEqual([{ type: 'ack', commandId: 'c1', ok: true, data: { steered: true, queued: true } }])
    expect(events().filter(e => e.kind === 'queue' || e.kind === 'user_message')).toEqual([
      { kind: 'queue', items: ['after the compact'] },
      { kind: 'queue', items: ['after the compact', 'typed on the Mac meanwhile'] },
      { kind: 'user_message', text: 'after the compact' },
      { kind: 'queue', items: ['typed on the Mac meanwhile'] },
    ])
    // Long after, one the agent never took is reported unsent as usual.
    t = 80_000
    c.settleQueue()
    expect(events().at(-1)).toEqual({ kind: 'queue', items: [], unsent: ['typed on the Mac meanwhile'] })
  })

  test('btw answers a side question without sending a message: the answer streams, then the final reply', async () => {
    let t = 0
    let finish!: (reply: string) => void
    let push!: (d: string) => void
    const { host, calls } = fakeHost({ sideQuestion: (_q, onText) => { push = onText; return new Promise(r => { finish = r }) } })
    const c = new RemoteController(host, send, () => t)
    await c.handleCommand('b1', { kind: 'btw', text: '  what ticket is PR 1057?  ' })
    expect(acks()).toEqual([{ type: 'ack', commandId: 'b1', ok: true, data: { id: 'btw-0-1' } }])
    push('It is ')
    t = 500
    push('BOX-')
    t = 600
    push('12')
    finish('It is BOX-12.\n')
    await Promise.resolve()
    expect(calls).toEqual([])
    const base = { kind: 'btw' as const, id: 'btw-0-1', question: 'what ticket is PR 1057?' }
    expect(events()).toEqual([
      { ...base, answer: '', done: false },
      { ...base, answer: 'It is BOX-', done: false },
      { ...base, answer: 'It is BOX-12.', done: true },
    ])
    sent = []
    await c.handleCommand('b2', { kind: 'btw', text: ' ' })
    expect(acks()).toEqual([{ type: 'ack', commandId: 'b2', ok: false, error: 'the question is empty' }])
  })

  test('a side question that fails says why and stops waiting', async () => {
    const { host } = fakeHost({ sideQuestion: async () => { throw new Error('model unavailable') } })
    const c = new RemoteController(host, send, () => 0)
    await c.handleCommand('b1', { kind: 'btw', text: 'status?' })
    await new Promise(r => setTimeout(r, 0))
    expect(events().at(-1)).toEqual({ kind: 'btw', id: 'btw-0-1', question: 'status?', answer: '', done: true, error: 'Could not answer: model unavailable' })
  })

  test('set_model reports the resolved id and emits state', async () => {
    const { host } = fakeHost()
    const c = new RemoteController(host, send)
    await c.handleCommand('c2', { kind: 'set_model', spec: 'haiku' })
    expect(acks()[0]).toEqual({ type: 'ack', commandId: 'c2', ok: true, data: { model: 'anthropic/haiku' } })
    expect(events()).toContainEqual({ kind: 'state', model: 'anthropic/opus', thinking: 'high', modes: 'none', title: 'jange' })
  })

  test('host errors become failed acks', async () => {
    const { host } = fakeHost({ setModel: async () => { throw new Error('no model matches "zzz"') } })
    await new RemoteController(host, send).handleCommand('c3', { kind: 'set_model', spec: 'zzz' })
    expect(acks()).toEqual([{ type: 'ack', commandId: 'c3', ok: false, error: 'no model matches "zzz"' }])
  })

  test('refused mode change becomes a failed ack', async () => {
    const { host } = fakeHost({ setMode: async () => ({ ok: false, message: 'busy' }) })
    await new RemoteController(host, send).handleCommand('c4', { kind: 'mode', request: { mode: 'plan', action: 'enter' } })
    expect(acks()[0]).toMatchObject({ ok: false, error: 'busy' })
  })

  test('abort, thinking, compact, list_models, remote_off map to host calls', async () => {
    const { host, calls } = fakeHost()
    const c = new RemoteController(host, send)
    await c.handleCommand('a', { kind: 'abort' })
    await c.handleCommand('b', { kind: 'set_thinking', level: 'low' })
    await c.handleCommand('c', { kind: 'compact', focus: 'tests' })
    await c.handleCommand('d', { kind: 'list_models' })
    await c.handleCommand('e', { kind: 'remote_off' })
    expect(calls).toEqual([['abort'], ['setThinking', 'low'], ['compact', 'tests'], ['remoteOff']])
    expect(acks().find(a => a.type === 'ack' && a.commandId === 'd')).toMatchObject({ ok: true, data: { models: ['a/x', 'b/y'] } })
  })
})

describe('compaction', () => {
  test('a remote compact shows start at once and one end with the token change, even when OMP also emits session_compact', async () => {
    let tokens = 188_000
    let finish!: () => void
    const { host } = fakeHost({ contextUsage: () => ({ contextPercent: tokens / 10_000, tokens }), compact: () => new Promise<void>(r => { finish = r }) })
    const c = new RemoteController(host, send)
    await c.handleCommand('c', { kind: 'compact' })
    expect(acks().at(-1)).toMatchObject({ ok: true })
    c.onCompaction('start') // session_before_compact from OMP
    expect(events().filter(e => e.kind === 'compaction')).toEqual([{ kind: 'compaction', phase: 'start' }])
    tokens = 41_000
    c.onCompaction('end') // session_compact from OMP
    finish()
    await Promise.resolve()
    expect(events().filter(e => e.kind === 'compaction')).toEqual([
      { kind: 'compaction', phase: 'start' },
      { kind: 'compaction', phase: 'end', tokensBefore: 188_000, tokensAfter: 41_000 },
    ])
    expect(events().at(-1)).toMatchObject({ kind: 'usage', usage: { tokens: 41_000 } })
  })

  test('a compact OMP refuses ends with the reason instead of silence', async () => {
    const { host } = fakeHost({ compact: () => Promise.reject(new Error('Already compacted')) })
    const c = new RemoteController(host, send)
    await c.handleCommand('c', { kind: 'compact' })
    await Promise.resolve()
    await Promise.resolve()
    expect(events().filter(e => e.kind === 'compaction').at(-1)).toEqual({ kind: 'compaction', phase: 'end', error: 'Already compacted' })
  })
})

describe('todo list', () => {
  test('turning remote on sends the current todo list from the branch, not only later changes', () => {
    const phases = [{ name: 'Ship', tasks: [{ content: 'write tests', status: 'completed' }, { content: 'deploy', status: 'in_progress' }] }]
    const todoResult = (p: unknown) => ({ type: 'message', message: { role: 'toolResult', toolName: 'todo', toolCallId: 't', content: [], details: { op: 'done', phases: p } } })
    const { host } = fakeHost({ history: () => [todoResult([{ name: 'old', tasks: [] }]), { type: 'message', message: { role: 'assistant', content: [] } }, todoResult(phases)] })
    new RemoteController(host, send).hello('remote_on')
    expect(events().filter(e => e.kind === 'todos')).toEqual([{ kind: 'todos', phases }])
  })
})

describe('turn events', () => {
  test('agent_end produces turn_done with last assistant text, cost and duration', () => {
    let now = 1000
    const { host } = fakeHost()
    const c = new RemoteController(host, send, () => now)
    c.onRunStart()
    c.onTurnEnd({ role: 'assistant', content: [{ type: 'text', text: 'step one' }], usage: { cost: { total: 0.25 } } })
    c.onTurnEnd({ role: 'assistant', content: [{ type: 'text', text: 'All done.' }, { type: 'toolCall' }], usage: { cost: { total: 0.5 } } })
    now = 5000
    c.onAgentEnd([
      { role: 'user', content: 'go' },
      { role: 'assistant', content: [{ type: 'text', text: 'All done.' }] },
    ])
    const done = events().find(e => e.kind === 'turn_done')
    expect(done).toEqual({ kind: 'turn_done', summary: 'All done.', fullText: 'All done.', costUsd: 0.75, durationMs: 4000 })
    expect(events()).toContainEqual({ kind: 'usage', usage: { costUsd: 0.75, contextPercent: 42 } })
  })
  test('a reply written to out:// mid-run is your answer as a message, not a write call; other writes stay tool calls', () => {
    const { host } = fakeHost()
    const c = new RemoteController(host, send)
    c.onToolStart('w1', 'write', { path: 'out://reply', content: "  I don't need anything from you tonight.\n\n- D runs overnight  " })
    c.onToolEnd('w1', 'write', false, { content: [{ type: 'text', text: 'Wrote out://reply' }] })
    c.onToolStart('w2', 'write', { path: 'src/a.ts', content: 'x' })
    c.onToolEnd('w2', 'write', false, { content: 'ok' })
    expect(events().map(e => e.kind === 'assistant_message' ? e : e.kind)).toEqual([
      { kind: 'assistant_message', text: "I don't need anything from you tonight.\n\n- D runs overnight" },
      'tool_start', 'tool_end',
    ])
  })
  test('usage events include context token counts when available', () => {
    const { host } = fakeHost({
      contextUsage: () => ({ contextPercent: 40, tokens: 1024, contextWindow: 8192 }),
    })
    const c = new RemoteController(host, send)
    c.onTurnEnd({ role: 'assistant', content: 'done', usage: { cost: { total: 0.1 } } })
    expect(events()).toContainEqual({
      kind: 'usage',
      usage: { costUsd: 0.1, contextPercent: 40, tokens: 1024, contextWindow: 8192 },
    })
  })

  test('summary is truncated to 800 chars', () => {
    const { host } = fakeHost()
    const c = new RemoteController(host, send)
    c.onRunStart()
    c.onAgentEnd([{ role: 'assistant', content: [{ type: 'text', text: 'x'.repeat(1000) }] }])
    const done = events().find(e => e.kind === 'turn_done')
    expect(done?.kind === 'turn_done' && done.summary.length).toBe(800)
  })

  test('a turn that ends with tool calls only does not reuse the previous reply (plan-mode turn)', () => {
    const { host } = fakeHost()
    const c = new RemoteController(host, send)
    c.onRunStart()
    c.onAgentEnd([
      { role: 'user', content: 'read the screenshot' },
      { role: 'assistant', content: [{ type: 'text', text: 'It shows a login screen.' }] },
      { role: 'user', content: 'plan hello.txt' },
      { role: 'assistant', content: [{ type: 'toolCall' }] },
      { role: 'assistant', content: [] },
    ])
    expect(events().find(e => e.kind === 'turn_done')).toMatchObject({ summary: '', fullText: '' })
  })

  test('an errored final assistant message emits an error event', () => {
    const { host } = fakeHost()
    const c = new RemoteController(host, send)
    c.onRunStart()
    c.onAgentEnd([{ role: 'assistant', content: [], stopReason: 'error', errorMessage: '529 overloaded' }])
    expect(events()).toContainEqual({ kind: 'error', message: '529 overloaded' })
  })

  test('todo tool details become a todos event; other shapes are ignored', () => {
    const { host } = fakeHost()
    const c = new RemoteController(host, send)
    c.onTodos({ phases: [{ name: 'P', tasks: [{ content: 'a', status: 'completed' }] }] })
    c.onTodos({ nope: true })
    expect(events()).toEqual([{ kind: 'todos', phases: [{ name: 'P', tasks: [{ content: 'a', status: 'completed' }] }] }])
  })

  test('tool start carries a short argument summary', () => {
    const { host } = fakeHost()
    new RemoteController(host, send).onToolStart('t1', 'bash', { command: 'bun test' })
    expect(events()).toEqual([{ kind: 'tool_start', toolCallId: 't1', toolName: 'bash', summary: 'bun test', detail: 'bun test' }])
  })

  test('tool summaries fall back to titles, intents and the first line of code', () => {
    const { host } = fakeHost()
    const c = new RemoteController(host, send)
    c.onToolStart('t2', 'eval', { language: 'js', title: 'Close preview tab', code: 'await browser.close()' })
    c.onToolStart('t3', 'eval', { language: 'py', code: '\n\nprint(1)\nprint(2)' })
    c.onToolStart('t4', 'todo', { op: 'done', i: 'Marking Task 6 done' })
    expect(events().map(e => (e.kind === 'tool_start' ? e.summary : ''))).toEqual(['Close preview tab', 'print(1)', 'Marking Task 6 done'])
  })
})

describe('ask interception', () => {
  test('a remote answer closes the Mac dialog and blocks with the answer', async () => {
    const { host } = fakeHost()
    const c = new RemoteController(host, send)
    let aborted = false
    const result = c.interceptAsk('<form></form>', signal => new Promise(resolve => {
      signal.addEventListener('abort', () => { aborted = true; resolve(undefined) })
    }))
    const req = sent.find(m => m.type === 'request')
    expect(req).toMatchObject({ type: 'request', payload: { kind: 'ask', html: '<form></form>' } })
    const requestId = req?.type === 'request' ? req.requestId : ''
    await c.handleCommand('c9', { kind: 'answer_ask', requestId, answer: 'User answers: {"a":"1"}' })
    expect(await result).toEqual({ block: true, reason: 'The user answered remotely (via Telegram):\nUser answers: {"a":"1"}' })
    expect(aborted).toBe(true)
  })

  test('"Answer here instead" lets the native ask run and settles as mac', async () => {
    const { host } = fakeHost()
    const c = new RemoteController(host, send)
    const result = await c.interceptAsk('<form></form>', async () => 'Answer here instead')
    expect(result).toBeUndefined()
    const req = sent.find(m => m.type === 'request')
    const requestId = req?.type === 'request' ? req.requestId : ''
    expect(sent).toContainEqual({ type: 'request_settled', requestId, by: 'mac' })
    await c.handleCommand('late', { kind: 'answer_ask', requestId, answer: 'x' })
    expect(acks().at(-1)).toMatchObject({ ok: false, error: 'question is no longer pending' })
  })
  test('cancelling pending asks closes the dialog and falls back to the Mac ask', async () => {
    const { host } = fakeHost()
    const c = new RemoteController(host, send)
    let dialogCancelled = false
    const result = c.interceptAsk('<form></form>', signal => new Promise(resolve => {
      signal.addEventListener('abort', () => { dialogCancelled = true; resolve(undefined) })
    }))
    const req = sent.find(m => m.type === 'request')
    const requestId = req?.type === 'request' ? req.requestId : ''

    c.cancelPendingAsks()

    expect(await result).toBeUndefined()
    expect(dialogCancelled).toBe(true)
    expect(sent).toContainEqual({ type: 'request_settled', requestId, by: 'mac' })
  })

  test('resendPending re-sends open requests after a reconnect', () => {
    const { host } = fakeHost()
    const c = new RemoteController(host, send)
    void c.interceptAsk('<form>q</form>', () => new Promise(() => {}))
    sent = []
    c.resendPending()
    expect(sent).toMatchObject([{ type: 'request', payload: { kind: 'ask', html: '<form>q</form>' } }])
  })
})

describe('plan review', () => {
  test('forwards OMP plan options without save or disabled ones and resolves by choice id', async () => {
    const { host, calls } = fakeHost()
    const c = new RemoteController(host, send)
    // Shape copied from OMP 18.22's plan_review_requested event.
    c.onPlanReviewRequested({
      reviewId: 'r1', title: 'Plan', planContent: '# do it',
      options: [
        { id: 'execute', label: 'Approve and execute', disabled: false },
        { id: 'keep', label: 'Approve and keep context', disabled: 'Context is over 80% full' },
        { id: 'refine', label: 'Refine plan', disabled: false },
        { id: 'save', label: 'Save', disabled: false },
      ],
    })
    const req = sent.find(m => m.type === 'request')
    expect(req).toMatchObject({ payload: { kind: 'plan', reviewId: 'r1', choices: [{ id: 'execute', label: 'Approve and execute' }, { id: 'refine', label: 'Refine plan' }] } })
    const requestId = req?.type === 'request' ? req.requestId : ''
    await c.handleCommand('p1', { kind: 'resolve_plan', requestId, choice: 'refine', feedback: 'smaller steps' })
    expect(calls).toContainEqual(['resolvePlan', 'r1', 'refine', 'smaller steps'])
    expect(acks().at(-1)).toMatchObject({ ok: true })
  })

  test('a review resolved on the Mac settles as mac', () => {
    const { host } = fakeHost()
    const c = new RemoteController(host, send)
    c.onPlanReviewRequested({ reviewId: 'r2', options: [] })
    const req = sent.find(m => m.type === 'request')
    const requestId = req?.type === 'request' ? req.requestId : ''
    c.onPlanReviewResolved({ reviewId: 'r2', by: 'local' })
    expect(sent).toContainEqual({ type: 'request_settled', requestId, by: 'mac' })
  })
})

describe('approvals', () => {
  test('approval events are forwarded', () => {
    const { host } = fakeHost()
    const c = new RemoteController(host, send)
    c.onApprovalRequested({ toolCallId: 't', toolName: 'bash' })
    c.onApprovalResolved({ toolCallId: 't', approved: true })
    expect(events()).toEqual([
      { kind: 'approval_waiting', toolCallId: 't', toolName: 'bash' },
      { kind: 'approval_resolved', toolCallId: 't', approved: true },
    ])
  })
})

describe('background jobs', () => {
  const bash = { id: 'bg_1', type: 'bash', label: 'sleep 45 && echo build-done', intent: 'Waiting for the build', owner: 'Main', startedAt: 1000 }
  const jobEvents = () => sent.flatMap(m => m.type === 'event' && m.event.kind === 'jobs' ? [m.event] : [])

  test('reports a job when it starts, says nothing while it runs unchanged, and reports how it ended', () => {
    let jobs: JobSnapshot[] = [{ ...bash, status: 'running' }]
    const { host } = fakeHost({ jobs: () => jobs })
    const c = new RemoteController(host, send)
    c.syncJobs()
    c.syncJobs()
    jobs = [{ ...bash, status: 'failed', endedAt: 46_000 }]
    c.syncJobs()
    expect(jobEvents()).toEqual([
      { kind: 'jobs', running: [bash], finished: [] },
      { kind: 'jobs', running: [], finished: [{ ...bash, status: 'failed', endedAt: 46_000 }] },
    ])
  })

  test('a job started during the turn is reported before the turn ends, so the finished card can mention it', () => {
    const { host } = fakeHost({ jobs: () => [{ ...bash, status: 'running' }] })
    const c = new RemoteController(host, send)
    c.onRunStart()
    c.onAgentEnd([{ role: 'user', content: 'go' }, { role: 'assistant', content: [{ type: 'text', text: "I'll check back when it finishes." }] }])
    expect(sent.flatMap(m => m.type === 'event' ? [m.event.kind] : []).slice(-2)).toEqual(['jobs', 'turn_done'])
  })

  test('reads OMP job snapshots: keeps subagent (task) jobs with their agent id, the caption, and who started each one', () => {
    const jobs = readJobs({
      running: [
        { id: 'bg_1', type: 'bash', status: 'running', label: 'sleep 45', intent: 'Build', caption: 'BUILD: Run build', startTime: 5, ownerId: 'Main', command: 'sleep 45' },
        { id: 'Smoke', type: 'task', status: 'running', label: 'Smoke', startTime: 6, ownerId: 'Main', agentId: 'Smoke' },
        { id: 4, type: 'bash', status: 'running' },
      ],
      recent: [{ id: 'bg_3', type: 'eval', status: 'completed', label: 'py', startTime: 7, endTime: 9, ownerId: 'S7Smoke' }],
    })
    expect(jobs).toEqual([
      { id: 'bg_1', type: 'bash', label: 'sleep 45', intent: 'Build', caption: 'BUILD: Run build', owner: 'Main', startedAt: 5, status: 'running' },
      { id: 'Smoke', type: 'task', label: 'Smoke', owner: 'Main', startedAt: 6, status: 'running', agentId: 'Smoke' },
      { id: 'bg_3', type: 'eval', label: 'py', owner: 'S7Smoke', startedAt: 7, status: 'completed', endedAt: 9 },
    ])
    expect(readJobs(null)).toBeNull()
  })

  test('subagent jobs are not background jobs, and a subagent whose job stopped is ended even without agent_end', () => {
    let now = 1_000
    const task = (id: string, status: JobSnapshot['status']) => ({ id, type: 'task', label: id, owner: 'Main', startedAt: 1_000, status, agentId: id })
    let jobs: JobSnapshot[] = [task('A', 'running'), task('B', 'running')]
    const { host } = fakeHost({ jobs: () => jobs })
    const c = new RemoteController(host, send, () => now)
    c.onSubagentStart({ id: 'A', name: 'task', parentId: 'Main' }, 'm')
    c.onSubagentStart({ id: 'B', name: 'task', parentId: 'Main' }, 'm')
    c.onSubagentStart({ id: 'Nested', name: 'task', parentId: 'A' }, 'm')
    now = 60_000
    c.syncJobs()
    expect(jobEvents()).toEqual([])
    jobs = [task('A', 'running'), { ...task('B', 'cancelled'), endedAt: 50_000 }]
    c.syncJobs()
    const ends = sent.flatMap(m => m.type === 'event' && m.event.kind === 'subagent' && m.event.agent.status !== 'running' ? [m.event.agent] : [])
    expect(ends.map(a => [a.id, a.status, a.endedAt])).toEqual([['B', 'failed', 50_000]])
  })

  test('a subagent that just started is not ended while OMP has not listed its job yet', () => {
    let now = 1_000
    const { host } = fakeHost({ jobs: () => [] })
    const c = new RemoteController(host, send, () => now)
    c.onSubagentStart({ id: 'A', name: 'task', parentId: 'Main' }, 'm')
    now = 3_000
    c.syncJobs()
    expect(sent.filter(m => m.type === 'event' && m.event.kind === 'subagent').length).toBe(1)
    now = 20_000
    c.syncJobs()
    expect(sent.filter(m => m.type === 'event' && m.event.kind === 'subagent').length).toBe(2)
  })

  test('subagents already running when remote turns on show up from their jobs, then fill in at their next tool call', () => {
    const task = { id: 'Scout', type: 'task', label: 'Scout', intent: 'Scan job boards', owner: 'Main', startedAt: 500, status: 'running' as const, agentId: 'Scout' }
    const { host } = fakeHost({ jobs: () => [task, { ...task, id: 'Old', agentId: 'Old', status: 'completed' as const }] })
    const c = new RemoteController(host, send, () => 1_000)
    c.syncJobs()
    c.syncJobs()
    c.onSubagentTool('Scout', 'bash', { command: 'ls' }, undefined, 'anthropic/claude-sonnet')
    const agents = sent.flatMap(m => m.type === 'event' && m.event.kind === 'subagent' ? [m.event.agent] : [])
    expect(agents.map(a => [a.id, a.status, a.intent, a.model, a.activity, a.startedAt])).toEqual([
      ['Scout', 'running', 'Scan job boards', '', '', 500],
      ['Scout', 'running', 'Scan job boards', 'anthropic/claude-sonnet', 'bash ls', 500],
    ])
  })
})
