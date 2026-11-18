import { redact } from './telegram/format'

export type Runner = (args: string[], timeoutMs: number) => Promise<string>

const INPUT_MAX = 6000
const OUT_MAX = 200
const PROMPT = 'In one plain sentence of at most 140 characters, say what the agent did or decided in the reply below. No markdown, no preamble.\n\n---\n'

export function firstSentence(text: string, max = OUT_MAX): string {
  const plain = text.replace(/```[\s\S]*?```/g, ' ').replace(/[*_`#>]+/g, '').replace(/\s+/g, ' ').trim()
  const m = plain.match(/^.*?[.!?](?=\s|$)/)
  return (m ? m[0] : plain).slice(0, max)
}

const ompRunner = async (bin: string, args: string[], timeoutMs: number): Promise<string> => {
  const proc = Bun.spawn([bin, ...args], { stdout: 'pipe', stderr: 'ignore', stdin: 'ignore' })
  const timer = setTimeout(() => proc.kill(), timeoutMs)
  try {
    const out = await new Response(proc.stdout).text()
    if ((await proc.exited) !== 0) throw new Error(`omp exited ${proc.exitCode}`)
    return out
  } finally {
    clearTimeout(timer)
  }
}

export class Summarizer {
  private live = 0
  private readonly waiters: (() => void)[] = []

  constructor(private readonly o: {
    model: string
    enabled: boolean
    bin?: string
    run?: Runner
    maxConcurrent?: number
    timeoutMs?: number
    log?: (m: string) => void
  }) {}

  async summarize(text: string): Promise<string> {
    const safe = redact(text)
    const fallback = firstSentence(safe)
    if (!this.o.enabled || !safe.trim()) return fallback

    await this.acquire()
    try {
      const args = ['-p', '--no-session', '--no-extensions', '--no-skills', '--no-tools', '--no-lsp', '--model', this.o.model, PROMPT + safe.slice(-INPUT_MAX)]
      const timeoutMs = this.o.timeoutMs ?? 20_000
      const out = this.o.run
        ? await this.o.run(args, timeoutMs)
        : await ompRunner(this.o.bin ?? 'omp', args, timeoutMs)
      const line = out.split('\n').map(l => l.trim()).filter(Boolean).at(-1)
      return line ? redact(line).slice(0, OUT_MAX) : fallback
    } catch (err) {
      this.o.log?.(`summary failed: ${err instanceof Error ? err.message : String(err)}`)
      return fallback
    } finally {
      this.release()
    }
  }

  private async acquire(): Promise<void> {
    if (this.live < (this.o.maxConcurrent ?? 2)) {
      this.live++
      return
    }
    await new Promise<void>(resolve => this.waiters.push(resolve))
  }

  private release(): void {
    const next = this.waiters.shift()
    if (next) next()
    else this.live--
  }
}
