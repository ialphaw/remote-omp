import { describe, expect, test } from 'bun:test'
import { SessionRegistry } from '../../../src/daemon/registry'
import {
  doneStatusText, escapeHtml, formatCost, formatDuration, redact, splitMessage, statusText, todoProgress, turnDoneText, truncate,
} from '../../../src/daemon/telegram/format'

describe('redact', () => {
  test('stays fast on long identifier-like runs', () => {
    for (const input of ['a'.repeat(20_000), 'token'.repeat(1_000), `${'x'.repeat(10_000)} DB_PASSWORD=hunter22`]) {
      const t0 = performance.now()
      redact(input)
      expect(performance.now() - t0).toBeLessThan(50)
    }
    expect(redact(`${'x'.repeat(10_000)} DB_PASSWORD=hunter22`)).toEndWith('DB_PASSWORD=[redacted]')
  })
  test('masks common secret shapes', () => {
    expect(redact('token 123456789:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA end')).toBe('token [redacted] end')
    expect(redact('key sk-ant-api03-abcdefghijklmnopqrstu')).toBe('key [redacted]')
    expect(redact('ghp_abcdefghijklmnopqrstuvwxyz0123456789')).toBe('[redacted]')
    expect(redact('glpat-abcdefghijklmnopqrstu')).toBe('[redacted]')
    expect(redact('AKIAABCDEFGHIJKLMNOP')).toBe('[redacted]')
    expect(redact('password: hunter22')).toBe('password: [redacted]')
    expect(redact('API_KEY="abcdef123"')).toBe('API_KEY=[redacted]')
    expect(redact('nothing secret here')).toBe('nothing secret here')
  })
  test('masks env-style secret names and bearer credentials', () => {
    expect(redact('export DB_PASSWORD=hunter2222 OPENAI_API_KEY=abcdef123456 GITHUB_TOKEN=abcdefghijk AWS_SECRET_ACCESS_KEY=accesssecret123 Authorization: Bearer abcdefghijklmnop'))
      .toBe('export DB_PASSWORD=[redacted] OPENAI_API_KEY=[redacted] GITHUB_TOKEN=[redacted] AWS_SECRET_ACCESS_KEY=[redacted] Authorization: Bearer [redacted]')
  })
})

describe('text helpers', () => {
  test('escapeHtml, truncate, duration, cost', () => {
    expect(escapeHtml('<a & b>')).toBe('&lt;a &amp; b&gt;')
    expect(truncate('abcdef', 4)).toBe('abc…')
    expect(truncate('abc', 4)).toBe('abc')
    expect(formatDuration(38_000)).toBe('38s')
    expect(formatDuration(252_000)).toBe('4m12s')
    expect(formatDuration(3_720_000)).toBe('1h02m')
    expect(formatCost(0.384)).toBe('$0.38')
    expect(formatCost(0)).toBe('$0.00')
  })

  test('splitMessage prefers newline boundaries and respects the max', () => {
    const parts = splitMessage(`${'a'.repeat(6)}\n${'b'.repeat(6)}`, 10)
    expect(parts).toEqual(['aaaaaa', 'bbbbbb'])
    expect(splitMessage('x'.repeat(25), 10)).toEqual(['x'.repeat(10), 'x'.repeat(10), 'x'.repeat(5)])
  })

  test('todoProgress counts done tasks and names the active one', () => {
    expect(todoProgress([{ name: 'P', tasks: [{ content: 'a', status: 'completed' }, { content: 'b', status: 'in_progress' }, { content: 'c', status: 'pending' }] }]))
      .toBe('1/3 · b')
    expect(todoProgress([])).toBe('')
  })
})

describe('status and notifications', () => {
  test('statusText shows elapsed, tool, todos and cost', () => {
    const r = new SessionRegistry(() => 0)
    const rec = r.connect({ sessionId: 's', title: 't', cwd: '/c', model: 'm', thinking: 'h' })
    r.applyEvent('s', { kind: 'run_start', at: 0 })
    r.applyEvent('s', { kind: 'tool_start', toolCallId: 'x', toolName: 'bash', summary: 'bun test' })
    r.applyEvent('s', { kind: 'usage', usage: { costUsd: 0.5, contextPercent: 40 } })
    expect(statusText(rec, 65_000)).toBe('⏳ working · 1m05s\n🔧 bash bun test\n💲 $0.50 · ctx 40%')
  })

  test('done status and turn-done notification', () => {
    const ev = { kind: 'turn_done' as const, summary: 'Fixed <b>', fullText: 'Fixed <b>', costUsd: 0.38, durationMs: 252_000 }
    expect(doneStatusText(ev)).toBe('✔ done · 4m12s · $0.38')
    expect(turnDoneText('jange', ev)).toBe('✅ <b>jange</b> · turn done · 4m12s · $0.38\n\nFixed &lt;b&gt;')
    expect(turnDoneText('j', { ...ev, summary: '' })).toBe('✅ <b>j</b> · turn done · 4m12s · $0.38\n\n<i>(no text reply)</i>')
  })
})
