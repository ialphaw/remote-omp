import { createHmac, timingSafeEqual } from 'node:crypto'

export type InitDataResult = { ok: true; userId: number } | { ok: false; reason: string }

export function validateInitData(
  initData: string,
  botToken: string,
  allowedUserId: number,
  nowSec: number = Math.floor(Date.now() / 1000),
  maxAgeSec = 86_400,
): InitDataResult {
  const params = new URLSearchParams(initData)
  const hash = params.get('hash')
  if (!hash) return { ok: false, reason: 'missing hash' }
  params.delete('hash')
  const dataCheck = [...params.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join('\n')
  const secret = createHmac('sha256', 'WebAppData').update(botToken).digest()
  const expected = createHmac('sha256', secret).update(dataCheck).digest('hex')
  if (expected.length !== hash.length || !timingSafeEqual(Buffer.from(expected), Buffer.from(hash))) {
    return { ok: false, reason: 'bad signature' }
  }
  const authDate = Number(params.get('auth_date'))
  if (!Number.isFinite(authDate) || nowSec - authDate > maxAgeSec) return { ok: false, reason: 'expired' }
  let userId: number
  try {
    userId = Number((JSON.parse(params.get('user') ?? '{}') as { id?: unknown }).id)
  } catch {
    return { ok: false, reason: 'bad user' }
  }
  if (userId !== allowedUserId) return { ok: false, reason: 'user not allowed' }
  return { ok: true, userId }
}
