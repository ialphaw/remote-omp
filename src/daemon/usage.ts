/**
 * Subscription usage (Claude, Codex, …) for the Mini App's Usage screen, read from `omp usage --json` and its hourly
 * history, and turning an account on or off. Only what the screen shows leaves the Mac: no account or org ids, no
 * tokens; an account is named by its row number in OMP's local credential table.
 */
import { Database } from 'bun:sqlite'

export interface UsageLimit {
  id: string
  /** "5-hour", "Weekly", "Weekly · Fable". */
  name: string
  durationMs: number | null
  /** 0..1; null when unknown. */
  used: number | null
  /** Epoch ms; null when the window has not started (nothing used since the last reset). */
  resetsAt: number | null
  status: string
  /** Used fraction over the recent past, oldest first, one value per bucket (null: no sample). */
  trend: Array<number | null>
  trendSpanMs: number
}

export interface UsageAccount {
  provider: string
  /** "Claude", "Codex". */
  name: string
  email: string | null
  plan: string | null
  /** live: fresh numbers; limited: a limit is reached; off: disabled in OMP; stale: no fresh numbers (last known shown). */
  state: 'live' | 'limited' | 'off' | 'stale'
  /** Why the account is off, as OMP recorded it. */
  note: string | null
  /** When the numbers were measured (epoch ms). */
  asOf: number | null
  /** OMP's credential row for the account (local to this Mac); null when OMP did not say. */
  id: number | null
  /** Turned on in OMP: its sessions may use it. */
  enabled: boolean
  /** Off because its sign-in expired: turning it on would not help, `omp login <provider>` does. */
  needsLogin: boolean
  savedResets: number
  limits: UsageLimit[]
}

export interface UsageView {
  generatedAt: number
  accounts: UsageAccount[]
}

export interface UsageSource {
  /** `fresh`: ask the providers again instead of OMP's cached numbers. */
  report(fresh: boolean): Promise<UsageView>
}

interface RawLimit {
  id?: string
  label?: string
  scope?: { tier?: string | null }
  window?: { id?: string; label?: string; durationMs?: number; resetsAt?: number | null }
  amount?: { usedFraction?: number | null }
  status?: string
}
interface RawReport {
  provider?: string
  fetchedAt?: number
  resetCredits?: { availableCount?: number }
  metadata?: { email?: string; planType?: string | null; limitReached?: boolean; credentialId?: number }
  limits?: RawLimit[]
}
interface RawAccount { id?: number; provider?: string; email?: string; cause?: string; disabledAtMs?: number }
export interface RawLive {
  generatedAt?: number
  reports?: RawReport[]
  disabledCredentials?: RawAccount[]
  accountsWithoutUsage?: RawAccount[]
}
interface RawSample { recordedAt?: number; provider?: string; email?: string; limitId?: string; label?: string; windowLabel?: string; usedFraction?: number | null; status?: string; resetsAt?: number | null }
export interface RawHistory { entries?: RawSample[] }

const HOUR = 3_600_000
const DAY = 24 * HOUR
const PROVIDER_NAMES: Record<string, string> = { anthropic: 'Claude', 'openai-codex': 'Codex', 'github-copilot': 'Copilot', 'google-gemini-cli': 'Gemini' }

const providerName = (p: string) => PROVIDER_NAMES[p] ?? p.replace(/(^|-)(\w)/g, (_m, sep: string, c: string) => `${sep ? ' ' : ''}${c.toUpperCase()}`)
const capitalize = (s: string) => s.charAt(0).toUpperCase() + s.slice(1)

/** "5-hour", "Weekly", "Daily"; the provider's own words otherwise. */
function windowName(durationMs: number | null, label: string): string {
  if (durationMs === 7 * DAY) return 'Weekly'
  if (durationMs === DAY) return 'Daily'
  if (durationMs && durationMs < DAY && durationMs % HOUR === 0) return `${durationMs / HOUR}-hour`
  return label.replace(/^Claude\s+/i, '') || 'Limit'
}

/** Window length from a label like "5 hours" / "7 Day" when history carries no duration. */
function durationFromLabel(label: string): number | null {
  const m = label.match(/(\d+)\s*(hour|day)/i)
  return m ? Number(m[1]) * (m[2]!.toLowerCase() === 'hour' ? HOUR : DAY) : null
}

/** 24 hourly buckets for short windows, 42 four-hour buckets (a week) for long ones; the last sample in each. */
function trendOf(samples: RawSample[], durationMs: number | null, now: number, current: number | null) {
  const span = durationMs != null && durationMs <= DAY ? DAY : 7 * DAY
  const count = span === DAY ? 24 : 42
  const size = span / count
  const start = now - span
  const trend: Array<number | null> = Array.from({ length: count }, () => null)
  for (const s of samples) {
    if (s.recordedAt == null || s.usedFraction == null || s.recordedAt < start || s.recordedAt > now) continue
    trend[Math.min(count - 1, Math.floor((s.recordedAt - start) / size))] = s.usedFraction
  }
  if (current != null) trend[count - 1] = current
  return { trend, trendSpanMs: span }
}

const key = (provider: string, email: string | null | undefined, limitId?: string) => `${provider}|${(email ?? '').toLowerCase()}|${limitId ?? ''}`

/** Pure: shapes OMP's live report and history into what the Usage screen shows. */
export function buildUsage(live: RawLive, history: RawHistory, now = Date.now()): UsageView {
  const samples = new Map<string, RawSample[]>()
  for (const s of [...history.entries ?? []].sort((a, b) => (a.recordedAt ?? 0) - (b.recordedAt ?? 0))) {
    if (!s.provider || !s.limitId) continue
    const k = key(s.provider, s.email, s.limitId)
    samples.set(k, [...samples.get(k) ?? [], s])
  }
  const accounts: UsageAccount[] = []
  for (const r of live.reports ?? []) {
    if (!r.provider) continue
    const provider = r.provider
    const email = r.metadata?.email ?? null
    const limits = (r.limits ?? []).map((l): UsageLimit => {
      const durationMs = l.window?.durationMs ?? null
      const used = l.amount?.usedFraction ?? null
      const tier = l.scope?.tier
      const name = windowName(durationMs, l.window?.label ?? l.label ?? '')
      return {
        id: l.id ?? name,
        name: tier ? `${name} · ${capitalize(tier)}` : name,
        durationMs,
        used,
        resetsAt: l.window?.resetsAt ?? null,
        status: l.status ?? 'ok',
        ...trendOf(samples.get(key(provider, email, l.id)) ?? [], durationMs, now, used),
      }
    })
    const limited = Boolean(r.metadata?.limitReached) || limits.some(l => (l.used ?? 0) >= 1)
    accounts.push({
      provider, name: providerName(provider), email,
      plan: r.metadata?.planType ? capitalize(r.metadata.planType) : null,
      state: limited ? 'limited' : 'live', note: null,
      asOf: r.fetchedAt ?? live.generatedAt ?? null,
      id: r.metadata?.credentialId ?? null, enabled: true, needsLogin: false,
      savedResets: r.resetCredits?.availableCount ?? 0,
      limits,
    })
  }
  // Accounts with no fresh numbers (turned off, or the provider did not answer): their last recorded ones.
  const quiet = [
    ...(live.disabledCredentials ?? []).map(a => ({ ...a, state: 'off' as const })),
    ...(live.accountsWithoutUsage ?? []).map(a => ({ ...a, state: 'stale' as const })),
  ]
  for (const a of quiet) {
    if (!a.provider) continue
    const provider = a.provider
    const email = a.email ?? null
    const prefix = key(provider, email)
    let asOf: number | null = null
    const limits: UsageLimit[] = []
    for (const [k, list] of samples) {
      if (!k.startsWith(prefix)) continue
      const last = list.at(-1)!
      asOf = Math.max(asOf ?? 0, last.recordedAt ?? 0) || asOf
      const label = last.windowLabel ?? last.label ?? ''
      const durationMs = durationFromLabel(label)
      const tier = last.limitId?.split(':')[2]
      const name = windowName(durationMs, label)
      // A window that reset since the last sample is unknown now, not still at the old number.
      const expired = last.resetsAt != null && last.resetsAt <= now
      limits.push({
        id: last.limitId!,
        name: tier ? `${name} · ${capitalize(tier)}` : name,
        durationMs,
        used: expired ? null : last.usedFraction ?? null,
        resetsAt: expired ? null : last.resetsAt ?? null,
        status: last.status ?? 'ok',
        ...trendOf(list, durationMs, now, null),
      })
    }
    limits.sort((x, y) => (x.durationMs ?? 0) - (y.durationMs ?? 0) || x.name.localeCompare(y.name))
    accounts.push({
      provider, name: providerName(provider), email, plan: null, state: a.state,
      note: a.state === 'off' ? a.cause ?? 'turned off in OMP' : 'no fresh numbers from the provider',
      asOf, id: a.id ?? null, enabled: a.state !== 'off', needsLogin: a.state === 'off' && isExpiredLogin(a.cause),
      savedResets: 0, limits,
    })
  }
  // Working accounts first, then by name: Claude before Codex, whatever order OMP lists them in.
  const rank = (a: UsageAccount) => a.state === 'live' || a.state === 'limited' ? 0 : a.state === 'stale' ? 1 : 2
  accounts.sort((x, y) => rank(x) - rank(y) || x.name.localeCompare(y.name) || (x.email ?? '').localeCompare(y.email ?? ''))
  return { generatedAt: live.generatedAt ?? now, accounts }
}

/** OMP turns an account off by itself when its refresh token is dead; only signing in again brings it back. */
const isExpiredLogin = (cause: string | null | undefined) => /invalid_grant|refresh failed/i.test(cause ?? '')

export type SwitchResult = { ok: true } | { ok: false; error: string }

export interface AccountSwitch {
  setEnabled(id: number, enabled: boolean): SwitchResult
}

/**
 * Turns an account on or off in OMP's credential table (`~/.omp/agent/agent.db`): off sets `disabled_cause`
 * ("manually disabled by user <date>"), on clears it. Global: every OMP session follows on its next request. Each
 * update is guarded by the state it read, so a change OMP made meanwhile is not overwritten.
 */
export function ompAccounts(dbPath: string, today: () => Date = () => new Date()): AccountSwitch {
  return {
    setEnabled(id, enabled) {
      const db = new Database(dbPath, { readwrite: true, create: false })
      try {
        db.run('PRAGMA busy_timeout = 3000')
        const row = db.query('SELECT provider, disabled_cause AS cause FROM auth_credentials WHERE id = ?').get(id) as { provider: string; cause: string | null } | null
        if (!row) return { ok: false, error: 'that account is no longer in OMP' }
        if (enabled === (row.cause === null)) return { ok: true }
        if (enabled && isExpiredLogin(row.cause)) return { ok: false, error: `its sign-in expired; run omp login ${row.provider} on the Mac` }
        const d = today()
        const date = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
        const changed = enabled
          ? db.run('UPDATE auth_credentials SET disabled_cause = NULL, updated_at = unixepoch() WHERE id = ? AND disabled_cause = ?', [id, row.cause])
          : db.run('UPDATE auth_credentials SET disabled_cause = ?, updated_at = unixepoch() WHERE id = ? AND disabled_cause IS NULL', [`manually disabled by user ${date}`, id])
        return changed.changes === 1 ? { ok: true } : { ok: false, error: 'OMP changed this account just now; try again' }
      } finally {
        db.close()
      }
    },
  }
}

type RunJson = (args: string[]) => Promise<unknown>

function spawnJson(ompBin: string): RunJson {
  return async args => {
    const proc = Bun.spawn([ompBin, ...args], { stdout: 'pipe', stderr: 'pipe', stdin: 'ignore' })
    const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()])
    if ((await proc.exited) !== 0) throw new Error(err.trim().split('\n').at(-1) || `omp ${args[0]} exited ${proc.exitCode}`)
    // Only the --json runs answer in JSON; `usage invalidate` prints a line of text.
    return args.includes('--json') && out.trim() ? JSON.parse(out) : null
  }
}

/** Numbers younger than this are served again: the screen polls, and each run asks every provider. */
const CACHE_MS = 60_000

export function ompUsage(ompBin: string, opts: { run?: RunJson; now?: () => number } = {}): UsageSource {
  const run = opts.run ?? spawnJson(ompBin)
  const now = opts.now ?? Date.now
  let cached: { at: number; view: UsageView } | null = null
  let inflight: Promise<UsageView> | null = null
  const load = async (fresh: boolean) => {
    if (fresh) await run(['usage', 'invalidate'])
    const [live, history] = await Promise.all([
      run(['usage', '--json']),
      run(['usage', '--history', '--json', '--days', '7']).catch(() => ({ entries: [] })),
    ])
    const view = buildUsage((live ?? {}) as RawLive, (history ?? {}) as RawHistory, now())
    cached = { at: now(), view }
    return view
  }
  return {
    report(fresh) {
      if (!fresh && cached && now() - cached.at < CACHE_MS) return Promise.resolve(cached.view)
      if (inflight && !fresh) return inflight
      inflight = load(fresh).finally(() => { inflight = null })
      return inflight
    },
  }
}
