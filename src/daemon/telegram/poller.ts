import type { BotApi } from './api'
import type { TgUpdate } from './types'

export async function pollUpdates(
  api: BotApi,
  handle: (u: TgUpdate) => Promise<void>,
  signal: AbortSignal,
  log: (m: string) => void,
): Promise<void> {
  let offset = 0
  while (!signal.aborted) {
    let updates: TgUpdate[]
    try {
      updates = await api.call<TgUpdate[]>('getUpdates', { offset, timeout: 50, allowed_updates: ['message', 'callback_query'] })
    } catch (err) {
      log(`getUpdates failed: ${err instanceof Error ? err.message : String(err)}; retrying in 3s`)
      await Bun.sleep(3_000)
      continue
    }
    for (const u of updates) {
      offset = u.update_id + 1
      try {
        await handle(u)
      } catch (err) {
        log(`update ${u.update_id} failed: ${err instanceof Error ? err.stack ?? err.message : String(err)}`)
      }
    }
  }
}
