import { expect, test } from 'bun:test'
import { SessionRegistry } from '../../src/daemon/registry'

const info = { sessionId: 's1', title: 't', cwd: '/c', model: 'm', thinking: 'h' }

test('history replaces the timeline, so a reconnect does not duplicate it', () => {
  const r = new SessionRegistry(() => 0, 3)
  const rec = r.connect(info)
  r.applyEvent('s1', { kind: 'user_message', text: 'live before reconnect' })
  const items = [
    { at: 1, kind: 'user' as const, text: 'a' },
    { at: 2, kind: 'tool' as const, text: 'bash ls' },
    { at: 3, kind: 'assistant' as const, text: 'b' },
    { at: 4, kind: 'user' as const, text: 'c' },
  ]
  r.applyEvent('s1', { kind: 'history', reason: 'remote_on', items })
  r.applyEvent('s1', { kind: 'history', reason: 'reconnect', items })
  expect(rec.timeline.map(({ id: _id, ...t }) => t)).toEqual([
    { at: 2, kind: 'tool', text: 'bash ls' },
    { at: 3, kind: 'assistant', text: 'b' },
    { at: 4, kind: 'user', text: 'c' },
  ])
  expect(new Set(rec.timeline.map(t => t.id)).size).toBe(3)
})
