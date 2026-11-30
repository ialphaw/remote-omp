import { expect, test } from 'bun:test'
import { macStats, parseMacmon } from '../../src/daemon/macstats'

// A real `macmon pipe` sample (trimmed to the fields read).
const SAMPLE = {
  temp: { cpu_temp_avg: 73.163872, gpu_temp_avg: 63.85181 },
  cpu_usage_pct: 0.195883,
  gpu_usage: [555, 0.332386],
  all_power: 5.83,
  sys_power: 6.74,
  memory: { ram_total: 17179869184, ram_usage: 13605896192, swap_usage: 9529720832 },
  battery_percent: 80,
  battery_plugged: true,
  battery_charging: false,
}

test('a macmon sample becomes temperatures, percentages, watts and battery', () => {
  expect(parseMacmon(SAMPLE, 1)).toEqual({
    cpuTemp: 73.163872, gpuTemp: 63.85181, cpuPct: 19.6, gpuPct: 33.2, watts: 6.74, memPct: 79.2,
    swapBytes: 9529720832, battery: 80, plugged: true, charging: false, at: 1,
  })
  // A desktop Mac: no battery, no temperatures reported.
  expect(parseMacmon({ cpu_usage_pct: 0.5 }, 2)).toMatchObject({ cpuTemp: null, battery: null, plugged: false, memPct: null })
})

test('readings are reused for a few seconds, then sampled again; a missing macmon says how to install it', async () => {
  let t = 0
  let samples = 0
  const src = macStats('macmon', { now: () => t, sample: async () => { samples++; return SAMPLE } })
  await src.read()
  t = 5_000
  await src.read()
  expect(samples).toBe(1)
  t = 9_000
  await src.read()
  expect(samples).toBe(2)
  await expect(macStats('/nonexistent/macmon').read()).rejects.toThrow('brew install macmon')
})
