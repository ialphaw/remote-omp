import { describe, expect, test } from 'bun:test'
import { historyFromEntries, RemoteController, type Host } from '../../src/extension/controller'
import type { ExtToDaemon } from '../../src/protocol/messages'

const at = (s: string) => `2026-11-18T08:00:${s}.000Z`
const ENTRIES = [
  { type: 'model_change', timestamp: at('00'), model: 'x' },
  { type: 'message', timestamp: at('01'), message: { role: 'user', content: [{ type: 'text', text: 'run echo hi' }] } },
  { type: 'custom', timestamp: at('02') },
  { type: 'message', timestamp: at('03'), message: { role: 'assistant', content: [{ type: 'toolCall', name: 'bash', arguments: { command: 'echo hi' } }] } },
  { type: 'message', timestamp: at('04'), message: { role: 'toolResult', toolName: 'bash', content: [{ type: 'text', text: 'hi' }] } },
  { type: 'message', timestamp: at('05'), message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'hmm' }, { type: 'text', text: 'It printed hi.' }] } },
  { type: 'message', timestamp: at('06'), message: { role: 'user', content: '   ' } },
]

describe('historyFromEntries', () => {
  test('keeps user prompts, assistant text and tool calls in order; skips the rest', () => {
    expect(historyFromEntries(ENTRIES)).toEqual([
      { at: Date.parse(at('01')), kind: 'user', text: 'run echo hi' },
      { at: Date.parse(at('03')), kind: 'tool', text: 'bash echo hi' },
      { at: Date.parse(at('05')), kind: 'assistant', text: 'It printed hi.' },
    ])
  })

  test('keeps only the newest items up to the limit', () => {
    expect(historyFromEntries(ENTRIES, 2).map(i => i.kind)).toEqual(['tool', 'assistant'])
  })

  test('tolerates malformed entries', () => {
    expect(historyFromEntries([null, 42, { type: 'message' }, { type: 'message', message: { role: 'user', content: 7 } }])).toEqual([])
  })
})

describe('hello', () => {
  test('sends history with the reason and the session cost so far', () => {
    const sent: ExtToDaemon[] = []
    const host = {
      sessionInfo: () => ({ sessionId: 's1', title: 't', cwd: '/', model: 'm', thinking: 'h' }),
      modes: () => 'none',
      contextUsage: () => ({ contextPercent: 10 }),
      history: () => ENTRIES,
      sessionCost: () => 1.25,
    } as unknown as Host
    new RemoteController(host, m => { sent.push(m) }).hello('remote_on')
    expect(sent.map(m => m.type === 'event' ? m.event.kind : m.type)).toEqual(['hello', 'state', 'history', 'usage'])
    const history = sent.find(m => m.type === 'event' && m.event.kind === 'history')
    expect(history?.type === 'event' && history.event).toMatchObject({ kind: 'history', reason: 'remote_on', items: [{ kind: 'user' }, { kind: 'tool' }, { kind: 'assistant' }] })
    expect(sent.at(-1)).toEqual({ type: 'event', event: { kind: 'usage', usage: { costUsd: 1.25, contextPercent: 10 } } })
  })
})
