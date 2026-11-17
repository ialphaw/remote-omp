import { expect, test } from 'bun:test'
import { EditThrottle, type Timers } from '../../src/daemon/throttle'

function clock() {
  let now = 0
  const queue: { at: number; fn: () => void; id: number }[] = []
  let nextId = 0
  const timers: Timers = {
    setTimeout: (fn, ms) => { const id = nextId++; queue.push({ at: now + ms, fn, id }); return id },
    clearTimeout: h => { const i = queue.findIndex(q => q.id === h); if (i >= 0) queue.splice(i, 1) },
  }
  const advance = async (ms: number) => {
    now += ms
    for (;;) {
      queue.sort((a, b) => a.at - b.at)
      const next = queue[0]
      if (!next || next.at > now) break
      queue.shift()
      next.fn()
      await Promise.resolve()
    }
  }
  return { timers, now: () => now, advance }
}

test('first edit runs immediately, later ones coalesce to one per interval with the latest content', async () => {
  const c = clock()
  const t = new EditThrottle(3000, c.now, c.timers)
  const runs: string[] = []
  t.schedule('s', async () => { runs.push('a') })
  await c.advance(0)
  expect(runs).toEqual(['a'])
  t.schedule('s', async () => { runs.push('b') })
  t.schedule('s', async () => { runs.push('c') })
  await c.advance(2999)
  expect(runs).toEqual(['a'])
  await c.advance(1)
  expect(runs).toEqual(['a', 'c'])
})

test('flush runs the pending edit now; cancel drops it', async () => {
  const c = clock()
  const t = new EditThrottle(3000, c.now, c.timers)
  const runs: string[] = []
  t.schedule('s', async () => { runs.push('a') })
  await c.advance(0)
  t.schedule('s', async () => { runs.push('b') })
  await t.flush('s')
  expect(runs).toEqual(['a', 'b'])
  t.schedule('s', async () => { runs.push('c') })
  t.cancel('s')
  await c.advance(10_000)
  expect(runs).toEqual(['a', 'b'])
})
