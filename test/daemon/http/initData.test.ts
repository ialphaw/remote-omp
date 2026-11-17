import { describe, expect, test } from 'bun:test'
import { validateInitData } from '../../../src/daemon/http/initData'
import { sign, TOKEN } from './sign'

const fields = (id = 42, auth = 1000) => ({ auth_date: String(auth), query_id: 'q', user: JSON.stringify({ id, first_name: 'A' }) })

describe('validateInitData', () => {
  test('accepts a correctly signed, fresh payload from the allowed user', () => {
    expect(validateInitData(sign(fields()), TOKEN, 42, 1100)).toEqual({ ok: true, userId: 42 })
  })
  test('rejects tampering', () => {
    const tampered = sign(fields()).replace('query_id=q', 'query_id=z')
    expect(validateInitData(tampered, TOKEN, 42, 1100)).toEqual({ ok: false, reason: 'bad signature' })
  })
  test('rejects a different bot token', () => {
    expect(validateInitData(sign(fields(), '999:zzz'), TOKEN, 42, 1100)).toMatchObject({ ok: false, reason: 'bad signature' })
  })
  test('rejects stale auth_date', () => {
    expect(validateInitData(sign(fields(42, 0)), TOKEN, 42, 86_401)).toEqual({ ok: false, reason: 'expired' })
  })
  test('rejects other users and missing hash', () => {
    expect(validateInitData(sign(fields(7)), TOKEN, 42, 1100)).toEqual({ ok: false, reason: 'user not allowed' })
    expect(validateInitData('auth_date=1', TOKEN, 42, 1100)).toEqual({ ok: false, reason: 'missing hash' })
  })
})
