import { randomUUID } from 'node:crypto'
import { browserGate } from './browser-gates.mjs'
import { loginError } from './login-vault.mjs'

export const LOGIN_MARKER = 'workstation-login-recorder'
const credentialKinds = ['username', 'password']
const recordedSteps = ['Opened login form', 'Entered username', 'Reached password form', 'Signed in manually']
const failureReasons = { signup: 'Signup failed.', verification: 'Account verification could not be completed.',
  credentials: 'Login credentials did not work.', unavailable: 'Working login credentials are unavailable.' }
const sessionLength = 30 * 60_000

function site(value) {
  if (!URL.canParse(value)) return null
  const url = new URL(value)
  if (url.username || url.password) return null
  return url.protocol === 'https:' || (url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) ? url.origin : null
}

function markTab(name, token, origin) {
  if (window.top !== window || location.origin !== origin) return
  const mark = () => {
    let node = document.querySelector(`meta[name="${name}"]`)
    if (!node) { node = document.createElement('meta'); node.name = name; document.documentElement.append(node) }
    node.content = token
  }
  if (document.documentElement) mark()
  else addEventListener('DOMContentLoaded', mark, { once: true })
}

// The inspector uses structural selectors so DOM attributes containing a username never enter a mapping.
const selectorShape = /^(?:[a-z][a-z0-9-]*:nth-of-type\([1-9]\d*\) > )*input:nth-of-type\([1-9]\d*\)$/

function validField(node, kind) {
  return node instanceof HTMLInputElement && !node.disabled && !node.readOnly && node.getClientRects().length > 0 &&
    getComputedStyle(node).visibility === 'visible' && node.autocomplete !== 'one-time-code' &&
    (!node.form || new URL(node.form.action).origin === location.origin) &&
    (kind === 'password' ? node.type === 'password' && node.autocomplete !== 'new-password' : ['text', 'email', 'tel'].includes(node.type))
}

async function fieldFingerprint(node) {
  const details = JSON.stringify([node.type, node.id, node.name, node.autocomplete, node.form?.id ?? ''])
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(details))
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, '0')).join('')
}

export class LoginWorkflow {
  constructor({ store, vault, pageForTask, stopTask }) {
    Object.assign(this, { store, vault, pageForTask, stopTask })
    this.sessions = new Map()
    this.privateTabs = new Set()
    this.privacyEpochs = new Map()
    this.tail = Promise.resolve()
  }

  change(run) {
    const result = this.tail.then(run)
    this.tail = result.catch(() => {})
    return result
  }

  isPrivate(id) { return this.privateTabs.has(id) }
  protect(id) { this.privateTabs.add(id); this.privacyEpochs.set(id, this.epoch(id) + 1) }
  epoch(id) { return this.privacyEpochs.get(id) ?? 0 }

  release(id) { if (!this.sessions.has(id) && this.privateTabs.delete(id)) this.privacyEpochs.set(id, this.epoch(id) + 1) }

  async begin(id, page) {
    const task = this.store.get(id)
    const origin = site(task.url)
    if (!origin || origin !== site(page.url()) || ['running', 'queued'].includes(task.status) || task.submitAttempted || task.confirmed) {
      throw loginError(409, 'Open this task on its own site and pause it before recording a login.')
    }
    await this.end(id)
    const token = randomUUID()
    this.protect(id)
    const { identifier } = await page.evaluateOnNewDocument(markTab, LOGIN_MARKER, token, origin)
    this.sessions.set(id, { token, page, origin, identifier, expires: Date.now() + sessionLength })
    await page.evaluate(markTab, LOGIN_MARKER, token, origin)
    return { ok: true }
  }

  async end(id) {
    const session = this.sessions.get(id)
    this.sessions.delete(id)
    if (!session) return
    await session.page.removeScriptToEvaluateOnNewDocument(session.identifier).catch(() => {})
    await session.page.evaluate((name) => document.querySelector(`meta[name="${name}"]`)?.remove(), LOGIN_MARKER).catch(() => {})
  }

  async close() {
    await this.tail
    await Promise.all([...this.sessions.keys()].map((id) => this.end(id)))
  }

  session(token) {
    const match = [...this.sessions].find(([, session]) => session.token === token)
    if (!match || match[1].expires < Date.now()) throw loginError(409, 'Choose Record login on the workstation task to reconnect the extension.')
    const [id, session] = match
    const task = this.store.get(id)
    if (session.page.isClosed() || this.pageForTask(id) !== session.page || site(session.page.url()) !== session.origin ||
        site(task.url) !== session.origin || ['running', 'queued'].includes(task.status) || task.submitAttempted || task.confirmed) {
      throw loginError(409, 'Return to the original task tab on its own site before continuing the recording.')
    }
    return { task, ...session }
  }

  async extension(input) {
    return this.change(async () => {
      const { task, origin, page } = this.session(input?.token)
      const login = task.login?.origin === origin ? task.login : { origin, mappings: {}, steps: [] }
      switch (input.operation) {
        case 'read': return { title: task.title, login }
        case 'map': {
          const { kind, selector, x, y, pathname } = input.mapping ?? {}
          if (!credentialKinds.includes(kind) || typeof selector !== 'string' || selector.length > 1500 || !selectorShape.test(selector) ||
              ![x, y].every((value) => Number.isSafeInteger(value) && value >= 0 && value <= 1e7) ||
              new URL(page.url()).pathname !== pathname || pathname.length > 500) throw loginError(400, 'Select a visible login field again in Chrome.')
          const targets = await page.$$(selector)
          let fingerprint
          try {
            if (targets.length !== 1 || !await targets[0].evaluate(validField, kind)) throw loginError(400, 'Select a visible field of the chosen login type.')
            fingerprint = await targets[0].evaluate(fieldFingerprint)
          } finally { await Promise.all(targets.map((target) => target.dispose())) }
          if (site(page.url()) !== origin || new URL(page.url()).pathname !== pathname) throw loginError(409, 'The login page changed. Select the field again.')
          login.mappings = { ...login.mappings, [kind]: { selector, pathname, x, y, fingerprint } }
          break
        }
        case 'step':
          if (!recordedSteps.includes(input.step)) throw loginError(400, 'Choose a login step from the recorder.')
          login.steps = [...login.steps, input.step].slice(-20)
          break
        case 'save': {
          if (input.working !== true || !login.mappings.username || !login.mappings.password || await browserGate(page)) {
            throw loginError(409, 'Map both fields, complete sign-in manually, and confirm the login works before saving.')
          }
          const old = login.ref
          const ref = await this.vault.save(task.id, origin, input)
          if (page.isClosed() || site(page.url()) !== origin || this.store.get(task.id) !== task) {
            await this.vault.remove(ref)
            throw loginError(409, 'The task tab changed before the login could be saved.')
          }
          const updated = { ...login, ref, failure: null, savedAt: new Date().toISOString() }
          const previous = task.login
          task.login = updated
          try { await this.store.touch(task) } catch (error) {
            task.login = previous
            await this.vault.remove(ref)
            throw error
          }
          await this.vault.remove(old)
          await this.end(task.id)
          return { title: task.title, login: updated }
        }
        case 'failure': return this.markFailure(task, input.reason, login)
        default: throw loginError(400, 'Choose a recorder operation.')
      }
      task.login = login
      await this.store.touch(task)
      return { title: task.title, login }
    })
  }

  async markFailure(task, reason, login = task.login ?? { origin: site(task.url), mappings: {}, steps: [] }) {
    const failure = Object.hasOwn(failureReasons, reason) ? failureReasons[reason] : null
    if (!failure || task.status === 'running' || task.submitAttempted || task.confirmed) throw loginError(409, 'Stop the task and select a signup failure reason.')
    await this.stopTask(task.id)
    this.protect(task.id)
    await this.vault.remove(login.ref)
    const { ref, savedAt, ...metadata } = login
    const page = this.pageForTask(task.id)
    if (page) {
      await this.writeFields(page, login, { username: '', password: '' }, () => true, false).catch(() => {})
    }
    await this.end(task.id)
    await this.store.setStatus(task, 'failed', { login: { ...metadata, failure }, error: failure, attention: null, prepared: false })
    return { title: task.title, login: task.login }
  }

  async forget(task) {
    for (const ref of new Set([task.login?.ref, task.account?.ref, task.account?.cleanupRef, ...(task.credentialCleanup ?? [])].filter(Boolean))) await this.vault.remove(ref)
    await this.end(task.id)
    this.release(task.id)
    if (task.credentialCleanup?.length) { delete task.credentialCleanup; await this.store.touch(task) }
  }

  async fill(task, page, canFill = () => true) {
    const login = task.login
    const origin = site(task.url)
    if (!login?.ref || login.failure || !origin || login.origin !== origin || site(page.url()) !== origin) return 0
    const pathname = new URL(page.url()).pathname
    const passwordForm = await browserGate(page)
    if (passwordForm === 'account' || ['captcha', 'email', 'verification'].includes(passwordForm)) return 0
    if (!credentialKinds.some((kind) => login.mappings[kind]?.pathname === pathname)) return 0
    const saved = await this.vault.read(login.ref, task.id, origin)
    if (!saved || task.login !== login || !canFill() || site(page.url()) !== origin || new URL(page.url()).pathname !== pathname) return 0
    this.protect(task.id)
    return this.writeFields(page, login, saved, canFill, true)
  }

  async writeFields(page, login, values, canWrite, onlyBlank) {
    const { origin } = login
    if (!origin || page.isClosed() || site(page.url()) !== origin) return 0
    const pathname = new URL(page.url()).pathname
    const fields = credentialKinds.filter((kind) => login.mappings[kind]?.pathname === pathname)
    let filled = 0
    for (const kind of fields) {
      const { selector, fingerprint } = login.mappings[kind]
      if (!selectorShape.test(selector)) continue
      const targets = await page.$$(selector)
      try {
        if (targets.length !== 1 || !canWrite()) continue
        const target = targets[0]
        if (!await target.evaluate(validField, kind)) continue
        if (await target.evaluate(fieldFingerprint) !== fingerprint || !canWrite()) continue
        // Validate the element and origin in the same browser turn as its write. Do not click or submit the form.
        const applied = await target.evaluate((node, expectedOrigin, expectedPath, expectedType, value, onlyIfEmpty) => {
          if (!node.isConnected || location.origin !== expectedOrigin || location.pathname !== expectedPath || node.disabled || node.readOnly ||
              (node.form && new URL(node.form.action).origin !== expectedOrigin) ||
              (onlyIfEmpty && node.value) || !node.getClientRects().length || getComputedStyle(node).visibility !== 'visible' ||
              (expectedType === 'password' ? node.type !== 'password' || node.autocomplete === 'new-password' : !['text', 'email', 'tel'].includes(node.type) || node.autocomplete === 'one-time-code')) return false
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(node, value)
          node.dispatchEvent(new Event('input', { bubbles: true }))
          node.dispatchEvent(new Event('change', { bubbles: true }))
          return node.value === value
        }, origin, pathname, kind, values[kind], onlyBlank)
        if (applied) filled++
      } finally { await Promise.all(targets.map((target) => target.dispose())) }
    }
    return filled
  }
}
