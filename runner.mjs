import { readFile } from 'node:fs/promises'
import { EventEmitter } from 'node:events'
import { basename, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { ChromeTabs, chromeTargetId, connectChrome, releaseChrome } from './chrome.mjs'
import { browserGate, GATE_MESSAGES } from './browser-gates.mjs'
import { identifyApplication, sameApplication } from './application-entry.mjs'
import { matchesOpenPosting } from './discovery.mjs'
import { ApplicationPacer, fieldPacer } from './pacing.mjs'
import { draftAnswer, fillApplication } from './apply.mjs'
import { assistFill, planFields } from './assist.mjs'
import { greenhouseFields, parseGreenhouse } from './greenhouse.mjs'
import { copyPageText, inspectPage, PageInventoryStore, summarizeValidation } from './page-inventory.mjs'
import { sensitiveCategory } from './upstream/sensitive-questions.mjs'
import { actionSelector, matchesCapturedTarget, mayAutofill, reviewOnlyQuestion, selectAvailableOption, typeText } from './browser-fields.mjs'

const LOG_LIMIT = 500
const fail = (status, message) => Object.assign(new Error(message), { status })
const READ_ONLY_ACTIONS = new Set(['open', 'screenshot'])
const OPTIONAL_FIELD_EVENTS = new Set(['Option needs manual review', 'Field did not retain typed value'])
const CONFIRMATION_TEXT = 'thank you for (applying|your application)|application (has been |was )?(received|submitted)|successfully submitted'
const correctionLabel = (label) => label.replace(/\s+/g, ' ').trim().toLowerCase()
const canCorrect = (field) => ['field', 'dropdown'].includes(field.kind) && !field.siteControl && !field.disabled && !field.readOnly &&
  typeof field.label === 'string' && Boolean(field.label.trim()) && !reviewOnlyQuestion(field.label) && !sensitiveCategory(field.label) &&
  (field.tag === 'textarea' || (field.tag === 'input' && ['text', 'search', 'email', 'tel', 'url', 'number'].includes(field.type)))
const canReplay = (field) => canCorrect(field) || (field.tag === 'select' && field.kind === 'dropdown' &&
  !field.siteControl && !field.disabled && !field.readOnly && Boolean(field.label?.trim()) &&
  !reviewOnlyQuestion(field.label) && !sensitiveCategory(field.label))

function formFingerprint(inventory) {
  if (!inventory?.entries || inventory.truncated) return null
  const fields = inventory.entries.filter((field) => ['field', 'dropdown'].includes(field.kind) &&
    !field.siteControl && !field.disabled && !field.readOnly && !['password', 'hidden'].includes(field.type))
  if (!fields.some((field) => field.required) || fields.some((field) => field.required && !(field.label || field.name || field.id))) return null
  return JSON.stringify(fields.map((field) => [field.form, field.kind, field.selector, field.tag, field.type,
    correctionLabel(field.label ?? ''), field.id, field.name, field.required, field.options]))
}

const matchesDriveTarget = (current, target) => current.split('#')[0] === target.split('#')[0] || sameApplication(current, target)

async function showsAlreadyApplied(page, target) {
  if (!matchesDriveTarget(page.url(), target)) return false
  return page.evaluate(() => {
    const notice = /^you(?: have|['’]ve)? already (?:applied|submitted an application) for this (?:job|position|role)[.!]?$/i
    return [...document.querySelectorAll('h1,h2,h3,[role="status"],[role="alert"],main p')].some((element) =>
      element.getClientRects().length && getComputedStyle(element).visibility === 'visible' &&
      !element.closest('[aria-hidden="true"]') && notice.test(element.innerText?.replace(/\s+/g, ' ').trim()))
  })
}

function reviewPageIdentity(page) {
  return page.evaluate(() => ({
    key: JSON.stringify([location.href, performance.timeOrigin,
      document.querySelector('main h1,h1,[aria-current=step]')?.textContent.trim().slice(0, 200),
      [...document.querySelectorAll('input:not([type=hidden]),textarea,select,[role=combobox]')]
        .filter((field) => field.getClientRects().length).slice(0, 160)
        .map((field) => [field.id, field.name, field.getAttribute('aria-label'), field.labels?.[0]?.textContent.trim().slice(0, 120)])]),
    title: (document.title || document.querySelector('h1')?.textContent || 'Application page').trim().slice(0, 160)
  }))
}

class Cancelled extends Error {
  constructor() { super('Task was stopped.') }
}

class PostingUnavailable extends Error {
  constructor(status) {
    super(`The application page returned HTTP ${status}. Review the posting link before trying again.`)
    this.httpStatus = status
  }
}

class AlreadyApplied extends Error {
  constructor() { super('The application page reports that you already applied for this job.') }
}

class Handoff extends Error {
  constructor(kind, message, reviewPageKey) {
    super(message)
    this.kind = kind
    this.reviewPageKey = reviewPageKey
  }
}

/**
 * Runs queued tasks one at a time in a shared Puppeteer browser and emits
 * `log`, `frame`, and `state` events for the workstation view.
 */
export class Runner extends EventEmitter {
  constructor(store, { profilePath = 'profile.json', draft = draftAnswer, launch, reopenBrowser, aiAssist = false, planner = planFields, reportFailure = null, training, inventories, feedback, recorder, review, pacer = new ApplicationPacer(), fieldDelay = 250, emailWait = 90_000, networkAllowed = () => true } = {}) {
    super()
    this.store = store
    this.networkAllowed = networkAllowed
    this.profilePath = resolve(profilePath)
    this.draft = draft
    this.aiAssist = aiAssist
    this.planner = planner
    this.reportFailure = reportFailure
    this.launch = launch ?? connectChrome
    this.reopenBrowser = reopenBrowser
    this.ownsBrowser = Boolean(launch)
    this.taskTabs = new ChromeTabs()
    this.watchedTabs = new WeakSet()
    this.loginTabWatchers = new WeakSet()
    this.pacer = pacer
    const spaceFields = fieldPacer(fieldDelay)
    this.waitForField = async () => {
      await spaceFields()
      this.#interruptOnPointer()
      if (this.current && this.feedback?.pendingCategories(this.current).length) {
        throw new Handoff('feedback', 'New feedback is waiting. Review the flag, mark it resolved, then choose Continue.')
      }
      await this.#checkGate()
      return this.pointerInterrupt.signal
    }
    this.emailWait = emailWait
    this.preparedPages = new Map()
    this.parked = new Map()
    this.browser = null
    this.page = null
    this.pageTaskId = null
    this.pageInventories = inventories ?? new PageInventoryStore()
    this.training = training
    this.feedback = feedback
    this.recorder = recorder
    this.review = review
    this.reviewPages = new Map()
    this.reviewCaptures = new Map()
    this.trainingSelection = null
    this.trainingSnapshot = null
    this.correctionSnapshot = null
    this.current = null
    this.looping = null
    this.driveControl = null
    this.driveSettling = new Map()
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
      awaitingApproval: this.parked.keys().next().value ?? null,
      attention: [...this.parked.keys()].map((id) => ({ id, message: this.store.get(id).attention })),
      nextStartAt: this.nextStartAt ?? null,
      queued: this.store.list().filter((task) => task.status === 'queued').map((task) => task.id),
      pageTaskId: this.pageTaskId,
      url: this.page && !this.page.isClosed() && !this.login?.isPrivate(this.pageTaskId) ? this.page.url() : null
    }
  }

  #emitState() { this.emit('state', this.state()) }

  /** Begin processing the queue; resolves when the queue drains. */
  start() {
    if (!this.networkAllowed()) return this.looping ?? Promise.resolve()
    this.paused = false
    if (this.driveControl) {
      this.legacyRequestedDuringDrive = true
      return this.looping
    }
    clearTimeout(this.paceTimer)
    this.nextStartAt = null
    this.#emitState()
    this.looping ??= this.#loop().finally(() => {
      this.looping = null
      this.#emitState()
    })
    return this.looping
  }

  pause() {
    this.paused = true
    clearTimeout(this.paceTimer)
    this.nextStartAt = null
    this.#emitState()
  }

  async #loop() {
    while (!this.paused) {
      const queued = this.store.list().filter((candidate) => candidate.status === 'queued' && !candidate.driveOnly)
      const task = queued.find((candidate) => this.parked.has(candidate.id)) ?? queued[0]
      if (!task) break
      const next = this.parked.has(task.id) ? null : await this.pacer.reserve().catch((error) => {
        this.log(`Pacing history could not be saved. Queue paused. ${error.message}`, 'error')
        this.pause()
        return null
      })
      if (this.paused) break
      if (next) {
        this.nextStartAt = next
        this.log(`Hourly application limit reached. Next start at ${new Date(next).toLocaleTimeString()}.`)
        this.paceTimer = setTimeout(() => this.start(), Math.max(1, next - Date.now()))
        this.paceTimer.unref()
        break
      }
      if (task.status !== 'queued') continue
      await this.#runTask(task)
    }
  }

  #assertDriveStart(task) {
    if (!this.networkAllowed()) throw fail(409, 'Start a search session before choosing Drive.')
    if (this.looping || this.driveSettling.has(task.id)) throw fail(409, 'Wait for the current application operation to finish.')
    if (this.contract?.funnel.driveHeld(task.url)) throw fail(409, 'This application host is on hold. Clear the hold to Drive.')
  }

  startDrive(id) {
    const task = this.store.get(id)
    if (!task.driveOnly || task.status !== 'queued') throw fail(409, 'Queue this job before choosing Drive.')
    this.#assertDriveStart(task)
    const control = { id, command: null }
    this.driveControl = control
    this.looping = this.#runDrive(task, control).catch((error) => {
      this.log(`Drive could not save its final state: ${error.message}`, 'error', id)
    }).finally(() => {
      this.driveControl = null
      this.looping = null
      this.#emitState()
      if (this.legacyRequestedDuringDrive) {
        this.legacyRequestedDuringDrive = false
        if (!this.paused) this.start()
      }
    })
    this.#emitState()
    return task
  }

  async #runDrive(task, control) {
    try {
      const next = task.driveStartedAt ? null : await this.pacer.reserve()
      if (control.command) return
      if (next) {
        const attention = `Hourly application limit reached. Choose Drive after ${new Date(next).toLocaleTimeString()}.`
        await this.store.setStatus(task, 'paused', { attention })
        this.log(attention, 'warn', task.id)
        return
      }
      if (!this.networkAllowed() || this.contract?.funnel.driveHeld(task.url)) {
        await this.store.setStatus(task, 'paused', { attention: 'Drive is on hold. Check the search session and application host.' })
        return
      }
      await this.#runTask(task)
    } catch (error) {
      await this.store.setStatus(task, 'failed', { error: error.message })
      this.log(`Drive failed: ${error.message}`, 'error', task.id)
    } finally {
      if (control.command) await this.#finishDriveControl(task, control.command)
      else if (task.driveStartedAt && !task.driveEndedAt) {
        await this.store.touch(Object.assign(task, { driveEndedAt: new Date().toISOString() }))
      }
    }
  }

  #driveIntervention(task) {
    return task.driveOnly && this.driveControl?.id === task.id ? this.driveControl.command : null
  }

  async #ensureBrowser({ reopen = false } = {}) {
    if (this.browser?.connected) return this.browser
    if (this.connecting) {
      if (reopen && this.reopenBrowser && !this.connectingMayReopen) {
        return this.connecting.catch(() => this.#ensureBrowser({ reopen: true }))
      }
      return this.connecting
    }
    this.connectingMayReopen = Boolean(reopen && this.reopenBrowser)
    const opener = this.connectingMayReopen ? this.reopenBrowser : this.launch
    this.connecting = opener().then((browser) => {
      this.browser = browser
      browser.on('disconnected', () => { this.browser = null; this.page = null; this.pageTaskId = null })
      return browser
    }).finally(() => { this.connecting = null })
    return this.connecting
  }

  getBrowser(options) { return this.#ensureBrowser(options) }

  taskPage(id) { return this.taskTabs.page(id) }

  async retireTaskTab(id) {
    if (this.current?.id === id) throw fail(409, 'Stop the current task before retiring its browser tab.')
    for (const prepared of this.preparedPages.values()) if (prepared.task.id === id) prepared.stop()
    const handoff = this.parked.get(id)
    clearTimeout(handoff?.timer)
    this.parked.delete(id)
    await this.recorder?.outcome(id, 'abandoned')
    this.taskTabs.forget(id)
    if (this.pageTaskId === id) { await this.#stopFrames(); this.page = null; this.pageTaskId = null }
    if (this.lastFrame?.taskId === id) this.lastFrame = null
  }

  async fillSavedLogin(id) {
    const task = this.store.get(id)
    const page = this.taskPage(id)
    if (!page || ['running', 'queued'].includes(task.status) || !this.networkAllowed()) {
      throw Object.assign(new Error('Open the login form in this task’s Chrome tab and pause the task first.'), { status: 409 })
    }
    const filled = await this.login?.fill(task, page, () => this.networkAllowed() && !['running', 'queued'].includes(task.status))
      .catch(() => { throw Object.assign(new Error('The saved login could not be filled. Try manually in Chrome.'), { status: 409 }) })
    if (!filled) throw Object.assign(new Error('No blank saved login field matched the current page.'), { status: 409 })
    return { filled }
  }

  async capturePage(id) {
    const page = this.taskTabs.page(id)
    if (!page) {
      throw Object.assign(new Error('No browser page is open for this task.'), { status: 409 })
    }
    const privacyEpoch = this.login?.epoch(id)
    if (this.login?.isPrivate(id) || this.store.get(id).authPrivacy || await browserGate(page)) {
      throw Object.assign(new Error('Page capture resumes after the login handoff.'), { status: 409 })
    }
    const url = page.url()
    const snapshot = await inspectPage(page)
    if (this.taskTabs.page(id) !== page || page.url() !== url || this.login?.epoch(id) !== privacyEpoch || this.login?.isPrivate(id) || this.store.get(id).authPrivacy || await browserGate(page)) {
      throw Object.assign(new Error('The page changed while it was being inspected; try again.'), { status: 409 })
    }
    await this.recorder?.snapshot(id)
    if (this.login?.epoch(id) !== privacyEpoch || this.login?.isPrivate(id) || this.store.get(id).authPrivacy) throw fail(409, 'Page capture was cancelled for private account entry.')
    return this.pageInventories.add(id, snapshot)
  }

  async validatePage(id) {
    return summarizeValidation(await this.capturePage(id))
  }

  async correctionFields(id) {
    const page = this.trainingPage(id)
    if (await browserGate(page)) throw fail(409, 'Corrections are hidden during account and verification entry.')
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
    if (await browserGate(page)) throw fail(409, 'Corrections are hidden during account and verification entry.')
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
    const saved = task.corrections ?? []
    if (!Array.isArray(saved) || saved.length > 20) throw new Error('Invalid task corrections.')
    const corrections = [...saved]
    const pending = []
    if (this.training?.answers.length) {
      this.#assertOrigin(task)
      const snapshot = await inspectPage(this.page)
      const origin = new URL(task.url).origin
      const fields = snapshot.entries.filter(canReplay)
      for (const field of fields) {
        const key = this.training.key(origin, field)
        const value = this.training.get(key)
        const label = correctionLabel(field.label)
        if (typeof value !== 'string' || (field.tag !== 'select' && !value.trim()) || saved.some((item) =>
          item?.label === label && item.tag === field.tag && item.type === field.type)) continue
        if (snapshot.truncated || fields.filter((candidate) => this.training.key(origin, candidate) === key).length !== 1) {
          pending.push(`Review saved answer for: ${field.label}`)
          continue
        }
        corrections.push({ label, tag: field.tag, type: field.type, value, taskUrl: task.url })
      }
    }
    for (const correction of corrections) {
      if (!correction || typeof correction.label !== 'string' || !correction.label ||
          typeof correction.value !== 'string' || (correction.tag !== 'select' && !correction.value.trim()) || correction.value.length > 5000 ||
          sensitiveCategory(correction.label)) throw new Error('Invalid task correction.')
      if (correction.taskUrl !== task.url) throw new Error('The task URL changed; saved corrections must be reviewed before filling.')
      this.#assertOrigin(task)
      const snapshot = await inspectPage(this.page)
      this.#assertOrigin(task)
      const matching = snapshot.entries.filter((field) => field.tag === correction.tag &&
        field.type === correction.type && correctionLabel(field.label) === correction.label)
      const matches = matching.filter(canReplay)
      if (!matches.length && matching.some((field) => field.siteControl)) {
        const warning = `Skipped saved correction for site navigation: ${correction.label}.`
        pending.push(warning)
        this.log(warning, 'warn')
        continue
      }
      if (snapshot.truncated || matches.length !== 1) {
        throw new Error(`Could not uniquely find the corrected field "${correction.label}"; review it manually.`)
      }
      const field = matches[0]
      const element = await this.page.$(field.selector)
      if (!element) throw new Error('The corrected field changed; review it manually.')
      try {
        if (!await element.isVisible() || !await element.evaluate(matchesCapturedTarget, field.selector)) {
          throw new Error('The corrected field changed; review it manually.')
        }
        this.#assertOrigin(task)
        const signal = await this.waitForField()
        if (field.tag === 'select') {
          if (!await selectAvailableOption(element, correction.value, signal)) {
            pending.push(`Saved option is unavailable for: ${field.label}`)
            continue
          }
        } else if (!await typeText(this.page, element, correction.value, signal)) {
          throw new Error('The application did not retain the corrected answer.')
        }
        this.#assertOrigin(task)
      } finally {
        await element.dispose()
      }
      pending.push(`Verify corrected field: ${field.label} (including any suggestions).`)
      this.log(`Reapplied and verified saved correction for field ${field.number}.`)
    }
    return pending
  }

  trainingPage(id) {
    const task = this.store.get(id)
    const page = this.taskTabs.page(id)
    if (task.authPrivacy || this.login?.isPrivate(id) || this.current?.id === id || ['running', 'queued', 'awaiting_approval'].includes(task.status) || task.submitAttempted) {
      throw Object.assign(new Error('Training requires a stopped task with no submission attempt.'), { status: 409 })
    }
    if (!page || new URL(page.url()).origin !== new URL(task.url).origin) {
      throw Object.assign(new Error('No matching browser page is open for this task.'), { status: 409 })
    }
    return page
  }

  async trainingFrame(id) {
    const page = this.trainingPage(id)
    const privacyEpoch = this.login?.epoch(id)
    if (await browserGate(page)) throw fail(409, 'Training images are hidden during account and verification entry.')
    const url = page.url()
    const before = await inspectPage(page)
    const data = await page.screenshot({ type: 'jpeg', quality: 70, encoding: 'base64' })
    const after = await inspectPage(page)
    if (this.trainingPage(id) !== page || page.url() !== url || this.login?.epoch(id) !== privacyEpoch || await browserGate(page) || JSON.stringify(before) !== JSON.stringify(after) || after.truncated) {
      throw new Error('The page changed or its inventory is truncated; refresh training.')
    }
    const token = randomUUID()
    this.trainingSnapshot = { id, page, url, snapshot: after, token }
    return { data, token }
  }

  async selectTrainingField(id, x, y, frameToken) {
    const page = this.trainingPage(id)
    if (await browserGate(page)) throw fail(409, 'Training is hidden during account and verification entry.')
    const frame = this.trainingSnapshot
    if (!frame || frame.id !== id || frame.page !== page || frame.url !== page.url() || frame.token !== frameToken) {
      throw Object.assign(new Error('The training screen is stale; refresh it.'), { status: 409 })
    }
    const viewport = page.viewport() ?? await page.evaluate(() => ({ width: innerWidth, height: innerHeight }))
    if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0 || x >= viewport.width || y >= viewport.height) {
      throw new Error('Select a point inside the browser view.')
    }
    const snapshot = await inspectPage(page)
    if (JSON.stringify(snapshot) !== JSON.stringify(frame.snapshot)) {
      throw Object.assign(new Error('The page changed; refresh the training screen.'), { status: 409 })
    }
    const entries = snapshot.entries.filter((entry) => !entry.siteControl && (entry.kind === 'field' || entry.kind === 'dropdown'))
    const selected = await page.evaluate(({ x, y, entries }) => {
      let hit = document.elementFromPoint(x, y)
      while (hit?.shadowRoot) {
        const inner = hit.shadowRoot.elementFromPoint(x, y)
        if (!inner || inner === hit) break
        hit = inner
      }
      const element = hit?.closest('input, textarea, select') ?? hit?.closest('label')?.control
      return entries.find((entry) => {
        let root = document
        const parts = entry.selector.split(' >>>> ')
        const target = parts.pop()
        for (const part of parts) root = root?.querySelector(part)?.shadowRoot
        return root?.querySelector(target) === element
      }) ?? null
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
    if (await browserGate(page)) throw fail(409, 'Training is hidden during account and verification entry.')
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
        !await selection.element.evaluate(matchesCapturedTarget, current.selector)) {
      throw Object.assign(new Error('The field changed; select it again.'), { status: 409 })
    }
    this.trainingSnapshot = null
    if (current.tag === 'select') {
      if (!await selectAvailableOption(selection.element, value)) throw new Error('The selected option is no longer available.')
    } else {
      if (!await typeText(page, selection.element, value)) {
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
    const taskId = this.pageTaskId
    const session = await page.createCDPSession()
    this.screencast = session
    let checking = false
    session.on('Page.screencastFrame', async ({ data, sessionId }) => {
      session.send('Page.screencastFrameAck', { sessionId }).catch(() => {})
      if (checking || this.screencast !== session || this.login?.isPrivate(taskId)) return
      checking = true
      const url = page.url()
      const privacyEpoch = this.login?.epoch(taskId)
      try {
        if (!await browserGate(page) && page.url() === url && this.screencast === session && !this.login?.isPrivate(taskId) && this.login?.epoch(taskId) === privacyEpoch) {
          this.#publishFrame(taskId, page, data)
        }
      } catch { /* Navigation can replace a frame before it is checked. */ }
      finally { checking = false }
    })
    await session.send('Page.startScreencast', { format: 'jpeg', quality: 60, maxWidth: 1280, maxHeight: 800, everyNthFrame: 1 })
  }

  #publishFrame(taskId, page, data) {
    this.lastFrame = { data, time: Date.now(), url: page.url(), taskId }
    this.emit('frame', this.lastFrame)
  }

  async captureReviewPage(id, { manual = false } = {}) {
    const task = this.store.get(id)
    const page = this.taskTabs.page(id)
    if (!page || (manual && task.status === 'running')) {
      throw Object.assign(new Error('Open the task’s Chrome tab and wait for filling to finish before capturing it.'), { status: 409 })
    }
    if (this.reviewCaptures.has(id)) return this.reviewCaptures.get(id)
    const capture = (async () => {
      const privacyEpoch = this.login?.epoch(id)
      if (task.authPrivacy || this.login?.isPrivate(id) || new URL(page.url()).origin !== new URL(task.url).origin || await browserGate(page)) {
        throw Object.assign(new Error('Return to the application form to save a screenshot.'), { status: 409 })
      }
      const { key, title } = await reviewPageIdentity(page)
      const previous = this.reviewPages.get(id)
      const image = { id: previous?.key === key ? previous.id : randomUUID(), title, capturedAt: new Date().toISOString() }
      const bytes = await this.review.capture(page)
      if (task.authPrivacy || this.login?.isPrivate(id) || this.login?.epoch(id) !== privacyEpoch || this.taskTabs.page(id) !== page || new URL(page.url()).origin !== new URL(task.url).origin || (await reviewPageIdentity(page)).key !== key || await browserGate(page)) {
        throw Object.assign(new Error('The application changed during the screenshot. Try again on the current page.'), { status: 409 })
      }
      await this.review.saveImage(id, image.id, bytes)
      task.reviewScreenshots = (task.reviewScreenshots ?? []).map((item) => item.id === image.id ? image : item)
      if (!task.reviewScreenshots.some((item) => item.id === image.id)) task.reviewScreenshots.push(image)
      this.reviewPages.set(id, { key, id: image.id })
      await this.store.touch(task)
      return image
    })()
    this.reviewCaptures.set(id, capture)
    try { return await capture } finally { this.reviewCaptures.delete(id) }
  }

  async #saveReviewCheckpoint(task) {
    if (!this.review) return
    try { await this.captureReviewPage(task.id) } catch (error) {
      this.log(`Could not save page screenshot: ${error.message}`, 'warn', task.id)
    }
  }

  async #stopFrames() {
    const session = this.screencast
    this.screencast = null
    if (!session) return
    await session.send('Page.stopScreencast').catch(() => {})
    await session.detach().catch(() => {})
  }

  async #openTrace(task) {
    if (this.contract) await this.contract.call('trace.open', {}, { task })
    else await this.recorder.start(task)
  }

  async #runTask(task) {
    let leaseTimer
    let leaseDeadline
    let leaseRenewal = Promise.resolve()
    const handoff = this.parked.get(task.id)
    const resumeDrive = task.driveOnly && task.actions.some((action) => action.status === 'done')
    if (handoff) {
      clearTimeout(handoff.timer)
      this.parked.delete(task.id)
    } else if (!resumeDrive) this.reviewPages.delete(task.id)
    this.approvedReviewPage = handoff?.approvedReviewPage
    this.current = task
    this.pointerMoved = false
    this.pointerInterrupt = new AbortController()
    this.#emitState()
    for (const prepared of this.preparedPages.values()) if (prepared.task === task) prepared.stop()
    let stage = 'startup'
    let claim
    const trace = !handoff && this.recorder && (!task.driveOnly || !this.recorder.current(task.id)?.active)
    try {
      await this.store.setStatus(task, 'running', {
        error: null, pending: handoff || resumeDrive ? task.pending : [], confirmed: false, attention: null, prepared: false,
        ...(task.driveOnly && { driveStartedAt: new Date().toISOString(), driveEndedAt: null, driveVerified: false,
          driveTermination: null, driveBlocked: null, driveDuplicate: false })
      })
      this.log(`Starting "${task.title}"`)
      if (trace && !task.driveOnly) await this.#openTrace(task)
      if (this.#driveIntervention(task)) return
      const browser = await this.#ensureBrowser({ reopen: true })
      if (this.#driveIntervention(task)) return
      if (task.browserTargetId === null) this.taskTabs.forget(task.id)
      let restoredApplication = Boolean(handoff?.page || this.taskTabs.page(task.id))
      this.page = handoff?.page ?? await this.taskTabs.open(task.id, browser, {
        restore: async () => {
          const saved = await this.#restoreClaimedTab(task, browser)
          if (!saved && resumeDrive) throw fail(409, 'The original Chrome tab is unavailable. Check the application before continuing.')
          restoredApplication = Boolean(saved)
          return saved
        }
      })
      await this.#rememberTaskTab(task, this.page)
      this.resumeOpenActionId = restoredApplication && task.actions[0]?.type === 'open' ? task.actions[0].id : null
      this.pageTaskId = task.id
      this.#emitState()
      if (this.#driveIntervention(task)) return
      if (this.contract) {
        const tabId = await chromeTargetId(this.page)
        const jobId = this.contract.funnel.list().find((job) => job.taskId === task.id)?.id ?? task.id
        claim = await this.contract.call('claim.acquire', { tabId, jobId, host: new URL(task.url).hostname, writer: 'basic' })
        this.writerLease = { claim, error: null }
        const expire = () => {
          this.writerLease.error ??= new Error('Writer claim expired before renewal completed.')
          this.pointerInterrupt.abort()
        }
        const scheduleDeadline = () => {
          clearTimeout(leaseDeadline)
          leaseDeadline = setTimeout(expire, Math.max(0, this.writerLease.claim.expiresAt - Date.now()))
          leaseDeadline.unref()
        }
        scheduleDeadline()
        const renew = () => {
          leaseRenewal = leaseRenewal.then(async () => {
            if (!this.writerLease || this.writerLease.error) return
            try {
              const renewed = await this.contract.call('claim.renew', { jobId, token: claim.token })
              if (this.writerLease.error || this.writerLease.claim.expiresAt <= Date.now()) {
                expire()
                return
              }
              this.writerLease.claim = renewed
              scheduleDeadline()
            } catch (error) {
              this.writerLease.error = error
              this.pointerInterrupt?.abort()
            }
          })
        }
        leaseTimer = setInterval(renew, 30_000)
        leaseTimer.unref()
      }
      const page = this.page
      if (trace) {
        if (task.driveOnly) await this.#openTrace(task)
        await this.recorder.attach(task, page)
      }
      if (!this.watchedTabs.has(page)) {
        await page.exposeFunction('__applicationPointerInterrupt', () => {
          if (this.current?.id === task.id && this.page === page) {
            this.pointerMoved = true
            this.recorder?.source(task.id, 'operator')
            this.pointerInterrupt.abort()
          }
        })
        const watchPointer = () => {
          if (window.top !== window) return
          addEventListener('pointermove', (event) => {
            if (event.isTrusted && event.pointerType === 'mouse' && (event.movementX || event.movementY)) {
              window.__applicationPointerInterrupt().catch(() => {})
            }
          }, { passive: true })
        }
        await page.evaluateOnNewDocument(watchPointer)
        await page.evaluate(watchPointer)
        if (this.aiAssist) page.on('dialog', (dialog) => {
          if (this.current?.id !== task.id || this.page !== page) return
          this.log('A browser dialog appeared; dismissing it for manual review.', 'warn')
          dialog.dismiss().catch((error) => this.log(`Could not dismiss browser dialog: ${error.message}`, 'error'))
        })
        this.watchedTabs.add(page)
      }
      await this.#startFrames()

      for (const action of task.actions) {
        if (this.#driveIntervention(task)) return
        if (action.status === 'done') continue
        if (task.driveOnly && task.driveTier === 'T0' && !READ_ONLY_ACTIONS.has(action.type)) continue
        if (task.driveOnly && this.contract?.funnel.driveHeld(task.url)) {
          throw new Handoff('host-hold', 'This application host is on hold. Clear the hold before continuing.')
        }
        if (task.cancelRequested) throw new Cancelled()
        this.#interruptOnPointer()
        stage = action.type
        action.status = 'running'
        await this.store.touch(task)
        this.log(`Action: ${action.type}`)
        try {
          this.#checkSession()
          if (action.type !== 'open') await this.#checkGate()
          try {
            if (['fill', 'type'].includes(action.type)) this.recorder?.source(task.id, 'profile')
            await this.#perform(task, action)
          } catch (error) {
            if (error instanceof Cancelled || error instanceof Handoff || error instanceof PostingUnavailable ||
                error instanceof AlreadyApplied || task.cancelRequested) throw error
            await this.#checkGate()
            if (['fill', 'type', 'wait'].includes(action.type) && this.page && !this.page.isClosed()) {
              throw new Handoff('error', `The ${action.type} step could not finish. ${error.message} Correct the issue in Chrome, then choose Continue to retry this step.`)
            }
            throw error
          } finally {
            this.recorder?.source(task.id, 'operator')
          }
          if (action.type !== 'submit') await this.#checkGate()
          if (['fill', 'type', 'screenshot'].includes(action.type)) await this.#saveReviewCheckpoint(task)
          if (['click', 'type', 'wait', 'screenshot'].includes(action.type)) await this.capturePage(task.id)
        } catch (error) {
          action.status = this.#driveIntervention(task) === 'abort' ? 'pending' :
            error instanceof Handoff && (error.kind === 'manual-step' ||
            (!['session', 'application-entry'].includes(error.kind) && ['open', 'click'].includes(action.type))) ? 'done' :
            error instanceof Cancelled || error instanceof Handoff ? 'pending' : 'failed'
          action.error = error.message
          throw error
        }
        action.status = 'done'
        delete action.error
        await this.store.touch(task)
      }
      if (this.#driveIntervention(task)) return
      if (task.driveOnly && task.driveTier === 'T0') {
        const verified = await this.#verifyObservation(task)
        const attention = verified ? 'Read-only observation matched the previously captured application form.' :
          'Read-only observation complete. The captured application form could not be verified.'
        await this.store.setStatus(task, 'done', { attention, driveVerified: verified })
      } else {
        if (!task.prepared && task.actions.some((action) => action.type === 'fill')) {
          await this.#checkGate()
          await this.#prepareForManualSubmission(task, {})
        }
        await this.store.setStatus(task, 'done')
      }
      if (!task.prepared) await this.recorder?.outcome(task.id, 'abandoned')
      this.log(`Finished "${task.title}"`)
    } catch (error) {
      if (this.#driveIntervention(task) === 'abort') return
      if (task.status === 'operator_filled' ||
          this.writerLease && (this.writerLease.error || this.writerLease.claim.expiresAt <= Date.now()) ||
          error instanceof Handoff && error.kind === 'claim-expired') {
        await this.store.setStatus(task, 'operator_filled', {
          attention: 'Writer claim expired or could not renew. Review the original Chrome tab before continuing.',
          claimExpiredAt: task.claimExpiredAt ?? new Date().toISOString()
        })
      } else if (error instanceof Handoff) {
        if (['error', 'pointer', 'operator-pause', 'manual-step'].includes(error.kind)) await this.#saveReviewCheckpoint(task)
        await this.#park(task, error)
      } else if (error instanceof Cancelled) {
        await this.recorder?.record(task.id, { event: 'intervention', type: 'stop' })
        await this.recorder?.outcome(task.id, 'abandoned')
        await this.store.setStatus(task, 'cancelled', { error: null })
        this.log(`Stopped "${task.title}"`, 'warn')
      } else if (error instanceof PostingUnavailable || error instanceof AlreadyApplied) {
        const duplicate = error instanceof AlreadyApplied
        await this.recorder?.outcome(task.id, 'blocked')
        await this.store.setStatus(task, duplicate ? 'cancelled' : 'failed', duplicate
          ? { attention: error.message, driveDuplicate: true }
          : { error: error.message, driveBlocked: error.httpStatus })
        await this.#notify(task, duplicate ? 'duplicate' : 'blocked', error.message)
        await this.taskPage(task.id)?.close().catch(() => {})
        if (this.pageTaskId === task.id) { this.page = null; this.pageTaskId = null }
        if (this.lastFrame?.taskId === task.id) this.lastFrame = null
        this.log(error.message, 'warn')
      } else {
        await this.recorder?.record(task.id, { event: 'failure', type: stage })
        await this.recorder?.outcome(task.id, 'blocked')
        await this.store.setStatus(task, 'failed', { error: error.message })
        this.log(`Failed: ${error.message}`, 'error')
        await this.#notify(task, 'failed', 'An application task failed. See its activity log.')
        if (this.reportFailure) {
          try {
            await this.reportFailure(stage)
            this.log('Sent a minimal failure report to GitHub.', 'warn')
          } catch (reportError) {
            this.log(`GitHub failure report could not be sent: ${reportError.message}`, 'error')
          }
        }
      }
    } finally {
      clearInterval(leaseTimer)
      await leaseRenewal
      clearTimeout(leaseDeadline)
      this.writerLease = null
      this.resumeOpenActionId = null
      if (claim) {
        await this.contract.call('claim.release', { tabId: claim.tabId, token: claim.token }).catch(() => {
          this.log('The tab claim could not be released. It will expire automatically.', 'warn')
        })
      }
      delete task.cancelRequested
      if (this.operatorPauseTaskId === task.id) this.operatorPauseTaskId = null
      this.current = null
      // Keep the final page open for review; stop streaming only if nothing else is queued.
      if (task.driveOnly || !this.store.list().some((candidate) => candidate.status === 'queued')) {
        await this.#stopFrames()
      }
      this.#emitState()
    }
  }

  async #verifyObservation(task) {
    const job = this.contract?.funnel.list().find((candidate) => candidate.taskId === task.id)
    const expectedUrl = job?.discovery?.applicationUrl
    const actualUrl = this.page.url()
    if (!expectedUrl || !matchesDriveTarget(actualUrl, expectedUrl)) return false
    const expected = formFingerprint(job.discovery.pages?.at(-1))
    if (!expected) return false
    return formFingerprint(await this.capturePage(task.id)) === expected && this.page.url() === actualUrl
  }

  #assertOrigin(task) {
    const current = this.page.url()
    if (new URL(current).origin !== new URL(task.url).origin) {
      throw new Error('The browser is on a different origin than the task URL; add an open action first.')
    }
    if (identifyApplication(current) && identifyApplication(task.url) && !sameApplication(current, task.url)) {
      throw new Error('The browser is on a different posting. Return to this application in Chrome.')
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
        let response
        if (this.resumeOpenActionId === action.id) {
          if (!matchesOpenPosting(target, page.url())) {
            throw new Handoff('application-entry', 'The saved tab is on a different screen. Return to this application in the same Workstation Chrome tab, then choose Continue.')
          }
          this.log('Continuing in the existing application screen without reopening the posting.')
        } else response = await page.goto(target, { waitUntil: 'domcontentloaded', timeout: 30_000 })
        if (task.driveOnly && response && [404, 410].includes(response.status()) && new URL(response.url()).origin === new URL(target).origin) {
          throw new PostingUnavailable(response.status())
        }
        await this.#checkGate()
        if (task.driveOnly && await showsAlreadyApplied(page, target)) throw new AlreadyApplied()
        await this.capturePage(task.id)
        break
      }
      case 'fill': {
        this.#assertOrigin(task)
        const fields = action.fields ?? (parseGreenhouse(task.url) ? greenhouseFields : null)
        const profile = JSON.parse(await readFile(this.profilePath, 'utf8'))
        if (action.values) profile.values = { ...profile.values, ...action.values }
        if (!fields && !this.aiAssist) throw new Error('This URL has no preset; give the fill action a fields array or enable AI_ASSIST.')
        const optionalTargets = new Set()
        const onField = async (message, field, attachment) => {
          this.log(`${message} (${field}).`)
          if (task.driveOnly && OPTIONAL_FIELD_EVENTS.has(message)) optionalTargets.add(field)
          if (!attachment) return
          await this.recorder?.record(task.id, { event: 'file', selector: field, value: '[REDACTED]' }, 'profile')
          if (!this.contract) return
          const job = this.contract.funnel.list().find((candidate) => candidate.taskId === task.id)
          const kind = /resume/i.test(attachment.profileKey ?? '') ? 'resume' :
            /cover/i.test(attachment.profileKey ?? '') ? 'cover_letter' : 'attachment'
          const file = await this.contract.call('file.put', { jobId: job?.id ?? task.id, kind, name: basename(attachment.path) },
            { sourcePath: attachment.path })
          if (job) await this.contract.funnel.recordFile(job.id, file)
        }
        const context = fields && await this.captureFillContext(task.id)
        const plan = fields && await this.recorder?.plan(task, context.currentPage, fields)
        if (plan?.pending.length) {
          task.pending = plan.pending
          throw new Handoff('drift', 'A saved field mapping changed. Open Trace review, map the field, then choose Continue.')
        }
        const pending = fields
          ? await fillApplication(page, { url: task.url, fields: plan?.fields ?? fields, context: JSON.stringify(context) },
            profile, this.profilePath, this.draft, onField, this.waitForField)
          : await assistFill(page, profile, this.profilePath, this.planner,
            () => { this.#checkSession(); this.log('Opening the application link on the same origin.') }, true,
            async () => {
              const context = await this.captureFillContext(task.id)
              this.log(`Processing ${context.earlierPages.length + 1} page captures before filling.`)
              return context
            }, onField, this.waitForField, this.recorder && (async (snapshot, proposed) => {
              const resolved = await this.recorder.plan(task, snapshot, proposed, 'ai')
              if (resolved.pending.length) {
                task.pending = resolved.pending
                throw new Handoff('drift', 'A saved AI field mapping changed. Open Trace review, map the field, then choose Continue.')
              }
              return resolved.fields
            }))
        task.pending = [...pending, ...await this.applyCorrections(task)]
        if (task.driveOnly) task.driveOptionalTargets = [...optionalTargets]
        const validation = await this.validatePage(task.id)
        for (const field of [...validation.invalid, ...validation.unknownRequired]) {
          task.pending.push(`Review field ${field.number}: ${field.label || field.type || 'unlabelled field'}`)
        }
        if (validation.truncated) task.pending.push('Page validation was truncated; review the form manually.')
        if (task.pending.length) this.log(`Review these fields: ${task.pending.join(', ')}`, 'warn')
        break
      }
      case 'click':
        this.#assertOrigin(task)
        await this.#saveReviewCheckpoint(task)
        throw new Handoff('click', `Perform the configured click in Chrome (${action.selector}), then choose Continue.`)
      case 'manual':
        throw new Handoff('manual-step', `Manual step for this task: ${action.message}`)
      case 'type': {
        this.#assertOrigin(task)
        const selector = await actionSelector(page, action.selector)
        const element = await page.locator(selector).setTimeout(10_000).waitHandle({ signal: this.pointerInterrupt.signal })
        try {
          if (!await mayAutofill(element)) {
            task.pending.push('Skipped a field that needs manual review.')
            break
          }
          const signal = await this.waitForField()
          if (!await typeText(page, element, action.value, signal)) throw new Error('The field did not retain its typed value.')
          this.log(`Typed and verified field (${selector}).`)
        } finally {
          await element.dispose()
        }
        break
      }
      case 'wait':
        if (action.selector) {
          const element = await page.waitForSelector(await actionSelector(page, action.selector), { visible: true, timeout: 30_000, signal: this.pointerInterrupt.signal })
          await element?.dispose()
        }
        else await delay(action.ms, undefined, { signal: this.pointerInterrupt.signal })
        break
      case 'screenshot': {
        const privacyEpoch = this.login?.epoch(task.id)
        if (task.authPrivacy || this.login?.isPrivate(task.id) || await browserGate(page)) throw new Handoff('private-account', 'Screenshots are hidden during private account verification.')
        const { data } = await this.screencast.send('Page.captureScreenshot', { format: 'jpeg', quality: 60 })
        if (task.authPrivacy || this.login?.isPrivate(task.id) || this.login?.epoch(task.id) !== privacyEpoch || await browserGate(page)) throw new Handoff('private-account', 'The screenshot was cancelled during private account verification.')
        this.#publishFrame(task.id, page, data)
        break
      }
      case 'submit':
        await this.#prepareForManualSubmission(task, action)
        break
    }
  }

  async captureFillContext(id) {
    const snapshot = await this.capturePage(id)
    const task = this.store.get(id)
    const pageCopies = [...(task.pageCopies ?? []), copyPageText(snapshot)]
    task.pageCopies = pageCopies
    await this.store.touch(task)
    this.log(`Saved page copy ${pageCopies.length} on this task before filling.`)
    const pages = await this.pageInventories.get(id)
    const priorityFeedback = this.feedback?.priorityContext(task) ?? []
    return { priorityFeedback, currentPage: snapshot, earlierPages: pages.filter((page) => page !== snapshot), pageCopies }
  }

  #interruptOnPointer() {
    if (this.current && this.operatorPauseTaskId === this.current.id) {
      throw new Handoff('operator-pause', 'Task paused for manual review. Make your correction in Chrome, then choose Continue.')
    }
    if (this.pointerMoved) throw new Handoff('pointer', 'Mouse movement detected in the application tab. You have control in Chrome. Choose Continue when you want the agent to resume.')
  }

  async #checkGate() {
    this.#checkSession()
    let gate = await browserGate(this.page)
    if (gate) {
      await this.#stopFrames()
      for (let attempt = 0; attempt < 3 && gate && this.accounts?.canAttempt(this.current, gate); attempt++) {
        let result
        const task = this.current, page = this.page
        try {
          result = await this.accounts.handle(task, page, gate, { signal: this.pointerInterrupt.signal, canWrite: () => {
            this.#checkSession(); this.#interruptOnPointer()
            return this.current === task && this.page === page && !task.cancelRequested && !this.#driveIntervention(task)
          } })
        } catch (error) {
          this.#checkSession(); this.#interruptOnPointer()
          if (task.cancelRequested) throw new Cancelled()
          if (error instanceof Handoff) throw error
          throw new Handoff(error.gate ?? gate, error.status ? error.message : 'Automatic account verification could not finish. Review the original Chrome tab before continuing.')
        }
        if (!result.handled) throw new Handoff(gate, result.message ?? GATE_MESSAGES[gate])
        gate = await browserGate(this.page)
      }
    }
    if (gate) {
      if (gate === 'login' && this.current?.login?.ref && this.current.driveTier !== 'T0' && this.login && !this.pointerMoved) {
        const filled = await this.login.fill(this.current, this.page, () => this.networkAllowed() && !this.pointerMoved && !this.current?.cancelRequested &&
          (!this.writerLease || !this.writerLease.error && this.writerLease.claim.expiresAt > Date.now()))
          .catch(() => 0)
        if (filled) throw new Handoff(gate, 'Saved login filled. Review it and sign in manually in Chrome, then choose Continue.')
      }
      throw new Handoff(gate, GATE_MESSAGES[gate])
    }
    if (this.current) {
      if (this.current.authPrivacy && !await this.accounts?.releasePrivacy(this.current, this.page)) {
        throw new Handoff('account-review', 'The authentication result is unrecognized and remains private. Open the actual application in the original Chrome tab, then Continue.')
      }
      // A manual-login session can precede Drive rather than park inside it.
      // End its recorder session only after the authentication gate is gone.
      await this.login?.end?.(this.current.id)
      this.login?.release(this.current.id)
      if (!this.screencast) {
        this.#checkSession(); this.#interruptOnPointer()
        await this.#startFrames()
      }
    }
    this.#checkSession()
    this.#interruptOnPointer()
  }

  #checkSession() {
    if (this.writerLease && (this.writerLease.error || this.writerLease.claim.expiresAt <= Date.now())) {
      throw new Handoff('claim-expired', 'Writer claim expired or could not renew. Review this application in Chrome.')
    }
    if (!this.networkAllowed()) throw new Handoff('session', 'Search session ended. Start a session, then choose Continue for this task.')
    if (this.current?.driveOnly && this.contract?.funnel.driveHeld(this.current.url)) throw new Handoff('host-hold', 'This application host is on hold. Resume the host before continuing.')
  }

  async #park(task, handoff) {
    const { kind, message } = handoff
    const page = this.page
    try { await this.accounts?.prepareManualChallenge(task, page, kind) } catch { this.log('Email request checkpoint is unavailable. Use manual verification or review Data & API settings.', 'warn', task.id) }
    const timer = kind === 'email' ? setTimeout(async () => {
      if (this.parked.get(task.id)?.page !== page || await browserGate(page).catch(() => null) !== 'email') return
      const overdue = 'The verification email has not been confirmed. Check spam, the address entered, or resend in Chrome. Continue after entering the code.'
      this.log(overdue, 'warn', task.id)
      await this.store.touch(Object.assign(task, { attention: overdue })).catch(() => {})
    }, this.emailWait) : null
    timer?.unref()
    this.parked.set(task.id, { page, timer, reviewPageKey: handoff.reviewPageKey, fieldSelector: handoff.fieldSelector })
    task.handoffHistory = [...(task.handoffHistory ?? []), { kind, message, at: new Date().toISOString() }].slice(-30)
    await this.recorder?.record(task.id, { event: 'intervention', type: kind })
    await this.recorder?.outcome(task.id, 'blocked', true)
    this.log(message, 'warn', task.id)
    await this.store.setStatus(task, 'awaiting_approval', { attention: message })
    await this.#notify(task, kind, 'An application tab needs operator review.')
    await this.capturePage(task.id).catch(() => {})
  }

  async #notify(task, kind, message) {
    if (!this.contract) return
    const jobId = this.contract.funnel.list().find((job) => job.taskId === task.id)?.id ?? task.id
    await this.contract.call('notify', { jobId, kind, message }).catch(() => {
      this.log('The application notification could not be saved.', 'warn', task.id)
    })
  }

  #optionalDriveControl(task, inventory, selector) {
    if (inventory.truncated || task.driveSkippedFields?.includes(selector)) return null
    const job = this.contract?.funnel.list().find((candidate) => candidate.taskId === task.id)
    const question = job?.discovery?.questions.find((item) => item.required === false && item.selector === selector)
    if (!question) return null
    const matches = inventory.entries.filter((field) => field.selector === selector ||
      (field.id && (selector === `[id="${field.id}"]` || selector === `#${field.id}`)))
    const [field] = matches
    if (matches.length !== 1 || !['field', 'dropdown'].includes(field.kind) || field.siteControl || field.disabled || field.readOnly ||
        field.required !== false || field.filled !== false) return null
    return field
  }

  async #prepareForManualSubmission(task, action) {
    this.#assertOrigin(task)
    const inventory = await this.capturePage(task.id)
    if (identifyApplication(task.url)?.provider === 'workday') {
      const labels = inventory.entries.map((entry) => entry.label?.trim())
      const canSubmit = labels.some((label) => /^(?:submit|submit application)$/i.test(label ?? ''))
      const atEntry = labels.some((label) => /^(?:apply|apply now|apply manually|create account|sign in)$/i.test(label ?? ''))
      const hasForm = inventory.entries.some((entry) => ['field', 'dropdown'].includes(entry.kind) && !entry.siteControl && !entry.disabled && !entry.readOnly)
      if (atEntry && !hasForm && !canSubmit) {
        await this.#saveReviewCheckpoint(task)
        throw new Handoff('application-entry', 'Open Apply Manually and complete sign-in in this Chrome tab, then choose Continue.')
      }
      if (!canSubmit && labels.some((label) => /^(?:save and continue|save & continue|next)$/i.test(label ?? ''))) {
        await this.#saveReviewCheckpoint(task)
        throw new Handoff('application-step', 'Review this application step and advance in Chrome, then choose Continue.')
      }
    }
    const validation = summarizeValidation(inventory)
    const unresolved = [...validation.invalid, ...validation.unknownRequired]
    const mapped = task.actions.filter(item => item.type === 'fill').flatMap(item => item.fields ?? []).map(field => field.selector).filter(Boolean)
    let mappedRequiredInvalid = false
    for (const selector of mapped) {
      const element = await this.page.$(await actionSelector(this.page, selector))
      try {
        if (element) for (const field of unresolved.filter(item => item.required)) {
          if (await element.evaluate(matchesCapturedTarget, field.selector)) mappedRequiredInvalid = true
        }
      } finally { await element?.dispose() }
    }
    const requiredBlocked = mappedRequiredInvalid || validation.truncated && (task.driveOnly || mapped.length > 0) ||
      task.driveOnly && unresolved.some(field => field.required)
    await this.recorder?.assertRequired(task.id, { ok: !requiredBlocked,
      unresolved: unresolved.filter(field => field.required).length, truncated: validation.truncated })
    const flagged = this.feedback?.priorityContext(task).length ?? 0
    const feedbackNotice = `Recheck ${flagged} flagged issue(s) in Feedback notes, including resolved flags.`
    if (flagged && !task.pending.includes(feedbackNotice)) task.pending.unshift(feedbackNotice)
    if (validation.truncated) task.pending.push('Page validation was truncated; review the form manually.')
    for (const field of unresolved) {
      const message = `Review field ${field.number}: ${field.label || field.type || 'unlabelled field'}`
      if (!task.pending.includes(message)) task.pending.push(message)
    }
    await this.#saveReviewCheckpoint(task)
    if (requiredBlocked) {
      throw new Handoff('required-field', 'A required answer or form check needs your input. Review the flagged fields in Chrome, then choose Continue.')
    }
    if (task.driveOnly) {
      const selector = task.driveOptionalTargets?.find((item) => this.#optionalDriveControl(task, inventory, item))
      if (selector) {
        const field = this.#optionalDriveControl(task, inventory, selector)
        const handoff = new Handoff('optional-field', `Review the optional field ${field.label || field.number} in Chrome, or choose Skip Field.`)
        throw Object.assign(handoff, { fieldSelector: selector })
      }
    }
    if (this.review?.pauseBeforeSubmit) {
      const { key } = await reviewPageIdentity(this.page)
      if (key !== this.approvedReviewPage) {
        throw new Handoff('pre-submit', 'Paused before submission. Review the page screenshots, then choose Continue when you are ready to submit in Chrome.', key)
      }
    }
    await this.accounts?.complete(task)
    task.prepared = true
    await this.recorder?.outcome(task.id, 'blocked', true)
    await this.#notify(task, 'prepared', 'Review and submit the prepared form in Chrome.')
    this.log('Prepared for manual submission. Review and submit in Chrome. The tab will stay open.')
    this.#watchSubmission(task, action, this.page)
  }

  #watchSubmission(task, action, page) {
    let checking = false
    let emailSince = null
    const stop = () => {
      clearInterval(timer)
      this.preparedPages.delete(page)
    }
    const timer = setInterval(async () => {
      if (checking) return
      if (page.isClosed() || !this.store.list().includes(task)) return stop()
      checking = true
      try {
        const gate = await browserGate(page)
        emailSince = gate === 'email' ? emailSince ?? Date.now() : null
        const attention = emailSince && Date.now() - emailSince >= this.emailWait
          ? 'Verification email still waiting. Check spam, the entered address, or use resend in Chrome.'
          : gate ? GATE_MESSAGES[gate].replace(', then choose Continue.', '.') : null
        if (attention !== task.attention) {
          task.attention = attention
          if (attention) this.log(attention, 'warn', task.id)
          if (attention) await this.recorder?.record(task.id, { event: 'intervention', type: gate })
          await this.store.touch(task)
        }
        if (gate || new URL(page.url()).origin !== new URL(task.url).origin) return
        const marker = action.successSelector ? await page.$(action.successSelector) : null
        const confirmed = action.successSelector
          ? await marker?.isVisible().finally(() => marker.dispose())
          : await page.evaluate((source) => new RegExp(source, 'i').test(document.body?.innerText ?? ''), CONFIRMATION_TEXT)
        if (!confirmed) return
        await this.store.touch(Object.assign(task, { confirmed: true, submitAttempted: true, attention: null }))
        this.log('Recorded the confirmation after manual submission.', 'info', task.id)
        const snapshot = await inspectPage(page)
        await this.pageInventories.add(task.id, snapshot)
        await this.recorder?.snapshot(task.id)
        await this.recorder?.outcome(task.id, 'complete')
        clearInterval(timer)
      } catch {
        // Navigation can replace the page while it is being inspected. The next poll checks it again.
      } finally {
        checking = false
      }
    }, 1000)
    timer.unref()
    this.preparedPages.set(page, { task, stop })
    page.once('close', stop)
  }

  async #rememberTaskTab(task, page) {
    const targetId = await chromeTargetId(page)
    if (task.browserTargetId !== targetId) {
      task.browserTargetId = targetId
      await this.store.touch(task)
    }
    if (this.loginTabWatchers.has(page)) return
    this.loginTabWatchers.add(page)
    page.on('popup', popup => {
      let adopting = false
      const canFollow = () => !popup.isClosed() && task.browserTargetId === targetId && this.taskPage(task.id) === page &&
        this.current?.id !== task.id && task.status !== 'operator_filled' && !task.claimExpiredAt &&
        !task.prepared && !task.submitAttempted && !task.confirmed
      const follow = async () => {
        if (adopting || !canFollow() || !matchesOpenPosting(task.url, popup.url())) return
        adopting = true
        try {
          const popupTargetId = await chromeTargetId(popup)
          const { claims } = this.contract ? await this.contract.snapshot() : { claims: [] }
          if (claims.some(claim => claim.tabId === popupTargetId) || !canFollow() || !matchesOpenPosting(task.url, popup.url())) return
          await this.taskTabs.adopt(task.id, this.browser, popup)
          const handoff = this.parked.get(task.id)
          if (handoff?.page === page) handoff.page = popup
          await this.#rememberTaskTab(task, popup)
        } catch (error) {
          this.log(`Could not follow the application tab: ${error.message}`, 'warn', task.id)
        } finally { adopting = false }
      }
      popup.on('framenavigated', frame => { if (frame === popup.mainFrame()) void follow() })
      void follow()
    })
  }

  async openTaskTab(id, { forLogin = false, existingOnly = false } = {}) {
    const task = this.store.get(id)
    if (task.browserTargetId === null) this.taskTabs.forget(id)
    const existing = this.taskTabs.get(id)
    if (existing) return existing
    const browser = await this.#ensureBrowser({ reopen: true })
    const page = await this.taskTabs.open(id, browser, {
      restore: async () => {
        const page = await this.#restoreClaimedTab(task, browser)
        const expiredReview = task.status === 'operator_filled' || Boolean(task.claimExpiredAt)
        const allowNewLoginTab = forLogin && !expiredReview && !task.submitAttempted && !task.confirmed && !['running', 'awaiting_approval'].includes(task.status)
        if (!page && (existingOnly || !allowNewLoginTab && (expiredReview || task.prepared || task.submitAttempted || task.status === 'awaiting_approval'))) {
          throw Object.assign(new Error('The original Chrome tab is unavailable. Check Chrome for this application.'), { status: 409 })
        }
        return page
      },
      initialize: (tab) => {
        if (!this.networkAllowed()) throw Object.assign(new Error('Start a search session before opening the task.'), { status: 409 })
        return tab.goto(task.url, { waitUntil: 'domcontentloaded', timeout: 30_000 })
      }
    })
    await this.#rememberTaskTab(task, page)
    return page
  }

  async #restoreClaimedTab(task, browser) {
    if (task.browserTargetId === null) return null
    const jobId = this.contract?.funnel.list().find((job) => job.taskId === task.id)?.id ?? task.id
    const { claims } = this.contract ? await this.contract.snapshot() : { claims: [] }
    const claim = claims.findLast((item) => item.jobId === jobId && item.host === new URL(task.url).hostname)
    const targetId = task.browserTargetId ?? claim?.tabId
    const owner = targetId && claims.findLast(item => item.tabId === targetId)
    if (!targetId || owner && owner.jobId !== jobId) return null
    for (const page of await browser.pages()) {
      if (await chromeTargetId(page).catch(() => null) === targetId) return page
    }
    return null
  }

  async approve(id) {
    const handoff = this.parked.get(id)
    const task = this.store.get(id)
    if (!handoff || task.status !== 'awaiting_approval') throw Object.assign(new Error('Task is not waiting for your input.'), { status: 409 })
    if (task.driveOnly) this.#assertDriveStart(task)
    if (handoff.page.isClosed()) throw Object.assign(new Error('The application tab was closed. Stop this handoff and queue the task again.'), { status: 409 })
    const gate = await browserGate(handoff.page)
    if (gate && !this.accounts?.canAttempt(task, gate)) throw Object.assign(new Error(GATE_MESSAGES[gate]), { status: 409 })
    await this.login?.end(id)
    await this.recorder?.record(task.id, { event: 'intervention', type: 'continue' })
    if (this.parked.get(id) !== handoff || task.status !== 'awaiting_approval') return
    if (!task.authPrivacy) this.login?.release(id)
    handoff.approvedReviewPage = handoff.reviewPageKey
    clearTimeout(handoff.timer)
    const attention = task.attention
    await this.store.setStatus(task, 'queued', { attention: null })
    if (!task.driveOnly) { this.start(); return }
    if (this.parked.get(id) !== handoff || task.status !== 'queued') return
    try { this.startDrive(id) } catch (error) {
      await this.store.setStatus(task, 'awaiting_approval', { attention })
      throw error
    }
  }

  async reject(id) {
    if (!this.parked.has(id)) throw Object.assign(new Error('Task is not waiting for your input.'), { status: 409 })
    await this.stop(id)
  }

  async parkTask(id) {
    const task = this.store.get(id)
    if (task.driveOnly) return this.parkDrive(id)
    const handoff = this.parked.get(id)
    if (task.status !== 'awaiting_approval' || !handoff || task.confirmed || task.submitAttempted) {
      throw fail(409, 'Park a task that is waiting for human input before submission.')
    }
    await this.store.setStatus(task, 'operator_filled', { attention: 'Parked for manual review. Check the original Chrome tab and resolve the outcome before retrying.' })
    clearTimeout(handoff.timer)
    this.parked.delete(id)
    await this.login?.end(id)
    this.login?.release(id)
    await this.recorder?.outcome(id, 'abandoned')
    this.#emitState()
    return task
  }

  pauseTask(id) {
    const task = this.store.get(id)
    if (this.current?.id !== id || task.status !== 'running') {
      throw Object.assign(new Error('Only a running task can be paused.'), { status: 409 })
    }
    this.operatorPauseTaskId = id
    this.pointerInterrupt.abort()
    return task
  }

  /** Stop a running task, or take a queued one off the queue. */
  async stop(id) {
    const task = this.store.get(id)
    if (task.driveOnly) return this.stopDrive(id)
    const handoff = this.parked.get(id)
    if (handoff) {
      clearTimeout(handoff.timer)
      this.parked.delete(id)
      await this.recorder?.record(id, { event: 'intervention', type: 'stop' })
      await this.recorder?.outcome(id, 'abandoned')
      await this.store.setStatus(task, 'cancelled', { attention: null })
    } else if (this.current?.id === id) {
      task.cancelRequested = true
    } else if (task.status === 'queued') {
      await this.store.setStatus(task, 'cancelled')
    }
  }

  stopDrive(id) { return this.#requestDriveControl(id, 'stop') }

  abortDrive(id) { return this.#requestDriveControl(id, 'abort') }

  parkDrive(id) { return this.#requestDriveControl(id, 'park') }

  async skipDriveField(id) {
    const task = this.store.get(id)
    if (!task.driveOnly || task.status !== 'awaiting_approval') throw fail(409, 'There is no paused Drive field to skip.')
    const handoff = this.parked.get(id)
    const selector = handoff?.fieldSelector
    if (!selector) throw fail(409, 'This step has no verified optional field to skip. Review the application in Chrome, then choose Continue or Park.')
    this.#assertDriveStart(task)
    const inventory = await this.capturePage(id)
    if (this.parked.get(id) !== handoff || task.status !== 'awaiting_approval' || !this.#optionalDriveControl(task, inventory, selector)) {
      throw fail(409, 'The optional field changed. Review it in Chrome before continuing.')
    }
    const previous = task.driveSkippedFields ?? []
    await this.store.touch(Object.assign(task, { driveSkippedFields: [...previous, selector] }))
    try { await this.approve(id) } catch (error) {
      await this.store.touch(Object.assign(task, { driveSkippedFields: previous }))
      throw error
    }
  }

  async #requestDriveControl(id, command) {
    const task = this.store.get(id)
    if (!task.driveOnly || task.confirmed || task.submitAttempted || task.driveDuplicate) throw fail(409, 'This application requires manual outcome review.')
    if (command === 'park' && !['awaiting_approval', 'paused'].includes(task.status)) {
      throw fail(409, 'Park is available after Drive has stopped for your input.')
    }
    if (task.status === 'cancelled' && task.driveTermination === command) return task
    if (command === 'stop' && ['done', 'failed', 'cancelled'].includes(task.status)) throw fail(409, 'This Drive has already ended.')
    const control = this.driveControl
    if (control?.id === id) {
      if (!control.command || command === 'abort') control.command = command
      if (command === 'abort') {
        this.pointerInterrupt?.abort()
        await this.taskPage(id)?.close().catch(() => {})
      }
      await this.looping
      return task
    }
    if (this.driveSettling.has(id)) throw fail(409, 'A Drive command is already being applied.')
    const settling = this.#finishDriveControl(task, command)
    this.driveSettling.set(id, settling)
    try { return await settling } finally { this.driveSettling.delete(id) }
  }

  async #finishDriveControl(task, command) {
    const id = task.id
    const handoff = this.parked.get(id)
    clearTimeout(handoff?.timer)
    this.parked.delete(id)
    if (command === 'abort') {
      const page = this.taskPage(id) ?? (this.browser?.connected ? await this.#restoreClaimedTab(task, this.browser) : null)
      if (page) {
        this.preparedPages.get(page)?.stop()
        await page.close()
      }
      if (this.pageTaskId === id) { this.page = null; this.pageTaskId = null }
      if (this.lastFrame?.taskId === id) this.lastFrame = null
      await this.login?.end(id)
      this.login?.release(id)
    }
    const now = new Date().toISOString()
    await this.recorder?.record(id, { event: 'intervention', type: command })
    if (command !== 'stop') {
      await this.recorder?.outcome(id, 'abandoned')
      await this.store.setStatus(task, 'cancelled', { driveEndedAt: now, driveTermination: command, prepared: false,
        attention: command === 'abort' ? 'Drive aborted. Review this application manually before trying again.' :
          'Drive parked for manual review. The application remains open in Chrome.' })
    } else if (task.driveBlocked || task.driveDuplicate) {
      await this.store.touch(Object.assign(task, { driveEndedAt: now }))
    } else if (!task.prepared) {
      await this.recorder?.outcome(id, 'blocked', true)
      await this.store.setStatus(task, 'paused', { driveEndedAt: now, driveTermination: 'stop',
        attention: 'Stopped after the current step. Choose Drive to continue.' })
    } else {
      await this.store.setStatus(task, 'done', { driveEndedAt: now, driveTermination: 'stop' })
    }
    this.#emitState()
    return task
  }

  async close() {
    this.pause()
    if (this.driveControl && !this.driveControl.command) this.driveControl.command = 'stop'
    await this.#stopFrames()
    for (const { timer } of this.parked.values()) clearTimeout(timer)
    await this.looping?.catch(() => {})
    await this.login?.close()
    for (const { stop } of this.preparedPages.values()) stop()
    await this.recorder?.close()
    await this.store.writeTail
    if (this.browser) await releaseChrome(this.browser, this.ownsBrowser).catch(() => {})
    this.browser = null
  }
}
