import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { RECORD_SCHEMA, versionRecord } from './record-schema.mjs'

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
  #history = null
  #tail = Promise.resolve()

  constructor(file, limit = 5, now = Date.now) {
    if (!Number.isInteger(limit) || limit < 1) throw new Error('APPLICATIONS_PER_HOUR must be a positive integer.')
    Object.assign(this, { file, limit, now })
  }

  async #load() {
    const empty = { schema: RECORD_SCHEMA, starts: [] }
    if (!this.file) return empty
    let saved
    try {
      saved = JSON.parse(await readFile(this.file, 'utf8'))
    } catch (error) {
      if (error.code === 'ENOENT') return empty
      throw error
    }
    const history = versionRecord(Array.isArray(saved) ? { starts: saved } : saved, 'application pacing history')
    if (!Array.isArray(history.starts) || !history.starts.every(Number.isFinite)) throw new Error('Invalid application pacing history.')
    if (history !== saved) await this.#save(history)
    return history
  }

  async #save(history) {
    if (!this.file) return
    await mkdir(dirname(this.file), { recursive: true })
    await writeFile(`${this.file}.tmp`, JSON.stringify(history))
    await rename(`${this.file}.tmp`, this.file)
  }

  reserve() {
    const reservation = this.#tail.then(async () => {
      this.#history ??= await this.#load()
      const now = this.now()
      const recent = this.#history.starts.filter((started) => started > now - HOUR)
      if (recent.length >= this.limit) return recent[recent.length - this.limit] + HOUR
      const history = { ...this.#history, starts: [...recent, now] }
      await this.#save(history)
      this.#history = history
      return null
    })
    this.#tail = reservation.catch(() => {})
    return reservation
  }
}
