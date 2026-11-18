import { connect, type Socket } from 'node:net'
import { daemonDecoder, encode, type Command, type ExtToDaemon } from '../protocol/messages'

export type BridgeState = 'connected' | 'retrying' | 'closed'

export interface BridgeOptions {
  path: string
  onCommand: (commandId: string, command: Command) => void
  onConnected: () => void
  onState: (state: BridgeState) => void
  /** First retry delay; doubles per failed attempt up to maxRetryMs. Never gives up: daemon outages can outlast any fixed window. */
  retryEveryMs?: number
  maxRetryMs?: number
}

const safe = (fn: () => void) => {
  try {
    fn()
  } catch (err) {
    console.error('[remote-omp] bridge callback failed', err)
  }
}

export class Bridge {
  private sock: Socket | null = null
  private stopped = true
  private retryTimer: ReturnType<typeof setTimeout> | undefined
  private retryDelay: number | null = null

  constructor(private readonly opts: BridgeOptions) {}

  get connected(): boolean {
    return this.sock !== null
  }

  start(): void {
    this.stopped = false
    this.retryDelay = null
    this.dial()
  }

  stop(): void {
    this.stopped = true
    clearTimeout(this.retryTimer)
    const s = this.sock
    this.sock = null
    s?.end()
    safe(() => this.opts.onState('closed'))
  }

  send(msg: ExtToDaemon): boolean {
    if (!this.sock) return false
    this.sock.write(encode(msg))
    return true
  }

  private dial(): void {
    const decoder = daemonDecoder()
    const s = connect(this.opts.path)
    s.setEncoding('utf8')
    s.on('connect', () => {
      if (this.stopped) {
        s.end()
        return
      }
      this.sock = s
      this.retryDelay = null
      safe(() => this.opts.onState('connected'))
      safe(() => this.opts.onConnected())
    })
    s.on('data', chunk => {
      const { messages } = decoder.push(String(chunk))
      for (const m of messages) safe(() => this.opts.onCommand(m.commandId, m.command))
    })
    s.on('error', () => {
      // 'close' follows and drives the retry.
    })
    s.on('close', () => {
      if (this.sock === s) this.sock = null
      if (!this.stopped) this.scheduleRetry()
    })
  }

  private scheduleRetry(): void {
    const first = this.opts.retryEveryMs ?? 5_000
    this.retryDelay = this.retryDelay === null ? first : Math.min(this.retryDelay * 2, this.opts.maxRetryMs ?? 30_000)
    safe(() => this.opts.onState('retrying'))
    this.retryTimer = setTimeout(() => safe(() => {
      if (!this.stopped) this.dial()
    }), this.retryDelay)
  }
}
