import { createHmac } from 'node:crypto'

export const TOKEN = '123:abc'

/** Builds Telegram-style initData signed with the bot token (same algorithm the daemon verifies). */
export function sign(fields: Record<string, string>, token = TOKEN): string {
  const check = Object.keys(fields).sort().map(k => `${k}=${fields[k]}`).join('\n')
  const secret = createHmac('sha256', 'WebAppData').update(token).digest()
  const hash = createHmac('sha256', secret).update(check).digest('hex')
  return new URLSearchParams({ ...fields, hash }).toString()
}
