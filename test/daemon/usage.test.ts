import { Database } from 'bun:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, test } from 'bun:test'
import { buildUsage, ompAccounts, ompUsage } from '../../src/daemon/usage'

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
  disabledCredentials: [{ id: 17, provider: 'anthropic', email: 'Work@x.com', cause: 'manually disabled', accountId: 'acct-2' }],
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
    expect(off).toMatchObject({ email: 'Work@x.com', note: 'manually disabled', asOf: NOW - 2 * HOUR, id: 17, enabled: false, needsLogin: false })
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

describe('ompAccounts', () => {
  /** OMP's credential table and its change-revision trigger, which tells running OMP processes to reload logins. */
  function credentialDb() {
    const dir = mkdtempSync(join(tmpdir(), 'romp-auth-'))
    const path = join(dir, 'agent.db')
    const db = new Database(path)
    db.run(`CREATE TABLE auth_credentials (id INTEGER PRIMARY KEY, provider TEXT NOT NULL, credential_type TEXT NOT NULL, data TEXT NOT NULL,
      disabled_cause TEXT DEFAULT NULL, identity_key TEXT, created_at INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL DEFAULT 0)`)
    db.run('CREATE TABLE auth_change_revision (id INTEGER PRIMARY KEY, revision INTEGER NOT NULL)')
    db.run('INSERT INTO auth_change_revision VALUES (1, 0)')
    db.run('CREATE TRIGGER bump AFTER UPDATE ON auth_credentials BEGIN UPDATE auth_change_revision SET revision = revision + 1 WHERE id = 1; END')
    db.run(`INSERT INTO auth_credentials (id, provider, credential_type, data, disabled_cause) VALUES
      (2, 'openai-codex', 'oauth', '{"access":"tok"}', NULL),
      (17, 'anthropic', 'oauth', '{}', 'manually disabled by user 2026-11-23'),
      (19, 'anthropic', 'oauth', '{}', 'oauth refresh failed: invalid_grant')`)
    const read = () => ({
      causes: Object.fromEntries((db.query('SELECT id, disabled_cause AS c FROM auth_credentials').all() as { id: number; c: string | null }[]).map(r => [r.id, r.c])),
      revision: (db.query('SELECT revision FROM auth_change_revision').get() as { revision: number }).revision,
    })
    return { path, read, done: () => { db.close(); rmSync(dir, { recursive: true, force: true }) } }
  }

  test('off writes OMP\'s "manually disabled" cause, on clears it; running OMP sessions see the revision change', () => {
    const t = credentialDb()
    try {
      const accounts = ompAccounts(t.path, () => new Date(2026, 10, 24))
      expect(accounts.setEnabled(2, false)).toEqual({ ok: true })
      expect(accounts.setEnabled(17, true)).toEqual({ ok: true })
      expect(t.read()).toEqual({ causes: { 2: 'manually disabled by user 2026-11-24', 17: null, 19: 'oauth refresh failed: invalid_grant' }, revision: 2 })
      // Already in that state: nothing written.
      expect(accounts.setEnabled(17, true)).toEqual({ ok: true })
      expect(t.read().revision).toBe(2)
    } finally { t.done() }
  })

  test('an account whose sign-in expired is not turned on (it would only fail); an unknown one is refused', () => {
    const t = credentialDb()
    try {
      const accounts = ompAccounts(t.path)
      expect(accounts.setEnabled(19, true)).toEqual({ ok: false, error: 'its sign-in expired; run omp login anthropic on the Mac' })
      expect(accounts.setEnabled(99, false)).toEqual({ ok: false, error: 'that account is no longer in OMP' })
      expect(t.read().revision).toBe(0)
    } finally { t.done() }
  })
})
