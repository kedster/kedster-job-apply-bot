import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import puppeteer from 'puppeteer'
import { createApp } from './server.mjs'
import { chromeTargetId } from './chrome.mjs'

const scenarios = JSON.parse(await readFile(new URL('./integration/fixtures/g3-scenarios.json', import.meta.url), 'utf8'))
assert.ok(Array.isArray(scenarios) && scenarios.length, 'G3 scenarios must be a nonempty array')
for (const scenario of scenarios) {
  assert.match(scenario.id, /^[a-z0-9-]+$/)
  assert.match(scenario.reference, /^[a-zA-Z0-9-]{1,80}$/)
  assert.ok(['redirect', 'inline', 'popup', 'spa'].includes(scenario.mode))
  assert.equal(typeof scenario.restartBeforeConfirm, 'boolean')
  assert.ok(typeof scenario.receipt === 'string' && scenario.receipt.length > 0 && scenario.receipt.length <= 2000)
}
const until = async (check, message) => {
  const end = Date.now() + 20_000
  while (Date.now() < end) { if (await check()) return; await new Promise(done => setTimeout(done, 50)) }
  throw new Error(message)
}

for (const scenario of scenarios) test(`G3 manual fallback: ${scenario.id}`, { timeout: 45_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'g3-confirmation-'))
  const artifactDir = process.env.G3_ARTIFACT_DIR && resolve(process.env.G3_ARTIFACT_DIR)
  if (artifactDir) await mkdir(artifactDir, { recursive: true })
  let submissions = 0, app, ui, application
  const browser = await puppeteer.launch({ headless: true, args: process.env.CI_NO_SANDBOX ? ['--no-sandbox'] : [] })
  const employer = createServer(async (request, response) => {
    response.setHeader('Content-Type', 'text/html; charset=utf-8')
    if (request.method === 'POST') {
      for await (const _chunk of request) { /* Consume the fictional form. */ }
      submissions++
      if (scenario.mode === 'redirect') { response.writeHead(303, { Location: '/receipt/' + scenario.reference }); return response.end() }
      return response.end(`<main><h1 id="receipt">${scenario.receipt}</h1></main>`)
    }
    if (request.url.startsWith('/receipt/')) return response.end(`<main><h1 id="receipt">${scenario.receipt}</h1></main>`)
    response.end('<main><h1>G3 Fixture Engineer</h1><form method="post"'+(scenario.mode==='popup'?' target="_blank"':'')+'><label>Email<input id="email" name="email" type="email" required></label><button id="send" type="submit">Submit application</button></form></main>'+
      (scenario.mode==='spa'?'<script>document.querySelector("form").onsubmit=async event=>{event.preventDefault();await fetch("/submit",{method:"POST",body:new FormData(event.target)});setTimeout(()=>{document.body.innerHTML='+JSON.stringify('<main><h1 id="receipt">'+scenario.receipt+'</h1></main>')+'},300)}</script>':''))
  })
  employer.listen(0, '127.0.0.1'); await once(employer, 'listening')
  t.after(async () => {
    await ui?.close().catch(() => {})
    await app?.close()
    await browser.close()
    employer.closeAllConnections(); await new Promise(done => employer.close(done))
    await rm(dir, { recursive: true, force: true })
  })
  const posting = `http://127.0.0.1:${employer.address().port}/job`
  await writeFile(join(dir, 'profile.json'), JSON.stringify({ values: { email: 'g3-fixture@example.test' } }))
  await writeFile(join(dir, 'workstation-ops.json'), JSON.stringify({ schema: 1, events: [], hosts: {
    '127.0.0.1': { tier: 1, cleanStreak: 0, failureStreak: 0, strikes: 0, held: false, reason: null, lastEventAt: null }
  } }))
  const start = async () => {
    app = await createApp({ dataFile: join(dir, 'tasks.json'), profilePath: join(dir, 'profile.json'), fieldDelay: 0,
      launch: () => puppeteer.connect({ browserWSEndpoint: browser.wsEndpoint(), defaultViewport: null }),
      checkLink: async () => ({ status: 'valid' }), discover: async () => ({ description: 'Local G3 fixture role.',
        questions: [{ key: 'email', label: 'Email', selector: '#email', type: 'text', profileKey: 'email', required: true }] }) })
    app.runner.ownsBrowser = false
    app.server.listen(0, '127.0.0.1'); await once(app.server, 'listening')
    ui = await browser.newPage(); ui.setDefaultTimeout(8_000); await ui.setViewport({ width: 1440, height: 1000 })
    return `http://127.0.0.1:${app.server.address().port}`
  }
  let base = await start()
  const call = async (path, body) => {
    const response = await fetch(base + path, { method: body ? 'POST' : 'GET', headers: body ? { 'Content-Type': 'application/json' } : {}, body: body && JSON.stringify(body) })
    return { status: response.status, body: await response.json() }
  }
  const job = await app.funnel.create({ url: posting, title: 'G3 Fixture Engineer', company: 'Fictional employer' })
  await app.funnel.settled(); assert.equal(job.stage, 'Ready')
  assert.equal((await call('/api/funnel/queue', { ids: [job.id] })).status, 200)
  await ui.goto(base + '/funnel#/job/' + job.id)
  await ui.locator('[data-action="drive"]:not([disabled])').click()
  await until(() => {
    const task = job.taskId && app.store.get(job.taskId)
    if (task && ['failed', 'awaiting_approval'].includes(task.status)) throw new Error(JSON.stringify({ task, logs: app.runner.logs }))
    return task?.prepared && task.status === 'done'
  }, 'Drive did not finish preparing the fixture')
  const taskId = job.taskId
  application = app.runner.taskPage(taskId)
  const targetId = await chromeTargetId(application)
  assert.equal(submissions, 0)
  await application.bringToFront()
  if (scenario.mode==='popup') {
    const popup = once(application, 'popup')
    await application.click('#send')
    ;[application] = await popup
  } else if (scenario.mode==='spa') await application.click('#send')
  else await Promise.all([application.waitForNavigation(), application.click('#send')])
  await application.waitForSelector('#receipt')
  assert.equal(await application.$eval('#receipt', node => node.textContent), scenario.receipt)
  const receiptUrl = application.url()
  // Allow the prepared-tab observer to check the opaque receipt at least once.
  await new Promise(done => setTimeout(done, 1200))
  assert.equal(app.store.get(taskId).confirmed, false)
  assert.equal(app.funnel.get(job.id).stage, 'Needs Review')
  assert.equal(submissions, 1)
  if (artifactDir) await application.screenshot({ path: join(artifactDir, scenario.id + '-receipt.png'), fullPage: true })
  if (scenario.restartBeforeConfirm) {
    await ui.close(); await app.close(); app = null
    base = await start()
    await ui.goto(base + '/funnel#/job/' + job.id)
    await ui.locator('[data-action="review-tab"]').click()
    await until(() => Boolean(app.runner.taskPage(taskId)), 'Original receipt tab was not restored')
    application = app.runner.taskPage(taskId)
    assert.equal(await chromeTargetId(application), targetId)
    assert.equal(application.url(), receiptUrl)
  }
  await ui.goto(base + '/funnel#/job/' + job.id); await ui.bringToFront()
  await ui.waitForSelector('[data-action="confirm-submission"]')
  await ui.locator('[data-action="confirm-submission"]').click()
  await ui.waitForSelector('[data-form="confirm-submission"]')
  await ui.locator('[data-form="confirm-submission"] button[type="submit"]').click()
  assert.equal(app.funnel.get(job.id).stage, 'Needs Review', 'Blank or unattested confirmation must not change state')
  await ui.locator('[data-form="confirm-submission"] textarea[name="note"]').fill(scenario.receipt)
  await ui.locator('[data-form="confirm-submission"] input[name="url"]').fill(receiptUrl)
  await ui.locator('[data-form="confirm-submission"] input[name="confirmed"]').click()
  await Promise.all([
    ui.waitForResponse(response => response.url().endsWith('/resolve')),
    ui.locator('[data-form="confirm-submission"] button[type="submit"]').click()
  ])
  await until(() => app.funnel.get(job.id).stage === 'Submitted', 'Manual confirmation did not update the Funnel')
  const submitted = app.funnel.get(job.id)
  const confirmation = submitted.manualConfirmation
  assert.equal(confirmation.note, scenario.receipt)
  assert.equal(confirmation.url, receiptUrl)
  assert.equal(confirmation.evidenceProvided, true)
  assert.ok(confirmation.id)
  assert.equal(app.store.get(taskId).confirmed, true)
  assert.equal(app.store.get(taskId).submitAttempted, true)
  const submittedAt = submitted.submittedAt
  const exported = await fetch(`${base}/api/funnel/jobs/${job.id}/confirmation`)
  assert.equal(exported.status, 200)
  assert.match(exported.headers.get('content-disposition'), /attachment/)
  assert.equal((await exported.json()).manualConfirmation.id, confirmation.id)
  await ui.waitForSelector(`a[href="${base}/api/funnel/jobs/${job.id}/confirmation"]`)
  const repeated = await call(`/api/funnel/jobs/${job.id}/resolve`, { outcome: 'submitted' })
  assert.equal(repeated.status, 200)
  assert.equal(repeated.body.submittedAt, submittedAt)
  assert.equal(repeated.body.manualConfirmation.id, confirmation.id)
  assert.equal(submissions, 1)
  assert.equal((await call('/api/funnel/retry', { ids: [job.id] })).status, 409)
  assert.equal((await call(`/api/funnel/jobs/${job.id}/resolve`, { outcome: 'not_submitted' })).status, 409)
  if (artifactDir) {
    await ui.goto(base + '/funnel#/job/' + job.id); await ui.bringToFront()
    await ui.screenshot({ path: join(artifactDir, scenario.id + '-submitted.png'), fullPage: true })
    await writeFile(join(artifactDir, scenario.id + '.json'), JSON.stringify({ fixture: true, scenario, jobId: job.id,
      taskId, targetId, receiptUrl, confirmation, submittedAt, submissions }, null, 2))
  }
  await ui.close(); await app.close(); app = null
  base = await start()
  const persisted = app.funnel.get(job.id)
  assert.equal(persisted.stage, 'Submitted')
  assert.equal(persisted.submittedAt, submittedAt)
  assert.equal(persisted.manualConfirmation.id, confirmation.id)
  assert.equal(persisted.manualResolutions.length, 1)
  assert.equal(submissions, 1)
})

test('G3 rejects invalid evidence, a missing task and an active writer before recording an outcome', async t => {
  const app = await createApp()
  app.server.listen(0, '127.0.0.1'); await once(app.server, 'listening')
  t.after(() => app.close())
  const base = `http://127.0.0.1:${app.server.address().port}`
  let index = 0
  const prepare = async () => {
    const job = await app.funnel.create({ url: `https://jobs.example/g3-${++index}` }, { review: false })
    const task = await app.store.create({ url: job.url, actions: [] })
    job.taskId = task.id
    await app.store.setStatus(task, 'done', { prepared: true })
    assert.equal(job.stage, 'Needs Review')
    return { job, task }
  }
  const confirm = (id, evidence) => fetch(`${base}/api/funnel/jobs/${id}/resolve`, { method: 'POST',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ outcome: 'submitted', evidence }) })
  for (const evidence of [
    { confirmed: false, note: 'Receipt shown' },
    { confirmed: true, note: '   ' },
    { confirmed: true, note: 'Receipt shown', url: 'https://user:password@jobs.example/receipt' },
    { confirmed: true, note: 'Receipt shown', url: 'javascript:alert(1)' }
  ]) {
    const { job, task } = await prepare()
    assert.equal((await confirm(job.id, evidence)).status, 400)
    assert.equal(job.stage, 'Needs Review')
    assert.equal(task.confirmed, false)
  }
  const missing = await prepare()
  app.store.tasks = app.store.tasks.filter(task => task.id !== missing.task.id)
  assert.equal((await confirm(missing.job.id, { confirmed: true, note: 'Receipt shown' })).status, 409)
  const { job, task } = await prepare()
  const claim = await app.contract.call('claim.acquire', { jobId: job.id, tabId: 'fixture-tab', host: 'jobs.example', writer: 'basic' })
  assert.equal((await confirm(job.id, { confirmed: true, note: 'Receipt shown' })).status, 409)
  assert.equal(task.confirmed, false)
  await app.contract.call('claim.release', { tabId: claim.tabId, token: claim.token })
  assert.equal((await confirm(job.id, { confirmed: true, note: 'Receipt shown' })).status, 200)
  assert.equal(job.manualResolutions.length, 1)
  const legacy = await prepare()
  assert.equal((await confirm(legacy.job.id)).status, 200)
  assert.equal(legacy.job.manualConfirmation.evidenceProvided, false)
  assert.equal(legacy.job.manualConfirmation.note, null)
  const rejected = await prepare()
  await app.funnel.resolve(rejected.job.id, 'not_submitted', { confirmed: true, note: 'The employer still showed validation errors.' })
  assert.equal(rejected.job.stage, 'Failed')
  assert.equal(rejected.task.status, 'failed')
  assert.equal(rejected.task.submitAttempted, false)
  assert.equal(rejected.job.manualResolutions[0].outcome, 'not_submitted')
  await app.store.touch(rejected.task)
  assert.equal(rejected.job.stage, 'Failed')
})

for (const outcome of ['submitted', 'not_submitted']) for (const survivingStore of ['task', 'funnel']) test(`G3 recovers ${outcome} evidence when only the ${survivingStore} store committed`, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'g3-recovery-'))
  const options = { dataFile: join(dir, 'tasks.json'), manualSearchSession: true }
  let app = await createApp(options)
  t.after(async () => { await app.close(); await rm(dir, { recursive: true, force: true }) })
  const job = await app.funnel.create({ url: 'https://jobs.example/recovery' }, { review: false })
  const task = await app.store.create({ url: job.url, actions: [] })
  job.taskId = task.id
  await app.store.setStatus(task, 'done', { prepared: true })
  await app.funnel.save()
  const oldFunnel = await readFile(join(dir, 'funnel.json'), 'utf8')
  const oldTasks = await readFile(options.dataFile, 'utf8')
  await app.funnel.resolve(job.id, outcome, { confirmed: true, note: 'Employer portal outcome checked for RECOVERY-1.' })
  const id = job.manualResolutions.at(-1).id
  const submittedAt = job.submittedAt
  await app.close()
  await writeFile(survivingStore === 'task' ? join(dir, 'funnel.json') : options.dataFile, survivingStore === 'task' ? oldFunnel : oldTasks)
  app = await createApp(options)
  const recovered = app.funnel.get(job.id)
  const recoveredTask = app.store.get(task.id)
  assert.equal(recovered.stage, outcome === 'submitted' ? 'Submitted' : 'Failed')
  if (outcome === 'submitted') assert.equal(recovered.manualConfirmation?.id, id)
  assert.equal(recovered.manualResolutions.length, 1)
  assert.equal(recovered.submittedAt, submittedAt)
  assert.equal(recoveredTask.confirmed, outcome === 'submitted')
  assert.equal(recoveredTask.submitAttempted, outcome === 'submitted')
  assert.equal(recoveredTask.manualResolution?.id, id)
  if (outcome === 'submitted') await app.funnel.resolve(job.id, 'submitted')
  else await assert.rejects(app.funnel.resolve(job.id, 'not_submitted'), { status: 409 })
  assert.equal(recovered.manualResolutions.length, 1)
  if (outcome === 'not_submitted') {
    const oldResolvedFunnel = await readFile(join(dir, 'funnel.json'), 'utf8')
    await app.store.update(task.id, { actions: [{ type: 'open' }] })
    await app.store.setStatus(recoveredTask, 'done', { prepared: true })
    await app.close()
    await writeFile(join(dir, 'funnel.json'), oldResolvedFunnel)
    app = await createApp(options)
    assert.equal(app.funnel.get(job.id).stage, 'Needs Review', 'A prior negative outcome must not overwrite a newer preparation')
    assert.equal(app.store.get(task.id).prepared, true)
  }
})
