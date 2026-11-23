import { describe, expect, test } from 'bun:test'
import { buildUsage, ompUsage } from '../../src/daemon/usage'

const HOUR = 3_600_000
const NOW = 1_800_000_000_000

const live = {
  generatedAt: NOW,
  reports: [
    { provider: 'openai-codex', fetchedAt: NOW - 1000, metadata: { email: 'me@x.com', planType: 'plus', accountId: 'acct-secret' }, limits: [
      { id: 'openai-codex:primary', label: '5 hours', window: { label: '5 hours', durationMs: 5 * HOUR, resetsAt: NOW + HOUR }, amount: { usedFraction: 0.4 }, status: 'ok' },
    ] },
    { provider: 'anthropic', fetchedAt: NOW - 2000, resetCredits: { availableCount: 3 }, metadata: { email: 'me@x.com', orgId: 'org-secret' }, limits: [
      { id: 'anthropic:7d:fable', label: 'Claude 7 Day (Fable)', scope: { tier: 'fable' }, window: { label: '7 Day', durationMs: 168 * HOUR, resetsAt: NOW + 24 * HOUR }, amount: { usedFraction: 1 }, status: 'exhausted' },
    ] },
  ],
  disabledCredentials: [{ provider: 'anthropic', email: 'Work@x.com', cause: 'manually disabled', accountId: 'acct-2' }],
}
const history = { entries: [
  { recordedAt: NOW - 30 * HOUR, provider: 'openai-codex', email: 'me@x.com', limitId: 'openai-codex:primary', usedFraction: 0.9 },
  { recordedAt: NOW - 3.8 * HOUR, provider: 'openai-codex', email: 'me@x.com', limitId: 'openai-codex:primary', usedFraction: 0.1 },
  { recordedAt: NOW - 3.2 * HOUR, provider: 'openai-codex', email: 'me@x.com', limitId: 'openai-codex:primary', usedFraction: 0.2 },
  // The turned-off account: one window still open, one that reset after its last sample.
  { recordedAt: NOW - 2 * HOUR, provider: 'anthropic', email: 'work@x.com', limitId: 'anthropic:7d', windowLabel: '7 Day', usedFraction: 0.64, resetsAt: NOW + 20 * HOUR },
  { recordedAt: NOW - 2 * HOUR, provider: 'anthropic', email: 'work@x.com', limitId: 'anthropic:5h', windowLabel: '5 Hour', usedFraction: 0.9, resetsAt: NOW - HOUR },
] }

describe('buildUsage', () => {
  const view = buildUsage(live, history, NOW)

  test('working accounts first, by name; each limit named the way people say it', () => {
    expect(view.accounts.map(a => [a.name, a.state])).toEqual([['Claude', 'limited'], ['Codex', 'live'], ['Claude', 'off']])
    expect(view.accounts[0]!.limits[0]).toMatchObject({ name: 'Weekly · Fable', used: 1, resetsAt: NOW + 24 * HOUR })
    expect(view.accounts[0]!.savedResets).toBe(3)
    expect(view.accounts[1]).toMatchObject({ plan: 'Plus', limits: [{ name: '5-hour', used: 0.4 }] })
  })

  test('the trend keeps the last sample of each hour, ends at the current number, and drops samples older than a day', () => {
    const trend = view.accounts[1]!.limits[0]!.trend
    expect(trend).toHaveLength(24)
    expect(trend[20]).toBe(0.2)
    expect(trend[23]).toBe(0.4)
    expect(trend.filter(v => v != null)).toEqual([0.2, 0.4])
  })

  test('a turned-off account shows its last numbers; a window that reset since is unknown, not the old number', () => {
    const off = view.accounts[2]!
    expect(off).toMatchObject({ email: 'Work@x.com', note: 'manually disabled', asOf: NOW - 2 * HOUR })
    expect(off.limits.map(l => [l.name, l.used, l.resetsAt])).toEqual([['5-hour', null, null], ['Weekly', 0.64, NOW + 20 * HOUR]])
  })

  test('no account, org or credential ids reach the phone', () => {
    expect(JSON.stringify(view)).not.toMatch(/secret|acct-2/)
  })
})

describe('ompUsage', () => {
  test('serves the last numbers for a minute; refresh asks the providers again', async () => {
    const calls: string[] = []
    let now = NOW
    const source = ompUsage('omp', {
      now: () => now,
      run: async args => {
        calls.push(args.join(' '))
        return args.includes('--history') ? history : args.includes('invalidate') ? null : live
      },
    })
    await Promise.all([source.report(false), source.report(false)])
    now += 30_000
    await source.report(false)
    expect(calls).toEqual(['usage --json', 'usage --history --json --days 7'])
    await source.report(true)
    expect(calls.slice(2)).toEqual(['usage invalidate', 'usage --json', 'usage --history --json --days 7'])
    now += 61_000
    await source.report(false)
    expect(calls).toHaveLength(7)
  })
})
