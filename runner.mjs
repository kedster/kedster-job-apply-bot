import { readFile } from 'node:fs/promises'
import { EventEmitter } from 'node:events'
import { basename, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { connectChrome, releaseChrome } from './chrome.mjs'
import { browserGate, GATE_MESSAGES } from './browser-gates.mjs'
import { ApplicationPacer, fieldPacer } from './pacing.mjs'
import { draftAnswer, fillApplication } from './apply.mjs'
import { assistFill, planFields } from './assist.mjs'
import { greenhouseFields, parseGreenhouse } from './greenhouse.mjs'
import { copyPageText, inspectPage, PageInventoryStore, summarizeValidation } from './page-inventory.mjs'
import { sensitiveCategory } from './upstream/sensitive-questions.mjs'
import { actionSelector, matchesCapturedTarget, typeText } from './browser-fields.mjs'

const LOG_LIMIT = 500
const CONFIRMATION_TEXT = 'thank you for (applying|your application)|application (has been |was )?(received|submitted)|successfully submitted'
const correctionLabel = (label) => label.replace(/\s+/g, ' ').trim().toLowerCase()
const canCorrect = (field) => ['field', 'dropdown'].includes(field.kind) && !field.siteControl && !field.disabled && !field.readOnly &&
  typeof field.label === 'string' && Boolean(field.label.trim()) && !sensitiveCategory(field.label) &&
  (field.tag === 'textarea' || (field.tag === 'input' && ['text', 'search', 'email', 'tel', 'url', 'number'].includes(field.type)))
const canReplay = (field) => canCorrect(field) || (field.tag === 'select' && field.kind === 'dropdown' &&
  !field.siteControl && !field.disabled && !field.readOnly && Boolean(field.label?.trim()) && !sensitiveCategory(field.label))

async function selectAvailableOption(element, value) {
  const available = await element.evaluate((node, answer) =>
    [...node.options].some((option) => option.value === answer && !option.disabled && !option.parentElement?.disabled), value)
  return available && (await element.select(value)).includes(value)
}

class Cancelled extends Error {
  constructor() { super('Task was stopped.') }
}

class Handoff extends Error {
  constructor(kind, message) {
    super(message)
    this.kind = kind
  }
}

/**
 * Runs queued tasks one at a time in a shared Puppeteer browser and emits
 * `log`, `frame`, and `state` events for the workstation view.
 */
export class Runner extends EventEmitter {
  constructor(store, { profilePath = 'profile.json', draft = draftAnswer, launch, takeTab = () => null, aiAssist = false, planner = planFields, reportFailure = null, training, inventories, feedback, recorder, pacer = new ApplicationPacer(), fieldDelay = 250, emailWait = 90_000 } = {}) {
    super()
    this.store = store
    this.profilePath = resolve(profilePath)
    this.draft = draft
    this.aiAssist = aiAssist
    this.planner = planner
    this.reportFailure = reportFailure
    this.launch = launch ?? connectChrome
    this.takeTab = takeTab
    this.ownsBrowser = Boolean(launch)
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
    this.trainingSelection = null
    this.trainingSnapshot = null
    this.correctionSnapshot = null
    this.current = null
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
      awaitingApproval: this.parked.keys().next().value ?? null,
      attention: [...this.parked.keys()].map((id) => ({ id, message: this.store.get(id).attention })),
      nextStartAt: this.nextStartAt ?? null,
      queued: this.store.list().filter((task) => task.status === 'queued').map((task) => task.id),
      url: this.page && !this.page.isClosed() ? this.page.url() : null
    }
  }

  #emitState() { this.emit('state', this.state()) }

  /** Begin processing the queue; resolves when the queue drains. */
  start() {
    this.paused = false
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
      const queued = this.store.list().filter((candidate) => candidate.status === 'queued')
      const task = queued.find((candidate) => this.parked.has(candidate.id)) ?? queued[0]
      if (!task) break
      const next = this.parked.has(task.id) ? null : await this.pacer.claim().catch((error) => {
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
      await this.#runTask(task)
    }
  }

  async #ensureBrowser() {
    if (this.browser?.connected) return this.browser
    this.connecting ??= this.launch().then((browser) => {
      this.browser = browser
      browser.on('disconnected', () => { this.browser = null; this.page = null; this.pageTaskId = null })
      return browser
    }).finally(() => { this.connecting = null })
    return this.connecting
  }

  getBrowser() { return this.#ensureBrowser() }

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
    await this.recorder?.snapshot(id)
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
          if (!await selectAvailableOption(element, correction.value)) {
            pending.push(`Saved option is unavailable for: ${field.label}`)
            continue
          }
        } else {
          await typeText(this.page, element, correction.value, signal)
        }
        this.#assertOrigin(task)
        if (!await element.evaluate((node, value) => node.value === value, correction.value)) {
          throw new Error('The application did not retain the corrected answer.')
        }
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
    const handoff = this.parked.get(task.id)
    if (handoff) {
      clearTimeout(handoff.timer)
      this.parked.delete(task.id)
    }
    this.current = task
    this.pointerMoved = false
    this.pointerInterrupt = new AbortController()
    this.#emitState()
    for (const [page, prepared] of this.preparedPages) {
      if (prepared.task === task && page !== handoff?.page) {
        prepared.stop()
        if (!page.isClosed()) await page.close()
      }
    }
    await this.store.setStatus(task, 'running', {
      error: null, pending: handoff ? task.pending : [], confirmed: false, attention: null, prepared: false
    })
    this.log(`Starting "${task.title}"`)
    let stage = 'startup'
    let claim
    try {
      if (!handoff && this.recorder) {
        if (this.contract) await this.contract.call('trace.open', {}, { task })
        else await this.recorder.start(task)
      }
      await this.#ensureBrowser()
      if (this.page && this.page !== handoff?.page && !this.page.isClosed() &&
          !this.preparedPages.has(this.page) && ![...this.parked.values()].some((parked) => parked.page === this.page)) await this.page.close()
      this.pageTaskId = null
      this.page = handoff?.page ?? this.takeTab(task) ?? await this.browser.newPage()
      this.pageTaskId = task.id
      if (this.contract) {
        const session = await this.page.createCDPSession()
        let tabId
        try {
          const { targetInfo } = await session.send('Target.getTargetInfo')
          tabId = targetInfo.targetId
        } finally {
          await session.detach()
        }
        const jobId = this.contract.funnel.list().find((job) => job.taskId === task.id)?.id ?? task.id
        claim = await this.contract.call('claim.acquire', { tabId, jobId, host: new URL(task.url).hostname, writer: 'basic' })
      }
      if (!handoff) {
        const page = this.page
        await this.recorder?.attach(task, page)
        await page.exposeFunction('__applicationPointerInterrupt', () => {
          if (this.current?.id === task.id && this.page === page) {
            this.pointerMoved = true
            this.recorder?.source(task.id, 'operator')
            this.pointerInterrupt.abort()
          }
        })
        await page.evaluateOnNewDocument(() => {
          if (window.top !== window) return
          addEventListener('pointermove', (event) => {
            if (event.isTrusted && event.pointerType === 'mouse' && (event.movementX || event.movementY)) {
              window.__applicationPointerInterrupt().catch(() => {})
            }
          }, { passive: true })
        })
      }
      if (this.aiAssist && !handoff) {
        this.page.on('dialog', (dialog) => {
          this.log('A browser dialog appeared; dismissing it for manual review.', 'warn')
          dialog.dismiss().catch((error) => this.log(`Could not dismiss browser dialog: ${error.message}`, 'error'))
        })
      }
      await this.#startFrames()

      for (const action of task.actions) {
        if (action.status === 'done') continue
        if (task.cancelRequested) throw new Cancelled()
        this.#interruptOnPointer()
        stage = action.type
        action.status = 'running'
        await this.store.touch(task)
        this.log(`Action: ${action.type}`)
        try {
          if (action.type !== 'open') await this.#checkGate()
          try {
            if (['fill', 'type'].includes(action.type)) this.recorder?.source(task.id, 'profile')
            await this.#perform(task, action)
          } catch (error) {
            if (error instanceof Cancelled || error instanceof Handoff || task.cancelRequested) throw error
            await this.#checkGate()
            if (['fill', 'type', 'wait'].includes(action.type) && this.page && !this.page.isClosed()) {
              throw new Handoff('error', `The ${action.type} step could not finish. ${error.message} Correct the issue in Chrome, then choose Continue to retry this step.`)
            }
            throw error
          } finally {
            this.recorder?.source(task.id, 'operator')
          }
          if (action.type !== 'submit') await this.#checkGate()
          if (['click', 'type', 'wait', 'screenshot'].includes(action.type)) await this.capturePage(task.id)
        } catch (error) {
          action.status = error instanceof Handoff && ['open', 'click'].includes(action.type) ? 'done' :
            error instanceof Cancelled || error instanceof Handoff ? 'pending' : 'failed'
          action.error = error.message
          throw error
        }
        action.status = 'done'
        delete action.error
        await this.store.touch(task)
      }
      if (!task.prepared && task.actions.some((action) => action.type === 'fill')) {
        await this.#prepareForManualSubmission(task, {})
      }
      await this.store.setStatus(task, 'done')
      if (!task.prepared) await this.recorder?.outcome(task.id, 'abandoned')
      this.log(`Finished "${task.title}"`)
    } catch (error) {
      if (error instanceof Handoff) {
        await this.#park(task, error)
      } else if (error instanceof Cancelled) {
        await this.recorder?.record(task.id, { event: 'intervention', type: 'stop' })
        await this.recorder?.outcome(task.id, 'abandoned')
        await this.store.setStatus(task, 'cancelled', { error: null })
        this.log(`Stopped "${task.title}"`, 'warn')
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
      if (claim) {
        await this.contract.call('claim.release', { tabId: claim.tabId, token: claim.token }).catch(() => {
          this.log('The tab claim could not be released. It will expire automatically.', 'warn')
        })
      }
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
          await this.#checkGate()
          await this.capturePage(task.id)
        break
      }
      case 'fill': {
        this.#assertOrigin(task)
        const fields = action.fields ?? (parseGreenhouse(task.url) ? greenhouseFields : null)
        const profile = JSON.parse(await readFile(this.profilePath, 'utf8'))
        if (action.values) profile.values = { ...profile.values, ...action.values }
        if (!fields && !this.aiAssist) throw new Error('This URL has no preset; give the fill action a fields array or enable AI_ASSIST.')
        const onField = async (message, field, attachment) => {
          this.log(`${message} (${field}).`)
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
            () => this.log('Opening the application link on the same origin.'), true,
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
        throw new Handoff('click', `Perform the configured click in Chrome (${action.selector}), then choose Continue.`)
      case 'type': {
        this.#assertOrigin(task)
        const selector = await actionSelector(page, action.selector)
        const element = await page.locator(selector).setTimeout(10_000).waitHandle({ signal: this.pointerInterrupt.signal })
        try {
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
      case 'screenshot':
        // Screencast only emits on visual change; give it a moment to deliver a fresh frame.
        await new Promise((done) => setTimeout(done, 400))
        break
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
    if (this.pointerMoved) throw new Handoff('pointer', 'Mouse movement detected in the application tab. You have control in Chrome. Choose Continue when you want the agent to resume.')
  }

  async #checkGate() {
    const gate = await browserGate(this.page)
    if (gate) throw new Handoff(gate, GATE_MESSAGES[gate])
    this.#interruptOnPointer()
  }

  async #park(task, handoff) {
    const { kind, message } = handoff
    const page = this.page
    const timer = kind === 'email' ? setTimeout(async () => {
      if (this.parked.get(task.id)?.page !== page || await browserGate(page).catch(() => null) !== 'email') return
      const overdue = 'The verification email has not been confirmed. Check spam, the address entered, or resend in Chrome. Continue after entering the code.'
      this.log(overdue, 'warn', task.id)
      await this.store.touch(Object.assign(task, { attention: overdue })).catch(() => {})
    }, this.emailWait) : null
    timer?.unref()
    this.parked.set(task.id, { page, timer })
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

  async #prepareForManualSubmission(task, action) {
    this.#assertOrigin(task)
    const validation = await this.validatePage(task.id)
    const unresolved = [...validation.invalid, ...validation.unknownRequired]
    const flagged = this.feedback?.priorityContext(task).length ?? 0
    if (flagged) task.pending.unshift(`Recheck ${flagged} flagged issue(s) in Feedback notes, including resolved flags.`)
    if (validation.truncated) task.pending.push('Page validation was truncated; review the form manually.')
    for (const field of unresolved) {
      const message = `Review field ${field.number}: ${field.label || field.type || 'unlabelled field'}`
      if (!task.pending.includes(message)) task.pending.push(message)
    }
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

  async focusPrepared(id) {
    const parked = this.parked.get(id)
    if (parked && !parked.page.isClosed()) return parked.page.bringToFront()
    if (this.pageTaskId === id && this.page && !this.page.isClosed()) return this.page.bringToFront()
    const entry = [...this.preparedPages].find(([, prepared]) => prepared.task.id === id)
    if (!entry) throw Object.assign(new Error('The prepared Chrome tab is no longer tracked.'), { status: 409 })
    await entry[0].bringToFront()
  }

  async approve(id) {
    const handoff = this.parked.get(id)
    const task = this.store.get(id)
    if (!handoff || task.status !== 'awaiting_approval') throw Object.assign(new Error('Task is not waiting for your input.'), { status: 409 })
    if (handoff.page.isClosed()) throw Object.assign(new Error('The application tab was closed. Stop this handoff and queue the task again.'), { status: 409 })
    const gate = await browserGate(handoff.page)
    if (gate) throw Object.assign(new Error(GATE_MESSAGES[gate]), { status: 409 })
    if (this.parked.get(id) !== handoff || task.status !== 'awaiting_approval') return
    clearTimeout(handoff.timer)
    await this.recorder?.record(task.id, { event: 'intervention', type: 'continue' })
    await this.store.setStatus(task, 'queued', { attention: null })
    this.start()
  }

  async reject(id) {
    if (!this.parked.has(id)) throw Object.assign(new Error('Task is not waiting for your input.'), { status: 409 })
    await this.stop(id)
  }

  /** Stop a running task, or take a queued one off the queue. */
  async stop(id) {
    const task = this.store.get(id)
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

  async close() {
    this.pause()
    await this.#stopFrames()
    for (const { timer } of this.parked.values()) clearTimeout(timer)
    await this.looping?.catch(() => {})
    for (const { stop } of this.preparedPages.values()) stop()
    await this.recorder?.close()
    if (this.browser) await releaseChrome(this.browser, this.ownsBrowser).catch(() => {})
    this.browser = null
  }
}
