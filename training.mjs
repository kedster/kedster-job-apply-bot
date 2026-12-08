import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { RECORD_SCHEMA, versionRecords } from './record-schema.mjs'
import { sensitiveCategory } from './upstream/sensitive-questions.mjs'

export class TrainingStore {
  constructor(file) {
    this.file = file
    this.answers = []
    this.writeTail = Promise.resolve()
  }

  async load() {
    if (!this.file) return
    let data
    try {
      data = JSON.parse(await readFile(this.file, 'utf8'))
    } catch (error) {
      if (error.code === 'ENOENT') return
      throw error
    }
    if (!Array.isArray(data) || data.some((item) => !item || typeof item.key !== 'string' || typeof item.value !== 'string')) {
      throw new Error('Training answers must be an array of saved answers.')
    }
    const migrated = versionRecords(data, 'training answer')
    if (migrated !== data) await this.write(() => migrated)
    else this.answers = data
  }

  key(origin, field) {
    const label = field.label.replace(/\s+/g, ' ').trim().toLowerCase()
    if (!label || sensitiveCategory(label)) return null
    return JSON.stringify([origin, field.tag, field.type, label])
  }

  get(key) {
    return key ? this.answers.find((item) => item.key === key)?.value : undefined
  }

  async save(key, value) {
    if (!this.file) throw new Error('Training answers cannot be saved without a data file.')
    if (!key) throw new Error('This field cannot be saved for reuse.')
    await this.write((answers) => [...answers.filter((item) => item.key !== key), { schema: RECORD_SCHEMA, key, value }])
  }

  async forget(key) {
    if (!this.file) throw new Error('Training answers cannot be saved without a data file.')
    await this.write((answers) => answers.filter((item) => item.key !== key))
  }

  async write(change) {
    const write = this.writeTail.then(async () => {
      const answers = change(this.answers)
      await mkdir(dirname(this.file), { recursive: true })
      const temp = `${this.file}.tmp`
      await writeFile(temp, JSON.stringify(answers, null, 2))
      await rename(temp, this.file)
      this.answers = answers
    })
    this.writeTail = write.then(() => undefined, () => undefined)
    await write
  }
}
