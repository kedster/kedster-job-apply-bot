import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { parseEnv } from 'node:util'
import { createApp } from '../server.mjs'
import { chromeTargetId, connectChrome } from '../chrome.mjs'

const args = process.argv.slice(2)
const source = args[args.indexOf('--source') + 1]
if (!args.includes('--source') || !source) throw new Error('Use --source <installed extension folder>. Add --pair to save the production connection after verification.')
const config = parseEnv(await readFile(resolve('.env'), 'utf8'))
const workspace = await mkdtemp(join(tmpdir(), 'deployed-shared-writer-'))
const listen = async server => { server.listen(0, '127.0.0.1'); await once(server, 'listening'); return `http://127.0.0.1:${server.address().port}` }
let browser, app, posting, client, originalConnection, verified = false
let connectionCaptured = false, temporaryConnectionAttempted = false
const employer = createServer((request, response) => {
  response.setHeader('Content-Type', 'text/html')
  response.end('<label>Email<input id="email" type="email" autocomplete="email" required></label>')
})
try {
  const port = Number(config.PORT ?? 3002)
  const production = await fetch(`http://127.0.0.1:${port}/api/state`).then(response => response.json())
  const board = await fetch(`http://127.0.0.1:${port}/api/funnel`).then(response => response.json())
  if (production.runner.running || production.runner.awaitingApproval || production.runner.queued.length || board.claims?.length ||
      production.tasks.some(task => ['running', 'queued', 'awaiting_approval'].includes(task.status))) {
    throw new Error('Finish active Workstation jobs before verifying the deployed extension.')
  }
  browser = await connectChrome()
  const installed = (await browser.extensions()).get(config.WORKSTATION_CLAIM_EXTENSION_ID)
  const extension = installed?.enabled ? installed : await browser.installExtension(resolve(source))
  assert.equal(extension.id, config.WORKSTATION_CLAIM_EXTENSION_ID, 'The installed extension must match the pinned gateway identity')
  assert.equal(extension.enabled, true)
  const employerBase = await listen(employer)
  const profilePath = join(workspace, 'profile.json')
  await writeFile(profilePath, JSON.stringify({ values: { email: 'deployment-check@example.test' } }))
  const token = 'temporary-deployment-acceptance-only-token'
  app = await createApp({ dataFile: join(workspace, 'tasks.json'), profilePath,
    extensionClaims: { extensionId: extension.id, token }, checkLink: async () => ({ status: 'valid' }),
    discover: async () => ({ title: 'Deployment fixture', questions: [{ key: 'email', label: 'Email', selector: '#email', type: 'email', required: true }] }) })
  const base = await listen(app.server)
  const job = await app.funnel.create({ url: employerBase + '/role' })
  await app.funnel.settled()
  await app.contract.call('job.state', { id: job.id, state: 'Queued' }, { funnelDrive: true })
  posting = await browser.newPage()
  await posting.goto(job.url)
  const targetId = await chromeTargetId(posting)
  client = await browser.newPage()
  await client.goto(`chrome-extension://${extension.id}/popup.html`)
  originalConnection = await client.evaluate(async () => (await chrome.storage.local.get('workstationClaimConnection')).workstationClaimConnection ?? null)
  connectionCaptured = true
  temporaryConnectionAttempted = true
  await client.evaluate(async ({ base, token, targetId, url }) => {
    await chrome.storage.local.set({ workstationClaimConnection: { endpoint: base + '/api/extension-claims', token } })
    const core = await import('./kedster-job-apply.mjs')
    const { withSharedTabClaim } = await import('./extension-runtime.mjs')
    const target = (await chrome.debugger.getTargets()).find(item => item.id === targetId)
    const tab = { id: 'deployed:' + target.tabId, chromeId: target.tabId, url }
    globalThis.deploymentFill = hold => withSharedTabClaim({ call: async () => ({ state: 'captured' }) }, tab, { id: 'fixture', state: 'captured' }, async claim => {
      globalThis.deploymentHolding = true
      if (hold) await new Promise(resolve => { globalThis.deploymentContinue = resolve })
      const [execution] = await chrome.scripting.executeScript({ target: { tabId: tab.chromeId }, func: core.fillContactFields,
        args: [url, claim.expires_at, { email: 'deployment-check@example.test' }, true, { leaseToken: claim.id }] })
      return execution.result
    })
  }, { base, token, targetId, url: job.url })
  const basicInput = { jobId: job.id, tabId: targetId, host: new URL(job.url).hostname, writer: 'basic' }
  const basic = await app.contract.call('claim.acquire', basicInput)
  assert.equal(await client.evaluate(async () => { try { await deploymentFill(false); return false } catch (error) { return error.status === 409 } }), true)
  assert.equal(await posting.$eval('#email', node => node.value), '')
  await app.contract.call('claim.release', { tabId: targetId, token: basic.token })
  const filling = client.evaluate(() => deploymentFill(true))
  filling.catch(() => {})
  await client.waitForFunction(() => globalThis.deploymentHolding === true, { polling: 50, timeout: 10_000 })
  await assert.rejects(app.contract.call('claim.acquire', basicInput), { status: 409 })
  await client.evaluate(() => deploymentContinue())
  assert.equal((await filling)[0].ok, true)
  assert.equal(await posting.$eval('#email', node => node.value), 'deployment-check@example.test')
  assert.equal(job.stage, 'Needs Review')
  assert.deepEqual(await app.contract.activeClaims(), [])
  if (args.includes('--pair')) {
    assert.ok(config.WORKSTATION_CLAIM_TOKEN?.length >= 32, 'Production needs its separate claim credential')
    const paired = await client.evaluate(async connection => {
      await chrome.storage.local.set({ workstationClaimConnection: connection })
      const stored = (await chrome.storage.local.get('workstationClaimConnection')).workstationClaimConnection
      return stored.endpoint === connection.endpoint && stored.token === connection.token
    }, { endpoint: `http://127.0.0.1:${Number(config.PORT ?? 3002)}/api/extension-claims`, token: config.WORKSTATION_CLAIM_TOKEN })
    assert.equal(paired, true, 'The installed client must persist its production connection')
    const productionStatus = await client.evaluate(async ({ endpoint, token, url }) => {
      const { createExtensionClaimClient } = await import('./extension-claims.mjs')
      const target = (await chrome.debugger.getTargets()).find(item => item.url === url && item.type === 'page')
      try { await createExtensionClaimClient({ endpoint, token }).acquireForUrl(url, target.tabId); return 200 }
      catch (error) { return error.status }
    }, { endpoint: `http://127.0.0.1:${port}/api/extension-claims`, token: config.WORKSTATION_CLAIM_TOKEN, url: job.url })
    assert.equal(productionStatus, 404, 'The production gateway must authenticate the client and refuse an unknown fixture job')
  }
  verified = true
  console.log(JSON.stringify({ status: 'passed', extensionId: extension.id, browser: 'dedicated workstation Chrome',
    opposingWritersRejected: true, originalEmployerRecordsChanged: false, productionPairing: args.includes('--pair') }, null, 2))
} finally {
  if (client && !client.isClosed()) {
    if (connectionCaptured && temporaryConnectionAttempted && !(verified && args.includes('--pair'))) {
      await client.evaluate(async original => {
        if (original) await chrome.storage.local.set({ workstationClaimConnection: original })
        else await chrome.storage.local.remove('workstationClaimConnection')
      }, originalConnection).catch(() => {})
    }
    await client.close().catch(() => {})
  }
  await posting?.close().catch(() => {})
  await app?.close()
  await browser?.disconnect()
  employer.closeAllConnections()
  await new Promise(resolve => employer.close(resolve))
  await rm(workspace, { recursive: true, force: true })
}
