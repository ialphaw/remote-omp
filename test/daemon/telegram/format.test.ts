import { describe, expect, test } from 'bun:test'
import { SessionRegistry } from '../../../src/daemon/registry'
import {
  errorCard, escapeHtml, finishedCard, formatCost, formatDuration, htmlToPlain, needsYouCard, needsYouText, redact, truncate,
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

describe('Telegram text helpers', () => {
  test('escapes HTML, truncates, and formats duration/cost', () => {
    expect(escapeHtml('<a & b>')).toBe('&lt;a &amp; b&gt;')
    expect(truncate('abcdef', 4)).toBe('abc…')
    expect(truncate('abc', 4)).toBe('abc')
    expect(formatDuration(38_000)).toBe('38s')
    expect(formatDuration(252_000)).toBe('4m12s')
    expect(formatDuration(3_720_000)).toBe('1h02m')
    expect(formatCost(0.384)).toBe('$0.38')
    expect(formatCost(0)).toBe('$0.00')
    expect(htmlToPlain('<b>a &lt; b</b> &amp; c')).toBe('a < b & c')
  })

  test('renders concise, escaped status cards', () => {
    expect(finishedCard('a <b>', 252_000, 0.384, 'Fixed & tested'))
      .toBe('✅ <b>a &lt;b&gt;</b> finished · 4m12s · $0.38\nFixed &amp; tested')
    expect(finishedCard('job', 0, 0, '')).toBe('✅ <b>job</b> finished · 0s · $0.00')
    expect(finishedCard('job', 0, 0, 'Started it', ['sleep 45 && echo <done>']))
      .toBe('✅ <b>job</b> finished · 0s · $0.00\nStarted it\n⏳ Waiting for background job: sleep 45 &amp;&amp; echo &lt;done&gt;')
    expect(finishedCard('job', 0, 0, '', ['a', 'b'])).toBe('✅ <b>job</b> finished · 0s · $0.00\n⏳ Waiting for 2 background jobs')
    expect(needsYouCard('job', 'Name')).toBe('🟡 <b>job</b> needs you\nName')
    const error = errorCard('job', `API_KEY=abcdef123 ${'x'.repeat(300)}`)
    expect(error).toStartWith('🔴 <b>job</b> error\n')
    expect(error.split('\n')[1]!.length).toBeLessThanOrEqual(200)
    expect(error).not.toContain('abcdef123')
  })

  test('needsYouText describes ask, plan, approval, or no pending work', () => {
    const registry = new SessionRegistry(() => 0)
    const rec = registry.connect({ sessionId: 's1', title: 'job', cwd: '/p', model: 'm', thinking: 'h' })
    expect(needsYouText(rec)).toBeNull()
    registry.addRequest('s1', 'q', { kind: 'ask', html: '<form><label>Name <input name="n"></label></form>' })
    expect(needsYouText(rec)).toBe('Name')

    rec.requests.clear()
    registry.addRequest('s1', 'p', { kind: 'plan', reviewId: 'r', title: 'Release', planContent: '', choices: [] })
    expect(needsYouText(rec)).toBe('Review plan: Release')

    rec.requests.clear()
    registry.applyEvent('s1', { kind: 'approval_waiting', toolCallId: 't', toolName: 'bash' })
    expect(needsYouText(rec)).toBe('Approve bash on the Mac')
  })

  test('asks use the first description line and cap it at 160 characters', () => {
    const registry = new SessionRegistry(() => 0)
    const rec = registry.connect({ sessionId: 's1', title: 'job', cwd: '/p', model: 'm', thinking: 'h' })
    registry.addRequest('s1', 'q', { kind: 'ask', html: `<form><p>${'Choose '.repeat(30)}</p><label>Name <input name="n"></label></form>` })
    expect(needsYouText(rec)?.length).toBe(160)
    expect(needsYouText(rec)).toStartWith('Choose Choose')
  })
  test('asks ignore empty and fieldset paragraphs when choosing the field label', () => {
    const registry = new SessionRegistry(() => 0)
    const rec = registry.connect({ sessionId: 's1', title: 'job', cwd: '/p', model: 'm', thinking: 'h' })
    registry.addRequest('s1', 'q', { kind: 'ask', html: '<form><p> </p><label>Name <input name="n"></label></form>' })
    expect(needsYouText(rec)).toBe('Name')

    rec.requests.clear()
    registry.addRequest('s1', 'q2', { kind: 'ask', html: '<form><fieldset><p>Not an intro</p><legend>Store</legend><label><input type="radio" name="s" value="redis"> Redis</label></fieldset></form>' })
    expect(needsYouText(rec)).toBe('Store')
  })

})
