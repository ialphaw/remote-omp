import type { FileSink } from 'bun'
import { randomUUID } from 'node:crypto'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export interface Transcript {
  text: string
  language?: string
}

export interface Transcriber {
  transcribe(audio: Uint8Array, mime: string): Promise<Transcript>
}

/** File extension ffmpeg can sniff from: iPhone records audio/mp4 (AAC), Chrome audio/webm (Opus). */
export function audioExtension(mime: string): string {
  const type = mime.split(';')[0]!.trim().toLowerCase()
  return { 'audio/mp4': 'm4a', 'audio/x-m4a': 'm4a', 'audio/aac': 'aac', 'audio/webm': 'webm', 'audio/ogg': 'ogg', 'audio/wav': 'wav', 'audio/mpeg': 'mp3' }[type] ?? 'bin'
}

type Reply = { id: number; text?: string; language?: string; error?: string }

/**
 * Whisper (large-v3-turbo, MLX) on the Mac, in one long-lived Python worker: loading the model takes seconds, a
 * dictated message then takes about one. The worker starts on the first request and exits after `idleMs` without
 * requests, so the 1.6 GB model is not held in memory all day. Requests run one at a time.
 */
export class WhisperTranscriber implements Transcriber {
  private proc: ReturnType<typeof Bun.spawn> | null = null
  private ready: Promise<void> | null = null
  private readonly pending = new Map<number, { resolve(r: Reply): void; reject(e: Error): void }>()
  private seq = 0
  private queue: Promise<unknown> = Promise.resolve()
  private idle: ReturnType<typeof setTimeout> | null = null

  constructor(private readonly o: {
    uvBin: string
    modelDir: string
    /** Whisper language codes the speaker uses; detection picks among these only (empty: any language). */
    languages: string[]
    idleMs?: number
    timeoutMs?: number
    log?: (m: string) => void
  }) {}

  transcribe(audio: Uint8Array, mime: string): Promise<Transcript> {
    const run = this.queue.then(() => this.run(audio, mime))
    this.queue = run.catch(() => {})
    return run
  }

  private async run(audio: Uint8Array, mime: string): Promise<Transcript> {
    clearTimeout(this.idle ?? undefined)
    const file = join(tmpdir(), `remote-omp-stt-${randomUUID()}.${audioExtension(mime)}`)
    await Bun.write(file, audio)
    try {
      await this.start()
      const id = ++this.seq
      const reply = await new Promise<Reply>((resolve, reject) => {
        const timer = setTimeout(() => {
          this.pending.delete(id)
          this.stop('timed out')
          reject(new Error('transcription timed out'))
        }, this.o.timeoutMs ?? 120_000)
        this.pending.set(id, {
          resolve: r => { clearTimeout(timer); resolve(r) },
          reject: e => { clearTimeout(timer); reject(e) },
        })
        const stdin = this.proc!.stdin as FileSink
        stdin.write(`${JSON.stringify({ id, path: file, languages: this.o.languages })}\n`)
        stdin.flush()
      })
      if (reply.error) throw new Error(reply.error)
      return { text: reply.text ?? '', language: reply.language }
    } finally {
      await rm(file, { force: true })
      this.idle = setTimeout(() => this.stop('idle'), this.o.idleMs ?? 10 * 60_000)
    }
  }

  private start(): Promise<void> {
    if (this.ready) return this.ready
    const worker = join(import.meta.dir, 'stt_worker.py')
    // launchd's PATH lacks Homebrew, where ffmpeg (used to decode the recording) lives.
    const PATH = [process.env.PATH, '/opt/homebrew/bin', '/usr/local/bin'].filter(Boolean).join(':')
    const proc = Bun.spawn([this.o.uvBin, 'run', '--quiet', '--no-project', '--with', 'mlx-whisper', 'python', worker, this.o.modelDir], {
      stdin: 'pipe', stdout: 'pipe', stderr: 'pipe', env: { ...process.env, PATH },
    })
    this.proc = proc
    this.o.log?.('stt: starting whisper worker')
    this.ready = new Promise<void>((resolve, reject) => {
      let started = false
      const fail = (why: string) => {
        if (this.proc === proc) { this.proc = null; this.ready = null }
        const err = new Error(`speech worker ${why}`)
        if (!started) reject(err)
        for (const p of this.pending.values()) p.reject(err)
        this.pending.clear()
      }
      void (async () => {
        // One streaming decoder: a Persian character can be split across two chunks.
        const decoder = new TextDecoder()
        const reader = (proc.stdout as ReadableStream<Uint8Array>).getReader()
        let buffer = ''
        for (let r = await reader.read(); !r.done; r = await reader.read()) {
          buffer += decoder.decode(r.value, { stream: true })
          let nl: number
          while ((nl = buffer.indexOf('\n')) >= 0) {
            const line = buffer.slice(0, nl).trim()
            buffer = buffer.slice(nl + 1)
            if (!line.startsWith('{')) continue
            const msg = JSON.parse(line) as Reply & { ready?: boolean }
            if (msg.ready) { started = true; this.o.log?.('stt: whisper ready'); resolve(); continue }
            const p = this.pending.get(msg.id)
            if (p) { this.pending.delete(msg.id); p.resolve(msg) }
          }
        }
      })().catch(() => {})
      void (async () => {
        const errText = await new Response(proc.stderr as ReadableStream<Uint8Array>).text()
        const code = await proc.exited
        const last = errText.trim().split('\n').at(-1) ?? ''
        if (code !== 0 && code !== null) this.o.log?.(`stt: worker exited ${code}: ${errText.trim().split('\n').slice(-3).join(' | ')}`)
        // The phone sees why, e.g. "RuntimeError: [load_safetensors] … incomplete download".
        fail(code === 0 || code === null || !last ? `exited (${code})` : `exited (${code}): ${last.slice(0, 200)}`)
      })()
    })
    return this.ready
  }

  private stop(why: string): void {
    if (!this.proc) return
    this.o.log?.(`stt: stopping whisper worker (${why})`)
    this.proc.kill()
    this.proc = null
    this.ready = null
  }
}
