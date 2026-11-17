import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

export class TopicStore {
  private map: Record<string, number>

  constructor(private readonly file: string) {
    this.map = existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as Record<string, number>) : {}
  }

  get(sessionId: string): number | undefined {
    return this.map[sessionId]
  }

  sessionFor(threadId: number): string | undefined {
    return Object.keys(this.map).find(k => this.map[k] === threadId)
  }

  set(sessionId: string, threadId: number): void {
    this.map[sessionId] = threadId
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 })
    const tmp = `${this.file}.tmp`
    writeFileSync(tmp, JSON.stringify(this.map, null, 2), { mode: 0o600 })
    renameSync(tmp, this.file)
  }
}
