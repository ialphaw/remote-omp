/**
 * How the Mac is doing (temperatures, load, power, memory, battery), for the Mini App's home screen. Read with
 * macmon (`brew install macmon`): Apple Silicon sensors without sudo, the same ones TG Pro shows.
 */

export interface MacStats {
  /** °C, averaged over the CPU and GPU sensors. */
  cpuTemp: number | null
  gpuTemp: number | null
  /** 0–100. */
  cpuPct: number | null
  gpuPct: number | null
  /** Whole chip plus the rest of the system, watts. */
  watts: number | null
  /** RAM in use, 0–100, and swap in use in bytes. */
  memPct: number | null
  swapBytes: number | null
  battery: number | null
  plugged: boolean
  charging: boolean
  at: number
}

export interface MacStatsSource {
  read(): Promise<MacStats>
}

type Raw = Record<string, unknown>
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null)
const pct = (v: unknown) => {
  const n = num(v)
  return n === null ? null : Math.round(n * 1000) / 10
}

/** One macmon sample (`macmon pipe` JSON line) in the app's terms. */
export function parseMacmon(raw: Raw, at: number): MacStats {
  const temp = (raw.temp ?? {}) as Raw
  const mem = (raw.memory ?? {}) as Raw
  const gpuUsage = Array.isArray(raw.gpu_usage) ? raw.gpu_usage[1] : raw.gpu_usage
  const total = num(mem.ram_total)
  const used = num(mem.ram_usage)
  const all = num(raw.all_power)
  const sys = num(raw.sys_power)
  return {
    cpuTemp: num(temp.cpu_temp_avg),
    gpuTemp: num(temp.gpu_temp_avg),
    cpuPct: pct(raw.cpu_usage_pct),
    gpuPct: pct(gpuUsage),
    watts: sys ?? all,
    memPct: total && used !== null ? Math.round((used / total) * 1000) / 10 : null,
    swapBytes: num(mem.swap_usage),
    battery: num(raw.battery_percent),
    plugged: raw.battery_plugged === true,
    charging: raw.battery_charging === true,
    at,
  }
}

/** Readings younger than this are served again: the home screen asks every few seconds. */
const CACHE_MS = 8_000

export function macStats(bin: string, opts: { sample?: () => Promise<Raw>; now?: () => number } = {}): MacStatsSource {
  const now = opts.now ?? Date.now
  const sample = opts.sample ?? (async () => {
    // One 500 ms sample; macmon measures over the interval, so it cannot answer instantly.
    let proc: ReturnType<typeof Bun.spawn>
    try {
      proc = Bun.spawn([bin, 'pipe', '-s', '1', '-i', '500'], { stdout: 'pipe', stderr: 'pipe', stdin: 'ignore' })
    } catch {
      throw new Error('macmon is not installed on the Mac (brew install macmon)')
    }
    const timer = setTimeout(() => proc.kill(), 10_000)
    try {
      const [out, err] = await Promise.all([new Response(proc.stdout as ReadableStream).text(), new Response(proc.stderr as ReadableStream).text()])
      if ((await proc.exited) !== 0 || !out.trim()) throw new Error(err.trim().split('\n').at(-1) || 'macmon gave no reading')
      return JSON.parse(out.trim().split('\n')[0]!) as Raw
    } finally {
      clearTimeout(timer)
    }
  })
  let cached: MacStats | null = null
  let inflight: Promise<MacStats> | null = null
  return {
    read() {
      if (cached && now() - cached.at < CACHE_MS) return Promise.resolve(cached)
      inflight ??= sample()
        .then(raw => (cached = parseMacmon(raw, now())))
        .finally(() => { inflight = null })
      return inflight
    },
  }
}
