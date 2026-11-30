import { describe, expect, test } from 'bun:test'
import { SessionRegistry, statusOf } from '../../src/daemon/registry'

const info = { sessionId: 's1', title: 'jange', cwd: '/p/jange', model: 'a/opus', thinking: 'high' }

describe('SessionRegistry', () => {
  test('a session that reconnected mid-run (no run_start) shows working once a tool runs, idle again when the turn ends', () => {
    const r = new SessionRegistry(() => 5)
    const rec = r.connect(info)
    r.applyEvent('s1', { kind: 'tool_start', toolCallId: 't', toolName: 'bash', summary: 'ls', detail: '' })
    expect([statusOf(rec), rec.runStartedAt]).toEqual(['working', 5])
    r.applyEvent('s1', { kind: 'turn_done', summary: '', fullText: '', costUsd: 0, durationMs: 0 })
    expect(statusOf(rec)).toBe('idle')
  })

  test('connect creates an idle record; reconnect keeps timeline but clears pending', () => {
    const r = new SessionRegistry(() => 1)
    const rec = r.connect(info)
    expect(statusOf(rec)).toBe('idle')
    r.applyEvent('s1', { kind: 'user_message', text: 'hi' })
    r.addRequest('s1', 'q1', { kind: 'ask', html: '<form></form>' })
    expect(statusOf(rec)).toBe('waiting')
    r.disconnect('s1')
    expect(statusOf(rec)).toBe('offline')
    const again = r.connect({ ...info, model: 'a/haiku' })
    expect(again).toBe(rec)
    expect(again.model).toBe('a/haiku')
    expect(again.requests.size).toBe(0)
    expect(again.timeline.map(t => t.text)).toEqual(['hi'])
  })

  test('compaction counts as work while running, then reports result and duration: shrink, no change, or failure', () => {
    let now = 1_000
    const r = new SessionRegistry(() => now)
    const rec = r.connect(info)
    r.applyEvent('s1', { kind: 'compaction', phase: 'start' })
    expect([rec.compacting, rec.compactingSince, statusOf(rec)]).toEqual([true, 1_000, 'working'])
    now = 1_000 + 16 * 60_000 + 18_000
    r.applyEvent('s1', { kind: 'compaction', phase: 'end', tokensBefore: 188_400, tokensAfter: 41_000 })
    expect([rec.compacting, statusOf(rec), rec.lastCompactionMs]).toEqual([false, 'idle', 16 * 60_000 + 18_000])
    r.applyEvent('s1', { kind: 'compaction', phase: 'start' })
    now += 4_000
    r.applyEvent('s1', { kind: 'compaction', phase: 'end', tokensBefore: 40_000, tokensAfter: 39_500 })
    r.applyEvent('s1', { kind: 'compaction', phase: 'start' })
    r.applyEvent('s1', { kind: 'compaction', phase: 'end', error: 'Already compacted' })
    // One line per compaction: "started" turns into the outcome in place.
    expect(rec.timeline.map(t => [t.text, t.badge])).toEqual([
      ['Compaction done · 16m18s · 188K → 41K', 'compacted'],
      ['Compaction done · 4s · context unchanged (40K)', 'compacted'],
      ['Compaction failed: Already compacted', 'compaction-failed'],
    ])
    expect(rec.timeline.at(-1)?.isError).toBe(true)
  })

  test('run lifecycle drives working/idle and current tool', () => {
    const r = new SessionRegistry(() => 5)
    const rec = r.connect(info)
    r.applyEvent('s1', { kind: 'run_start', at: 5 })
    expect(statusOf(rec)).toBe('working')
    r.applyEvent('s1', { kind: 'tool_start', toolCallId: 't', toolName: 'bash', summary: 'bun test', detail: 'bun test' })
    expect(rec.currentTool).toBe('bash bun test')
    r.applyEvent('s1', { kind: 'tool_end', toolCallId: 't', toolName: 'bash', isError: true, output: '2 failed' })
    expect(rec.currentTool).toBeNull()
    // The output and the failure attach to the call's own line.
    expect(rec.timeline.at(-1)).toMatchObject({ kind: 'tool', text: 'bash bun test', detail: 'bun test', output: '2 failed', isError: true })
    r.applyEvent('s1', { kind: 'turn_done', summary: 's', fullText: 'full', costUsd: 0.1, durationMs: 10 })
    expect(statusOf(rec)).toBe('idle')
    expect(rec.lastTurnText).toBe('full')
  })

  test('approvals make the session waiting until resolved', () => {
    const r = new SessionRegistry()
    const rec = r.connect(info)
    r.applyEvent('s1', { kind: 'approval_waiting', toolCallId: 't', toolName: 'bash' })
    expect(statusOf(rec)).toBe('waiting')
    r.applyEvent('s1', { kind: 'approval_resolved', toolCallId: 't', approved: true })
    expect(statusOf(rec)).toBe('idle')
  })

  test('background jobs: the running list replaces the last one, and each finished job leaves a done/failed line', () => {
    const r = new SessionRegistry()
    const rec = r.connect(info)
    const job = { id: 'bg_1', type: 'bash', label: 'sleep 45 && echo build-done', owner: 'Main', startedAt: 1_000 }
    r.applyEvent('s1', { kind: 'jobs', running: [job], finished: [] })
    expect(rec.jobs).toEqual([job])
    expect(statusOf(rec)).toBe('idle')
    r.applyEvent('s1', { kind: 'jobs', running: [], finished: [{ ...job, status: 'completed', endedAt: 46_000 }, { ...job, id: 'bg_2', status: 'failed', endedAt: 3_000 }] })
    expect(rec.jobs).toEqual([])
    expect(rec.timeline.map(t => [t.text, t.badge, Boolean(t.isError)])).toEqual([
      ['Background job done · 45s · sleep 45 && echo build-done', 'job-done', false],
      ['Background job failed · 2s · sleep 45 && echo build-done', 'job-failed', true],
    ])
    r.applyEvent('s1', { kind: 'jobs', running: [job], finished: [] })
    r.disconnect('s1')
    expect(rec.jobs).toEqual([])
  })

  test('offline sessions leave the list 24 h after going offline, or when swiped away; live ones stay', () => {
    let now = 0
    const r = new SessionRegistry(() => now)
    r.connect(info)
    r.connect({ ...info, sessionId: 's2' })
    r.connect({ ...info, sessionId: 's3' })
    expect(r.forget('s1')).toBe(false)
    now = 1_000
    r.disconnect('s1')
    r.disconnect('s2')
    expect(r.forget('s2')).toBe(true)
    now = 1_000 + 24 * 3600_000
    expect(r.list().map(s => s.info.sessionId).sort()).toEqual(['s1', 's3'])
    // Back before the deadline: it is live again and stays.
    r.connect(info)
    now += 48 * 3600_000
    expect(r.list().map(s => s.info.sessionId).sort()).toEqual(['s1', 's3'])
    r.disconnect('s1')
    now += 24 * 3600_000 + 1
    expect(r.list().map(s => s.info.sessionId)).toEqual(['s3'])
  })

  test('keeps every running subagent but only the 20 newest finished ones', () => {
    const r = new SessionRegistry()
    const rec = r.connect(info)
    const agent = (n: number, status: 'running' | 'done') => ({ id: `a${n}`, name: 'task', parentId: 'Main', model: 'm', status, activity: '', intent: '', startedAt: n, endedAt: status === 'done' ? n : null })
    r.applyEvent('s1', { kind: 'subagent', agent: agent(0, 'running') })
    for (let n = 1; n <= 25; n++) r.applyEvent('s1', { kind: 'subagent', agent: agent(n, 'done') })
    expect(rec.subagents.has('a0')).toBe(true)
    expect([...rec.subagents.values()].filter(s => s.status === 'done').map(s => s.id)).toEqual(Array.from({ length: 20 }, (_, i) => `a${i + 6}`))
  })

  test('settleRequest is first-answer-wins', () => {
    const r = new SessionRegistry()
    r.connect(info)
    r.addRequest('s1', 'q1', { kind: 'ask', html: '' })
    expect(r.settleRequest('s1', 'q1')?.requestId).toBe('q1')
    expect(r.settleRequest('s1', 'q1')).toBeUndefined()
  })
  test('revision increases across connect, events, requests, disconnect, and reconnect', () => {
    const r = new SessionRegistry()
    const rec = r.connect(info)
    expect(rec.rev).toBeGreaterThan(0)
    let rev = rec.rev

    r.applyEvent('s1', { kind: 'tool_start', toolCallId: 't', toolName: 'bash', summary: 'test', detail: 'test' })
    expect(rec.rev).toBeGreaterThan(rev)
    rev = rec.rev

    r.addRequest('s1', 'q1', { kind: 'ask', html: '' })
    expect(rec.rev).toBeGreaterThan(rev)
    rev = rec.rev

    r.settleRequest('s1', 'q1')
    expect(rec.rev).toBeGreaterThan(rev)
    rev = rec.rev

    r.disconnect('s1')
    expect(rec.rev).toBeGreaterThan(rev)
    rev = rec.rev

    r.connect(info)
    expect(rec.rev).toBeGreaterThan(rev)
  })

  test('setSummary stores text and bumps revision', () => {
    const r = new SessionRegistry()
    const rec = r.connect(info)
    expect(rec.lastSummary).toBe('')
    const rev = rec.rev

    r.setSummary('s1', 'A short summary')

    expect(rec.lastSummary).toBe('A short summary')
    expect(rec.rev).toBeGreaterThan(rev)
  })

  test('markViewed records the current time without bumping revision', () => {
    let now = 1
    const r = new SessionRegistry(() => now)
    const rec = r.connect(info)
    expect(rec.viewedAt).toBe(0)
    const rev = rec.rev
    now = 42

    r.markViewed('s1')

    expect(rec.viewedAt).toBe(42)
    expect(rec.rev).toBe(rev)
  })


  test('timeline is bounded', () => {
    const r = new SessionRegistry(() => 0, 3)
    const rec = r.connect(info)
    for (const t of ['a', 'b', 'c', 'd']) r.applyEvent('s1', { kind: 'user_message', text: t })
    expect(rec.timeline.map(t => t.text)).toEqual(['b', 'c', 'd'])
  })

  test('list is ordered by last activity, newest first; unknown ids are ignored', () => {
    let now = 1
    const r = new SessionRegistry(() => now)
    r.connect(info)
    now = 2
    r.connect({ ...info, sessionId: 's2' })
    expect(r.list().map(x => x.info.sessionId)).toEqual(['s2', 's1'])
    expect(r.applyEvent('nope', { kind: 'user_message', text: 'x' })).toBeUndefined()
  })

  test('last activity is the last exchange: a reconnect takes it from the resent history; status, usage, todos, subagents and running jobs do not move it', () => {
    let now = 10_000
    const r = new SessionRegistry(() => now)
    const rec = r.connect(info)
    r.applyEvent('s1', { kind: 'assistant_message', text: 'done' })
    expect(rec.lastActivity).toBe(10_000)
    now = 20_000
    r.applyEvent('s1', { kind: 'state', model: 'a/opus', thinking: 'high', modes: 'none' })
    r.applyEvent('s1', { kind: 'usage', usage: { costUsd: 1, contextPercent: 40 } })
    r.applyEvent('s1', { kind: 'todos', phases: [] })
    r.applyEvent('s1', { kind: 'jobs', running: [], finished: [] })
    r.applyEvent('s1', { kind: 'subagent', agent: { id: 'A', name: 'task', parentId: 'Main', model: 'm', status: 'running', activity: '', intent: '', startedAt: now, endedAt: null } })
    expect(rec.lastActivity).toBe(10_000)
    // The daemon restarts or the session reconnects: the history's own timestamps decide, not the reconnect.
    now = 90_000
    r.disconnect('s1')
    r.connect(info)
    r.applyEvent('s1', { kind: 'history', reason: 'reconnect', items: [{ at: 4_000, kind: 'user', text: 'hi' }, { at: 7_000, kind: 'assistant', text: 'done' }] })
    expect(rec.lastActivity).toBe(7_000)
    now = 95_000
    r.applyEvent('s1', { kind: 'user_message', text: 'next' })
    expect(rec.lastActivity).toBe(95_000)
  })
})
