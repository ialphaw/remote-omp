import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { listSessions, sessionFile } from '../../src/extension/sessions'

let dir: string
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'romp-sessions-')) })
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const line = (o: unknown) => JSON.stringify(o)
function save(name: string, lines: unknown[], mtimeSec: number) {
  const path = join(dir, name)
  writeFileSync(path, lines.map(line).join('\n') + '\n')
  utimesSync(path, mtimeSec, mtimeSec)
}
const header = (id: string, title?: string) => ({ type: 'session', version: 3, id, cwd: '/p', ...(title ? { title } : {}) })
const ask = (text: string) => ({ type: 'message', id: 'm', message: { role: 'user', content: [{ type: 'text', text }] } })

test('lists the saved sessions most recently used first, named as OMP names them, without this one or empty ones', () => {
  // A rename rewrites the title line OMP keeps first.
  save('2026-11-01_aaa.jsonl', [{ type: 'title', title: 'Renamed' }, header('aaa', 'Old name'), ask('hi')], 1_000)
  save('2026-11-02_bbb.jsonl', [header('bbb'), { type: 'model_change' }, ask('why does the\n  worker restart?')], 3_000)
  save('2026-11-03_ccc.jsonl', [header('ccc', 'This one')], 4_000)
  save('2026-11-04_ddd.jsonl', [header('ddd'), { type: 'model_change' }], 5_000)
  save('notes.txt', [header('eee', 'Not a session')], 6_000)
  expect(listSessions(dir, 'ccc')).toEqual([
    { id: 'bbb', title: 'why does the worker restart?', updatedAt: 3_000_000 },
    { id: 'aaa', title: 'Renamed', updatedAt: 1_000_000 },
  ])
  expect(listSessions(join(dir, 'missing'), 'ccc')).toEqual([])
})

test('finds a session file only by the id OMP gave it', () => {
  save('2026-11-01_aaa.jsonl', [header('aaa', 'A')], 1_000)
  // Named like another id, but its header says otherwise.
  save('2026-11-02_bbb.jsonl', [header('zzz', 'Z')], 2_000)
  expect(sessionFile(dir, 'aaa')).toBe(join(dir, '2026-11-01_aaa.jsonl'))
  expect(sessionFile(dir, 'bbb')).toBeNull()
  expect(sessionFile(dir, '../aaa')).toBeNull()
  expect(sessionFile(dir, '')).toBeNull()
})
