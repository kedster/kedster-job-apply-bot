import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

const missing = (error) => error.code === 'ENOENT'

export class ApplicationReview {
  constructor(directory) {
    this.directory = directory && join(directory, 'review-screenshots')
    this.settingsPath = directory && join(directory, 'application-review.json')
    this.pauseBeforeSubmit = false
    this.settingsWrite = Promise.resolve()
    this.images = new Map()
  }

  async load() {
    if (!this.settingsPath) return
    try {
      this.pauseBeforeSubmit = JSON.parse(await readFile(this.settingsPath, 'utf8')).pauseBeforeSubmit === true
    } catch (error) {
      if (!missing(error)) throw error
    }
  }

  settings() { return { pauseBeforeSubmit: this.pauseBeforeSubmit } }

  async setSettings(input) {
    if (typeof input?.pauseBeforeSubmit !== 'boolean') {
      throw Object.assign(new Error('Pause before submission must be on or off.'), { status: 400 })
    }
    const pauseBeforeSubmit = input.pauseBeforeSubmit
    const write = this.settingsWrite.then(async () => {
      if (this.settingsPath) {
        const temp = `${this.settingsPath}.tmp`
        await mkdir(dirname(this.settingsPath), { recursive: true })
        await writeFile(temp, JSON.stringify({ pauseBeforeSubmit }), { mode: 0o600 })
        await rename(temp, this.settingsPath)
      }
      this.pauseBeforeSubmit = pauseBeforeSubmit
      return this.settings()
    })
    this.settingsWrite = write.catch(() => {})
    return write
  }

  async capture(page) {
    const session = await page.createCDPSession()
    try {
      const { cssContentSize } = await session.send('Page.getLayoutMetrics')
      const width = Math.max(1, Math.ceil(cssContentSize.width))
      const height = Math.max(1, Math.ceil(cssContentSize.height))
      const scale = Math.min(1, 1600 / width, 10000 / height)
      const { data } = await session.send('Page.captureScreenshot', {
        format: 'jpeg', quality: 68, captureBeyondViewport: true, clip: { x: 0, y: 0, width, height, scale }
      }, { timeout: 8000 })
      return Buffer.from(data, 'base64')
    } finally {
      await session.detach().catch(() => {})
    }
  }

  async saveImage(taskId, id, bytes) {
    const filename = `${taskId}-${id}.jpg`
    if (this.directory) {
      await mkdir(this.directory, { recursive: true })
      const path = join(this.directory, filename)
      const temp = `${path}.${randomUUID()}.tmp`
      await writeFile(temp, bytes, { mode: 0o600 })
      await rename(temp, path)
    } else this.images.set(filename, bytes)
  }

  async image(task, id) {
    if (!/^[a-f0-9-]{36}$/.test(id) || !task.reviewScreenshots?.some((shot) => shot.id === id)) return null
    const filename = `${task.id}-${id}.jpg`
    if (!this.directory) return this.images.get(filename) ?? null
    return readFile(join(this.directory, filename)).catch((error) => {
      if (missing(error)) return null
      throw error
    })
  }
}
