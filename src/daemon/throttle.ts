export interface Timers {
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
}

const realTimers: Timers = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: h => clearTimeout(h as ReturnType<typeof setTimeout>),
}

interface Pending {
  fn: () => Promise<void>
  timer: unknown
}

/** Runs at most one edit per key per interval; a newer scheduled edit replaces a pending one. */
export class EditThrottle {
  private readonly last = new Map<string, number>()
  private readonly pending = new Map<string, Pending>()

  constructor(
    private readonly intervalMs = 3_000,
    private readonly now: () => number = Date.now,
    private readonly timers: Timers = realTimers,
  ) {}

  schedule(key: string, fn: () => Promise<void>): void {
    const existing = this.pending.get(key)
    if (existing) {
      existing.fn = fn
      return
    }
    const last = this.last.get(key)
    const wait = last === undefined ? 0 : Math.max(0, last + this.intervalMs - this.now())
    // Register before arming the timer: a timer that fires synchronously must find (and clear) its own entry.
    const entry: Pending = { fn, timer: undefined }
    this.pending.set(key, entry)
    entry.timer = this.timers.setTimeout(() => {
      this.pending.delete(key)
      this.last.set(key, this.now())
      entry.fn().catch(err => console.error('[remote-omp] throttled edit failed', err))
    }, wait)
  }

  async flush(key: string): Promise<void> {
    const p = this.pending.get(key)
    if (!p) return
    this.timers.clearTimeout(p.timer)
    this.pending.delete(key)
    this.last.set(key, this.now())
    await p.fn()
  }

  cancel(key: string): void {
    const p = this.pending.get(key)
    if (!p) return
    this.timers.clearTimeout(p.timer)
    this.pending.delete(key)
  }
}
