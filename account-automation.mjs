import { createHash, randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { browserGate } from './browser-gates.mjs'
import { applicationReady, authSubmissionProbe, inspectAuthForm, pinAuthForm, validAuthValues, validateAuthForm } from './auth-form.mjs'

const fail = (status, message) => Object.assign(new Error(message), { status })
const fingerprint = value => createHash('sha256').update(value).digest('hex')
const emailAddress = value => typeof value === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)
const safeOrigin = value => {
  try { const url = new URL(value); return !url.username && !url.password && (url.protocol === 'https:' || url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) ? url.origin : null } catch { return null }
}

export class AccountAutomation {
  constructor({ mailbox, vault, store, profilePath, privacy, verifyWaitMs = 45_000, now = Date.now }) {
    Object.assign(this, { mailbox, vault, store, profilePath, privacy, verifyWaitMs: Math.min(45_000, verifyWaitMs), now })
  }

  otherChallenge(task, origin) {
    return this.store.list().some(other => other.id !== task.id && other.mailChallenge?.origin === origin && !other.mailChallenge.consumedAt && !other.mailChallenge.completedAt &&
      other.mailChallenge.cursor?.at > this.now() - 10 * 60_000)
  }

  canAttempt(task, gate) {
    if (!task || task.driveTier === 'T0' || task.submitAttempted || task.confirmed) return false
    const origin = safeOrigin(task.url)
    if (!origin) return false
    const host = new URL(origin).hostname, settings = this.mailbox.status()
    const approved = settings.signup.enabled && settings.signup.hosts.includes(host) && !this.otherChallenge(task, origin)
    if (gate === 'account') return approved && !task.account?.attemptedAt
    if (gate === 'login') return Boolean(approved && task.account?.ref && task.account.origin === origin && task.account.attemptedAt && !task.account.loginAttemptedAt)
    return gate === 'email' && settings.mail.enabled && Boolean(settings.mail.rules[host]?.length)
  }

  async update(task, patch) {
    const previous = task.account
    task.account = { ...previous, ...patch, schema: 1 }
    try { await this.store.touch(task) } catch (error) { task.account = previous; throw error }
  }

  async protect(task, origin) {
    this.privacy.protect(task.id)
    if (!task.authPrivacy) { task.authPrivacy = { schema: 1, origin, startedAt: new Date(this.now()).toISOString() }; await this.store.touch(task) }
  }

  async recipient(task, origin, profile) {
    if (task.account?.ref && task.account.origin === origin) {
      const saved = await this.vault.read(task.account.ref, task.id, origin)
      if (!saved) throw fail(409, 'The saved account recipient could not be verified. Review it manually.')
      return saved.username
    }
    return profile.values?.email
  }

  async checkpoint(task, origin, recipient, signal) {
    const settings = this.mailbox.status()
    if (!settings.mail.enabled || !settings.mail.rules[new URL(origin).hostname]?.length) return
    if (this.otherChallenge(task, origin)) throw fail(409, 'Another account verification is already pending on this host. Resolve it before requesting another code.')
    const cursor = await this.mailbox.beginChallenge({ host: new URL(origin).hostname, recipient, signal })
    task.mailChallenge = { schema: 1, origin, cursor, at: cursor.at, formFingerprint: null }
    await this.store.touch(task)
  }

  async prepareManualChallenge(task, page, gate) {
    if (task.driveTier === 'T0' || !['account', 'login', 'email'].includes(gate) || task.submitAttempted || task.confirmed) return
    const origin = safeOrigin(task.url), settings = this.mailbox.status()
    if (!origin || safeOrigin(page.url()) !== origin || !settings.mail.enabled || !settings.mail.rules[new URL(origin).hostname]?.length) return
    const form = await page.evaluate(inspectAuthForm, gate)
    if (!form) return
    const old = task.mailChallenge
    if (old?.origin === origin && !old.consumedAt && old.cursor?.revision === settings.revision && old.cursor.at > this.now() - 10 * 60_000 &&
        (!old.formFingerprint || old.formFingerprint === fingerprint(form.signature))) return
    const profile = JSON.parse(await readFile(this.profilePath, 'utf8'))
    const recipient = await this.recipient(task, origin, profile)
    if (!emailAddress(recipient)) return
    await this.protect(task, origin)
    await this.checkpoint(task, origin, recipient)
    if (gate === 'email' && task.mailChallenge) { task.mailChallenge.formFingerprint = fingerprint(form.signature); await this.store.touch(task) }
  }

  async type(page, field, value, check, form, probe) {
    check(); await validateAuthForm(page, form, field); check()
    const existing = await field.handle.evaluate(node => node.value)
    if (existing && existing !== value) throw fail(409, 'An account field already contains a different value. Review it manually.')
    if (existing === value) return false
    if (field.readOnly) throw fail(409, 'The account field is read-only. Review it manually.')
    await field.handle.focus()
    for (const character of value) {
      check(); await validateAuthForm(page, form, field); check()
      if (!await field.handle.evaluate(node => document.activeElement === node && !node.matches(':disabled,[readonly],[aria-readonly=true]'))) throw fail(409, 'Account field focus changed. Review it manually.')
      check(); await page.keyboard.type(character)
      if (await probe.submitted()) return true
    }
    check()
    if (!await field.handle.evaluate((node, expected) => node.value === expected, value)) throw fail(409, 'The account field did not retain its value.')
    return false
  }

  async waitResult(task, page, previous, check, signal) {
    for (let attempt = 0; attempt < 24; attempt++) {
      check()
      const next = await browserGate(page)
      if (next && next !== previous) return { handled: true, next }
      if (!next && await applicationReady(page, task)) return { handled: true, next: null }
      await delay(250, undefined, { signal })
    }
    return { handled: false, message: 'The account result is not a recognized application or authentication step. It stays private for manual review; automatic signup will not be repeated.' }
  }

  async handle(task, page, gate, { signal, canWrite }) {
    if (!this.canAttempt(task, gate) || safeOrigin(page.url()) !== safeOrigin(task.url)) return { handled: false }
    const origin = safeOrigin(task.url), revision = this.mailbox.revision
    const check = () => {
      signal?.throwIfAborted()
      if (this.mailbox.revision !== revision || !canWrite() || this.store.get(task.id) !== task || task.status !== 'running' || task.submitAttempted || task.confirmed || page.isClosed() || safeOrigin(page.url()) !== origin) throw fail(409, 'Account settings or writer authorization changed. Review before continuing.')
    }
    check(); await this.protect(task, origin)
    const form = await pinAuthForm(page, gate)
    if (!form) return { handled: false, message: 'This is not a uniquely identified auth-only form. Complete it manually in the original Chrome tab.' }
    let probe
    try {
      const profile = JSON.parse(await readFile(this.profilePath, 'utf8'))
      const recipient = await this.recipient(task, origin, profile)
      if (!emailAddress(recipient)) return { handled: false, message: 'Add a valid applicant email before account automation.' }
      let values, receipt
      if (gate === 'email') {
        const challenge = task.mailChallenge
        if (!challenge?.cursor || challenge.origin !== origin || challenge.consumedAt || challenge.formFingerprint && challenge.formFingerprint !== fingerprint(form.signature)) return { handled: false, message: 'This code form has no matching request checkpoint. Use Resend in Chrome after this handoff, then Resume.' }
        challenge.formFingerprint ??= fingerprint(form.signature)
        await this.store.touch(task)
        const until = this.now() + this.verifyWaitMs
        do {
          check(); await validateAuthForm(page, form)
          receipt = await this.mailbox.findCode({ host: new URL(origin).hostname, origin, recipient, cursor: challenge.cursor, since: challenge.at, signal })
          if (receipt || this.now() >= until) break
          await delay(Math.min(3000, Math.max(1, until - this.now())), undefined, { signal })
        } while (this.now() < until)
        if (!receipt) return { handled: false, message: 'No unique code matched this request. Check the inbox, or use Resend in Chrome and Resume.' }
        values = { code: receipt.code, email: recipient }
      } else {
        let saved = task.account?.ref && task.account.origin === origin ? await this.vault.read(task.account.ref, task.id, origin) : null
        if (!saved) {
          if (gate !== 'account' || task.account?.attemptedAt) return { handled: false, message: 'The saved credential is unavailable. Review this registration manually.' }
          if (await form.handle.evaluate(node => [...node.querySelectorAll('input[type=password]')].some(input => input.value))) return { handled: false, message: 'A password was entered manually. Review the account in Chrome.' }
          const passwords = form.fields.filter(field => field.kind === 'password')
          const max = Math.min(...passwords.map(field => field.max > 0 ? field.max : 64)), min = Math.max(16, ...passwords.map(field => field.min))
          if (max < min || min > 64) return { handled: false, message: 'This password policy needs manual account setup.' }
          saved = { username: recipient, password: 'Aa9!' + randomBytes(64).toString('base64url').slice(0, Math.min(max, Math.max(24, min)) - 4) }
          check()
          const ref = await this.vault.save(task.id, origin, saved)
          try { await this.update(task, { origin, ref, status: 'prepared', passwordMode: 'temporary', preparedAt: new Date(this.now()).toISOString(), resetDue: null }) }
          catch (error) { await this.vault.remove(ref); throw error }
        }
        values = { email: saved.username, password: saved.password, firstName: profile.values?.firstName, lastName: profile.values?.lastName,
          name: profile.values?.name ?? [profile.values?.firstName, profile.values?.lastName].filter(Boolean).join(' '), phone: profile.values?.phone }
      }
      check(); await validateAuthForm(page, form)
      if (!await validAuthValues(form, values, true)) return { handled: false, message: 'Review required account fields, password rules or consent in Chrome before automatic entry.' }
      probe = await authSubmissionProbe(page, form)
      if (gate === 'email') {
        await this.mailbox.consume(receipt, { taskId: task.id, origin })
        task.mailChallenge.consumedAt = new Date(this.now()).toISOString(); await this.store.touch(task)
      } else {
        await this.checkpoint(task, origin, recipient, signal)
        await this.update(task, { [gate === 'account' ? 'attemptedAt' : 'loginAttemptedAt']: new Date(this.now()).toISOString(),
          formFingerprint: fingerprint(form.signature), status: 'submitting', resetDue: task.account.resetDue ?? new Date(this.now() + 7 * 86_400_000).toISOString() })
      }
      check(); await validateAuthForm(page, form); await probe.arm()
      try {
        for (const field of form.fields) {
          const value = values[field.kind]
          if (typeof value === 'string' && value && await this.type(page, field, value, check, form, probe)) break
        }
      } catch (error) { check(); if (!await probe.submitted()) throw error }
      check()
      if (!await probe.submitted()) {
        await validateAuthForm(page, form)
        if (!await validAuthValues(form, values)) return { handled: false, message: 'Account validation changed. Review it manually; the operation will not be repeated.' }
        await form.buttonHandle.focus(); await validateAuthForm(page, form)
        if (!await form.buttonHandle.evaluate(node => document.activeElement === node)) throw fail(409, 'Account control focus changed.')
        check(); await page.keyboard.press('Enter')
      }
      const result = await this.waitResult(task, page, gate, check, signal)
      if (task.account) await this.update(task, { status: result.handled ? result.next ? 'authentication_pending' : 'verified' : 'needs_review' })
      return result
    } finally { await probe?.dispose(); await form.dispose() }
  }

  async releasePrivacy(task, page) {
    if (!task.authPrivacy) return true
    if (!await applicationReady(page, task)) return false
    delete task.authPrivacy
    await this.store.touch(task)
    return true
  }

  async complete(task) {
    if (task.mailChallenge && !task.authPrivacy) { task.mailChallenge.completedAt = new Date(this.now()).toISOString(); await this.store.touch(task) }
    if (task.account?.attemptedAt && task.account.status === 'verified' && !task.authPrivacy) await this.update(task, { status: 'created', confirmedAt: new Date(this.now()).toISOString() })
  }

  async reveal(id) {
    const task = this.store.get(id), account = task.account
    const credential = account?.ref && account.origin === safeOrigin(task.url) && await this.vault.read(account.ref, task.id, account.origin)
    if (!credential) throw fail(409, 'No saved temporary account credential is available.')
    return credential
  }

  async resetCompleted(id, confirmed) {
    if (confirmed !== true) throw fail(400, 'Confirm that you reset the password on the employer site.')
    const task = this.store.get(id), ref = task.account?.cleanupRef ?? task.account?.ref
    if (!ref || ['running', 'queued'].includes(task.status)) throw fail(409, 'Stop the account workflow before recording a password reset.')
    await this.update(task, { ref: null, cleanupRef: ref, passwordMode: 'reset', resetDue: null, resetAt: task.account.resetAt ?? new Date(this.now()).toISOString() })
    await this.vault.remove(ref)
    await this.update(task, { cleanupRef: null })
    return task.account
  }
}
