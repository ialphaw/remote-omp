import { createHash } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const SRC = join(dirname(fileURLToPath(import.meta.url)), '..')

/**
 * Hash of the code an OMP process loads for remote-omp (src/extension + src/protocol). OMP only loads extensions at
 * start, so a session whose fingerprint differs from the files on disk is running stale code until it restarts.
 */
export function codeFingerprint(srcDir: string = SRC): string {
  const hash = createHash('sha256')
  for (const dir of ['extension', 'protocol']) {
    for (const file of readdirSync(join(srcDir, dir)).filter(n => n.endsWith('.ts')).sort()) {
      hash.update(`${dir}/${file}\n`)
      hash.update(readFileSync(join(srcDir, dir, file)))
    }
  }
  return hash.digest('hex').slice(0, 12)
}
