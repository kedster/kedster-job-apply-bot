import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import puppeteer from 'puppeteer'
import { stageCoverLetter } from '../deploy/managed-coverletter.mjs'

assert.ok(process.env.COVERLETTER_EXTENSION_SOURCE, 'Set COVERLETTER_EXTENSION_SOURCE to the local extension source.')
const temp = await mkdtemp(join(tmpdir(), 'coverletter-browser-'))
const managed = join(temp, 'managed')
const writes = []
const calls = []
let postingUrl
let failDraft = true
const fixture = createServer(async (req, res) => {
  if (req.method === 'GET') {
    res.setHeader('Content-Type', 'text/html')
    return res.end('<title>Fixture job</title><h1>Fixture job</h1><form onsubmit="document.body.dataset.submitted=1;return false"><button>Submit</button></form>')
  }
  let body = ''
  for await (const chunk of req) body += chunk
  const rpc = JSON.parse(body)
  if (rpc.method === 'notifications/initialized') { res.writeHead(202); return res.end() }
  const job = { id: 'fixture-job', url: postingUrl, title: 'Fixture job', state: 'captured' }
  const { name, arguments: args } = rpc.params ?? {}
  let result
  if (rpc.method === 'initialize') result = { protocolVersion: '2025-11-25', capabilities: {}, serverInfo: { name: 'fixture', version: '1' } }
  else {
    calls.push(name)
    const replies = {
      'job.create': { job, dedupe: false },
      'job.get': args?.recent ? { jobs: [job], total: 1 } : { ...job, context: { profileConnected: true, description: 'Fixture description' } },
      'trace.open': { id: 'fixture-trace' }, 'trace.append': {}, 'trace.close': {},
      'file.list': { files: writes }, 'file.get': { content_base64: '' }, 'file.put': {},
      'notify': { message: args?.message },
      'draft.prepare': args?.start ? (failDraft ? { status: 'failed', files: [], message: 'Fixture writer is unavailable' } : { status: 'ready', files: [{ id: 'fixture-letter', kind: 'cover_letter', name: 'fixture-letter.docx' }] }) : { status: 'idle', files: [] }
    }
    if (!(name in replies)) throw new Error('Unexpected tool: ' + name)
    if (name === 'file.put') writes.push({ id: String(writes.length), name: args.name, kind: args.kind })
    result = { structuredContent: { schema: 1, ...replies[name] } }
  }
  res.setHeader('Content-Type', 'application/json')
  res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result }))
})
let browser
try {
  await stageCoverLetter({ source: resolve(process.env.COVERLETTER_EXTENSION_SOURCE), managed })
  fixture.listen(0, '127.0.0.1'); await once(fixture, 'listening')
  const base = 'http://127.0.0.1:' + fixture.address().port
  postingUrl = base + '/job-fixture'
  browser = await puppeteer.launch({ headless: true, pipe: true, enableExtensions: true })
  const extension = await browser.installExtension(join(managed, 'extension'))
  const configuration = await browser.newPage()
  await configuration.goto('chrome-extension://' + extension.id + '/popup.html')
  await configuration.evaluate(endpoint => chrome.storage.local.set({
    kedsterJobApplyConnection: { endpoint, browserId: 'fixture-browser' }
  }), base + '/mcp')
  await configuration.close()
  const posting = await browser.newPage()
  await posting.goto(postingUrl)
  await posting.bringToFront()
  await extension.triggerAction(posting)
  const target = await browser.waitForTarget(target => target.url() === 'chrome-extension://' + extension.id + '/popup.html', { timeout: 10_000 })
  const popup = await target.asPage()
  await popup.locator('[data-action=prepare]').click()
  await popup.waitForFunction(() => document.querySelector('[role=status]')?.textContent === 'Fixture writer is unavailable', { timeout: 10_000 })
  failDraft = false
  await popup.locator('[data-action=prepare-saved]').click()
  await popup.waitForFunction(() => document.querySelector('[data-draft-files]')?.textContent.includes('fixture-letter.docx'), { timeout: 10_000 })
  assert.ok(calls.includes('job.create') && calls.includes('draft.prepare'))
  assert.equal(await posting.$eval('body', node => node.dataset.submitted), undefined)
  console.log('PASS: managed Chrome popup captures fixture jobs, uses the Kedster draft path, shows actual draft failure and successful retry, and does not submit.')
} finally {
  await browser?.close()
  fixture.closeAllConnections()
  if (fixture.listening) await new Promise(done => fixture.close(done))
  await rm(temp, { recursive: true, force: true })
}
