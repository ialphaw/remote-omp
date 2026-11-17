import { expect, test } from 'bun:test'
import { mkdtempSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { TopicStore } from '../../src/daemon/topics'

test('persists the mapping across instances and reverse-looks up threads', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'romp-')), 'sub', 'topics.json')
  const a = new TopicStore(file)
  expect(a.get('s1')).toBeUndefined()
  a.set('s1', 77)
  const b = new TopicStore(file)
  expect(b.get('s1')).toBe(77)
  expect(b.sessionFor(77)).toBe('s1')
  expect(b.sessionFor(78)).toBeUndefined()
  expect(statSync(file).mode & 0o777).toBe(0o600)
})
