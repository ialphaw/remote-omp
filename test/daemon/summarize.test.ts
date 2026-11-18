import { describe, expect, test } from 'bun:test'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { firstSentence, Summarizer } from '../../src/daemon/summarize'

describe('summarizer', () => {
  test('uses the last stdout line of omp -p with haiku and no extensions', async () => {
    const calls: string[][] = []
    const s = new Summarizer({ model: 'haiku', enabled: true, run: async args => { calls.push(args); return 'noise\n\nFixed the header; tests pass.\n' } })
    expect(await s.summarize('I fixed the header. All 141 tests pass.')).toBe('Fixed the header; tests pass.')
    expect(calls[0]!.slice(0, 9)).toEqual(['-p', '--no-session', '--no-extensions', '--no-skills', '--no-tools', '--no-lsp', '--model', 'haiku', calls[0]![8]!])
    expect(calls[0]![8]).toContain('I fixed the header.')
  })

  test('redacts before sending and after receiving', async () => {
    let sent = ''
    const s = new Summarizer({ model: 'haiku', enabled: true, run: async args => { sent = args.at(-1)!; return 'set token=abcdef123' } })
    const out = await s.summarize('export API_KEY=abcdef123 done')
    expect(sent).not.toContain('abcdef123')
    expect(out).not.toContain('abcdef123')
  })

  test('falls back to the first sentence on failure, timeout, or when disabled', async () => {
    const fail = new Summarizer({ model: 'haiku', enabled: true, run: async () => { throw new Error('timeout') } })
    expect(await fail.summarize('Header fixed. Then other things.')).toBe('Header fixed.')
    let ran = false
    const off = new Summarizer({ model: 'haiku', enabled: false, run: async () => { ran = true; return 'x' } })
    expect(await off.summarize('Done here. More.')).toBe('Done here.')
    expect(ran).toBe(false)
  })

  test('at most two summaries run at once', async () => {
    let live = 0, peak = 0
    const s = new Summarizer({ model: 'haiku', enabled: true, run: async () => { live++; peak = Math.max(peak, live); await Promise.resolve(); live--; return 'ok' } })
    await Promise.all([1, 2, 3, 4, 5].map(() => s.summarize('a')))
    expect(peak).toBe(2)
  })

  test('firstSentence trims markdown noise and caps length', () => {
    expect(firstSentence('**Done.** next')).toBe('Done.')
    expect(firstSentence('x'.repeat(500)).length).toBe(200)
    expect(firstSentence('')).toBe('')
  })
})
test('default runner executes the configured omp binary', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'romp-omp-bin-'))
  const bin = join(dir, 'omp')
  writeFileSync(bin, '#!/bin/sh\nprintf "%s\\n" "Custom runner summary"\n')
  chmodSync(bin, 0o700)
  try {
    const s = new Summarizer({ model: 'haiku', enabled: true, bin })
    expect(await s.summarize('Task completed.')).toBe('Custom runner summary')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

