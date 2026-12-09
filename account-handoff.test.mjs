import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import puppeteer from 'puppeteer'
import { createApp } from './server.mjs'
import { TaskStore } from './tasks.mjs'
import { Funnel } from './funnel.mjs'

async function basicAccount(t) {
  const root = await mkdtemp(join(tmpdir(), 'basic-account-ui-'))
  const profilePath = join(root, 'profile.json')
  await writeFile(profilePath, JSON.stringify({ values: { email: 'fictional@example.test' } }))
  const employer = createServer((_request, response) => { response.setHeader('Content-Type', 'text/html'); response.end('<h1>Create account</h1><input type="password" autocomplete="new-password">') })
  employer.listen(0, '127.0.0.1'); await once(employer, 'listening')
  const app = await createApp({ dataFile: join(root, 'data/tasks.json'), profilePath, fieldDelay: 0,
    launch: () => puppeteer.launch({ headless: true, args: process.env.CI_NO_SANDBOX ? ['--no-sandbox'] : [] }),
    checkLink: async () => ({ status: 'valid' }), discover: async () => ({ questions: [{ key: 'email', label: 'Email', selector: '#email', type: 'text', required: true }] }) })
  app.server.listen(0, '127.0.0.1'); await once(app.server, 'listening')
  t.after(async () => { await app.close(); employer.closeAllConnections(); await new Promise(done => employer.close(done)); await rm(root, { recursive: true, force: true }) })
  const base = `http://127.0.0.1:${app.server.address().port}`
  const job = await app.funnel.create({ url: `http://127.0.0.1:${employer.address().port}/role` })
  await app.funnel.settled(); await app.funnel.run([job.id]); await app.runner.looping
  const task = app.store.get(job.taskId)
  assert.equal(job.stage, 'Needs Account')
  const ui = await (await app.runner.getBrowser()).newPage()
  ui.setDefaultTimeout(6000)
  await ui.goto(base + '/#/job/' + job.id)
  await ui.waitForSelector('[data-screen="job"] [data-action="escalation-fix"]')
  await ui.click('[data-screen="job"] [data-action="escalation-fix"]')
  await ui.waitForFunction(() => location.hash.startsWith('#/drive/') && document.querySelector('#drive-head-controls [data-action="pause"]')?.textContent === 'Resume')
  return { app, job, task, ui, original: app.runner.taskPage(task.id), base }
}

test('basic account Resume works through the visible Drive control after the gate is resolved', async t => {
  const { app, task, ui, original } = await basicAccount(t)
  await original.setContent('<form><label>Email<input id="email" type="email" required></label><button>Submit</button></form>')
  await ui.click('#drive-head-controls [data-action="pause"]')
  await ui.waitForFunction(async id => (await (await fetch('/api/state')).json()).tasks.find(task => task.id === id)?.prepared, {}, task.id)
  assert.equal(app.runner.taskPage(task.id), original)
  assert.equal(task.confirmed, false)
})

test('basic account Park works from its visible escalation action and preserves the tab for review', async t => {
  const { app, job, task, ui, original } = await basicAccount(t)
  await ui.click('#drive-answer [data-action="escalation-park"]')
  await ui.waitForFunction(async id => (await (await fetch('/api/state')).json()).tasks.find(task => task.id === id)?.status === 'operator_filled', {}, task.id)
  assert.equal(job.stage, 'Needs Review')
  assert.equal(app.runner.taskPage(task.id), original)
  assert.equal(original.isClosed(), false)
  await assert.rejects(app.store.enqueue(task.id), { status: 409 })
})

test('a recovered basic account task clears a cached awaiting UI session on boot', async t => {
  const { app, task, ui } = await basicAccount(t)
  await app.store.setStatus(task, 'operator_filled', { attention: 'Account creation was interrupted; review the original tab.' })
  await ui.reload()
  await ui.waitForFunction(() => JSON.parse(localStorage.getItem('funnel.workspace.v2.workstation')).session?.state === 'stopped')
  assert.equal(await ui.$eval('#drive-head-controls [data-action="pause"]', node => node.disabled), true)
})

test('account gate is visible, guarded and resumes the same Drive tab after manual signup', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'account-handoff-'))
  const profilePath = join(directory, 'profile.json')
  await writeFile(profilePath, JSON.stringify({ values: { email: 'fictional@example.test' } }))
  let visits = 0, submissions = 0
  const employer = createServer((request, response) => {
    if (request.url === '/role') visits++
    if (request.method === 'POST') submissions++
    response.setHeader('Content-Type', 'text/html')
    response.end('<h1>Create applicant account</h1><form><input id="username" type="email"><input id="new-password" type="password" autocomplete="new-password"><button>Register</button></form>')
  })
  employer.listen(0, '127.0.0.1'); await once(employer, 'listening')
  const app = await createApp({ dataFile: join(directory, 'data/tasks.json'), profilePath, fieldDelay: 0,
    launch: () => puppeteer.launch({ headless: true, args: process.env.CI_NO_SANDBOX ? ['--no-sandbox'] : [] }),
    checkLink: async () => ({ status: 'valid' }), discover: async () => ({ questions: [{ key: 'email', label: 'Email', selector: '#email', type: 'text', required: true }] }) })
  t.after(async () => { await app.close(); employer.closeAllConnections(); await new Promise(done => employer.close(done)); await rm(directory, { recursive: true, force: true }) })
  app.server.listen(0, '127.0.0.1'); await once(app.server, 'listening')
  const base = `http://127.0.0.1:${app.server.address().port}`
  const job = await app.funnel.create({ url: `http://127.0.0.1:${employer.address().port}/role` })
  await app.funnel.settled(); await app.funnel.queueDrive(job.id)
  const task = await app.funnel.armDrive(job.id, { tier: 'T1' })
  app.runner.startDrive(task.id); await app.runner.looping
  assert.equal(task.status, 'awaiting_approval')
  assert.equal(job.stage, 'Needs Account')
  const originalPage = app.runner.taskPage(task.id)
  const target = task.browserTargetId
  assert.equal(await originalPage.$eval('#new-password', node => node.value), '')
  await assert.rejects(app.runner.approve(task.id), { status: 409 })
  await assert.rejects(app.funnel.update(job.id, { notes: 'do not change a parked account flow' }), { status: 409 })
  await assert.rejects(app.contract.call('claim.acquire', { jobId: job.id, tabId: 'other-target', writer: 'extension', host: '127.0.0.1' }, { extensionClientId: 'fixture-extension', clientTabId: 1 }), { status: 409 })
  const queue = await fetch(base + '/api/funnel/queue', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ids: [job.id] }) })
  const skipped = (await queue.json()).skipped
  assert.match(skipped[0].reason, /account/i)
  const ui = await (await app.runner.getBrowser()).newPage()
  await ui.goto(base + '/#/job/' + job.id)
  await ui.waitForFunction(() => document.querySelector('[data-screen="job"]')?.textContent.includes('Needs Account'))
  assert.equal(await ui.$eval('[data-screen="job"]', node => [...node.querySelectorAll('button')].some(button => button.textContent === 'Fix now')), true)
  await originalPage.setContent('<form><label>Email<input id="email" type="email" required></label><button type="submit">Submit application</button></form>')
  await app.runner.approve(task.id); await app.runner.looping
  assert.equal(app.runner.taskPage(task.id), originalPage)
  assert.equal(task.browserTargetId, target)
  assert.equal(await originalPage.$eval('#email', node => node.value), 'fictional@example.test')
  assert.equal(task.prepared, true)
  assert.equal(task.confirmed, false)
  assert.equal(submissions, 0)
  assert.equal(visits, 1, 'Continue must not reopen the posting or account form')
  const recoveredTasks = new TaskStore(join(directory, 'data/recovery-tasks.json'))
  const pending = structuredClone(task)
  pending.status = 'awaiting_approval'; pending.prepared = false; pending.handoffHistory = [{ kind: 'account', at: new Date().toISOString() }]
  recoveredTasks.tasks = [pending]; await recoveredTasks.save()
  const restored = new TaskStore(recoveredTasks.file); await restored.load()
  assert.equal(restored.get(task.id).status, 'cancelled')
  assert.equal(restored.get(task.id).browserTargetId, target)
  const restoredFunnel = new Funnel({ file: join(directory, 'data/funnel.json'), tasks: restored, profilePath })
  await restoredFunnel.load(); await restoredFunnel.syncAll()
  assert.equal(restoredFunnel.get(job.id).stage, 'Needs Review')
  await restoredFunnel.closeDiscovery()
})

test('basic account handoff recovery requires review instead of automatically creating the account again', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'basic-account-recovery-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const file = join(directory, 'tasks.json')
  const store = new TaskStore(file)
  const task = await store.create({ url: 'https://jobs.example/register', actions: [{ type: 'open' }] })
  await store.setStatus(task, 'awaiting_approval', { browserTargetId: 'original-account-target', handoffHistory: [{ kind: 'account' }] })
  const restored = new TaskStore(file); await restored.load()
  assert.equal(restored.get(task.id).status, 'operator_filled')
  assert.equal(restored.get(task.id).browserTargetId, 'original-account-target')
  await assert.rejects(restored.enqueue(task.id), { status: 409 })
})
