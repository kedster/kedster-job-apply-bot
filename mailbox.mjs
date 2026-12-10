import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { ImapFlow } from 'imapflow'
import { simpleParser } from 'mailparser'
import { protectLocalBytes, unprotectLocalBytes } from './login-vault.mjs'
import { googleGrant, googleTokenRequest, validGoogleCredential } from './google-mail-oauth.mjs'

const fail = (status, message) => Object.assign(new Error(message), { status })
const hash = value => createHash('sha256').update(value).digest('hex')
const plain = value => value && typeof value === 'object' && !Array.isArray(value)
const hostName = value => typeof value === 'string' && value.length <= 253 && /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/i.test(value) && !value.includes('..')
const email = value => typeof value === 'string' && value.length <= 320 && /^[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$/.test(value)
const cleanHost = value => {
  if (!hostName(value)) throw fail(400, 'Use a hostname without a URL, port or path.')
  return value.toLowerCase()
}
const empty = () => ({ schema: 1, revision: 0, signup: { enabled: false, hosts: [] }, mail: {
  enabled: false, host: '', port: 993, username: '', folder: 'INBOX', rules: {}, credential: null
}, consumed: [] })
const fieldsOnly = (value, fields) => { if (!plain(value) || Object.keys(value).some(key => !fields.includes(key))) throw fail(400, 'Unsupported account/mail setting field; IMAP always requires verified TLS.') }
const addresses = value => (value?.value ?? []).flatMap(item => item.group ?? [item]).map(item => item.address?.toLowerCase()).filter(Boolean)
function validateSaved(saved) {
  fieldsOnly(saved, ['schema', 'revision', 'signup', 'mail', 'consumed'])
  fieldsOnly(saved.signup, ['enabled', 'hosts'])
  fieldsOnly(saved.mail, ['enabled', 'host', 'port', 'username', 'folder', 'rules', 'credential', 'credentialKind'])
  const mail = saved.mail
  if (saved.schema !== 1 || !Number.isSafeInteger(saved.revision) || saved.revision < 0 || typeof saved.signup.enabled !== 'boolean' ||
      !Array.isArray(saved.signup.hosts) || saved.signup.hosts.length > 100 || saved.signup.hosts.some(host => !hostName(host)) ||
      saved.signup.enabled && !saved.signup.hosts.length || typeof mail.enabled !== 'boolean' ||
      typeof mail.host !== 'string' || mail.host && !hostName(mail.host) || !Number.isInteger(mail.port) || mail.port < 1 || mail.port > 65535 ||
      typeof mail.username !== 'string' || mail.username.length > 320 || /[\x00-\x1f]/.test(mail.username) ||
      typeof mail.folder !== 'string' || !mail.folder.trim() || mail.folder.length > 200 || /[\x00-\x1f]/.test(mail.folder) ||
      !plain(mail.rules) || Object.keys(mail.rules).length > 100 || Object.entries(mail.rules).some(([host, senders]) =>
        !hostName(host) || !Array.isArray(senders) || !senders.length || senders.length > 20 || senders.some(sender => !email(sender) && !hostName(sender))) ||
      mail.credential !== null && (typeof mail.credential !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(mail.credential) || mail.credential.length > 64 * 1024) ||
      mail.credentialKind != null && !['password', 'accessToken', 'googleOAuth'].includes(mail.credentialKind) ||
      mail.enabled && (!mail.host || !mail.username.trim() || !mail.credential || !Object.keys(mail.rules).length) ||
      !Array.isArray(saved.consumed) || saved.consumed.length > 1000 || saved.consumed.some(item => !plain(item) || item.schema !== 1 || !/^[0-9a-f]{64}$/.test(item.id ?? '') || typeof item.taskId !== 'string' || !Number.isFinite(Date.parse(item.usedAt)))) {
    throw fail(409, 'Invalid account/mail settings schema.')
  }
}

export class Mailbox {
  constructor({ file, clientFactory = options => new ImapFlow(options), now = Date.now, requestTokens = googleTokenRequest } = {}) {
    Object.assign(this, { file, clientFactory, now, requestTokens, data: empty(), tail: Promise.resolve(), receipts: new Map(), active: new Set(), refreshes: new Map(), settingsChanged: new AbortController() })
  }

  async load() {
    if (!this.file) return
    try {
      let saved
      try { saved = JSON.parse(await readFile(this.file, 'utf8')) } catch (error) { if (error.code === 'ENOENT') return; throw fail(409, 'Invalid account/mail settings file.') }
      validateSaved(saved)
      this.data = saved
    } catch (error) { if (error.code !== 'ENOENT') throw error }
  }

  status() {
    const mail = this.data.mail
    return structuredClone({ schema: 1, revision: this.data.revision, signup: { enabled: this.data.signup.enabled, hosts: this.data.signup.hosts },
      mail: { enabled: mail.enabled, host: mail.host, port: mail.port, username: mail.username, folder: mail.folder, rules: mail.rules, secure: true, credentialSet: Boolean(mail.credential), credentialKind: mail.credentialKind ?? null } })
  }
  get revision() { return this.data.revision }

  change(run) {
    const result = this.tail.then(run)
    this.tail = result.catch(() => {})
    return result
  }

  async save(next, { beforeCommit } = {}) {
    if (!this.file) throw fail(503, 'Persistent account/mail settings are unavailable.')
    const temporary = this.file + '.' + randomUUID() + '.tmp'
    await mkdir(dirname(this.file), { recursive: true })
    try {
      beforeCommit?.()
      await writeFile(temporary, JSON.stringify(next, null, 2), { flag: 'wx' })
      beforeCommit?.()
      await rename(temporary, this.file)
    }
    finally { await unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error }) }
    this.data = next
  }

  update(patch) {
    return this.change(async () => {
      fieldsOnly(patch, ['signup', 'mail'])
      const next = structuredClone(this.data)
      if (patch.signup !== undefined) {
        fieldsOnly(patch.signup, ['enabled', 'hosts'])
        if (patch.signup.enabled !== undefined && typeof patch.signup.enabled !== 'boolean') throw fail(400, 'Signup enabled must be a boolean.')
        if (patch.signup.hosts !== undefined) {
          if (!Array.isArray(patch.signup.hosts) || patch.signup.hosts.length > 100) throw fail(400, 'Use up to 100 approved signup hosts.')
          next.signup.hosts = [...new Set(patch.signup.hosts.map(cleanHost))]
        }
        next.signup.enabled = patch.signup.enabled ?? next.signup.enabled
        if (next.signup.enabled && !next.signup.hosts.length) throw fail(400, 'Add approved hosts before enabling automated signup.')
      }
      if (patch.mail !== undefined) {
        const input = patch.mail
        fieldsOnly(input, ['enabled', 'host', 'port', 'username', 'folder', 'rules', 'password', 'accessToken', 'clearCredential'])
        if (input.clearCredential !== undefined && typeof input.clearCredential !== 'boolean') throw fail(400, 'Credential clearing must be a boolean.')
        const previousBinding = JSON.stringify([next.mail.host, next.mail.port, next.mail.username])
        for (const key of ['enabled', 'host', 'port', 'username', 'folder']) if (input[key] !== undefined) next.mail[key] = input[key]
        if (typeof next.mail.enabled !== 'boolean' || !Number.isInteger(next.mail.port) || next.mail.port < 1 || next.mail.port > 65535 ||
            typeof next.mail.username !== 'string' || next.mail.username.length > 320 || /[\x00-\x1f]/.test(next.mail.username) ||
            typeof next.mail.folder !== 'string' || !next.mail.folder.trim() || next.mail.folder.length > 200 || /[\x00-\x1f]/.test(next.mail.folder)) throw fail(400, 'Use valid IMAP account settings.')
        if (next.mail.host) next.mail.host = cleanHost(next.mail.host)
        if (input.rules !== undefined) {
          if (!plain(input.rules) || Object.keys(input.rules).length > 100) throw fail(400, 'Use up to 100 application-host sender rules.')
          next.mail.rules = {}
          for (const [host, senders] of Object.entries(input.rules)) {
            if (!Array.isArray(senders) || !senders.length || senders.length > 20 || senders.some(sender => !email(sender) && !hostName(sender))) throw fail(400, 'Each sender rule needs exact email addresses or domains.')
            next.mail.rules[cleanHost(host)] = [...new Set(senders.map(sender => sender.toLowerCase()))]
          }
        }
        for (const key of ['password', 'accessToken']) if (input[key] !== undefined && (typeof input[key] !== 'string' || input[key].length > 8192 || /[\r\n\x00]/.test(input[key]))) throw fail(400, 'Use a valid mailbox credential.')
        if (input.password && input.accessToken) throw fail(400, 'Supply either an app password or an OAuth access token.')
        const binding = JSON.stringify([next.mail.host, next.mail.port, next.mail.username])
        if (binding !== previousBinding || input.clearCredential === true) { next.mail.credential = null; next.mail.credentialKind = null }
        const kind = input.password ? 'password' : input.accessToken ? 'accessToken' : null
        if (kind) {
          if (!next.mail.host || !next.mail.username.trim()) throw fail(400, 'Set IMAP host and username before saving a credential.')
          const bytes = Buffer.from(JSON.stringify({ schema: 1, binding, kind, value: input[kind] }))
          try { next.mail.credential = (await protectLocalBytes(bytes)).toString('base64') } finally { bytes.fill(0) }
          next.mail.credentialKind = kind
        }
        if (next.mail.enabled && (!next.mail.credential || !next.mail.host || !next.mail.username.trim() || !Object.keys(next.mail.rules).length)) throw fail(400, 'Configure mailbox credentials and application-host sender rules before enabling retrieval.')
      }
      next.revision++
      validateSaved(next)
      await this.save(next)
      this.settingsChanged.abort(); this.settingsChanged = new AbortController()
      for (const operation of this.active) operation.abort(fail(409, 'Mailbox settings changed; the pending lookup was revoked.'))
      this.receipts.clear()
      return this.status()
    })
  }

  async encodeGoogle(credential, settings) {
    const bytes = Buffer.from(JSON.stringify({ schema: 1, binding: JSON.stringify([settings.host, settings.port, settings.username]), ...credential }))
    try { return (await protectLocalBytes(bytes)).toString('base64') } finally { bytes.fill(0) }
  }

  async installGoogle(credential, username, revision, signal) {
    if (!validGoogleCredential(credential)) throw fail(409, 'Invalid Google authorization.')
    const settings = { ...structuredClone(this.data.mail), host: 'imap.gmail.com', port: 993, username, folder: 'INBOX', credentialKind: 'googleOAuth' }
    settings.credential = await this.encodeGoogle(credential, settings)
    await this.withClient(async () => {}, signal, { settings, revision })
    await this.change(async () => {
      signal?.throwIfAborted()
      if (revision !== this.data.revision) throw fail(409, 'Mailbox settings changed; Google authorization was revoked.')
      const next = structuredClone(this.data)
      next.mail = settings; next.revision++
      validateSaved(next)
      await this.save(next, { beforeCommit: () => signal?.throwIfAborted() })
      this.settingsChanged.abort(); this.settingsChanged = new AbortController()
      for (const operation of this.active) operation.abort(fail(409, 'Mailbox settings changed; the pending lookup was revoked.'))
      this.receipts.clear()
    })
  }

  async googleCredential(secret, settings, revision, signal) {
    signal?.throwIfAborted()
    if (!validGoogleCredential(secret)) throw fail(409, 'Replace the invalid Google mailbox authorization.')
    if (secret.expiresAt > this.now() + 60_000) return secret
    const key = settings.credential
    if (this.data.revision !== revision) throw fail(409, 'Mailbox settings changed; token renewal was revoked.')
    if (this.data.mail.credential !== key) {
      const current = structuredClone(this.data.mail)
      const bytes = await unprotectLocalBytes(Buffer.from(current.credential, 'base64'))
      let newer
      try { newer = JSON.parse(bytes) } finally { bytes.fill(0) }
      signal.throwIfAborted()
      if (this.data.revision !== revision || newer.schema !== 1 || newer.binding !== secret.binding) throw fail(409, 'Mailbox settings changed; token renewal was revoked.')
      return this.googleCredential(newer, current, revision, signal)
    }
    if (!this.refreshes.has(key)) {
      const renewalSignal = AbortSignal.any([this.settingsChanged.signal, AbortSignal.timeout(15_000)])
      const renewal = (async () => {
        const raw = await this.requestTokens({ grant_type: 'refresh_token', client_id: secret.clientId,
          client_secret: secret.clientSecret, refresh_token: secret.refreshToken }, renewalSignal)
        renewalSignal.throwIfAborted()
        const credential = googleGrant(raw, { now: this.now(), previous: secret })
        const encrypted = await this.encodeGoogle(credential, settings)
        await this.change(async () => {
          renewalSignal.throwIfAborted()
          if (this.data.revision !== revision || this.data.mail.credential !== key) throw fail(409, 'Mailbox settings changed; token renewal was revoked.')
          const next = structuredClone(this.data)
          next.mail.credential = encrypted
          await this.save(next, { beforeCommit: () => renewalSignal.throwIfAborted() })
        })
        return { schema: 1, binding: secret.binding, ...credential }
      })().finally(() => this.refreshes.delete(key))
      this.refreshes.set(key, renewal)
    }
    const renewal = this.refreshes.get(key)
    if (!signal) return structuredClone(await renewal)
    return new Promise((resolve, reject) => {
      const abort = () => { signal.removeEventListener('abort', abort); reject(signal.reason) }
      signal.addEventListener('abort', abort, { once: true })
      if (signal.aborted) return abort()
      renewal.then(result => { signal.removeEventListener('abort', abort); resolve(structuredClone(result)) }, error => {
        signal.removeEventListener('abort', abort); reject(error)
      })
    })
  }

  close() {
    this.closed = true
    this.settingsChanged.abort()
    for (const operation of this.active) operation.abort()
    this.receipts.clear()
  }

  async withClient(run, signal, override = {}) {
    if (this.closed) throw fail(409, 'The mailbox service is closed.')
    signal?.throwIfAborted()
    const settings = structuredClone(override.settings ?? this.data.mail)
    if (!settings.credential || !settings.host || !settings.username) throw fail(409, 'Configure the mailbox credential in Data & API first.')
    const revision = override.revision ?? this.data.revision, operation = new AbortController()
    this.active.add(operation)
    const timeout = AbortSignal.timeout(15_000)
    const combined = AbortSignal.any([...(signal ? [signal] : []), timeout, operation.signal])
    let client
    const abort = () => client?.close()
    combined.addEventListener('abort', abort, { once: true })
    try {
      const bytes = await unprotectLocalBytes(Buffer.from(settings.credential, 'base64'))
      let secret
      try { secret = JSON.parse(bytes) } finally { bytes.fill(0) }
      combined.throwIfAborted()
      if (this.data.revision !== revision) throw fail(409, 'Mailbox settings changed before authentication.')
      if (secret.schema !== 1 || secret.binding !== JSON.stringify([settings.host, settings.port, settings.username]) || !['password', 'accessToken', 'googleOAuth'].includes(secret.kind) || secret.kind !== 'googleOAuth' && typeof secret.value !== 'string') throw fail(409, 'The mailbox credential belongs to different settings; replace it.')
      if (secret.kind === 'googleOAuth') secret = await this.googleCredential(secret, settings, revision, combined)
      combined.throwIfAborted()
      if (this.data.revision !== revision) throw fail(409, 'Mailbox settings changed before authentication.')
      client = this.clientFactory({ host: settings.host, port: settings.port, secure: true,
      tls: { rejectUnauthorized: true, minVersion: 'TLSv1.2' }, auth: { user: settings.username, [secret.kind === 'password' ? 'pass' : 'accessToken']: secret.kind === 'googleOAuth' ? secret.accessToken : secret.value },
      logger: false, logRaw: false, disableAutoIdle: true, disableCompression: true, disableAutoEnable: true,
      connectionTimeout: 10_000, greetingTimeout: 5000, socketTimeout: 10_000, maxLiteralSize: 128 * 1024, maxResponseSize: 2 * 1024 * 1024, maxLineLength: 128 * 1024 })
      secret.value = null
      secret.accessToken = null; secret.refreshToken = null; secret.clientSecret = null
      client.on('error', () => {})
      combined.throwIfAborted()
      await client.connect()
      const lock = await client.getMailboxLock(settings.folder, { readOnly: true, acquireTimeout: 5000 })
      try { return await run(client, combined) } finally { lock.release() }
    } catch (error) {
      signal?.throwIfAborted()
      if (operation.signal.aborted || revision !== this.data.revision) throw fail(409, 'Mailbox settings changed; the pending lookup was revoked.')
      if (timeout.aborted) throw fail(504, 'Mailbox operation timed out; use manual verification or retry.')
      if (error.status) throw error
      throw fail(502, 'IMAP mailbox access failed. Check connection and credentials in Data & API.')
    } finally {
      combined.removeEventListener('abort', abort)
      this.active.delete(operation)
      client?.close()
    }
  }

  async check(signal) { await this.withClient(async () => {}, signal); return { ok: true, checkedAt: new Date(this.now()).toISOString() } }

  async beginChallenge({ host, recipient, signal }) {
    host = cleanHost(host)
    if (!this.data.mail.enabled || !this.data.mail.rules[host]?.length || !email(recipient)) throw fail(409, 'Configure a mailbox sender rule and verification recipient for this host first.')
    const revision = this.data.revision
    return this.withClient(async client => {
      if (!Number.isSafeInteger(client.mailbox.uidNext) || client.mailbox.uidNext < 1 || !client.mailbox.uidValidity) throw fail(409, 'The mailbox cannot establish a verification request boundary.')
      return { schema: 1, host, recipient: recipient.toLowerCase(), revision, uidNext: client.mailbox.uidNext, uidValidity: String(client.mailbox.uidValidity), at: this.now() }
    }, signal)
  }

  async findCode({ host, recipient, since, signal, cursor, origin = `https://${host}` }) {
    if (!this.data.mail.enabled) throw fail(409, 'Enable IMAP retrieval in Data & API first.')
    host = cleanHost(host)
    const senders = this.data.mail.rules[host]
    if (!senders?.length) throw fail(409, 'Add an email sender rule for this application host in Data & API.')
    if (!email(recipient) || !cursor || cursor.schema !== 1 || cursor.host !== host || cursor.recipient !== recipient.toLowerCase() ||
        cursor.revision !== this.data.revision || !Number.isSafeInteger(cursor.uidNext) || cursor.uidNext < 1 || typeof cursor.uidValidity !== 'string' ||
        !Number.isFinite(cursor.at) || cursor.at > this.now() || cursor.at < this.now() - 10 * 60_000) throw fail(409, 'The verification challenge changed or has no current request checkpoint. Resend the code in Chrome, then Resume.')
    if (since !== undefined && (!Number.isFinite(since) || since > this.now())) throw fail(400, 'Use a valid verification challenge time.')
    const revision = this.data.revision
    const cutoff = Math.floor(Math.max(cursor.at, since ?? cursor.at, this.now() - 10 * 60_000) / 1000) * 1000
    const candidates = await this.withClient(async (client, active) => {
      if (String(client.mailbox.uidValidity) !== cursor.uidValidity) throw fail(409, 'The mailbox generation changed. Start a new verification challenge.')
      const searched = await client.search({ since: new Date(cutoff), to: recipient, uid: `${cursor.uidNext}:*` }, { uid: true, strict: true })
      if (!Array.isArray(searched)) throw fail(502, 'The mailbox search was refused or incomplete.')
      const ids = searched.filter(uid => Number.isSafeInteger(uid) && uid >= cursor.uidNext)
      if (!Array.isArray(ids)) throw fail(502, 'The mailbox search was refused or incomplete.')
      if (ids.length > 20) throw fail(409, 'Too many candidate messages; the bounded mailbox result is incomplete. Review manually.')
      if (!ids.length) return []
      const found = []
      for await (const message of client.fetch(ids.slice(-20), { uid: true, internalDate: true, size: true, source: { start: 0, maxLength: 64 * 1024 } }, { uid: true })) {
        active.throwIfAborted()
        const received = new Date(message.internalDate).getTime()
        const id = hash(JSON.stringify([this.data.mail.host, this.data.mail.username, this.data.mail.folder, String(client.mailbox.uidValidity), message.uid]))
        if (message.uid < cursor.uidNext || this.data.consumed.some(item => item.id === id) || !Number.isFinite(received) || received < cutoff || received > this.now() + 30_000 || !message.source) continue
        const mail = await simpleParser(message.source, { skipHtmlToText: false, skipTextToHtml: true, skipImageLinks: true })
        const from = addresses(mail.from)
        if (from.length !== 1 || !addresses(mail.to).includes(recipient.toLowerCase()) ||
            !senders.some(sender => sender.includes('@') ? sender === from[0] : sender === from[0].split('@')[1])) continue
        if (message.source.length > 64 * 1024 || message.size > 64 * 1024) throw fail(409, 'A matching verification message exceeds the size limit; review the mailbox manually.')
        if (mail.headers.has('otp-token') && !mail.otp) throw fail(409, 'The verification message has an invalid OTP header; review it manually.')
        if (mail.otp?.origin && mail.otp.origin !== origin) continue
        const text = `${mail.subject ?? ''}\n${mail.text ?? ''}`
        const codes = new Set([...text.matchAll(/\b(?:(?:verification|security|one[- ]time|authentication|confirmation)\s*(?:code|pin)?|passcode|code)\s*(?:is\s*|[:=]\s*)?(\d{4,8})\b/gi)].map(match => match[1]))
        if (mail.otp && /^\d{4,8}$/.test(mail.otp.code)) codes.add(mail.otp.code)
        if (codes.size > 1) throw fail(409, 'The verification message contains multiple ambiguous codes. Review it manually.')
        if (!codes.size) continue
        found.push({ code: [...codes][0], id, uid: message.uid, uidValidity: String(client.mailbox.uidValidity), receivedAt: new Date(received).toISOString(), host })
      }
      return found
    }, signal)
    if (this.data.revision !== revision) throw fail(409, 'Mailbox settings changed during verification. Retry the current challenge.')
    if (candidates.length > 1) throw fail(409, 'Multiple verification messages are ambiguous; review the email manually.')
    if (!candidates.length) return null
    for (const [token, receipt] of this.receipts) if (receipt.expiresAt < this.now()) this.receipts.delete(token)
    while (this.receipts.size >= 32) this.receipts.delete(this.receipts.keys().next().value)
    const token = randomUUID(), candidate = { ...candidates[0], token, revision }
    this.receipts.set(token, { ...candidate, expiresAt: this.now() + 60_000 })
    return candidate
  }

  consume(candidate, { taskId, origin }) {
    return this.change(async () => {
      const receipt = this.receipts.get(candidate?.token)
      if (!receipt || receipt.revision !== this.data.revision || receipt.expiresAt < this.now() || receipt.code !== candidate.code ||
          new URL(origin).hostname !== receipt.host || typeof taskId !== 'string' || !taskId) throw fail(409, 'The verification receipt is stale or its settings changed.')
      if (this.data.consumed.some(item => item.id === receipt.id)) throw fail(409, 'This verification message was already consumed.')
      const next = structuredClone(this.data)
      next.consumed = [...next.consumed, { schema: 1, id: receipt.id, taskId, origin, receivedAt: receipt.receivedAt, usedAt: new Date(this.now()).toISOString() }].slice(-1000)
      await this.save(next)
      this.receipts.delete(candidate.token)
      return { ok: true }
    })
  }
}
