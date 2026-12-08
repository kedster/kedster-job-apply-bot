import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import puppeteer from 'puppeteer'
import { createApp } from './server.mjs'
import { chromeTargetId } from './chrome.mjs'

const extensionId = 'a'.repeat(32)
const token = 'fixture-only-claim-credential-123456789'
const origin = `chrome-extension://${extensionId}`
const listen = async server => {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return `http://127.0.0.1:${server.address().port}`
}

async function fixture(t, { configured = true, ...options } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'claim-gateway-'))
  const profilePath = join(directory, 'profile.json')
  await writeFile(profilePath, JSON.stringify({ values: { email: 'fixture@example.test' } }))
  const employer = createServer((request, response) => {
    response.setHeader('Content-Type', 'text/html')
    response.end('<label>Email<input id="email" type="email" required></label>')
  })
  const employerBase = await listen(employer)
  const app = await createApp({ dataFile: join(directory, 'tasks.json'), profilePath,
    extensionClaims: configured ? { extensionId, token } : undefined,
    launch: () => puppeteer.launch({ headless: true, args: process.env.CI_NO_SANDBOX ? ['--no-sandbox'] : [] }),
    checkLink: async () => ({ status: 'valid' }),
    discover: async () => ({ title: 'Fixture role', questions: [{ key: 'email', label: 'Email', selector: '#email', type: 'text', required: true }] }),
    ...options })
  const base = await listen(app.server)
  t.after(async () => {
    await app.close()
    employer.closeAllConnections()
    await new Promise(resolve => employer.close(resolve))
    await rm(directory, { recursive: true, force: true })
  })
  const post = (tool, input, headers = {}, envelope = {}) => fetch(`${base}/api/extension-claims`, {
    method: 'POST', headers: { Origin: origin, Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify({ v: 1, schema: 1, tool, input, ...envelope }) })
  const create = async (path = '/job') => {
    const job = await app.funnel.create({ url: employerBase + path })
    await app.funnel.settled()
    assert.equal(job.stage, 'Ready')
    return job
  }
  const queue = job => app.contract.call('job.state', { id: job.id, state: 'Queued' }, { funnelDrive: true })
  return { app, base, employerBase, post, create, queue }
}

test('claim gateway is disabled without explicit configuration', async t => {
  const { app, post, base } = await fixture(t, { configured: false })
  assert.equal((await post('claim.acquire', {})).status, 403)
  assert.equal((await fetch(`${base}/api/extension-claims`, { method: 'POST' })).status, 403)
  assert.deepEqual((await app.contract.snapshot()).claims, [])
})

test('claim gateway rejects foreign origins, credentials, envelopes and non-claim tools', async t => {
  const { app, base, post } = await fixture(t)
  assert.equal((await post('claim.acquire', {}, { Origin: 'https://attacker.example' })).status, 403)
  assert.equal((await post('claim.acquire', {}, { Origin: 'chrome-extension://' + 'b'.repeat(32) })).status, 403)
  assert.equal((await post('claim.acquire', {}, { Authorization: '' })).status, 401)
  assert.equal((await post('claim.acquire', {}, { Authorization: 'Bearer wrong' })).status, 401)
  assert.equal((await post('claim.acquire', {}, {}, { v: 2 })).status, 400)
  assert.equal((await post('claim.acquire', {}, {}, { schema: 2 })).status, 400)
  assert.equal((await post('job.create', { url: 'https://example.test' })).status, 400)
  const preflight = await fetch(`${base}/api/extension-claims`, { method: 'OPTIONS', headers: { Origin: origin } })
  assert.equal(preflight.status, 204)
  assert.equal(preflight.headers.get('Access-Control-Allow-Origin'), origin)
  assert.deepEqual((await app.contract.snapshot()).claims, [])
  assert.equal(JSON.stringify(await (await fetch(`${base}/api/state`)).json()).includes(token), false)
})

test('extension and basic writer share conflicts, renewal and bound release', async t => {
  const { app, post, create, queue } = await fixture(t)
  const job = await create()
  await queue(job)
  const browser = await app.runner.getBrowser()
  const page = await browser.newPage()
  await page.goto(job.url)
  const targetId = await chromeTargetId(page)
  const binding = { jobId: job.id, tabId: '17', targetId }
  const acquired = await post('claim.acquire', binding)
  assert.equal(acquired.status, 200)
  const { result: lease } = await acquired.json()
  assert.equal(lease.jobId, job.id)
  assert.equal(lease.tabId, targetId)
  assert.equal(lease.writer, 'extension')
  await assert.rejects(app.contract.call('claim.acquire', { jobId: job.id, tabId: targetId, host: new URL(job.url).hostname, writer: 'basic' }), { status: 409 })
  assert.equal((await post('claim.acquire', binding)).status, 409)
  const owned = { ...binding, claimToken: lease.token }
  for (const tool of ['claim.renew', 'claim.release']) {
    assert.equal((await post(tool, { ...owned, tabId: '18' })).status, 409)
    assert.equal((await post(tool, { ...owned, targetId: 'foreign-target' })).status, 409)
    assert.equal((await post(tool, { ...owned, claimToken: 'stale' })).status, 409)
  }
  assert.equal((await post('claim.renew', owned)).status, 200)
  assert.equal((await post('claim.release', owned)).status, 200)
  const basic = await app.contract.call('claim.acquire', { jobId: job.id, tabId: targetId, host: new URL(job.url).hostname, writer: 'basic' })
  assert.equal((await post('claim.acquire', binding)).status, 409)
  assert.equal((await post('claim.release', { ...binding, claimToken: basic.token })).status, 409)
  await app.contract.call('claim.release', { tabId: targetId, token: basic.token })
  assert.equal(await page.$eval('#email', input => input.value), '')
  assert.deepEqual(await app.contract.activeClaims(), [])
})

test('extension acquisition requires a queued job and its live application target', async t => {
  const { app, post, create, queue } = await fixture(t)
  const job = await create()
  const browser = await app.runner.getBrowser()
  const page = await browser.newPage()
  await page.goto(job.url)
  const binding = { jobId: job.id, tabId: '17', targetId: await chromeTargetId(page) }
  assert.equal((await post('claim.acquire', binding)).status, 409)
  await queue(job)
  assert.equal((await post('claim.acquire', { ...binding, targetId: 'missing' })).status, 409)
  assert.equal((await post('claim.acquire', { ...binding, tabId: '-1' })).status, 400)
  await page.goto(job.url + '/different-job')
  assert.equal((await post('claim.acquire', binding)).status, 409)
  assert.deepEqual((await app.contract.snapshot()).claims, [])
})

test('the installed client can claim an existing queued URL and release it into durable operator review', async t => {
  const { app, post, create, queue } = await fixture(t)
  const job = await create('/shared-client')
  await queue(job)
  const browser = await app.runner.getBrowser()
  const page = await browser.newPage()
  await page.goto(job.url)
  const binding = { jobUrl: job.url, tabId: '17', targetId: await chromeTargetId(page) }
  const acquired = await post('claim.acquire', binding)
  assert.equal(acquired.status, 200)
  const { result: lease } = await acquired.json()
  assert.equal(lease.jobId, job.id)
  const released = await post('claim.release', { jobId: job.id, tabId: '17', targetId: lease.tabId, claimToken: lease.token, review: 'prepared' })
  assert.equal(released.status, 200)
  assert.equal((await released.json()).result.status, 'review')
  const task = app.store.get(job.taskId)
  assert.equal(task.status, 'operator_filled')
  assert.equal(job.stage, 'Needs Review')
  assert.match(task.attention, /extension/i)
  assert.equal(Boolean(task.claimExpiredAt), false)
  await assert.rejects(app.store.update(task.id, { title: 'Bypass review' }), { status: 409 })
  assert.equal((await post('claim.acquire', binding)).status, 409)
  await app.funnel.recheck(job.id)
  assert.equal(job.stage, 'Needs Review')
  await app.contract.call('answer.put', { jobId: job.id, key: 'email', value: 'reviewed@example.test' })
  await app.funnel.update(job.id, { notes: 'Keep my operator review available' })
  assert.equal(job.stage, 'Needs Review')
  await assert.rejects(app.funnel.update(job.id, { url: job.url + '/replacement' }), { status: 409 })
  await assert.rejects(app.funnel.review(job.id), { status: 409 })
  await app.funnel.resolve(job.id, 'not_submitted')
  assert.equal(task.status, 'failed')
})

test('URL claim lookup cannot create jobs or claim an unqueued posting', async t => {
  const { app, post, create } = await fixture(t)
  const job = await create('/not-queued')
  const browser = await app.runner.getBrowser()
  const page = await browser.newPage()
  await page.goto(job.url)
  const binding = { jobUrl: job.url, tabId: '17', targetId: await chromeTargetId(page) }
  assert.equal((await post('claim.acquire', binding)).status, 409)
  assert.equal((await post('claim.acquire', { ...binding, jobUrl: job.url + '/unknown' })).status, 404)
  assert.equal(app.funnel.list().length, 1)
  assert.deepEqual((await app.contract.snapshot()).claims, [])
})

test('a queue change during tab lookup prevents extension admission', async t => {
  const { app, post, create, queue } = await fixture(t)
  const job = await create()
  await queue(job)
  const browser = await app.runner.getBrowser()
  const page = await browser.newPage()
  await page.goto(job.url)
  const targetId = await chromeTargetId(page)
  t.mock.method(app.runner, 'getBrowser', async () => {
    await app.funnel.setDriveHold(new URL(job.url).hostname, true)
    assert.equal(job.stage, 'Held')
    return browser
  })
  assert.equal((await post('claim.acquire', { jobId: job.id, tabId: '17', targetId })).status, 409)
  assert.deepEqual((await app.contract.snapshot()).claims, [])
})

test('native Chrome extension and CDP writer exclude one another across real tab handles', async t => {
  const extensionPath = await mkdtemp(join(tmpdir(), 'claim-client-extension-'))
  t.after(() => rm(extensionPath, { recursive: true, force: true }))
  await Promise.all([
    writeFile(join(extensionPath, 'manifest.json'), JSON.stringify({ manifest_version: 3, name: 'Claim contract fixture', version: '1.0.0',
      permissions: ['debugger', 'tabs'], host_permissions: ['http://127.0.0.1/*'] })),
    writeFile(join(extensionPath, 'client.html'), '<title>Claim contract fixture</title>'),
    writeFile(join(extensionPath, 'extension-claims.mjs'), await readFile(new URL('./extension-claims.mjs', import.meta.url)))
  ])
  const browser = await puppeteer.launch({ headless: true, pipe: true, enableExtensions: true,
    args: process.env.CI_NO_SANDBOX ? ['--no-sandbox'] : [] })
  t.after(() => browser.close().catch(() => {}))
  const extension = await browser.installExtension(extensionPath)
  assert.equal(extension.enabled, true)
  const { app, base, create, queue } = await fixture(t, { launch: async () => browser, extensionClaims: { extensionId: extension.id, token } })
  await app.runner.getBrowser()
  const job = await create()
  await queue(job)
  const posting = await browser.newPage()
  await posting.goto(job.url)
  const targetId = await chromeTargetId(posting)
  const clientPage = await browser.newPage()
  await clientPage.goto(`chrome-extension://${extension.id}/client.html`)
  const lease = await clientPage.evaluate(async ({ base, token, jobId, targetId }) => {
    const { createExtensionClaimClient } = await import('./extension-claims.mjs')
    const target = (await chrome.debugger.getTargets()).find(target => target.id === targetId)
    globalThis.claimClient = createExtensionClaimClient({ endpoint: `${base}/api/extension-claims`, token })
    globalThis.claimLease = await claimClient.acquire(jobId, target.tabId)
    return claimLease
  }, { base, token, jobId: job.id, targetId })
  assert.equal(lease.tabId, targetId)
  assert.notEqual(lease.clientTabId, targetId)
  assert.equal(lease.extensionClientId, extension.id)
  const basicInput = { tabId: targetId, jobId: job.id, host: new URL(job.url).hostname, writer: 'basic' }
  await assert.rejects(app.contract.call('claim.acquire', basicInput), { status: 409 })
  const otherPage = await browser.newPage()
  await otherPage.goto(job.url)
  const otherTargetId = await chromeTargetId(otherPage)
  const otherAttempt = await clientPage.evaluate(async ({ jobId, otherTargetId }) => {
    const target = (await chrome.debugger.getTargets()).find(target => target.id === otherTargetId)
    try { await claimClient.acquire(jobId, target.tabId); return 200 } catch (error) { return error.status }
  }, { jobId: job.id, otherTargetId })
  assert.equal(otherAttempt, 409)
  const renewed = await clientPage.evaluate(async () => claimLease = await claimClient.renew(claimLease))
  assert.equal(renewed.token, lease.token)
  assert.ok(renewed.expiresAt >= lease.expiresAt)
  await clientPage.evaluate(() => claimClient.release(claimLease))
  const basic = await app.contract.call('claim.acquire', basicInput)
  const conflict = await clientPage.evaluate(async jobId => {
    try { await claimClient.acquire(jobId, Number(claimLease.clientTabId)); return 200 } catch (error) { return error.status }
  }, job.id)
  assert.equal(conflict, 409)
  await app.contract.call('claim.release', { tabId: targetId, token: basic.token })
  const reacquired = await clientPage.evaluate(async jobId => claimLease = await claimClient.acquire(jobId, Number(claimLease.clientTabId)), job.id)
  assert.notEqual(reacquired.token, lease.token)
  await clientPage.evaluate(() => claimClient.release(claimLease))
  const raced = await Promise.allSettled([
    app.contract.call('claim.acquire', basicInput),
    clientPage.evaluate(async jobId => claimLease = await claimClient.acquire(jobId, Number(claimLease.clientTabId)), job.id)
  ])
  assert.equal(raced.filter(result => result.status === 'fulfilled').length, 1)
  assert.equal((await app.contract.activeClaims()).length, 1)
  if (raced[0].status === 'fulfilled') await app.contract.call('claim.release', { tabId: targetId, token: raced[0].value.token })
  else await clientPage.evaluate(() => claimClient.release(claimLease))
  assert.equal(await posting.$eval('#email', input => input.value), '')
  assert.equal(await otherPage.$eval('#email', input => input.value), '')
  assert.deepEqual(await app.contract.activeClaims(), [])
})

test('extension client rejects remote credential destinations and refuses redirects', async t => {
  const { createExtensionClaimClient } = await import('./extension-claims.mjs')
  assert.throws(() => createExtensionClaimClient({ endpoint: 'https://example.test/api/extension-claims', token }))
  assert.throws(() => createExtensionClaimClient({ endpoint: 'http://127.0.0.1/api/extension-claims?token=oops', token }))
  let redirectedRequests = 0
  const destination = createServer((request, response) => { redirectedRequests++; response.end('{}') })
  const destinationBase = await listen(destination)
  const redirect = createServer((request, response) => { response.writeHead(302, { Location: destinationBase }); response.end() })
  const redirectBase = await listen(redirect)
  t.after(async () => {
    for (const server of [redirect, destination]) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)) }
  })
  const client = createExtensionClaimClient({ endpoint: redirectBase + '/api/extension-claims', token,
    chromeApi: { debugger: { getTargets: async () => [{ tabId: 17, id: 'fixture-target', type: 'page' }] } } })
  await assert.rejects(client.acquire('fixture-job', 17), { status: 502 })
  assert.equal(redirectedRequests, 0)
})
