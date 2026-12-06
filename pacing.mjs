import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

const HOUR = 3_600_000

export function fieldPacer(ms = 250) {
  let last = 0
  return async () => {
    const remaining = last + ms - Date.now()
    if (remaining > 0) await delay(remaining)
    last = Date.now()
  }
}

export class ApplicationPacer {
  constructor(file, limit = 5, now = Date.now) {
    if (!Number.isInteger(limit) || limit < 1) throw new Error('APPLICATIONS_PER_HOUR must be a positive integer.')
    Object.assign(this, { file, limit, now, starts: null })
  }

  async claim() {
    if (!this.starts) {
      this.starts = this.file ? await readFile(this.file, 'utf8').then(JSON.parse).catch((error) => {
        if (error.code === 'ENOENT') return []
        throw error
      }) : []
      if (!Array.isArray(this.starts) || !this.starts.every(Number.isFinite)) throw new Error('Invalid application pacing history.')
    }
    const now = this.now()
    const recent = this.starts.filter((started) => started > now - HOUR)
    if (recent.length >= this.limit) return recent[recent.length - this.limit] + HOUR
    recent.push(now)
    if (this.file) {
      await mkdir(dirname(this.file), { recursive: true })
      await writeFile(`${this.file}.tmp`, JSON.stringify(recent))
      await rename(`${this.file}.tmp`, this.file)
    }
    this.starts = recent
    return null
  }
}
