import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { PromptFile } from '../protocol/messages'

/** A file as the Mini App sends it with a prompt: base64 contents. */
export interface Attachment {
  name: string
  mimeType: string
  data: string
}

export const UPLOAD_MAX_FILES = 10
export const UPLOAD_MAX_BYTES = 25 * 1024 * 1024
export const UPLOAD_MAX_TOTAL = 60 * 1024 * 1024

/** Thrown for attachments the phone should be told about (too many, too big, malformed). */
export class AttachmentError extends Error {}

const safe = (s: string, max: number) => s.replace(/[^\w.\- ]+/g, '_').replace(/^[.\s]+/, '').slice(0, max)

/**
 * Writes the phone's files to `<dir>/<session>/<time>-<n>-<name>` (owner-only) and returns where they are.
 * Files land on disk so every OMP session can open them by path, including ones still running an older extension.
 */
export async function saveAttachments(dir: string, sessionId: string, list: unknown, now = Date.now()): Promise<PromptFile[]> {
  if (!Array.isArray(list)) throw new AttachmentError('attachments must be a list')
  if (list.length > UPLOAD_MAX_FILES) throw new AttachmentError(`at most ${UPLOAD_MAX_FILES} files per message`)
  const decoded = list.map((a: Partial<Attachment> | null) => {
    if (!a || typeof a.name !== 'string' || typeof a.mimeType !== 'string' || typeof a.data !== 'string') {
      throw new AttachmentError('each attachment needs a name, a type and its data')
    }
    const bytes = Buffer.from(a.data, 'base64')
    if (bytes.byteLength === 0) throw new AttachmentError(`${a.name} is empty`)
    if (bytes.byteLength > UPLOAD_MAX_BYTES) throw new AttachmentError(`${a.name} is over ${UPLOAD_MAX_BYTES / 1024 / 1024} MB`)
    const mimeType = /^[\w.+-]+\/[\w.+-]+$/.test(a.mimeType) ? a.mimeType.slice(0, 100) : 'application/octet-stream'
    return { name: safe(a.name, 80) || 'file', mimeType, bytes }
  })
  if (decoded.reduce((n, f) => n + f.bytes.byteLength, 0) > UPLOAD_MAX_TOTAL) {
    throw new AttachmentError(`files are over ${UPLOAD_MAX_TOTAL / 1024 / 1024} MB together`)
  }
  const folder = join(dir, safe(sessionId, 80) || 'session')
  await mkdir(folder, { recursive: true, mode: 0o700 })
  const files: PromptFile[] = []
  for (const [n, f] of decoded.entries()) {
    const path = join(folder, `${now}-${n + 1}-${f.name}`)
    await writeFile(path, f.bytes, { mode: 0o600 })
    files.push({ path, name: f.name, mimeType: f.mimeType })
  }
  return files
}
