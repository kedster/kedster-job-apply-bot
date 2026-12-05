import { readFile } from 'node:fs/promises'
import { EventEmitter } from 'node:events'
import { resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import puppeteer from 'puppeteer'
import { clickSubmit, draftAnswer, fillApplication } from './apply.mjs'
import { assistFill, planFields } from './assist.mjs'
import { greenhouseFields, parseGreenhouse } from './greenhouse.mjs'
import { inspectPage, PageInventoryStore, summarizeValidation } from './page-inventory.mjs'
import { sensitiveCategory } from './upstream/sensitive-questions.mjs'

const LOG_LIMIT = 500
const CONFIRMATION_TEXT = 'thank you for (applying|your application)|application (has been |was )?(received|submitted)|successfully submitted'
const correctionLabel = (label) => label.replace(/\s+/g, ' ').trim().toLowerCase()
const canCorrect = (field) => ['field', 'dropdown'].includes(field.kind) && !field.disabled && !field.readOnly &&
  typeof field.label === 'string' && Boolean(field.label.trim()) && !sensitiveCategory(field.label) &&
  (field.tag === 'textarea' || (field.tag === 'input' && ['text', 'search', 'email', 'tel', 'url', 'number'].includes(field.type)))

class Cancelled extends Error {
  constructor() { super('Task was stopped.') }
}

class Rejected extends Error {
  constructor() { super('Submission was rejected.') }
}

/**
 * Runs queued tasks one at a time in a shared Puppeteer browser and emits
 * `log`, `frame`, and `state` events for the workstation view.
 */
export class Runner extends EventEmitter {
  constructor(store, { profilePath = 'profile.json', headless = true, chromeArgs = [], draft = draftAnswer, launch, aiAssist = false, planner = planFields, reportFailure = null, training, inventories, feedback } = {}) {
    super()
    this.store = store
    this.profilePath = resolve(profilePath)
    this.headless = headless
    this.draft = draft
    this.aiAssist = aiAssist
    this.planner = planner
    this.reportFailure = reportFailure
    this.launch = launch ?? (() => puppeteer.launch({ headless: this.headless, args: chromeArgs }))
    this.browser = null
    this.page = null
    this.pageTaskId = null
    this.pageInventories = inventories ?? new PageInventoryStore()
    this.training = training
    this.feedback = feedback
    this.trainingSelection = null
    this.trainingSnapshot = null
    this.correctionSnapshot = null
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
    try {
      this.browser = await this.launch()
    } catch (error) {
      if (this.current?.cancelRequested) throw new Cancelled()
      this.log(`Browser startup failed: ${error.message}. Auto-healing: restarting the browser once.`, 'warn')
      this.browser = await this.launch()
    }
    this.browser.on('disconnected', () => { this.browser = null; this.page = null; this.pageTaskId = null })
  }

  async capturePage(id) {
    const page = this.page
    if (!page || page.isClosed() || this.pageTaskId !== id) {
      throw Object.assign(new Error('No browser page is open for this task.'), { status: 409 })
    }
    const url = page.url()
    const snapshot = await inspectPage(page)
    if (this.page !== page || this.pageTaskId !== id || page.isClosed() || page.url() !== url) {
      throw Object.assign(new Error('The page changed while it was being inspected; try again.'), { status: 409 })
    }
    return this.pageInventories.add(id, snapshot)
  }

  async validatePage(id) {
    return summarizeValidation(await this.capturePage(id))
  }

  async correctionFields(id) {
    const page = this.trainingPage(id)
    const url = page.url()
    const snapshot = await this.capturePage(id)
    if (this.trainingPage(id) !== page || page.url() !== url || snapshot.truncated) {
      throw new Error('The page changed or its inventory is truncated; scan it again.')
    }
    const token = randomUUID()
    this.correctionSnapshot = { id, page, url, snapshot, token }
    return {
      token,
      fields: snapshot.entries.filter(canCorrect).map(({ number, label, tag, type }) => ({ number, label, tag, type }))
    }
  }

  async selectCorrection(id, token, number, value) {
    const page = this.trainingPage(id)
    const scan = this.correctionSnapshot
    if (!scan || scan.id !== id || scan.page !== page || scan.url !== page.url() || scan.token !== token) {
      throw Object.assign(new Error('The field scan is stale; scan the page again.'), { status: 409 })
    }
    if (!Number.isInteger(number) || typeof value !== 'string' || !value.trim() || value.length > 5000) {
      throw new Error('Select a field and enter an answer of up to 5000 characters.')
    }
    const selected = scan.snapshot.entries.find((field) => field.number === number && canCorrect(field))
    const snapshot = await inspectPage(page)
    const matches = selected && snapshot.entries.filter((field) => canCorrect(field) && field.tag === selected.tag &&
      field.type === selected.type && correctionLabel(field.label) === correctionLabel(selected.label))
    if (!selected || snapshot.truncated || this.trainingPage(id) !== page || page.url() !== scan.url ||
        matches.length !== 1 || matches[0].selector !== selected.selector ||
        JSON.stringify(matches[0].rect) !== JSON.stringify(selected.rect)) {
      throw Object.assign(new Error('The field changed or is ambiguous; scan the page again or correct it manually.'), { status: 409 })
    }
    return { label: correctionLabel(selected.label), tag: selected.tag, type: selected.type, value }
  }

  async applyCorrections(task) {
    if (task.corrections === undefined) return []
    if (!Array.isArray(task.corrections) || task.corrections.length > 20) throw new Error('Invalid task corrections.')
    const pending = []
    for (const correction of task.corrections) {
      if (!correction || typeof correction.label !== 'string' || !correction.label ||
          typeof correction.value !== 'string' || !correction.value.trim() || correction.value.length > 5000 ||
          sensitiveCategory(correction.label)) throw new Error('Invalid task correction.')
      if (correction.taskUrl !== task.url) throw new Error('The task URL changed; saved corrections must be reviewed before filling.')
      this.#assertOrigin(task)
      const snapshot = await inspectPage(this.page)
      this.#assertOrigin(task)
      const matches = snapshot.entries.filter((field) => canCorrect(field) && field.tag === correction.tag &&
        field.type === correction.type && correctionLabel(field.label) === correction.label)
      if (snapshot.truncated || matches.length !== 1) {
        throw new Error(`Could not uniquely find the corrected field "${correction.label}"; review it manually.`)
      }
      const field = matches[0]
      const element = await this.page.$(field.selector)
      if (!element) throw new Error('The corrected field changed; review it manually.')
      try {
        if (!await element.isVisible() || !await element.evaluate((node, selector) =>
          node.isConnected && document.querySelector(selector) === node && !node.matches(':disabled,[readonly],[aria-readonly=true]'), field.selector)) {
          throw new Error('The corrected field changed; review it manually.')
        }
        this.#assertOrigin(task)
        await element.asLocator().fill(correction.value)
        this.#assertOrigin(task)
        if (!await element.evaluate((node, value) => node.value === value, correction.value)) {
          throw new Error('The application did not retain the corrected answer.')
        }
      } finally {
        await element.dispose()
      }
      pending.push(`Verify corrected field: ${field.label} (including any suggestions).`)
    }
    return pending
  }

  trainingPage(id) {
    const task = this.store.get(id)
    const page = this.page
    if (this.current || ['running', 'queued', 'awaiting_approval'].includes(task.status) || task.submitAttempted) {
      throw Object.assign(new Error('Training requires a stopped task with no submission attempt.'), { status: 409 })
    }
    if (!page || page.isClosed() || this.pageTaskId !== id ||
        new URL(page.url()).origin !== new URL(task.url).origin) {
      throw Object.assign(new Error('No matching browser page is open for this task.'), { status: 409 })
    }
    return page
  }

  async trainingFrame(id) {
    const page = this.trainingPage(id)
    const url = page.url()
    const before = await inspectPage(page)
    const data = await page.screenshot({ type: 'jpeg', quality: 70, encoding: 'base64' })
    const after = await inspectPage(page)
    if (this.trainingPage(id) !== page || page.url() !== url || JSON.stringify(before) !== JSON.stringify(after) || after.truncated) {
      throw new Error('The page changed or its inventory is truncated; refresh training.')
    }
    const token = randomUUID()
    this.trainingSnapshot = { id, page, url, snapshot: after, token }
    return { data, token }
  }

  async selectTrainingField(id, x, y, frameToken) {
    const page = this.trainingPage(id)
    const frame = this.trainingSnapshot
    if (!frame || frame.id !== id || frame.page !== page || frame.url !== page.url() || frame.token !== frameToken) {
      throw Object.assign(new Error('The training screen is stale; refresh it.'), { status: 409 })
    }
    const viewport = page.viewport()
    if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0 || x >= viewport.width || y >= viewport.height) {
      throw new Error('Select a point inside the browser view.')
    }
    const snapshot = await inspectPage(page)
    if (JSON.stringify(snapshot) !== JSON.stringify(frame.snapshot)) {
      throw Object.assign(new Error('The page changed; refresh the training screen.'), { status: 409 })
    }
    const entries = snapshot.entries.filter((entry) => entry.kind === 'field' || entry.kind === 'dropdown')
    const selected = await page.evaluate(({ x, y, entries }) => {
      const hit = document.elementFromPoint(x, y)
      const element = hit?.closest('input, textarea, select') ?? hit?.closest('label')?.control
      return entries.find((entry) => document.querySelector(entry.selector) === element) ?? null
    }, { x, y, entries })
    if (!selected || selected.disabled || (selected.tag === 'input' &&
        !['text', 'email', 'tel', 'url', 'number', 'search'].includes(selected.type))) {
      throw new Error('Select an enabled text field or dropdown; buttons, passwords, files and checkboxes are not supported.')
    }
    const element = await page.$(selected.selector)
    if (!element || this.trainingPage(id) !== page) {
      await element?.dispose()
      throw new Error('The field changed; select it again.')
    }
    const details = await element.evaluate((node) => ({
      readOnly: Boolean(node.readOnly),
      options: node.localName === 'select' ? [...node.options].filter((option) => !option.disabled)
        .map((option) => ({ label: option.label, value: option.value })) : []
    }))
    if (details.readOnly) { await element.dispose(); throw new Error('This field is read-only.') }
    await this.trainingSelection?.element.dispose()
    const token = randomUUID()
    const key = this.training.key(new URL(page.url()).origin, selected)
    this.trainingSelection = { id, page, element, selected, token, key, url: page.url() }
    return {
      token, label: selected.label, tag: selected.tag, type: selected.type,
      options: details.options, canSave: Boolean(key && this.training.file),
      saved: this.training.get(key)
    }
  }

  async applyTraining(id, token, value, save) {
    if (typeof value !== 'string' || value.length > 5000 || typeof save !== 'boolean') {
      throw new Error('Provide a correction of up to 5000 characters and a save choice.')
    }
    const selection = this.trainingSelection
    const page = this.trainingPage(id)
    if (!selection || selection.id !== id || selection.page !== page || selection.token !== token || selection.url !== page.url()) {
      throw Object.assign(new Error('The training selection is stale; select the field again.'), { status: 409 })
    }
    if (save && (!selection.key || !this.training.file)) throw new Error('This answer cannot be saved for reuse.')
    const snapshot = await inspectPage(page)
    const current = snapshot.entries.find((entry) => entry.selector === selection.selected.selector)
    if (this.trainingPage(id) !== page || page.url() !== selection.url ||
        snapshot.truncated || !current || current.disabled || current.label !== selection.selected.label ||
        current.tag !== selection.selected.tag || current.type !== selection.selected.type ||
        JSON.stringify(current.rect) !== JSON.stringify(selection.selected.rect) ||
        !await selection.element.evaluate((node, selector) => node.isConnected && document.querySelector(selector) === node && !node.readOnly, current.selector)) {
      throw Object.assign(new Error('The field changed; select it again.'), { status: 409 })
    }
    this.trainingSnapshot = null
    if (current.tag === 'select') {
      const available = await selection.element.evaluate((node, answer) =>
        [...node.options].some((option) => option.value === answer && !option.disabled && !option.parentElement?.disabled), value)
      if (!available) throw new Error('The selected option is no longer available.')
      const values = await selection.element.select(value)
      if (!values.includes(value)) throw new Error('The selected option is no longer available.')
    } else {
      await selection.element.asLocator().fill(value)
      if (!await selection.element.evaluate((node, expected) => node.value === expected, value)) {
        throw new Error('The application did not retain the correction.')
      }
    }
    this.trainingSelection = null
    await selection.element.dispose()
    if (save) {
      try { await this.training.save(selection.key, value) }
      catch (error) { throw new Error(`Correction entered, but the reusable answer could not be saved: ${error.message}`, { cause: error }) }
    }
    return { saved: save }
  }

  async forgetTraining(id, token) {
    this.trainingPage(id)
    const selection = this.trainingSelection
    if (!selection || selection.id !== id || selection.token !== token || !selection.key) {
      throw Object.assign(new Error('The training selection is stale; select the field again.'), { status: 409 })
    }
    await this.training.forget(selection.key)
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
    let stage = 'startup'
    try {
      await this.#ensureBrowser()
      if (this.page && !this.page.isClosed()) await this.page.close()
      this.pageTaskId = null
      this.page = await this.browser.newPage()
      this.pageTaskId = task.id
      if (this.aiAssist) {
        this.page.on('dialog', (dialog) => {
          this.log('A browser dialog appeared; dismissing it for manual review.', 'warn')
          dialog.dismiss().catch((error) => this.log(`Could not dismiss browser dialog: ${error.message}`, 'error'))
        })
      }
      await this.page.setViewport({ width: 1280, height: 800 })
      await this.#startFrames()

      for (const action of task.actions) {
        if (action.status === 'done') continue
        if (task.cancelRequested) throw new Cancelled()
        stage = action.type
        action.status = 'running'
        await this.store.touch(task)
        this.log(`Action: ${action.type}`)
        try {
          await this.#perform(task, action)
          if (['fill', 'click', 'type', 'wait', 'screenshot'].includes(action.type)) await this.capturePage(task.id)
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
        if (this.reportFailure && !(error instanceof Rejected)) {
          try {
            await this.reportFailure(stage)
            this.log('Sent a minimal failure report to GitHub.', 'warn')
          } catch (reportError) {
            this.log(`GitHub failure report could not be sent: ${reportError.message}`, 'error')
          }
        }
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
    if (['fill', 'click', 'type'].includes(action.type) && this.feedback?.pendingCategories(task).length) {
      throw new Error('Unresolved feedback needs review before interacting with the form; open Feedback notes.')
    }
    switch (action.type) {
      case 'open': {
        const target = action.url ?? task.url
        if (new URL(target).origin !== new URL(task.url).origin) {
          throw new Error('open actions must stay on the task URL origin.')
        }
        await page.goto(target, { waitUntil: 'domcontentloaded', timeout: 30_000 })
        await this.capturePage(task.id)
        break
      }
      case 'fill': {
        this.#assertOrigin(task)
        await this.capturePage(task.id)
        const fields = action.fields ?? (parseGreenhouse(task.url) ? greenhouseFields : null)
        const profile = JSON.parse(await readFile(this.profilePath, 'utf8'))
        if (action.values) profile.values = { ...profile.values, ...action.values }
        if (!fields && !this.aiAssist) throw new Error('This URL has no preset; give the fill action a fields array or enable AI_ASSIST.')
        const pending = fields
          ? await fillApplication(page, { url: task.url, fields }, profile, this.profilePath, this.draft)
          : await assistFill(page, profile, this.profilePath, this.planner,
            () => this.log('Opening the application link on the same origin.'), true,
            () => this.capturePage(task.id))
        task.pending = [...pending, ...await this.applyCorrections(task)]
        if (task.pending.length) this.log(`Review these fields: ${task.pending.join(', ')}`, 'warn')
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
    const validation = await this.validatePage(task.id)
    const unresolved = [...validation.invalid, ...validation.unknownRequired]
    if (validation.truncated) task.pending.push('Page validation was truncated; review the form manually.')
    for (const field of unresolved) {
      const message = `Review field ${field.number}: ${field.label || field.type || 'unlabelled field'}`
      if (!task.pending.includes(message)) task.pending.push(message)
    }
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
    if (this.feedback?.pendingCategories(this.approval.task).length) {
      throw Object.assign(new Error('Resolve the feedback notes before approving submission.'), { status: 409 })
    }
    this.approval.resolve()
  }

  reject(id) {
    if (this.approval?.task.id !== id) throw Object.assign(new Error('Task is not awaiting approval.'), { status: 409 })
    this.approval.reject(new Rejected())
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
