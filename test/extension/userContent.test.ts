import { describe, expect, test } from 'bun:test'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { userContent } from '../../src/extension/index'

describe('phone attachments reaching the model', () => {
  const dir = mkdtempSync(join(tmpdir(), 'romp-up-'))
  const outside = mkdtempSync(join(tmpdir(), 'romp-out-'))
  writeFileSync(join(dir, 'a.jpg'), Buffer.from([0xff, 0xd8, 1]))
  writeFileSync(join(dir, 'notes.txt'), 'x')
  writeFileSync(join(outside, 'b.png'), Buffer.from([1]))
  const files = [
    { path: join(dir, 'a.jpg'), name: 'a.jpg', mimeType: 'image/jpeg' },
    { path: join(dir, 'notes.txt'), name: 'notes.txt', mimeType: 'text/plain' },
    { path: join(outside, 'b.png'), name: 'b.png', mimeType: 'image/png' },
    { path: join(dir, '..', 'gone.png'), name: 'gone.png', mimeType: 'image/png' },
  ]

  test('photos saved by the daemon go inline; other files, files elsewhere and text-only models get just the text', () => {
    expect(userContent('look', files, true, dir)).toEqual([
      { type: 'text', text: 'look' },
      { type: 'image', data: Buffer.from([0xff, 0xd8, 1]).toString('base64'), mimeType: 'image/jpeg' },
    ])
    expect(userContent('look', files, false, dir)).toBe('look')
    expect(userContent('look', files.slice(1), true, dir)).toBe('look')
    expect(userContent('look', undefined, true, dir)).toBe('look')
  })
})
