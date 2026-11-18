import { describe, expect, test } from 'bun:test'
import { SessionRegistry, statusOf } from '../../src/daemon/registry'

const info = { sessionId: 's1', title: 'jange', cwd: '/p/jange', model: 'a/opus', thinking: 'high' }

describe('SessionRegistry', () => {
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

  test('settleRequest is first-answer-wins', () => {
    const r = new SessionRegistry()
    r.connect(info)
    r.addRequest('s1', 'q1', { kind: 'ask', html: '' })
    expect(r.settleRequest('s1', 'q1')?.requestId).toBe('q1')
    expect(r.settleRequest('s1', 'q1')).toBeUndefined()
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
})
