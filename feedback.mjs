import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { parseGreenhouse } from './greenhouse.mjs'
import { RECORD_SCHEMA, versionRecords } from './record-schema.mjs'

export const FEEDBACK_CATEGORIES = ['missing_field', 'wrong_answer', 'navigation', 'other']

function siteKey(url) {
  const greenhouse = parseGreenhouse(url)
  return greenhouse ? `greenhouse:${greenhouse.token.toLowerCase()}` : new URL(url).origin
}

export class FeedbackStore {
  constructor(file) {
    this.file = file
    this.notes = []
    this.writeTail = Promise.resolve()
    this.revision = 0
  }

  async load() {
    if (!this.file) return
    let notes
    try {
      notes = JSON.parse(await readFile(this.file, 'utf8'))
    } catch (error) {
      if (error.code === 'ENOENT') return
      throw error
    }
    if (!Array.isArray(notes) || notes.some((note) => !note ||
        typeof note.id !== 'string' || typeof note.taskId !== 'string' ||
        typeof note.site !== 'string' || !FEEDBACK_CATEGORIES.includes(note.category) ||
        typeof note.text !== 'string' || typeof note.reuse !== 'boolean' || typeof note.resolved !== 'boolean')) {
      throw new Error('Invalid feedback data.')
    }
    const migrated = versionRecords(notes, 'feedback note')
    if (migrated !== notes) await this.change(() => migrated)
    else this.notes = notes
  }

  forTask(task) {
    const site = siteKey(task.url)
    return this.notes.filter((note) => note.taskId === task.id || (note.reuse && note.site === site))
  }

  pendingCategories(task) {
    return [...new Set(this.forTask(task).filter((note) => !note.resolved).map((note) => note.category))]
  }

  priorityContext(task) {
    return this.forTask(task).reverse()
      .sort((first, second) => Number(first.resolved) - Number(second.resolved) ||
        Number(second.taskId === task.id) - Number(first.taskId === task.id))
      .map(({ category, text, resolved }) => ({ priority: 'highest', category, text, resolved }))
  }

  async add(task, { category, text, reuse }) {
    if (!FEEDBACK_CATEGORIES.includes(category) || typeof text !== 'string' ||
        !text.trim() || text.length > 2000 || typeof reuse !== 'boolean') {
      throw new Error('Choose a feedback category and enter a note of up to 2000 characters.')
    }
    const note = { schema: RECORD_SCHEMA, id: randomUUID(), taskId: task.id, site: siteKey(task.url), category, text: text.trim(), reuse, resolved: false }
    await this.change((notes) => {
      if (notes.length >= 1000) throw new Error('Delete old feedback before adding more notes.')
      return [...notes, note]
    })
    return note
  }

  async update(task, id, operation) {
    if (!['resolve', 'delete'].includes(operation)) throw new Error('Unknown feedback operation.')
    await this.change((notes) => {
      const allowed = this.forTask(task).some((note) => note.id === id)
      if (!allowed) throw Object.assign(new Error('Feedback note not found.'), { status: 404 })
      if (operation === 'delete') return notes.filter((note) => note.id !== id)
      return notes.map((note) => note.id === id ? { ...note, resolved: true } : note)
    })
  }

  async change(update) {
    if (!this.file) throw new Error('Feedback cannot be saved without a data file.')
    const write = this.writeTail.then(async () => {
      const notes = update(this.notes)
      await mkdir(dirname(this.file), { recursive: true })
      const temp = `${this.file}.tmp`
      await writeFile(temp, JSON.stringify(notes, null, 2))
      await rename(temp, this.file)
      this.notes = notes
      this.revision++
    })
    this.writeTail = write.then(() => undefined, () => undefined)
    await write
  }
}
