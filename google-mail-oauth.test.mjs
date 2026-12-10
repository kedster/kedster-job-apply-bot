import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import nodeTest from 'node:test'
import { once } from 'node:events'
import puppeteer from 'puppeteer'
import { createApp } from './server.mjs'
import { unprotectLocalBytes } from './login-vault.mjs'
import { ImapFlow } from 'imapflow'
import { startImapFixture } from './integration/fixtures/imap-server.mjs'
import { Mailbox } from './mailbox.mjs'
import { GoogleMailOAuth, googleTokenRequest } from './google-mail-oauth.mjs'

const clientId = 'synthetic-client.apps.googleusercontent.com'
const clientSecret = 'SYNTHETIC_CLIENT_SECRET'
const username = 'fictional@example.test'
const redirect = 'http://127.0.0.1:3333/api/account-settings/google/callback'
const test = (name, run) => nodeTest(name, { skip: process.platform !== 'win32' }, run)
const grant = extra => ({ token_type: 'Bearer', access_token: 'SYNTHETIC_ACCESS', refresh_token: 'SYNTHETIC_REFRESH',
  expires_in: 120, scope: 'https://mail.google.com/', ...extra })

async function setup(t, options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'google-mail-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  let clock = 1_800_000_000_000, calls = [], imap = []
  const now = () => clock
  const requestTokens = async (params, signal) => { calls.push(params); return options.request ? options.request(params, signal) : grant(params.grant_type === 'refresh_token' ? { access_token: 'SYNTHETIC_RENEWED', refresh_token: 'SYNTHETIC_ROTATED' } : {}) }
  const clientFactory = settings => {
    imap.push(settings)
    const client = new EventEmitter()
    client.connect = async () => { if (options.rejectImap) throw new Error('SYNTHETIC_PROVIDER_SECRET'); assert.equal(settings.auth.user, username); assert.ok(settings.auth.accessToken) }
    client.getMailboxLock = async (folder, config) => { assert.equal(folder, 'INBOX'); assert.equal(config.readOnly, true); return { release() {} } }
    client.close = () => { client.closed = true }
    return client
  }
  const file = join(root, 'accounts.json')
  const mailbox = new Mailbox({ file, clientFactory, requestTokens, now })
  await mailbox.load()
  await mailbox.update({ signup: { enabled: true, hosts: ['jobs.example.test'] }, mail: { rules: { 'jobs.example.test': ['verify@example.test'] } } })
  const flow = new GoogleMailOAuth({ mailbox, requestTokens, now })
  t.after(() => flow.close())
  const begin = () => flow.begin({ clientId, clientSecret, username }, redirect)
  const finish = async () => { const started = await begin(); const state = new URL(started.url).searchParams.get('state'); await flow.finish(new URLSearchParams({ state, code: 'SYNTHETIC_CODE' })); return state }
  return { root, mailbox, flow, begin, finish, file, calls, imap, now, clientFactory, requestTokens, advance: ms => { clock += ms } }
}

test('Google authorization uses fixed endpoints, PKCE and a one-use loopback callback; credentials stay encrypted', async t => {
  const f = await setup(t)
  const started = await f.begin(), url = new URL(started.url)
  assert.equal(url.origin + url.pathname, 'https://accounts.google.com/o/oauth2/v2/auth')
  assert.equal(url.searchParams.get('redirect_uri'), redirect)
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256')
  assert.equal(url.searchParams.get('scope'), 'https://mail.google.com/')
  assert.equal(url.searchParams.get('access_type'), 'offline')
  assert.equal(url.searchParams.has('client_secret'), false)
  const state = url.searchParams.get('state')
  await f.flow.finish(new URLSearchParams({ state, code: 'SYNTHETIC_CODE' }))
  assert.ok(f.calls[0].code_verifier.length >= 43)
  assert.equal(f.calls[0].redirect_uri, redirect)
  assert.equal(f.mailbox.status().mail.credentialKind, 'googleOAuth')
  assert.equal(f.mailbox.status().mail.enabled, false)
  assert.equal(f.mailbox.status().signup.enabled, true)
  assert.deepEqual(f.mailbox.status().mail.rules, { 'jobs.example.test': ['verify@example.test'] })
  assert.doesNotMatch(await readFile(f.file, 'utf8'), /SYNTHETIC_(?:CLIENT_SECRET|ACCESS|REFRESH|CODE)/)
  assert.doesNotMatch(JSON.stringify(f.mailbox.status()), /SYNTHETIC/)
  await assert.rejects(f.flow.finish(new URLSearchParams({ state, code: 'SYNTHETIC_CODE' })), /expired|used|sign.in/i)
})

test('wrong, duplicate, denied and expired callbacks never exchange authorization', async t => {
  const f = await setup(t)
  let { url } = await f.begin(), state = new URL(url).searchParams.get('state')
  await assert.rejects(f.flow.finish(new URLSearchParams({ state: 'wrong', code: 'x' })), /sign.in|state/i)
  await assert.rejects(f.flow.finish(new URLSearchParams(`state=${state}&state=${state}&code=x`)), /callback|sign.in/i)
  await assert.rejects(f.flow.finish(new URLSearchParams({ state, error: 'access_denied' })), /declined|canceled/i)
  ;({ url } = await f.begin()); state = new URL(url).searchParams.get('state'); f.advance(600_001)
  await assert.rejects(f.flow.finish(new URLSearchParams({ state, code: 'x' })), /expired/i)
  assert.equal(f.calls.length, 0)
})

test('new authorization invalidates its predecessor and closing a flow cancels its pending request', async t => {
  const f = await setup(t)
  const a = new URL((await f.begin()).url).searchParams.get('state')
  const b = new URL((await f.begin()).url).searchParams.get('state')
  await assert.rejects(f.flow.finish(new URLSearchParams({ state: a, code: 'x' })), /sign.in|state/i)
  f.flow.close()
  await assert.rejects(f.flow.finish(new URLSearchParams({ state: b, code: 'x' })), /sign.in|expired/i)
  assert.equal(f.calls.length, 0)
})

test('missing mail scope or refresh grant and failed IMAP verification preserve saved settings', async t => {
  for (const replacement of [{ scope: 'openid email' }, { refresh_token: undefined }]) {
    const f = await setup(t, { request: async () => grant(replacement) })
    const before = f.mailbox.status()
    await assert.rejects(f.finish(), /scope|refresh|authorization/i)
    assert.deepEqual(f.mailbox.status(), before)
  }
  const f = await setup(t, { rejectImap: true }), before = f.mailbox.status()
  await assert.rejects(f.finish(), e => !e.message.includes('SYNTHETIC_PROVIDER_SECRET') && /IMAP/.test(e.message))
  assert.deepEqual(f.mailbox.status(), before)
})

test('settings revocation during Google exchange cannot install an obsolete credential', async t => {
  let release, entered
  const arrived = new Promise(done => { entered = done })
  const f = await setup(t, { request: async () => { entered(); await new Promise(done => { release = done }); return grant() } })
  const pending = f.finish()
  await arrived
  await f.mailbox.update({ mail: { enabled: false, clearCredential: true } })
  release()
  await assert.rejects(pending, /changed|revoked/i)
  assert.equal(f.mailbox.status().mail.credentialSet, false)
  assert.equal(f.imap.length, 0)
})

test('encrypted Google authorization survives restart and rotates access/refresh tokens without changing challenge revision', async t => {
  const f = await setup(t)
  await f.finish()
  f.advance(120_000)
  const reopened = new Mailbox({ file: f.file, clientFactory: f.clientFactory, requestTokens: f.requestTokens, now: f.now })
  await reopened.load()
  const revision = reopened.revision
  await Promise.all([reopened.check(), reopened.check()])
  assert.equal(f.calls.filter(call => call.grant_type === 'refresh_token').length, 1)
  assert.equal(f.calls.at(-1).refresh_token, 'SYNTHETIC_REFRESH')
  assert.equal(reopened.revision, revision)
  assert.ok(f.imap.slice(-2).every(options => options.auth.accessToken === 'SYNTHETIC_RENEWED'))
  f.advance(120_000)
  await reopened.check()
  assert.equal(f.calls.at(-1).refresh_token, 'SYNTHETIC_ROTATED')
  assert.doesNotMatch(await readFile(f.file, 'utf8'), /SYNTHETIC/)
})

test('disconnect during refresh revokes the operation and cannot resurrect Google authorization', async t => {
  let release, entered
  const arrived = new Promise(done => { entered = done })
  const f = await setup(t, { request: async params => {
    if (params.grant_type === 'refresh_token') { entered(); await new Promise(done => { release = done }) }
    return grant()
  } })
  await f.finish(); f.advance(120_000)
  const pending = f.mailbox.check()
  await arrived
  await f.mailbox.update({ mail: { enabled: false, clearCredential: true } })
  release()
  await assert.rejects(pending, /changed|revoked/i)
  assert.equal(f.mailbox.status().mail.credentialSet, false)
})

test('Google token HTTP errors and oversized responses never expose provider bodies or submitted credentials', async () => {
  for (const response of [new Response('SYNTHETIC_PROVIDER_SECRET', { status: 400 }), new Response('x'.repeat(70_000))]) {
    await assert.rejects(googleTokenRequest({ client_secret: clientSecret }, undefined, async (url, options) => {
      assert.equal(url, 'https://oauth2.googleapis.com/token')
      assert.equal(options.redirect, 'error')
      return response
    }), e => !e.message.includes('SYNTHETIC') && /Google|response/i.test(e.message))
  }
})

test('closing or replacing sign-in during exchange prevents the older flow from installing credentials', async t => {
  for (const action of ['close', 'replace']) {
    let entered, release
    const arrived = new Promise(done => { entered = done })
    const f = await setup(t, { request: async () => { entered(); await new Promise(done => { release = done }); return grant() } })
    const pending = f.finish()
    await arrived
    if (action === 'close') f.flow.close()
    else await f.begin()
    release()
    await assert.rejects(pending, /sign.in|revoked|canceled/i)
    assert.equal(f.mailbox.status().mail.credentialSet, false)
  }
})

test('a delayed caller uses an already renewed credential rather than refreshing its stale snapshot again', async t => {
  const f = await setup(t)
  await f.finish(); f.advance(120_000)
  const saved = JSON.parse(await readFile(f.file, 'utf8'))
  const bytes = await unprotectLocalBytes(Buffer.from(saved.mail.credential, 'base64'))
  const stale = JSON.parse(bytes); bytes.fill(0)
  await f.mailbox.check()
  const current = await f.mailbox.googleCredential(stale, saved.mail, saved.revision, AbortSignal.timeout(5000))
  assert.equal(current.accessToken, 'SYNTHETIC_RENEWED')
  assert.equal(f.calls.filter(call => call.grant_type === 'refresh_token').length, 1)
})

test('Data & API authorizes Google in the same tab and returns with no browser-storage secrets or workstation launch', async t => {
  const f = await setup(t)
  let launches = 0
  const app = await createApp({ dataFile: join(f.root, 'live', 'tasks.json'), manualSearchSession: true,
    googleTokenRequester: f.requestTokens, mailClientFactory: f.clientFactory, launch: async () => { launches++; throw new Error('Do not launch workstation Chrome') } })
  app.server.listen(0, '127.0.0.1'); await once(app.server, 'listening')
  const browser = await puppeteer.launch({ headless: true })
  t.after(async () => { await browser.close(); await app.close() })
  const page = await browser.newPage(), base = `http://127.0.0.1:${app.server.address().port}`
  await page.setRequestInterception(true)
  page.on('request', request => {
    if (request.url().startsWith('https://accounts.google.com/')) request.respond({ contentType: 'text/html', body: '<h1>Fictional Google authorization</h1>' })
    else request.continue()
  })
  await page.goto(base + '/#/settings/data')
  await page.waitForSelector('form[data-form=google-mail]')
  const focusedRefresh = await page.evaluate(() => {
    const field = document.querySelector('[name=googleUsername]'); field.focus()
    const before = { name: document.activeElement.name, route: current.name, id: current.id }
    repaint()
    return { before, same: document.querySelector('[name=googleUsername]') === field, connected: field.isConnected, focus: document.activeElement.name }
  })
  assert.equal(focusedRefresh.focus, 'googleUsername', JSON.stringify(focusedRefresh))
  await page.keyboard.type(username)
  await page.type('[name=googleClientId]', clientId)
  await page.type('[name=googleClientSecret]', clientSecret)
  const clientFile = join(f.root, 'synthetic-desktop-client.json')
  await writeFile(clientFile, JSON.stringify({ installed: { client_id: clientId, client_secret: clientSecret } }))
  const picker = await page.$('[data-google-client]')
  await picker.uploadFile(clientFile)
  await page.waitForFunction(() => document.querySelector('[data-google-client]').value === '')
  await page.evaluate(() => { if (!document.querySelector('form[data-form=google-mail]').dataset.editing) throw Error('Form has no editing marker'); repaint() })
  assert.equal(await page.$eval('[name=googleUsername]', input => input.value), username)
  assert.equal(await page.$eval('[name=googleClientId]', input => input.value), clientId)
  assert.equal(await page.$eval('[name=googleClientSecret]', input => input.value), clientSecret)
  assert.doesNotMatch(await page.evaluate(() => JSON.stringify(localStorage)), /SYNTHETIC|synthetic-client/)
  const pages = (await browser.pages()).length
  await Promise.all([page.waitForNavigation({ timeout: 5000 }).catch(async error => {
    error.message += ' UI notice: ' + await page.$eval('#notice', element => element.textContent)
    throw error
  }), page.click('form[data-form=google-mail] button[type=submit]')])
  const url = new URL(page.url()), state = url.searchParams.get('state'), callback = new URL(url.searchParams.get('redirect_uri'))
  callback.search = new URLSearchParams({ state, code: 'SYNTHETIC_CODE' })
  await page.goto(callback.href)
  await page.waitForSelector('form[data-form=google-mail]')
  assert.equal(page.url(), base + '/#/settings/data')
  assert.equal((await browser.pages()).length, pages)
  assert.equal(launches, 0)
  assert.equal(app.mailbox.status().mail.credentialKind, 'googleOAuth')
  assert.doesNotMatch(await page.evaluate(() => JSON.stringify(localStorage)), /SYNTHETIC|synthetic-client/)
  assert.equal(await page.$eval('[name=googleClientSecret]', input => input.value), '')
  const denied = await fetch(base + '/api/account-settings/google/begin', { method: 'POST', headers: { Origin: 'https://evil.example', 'Content-Type': 'application/json' }, body: JSON.stringify({ clientId, clientSecret, username }) })
  assert.equal(denied.status, 403)
  const replay = await fetch(callback.href, { redirect: 'manual' })
  assert.equal(replay.status, 409)
  assert.doesNotMatch(await replay.text(), /SYNTHETIC/)
  await page.$eval('[name=mailFolder]', input => { input.value = 'Archive'; input.dispatchEvent(new Event('input', { bubbles: true })) })
  await page.focus('[name=mailFolder]')
  const saved = page.waitForResponse(response => response.url().endsWith('/api/account-settings') && response.request().method() === 'PATCH')
  await page.keyboard.press('Enter')
  assert.equal((await saved).status(), 200)
  await page.waitForFunction(() => !document.querySelector('form[data-form=account-settings]').dataset.saving)
  assert.equal(await page.$eval('[name=mailFolder]', input => input.value), 'Archive')
  await page.evaluate(() => repaint())
  assert.equal(await page.$eval('[name=mailFolder]', input => input.value), 'Archive')
  const disconnected = page.waitForResponse(response => response.url().endsWith('/api/account-settings') && response.request().method() === 'PATCH')
  await page.click('[data-action=mailbox-disconnect]')
  assert.equal((await disconnected).status(), 200)
  await page.waitForFunction(() => !document.querySelector('[data-action=mailbox-disconnect]'), { timeout: 3000 })
  assert.equal(await page.$eval('[name=mailEnabled]', input => input.checked), false)
})

test('Google authorization authenticates actual ImapFlow over XOAUTH2 and opens the mailbox read-only', async t => {
  const f = await setup(t)
  const server = await startImapFixture({ expectedUser: username, expectedAccessToken: 'SYNTHETIC_ACCESS' })
  t.after(() => server.close())
  const mailbox = new Mailbox({ file: join(f.root, 'protocol.json'), clientFactory: options => {
    assert.equal(options.secure, true)
    assert.equal(options.tls.rejectUnauthorized, true)
    return new ImapFlow({ ...options, host: '127.0.0.1', port: server.port, secure: false, doSTARTTLS: false })
  } })
  await mailbox.load()
  const flow = new GoogleMailOAuth({ mailbox, requestTokens: async () => grant() })
  t.after(() => flow.close())
  const state = new URL((await flow.begin({ clientId, clientSecret, username }, redirect)).url).searchParams.get('state')
  await flow.finish(new URLSearchParams({ state, code: 'SYNTHETIC_CODE' }))
  assert.ok(server.commands.includes('AUTHENTICATE'))
  assert.ok(server.commands.includes('EXAMINE'))
  assert.equal(server.commands.some(command => ['SELECT', 'STORE', 'APPEND', 'EXPUNGE'].includes(command)), false)
})

test('cancellation or replacement before the atomic credential commit cannot publish the older authorization', async t => {
  for (const action of ['close', 'replace']) {
    const f = await setup(t)
    let entered, release
    const arrived = new Promise(done => { entered = done })
    const save = f.mailbox.save.bind(f.mailbox)
    f.mailbox.save = async (next, options) => { if (next.mail.credentialKind === 'googleOAuth') { entered(); await new Promise(done => { release = done }) }; return save(next, options) }
    const finishing = f.finish()
    await arrived
    let replacement
    if (action === 'close') f.flow.close()
    else replacement = f.begin()
    release()
    await assert.rejects(finishing, /sign.in|revoked|canceled/i)
    if (replacement) assert.ok(new URL((await replacement).url).searchParams.get('state'))
    assert.equal(f.mailbox.status().mail.credentialSet, false)
    assert.equal(JSON.parse(await readFile(f.file, 'utf8')).mail.credential, null)
  }
})

test('cancelling one refresh waiter leaves the shared renewal available to another waiter', async t => {
  let entered, release
  const arrived = new Promise(done => { entered = done })
  const f = await setup(t, { request: async params => {
    if (params.grant_type === 'refresh_token') { entered(); await new Promise(done => { release = done }) }
    return grant({ access_token: params.grant_type === 'refresh_token' ? 'SYNTHETIC_RENEWED' : 'SYNTHETIC_ACCESS' })
  } })
  await f.finish(); f.advance(120_000)
  const saved = JSON.parse(await readFile(f.file, 'utf8'))
  const bytes = await unprotectLocalBytes(Buffer.from(saved.mail.credential, 'base64'))
  const secret = JSON.parse(bytes); bytes.fill(0)
  const first = new AbortController(), second = new AbortController()
  const a = f.mailbox.googleCredential(structuredClone(secret), saved.mail, saved.revision, first.signal)
  const rejected = assert.rejects(a, /aborted/i)
  await arrived
  const b = f.mailbox.googleCredential(structuredClone(secret), saved.mail, saved.revision, second.signal)
  first.abort(); release()
  await rejected
  assert.equal((await b).accessToken, 'SYNTHETIC_RENEWED')
  assert.equal(second.signal.aborted, false)
  assert.equal(f.calls.filter(call => call.grant_type === 'refresh_token').length, 1)
})

test('a closed mailbox service cannot begin another authentication during app shutdown', async t => {
  const f = await setup(t)
  await f.finish()
  const count = f.imap.length
  f.mailbox.close()
  await assert.rejects(f.mailbox.check(), /closed/i)
  assert.equal(f.imap.length, count)
})
