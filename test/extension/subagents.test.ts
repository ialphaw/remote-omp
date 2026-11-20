import { expect, test } from 'bun:test'
import { RemoteController, type Host } from '../../src/extension/controller'
import type { ExtToDaemon } from '../../src/protocol/messages'

const host = {
  sessionInfo: () => ({ sessionId: 's', title: 't', cwd: '/', model: 'm', thinking: 'h' }),
  modes: () => 'none',
  contextPercent: () => null,
} as unknown as Host

const base = { id: 'Grass', name: 'task', parentId: 'Main', model: 'openai/gpt', startedAt: 100 }

test('tracks a subagent from start through tools, messages and end', () => {
  const sent: ExtToDaemon[] = []
  let now = 100
  const c = new RemoteController(host, m => { sent.push(m) }, () => now)
  c.onSubagentStart({ id: 'Grass', name: 'task', parentId: 'Main' }, 'openai/gpt')
  c.onSubagentTool('Grass', 'bash', { command: 'echo hi' }, 'Inspect production deployments')
  c.onSubagentTool('Grass', 'read', { path: 'a.ts' })
  c.onSubagentTurnEnd('Grass', { role: 'assistant', content: [{ type: 'text', text: 'hi' }] })
  now = 300
  c.onSubagentEnd('Grass', [{ role: 'assistant', content: [{ type: 'text', text: 'hi' }] }])
  expect(sent.flatMap(m => (m.type === 'event' ? [m.event] : []))).toEqual([
    { kind: 'subagent', agent: { ...base, status: 'running', activity: '', intent: '', endedAt: null } },
    { kind: 'subagent', agent: { ...base, status: 'running', activity: 'bash echo hi', intent: 'Inspect production deployments', endedAt: null } },
    // A call without an intent keeps the last description.
    { kind: 'subagent', agent: { ...base, status: 'running', activity: 'read a.ts', intent: 'Inspect production deployments', endedAt: null } },
    { kind: 'subagent_message', id: 'Grass', text: 'hi' },
    { kind: 'subagent', agent: { ...base, status: 'done', activity: '', intent: 'Inspect production deployments', endedAt: 300 } },
  ])
})

test('an errored subagent ends as failed; unknown ids are ignored', () => {
  const sent: ExtToDaemon[] = []
  const c = new RemoteController(host, m => { sent.push(m) })
  c.onSubagentTool('nope', 'bash', {})
  c.onSubagentStart({ id: 'A', name: 'task' }, 'm')
  c.onSubagentEnd('A', [{ role: 'assistant', content: [], stopReason: 'error', errorMessage: 'x' }])
  expect(sent).toHaveLength(2)
  const last = sent.at(-1)
  expect(last?.type === 'event' && last.event.kind === 'subagent' ? last.event.agent : null).toMatchObject({ id: 'A', parentId: null, status: 'failed' })
})
