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

const listen = async server => {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return `http://127.0.0.1:${server.address().port}`
}

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'shared-writer-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const extensionPath = join(dir, 'extension')
  const { mkdir } = await import('node:fs/promises')
  await mkdir(extensionPath)
  for (const name of ['extension-claims.mjs', 'extension-runtime.mjs']) {
    await writeFile(join(extensionPath, name), await readFile(new URL(name, import.meta.url)))
  }
  await writeFile(join(extensionPath, 'manifest.json'), JSON.stringify({ manifest_version: 3, name: 'Shared writer fixture', version: '1.0.0',
    permissions: ['debugger', 'tabs', 'scripting', 'storage'], host_permissions: ['http://127.0.0.1/*'] }))
  await writeFile(join(extensionPath, 'client.html'), '<title>Shared writer</title>')
  const browser = await puppeteer.launch({ headless: true, pipe: true, enableExtensions: true,
    args: process.env.CI_NO_SANDBOX ? ['--no-sandbox'] : [] })
  t.after(() => browser.close().catch(() => {}))
  const extension = await browser.installExtension(extensionPath)
  const employer = createServer((request, response) => {
    response.setHeader('Content-Type', 'text/html')
    response.end('<label>Email<input id="email" type="email" required></label>')
  })
  const employerBase = await listen(employer)
  t.after(async () => { employer.closeAllConnections(); await new Promise(resolve => employer.close(resolve)) })
  const profilePath = join(dir, 'profile.json')
  await writeFile(profilePath, JSON.stringify({ values: { email: 'candidate@example.test' } }))
  const token = 'isolated-shared-writer-fixture-credential'
  const app = await createApp({ dataFile: join(dir, 'tasks.json'), profilePath, launch: async () => browser,
    extensionClaims: { extensionId: extension.id, token }, checkLink: async () => ({ status: 'valid' }),
    discover: async () => ({ title: 'Local role', questions: [{ key: 'email', label: 'Email', selector: '#email', type: 'text', required: true }] }) })
  const base = await listen(app.server)
  t.after(() => app.close())
  await app.runner.getBrowser()
  const job = await app.funnel.create({ url: employerBase + '/role' })
  await app.funnel.settled()
  await app.contract.call('job.state', { id: job.id, state: 'Queued' }, { funnelDrive: true })
  const posting = await browser.newPage()
  await posting.goto(job.url)
  const targetId = await chromeTargetId(posting)
  const client = await browser.newPage()
  await client.goto(`chrome-extension://${extension.id}/client.html`)
  await client.evaluate(async ({ base, token, targetId, url }) => {
    await chrome.storage.local.set({ workstationClaimConnection: { endpoint: base + '/api/extension-claims', token } })
    const target = (await chrome.debugger.getTargets()).find(target => target.id === targetId)
    globalThis.fixtureTab = { id: 'browser:' + target.tabId, chromeId: target.tabId, url }
    const interval = globalThis.setInterval
    globalThis.setInterval = (callback, delay, ...args) => interval(callback, delay === 30_000 ? 25 : delay, ...args)
  }, { base, token, targetId, url: job.url })
  const run = options => client.evaluate(async options => {
    const { withSharedTabClaim } = await import('./extension-runtime.mjs')
    const mcp = { call: async tool => {
      if (tool === 'job.get') return { state: 'captured' }
      throw new Error('The shared writer must not call a separate claim store: ' + tool)
    } }
    let chromeApi = chrome
    if (options.cancelFails) chromeApi = { ...chrome, scripting: { executeScript: async request => {
      if (request.args?.[0]?.active === false) throw new Error('Cancellation transport disconnected')
      return chrome.scripting.executeScript(request)
    } } }
    try {
      const written = await withSharedTabClaim(mcp, fixtureTab, { id: 'remote-job', state: 'captured' }, async claim => {
        const [result] = await chrome.scripting.executeScript({ target: { tabId: fixtureTab.chromeId }, args: [claim.id, options.delay],
          func: async (token, delay) => {
            await new Promise(resolve => setTimeout(resolve, delay))
            const permit = globalThis.__workstationWriterPermit
            if (!permit?.active || permit.token !== token || Date.now() >= permit.expiresAt) return false
            document.querySelector('#email').value = 'shared-writer@example.test'
            return true
          } })
        return result.result
      }, { chromeApi })
      return { written }
    } catch (error) { return { error: error.message } }
  }, options)
  return { app, job, posting, client, run }
}

test('the extension runtime renews shared ownership, fills once and parks the job for operator review', async t => {
  const { app, job, posting, run } = await fixture(t)
  const result = await run({ delay: 120 })
  assert.equal(result.written, true)
  assert.equal(await posting.$eval('#email', node => node.value), 'shared-writer@example.test')
  assert.equal(app.store.get(job.taskId).status, 'operator_filled')
  assert.equal(job.stage, 'Needs Review')
  assert.ok((await app.contract.snapshot()).claims.filter(claim => claim.status === 'active').length > 1)
  assert.deepEqual(await app.contract.activeClaims(), [])
})

test('renewal loss cancels the isolated writer before a delayed field write', async t => {
  const { app, job, posting, run } = await fixture(t)
  const call = app.contract.call.bind(app.contract)
  t.mock.method(app.contract, 'call', (tool, ...args) => {
    if (tool === 'claim.renew') throw new Error('Temporary renewal outage')
    return call(tool, ...args)
  })
  const result = await run({ delay: 180 })
  assert.match(result.error, /renew|writer|claim/i)
  await new Promise(resolve => setTimeout(resolve, 220))
  assert.equal(await posting.$eval('#email', node => node.value), '')
  assert.equal(app.store.get(job.taskId).status, 'operator_filled')
  assert.deepEqual(await app.contract.activeClaims(), [])
})

test('a failed cancellation retains the lease until expiry rather than admitting a second writer', async t => {
  const { app, job, posting, run } = await fixture(t)
  let time = Date.now()
  app.contract.now = () => time
  const call = app.contract.call.bind(app.contract)
  t.mock.method(app.contract, 'call', async (tool, ...args) => {
    if (tool === 'claim.renew') throw new Error('Temporary renewal outage')
    const value = await call(tool, ...args)
    return tool === 'claim.acquire' ? { ...value, expiresAt: Date.now() + 150 } : value
  })
  const result = await run({ delay: 250, cancelFails: true })
  assert.match(result.error, /renew|writer|claim/i)
  assert.equal((await app.contract.activeClaims()).length, 1)
  await new Promise(resolve => setTimeout(resolve, 300))
  assert.equal(await posting.$eval('#email', node => node.value), '')
  time += 90_001
  await app.contract.reapExpiredClaims()
  assert.equal(app.store.get(job.taskId).status, 'operator_filled')
  assert.deepEqual(await app.contract.activeClaims(), [])
})
