import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'

const fail = (status, message) => Object.assign(new Error(message), { status })
const MAIL_SCOPE = 'https://mail.google.com/'
const token = value => typeof value === 'string' && value.length > 0 && value.length <= 8192 && !/[\x00-\x20\x7f]/.test(value)
export function googleGrant(data, { now = Date.now(), previous, clientId, clientSecret } = {}) {
  const scope = data?.scope ?? previous?.scope
  const refreshToken = data?.refresh_token ?? previous?.refreshToken
  if (!token(data?.access_token) || data.token_type?.toLowerCase() !== 'bearer' ||
      !Number.isInteger(data.expires_in) || data.expires_in < 61 || data.expires_in > 86400) throw fail(502, 'Google returned an invalid authorization response.')
  if (typeof scope !== 'string' || !scope.split(/\s+/).includes(MAIL_SCOPE)) throw fail(409, 'Google mail scope was not granted. Authorize mailbox access again.')
  if (!token(refreshToken)) throw fail(409, 'Google did not grant refresh authorization. Sign in again and approve offline access.')
  return { kind: 'googleOAuth', clientId: clientId ?? previous?.clientId, clientSecret: clientSecret ?? previous?.clientSecret,
    accessToken: data.access_token, refreshToken, expiresAt: now + data.expires_in * 1000, scope }
}

export function validGoogleCredential(secret) {
  return secret?.kind === 'googleOAuth' && typeof secret.clientId === 'string' && secret.clientId.endsWith('.apps.googleusercontent.com') &&
    token(secret.clientSecret) && token(secret.accessToken) && token(secret.refreshToken) && Number.isFinite(secret.expiresAt) &&
    typeof secret.scope === 'string' && secret.scope.split(/\s+/).includes(MAIL_SCOPE)
}

export async function googleTokenRequest(params, signal, fetcher = fetch) {
  const active = AbortSignal.any([AbortSignal.timeout(15_000), ...(signal ? [signal] : [])])
  let response
  try {
    response = await fetcher('https://oauth2.googleapis.com/token', { method: 'POST', redirect: 'error', signal: active,
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(params) })
    if (!response.ok) { await response.body?.cancel(); throw fail(409, 'Google authorization failed or expired. Sign in again.') }
    if (Number(response.headers.get('content-length')) > 64 * 1024) { await response.body?.cancel(); throw fail(502, 'Google authorization response exceeds the size limit.') }
    const reader = response.body?.getReader()
    if (!reader) throw fail(502, 'Google returned an empty authorization response.')
    const chunks = []; let size = 0
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        size += value.byteLength
        if (size > 64 * 1024) throw fail(502, 'Google authorization response exceeds the size limit.')
        chunks.push(value)
      }
    } finally { await reader.cancel().catch(() => {}) }
    try { return JSON.parse(Buffer.concat(chunks).toString('utf8')) }
    catch { throw fail(502, 'Google returned an invalid authorization response.') }
  } catch (error) {
    signal?.throwIfAborted()
    if (error.status) throw error
    throw fail(502, 'Google authorization could not be reached. Retry sign-in.')
  }
}

export class GoogleMailOAuth {
  constructor({ mailbox, requestTokens = googleTokenRequest, now = Date.now }) {
    Object.assign(this, { mailbox, requestTokens, now, pending: null, active: new Set(), closed: false, requestVersion: 0 })
  }

  async begin(input, redirectUri) {
    if (this.closed) throw fail(409, 'Google sign-in is closed.')
    const { clientId, clientSecret, username } = input ?? {}
    if (typeof clientId !== 'string' || !/^[A-Za-z0-9._-]{1,1000}\.apps\.googleusercontent\.com$/.test(clientId) ||
        !token(clientSecret) || typeof username !== 'string' || !/^[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$/.test(username) || username.length > 320) {
      throw fail(400, 'Enter the Google desktop client ID, client secret and full mailbox address in Data & API.')
    }
    let redirect
    try { redirect = new URL(redirectUri) } catch { throw fail(400, 'Use the local Google callback.') }
    if (redirect.protocol !== 'http:' || redirect.hostname !== '127.0.0.1' || !redirect.port || redirect.username || redirect.password ||
        redirect.pathname !== '/api/account-settings/google/callback' || redirect.search || redirect.hash) throw fail(400, 'Use the local Google callback.')
    this.pending?.controller.abort()
    for (const controller of this.active) controller.abort()
    const requestVersion = ++this.requestVersion
    return this.mailbox.change(() => {
      if (this.closed || requestVersion !== this.requestVersion) throw fail(409, 'Google sign-in was canceled or replaced.')
      const state = randomBytes(32).toString('base64url'), verifier = randomBytes(48).toString('base64url')
      this.pending = { state, verifier, clientId, clientSecret, username, redirectUri, revision: this.mailbox.revision,
        settingsSignal: this.mailbox.settingsChanged.signal, expiresAt: this.now() + 600_000, controller: new AbortController() }
      const url = new URL('https://accounts.google.com/o/oauth2/v2/auth')
      url.search = new URLSearchParams({ client_id: clientId, redirect_uri: redirectUri, response_type: 'code', scope: MAIL_SCOPE,
        state, login_hint: username, code_challenge: createHash('sha256').update(verifier).digest('base64url'),
        code_challenge_method: 'S256', access_type: 'offline', prompt: 'consent' }).toString()
      return { url: url.href }
    })
  }

  async finish(query) {
    for (const key of ['state', 'code', 'error']) if (query.getAll(key).length > 1) throw fail(400, 'Invalid Google sign-in callback.')
    const pending = this.pending, state = query.get('state') ?? ''
    if (!pending || Buffer.byteLength(state) !== Buffer.byteLength(pending.state) || !timingSafeEqual(Buffer.from(state), Buffer.from(pending.state))) throw fail(409, 'Google sign-in state is invalid or already used.')
    this.pending = null
    if (pending.expiresAt < this.now()) throw fail(409, 'Google sign-in expired. Start again in Data & API.')
    if (query.has('error')) throw fail(409, 'Google sign-in was canceled or permission was declined.')
    const code = query.get('code')
    if (!token(code)) throw fail(400, 'Invalid Google sign-in callback.')
    const signal = AbortSignal.any([pending.controller.signal, pending.settingsSignal, AbortSignal.timeout(30_000)])
    this.active.add(pending.controller)
    try {
      if (pending.revision !== this.mailbox.revision) throw fail(409, 'Mailbox settings changed; Google sign-in was revoked.')
      signal.throwIfAborted()
      const raw = await this.requestTokens({ grant_type: 'authorization_code', code, code_verifier: pending.verifier,
        redirect_uri: pending.redirectUri, client_id: pending.clientId, client_secret: pending.clientSecret }, signal)
      signal.throwIfAborted()
      const credential = googleGrant(raw, { now: this.now(), clientId: pending.clientId, clientSecret: pending.clientSecret })
      await this.mailbox.installGoogle(credential, pending.username, pending.revision, signal)
      return { ok: true }
    } catch (error) {
      if (pending.revision !== this.mailbox.revision) throw fail(409, 'Mailbox settings changed; Google sign-in was revoked.')
      if (error.status) throw error
      throw fail(409, 'Google sign-in could not finish. Return to Data & API and retry.')
    } finally { this.active.delete(pending.controller); pending.clientSecret = null; pending.verifier = null }
  }

  close() { this.closed = true; this.requestVersion++; this.pending?.controller.abort(); this.pending = null; for (const controller of this.active) controller.abort() }
}
