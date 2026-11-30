import { appendFileSync, readFileSync } from 'node:fs'
import { writeOwnerOnly } from './owner-only-file.ts'

/**
 * A file in the state directory with one JSON object per line, each with an
 * ISO 8601 `ts`, readable by the owner only. The received log and the sent
 * log are two of them.
 */
export interface DatedLog<Entry extends { ts: string }> {
  /** Adds one line. Throws when the line could not be written. */
  append(entry: Entry): void
  /** Removes the lines older than `keepMs`, and any line that cannot be read. */
  prune(): void
}

export function createDatedLog<Entry extends { ts: string }>({
  path,
  keepMs,
  now,
}: {
  path: string
  keepMs: number
  now: () => number
}): DatedLog<Entry> {
  return {
    append(entry) {
      appendFileSync(path, `${JSON.stringify(entry)}\n`, { mode: 0o600 })
    },

    prune() {
      let lines: string[]
      try {
        lines = readFileSync(path, 'utf8').split('\n')
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
        throw error
      }
      const oldest = now() - keepMs
      const kept = lines.filter(line => {
        try {
          const written = Date.parse((JSON.parse(line) as { ts?: unknown }).ts as string)
          return written >= oldest
        } catch {
          // An empty line, or one a crash cut short.
          return false
        }
      })
      // Rewritten even when nothing was removed, which also makes a file created by hand owner-only.
      writeOwnerOnly(path, kept.map(line => `${line}\n`).join(''))
    },
  }
}
