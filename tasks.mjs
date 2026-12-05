import { EventEmitter } from 'node:events'
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { clickSubmit, fillApplication } from './apply.mjs'
import { greenhouseFields, parseGreenhouse } from './greenhouse.mjs'

export const ACTIONS = ['open', 'fill', 'screenshot', 'submit']
const DEFAULT_ACTIONS = ['open', 'screenshot']
const MAX_LOG = 200

export function validateUrl(value) {
  if (typeof value !== 'string' || !URL.canParse(value)) throw new Error('A valid URL is required.')
  const url = new URL(value)
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  if (url.protocol !== 'https:' && !(loopback && url.protocol === 'http:')) {
    throw new Error('Use an HTTPS application URL or an HTTP localhost demo.')
  }
  return url.href
}

export function validateActions(actions, url, jobFile) {
  const list = actions ?? (parseGreenhouse(url) || jobFile ? ['open', 'fill', 'screenshot'] : DEFAULT_ACTIONS)
  if (!Array.isArray(list) || !list.length || list.some((a) => !ACTIONS.includes(a))) {
    throw new Error(`actions must be a non-empty list of: ${ACTIONS.join(', ')}.`)
  }
  if (list[0] !== 'open') throw new Error('The first action must be "open".')
  return list
}

/**
 * Task queue for the work station. Tasks hold a URL and an ordered list of
 * actions; the queue runs them one at a time in a single Puppeteer browser.
 * Submitting always pauses for explicit approval.
 */
export class TaskManager extends EventEmitter {
  constructor({ storePath = 'data/tasks.json', profilePath = 'profile.json', jobsDir = 'jobs', launch, draft } = {}) {
    super()
    this.storePath = resolve(storePath)
    this.profilePath = resolve(profilePath)
    this.jobsDir = resolve(jobsDir)
    this.launch = launch
    this.draft = draft
    this.tasks = []
    this.browser = null
    this.current = null
    this.queueActive = false
    this.stopRequested = false
    this.review = null
    this.lastFrame = null
  }

  async load() {
    try {
      this.tasks = JSON.parse(await readFile(this.storePath, 'utf8'))
      for (const task of this.tasks) {
        if (['running', 'review'].includes(task.status)) {
          task.status = 'stopped'
          task.error = 'Interrupted by a restart.'
        }
      }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
  }

  async save() {
    await mkdir(dirname(this.storePath), { recursive: true })
    const temp = `${this.storePath}.tmp`
    await writeFile(temp, JSON.stringify(this.tasks, null, 2))
    await rename(temp, this.storePath)
  }

  state() {
    return {
      queueActive: this.queueActive,
      currentTaskId: this.current?.id ?? null,
      awaitingApproval: this.review?.taskId ?? null,
      tasks: this.tasks
    }
  }

  get(id) {
    const task = this.tasks.find((item) => item.id === id)
    if (!task) throw Object.assign(new Error('Task not found.'), { status: 404 })
    return task
  }

  async #changed(task) {
    this.emit('task', task)
    await this.save()
  }

  async #log(task, message) {
    task.log.push({ at: new Date().toISOString(), message })
    if (task.log.length > MAX_LOG) task.log.splice(0, task.log.length - MAX_LOG)
    this.emit('log', { taskId: task.id, message })
  }

  async add({ url, title, actions, jobFile } = {}) {
    const href = validateUrl(url)
    if (jobFile !== undefined && (typeof jobFile !== 'string' || !/^[\w.-]+\.json$/.test(jobFile))) {
      throw new Error('jobFile must be a file name ending in .json inside the jobs folder.')
    }
    const task = {
      id: randomUUID(),
      url: href,
      title: typeof title === 'string' && title.trim() ? title.trim().slice(0, 120) : new URL(href).hostname,
      actions: validateActions(actions, href, jobFile),
      jobFile,
      status: 'queued',
      error: null,
      log: [],
      createdAt: new Date().toISOString()
    }
    this.tasks.push(task)
    await this.#changed(task)
    return task
  }

  async update(id, { actions, title }) {
    const task = this.get(id)
    if (task.status === 'running' || task.status === 'review') throw new Error('Stop the task before editing it.')
    if (actions !== undefined) task.actions = validateActions(actions, task.url, task.jobFile)
    if (typeof title === 'string' && title.trim()) task.title = title.trim().slice(0, 120)
    await this.#changed(task)
    return task
  }

  async remove(id) {
    const task = this.get(id)
    if (task === this.current) throw new Error('Stop the task before removing it.')
    this.tasks = this.tasks.filter((item) => item !== task)
    this.emit('removed', { id })
    await this.save()
  }

  async move(id, offset) {
    const from = this.tasks.findIndex((task) => task.id === id)
    if (from < 0) throw Object.assign(new Error('Task not found.'), { status: 404 })
    const to = Math.min(Math.max(from + offset, 0), this.tasks.length - 1)
    const [task] = this.tasks.splice(from, 1)
    this.tasks.splice(to, 0, task)
    this.emit('reordered', this.state())
    await this.save()
  }

  async requeue(id) {
    const task = this.get(id)
    if (task === this.current) throw new Error('Task is running.')
    Object.assign(task, { status: 'queued', error: null })
    await this.#changed(task)
    return task
  }

  async #ensureBrowser() {
    if (this.browser?.connected !== false && this.browser) return this.browser
    if (!this.launch) throw new Error('No browser launcher configured.')
    this.browser = await this.launch()
    return this.browser
  }

  async #frame(page) {
    try {
      const data = await page.screenshot({ type: 'jpeg', quality: 60, encoding: 'base64' })
      this.lastFrame = { taskId: this.current?.id ?? null, data, at: Date.now() }
      this.emit('frame', this.lastFrame)
    } catch {
      // The page may be navigating or closed; the next frame will catch up.
    }
  }

  #readJob = async (task) => {
    let job
    if (task.jobFile) {
      job = JSON.parse(await readFile(join(this.jobsDir, basename(task.jobFile)), 'utf8'))
    } else if (parseGreenhouse(task.url)) {
      job = { fields: greenhouseFields, submitSelector: 'button[type=submit]' }
    } else {
      throw new Error('Filling needs a Greenhouse URL or a jobFile from the jobs folder.')
    }
    if (!Array.isArray(job.fields)) throw new Error('The job configuration needs a fields array.')
    return { ...job, url: task.url }
  }

  async #waitForApproval(task) {
    task.status = 'review'
    await this.#log(task, 'Waiting for your approval to submit.')
    await this.#changed(task)
    const approved = await new Promise((resolveApproval) => {
      this.review = { taskId: task.id, resolve: resolveApproval }
    })
    this.review = null
    return approved
  }

  async approve(id, approved = true) {
    if (this.review?.taskId !== id) throw new Error('This task is not waiting for approval.')
    this.review.resolve(Boolean(approved))
  }

  async runTask(id) {
    if (this.current) throw new Error('Another task is already running.')
    const task = this.get(id)
    this.current = task
    this.stopRequested = false
    task.status = 'running'
    task.error = null
    task.log = []
    await this.#changed(task)
    let page
    let ticker
    try {
      const browser = await this.#ensureBrowser()
      page = await browser.newPage()
      ticker = setInterval(() => this.#frame(page), 1000)
      ticker.unref?.()
      let job
      for (const action of task.actions) {
        if (this.stopRequested) throw new Error('Stopped.')
        await this.#log(task, `Action: ${action}`)
        this.emit('task', task)
        if (action === 'open') {
          await page.goto(task.url, { waitUntil: 'domcontentloaded', timeout: 30_000 })
          if (new URL(page.url()).origin !== new URL(task.url).origin) {
            throw new Error('The page redirected to a different origin.')
          }
          task.pageTitle = (await page.title()).slice(0, 200)
        } else if (action === 'fill') {
          job ??= await this.#readJob(task)
          const profile = JSON.parse(await readFile(this.profilePath, 'utf8'))
          const pending = await fillApplication(page, job, profile, this.profilePath, this.draft)
          task.pending = pending
          await this.#log(task, pending.length ? `Needs your review: ${pending.join(', ')}` : 'All fields filled.')
        } else if (action === 'screenshot') {
          await this.#frame(page)
        } else if (action === 'submit') {
          job ??= await this.#readJob(task)
          await this.#frame(page)
          if (!await this.#waitForApproval(task)) throw new Error('Submission was not approved.')
          task.status = 'running'
          await clickSubmit(page, job)
          await this.#log(task, 'Submit clicked. Check the outcome in the preview.')
        }
        await this.#frame(page)
      }
      task.status = 'done'
    } catch (error) {
      task.status = this.stopRequested ? 'stopped' : 'failed'
      task.error = error.message
      await this.#log(task, error.message)
    } finally {
      clearInterval(ticker)
      if (page) await this.#frame(page)
      this.current = null
      this.review = null
      await this.#changed(task)
      // Keep the page open for inspection until the next task replaces it.
      if (this.previousPage && !this.previousPage.isClosed?.()) await this.previousPage.close().catch(() => {})
      this.previousPage = page
    }
    return task
  }

  async runQueue() {
    if (this.queueActive) throw new Error('The queue is already running.')
    this.queueActive = true
    this.stopRequested = false
    this.emit('state', this.state())
    try {
      for (const task of [...this.tasks]) {
        if (this.stopRequested) break
        if (task.status === 'queued' && this.tasks.includes(task)) await this.runTask(task.id)
      }
    } finally {
      this.queueActive = false
      this.emit('state', this.state())
    }
  }

  stop() {
    this.stopRequested = true
    this.review?.resolve(false)
    this.emit('state', this.state())
  }

  async close() {
    this.stop()
    await this.browser?.close().catch(() => {})
    this.browser = null
  }
}
