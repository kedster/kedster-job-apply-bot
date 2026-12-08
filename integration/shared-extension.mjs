import assert from 'node:assert/strict'
import { once } from 'node:events'
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import puppeteer from 'puppeteer'
import { createApp } from '../server.mjs'
import { chromeTargetId } from '../chrome.mjs'
import { migrateExtension } from '../deploy/migrate-extension.mjs'

const checkout = process.env.KEDSTER_MCP_CHECKOUT
const source = process.env.COVERLETTER_EXTENSION_SOURCE
if (!checkout || !source) throw new Error('Set KEDSTER_MCP_CHECKOUT and COVERLETTER_EXTENSION_SOURCE to the installed integration sources.')
const { createWorkstationServer } = await import(pathToFileURL(resolve(checkout, 'src/server.js')).href)
const workspace = await mkdtemp(join(tmpdir(), 'installed-shared-extension-'))
const extensionPath = join(workspace, 'extension')
const jobData = join(workspace, 'mcp-jobs')
const listen = async server => { server.listen(0, '127.0.0.1'); await once(server, 'listening'); return `http://127.0.0.1:${server.address().port}` }
let browser, mcp, app
const employer = createServer((request, response) => {
  response.setHeader('Content-Type', 'text/html')
  response.end('<form onsubmit="document.body.dataset.submitted=\'yes\';return false"><label>Email<input id="email" autocomplete="email" type="email" required></label><button>Submit</button></form>')
})
try {
  await mkdir(extensionPath)
  await mkdir(jobData)
  for (const name of ['kedster-job-apply.mjs', 'kedster-coverletterai.mjs']) await copyFile(join(source, name), join(extensionPath, name))
  await writeFile(join(extensionPath, 'manifest.json'), JSON.stringify({ manifest_version: 3, name: 'Installed shared-client acceptance', version: '1.0.0',
    permissions: ['activeTab', 'storage', 'scripting', 'tabs', 'notifications'], host_permissions: ['http://127.0.0.1/*'],
    action: { default_popup: 'popup.html' } }))
  await writeFile(join(extensionPath, 'client.html'), '<title>Installed shared-client acceptance</title>')
  await writeFile(join(extensionPath, 'popup.html'), '<title>Installed popup acceptance</title><button id="sendBtn">Draft</button><script type="module" src="kedster-coverletterai.mjs"></script>')
  await migrateExtension({ source: extensionPath, backupRoot: join(workspace, 'backups'), apply: true })
  await writeFile(join(jobData, 'answers.json'), JSON.stringify({ schema: 1, answers: { email: 'shared-acceptance@example.test' } }))
  browser = await puppeteer.launch({ headless: true, pipe: true, enableExtensions: true,
    args: process.env.CI_NO_SANDBOX ? ['--no-sandbox'] : [] })
  const extension = await browser.installExtension(extensionPath)
  mcp = await createWorkstationServer({ token: 'control-fixture-only', root: workspace,
    jobApply: { directory: jobData, extensionId: extension.id, basicToken: 'basic-fixture-only', fancyToken: 'reader-fixture-only' } })
  const mcpBase = await listen(mcp.httpServer)
  const employerBase = await listen(employer)
  const profilePath = join(workspace, 'profile.json')
  await writeFile(profilePath, JSON.stringify({ values: { email: 'shared-acceptance@example.test' } }))
  const claimToken = 'installed-client-shared-acceptance-only'
  app = await createApp({ dataFile: join(workspace, 'local', 'tasks.json'), profilePath, launch: async () => browser,
    extensionClaims: { extensionId: extension.id, token: claimToken }, checkLink: async () => ({ status: 'valid' }),
    discover: async () => ({ title: 'Shared client acceptance', questions: [{ key: 'email', selector: '#email', label: 'Email', type: 'email', required: true }] }) })
  const appBase = await listen(app.server)
  await app.runner.getBrowser()
  const job = await app.funnel.create({ url: employerBase + '/role' })
  await app.funnel.settled()
  assert.equal(job.stage, 'Ready')
  await app.contract.call('job.state', { id: job.id, state: 'Queued' }, { funnelDrive: true })
  const posting = await browser.newPage()
  await posting.goto(job.url)
  const targetId = await chromeTargetId(posting)
  const client = await browser.newPage()
  await client.goto(`chrome-extension://${extension.id}/client.html`)
  await client.evaluate(async ({ appBase, claimToken, mcpBase, targetId, url }) => {
    await chrome.storage.local.set({ workstationClaimConnection: { endpoint: appBase + '/api/extension-claims', token: claimToken } })
    await chrome.storage.local.set({ kedsterJobApplyConnection: { endpoint: mcpBase + '/mcp', token: 'basic-fixture-only', browserId: 'acceptance' } })
    const core = await import('./kedster-job-apply.mjs')
    const target = (await chrome.debugger.getTargets()).find(item => item.id === targetId)
    globalThis.fixtureTab = { id: 'acceptance:' + target.tabId, chromeId: target.tabId, url }
    globalThis.fixtureCore = core
    globalThis.fixtureMcp = core.createJobMcpClient({ endpoint: mcpBase + '/mcp', token: 'basic-fixture-only' })
    const interval = globalThis.setInterval
    globalThis.setInterval = (callback, delay, ...args) => interval(callback, delay === 30_000 ? 25 : delay, ...args)
    globalThis.fill = hold => core.fillJob(fixtureMcp, fixtureTab, async (answers, claim) => {
      globalThis.writerHolding = true
      if (hold) await new Promise(resolve => { globalThis.continueWriter = resolve })
      const [execution] = await chrome.scripting.executeScript({ target: { tabId: fixtureTab.chromeId }, func: core.fillContactFields,
        args: [fixtureTab.url, claim.expires_at, answers, true, { leaseToken: claim.id }] })
      if (!Array.isArray(execution?.result)) throw new Error('The real field writer did not run.')
      return execution.result
    })
  }, { appBase, claimToken, mcpBase, targetId, url: job.url })
  const basicInput = { tabId: targetId, jobId: job.id, host: new URL(job.url).hostname, writer: 'basic' }
  const basic = await app.contract.call('claim.acquire', basicInput)
  const rejected = await client.evaluate(async () => { try { await fill(false); return false } catch (error) { return error.status === 409 } })
  assert.equal(rejected, true)
  assert.equal(await posting.$eval('#email', node => node.value), '')
  await app.contract.call('claim.release', { tabId: targetId, token: basic.token })
  const filling = client.evaluate(() => fill(true))
  await client.waitForFunction(() => globalThis.writerHolding === true, { polling: 50 })
  await new Promise(resolve => setTimeout(resolve, 80))
  await assert.rejects(app.contract.call('claim.acquire', basicInput), { status: 409 })
  assert.equal((await app.contract.activeClaims())[0].writer, 'extension')
  await client.evaluate(() => continueWriter())
  const completed = await filling
  assert.deepEqual(completed.fields, ['email'])
  assert.equal(await posting.$eval('#email', node => node.value), 'shared-acceptance@example.test')
  assert.equal(await posting.$eval('body', node => node.dataset.submitted), undefined)
  assert.equal(app.store.get(job.taskId).status, 'operator_filled')
  assert.equal(job.stage, 'Needs Review')
  assert.deepEqual(await app.contract.activeClaims(), [])
  const journal = await Promise.all((await readdir(join(jobData, 'journal'))).filter(name => name.endsWith('.json'))
    .map(async name => JSON.parse(await readFile(join(jobData, 'journal', name), 'utf8'))))
  assert.equal(journal.some(entry => JSON.stringify(entry).includes('claim.acquire')), false, 'The actual client must not acquire from its old store')
  const popupJob = await app.funnel.create({ url: employerBase + '/popup-role' })
  await app.funnel.settled()
  await app.contract.call('job.state', { id: popupJob.id, state: 'Queued' }, { funnelDrive: true })
  await posting.goto(popupJob.url)
  await posting.bringToFront()
  await extension.triggerAction(posting)
  const popupTarget = await browser.waitForTarget(target => target.url() === `chrome-extension://${extension.id}/popup.html`, { timeout: 10_000 })
  const popup = await popupTarget.asPage()
  await popup.locator('[data-action=fill]').click()
  await popup.waitForFunction(() => document.querySelector('[role=status]')?.textContent.startsWith('Filled 1 field'), { timeout: 10_000 })
  assert.equal(await posting.$eval('#email', node => node.value), 'shared-acceptance@example.test')
  assert.equal(await posting.$eval('body', node => node.dataset.submitted), undefined)
  assert.equal(popupJob.stage, 'Needs Review')
  assert.deepEqual(await app.contract.activeClaims(), [])
  await popup.close()
  const interruptedJob = await app.funnel.create({ url: employerBase + '/interrupted-role' })
  await app.funnel.settled()
  await app.contract.call('job.state', { id: interruptedJob.id, state: 'Queued' }, { funnelDrive: true })
  await posting.goto(interruptedJob.url)
  await client.evaluate(url => {
    fixtureTab.url = url; writerHolding = false
    const call = fixtureMcp.call.bind(fixtureMcp)
    fixtureMcp.call = async (tool, ...args) => { globalThis.lastTool = tool; const result = await call(tool, ...args); globalThis.lastCompleted = tool; return result }
  }, interruptedJob.url)
  const call = app.contract.call.bind(app.contract)
  let failRenewal = false
  app.contract.call = async (tool, ...args) => {
    if (tool === 'claim.renew' && failRenewal) throw new Error('Acceptance fixture renewal outage')
    return call(tool, ...args)
  }
  const interrupted = client.evaluate(async () => { try { await fill(true); return null } catch (error) { return error.message } })
    .catch(error => 'Extension context failed: ' + error.message)
  await Promise.race([
    client.waitForFunction(() => writerHolding === true, { timeout: 10_000, polling: 50 }),
    interrupted.then(error => { throw new Error('The interrupted writer ended before its callback: ' + error) })
  ]).catch(async error => { throw new Error(error.message + '; ' + JSON.stringify(await client.evaluate(() => ({
    tool: globalThis.lastTool, completed: globalThis.lastCompleted, holding: globalThis.writerHolding
  }))) + '; claims: ' + (await app.contract.activeClaims()).length) })
  failRenewal = true
  assert.match(await interrupted, /renewal failed/i)
  await client.evaluate(() => continueWriter())
  await new Promise(resolve => setTimeout(resolve, 100))
  assert.equal(await posting.$eval('#email', node => node.value), '')
  assert.equal(interruptedJob.stage, 'Needs Review')
  assert.deepEqual(await app.contract.activeClaims(), [])
  app.contract.call = call
  const guardChecks = await client.evaluate(async () => {
    const results = []
    for (const permit of [
      { token: 'retired', active: false, expiresAt: Date.now() + 90_000 },
      { token: 'retired', active: true, expiresAt: Date.now() - 1 },
      { token: 'another-writer', active: true, expiresAt: Date.now() + 90_000 }
    ]) {
      await chrome.scripting.executeScript({ target: { tabId: fixtureTab.chromeId }, func: permit => { globalThis.__workstationWriterPermit = permit }, args: [permit] })
      const [result] = await chrome.scripting.executeScript({ target: { tabId: fixtureTab.chromeId }, func: fixtureCore.fillContactFields,
        args: [fixtureTab.url, new Date(Date.now() + 90_000).toISOString(), { email: 'must-not-write@example.test' }, true, { leaseToken: 'retired' }] })
      results.push(result.result)
    }
    return results
  })
  assert.deepEqual(guardChecks, [null, null, null])
  assert.equal(await posting.$eval('#email', node => node.value), '')
  const finalJournal = await Promise.all((await readdir(join(jobData, 'journal'))).filter(name => name.endsWith('.json'))
    .map(async name => JSON.parse(await readFile(join(jobData, 'journal', name), 'utf8'))))
  assert.equal(finalJournal.some(entry => JSON.stringify(entry).includes('claim.acquire')), false)
  console.log('PASS: actual installed client and native popup share claims in both orders, renew, cancel after renewal loss, reject expired/foreign permits, preserve manual submission, and hand off to review. Old claim store unused.')
} finally {
  await app?.close()
  await browser?.close().catch(() => {})
  await mcp?.close()
  employer.closeAllConnections()
  await new Promise(resolve => employer.close(resolve))
  await rm(workspace, { recursive: true, force: true })
}
