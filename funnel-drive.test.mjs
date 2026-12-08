import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import puppeteer from 'puppeteer'
import { Funnel } from './funnel.mjs'
import { inspectPage } from './page-inventory.mjs'
import { Runner } from './runner.mjs'
import { TaskStore } from './tasks.mjs'
import { WorkstationContract } from './workstation-contract.mjs'

const launchChrome = () => puppeteer.launch({ headless: true, args: process.env.CI_NO_SANDBOX ? ['--no-sandbox'] : [] })

async function fixture(t, launch) {
  const directory = await mkdtemp(join(tmpdir(), 'funnel-drive-'))
  const profilePath = join(directory, 'profile.json')
  await writeFile(profilePath, JSON.stringify({ values: { email: 'candidate@example.test' } }))
  const file = join(directory, 'tasks.json')
  const tasks = new TaskStore(file)
  const runner = new Runner(tasks, { profilePath, launch, fieldDelay: 0 })
  const funnel = new Funnel({ file: join(directory, 'funnel.json'), tasks, profilePath,
    checkLink: async () => ({ status: 'valid' }), discover: async () => ({ title: 'Local fixture job', company: 'Example',
      questions: [{ key: 'email', label: 'Email', selector: '#email', type: 'text', required: true }] }),
    start: () => runner.start() })
  const contract = new WorkstationContract({ funnel })
  runner.contract = contract
  t.after(async () => { await runner.close(); await funnel.closeDiscovery(); await rm(directory, { recursive: true, force: true }) })
  const create = async (url) => {
    const job = await funnel.create({ url })
    await funnel.settled()
    assert.equal(job.stage, 'Ready')
    return job
  }
  const queue = (job) => contract.call('job.state', { id: job.id, state: 'Queued' }, { funnelDrive: true })
  return { funnel, runner, tasks, contract, create, queue, file }
}

test('Queue stays held for an explicit Drive and uses the host hold', async (t) => {
  let launched = 0
  const { create, queue, runner, funnel, tasks, file } = await fixture(t, async () => { launched++; throw new Error('Unexpected browser start') })
  const job = await create('https://careers.example.test/role')
  assert.equal((await queue(job)).state, 'Queued')
  await runner.start()
  assert.equal(launched, 0)
  assert.deepEqual(await funnel.setDriveHold('Careers.Example.Test', true), ['careers.example.test'])
  assert.equal(job.stage, 'Held')
  await funnel.syncAll()
  assert.equal(job.stage, 'Held')
  await assert.rejects(funnel.armDrive(job.id), { status: 409 })
  assert.deepEqual(await funnel.setDriveHold('careers.example.test', false), [])
  assert.equal(job.stage, 'Queued')
  const drive = await Promise.allSettled([funnel.armDrive(job.id), funnel.armDrive(job.id)])
  assert.equal(drive.filter((result) => result.status === 'fulfilled').length, 1)
  await runner.start()
  assert.equal(launched, 0)
  const reloaded = new TaskStore(file)
  await reloaded.load()
  assert.notEqual(reloaded.get(job.taskId).status, 'queued')
  assert.equal(tasks.list().length, 1)
})

test('claims exclude a second tab for the same job and expose only active leases', async () => {
  let now = Date.now()
  const contract = new WorkstationContract({ now: () => now })
  const options = { tabId: 'first', jobId: 'job', host: 'example.test', writer: 'basic' }
  const claim = await contract.call('claim.acquire', options)
  await assert.rejects(contract.call('claim.acquire', { ...options, tabId: 'second' }), { status: 409 })
  const [active] = await contract.activeClaims()
  assert.equal(active.jobId, options.jobId)
  assert.equal('token' in active, false)
  await contract.call('claim.release', { tabId: claim.tabId, token: claim.token })
  await contract.call('claim.acquire', { ...options, tabId: 'second' })
  now += 21 * 60_000
  assert.deepEqual(await contract.activeClaims(), [])
})

test('CSV source labels supplement CSV provenance', async (t) => {
  const { funnel } = await fixture(t)
  const imported = await funnel.importCsv('url,source\nhttps://careers.example.test/metadata,"Recruiter list"')
  assert.equal(imported.imported, 1)
  assert.equal(imported.jobs[0].source, 'csv')
  assert.equal(imported.jobs[0].sourceLabel, 'Recruiter list')
})

test('Stop drains the current step and Abort closes its tab without running the next job', async (t) => {
  const { create, queue, runner, funnel, contract } = await fixture(t, launchChrome)
  let answer
  const requested = new Promise((resolve) => { answer = resolve })
  const visits = []
  const server = createServer((request, response) => {
    response.setHeader('Content-Type', 'text/html')
    visits.push(request.url)
    if (request.url === '/first') return answer(() => response.end('<input id="email" aria-label="Email" type="email" required>'))
    response.end('<input id="email" aria-label="Email" type="email" required>')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  const base = 'http://127.0.0.1:' + server.address().port
  const first = await create(base + '/first')
  const second = await create(base + '/second')
  await queue(first)
  await queue(second)
  const task = await funnel.armDrive(first.id)
  runner.startDrive(task.id)
  const finish = await Promise.race([requested, runner.looping.then(() => { throw new Error(task.error ?? 'Drive ended before the local page loaded.') })])
  const page = runner.taskPage(task.id)
  assert.equal((await contract.activeClaims())[0].jobId, first.id)
  const stopped = runner.stopDrive(task.id)
  finish()
  await stopped
  assert.equal(first.stage, 'Queued')
  assert.deepEqual(task.actions.map((action) => action.status), ['done', 'pending', 'pending', 'pending'])
  assert.equal(page.isClosed(), false)
  assert.equal(await page.$eval('#email', (input) => input.value), '')
  assert.deepEqual(await contract.activeClaims(), [])
  await runner.abortDrive(task.id)
  assert.equal(first.stage, 'Needs Review')
  assert.equal(page.isClosed(), true)
  assert.equal(second.stage, 'Queued')
  assert.equal(visits.includes('/second'), false)
})

test('a running Drive renews its writer lease and stops writes when renewal fails', async (t) => {
  const { create, queue, runner, funnel, contract } = await fixture(t, launchChrome)
  let respond
  const requested = new Promise(resolve => { respond = resolve })
  const server = createServer((request, response) => {
    response.setHeader('Content-Type', 'text/html')
    if (request.url === '/lease') respond(() => response.end('<label>Email<input id="email" type="email" required></label>'))
    else response.end('')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.closeAllConnections(); server.close() })
  const originalInterval = globalThis.setInterval
  t.mock.method(globalThis, 'setInterval', (callback, ms, ...args) => originalInterval(callback, ms === 30_000 ? 25 : ms, ...args))
  const call = contract.call.bind(contract)
  let renewals = 0, failRenewal = false, signalRenewalFailure
  const failed = new Promise(resolve => { signalRenewalFailure = resolve })
  t.mock.method(contract, 'call', async (tool, input, options) => {
    if (tool === 'claim.renew') {
      renewals++
      if (failRenewal) { signalRenewalFailure(); throw Object.assign(new Error('Writer lost its lease'), { status: 409 }) }
    }
    return call(tool, input, options)
  })
  const job = await create(`http://127.0.0.1:${server.address().port}/lease`)
  await queue(job)
  const task = await funnel.armDrive(job.id, { tier: 'T1' })
  runner.startDrive(task.id)
  const finish = await requested
  const leaseBefore = (await contract.activeClaims())[0]
  await new Promise(resolve => setTimeout(resolve, 80))
  assert.ok(renewals > 0)
  assert.ok((await contract.activeClaims())[0].expiresAt > leaseBefore.expiresAt)
  failRenewal = true
  await failed
  finish()
  await runner.looping
  assert.equal(await runner.taskPage(task.id).$eval('#email', input => input.value), '')
  assert.equal(task.status, 'operator_filled')
  assert.match(task.attention, /claim expired/i)
})

test('an absolute lease deadline blocks a delayed dropdown write before the next heartbeat', async (t) => {
  const { create, queue, runner, funnel, contract } = await fixture(t, launchChrome)
  const server = createServer((request, response) => {
    response.setHeader('Content-Type', 'text/html')
    response.end('<label>Email<select id="email"><option value=""></option><option>candidate@example.test</option></select></label>')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.closeAllConnections(); server.close() })
  const call = contract.call.bind(contract)
  let deadline
  t.mock.method(contract, 'call', async (tool, input, options) => {
    const result = await call(tool, input, options)
    if (tool === 'claim.acquire') return { ...result, expiresAt: deadline = Date.now() + 2000 }
    return result
  })
  const waitForField = runner.waitForField.bind(runner)
  let reachedWrite = false
  runner.waitForField = async () => {
    const signal = await waitForField()
    reachedWrite = true
    await new Promise(resolve => setTimeout(resolve, Math.max(0, deadline - Date.now() + 30)))
    return signal
  }
  const job = await create(`http://127.0.0.1:${server.address().port}/deadline`)
  await queue(job)
  const task = await funnel.armDrive(job.id, { tier: 'T1' })
  runner.startDrive(task.id)
  await runner.looping
  assert.equal(reachedWrite, true)
  assert.equal(await runner.taskPage(task.id).$eval('#email', input => input.value), '')
  assert.equal(task.status, 'operator_filled')
})

test('expired review cannot replace a missing original tab, including for login', async (t) => {
  const { runner, tasks } = await fixture(t, launchChrome)
  const server = createServer((request, response) => response.end('Local application'))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.closeAllConnections(); server.close() })
  const task = await tasks.create({ url: `http://127.0.0.1:${server.address().port}/job`, actions: [{ type: 'open' }] })
  await tasks.setStatus(task, 'operator_filled', { claimExpiredAt: new Date().toISOString() })
  const browser = await runner.getBrowser()
  const before = (await browser.pages()).length
  for (const forLogin of [false, true]) {
    await assert.rejects(runner.openTaskTab(task.id, { forLogin }), { status: 409 })
    assert.equal((await browser.pages()).length, before)
  }
})

test('Drive keeps the manually authenticated application screen instead of navigating back to sign-in', async t => {
  const { create, queue, runner, funnel } = await fixture(t, launchChrome)
  let visits = 0
  const server = createServer((request, response) => {
    if (request.url === '/role') visits++
    response.setHeader('Content-Type', 'text/html')
    response.end('<h1>Sign in</h1><input type="password">')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.closeAllConnections(); server.close() })
  const job = await create(`http://127.0.0.1:${server.address().port}/role`)
  job.link = { status: 'sign_in' }
  job.stage = 'Needs Review'
  const task = await funnel.openLoginTask(job.id)
  const page = await runner.openTaskTab(task.id, { forLogin: true })
  await page.evaluate(() => {
    history.replaceState(null, '', '#application')
    document.body.innerHTML = '<form data-authenticated><label>Email<input id="email" type="email" required></label><button>Submit</button></form>'
  })
  job.link = { status: 'valid' }
  await funnel.recheck(job.id)
  await queue(job)
  await funnel.armDrive(job.id, { tier: 'T1' })
  runner.startDrive(task.id)
  await runner.looping
  assert.equal(visits, 1)
  assert.ok(await page.$('[data-authenticated]'))
  assert.equal(await page.$eval('#email', node => node.value), 'candidate@example.test')
  assert.equal(task.prepared, true)
})

test('Continue rechecks a mismatched application tab before filling', async t => {
  const { create, queue, runner, funnel } = await fixture(t, launchChrome)
  const server = createServer((request, response) => {
    response.setHeader('Content-Type', 'text/html')
    response.end('<form><label>Email<input id="email" type="email" required></label><button>Submit</button></form>')
  })
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  t.after(() => { server.closeAllConnections(); server.close() })
  const base = `http://127.0.0.1:${server.address().port}`
  const job = await create(base + '/role')
  await queue(job)
  const task = await funnel.armDrive(job.id, { tier: 'T1' })
  const page = await runner.openTaskTab(task.id)
  await page.goto(base + '/different-role')
  runner.startDrive(task.id); await runner.looping
  assert.equal(task.status, 'awaiting_approval')
  assert.equal(task.actions[0].status, 'pending')
  await runner.approve(task.id); await runner.looping
  assert.equal(task.actions[0].status, 'pending')
  assert.equal(await page.$eval('#email', node => node.value), '')
  await page.goto(task.url)
  await runner.approve(task.id); await runner.looping
  assert.equal(task.prepared, true)
  assert.equal(await page.$eval('#email', node => node.value), 'candidate@example.test')
})

test('lease loss during sign-in handoff remains operator review and cannot Continue', async (t) => {
  const { create, queue, runner, funnel, contract } = await fixture(t, launchChrome)
  const server = createServer((request, response) => {
    response.setHeader('Content-Type', 'text/html')
    response.end('<label>Password<input type="password"></label>')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.closeAllConnections(); server.close() })
  const originalInterval = globalThis.setInterval
  t.mock.method(globalThis, 'setInterval', (callback, ms, ...args) => originalInterval(callback, ms === 30_000 ? 25 : ms, ...args))
  const call = contract.call.bind(contract)
  let failRenewal = false
  t.mock.method(contract, 'call', async (tool, input, options) => {
    if (tool === 'claim.renew' && failRenewal) throw new Error('Temporary renewal failure')
    return call(tool, input, options)
  })
  runner.login = {
    async fill() {
      const aborted = once(runner.pointerInterrupt.signal, 'abort')
      failRenewal = true
      await aborted
      return 0
    },
    release() {}, isPrivate() { return false }, async close() {}
  }
  const job = await create(`http://127.0.0.1:${server.address().port}/login`)
  await queue(job)
  const task = await funnel.armDrive(job.id, { tier: 'T1' })
  task.login = { ref: 'fixture-login' }
  runner.startDrive(task.id)
  await runner.looping
  assert.equal(task.status, 'operator_filled')
  assert.match(task.attention, /claim expired/i)
  await assert.rejects(runner.approve(task.id), { status: 409 })
  assert.deepEqual(await contract.activeClaims(), [])
})

test('T0 records verification only when the visible application matches the captured form', async (t) => {
  const { create, queue, runner, funnel } = await fixture(t, launchChrome)
  const form = '<form><label>Email <input id="email" type="email" required></label><button>Submit</button></form>'
  const server = createServer((request, response) => {
    response.setHeader('Content-Type', 'text/html')
    response.end(request.url === '/match' ? form : form.replace(' required', ''))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  const base = 'http://127.0.0.1:' + server.address().port
  const browser = await runner.getBrowser()
  const baseline = await browser.newPage()
  await baseline.setContent(form)
  const capture = await inspectPage(baseline)
  await baseline.close()
  for (const [path, verified] of [['/match', true], ['/changed', false]]) {
    const job = await create(base + path)
    Object.assign(job.discovery, { applicationUrl: job.url, pages: [capture] })
    await queue(job)
    const task = await funnel.armDrive(job.id, { tier: 'T0' })
    runner.startDrive(task.id)
    await runner.looping
    assert.equal(job.stage, 'Needs Review')
    assert.equal(task.driveVerified, verified)
    assert.equal(task.prepared, false)
    assert.equal(await runner.taskPage(task.id).$eval('#email', (input) => input.value), '')
  }
})

test('Drive parks a newly required answer and closes a posting that returns HTTP 410', async (t) => {
  const { create, queue, runner, funnel } = await fixture(t, launchChrome)
  const server = createServer((request, response) => {
    response.setHeader('Content-Type', 'text/html')
    if (request.url === '/closed') { response.statusCode = 410; return response.end('<h1>Posting removed</h1>') }
    response.end('<form><label>Email <input id="email" type="email" required></label>' +
      '<label>New question <input required></label><button>Submit</button></form>')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  const base = 'http://127.0.0.1:' + server.address().port
  const needsHuman = await create(base + '/required')
  await queue(needsHuman)
  const paused = await funnel.armDrive(needsHuman.id)
  runner.startDrive(paused.id)
  await runner.looping
  assert.equal(needsHuman.stage, 'Needs Human')
  assert.equal(paused.handoffHistory.at(-1).kind, 'required-field')
  await assert.rejects(runner.skipDriveField(paused.id), { status: 409 })
  await runner.parkDrive(paused.id)
  assert.equal(needsHuman.stage, 'Needs Review')
  assert.ok(runner.taskPage(paused.id))

  const closed = await create(base + '/closed')
  await queue(closed)
  const blocked = await funnel.armDrive(closed.id)
  runner.startDrive(blocked.id)
  await runner.looping
  assert.equal(closed.stage, 'Blocked')
  assert.equal(blocked.driveBlocked, 410)
  assert.equal(runner.taskPage(blocked.id), null)
})

test('Skip Field resumes after omitting a verified optional blank control', async (t) => {
  const { create, queue, runner, funnel } = await fixture(t, launchChrome)
  const server = createServer((request, response) => {
    response.setHeader('Content-Type', 'text/html')
    response.end('<form><label>Email <input id="email" type="email" required></label>' +
      '<label>Preferred team <select id="team"><option value="">Select</option><option>Research</option></select></label>' +
      '<button>Submit</button></form>')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  const job = await create('http://127.0.0.1:' + server.address().port + '/optional')
  job.discovery.questions.push({ key: 'team', label: 'Preferred team', selector: '#team', type: 'select', required: false })
  job.answers.team = 'Engineering'
  await queue(job)
  const task = await funnel.armDrive(job.id)
  runner.startDrive(task.id)
  await runner.looping
  assert.equal(job.stage, 'Needs Human')
  assert.equal(task.handoffHistory.at(-1).kind, 'optional-field')
  await runner.skipDriveField(task.id)
  await runner.looping
  assert.equal(job.stage, 'Needs Review')
  assert.ok(task.prepared)
  assert.equal(await runner.taskPage(task.id).$eval('#team', (input) => input.value), '')
})

test('Duplicate requires a visible already-applied notice on the targeted posting', async (t) => {
  const { create, queue, runner, funnel } = await fixture(t, launchChrome)
  const notice = 'You have already applied for this job.'
  const server = createServer((request, response) => {
    response.setHeader('Content-Type', 'text/html')
    if (request.url === '/redirect') { response.writeHead(302, { Location: '/other-job' }); return response.end() }
    if (request.url === '/general-copy') return response.end(`<main><p>If ${notice} Contact support.</p></main>`)
    response.end(`<main><h1>${notice}</h1></main>`)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  const base = 'http://127.0.0.1:' + server.address().port
  for (const [path, stage] of [['/target', 'Duplicate'], ['/redirect', 'Needs Review'], ['/general-copy', 'Needs Review']]) {
    const job = await create(base + path)
    await queue(job)
    const task = await funnel.armDrive(job.id, { tier: 'T0' })
    runner.startDrive(task.id)
    await runner.looping
    assert.equal(job.stage, stage)
    assert.equal(task.submitAttempted, false)
    if (stage === 'Duplicate') assert.equal(runner.taskPage(task.id), null)
  }
})
