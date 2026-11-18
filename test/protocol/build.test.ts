import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { codeFingerprint } from '../../src/protocol/build'

test('the fingerprint changes when extension or protocol code changes, and only then', () => {
  const src = mkdtempSync(join(tmpdir(), 'romp-src-'))
  for (const dir of ['extension', 'protocol', 'daemon']) mkdirSync(join(src, dir))
  writeFileSync(join(src, 'extension', 'index.ts'), 'a')
  writeFileSync(join(src, 'protocol', 'messages.ts'), 'b')
  const first = codeFingerprint(src)
  expect(codeFingerprint(src)).toBe(first)
  writeFileSync(join(src, 'daemon', 'main.ts'), 'daemon code does not count')
  expect(codeFingerprint(src)).toBe(first)
  writeFileSync(join(src, 'extension', 'index.ts'), 'a2')
  expect(codeFingerprint(src)).not.toBe(first)
})
