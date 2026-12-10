import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import nodeTest from 'node:test'
import puppeteer from 'puppeteer'
import { ImapFlow } from 'imapflow'
import { createApp } from './server.mjs'
import { startImapFixture, verificationMessage } from './integration/fixtures/imap-server.mjs'

const test = (name, run) => nodeTest(name, { skip: process.platform !== 'win32' }, run)
const signupForm = extra => '<h1>Create applicant account</h1><form method="post" action="/signup"><label>Email<input name="email" type="email" autocomplete="username" required></label><label>Create password<input name="password" type="password" autocomplete="new-password" minlength="12" required></label><label>Confirm password<input name="confirm" type="password" autocomplete="new-password" required></label>' + (extra ?? '') + '<button type="submit">Create account</button></form>'
const applicationForm = '<h1>Application</h1><form method="post" action="/application"><label>Email<input id="email" type="email" required></label><button type="submit">Submit application</button></form>'

async function fixture(t, { initial = signupForm(), stopAfterSignup = false, tier = 'T1', mailRecipient, mailSender, loginAfterVerify = false, autoSignup = false, autoVerify = false, echoSignup = false } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'signup-automation-'))
  const profilePath = join(root, 'profile.json')
  await writeFile(profilePath, JSON.stringify({ values: { email: 'fictional@example.test' } }))
  const mail = await startImapFixture()
  const counts = { signup: 0, verify: 0, application: 0 }
  let submittedPassword
  const employer = createServer(async (request, response) => {
    let body = ''; for await (const chunk of request) body += chunk
    response.setHeader('Content-Type', 'text/html')
    if (request.method === 'POST' && request.url === '/signup') {
      counts.signup++
      const values = new URLSearchParams(body)
      submittedPassword = values.get('password')
      if (autoSignup) counts.durableSignup = Boolean(app.store.list()[0].account?.attemptedAt)
      assert.equal(values.get('confirm'), submittedPassword)
      if (echoSignup) return response.end(`<p>Registration result ${submittedPassword}</p>`)
      if (stopAfterSignup) return response.end(signupForm('<p role="alert">Review this registration manually.</p>'))
      mail.messages.push(verificationMessage({ uid: 45, code: '482619', recipient: mailRecipient ?? 'fictional@example.test', sender: mailSender ?? 'confirm@employer.test' }))
      return response.end('<h1>Verify your email</h1><form method="post" action="/verify"><label>Verification code<input name="code" autocomplete="one-time-code" pattern="[0-9]{6}" '+(autoVerify?'oninput="if(this.value.length===6)this.form.requestSubmit()" ':'')+'required></label><button type="submit">Verify email</button></form>')
    }
    if (request.method === 'POST' && request.url === '/verify') {
      counts.verify++; assert.equal(new URLSearchParams(body).get('code'), '482619')
      if (autoVerify) counts.durableVerify = app.mailbox.data.consumed.length === 1
      if (loginAfterVerify) return response.end('<h1>Sign in</h1><form method="post" action="/login"><label>Email<input name="email" type="email" autocomplete="username" required></label><label>Password<input name="password" type="password" autocomplete="current-password" required></label><button type="submit">Sign in</button></form>')
      return response.end(applicationForm)
    }
    if (request.method === 'POST' && request.url === '/login') {
      counts.login = (counts.login ?? 0) + 1
      const values = new URLSearchParams(body)
      assert.equal(values.get('email'), 'fictional@example.test'); assert.equal(values.get('password'), submittedPassword)
      return response.end(applicationForm)
    }
    if (request.method === 'POST' && request.url === '/application') counts.application++
    const content = typeof initial === 'function' ? initial(`http://127.0.0.1:${employer.address().port}`) : initial
    response.end(autoSignup ? content.replace('name="confirm"', 'name="confirm" oninput="if(this.value.length===24)this.form.requestSubmit()"') : content)
  })
  employer.listen(0, '127.0.0.1'); await once(employer, 'listening')
  const app = await createApp({ dataFile: join(root, 'data/tasks.json'), profilePath, traceRoot: join(root, 'traces'), fieldDelay: 0, emailWait: 500,
    mailClientFactory: options => new ImapFlow({ ...options, host: '127.0.0.1', port: mail.port, secure: false, doSTARTTLS: false, auth: { ...options.auth, loginMethod: 'LOGIN' } }),
    launch: () => puppeteer.launch({ headless: true, args: process.env.CI_NO_SANDBOX ? ['--no-sandbox'] : [] }),
    checkLink: async () => ({ status: 'valid' }), discover: async () => ({ questions: [{ key: 'email', label: 'Email', selector: '#email', type: 'text', required: true }] }) })
  t.after(async () => { await app.close(); employer.closeAllConnections(); await new Promise(done => employer.close(done)); await mail.close(); await rm(root, { recursive: true, force: true }) })
  app.server.listen(0, '127.0.0.1'); await once(app.server, 'listening')
  assert.ok(app.mailbox, 'The runner must expose its configured mailbox adapter')
  await app.mailbox.update({ signup: { enabled: true, hosts: ['127.0.0.1'] }, mail: { enabled: true, host: 'imap.example.test', username: 'fictional@example.test', password: 'SYNTHETIC_APP_PASSWORD', rules: { '127.0.0.1': ['confirm@employer.test'] } } })
  const job = await app.funnel.create({ url: `http://127.0.0.1:${employer.address().port}/role` })
  await app.funnel.settled(); await app.funnel.queueDrive(job.id)
  const task = await app.funnel.armDrive(job.id, { tier })
  const run = async () => { app.runner.startDrive(task.id); await app.runner.looping }
  return { root, app, job, task, counts, run, mail, password: () => submittedPassword, base: `http://127.0.0.1:${app.server.address().port}` }
}

test('signup and real IMAP verification prepare the same job tab without submitting an application or leaking secrets', async t => {
  const { root, app, job, task, counts, run, password, base } = await fixture(t)
  await run()
  assert.deepEqual(counts, { signup: 1, verify: 1, application: 0 })
  assert.equal(task.status, 'done', task.attention ?? task.error)
  assert.equal(task.prepared, true)
  assert.equal(task.account.status, 'created')
  assert.equal(task.account.passwordMode, 'temporary')
  assert.equal(Number.isFinite(Date.parse(task.account.resetDue)), true)
  assert.equal(task.confirmed, false)
  assert.match(password(), /[A-Z]/); assert.match(password(), /[a-z]/); assert.match(password(), /[0-9]/)
  const page = app.runner.taskPage(task.id)
  assert.equal(await page.$eval('#email', node => node.value), 'fictional@example.test')
  assert.equal(page.url().endsWith('/verify'), true)
  const state = JSON.stringify({ tasks: app.store.list(), jobs: app.funnel.list(), logs: app.runner.logs })
  assert.equal(state.includes(password()), false); assert.equal(state.includes('482619'), false)
  async function checkFiles(folder) {
    for (const entry of await readdir(folder, { withFileTypes: true })) {
      const path = join(folder, entry.name)
      if (entry.isDirectory()) await checkFiles(path)
      else if (/\.(?:json|jsonl|html)$/.test(entry.name)) {
        const saved = await readFile(path, 'utf8')
        assert.equal(saved.includes(password()), false, path)
        assert.equal(saved.includes('482619'), false, path)
      }
    }
  }
  await checkFiles(root)
  const revealed = await fetch(`${base}/api/tasks/${task.id}/account`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ operation: 'reveal' }) })
  assert.equal(revealed.status, 200)
  assert.equal((await revealed.json()).password, password())
  const ui = await (await app.runner.getBrowser()).newPage()
  await ui.goto(base + '/#/job/' + job.id)
  await ui.waitForSelector('[data-action="account-copy"]')
  await ui.evaluate(() => Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async value => { window.syntheticCopiedPassword = value } } }))
  await ui.click('[data-action="account-copy"]')
  await ui.waitForFunction(() => typeof window.syntheticCopiedPassword === 'string')
  assert.equal(await ui.evaluate(() => window.syntheticCopiedPassword), password())
  assert.equal(await ui.evaluate(secret => Object.values(localStorage).some(value => value.includes(secret)), password()), false)
  await ui.click('[data-action="account-reset"]')
  await ui.waitForFunction(() => !document.querySelector('[data-action="account-copy"]') && document.body.textContent.includes('Password reset recorded'))
  assert.equal(task.account.passwordMode, 'reset')
  assert.equal(task.account.ref, null)
})

test('required consent stays manual, then an explicitly checked consent can continue the prepared signup', async t => {
  const { app, task, counts, run } = await fixture(t, { initial: signupForm('<label><input name="consent" type="checkbox" required>I agree to the privacy policy</label>') })
  await run()
  assert.equal(counts.signup, 0)
  assert.equal(task.status, 'awaiting_approval')
  const page = app.runner.taskPage(task.id)
  assert.equal(await page.$eval('[name=consent]', node => node.checked), false)
  await page.$eval('[name=consent]', node => { node.checked = true })
  await app.runner.approve(task.id); await app.runner.looping
  assert.equal(counts.signup, 1)
  assert.equal(counts.application, 0)
  assert.equal(task.prepared, true, task.attention ?? task.error)
})

test('unknown signup outcome cannot duplicate registration on retry or expose a reset without attestation', async t => {
  const { app, task, counts, run, base } = await fixture(t, { stopAfterSignup: true })
  await run()
  assert.equal(counts.signup, 1)
  assert.equal(task.status, 'awaiting_approval')
  assert.ok(task.account.attemptedAt)
  await assert.rejects(app.runner.approve(task.id), { status: 409 })
  assert.equal(counts.signup, 1)
  const response = await fetch(`${base}/api/tasks/${task.id}/account`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ operation: 'reset-completed' }) })
  assert.equal(response.status, 400)
})

test('T0 and ambiguous or cross-origin account controls never create an account', async t => {
  for (const options of [
    { tier: 'T0' },
    { initial: signupForm('<button type="submit">Register</button>') },
    { initial: signupForm().replace('action="/signup"', 'action="https://other.example/signup"') },
    { initial: signupForm().replace('<button type="submit">', '<button type="submit" formaction="https://other.example/signup">') },
    { initial: signupForm('<p>Complete the CAPTCHA</p>') }
  ]) {
    const { task, counts, run } = await fixture(t, options)
    await run()
    assert.equal(counts.signup, 0)
    assert.equal(task.account?.attemptedAt, undefined)
    assert.equal(task.status, 'awaiting_approval')
  }
})

test('unrelated verification mail leaves the exact account tab for manual review', async t => {
  const { app, task, counts, run } = await fixture(t, { mailRecipient: 'someone-else@example.test' })
  await run()
  assert.equal(counts.signup, 1)
  assert.equal(counts.verify, 0)
  assert.equal(counts.application, 0)
  assert.equal(task.status, 'awaiting_approval')
  assert.equal(task.handoffHistory.at(-1).kind, 'email')
  assert.equal(await app.runner.taskPage(task.id).$eval('[name=code]', node => node.value), '')
})

test('Data & API configures account automation without saving a mailbox secret in browser storage', async t => {
  const { app, base } = await fixture(t)
  const browser = await app.runner.getBrowser()
  const ui = await browser.newPage()
  await ui.goto(base + '/#/settings/data')
  await ui.waitForSelector('form[data-form="account-settings"]')
  const secret = '[name=mailPassword]'
  await ui.type(secret, 'SYNTHETIC_APP_PASSWORD')
  assert.equal(await ui.evaluate(() => Object.values(localStorage).some(value => value.includes('SYNTHETIC_APP_PASSWORD'))), false)
  const saved = ui.waitForResponse(response => response.url().endsWith('/api/account-settings') && response.request().method() === 'PATCH')
  await ui.click('form[data-form="account-settings"] button[type=submit]')
  assert.equal((await saved).status(), 200)
  await ui.waitForFunction(() => document.querySelector('[name=mailPassword]')?.value === '')
  const checked = ui.waitForResponse(response => response.url().endsWith('/api/account-settings/test'))
  await ui.click('[data-action="mailbox-test"]')
  assert.equal((await checked).status(), 200)
  const settings = await (await fetch(base + '/api/account-settings')).json()
  assert.equal(settings.mail.credentialSet, true)
  assert.equal(JSON.stringify(settings).includes('SYNTHETIC_APP_PASSWORD'), false)
  assert.equal(await ui.evaluate(() => Object.values(localStorage).some(value => value.includes('SYNTHETIC_APP_PASSWORD'))), false)
})

test('email verification stays bound to the registered username after the applicant profile changes', async t => {
  const { root, app, task, counts, run, mail } = await fixture(t, { mailRecipient: 'unrelated@example.test' })
  await run()
  assert.equal(counts.verify, 0)
  await writeFile(join(root, 'profile.json'), JSON.stringify({ values: { email: 'changed@example.test' } }))
  mail.messages.splice(0, mail.messages.length, verificationMessage({ uid: 46 }))
  await app.runner.approve(task.id); await app.runner.looping
  assert.equal(counts.verify, 1)
  assert.equal(counts.application, 0)
  assert.equal(task.prepared, true, task.attention ?? task.error)
})

test('revoking account settings during a fill prevents all further field writes and signup', async t => {
  const { app, task, counts, run } = await fixture(t)
  const type = app.accounts.type.bind(app.accounts)
  let revoked = false
  t.mock.method(app.accounts, 'type', async (...args) => {
    if (!revoked) { revoked = true; await app.mailbox.update({ signup: { enabled: false } }) }
    return type(...args)
  })
  await run()
  assert.equal(counts.signup, 0)
  assert.equal(await app.runner.taskPage(task.id).$eval('[name=email]', node => node.value), '')
  assert.equal(task.status, 'awaiting_approval')
})

test('absolute writer expiry during account setup prevents password entry and registration', async t => {
  const { app, task, counts, run } = await fixture(t)
  const call = app.contract.call.bind(app.contract)
  t.mock.method(app.contract, 'call', async (tool, ...args) => {
    const result = await call(tool, ...args)
    return tool === 'claim.acquire' ? { ...result, expiresAt: Date.now() + 80 } : result
  })
  await run()
  assert.equal(counts.signup, 0)
  assert.equal(task.status, 'operator_filled')
  assert.equal(task.account?.attemptedAt, undefined)
  const field = await app.runner.taskPage(task.id).$('[name=password]')
  if (field) { assert.equal(await field.evaluate(node => node.value), ''); await field.dispose() }
})

test('a verified new account signs in with its saved generated credential when the employer requires it', async t => {
  const { task, counts, run } = await fixture(t, { loginAfterVerify: true })
  await run()
  assert.deepEqual(counts, { signup: 1, verify: 1, login: 1, application: 0 })
  assert.equal(task.prepared, true, task.attention ?? task.error)
  assert.equal(task.account.status, 'created')
  assert.ok(task.account.loginAttemptedAt)
})

test('signup inputs that submit automatically are durably recorded before entry and never clicked twice', async t => {
  const { task, counts, run } = await fixture(t, { autoSignup: true })
  await run()
  assert.equal(counts.durableSignup, true)
  assert.equal(counts.signup, 1)
  assert.equal(counts.application, 0)
  assert.equal(task.prepared, true, task.attention ?? task.error)
})

test('a code widget that submits on its last digit consumes the receipt before input and verifies once', async t => {
  const { app, task, counts, run } = await fixture(t, { autoVerify: true })
  const type = app.accounts.type.bind(app.accounts)
  let durableBeforeCode
  t.mock.method(app.accounts, 'type', async (...args) => {
    if (args[1].kind === 'code') durableBeforeCode = app.mailbox.data.consumed.length === 1
    return type(...args)
  })
  await run()
  assert.equal(durableBeforeCode, true)
  assert.equal(counts.durableVerify, true)
  assert.equal(counts.verify, 1)
  assert.equal(counts.application, 0)
  assert.equal(task.prepared, true, task.attention ?? task.error)
})

test('mixed application/auth forms, document base overrides and CAPTCHA remain outside automation', async t => {
  for (const initial of [
    signupForm().replace('action="/signup"', 'action="/application"'),
    signupForm('<input name="resume" type="file" hidden><button>Submit application</button>'),
    origin => '<base href="http://127.0.0.1:9/">' + signupForm().replace('action="/signup"', `action="${origin}/signup"`).replace('<button type="submit">', '<button type="submit" formaction="signup">'),
    '<base target="_blank">' + signupForm(),
    '<h1>Verify your email</h1><p>Complete the CAPTCHA</p><form method="post" action="/verify"><input autocomplete="one-time-code" required><button>Verify</button></form>'
  ]) {
    const { task, counts, run } = await fixture(t, { initial })
    await run()
    assert.equal(counts.signup, 0)
    assert.equal(counts.application, 0)
    assert.equal(task.account?.attemptedAt, undefined)
    if (typeof initial === 'string' && initial.includes('CAPTCHA')) assert.equal(task.handoffHistory.at(-1).kind, 'captcha')
  }
})

test('a password field replaced during username entry never receives the generated credential', async t => {
  const initial = signupForm().replace('name="email"', 'name="email" oninput="const p=document.querySelector(\'[name=password]\');p.type=\'text\';p.oninput=()=>window.exposedCredential=p.value"')
  const { app, task, counts, run } = await fixture(t, { initial })
  await run()
  assert.equal(await app.runner.taskPage(task.id).evaluate(() => window.exposedCredential ?? ''), '')
  assert.equal(counts.signup, 0)
})

test('unknown auth result stays private after Park, including Training and page inventory', async t => {
  const { app, task, run, password } = await fixture(t, { echoSignup: true })
  await run()
  assert.equal(app.runner.login.isPrivate(task.id), true)
  assert.equal(JSON.stringify(await app.runner.pageInventories.get(task.id)).includes(password()), false)
  await app.runner.parkDrive(task.id)
  await assert.rejects(app.runner.trainingFrame(task.id), { status: 409 })
  await assert.rejects(app.runner.capturePage(task.id), { status: 409 })
})

test('a host hold during account entry prevents registration immediately', async t => {
  const { app, task, counts, run } = await fixture(t)
  const type = app.accounts.type.bind(app.accounts)
  let held = false
  t.mock.method(app.accounts, 'type', async (...args) => {
    if (!held) { held = true; await app.funnel.setDriveHold('127.0.0.1', true) }
    return type(...args)
  })
  await run()
  assert.equal(counts.signup, 0)
  assert.equal(task.handoffHistory.at(-1).kind, 'host-hold')
})

test('disabled signup approval also revokes generated-login automation', async t => {
  const { app, task } = await fixture(t)
  const origin = new URL(task.url).origin
  const ref = await app.accounts.vault.save(task.id, origin, { username: 'fictional@example.test', password: 'Test-only-generated-password-1!' })
  task.account = { schema: 1, origin, ref, attemptedAt: new Date().toISOString() }
  await app.store.touch(task)
  await app.mailbox.update({ signup: { enabled: false } })
  assert.equal(app.accounts.canAttempt(task, 'login'), false)
})

test('reset credential cleanup remains retryable after a vault unlink failure', async t => {
  const { app, task } = await fixture(t)
  const origin = new URL(task.url).origin
  const ref = await app.accounts.vault.save(task.id, origin, { username: 'fictional@example.test', password: 'Test-only-generated-password-1!' })
  await app.store.setStatus(task, 'done', { account: { schema: 1, origin, ref, passwordMode: 'temporary' } })
  const remove = app.accounts.vault.remove.bind(app.accounts.vault)
  let failed = false
  t.mock.method(app.accounts.vault, 'remove', async value => { if (!failed && value === ref) { failed = true; throw Object.assign(new Error('Simulated vault unlink failure'), { code: 'EPERM' }) } return remove(value) })
  await assert.rejects(app.accounts.resetCompleted(task.id, true))
  assert.equal(task.account.cleanupRef, ref)
  await app.accounts.resetCompleted(task.id, true)
  assert.equal(task.account.cleanupRef, null)
  assert.equal(await app.accounts.vault.read(ref, task.id, origin), null)
})

test('changing task origin clears and retires account credentials and challenge state', async t => {
  const { app, task } = await fixture(t)
  const origin = new URL(task.url).origin
  const ref = await app.accounts.vault.save(task.id, origin, { username: 'fictional@example.test', password: 'Test-only-generated-password-1!' })
  await app.store.setStatus(task, 'done', { account: { schema: 1, origin, ref, passwordMode: 'temporary' }, mailChallenge: { origin }, authPrivacy: { origin } })
  await app.store.update(task.id, { url: 'https://other.example/role' })
  assert.equal(task.account, undefined)
  assert.equal(task.mailChallenge, undefined)
  assert.equal(task.authPrivacy, undefined)
  assert.equal(await app.accounts.vault.read(ref, task.id, origin), null)
})

test('capture started before private entry cannot publish after its privacy epoch changes', async t => {
  const { app, task, run } = await fixture(t)
  await run()
  const snapshot = app.runner.recorder.snapshot.bind(app.runner.recorder)
  t.mock.method(app.runner.recorder, 'snapshot', async (...args) => { app.runner.login.protect(task.id); return snapshot(...args) })
  await assert.rejects(app.runner.capturePage(task.id), { status: 409 })
  assert.equal(app.runner.login.isPrivate(task.id), true)
})
