import { expect, test } from 'bun:test'
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadConfig } from '../../src/daemon/config'

function home(envText: string, mode = 0o600) {
  const h = mkdtempSync(join(tmpdir(), 'romp-home-'))
  mkdirSync(join(h, '.omp', 'remote'), { recursive: true })
  const f = join(h, '.omp', 'remote', '.env')
  writeFileSync(f, envText)
  chmodSync(f, mode)
  return h
}

test('reads .env with defaults', () => {
  const c = loadConfig({}, home('TELEGRAM_BOT_TOKEN=abc\nTELEGRAM_ALLOWED_USER_ID=42\n# comment\n'))
  expect(c).toMatchObject({ botToken: 'abc', allowedUserId: 42, httpPort: 4122, metricsPort: 4123 })
})

test('process env overrides the file', () => {
  const c = loadConfig({ HTTP_PORT: '5000' }, home('TELEGRAM_BOT_TOKEN=abc\nTELEGRAM_ALLOWED_USER_ID=42\n'))
  expect(c.httpPort).toBe(5000)
})

test('refuses a world-readable .env', () => {
  expect(() => loadConfig({}, home('TELEGRAM_BOT_TOKEN=abc\nTELEGRAM_ALLOWED_USER_ID=42\n', 0o644))).toThrow('chmod 600')
})

test('requires token and user id', () => {
  expect(() => loadConfig({}, home('TELEGRAM_BOT_TOKEN=abc\n'))).toThrow('TELEGRAM_ALLOWED_USER_ID')
})
test('loads summary settings from the environment with defaults', () => {
  const off = loadConfig({
    TELEGRAM_BOT_TOKEN: 't',
    TELEGRAM_ALLOWED_USER_ID: '1',
    REMOTE_OMP_SUMMARY: 'off',
  }, home('TELEGRAM_BOT_TOKEN=t\nTELEGRAM_ALLOWED_USER_ID=1\n'))
  expect(off.summaryEnabled).toBe(false)
  expect(off.summaryModel).toBe('haiku')

  const customModel = loadConfig({
    TELEGRAM_BOT_TOKEN: 't',
    TELEGRAM_ALLOWED_USER_ID: '1',
    REMOTE_OMP_SUMMARY_MODEL: 'sonnet',
  }, home('TELEGRAM_BOT_TOKEN=t\nTELEGRAM_ALLOWED_USER_ID=1\n'))
  expect(customModel.summaryModel).toBe('sonnet')
})
test('OMP_BIN from the injected environment overrides the .env value', () => {
  const c = loadConfig({
    TELEGRAM_BOT_TOKEN: 't',
    TELEGRAM_ALLOWED_USER_ID: '1',
    OMP_BIN: '/custom/omp',
  }, home('TELEGRAM_BOT_TOKEN=t\nTELEGRAM_ALLOWED_USER_ID=1\nOMP_BIN=/file/omp\n'))
  expect(c.ompBin).toBe('/custom/omp')

  const fromFile = loadConfig({}, home('TELEGRAM_BOT_TOKEN=t\nTELEGRAM_ALLOWED_USER_ID=1\nOMP_BIN=/file/omp\n'))
  expect(fromFile.ompBin).toBe('/file/omp')
})

