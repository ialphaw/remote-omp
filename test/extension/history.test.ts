import { describe, expect, test } from 'bun:test'
import { historyFromEntries, RemoteController, toolDetail, toolImages, toolOutput, type Host } from '../../src/extension/controller'
import { encode } from '../../src/protocol/messages'
import type { ExtToDaemon } from '../../src/protocol/messages'

const at = (s: string) => `2026-11-18T08:00:${s}.000Z`
const ENTRIES = [
  { type: 'model_change', timestamp: at('00'), model: 'x' },
  { type: 'message', timestamp: at('01'), message: { role: 'user', content: [{ type: 'text', text: 'run echo hi' }] } },
  { type: 'custom', timestamp: at('02') },
  { type: 'message', timestamp: at('03'), message: { role: 'assistant', content: [{ type: 'toolCall', id: 'call1', name: 'bash', arguments: { command: 'echo hi', i: 'Echoing' } }] } },
  { type: 'message', timestamp: at('04'), message: { role: 'toolResult', toolCallId: 'call1', toolName: 'bash', isError: true, content: [{ type: 'text', text: '\u001b[31mhi\u001b[0m\n' }] } },
  { type: 'message', timestamp: at('05'), message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'hmm' }, { type: 'text', text: 'It printed hi.' }] } },
  { type: 'message', timestamp: at('06'), message: { role: 'user', content: '   ' } },
]

describe('historyFromEntries', () => {
  test('a session full of screenshots still fits one socket line: only the newest images up to the budget stay', () => {
    const png = 'A'.repeat(1_500_000)
    const entries = Array.from({ length: 6 }, (_, n) => [
      { type: 'message', timestamp: '2026-12-04T10:00:00Z', message: { role: 'assistant', content: [{ type: 'toolCall', id: `t${n}`, name: 'browser', arguments: { action: 'screenshot' } }] } },
      { type: 'message', message: { role: 'toolResult', toolCallId: `t${n}`, content: [{ type: 'image', data: png, mimeType: 'image/png' }] } },
    ]).flat()
    const items = historyFromEntries(entries)
    expect(items.map(i => i.images?.length ?? 0)).toEqual([0, 0, 0, 0, 0, 1])
    const line = encode({ type: 'event', event: { kind: 'history', reason: 'reconnect', items } })
    expect(line.length).toBeLessThan(4 * 1024 * 1024)
  })

  test('keeps prompts, assistant text and tool calls in order, with each call and its cleaned-up output', () => {
    expect(historyFromEntries(ENTRIES)).toEqual([
      { at: Date.parse(at('01')), kind: 'user', text: 'run echo hi' },
      { at: Date.parse(at('03')), kind: 'tool', text: 'bash echo hi', toolCallId: 'call1', detail: 'echo hi', output: 'hi', isError: true },
      { at: Date.parse(at('05')), kind: 'assistant', text: 'It printed hi.' },
    ])
  })

  test('keeps only the newest items up to the limit', () => {
    expect(historyFromEntries(ENTRIES, 2).map(i => i.kind)).toEqual(['tool', 'assistant'])
  })

  test('tolerates malformed entries', () => {
    expect(historyFromEntries([null, 42, { type: 'message' }, { type: 'message', message: { role: 'user', content: 7 } }])).toEqual([])
  })

  test('a mid-run reply written to out:// comes back as an assistant message', () => {
    const entries = [
      { type: 'message', timestamp: at('01'), message: { role: 'assistant', content: [{ type: 'toolCall', id: 'w1', name: 'write', arguments: { path: 'out://reply', content: 'Nothing needed tonight.' } }] } },
      { type: 'message', timestamp: at('02'), message: { role: 'toolResult', toolCallId: 'w1', toolName: 'write', content: [{ type: 'text', text: 'Wrote out://reply' }] } },
    ]
    expect(historyFromEntries(entries)).toEqual([{ at: Date.parse(at('01')), kind: 'assistant', text: 'Nothing needed tonight.' }])
  })
})

describe('tool bodies', () => {
  test('images: keeps png/jpeg/webp/gif up to three, drops svg and oversized ones', () => {
    const img = (mimeType: string, data = 'AAAA') => ({ type: 'image', mimeType, data })
    const result = { content: [{ type: 'text', text: 'Read image file' }, img('image/webp'), img('image/svg+xml'), img('image/png', 'x'.repeat(2_000_001)), img('image/png'), img('image/jpeg'), img('image/gif')] }
    expect(toolImages(result)).toEqual([{ mimeType: 'image/webp', data: 'AAAA' }, { mimeType: 'image/png', data: 'AAAA' }, { mimeType: 'image/jpeg', data: 'AAAA' }])
    expect(toolImages({ content: 'text only' })).toEqual([])
  })

  test('history and tool_end carry a read image', () => {
    const entries = [
      { type: 'message', timestamp: at('01'), message: { role: 'assistant', content: [{ type: 'toolCall', id: 'r1', name: 'read', arguments: { path: '/tmp/a.png' } }] } },
      { type: 'message', timestamp: at('02'), message: { role: 'toolResult', toolCallId: 'r1', content: [{ type: 'text', text: 'Read image file [image/png]' }, { type: 'image', mimeType: 'image/png', data: 'iVBO' }] } },
    ]
    expect(historyFromEntries(entries)[0]?.images).toEqual([{ mimeType: 'image/png', data: 'iVBO' }])
    const sent: ExtToDaemon[] = []
    new RemoteController({} as unknown as Host, m => { sent.push(m) }).onToolEnd('r1', 'read', false, { content: [{ type: 'image', mimeType: 'image/png', data: 'iVBO' }] })
    expect(sent[0]).toMatchObject({ event: { kind: 'tool_end', images: [{ mimeType: 'image/png', data: 'iVBO' }] } })
  })

  test('detail shows a shell command as-is and other calls as JSON without intent fields', () => {
    expect(toolDetail({ command: 'ls -la', i: 'Listing' })).toBe('ls -la')
    expect(toolDetail({ language: 'js', title: 'Close tab', code: 'await x()', i: 'Closing' })).toBe('{\n  "language": "js",\n  "title": "Close tab",\n  "code": "await x()"\n}')
    expect(toolDetail({ i: 'only intent' })).toBe('')
  })

  test('output strips colour codes and caps very long results', () => {
    expect(toolOutput({ content: [{ type: 'text', text: '\u001b[32mok\u001b[0m\n\n' }] })).toBe('ok')
    const long = toolOutput({ content: [{ type: 'text', text: 'x'.repeat(5000) }] })
    expect(long.startsWith('x'.repeat(4000))).toBe(true)
    expect(long).toEndWith('… 1000 more characters on the Mac')
  })

  test('tool_end carries the output', () => {
    const sent: ExtToDaemon[] = []
    const c = new RemoteController({} as unknown as Host, m => { sent.push(m) })
    c.onToolEnd('t', 'bash', true, { content: [{ type: 'text', text: 'boom' }] })
    expect(sent).toEqual([{ type: 'event', event: { kind: 'tool_end', toolCallId: 't', toolName: 'bash', isError: true, output: 'boom' } }])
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
      jobs: () => [],
      isIdle: () => true,
    } as unknown as Host
    new RemoteController(host, m => { sent.push(m) }).hello('remote_on')
    expect(sent.map(m => m.type === 'event' ? m.event.kind : m.type)).toEqual(['hello', 'state', 'history', 'usage'])
    const history = sent.find(m => m.type === 'event' && m.event.kind === 'history')
    expect(history?.type === 'event' && history.event).toMatchObject({ kind: 'history', reason: 'remote_on', items: [{ kind: 'user' }, { kind: 'tool' }, { kind: 'assistant' }] })
    expect(sent.at(-1)).toEqual({ type: 'event', event: { kind: 'usage', usage: { costUsd: 1.25, contextPercent: 10 } } })
  })
})
