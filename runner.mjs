import { readFile } from 'node:fs/promises'
import { EventEmitter } from 'node:events'
import { resolve } from 'node:path'
import puppeteer from 'puppeteer'
import { clickSubmit, draftAnswer, fillApplication } from './apply.mjs'
import { greenhouseFields, parseGreenhouse } from './greenhouse.mjs'

const LOG_LIMIT = 500
const CONFIRMATION_TEXT = 'thank you for (applying|your application)|application (has been |was )?(received|submitted)|successfully submitted'

class Cancelled extends Error {
  constructor() { super('Task was stopped.') }
}

/**
 * Runs queued tasks one at a time in a shared Puppeteer browser and emits
 * `log`, `frame`, and `state` events for the workstation view.
 */
export class Runner extends EventEmitter {
  constructor(store, { profilePath = 'profile.json', headless = true, chromeArgs = [], draft = draftAnswer, launch } = {}) {
    super()
    this.store = store
    this.profilePath = resolve(profilePath)
    this.headless = headless
    this.draft = draft
    this.launch = launch ?? (() => puppeteer.launch({ headless: this.headless, args: chromeArgs }))
    this.browser = null
    this.page = null
    this.current = null
    this.approval = null
    this.looping = null
    this.paused = false
    this.logs = []
    this.lastFrame = null
    this.screencast = null
  }

  log(message, level = 'info', taskId = this.current?.id) {
    const entry = { time: new Date().toISOString(), level, message, taskId }
    this.logs.push(entry)
    if (this.logs.length > LOG_LIMIT) this.logs.shift()
    this.emit('log', entry)
  }

  state() {
    return {
      paused: this.paused,
      concurrency: 1,
      running: this.current?.id ?? null,
      awaitingApproval: this.approval?.task.id ?? null,
      queued: this.store.list().filter((task) => task.status === 'queued').map((task) => task.id),
      url: this.page && !this.page.isClosed() ? this.page.url() : null
    }
  }

  #emitState() { this.emit('state', this.state()) }

  /** Begin processing the queue; resolves when the queue drains. */
  start() {
    this.paused = false
    this.#emitState()
    this.looping ??= this.#loop().finally(() => {
      this.looping = null
      this.#emitState()
    })
    return this.looping
  }

  pause() {
    this.paused = true
    this.#emitState()
  }

  async #loop() {
    while (!this.paused) {
      const task = this.store.list().find((candidate) => candidate.status === 'queued')
      if (!task) break
      await this.#runTask(task)
    }
  }

  async #ensureBrowser() {
    if (this.browser?.connected) return
    this.browser = await this.launch()
    this.browser.on('disconnected', () => { this.browser = null; this.page = null })
  }

  /** Stream the page with CDP screencast, which keeps working across navigations. */
  async #startFrames() {
    await this.#stopFrames()
    const page = this.page
    const session = await page.createCDPSession()
    this.screencast = session
    session.on('Page.screencastFrame', ({ data, sessionId }) => {
      this.lastFrame = { data, time: Date.now(), url: page.url() }
      this.emit('frame', this.lastFrame)
      session.send('Page.screencastFrameAck', { sessionId }).catch(() => {})
    })
    await session.send('Page.startScreencast', { format: 'jpeg', quality: 60, maxWidth: 1280, maxHeight: 800, everyNthFrame: 1 })
  }

  async #stopFrames() {
    const session = this.screencast
    this.screencast = null
    if (!session) return
    await session.send('Page.stopScreencast').catch(() => {})
    await session.detach().catch(() => {})
  }

  async #runTask(task) {
    this.current = task
    this.#emitState()
    await this.store.setStatus(task, 'running', { error: null, pending: [], confirmed: false })
    this.log(`Starting "${task.title}"`)
    try {
      await this.#ensureBrowser()
      if (this.page && !this.page.isClosed()) await this.page.close()
      this.page = await this.browser.newPage()
      await this.page.setViewport({ width: 1280, height: 800 })
      await this.#startFrames()

      for (const action of task.actions) {
        if (action.status === 'done') continue
        if (task.cancelRequested) throw new Cancelled()
        action.status = 'running'
        await this.store.touch(task)
        this.log(`Action: ${action.type}`)
        try {
          await this.#perform(task, action)
        } catch (error) {
          action.status = error instanceof Cancelled ? 'pending' : 'failed'
          action.error = error.message
          throw error
        }
        action.status = 'done'
        delete action.error
        await this.store.touch(task)
      }
      await this.store.setStatus(task, 'done')
      this.log(`Finished "${task.title}"`)
    } catch (error) {
      if (error instanceof Cancelled) {
        await this.store.setStatus(task, 'cancelled', { error: null })
        this.log(`Stopped "${task.title}"`, 'warn')
      } else {
        await this.store.setStatus(task, 'failed', { error: error.message })
        this.log(`Failed: ${error.message}`, 'error')
      }
    } finally {
      delete task.cancelRequested
      this.current = null
      // Keep the final page open for review; stop streaming only if nothing else is queued.
      if (!this.store.list().some((candidate) => candidate.status === 'queued')) {
        await this.#stopFrames()
      }
      this.#emitState()
    }
  }

  #assertOrigin(task) {
    if (new URL(this.page.url()).origin !== new URL(task.url).origin) {
      throw new Error('The browser is on a different origin than the task URL; add an open action first.')
    }
  }

  async #perform(task, action) {
    const { page } = this
    switch (action.type) {
      case 'open': {
        const target = action.url ?? task.url
        if (new URL(target).origin !== new URL(task.url).origin) {
          throw new Error('open actions must stay on the task URL origin.')
        }
        await page.goto(target, { waitUntil: 'domcontentloaded', timeout: 30_000 })
        break
      }
      case 'fill': {
        this.#assertOrigin(task)
        const fields = action.fields ?? (parseGreenhouse(task.url) ? greenhouseFields : null)
        if (!fields) throw new Error('This URL has no preset; give the fill action a fields array.')
        const profile = JSON.parse(await readFile(this.profilePath, 'utf8'))
        if (action.values) profile.values = { ...profile.values, ...action.values }
        const pending = await fillApplication(page, { url: task.url, fields }, profile, this.profilePath, this.draft)
        task.pending = pending
        if (pending.length) this.log(`Review these fields: ${pending.join(', ')}`, 'warn')
        break
      }
      case 'click':
        this.#assertOrigin(task)
        await page.locator(action.selector).setTimeout(10_000).click()
        break
      case 'type':
        this.#assertOrigin(task)
        await page.locator(action.selector).setTimeout(10_000).fill(action.value)
        break
      case 'wait':
        if (action.selector) await page.waitForSelector(action.selector, { visible: true, timeout: 30_000 })
        else await new Promise((done) => setTimeout(done, action.ms))
        break
      case 'screenshot':
        // Screencast only emits on visual change; give it a moment to deliver a fresh frame.
        await new Promise((done) => setTimeout(done, 400))
        break
      case 'submit':
        await this.#approveThenSubmit(task, action)
        break
    }
  }

  async #approveThenSubmit(task, action) {
    this.#assertOrigin(task)
    await this.store.setStatus(task, 'awaiting_approval')
    this.log('Review the form in the workstation, then approve or reject the submission.', 'warn')
    this.#emitState()
    try {
      await new Promise((resolveApproval, rejectApproval) => {
        this.approval = { task, resolve: resolveApproval, reject: rejectApproval }
        this.#emitState()
      })
    } finally {
      this.approval = null
    }
    await this.store.setStatus(task, 'running')
    // From here the application may reach the employer, so a failure is no longer a safe retry.
    task.submitAttempted = true
    await this.store.touch(task)
    await clickSubmit(this.page, { url: task.url, submitSelector: action.submitSelector ?? 'button[type=submit]' })
    if (action.successSelector) {
      await this.page.waitForSelector(action.successSelector, { visible: true, timeout: 15_000 })
      task.confirmed = true
      this.log('The configured confirmation appeared.')
    } else {
      const seen = await this.page.waitForFunction(
        (source) => new RegExp(source, 'i').test(document.body?.innerText ?? ''),
        { timeout: 15_000 },
        CONFIRMATION_TEXT
      ).then(() => true, () => false)
      task.confirmed = seen
      if (seen) this.log('A submission confirmation message appeared.')
      else this.log('Submit clicked, but no confirmation was detected. Check the outcome in the workstation.', 'warn')
    }
  }

  approve(id) {
    if (this.approval?.task.id !== id) throw Object.assign(new Error('Task is not awaiting approval.'), { status: 409 })
    this.approval.resolve()
  }

  reject(id) {
    if (this.approval?.task.id !== id) throw Object.assign(new Error('Task is not awaiting approval.'), { status: 409 })
    this.approval.reject(new Error('Submission was rejected.'))
  }

  /** Stop a running task, or take a queued one off the queue. */
  async stop(id) {
    const task = this.store.get(id)
    if (this.current?.id === id) {
      task.cancelRequested = true
      this.approval?.reject(new Cancelled())
    } else if (task.status === 'queued') {
      await this.store.setStatus(task, 'cancelled')
    }
  }

  async close() {
    this.paused = true
    await this.#stopFrames()
    this.approval?.reject(new Cancelled())
    await this.looping?.catch(() => {})
    await this.browser?.close().catch(() => {})
    this.browser = null
  }
}
