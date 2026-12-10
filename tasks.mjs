import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { EventEmitter } from 'node:events'
import { parseGreenhouse } from './greenhouse.mjs'
import { RECORD_SCHEMA, versionRecord } from './record-schema.mjs'
import { sameApplication } from './application-entry.mjs'

export const ACTION_TYPES = ['open', 'fill', 'click', 'type', 'wait', 'screenshot', 'manual', 'submit']
export const TASK_STATUSES = ['idle', 'queued', 'running', 'awaiting_approval', 'paused', 'done', 'failed', 'cancelled', 'operator_filled']

export function assertCorrectionEligible(task) {
  const types = task.actions.map((action) => action.type).join(',')
  if ((!task.prepared && task.status !== 'failed') || (task.prepared && task.status !== 'done') || task.submitAttempted ||
      !['open,fill,submit', 'open,fill,screenshot,submit'].includes(types) ||
      (!task.prepared && task.actions.at(-1).status !== 'failed') ||
      task.actions[1].fields?.some((field) => field?.question)) {
    throw Object.assign(new Error('This task cannot be safely rerun with a correction. Review it manually.'), { status: 409 })
  }
}

export function assertHttpUrl(value) {
  if (typeof value !== 'string' || !URL.canParse(value)) throw new Error('A valid url is required.')
  const url = new URL(value)
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  if (url.protocol !== 'https:' && !(loopback && url.protocol === 'http:')) {
    throw new Error('Use an HTTPS application URL or an HTTP localhost demo.')
  }
  return url.href
}

const text = (value, name, max = 2000) => {
  if (typeof value !== 'string' || !value.length || value.length > max) {
    throw new Error(`${name} must be a non-empty string up to ${max} characters.`)
  }
  return value
}

/** Validate one action and return a clean copy. */
export function normalizeAction(raw) {
  if (!raw || typeof raw !== 'object') throw new Error('Each action must be an object.')
  const { type } = raw
  if (!ACTION_TYPES.includes(type)) throw new Error(`Unknown action type. Use one of: ${ACTION_TYPES.join(', ')}.`)
  const action = { schema: RECORD_SCHEMA, id: randomUUID(), type, status: 'pending' }
  if (type === 'open') action.url = raw.url === undefined ? undefined : assertHttpUrl(raw.url)
  if (type === 'click') action.selector = text(raw.selector, 'selector', 500)
  if (type === 'manual') action.message = text(typeof raw.message === 'string' ? raw.message.trim() : '', 'Manual step', 500)
  if (type === 'type') {
    action.selector = text(raw.selector, 'selector', 500)
    action.value = text(raw.value, 'value', 5000)
  }
  if (type === 'wait') {
    if (raw.selector !== undefined) action.selector = text(raw.selector, 'selector', 500)
    const ms = raw.ms === undefined ? 1000 : Number(raw.ms)
    if (!Number.isFinite(ms) || ms < 0 || ms > 60_000) throw new Error('ms must be between 0 and 60000.')
    action.ms = ms
  }
  if (type === 'fill' && raw.fields !== undefined) {
    if (!Array.isArray(raw.fields)) throw new Error('fields must be an array.')
    action.fields = raw.fields
  }
  if (type === 'fill' && raw.values !== undefined) {
    const entries = raw.values && typeof raw.values === 'object' && !Array.isArray(raw.values) ? Object.entries(raw.values) : null
    if (!entries || entries.length > 200 || entries.some(([key, value]) => key.length > 200 || typeof value !== 'string' || value.length > 5000)) {
      throw new Error('values must be an object of up to 200 string answers.')
    }
    action.values = Object.fromEntries(entries)
  }
  if (type === 'submit') {
    if (raw.submitSelector !== undefined) action.submitSelector = text(raw.submitSelector, 'submitSelector', 500)
    if (raw.successSelector !== undefined) action.successSelector = text(raw.successSelector, 'successSelector', 500)
  }
  return action
}

/** Default action row for a URL, including confirmation tracking for Greenhouse. */
export function defaultActions(url) {
  const actions = [{ type: 'open' }, { type: 'fill' }, { type: 'screenshot' }]
  if (parseGreenhouse(url)) actions.push({ type: 'submit' })
  return actions
}

export class TaskStore extends EventEmitter {
  constructor(file) {
    super()
    this.file = file
    this.tasks = []
    this.writeTail = Promise.resolve()
  }

  async load() {
    if (!this.file) return
    let saved
    try {
      saved = JSON.parse(await readFile(this.file, 'utf8'))
    } catch (error) {
      if (error.code === 'ENOENT') return
      throw error
    }
    if (!Array.isArray(saved)) throw new Error('Invalid task store.')
    let changed = false
    this.tasks = saved.map((record) => {
      const task = versionRecord(record, 'task')
      if (!Array.isArray(task.actions)) throw new Error('Invalid task actions.')
      const actions = task.actions.map((action) => versionRecord(action, 'task action'))
      if (task === record && actions.every((action, index) => action === task.actions[index])) return task
      changed = true
      return { ...task, actions }
    })
    // A restart never authorizes a new Drive. Preserve its completed actions for review.
    for (const task of this.tasks) {
      if (task.driveOnly && ['queued', 'running', 'awaiting_approval'].includes(task.status) && !task.submitAttempted) {
        changed = true
        const needsReview = task.status === 'awaiting_approval' || task.prepared
        const now = new Date().toISOString()
        Object.assign(task, { status: needsReview ? 'cancelled' : 'paused', driveEndedAt: now, updatedAt: now,
          attention: needsReview ? 'The session ended while this application needed your review. Check the original Chrome tab.' :
            'The session ended. Choose Drive to continue from the last completed step.' })
        for (const action of task.actions) if (action.status === 'running') action.status = 'pending'
      } else if (task.status === 'awaiting_approval' && task.handoffHistory?.at(-1)?.kind === 'account') {
        changed = true
        task.status = 'operator_filled'
        task.attention = 'Account creation was interrupted. Review the original Chrome tab and resolve the outcome before retrying.'
        for (const action of task.actions) if (action.status === 'running') action.status = 'pending'
      } else if (task.status === 'running' || task.status === 'awaiting_approval') {
        changed = true
        if (task.submitAttempted) {
          // Submit may already have gone through; never rerun it automatically.
          task.status = 'failed'
          task.error = 'Interrupted after submit was attempted. Check the employer confirmation before retrying.'
        } else {
          task.status = 'queued'
          for (const action of task.actions) action.status = 'pending'
        }
      }
    }
    if (changed) await this.save()
  }

  async save() {
    if (!this.file) return
    const contents = JSON.stringify(this.tasks, null, 2)
    const write = this.writeTail.then(async () => {
      await mkdir(dirname(this.file), { recursive: true })
      const temp = `${this.file}.tmp`
      await writeFile(temp, contents)
      await rename(temp, this.file)
    })
    // Each caller receives its own error; a failed write must not block later saves.
    this.writeTail = write.then(() => undefined, () => undefined)
    return write
  }

  #changed(task) {
    this.emit('change', task)
    return this.save()
  }

  list() { return this.tasks }

  get(id) {
    const task = this.tasks.find((candidate) => candidate.id === id)
    if (!task) throw Object.assign(new Error('Task not found.'), { status: 404 })
    return task
  }

  #build({ url, title, actions, autoQueue = false } = {}, pageCopies) {
    const safeUrl = assertHttpUrl(url)
    const rawActions = actions ?? defaultActions(safeUrl)
    if (!Array.isArray(rawActions) || rawActions.length > 50) throw new Error('actions must be an array of up to 50 items.')
    const task = {
      schema: RECORD_SCHEMA,
      id: randomUUID(),
      url: safeUrl,
      title: typeof title === 'string' && title.trim() ? title.trim().slice(0, 200) : new URL(safeUrl).hostname,
      status: autoQueue ? 'queued' : 'idle',
      actions: rawActions.map(normalizeAction),
      pending: [],
      error: null,
      confirmed: false,
      submitAttempted: false,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    }
    if (pageCopies?.length) task.pageCopies = pageCopies
    return task
  }

  async create(input) {
    const task = this.#build(input)
    this.tasks.push(task)
    await this.#changed(task)
    return task
  }

  /** Create many tasks with one save; validates everything before adding any. */
  async createBatch(inputs, pageCopies = [], { driveOnly = false } = {}) {
    const created = inputs.map((input, index) => this.#build(input, pageCopies[index]))
    if (driveOnly) for (const task of created) task.driveOnly = true
    this.tasks.push(...created)
    for (const task of created) this.emit('change', task)
    await this.save()
    return created
  }

  async update(id, patch, pageCopies, { preserveApplicationTab = false } = {}) {
    const task = this.get(id)
    if (task.status === 'operator_filled' || task.claimExpiredAt) throw Object.assign(new Error('Resolve the writer review before editing this task.'), { status: 409 })
    if (task.status === 'running' || task.status === 'awaiting_approval') {
      throw Object.assign(new Error('Stop the task before editing it.'), { status: 409 })
    }
    let cleanupCredentials = false
    if (patch.title !== undefined) task.title = text(patch.title, 'title', 200)
    if (patch.url !== undefined) {
      const url = assertHttpUrl(patch.url)
      if (task.url !== url) {
        delete task.pageCopies
        delete task.mailChallenge
        // Explicitly invalidate the old tab and legacy claim fallback, without closing it.
        if (!preserveApplicationTab || !sameApplication(task.url, url)) task.browserTargetId = null
      }
      if (new URL(task.url).origin !== new URL(url).origin && (task.login || task.account || task.authPrivacy)) {
        task.credentialCleanup = [...new Set([...(task.credentialCleanup ?? []), task.login?.ref, task.account?.ref, task.account?.cleanupRef].filter(Boolean))]
        cleanupCredentials = true
        delete task.login
        delete task.account
        delete task.authPrivacy
      }
      task.url = url
    }
    if (pageCopies?.length) {
      const previous = task.pageCopies ?? []
      const seen = new Set(previous.map((copy) => JSON.stringify(copy)))
      task.pageCopies = [...previous, ...pageCopies.filter((copy) => !seen.has(JSON.stringify(copy)))]
    }
    if (patch.actions !== undefined) {
      if (!Array.isArray(patch.actions) || patch.actions.length > 50) throw new Error('actions must be an array of up to 50 items.')
      task.actions = patch.actions.map(normalizeAction)
      task.status = 'idle'
      task.error = null
    }
    task.updatedAt = new Date().toISOString()
    await this.#changed(task)
    if (cleanupCredentials) await this.forgetLogin?.(task)
    return task
  }

  async remove(id) {
    const task = this.get(id)
    if (task.status === 'running' || task.status === 'awaiting_approval') {
      throw Object.assign(new Error('Stop the task before deleting it.'), { status: 409 })
    }
    await this.forgetLogin?.(task)
    this.tasks = this.tasks.filter((candidate) => candidate !== task)
    this.emit('change', { id, removed: true })
    await this.save()
  }

  async rememberManualStep(id, message) {
    const task = this.get(id)
    if (task.status !== 'awaiting_approval' || task.actions.length >= 50) {
      throw Object.assign(new Error('Pause the task to record a manual step. A task can hold up to 50 actions.'), { status: 409 })
    }
    const action = normalizeAction({ type: 'manual', message })
    action.status = 'done'
    const next = task.actions.findIndex((item) => item.status !== 'done')
    task.actions.splice(next < 0 ? task.actions.length : next, 0, action)
    await this.#changed(task)
    return task
  }

  /** Mark a task queued and reset any unfinished or failed actions. */
  async enqueue(id) {
    const task = this.get(id)
    if (task.status === 'operator_filled' || task.claimExpiredAt) throw Object.assign(new Error('Review the expired writer claim in Chrome before retrying.'), { status: 409 })
    if (task.driveOnly) throw Object.assign(new Error('Start this application from Drive in the funnel.'), { status: 409 })
    if (task.status === 'running' || task.status === 'awaiting_approval') return task
    if (task.submitAttempted) throw Object.assign(new Error('Submission may already have occurred. Verify its outcome before retrying.'), { status: 409 })
    for (const action of task.actions) { action.status = 'pending'; delete action.error }
    task.status = 'queued'
    task.error = null
    task.updatedAt = new Date().toISOString()
    await this.#changed(task)
    return task
  }

  async queueCorrection(id, correction) {
    const task = this.get(id)
    if (task.driveOnly) throw Object.assign(new Error('Review corrections in the application tab.'), { status: 409 })
    assertCorrectionEligible(task)
    const corrections = task.corrections ?? []
    if (!Array.isArray(corrections)) throw new Error('Invalid task corrections.')
    const remaining = corrections.filter((item) =>
      item.label !== correction.label || item.tag !== correction.tag || item.type !== correction.type)
    if (remaining.length >= 20) throw new Error('This task already has the maximum number of corrections.')
    task.corrections = [...remaining, correction]
    for (const action of task.actions) { action.status = 'pending'; delete action.error }
    Object.assign(task, { status: 'queued', error: null, pending: [], updatedAt: new Date().toISOString() })
    await this.#changed(task)
    return task
  }

  async setStatus(task, status, extra = {}) {
    // Expiry recovery must survive late results from the former writer.
    if (task.status === 'operator_filled' && status !== 'operator_filled' &&
        extra.claimExpiredAt !== null && extra.confirmed !== true) return
    Object.assign(task, extra, { status, updatedAt: new Date().toISOString() })
    await this.#changed(task)
  }

  async touch(task) {
    task.updatedAt = new Date().toISOString()
    await this.#changed(task)
  }
}
