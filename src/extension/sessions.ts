import { closeSync, openSync, readdirSync, readSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type { SessionChoice } from '../protocol/messages'

/** How much of a session file is read for its name: the header lines and, usually, the first thing you asked. */
const HEAD_BYTES = 64 * 1024
const LIST_MAX = 40
const ASK_MAX = 120

interface Head {
  id: string
  title: string
}

function readHead(path: string): string {
  const fd = openSync(path, 'r')
  try {
    const buf = Buffer.alloc(HEAD_BYTES)
    const n = readSync(fd, buf, 0, HEAD_BYTES, 0)
    return buf.subarray(0, n).toString('utf8')
  } finally {
    closeSync(fd)
  }
}

function userText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map(b => (b && typeof b === 'object' && (b as { type?: unknown }).type === 'text' ? String((b as { text?: unknown }).text ?? '') : '')).join(' ')
}

/**
 * The id and name of a saved OMP session from the start of its file: the `title` line OMP keeps first (it rewrites
 * it in place on a rename), else the `session` header's title, else the first thing you asked. Null when it is not a
 * session file, or nothing was ever asked in it (OMP's picker leaves those out too).
 */
export function sessionHead(text: string): Head | null {
  let id = ''
  let title = ''
  let ask = ''
  // The last line can be cut off at HEAD_BYTES; it simply fails to parse.
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    let e: Record<string, unknown>
    try {
      e = JSON.parse(line) as Record<string, unknown>
    } catch {
      continue
    }
    if (e.type === 'title' && typeof e.title === 'string' && e.title.trim()) title = e.title.trim()
    else if (e.type === 'session') {
      if (typeof e.id === 'string') id = e.id
      if (!title && typeof e.title === 'string' && e.title.trim()) title = e.title.trim()
    } else if (!ask && e.type === 'message') {
      const m = e.message as { role?: unknown; content?: unknown } | undefined
      if (m?.role === 'user') ask = userText(m.content).replace(/\s+/g, ' ').trim()
    }
    if (id && title) break
  }
  if (!id || !(title || ask)) return null
  return { id, title: title || (ask.length > ASK_MAX ? `${ask.slice(0, ASK_MAX - 1)}…` : ask) }
}

function sessionFiles(dir: string): { path: string; mtime: number }[] {
  let names: string[]
  try {
    names = readdirSync(dir)
  } catch {
    return []
  }
  const files: { path: string; mtime: number }[] = []
  for (const name of names) {
    if (!name.endsWith('.jsonl')) continue
    const path = join(dir, name)
    try {
      const st = statSync(path)
      if (st.isFile()) files.push({ path, mtime: st.mtimeMs })
    } catch {
      // Deleted meanwhile.
    }
  }
  return files.sort((a, b) => b.mtime - a.mtime)
}

/** The saved sessions in `dir` (OMP's session folder for this cwd), most recently used first, without `currentId`. */
export function listSessions(dir: string, currentId: string, max = LIST_MAX): SessionChoice[] {
  const out: SessionChoice[] = []
  for (const f of sessionFiles(dir)) {
    if (out.length >= max) break
    let head: Head | null
    try {
      head = sessionHead(readHead(f.path))
    } catch {
      continue
    }
    if (head && head.id !== currentId) out.push({ id: head.id, title: head.title, updatedAt: Math.round(f.mtime) })
  }
  return out
}

/** The file of the saved session `id` in `dir`; null when there is none. Only names OMP gave are matched, never a path from outside. */
export function sessionFile(dir: string, id: string): string | null {
  if (!id || /[/\\]/.test(id)) return null
  for (const f of sessionFiles(dir)) {
    // OMP names them `<started>_<id>.jsonl`; the header says for sure.
    if (!f.path.endsWith(`_${id}.jsonl`)) continue
    try {
      if (sessionHead(readHead(f.path))?.id === id) return f.path
    } catch {
      // Unreadable: not resumable.
    }
  }
  return null
}
