import { expect, test } from 'bun:test'
import { SessionRegistry } from '../../src/daemon/registry'
import { statusText } from '../../src/daemon/telegram/format'
import type { SubagentInfo } from '../../src/protocol/messages'

const info = { sessionId: 's1', title: 't', cwd: '/c', model: 'm', thinking: 'h' }
const agent = (id: string, status: SubagentInfo['status'], activity = ''): SubagentInfo =>
  ({ id, name: 'task', parentId: 'Main', model: 'm', status, activity, startedAt: 0, endedAt: null })

test('registry keeps a bounded transcript per subagent and clears subagents on reconnect', () => {
  const r = new SessionRegistry(() => 0)
  const rec = r.connect(info)
  r.applyEvent('s1', { kind: 'subagent', agent: agent('A', 'running') })
  for (let i = 0; i < 60; i++) r.applyEvent('s1', { kind: 'subagent_message', id: 'A', text: `m${i}` })
  r.applyEvent('s1', { kind: 'subagent', agent: agent('A', 'running', 'bash ls') })
  r.applyEvent('s1', { kind: 'subagent_message', id: 'zzz', text: 'ignored' })
  const s = rec.subagents.get('A')!
  expect(s.activity).toBe('bash ls')
  expect(s.timeline).toHaveLength(50)
  expect(s.timeline[0]).toBe('m10')
  expect(rec.subagents.size).toBe(1)
  r.connect(info)
  expect(rec.subagents.size).toBe(0)
})

test('status text counts running subagents', () => {
  const r = new SessionRegistry(() => 0)
  const rec = r.connect(info)
  r.applyEvent('s1', { kind: 'run_start', at: 0 })
  r.applyEvent('s1', { kind: 'subagent', agent: agent('A', 'running') })
  r.applyEvent('s1', { kind: 'subagent', agent: agent('B', 'done') })
  expect(statusText(rec, 0)).toBe('⏳ working · 0s\n🤖 1 subagent running\n💲 $0.00')
})
