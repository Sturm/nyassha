import { appendFileSync, existsSync, readFileSync, renameSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type { AgentLogEntry } from '../../shared/types'

const MAX_BYTES = 5 * 1024 * 1024
const MAX_SHOWN = 500

/**
 * What agents ran, one JSON object per line. A command is written when it is decided
 * and again when it ends, so a crash in between still leaves a trace; the last line
 * with an id wins. The previous file is kept as `.1`.
 */
export class AgentLog {
  private file: string

  constructor(dir: string) {
    this.file = join(dir, 'agent-log.jsonl')
  }

  write(entry: AgentLogEntry): void {
    if (existsSync(this.file) && statSync(this.file).size > MAX_BYTES) renameSync(this.file, this.file + '.1')
    appendFileSync(this.file, JSON.stringify(entry) + '\n', { mode: 0o600 })
  }

  /** Newest first. */
  list(): AgentLogEntry[] {
    const entries = new Map<string, AgentLogEntry>()
    for (const file of [this.file + '.1', this.file]) {
      if (!existsSync(file)) continue
      for (const line of readFileSync(file, 'utf8').split('\n')) {
        if (!line) continue
        try {
          const entry = JSON.parse(line) as AgentLogEntry
          entries.set(entry.id, entry)
        } catch {
          // a line cut short by a crash
        }
      }
    }
    return [...entries.values()].slice(-MAX_SHOWN).reverse()
  }
}
