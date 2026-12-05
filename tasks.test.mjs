import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer, request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import puppeteer from 'puppeteer'
import { createApp } from './server.mjs'
import { assistFill, planFields } from './assist.mjs'
import { greenhouseFields } from './greenhouse.mjs'
import { adviseTask, planTask, summarizePage, taskContext } from './master.mjs'
import { inspectPage, PageInventoryStore, summarizeValidation } from './page-inventory.mjs'
import { FeedbackStore } from './feedback.mjs'
import { createFailureReporter } from './report.mjs'
import { Runner } from './runner.mjs'
import { TaskStore } from './tasks.mjs'
import { TrainingStore } from './training.mjs'

// CI containers often lack the user namespaces Chrome's sandbox needs.
const launch = () => puppeteer.launch({ headless: true, args: process.env.CI_NO_SANDBOX ? ['--no-sandbox'] : [] })

const until = async (check, timeout = 20_000) => {
  const end = Date.now() + timeout
  while (Date.now() < end) {
    const value = await check()
    if (value) return value
    await new Promise((done) => setTimeout(done, 50))
  }
  throw new Error('Timed out waiting for condition.')
}

test('TaskStore validates input and recovers interrupted tasks', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'job-apply-store-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = join(dir, 'tasks.json')
  const store = new TaskStore(file)
  await assert.rejects(store.create({ url: 'http://example.com/job' }), /HTTPS/)
  await assert.rejects(store.create({ url: 'https://example.com', actions: [{ type: 'rm -rf' }] }), /Unknown action/)
  const task = await store.create({ url: 'https://job-boards.greenhouse.io/acme/jobs/1' })
  assert.deepEqual(task.actions.map((a) => a.type), ['open', 'fill', 'screenshot', 'submit'])
  task.status = 'running'
  const reloaded = new TaskStore(file)
  await store.save()
  await reloaded.load()
  assert.equal(reloaded.list()[0].status, 'queued')
})

test('concurrent task saves retain the latest state', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'job-apply-save-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = join(dir, 'tasks.json')
  const store = new TaskStore(file)
  const task = await store.create({ url: 'https://example.test' })
  const saves = Array.from({ length: 10 }, (_, index) => {
    task.title = `Version ${index}`
    return store.touch(task)
  })
  await Promise.all(saves)
  assert.equal(JSON.parse(await readFile(file, 'utf8'))[0].title, 'Version 9')
})

test('browser startup recovery retries once and reports failures', async (t) => {
  const store = new TaskStore()
  const task = await store.create({ url: 'https://example.com', actions: [], autoQueue: true })
  let attempts = 0
  const runner = new Runner(store, { launch: async () => {
    if (++attempts === 1) throw new Error('Temporary startup failure')
    return launch()
  } })
  t.after(() => runner.close())
  await runner.start()
  assert.equal(attempts, 2)
  assert.equal(task.status, 'done')
  assert.ok(runner.logs.some((entry) => /Auto-healing: restarting the browser once/.test(entry.message)))

  const failedStore = new TaskStore()
  const failedTask = await failedStore.create({ url: 'https://example.com', actions: [], autoQueue: true })
  let failures = 0
  const reports = []
  const failedRunner = new Runner(failedStore, { launch: async () => {
    failures++
    throw new Error('Browser unavailable')
  }, reportFailure: async (stage) => reports.push(stage) })
  t.after(() => failedRunner.close())
  await failedRunner.start()
  assert.equal(failures, 2)
  assert.equal(failedTask.status, 'failed')
  assert.match(failedTask.error, /Browser unavailable/)
  assert.deepEqual(reports, ['startup'])
})

test('AI assistance exposes only field hints and validates mappings before filling', async (t) => {
  const browser = await launch()
  t.after(() => browser.close())
  const page = await browser.newPage()
  await page.setContent(`
    <label>First name<input name="first_name"></label>
    <label>Email<input name="email"></label>
    <label>Salary email<input name="email"></label>
    <input name="unrecognized" value="private value">
  `)
  const profile = { values: { firstName: 'Private name', email: 'private@example.test' } }
  const planner = async (fields) => {
    assert.deepEqual(fields, [
      { index: 0, type: 'text', hints: ['firstName'] },
      { index: 1, type: 'text', hints: ['email'] }
    ])
    return [{ index: 0, key: 'firstName' }, { index: 1, key: 'email' }]
  }
  const pending = await assistFill(page, profile, 'profile.json', planner)
  assert.match(pending.join(' '), /Review/)
  assert.equal(await page.$eval('[name=first_name]', (input) => input.value), 'Private name')
  assert.deepEqual(await page.$$eval('[name=email]', (inputs) => inputs.map((input) => input.value)), ['private@example.test', ''])

  await page.setContent('<input name="first_name"><input name="email">')
  await assert.rejects(assistFill(page, profile, 'profile.json', async () => [
    { index: 0, key: 'firstName' }, { index: 1, key: 'firstName' }
  ]), /unsafe or invalid/)
  assert.equal(await page.$eval('[name=first_name]', (input) => input.value), '')
  await assert.rejects(assistFill(page, profile, 'profile.json', async () => {
    await page.$eval('[name=first_name]', (input) => { input.value = 'Already filled' })
    return [{ index: 0, key: 'firstName' }]
  }), /changed during AI-assisted filling/)
  assert.equal(await page.$eval('[name=first_name]', (input) => input.value), 'Already filled')
  await page.setContent('<a href="https://other.example/apply">Apply now</a>')
  assert.match((await assistFill(page, profile, 'profile.json', async () => {
    throw new Error('Planner should not run')
  })).join(' '), /manually/)
  assert.equal(page.url(), 'about:blank')
})

test('AI planner sends only its supplied categories to OpenAI', async (t) => {
  const originalFetch = globalThis.fetch
  const originalKey = process.env.OPENAI_API_KEY
  const originalModel = process.env.OPENAI_MODEL
  const originalCheckModel = process.env.OPENAI_CHECK_MODEL
  t.after(() => {
    globalThis.fetch = originalFetch
    if (originalKey === undefined) delete process.env.OPENAI_API_KEY
    else process.env.OPENAI_API_KEY = originalKey
    if (originalModel === undefined) delete process.env.OPENAI_MODEL
    else process.env.OPENAI_MODEL = originalModel
    if (originalCheckModel === undefined) delete process.env.OPENAI_CHECK_MODEL
    else process.env.OPENAI_CHECK_MODEL = originalCheckModel
  })
  process.env.OPENAI_API_KEY = 'test-key'
  process.env.OPENAI_MODEL = 'fallback-model'
  process.env.OPENAI_CHECK_MODEL = 'check-model'
  const models = []
  globalThis.fetch = async (url, options) => {
    assert.equal(url, 'https://api.openai.com/v1/responses')
    const body = JSON.parse(options.body)
    models.push(body.model)
    assert.deepEqual(JSON.parse(body.input), [{ index: 0, type: 'text', hints: ['firstName'] }])
    assert.equal(body.store, false)
    return { ok: true, json: async () => ({
      status: 'completed',
      output: [{ content: [{ type: 'output_text', text: '{"fields":[{"index":0,"key":"firstName"}]}' }] }]
    }) }
  }
  assert.deepEqual(await planFields([{ index: 0, type: 'text', hints: ['firstName'] }]), [{ index: 0, key: 'firstName' }])
  delete process.env.OPENAI_CHECK_MODEL
  await planFields([{ index: 0, type: 'text', hints: ['firstName'] }])
  assert.deepEqual(models, ['check-model', 'fallback-model'])
})

test('page inventory numbers visible content and maps required form fields without values', async (t) => {
  const browser = await launch()
  t.after(() => browser.close())
  const page = await browser.newPage()
  await page.setContent(`
    <h1>Example application</h1>
    <form><label for="name">Name</label><input id="name" required value="Private name">
    <label>Email <input type="email" required></label>
    <label>Role <select required><option value="">Choose</option><option>Manager</option></select></label>
    <label>Notes <textarea>Private textarea</textarea></label>
    <button type="submit">Submit</button></form>
    <div hidden>Hidden secret</div><input type="hidden" value="Hidden value">
  `)
  const snapshot = await inspectPage(page)
  assert.equal(snapshot.truncated, false)
  assert.deepEqual(snapshot.entries.map((entry) => entry.number), snapshot.entries.map((_, index) => index + 1))
  assert.deepEqual(snapshot.counts, { text: 5, fields: 3, dropdowns: 1, clicks: 1 })
  const email = snapshot.entries.find((entry) => entry.type === 'email')
  const dropdown = snapshot.entries.find((entry) => entry.kind === 'dropdown')
  const button = snapshot.entries.find((entry) => entry.kind === 'click')
  assert.deepEqual(button.missingRequiredFields, [email.number, dropdown.number])
  assert.equal(button.requiredFields.length, 3)
  assert.equal(await page.$eval(button.selector, (element) => element.textContent), 'Submit')
  assert.doesNotMatch(JSON.stringify(snapshot), /Private name|Private textarea|Hidden secret|Hidden value/)
  assert.deepEqual(summarizePage([snapshot]), {
    fields: 3, dropdowns: 1, clicks: 1, truncated: false, clickListTruncated: false,
    actions: [{ number: button.number, required: 3, missing: 2, unknown: 0 }]
  })
})

test('screen validation reports unanswered, invalid, and custom required fields', async (t) => {
  const browser = await launch()
  t.after(() => browser.close())
  const page = await browser.newPage()
  await page.setContent(`<form>
    <label>Email <input type="email" required value="bad"></label>
    <label>Optional <input></label>
    <label>Choice A <input type="radio" name="choice" value="a" checked></label>
    <label>Choice B <input type="radio" name="choice" value="b"></label>
    <span id="custom-label">Custom choice</span>
    <div role="combobox" aria-labelledby="custom-label" aria-required="true" tabindex="0" style="height:20px"></div>
    <div role="alert">Please check your email</div><input aria-label="Read only" readonly>
  </form>`)
  const validation = summarizeValidation(await inspectPage(page))
  assert.deepEqual(validation.unanswered.map((field) => field.label), ['Optional'])
  assert.deepEqual(validation.invalid.map((field) => field.label), ['Email'])
  assert.deepEqual(validation.unknownRequired.map((field) => field.label), ['Custom choice'])
  assert.deepEqual(validation.unknownValues.map((field) => field.label), ['Custom choice'])
  assert.deepEqual(validation.alerts, ['Please check your email'])
})

test('approval review includes live invalid and uncertain required fields', async (t) => {
  let submissions = 0
  const board = createServer((req, res) => {
    if (req.method === 'POST') submissions++
    res.setHeader('Content-Type', 'text/html')
    res.end(`<form method="post"><label>Email<input type="email" required></label>
      <label>Custom<input aria-required="true"></label><button type="submit">Submit</button></form>`)
  })
  board.listen(0, '127.0.0.1')
  await once(board, 'listening')
  t.after(() => board.close())
  const app = await createApp({ launch })
  t.after(() => app.close())
  const task = await app.store.create({ url: `http://127.0.0.1:${board.address().port}/`, actions: [{ type: 'open' }, { type: 'submit' }], autoQueue: true })
  const running = app.runner.start()
  await until(() => app.runner.state().awaitingApproval === task.id)
  assert.ok(task.pending.some((item) => item.includes('Email')))
  assert.ok(task.pending.some((item) => item.includes('Custom')))
  app.runner.reject(task.id)
  await running
  assert.equal(submissions, 0)
})

test('master context omits task secrets and rejects unsafe recommendations', async () => {
  const store = new TaskStore()
  const task = await store.create({
    url: 'https://job-boards.greenhouse.io/acme/jobs/10?email=private%40example.test',
    title: 'Private applicant information',
    actions: [
      { type: 'open' },
      { type: 'fill', fields: [{ selector: '#private-selector', profileKey: 'firstName' }], values: { firstName: 'Private name' } },
      { type: 'screenshot' },
      { type: 'submit' }
    ]
  })
  const context = taskContext(task, { running: null, url: 'https://private.example/' })
  assert.deepEqual(context.allowed, ['inspect', 'start'])
  const text = JSON.stringify(context)
  for (const secret of ['private', 'Private', 'example', 'acme', 'selector', task.id]) assert.ok(!text.includes(secret))
  const result = await adviseTask(task, { running: null }, async (input) => {
    assert.deepEqual(input, context)
    return 'start'
  })
  assert.equal(result.recommendation, 'start')
  assert.equal(task.status, 'idle')
  await assert.rejects(adviseTask(task, {}, async () => 'submit'), /invalid recommendation/)
  task.actions[1].fields[0].question = 'Private question'
  assert.ok(!taskContext(task, {}).allowed.includes('start'))
  task.submitAttempted = true
  assert.ok(!taskContext(task, {}).allowed.includes('start'))
})

test('master planner sends only whitelisted context', async (t) => {
  const originalFetch = globalThis.fetch
  const originalKey = process.env.OPENAI_API_KEY
  const originalModel = process.env.OPENAI_MASTER_MODEL
  t.after(() => {
    globalThis.fetch = originalFetch
    if (originalKey === undefined) delete process.env.OPENAI_API_KEY
    else process.env.OPENAI_API_KEY = originalKey
    if (originalModel === undefined) delete process.env.OPENAI_MASTER_MODEL
    else process.env.OPENAI_MASTER_MODEL = originalModel
  })
  process.env.OPENAI_API_KEY = 'test-key'
  process.env.OPENAI_MASTER_MODEL = 'master-model'
  globalThis.fetch = async (_url, options) => {
    const body = JSON.parse(options.body)
    assert.equal(body.model, 'master-model')
    assert.equal(body.store, false)
    assert.ok(!body.input.includes('secret'))
    return { ok: true, json: async () => ({
      status: 'completed',
      output: [{ content: [{ type: 'output_text', text: '{"recommendation":"inspect"}' }] }]
    }) }
  }
  const store = new TaskStore()
  const task = await store.create({ url: 'https://example.test' })
  const context = taskContext(task, {})
  context.secret = 'secret'
  context.actions[0].secret = 'secret'
  context.page = {
    fields: 1, dropdowns: 0, clicks: 1, truncated: false, clickListTruncated: false,
    actions: [{ number: 2, required: 1, missing: 1, unknown: 0, secret: 'secret' }],
    secret: 'secret'
  }
  context.feedback = ['missing_field']
  assert.equal(await planTask(context), 'inspect')
  await assert.rejects(planTask({ ...context, platform: 'secret' }), /Invalid task context/)
})

test('master helper serves context and advises without running a task', async (t) => {
  const app = await createApp({ masterPlanner: async () => 'start' })
  app.server.listen(0, '127.0.0.1')
  await once(app.server, 'listening')
  t.after(() => app.close())
  const task = await app.store.create({ url: 'https://job-boards.greenhouse.io/acme/jobs/1' })
  const browser = await launch()
  t.after(() => browser.close())
  const page = await browser.newPage()
  await page.goto(`http://127.0.0.1:${app.server.address().port}/`)
  await page.waitForSelector('.task')
  await page.click('.task')
  await page.click('[data-view="master"]')
  await page.evaluate(() => [...document.querySelectorAll('#panel button')].find((button) => button.textContent === 'Gather context').click())
  await page.waitForFunction(() => document.querySelector('#panel pre')?.textContent.includes('"platform": "greenhouse"'))
  await page.evaluate(() => [...document.querySelectorAll('#panel button')].find((button) => button.textContent === 'Ask master').click())
  await page.waitForFunction(() => document.querySelector('#panel pre')?.textContent.includes('"recommendation": "start"'))
  assert.equal(task.status, 'idle')
  assert.equal(app.runner.state().running, null)
})

test('master rejects advice if the task changes during planning', async (t) => {
  let release
  let started
  const planning = new Promise((resolve) => { started = resolve })
  const app = await createApp({ masterPlanner: () => {
    started()
    return new Promise((resolve) => { release = resolve })
  } })
  app.server.listen(0, '127.0.0.1')
  await once(app.server, 'listening')
  t.after(() => app.close())
  const task = await app.store.create({ url: 'https://example.test' })
  const response = fetch(`http://127.0.0.1:${app.server.address().port}/api/tasks/${task.id}/advise`, { method: 'POST' })
  await planning
  await app.store.update(task.id, { title: 'Changed' })
  release('start')
  assert.equal((await response).status, 409)
  assert.equal(task.status, 'idle')
})

test('feedback stays local and blocks filling until addressed, including opted-in site reminders', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'job-apply-feedback-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const board = createServer((_req, res) => {
    res.setHeader('Content-Type', 'text/html')
    res.end('<form><label>Name<input name="name"></label><button type="submit">Submit</button></form>')
  })
  board.listen(0, '127.0.0.1')
  await once(board, 'listening')
  t.after(() => board.close())
  const app = await createApp({
    dataFile: join(dir, 'tasks.json'), launch,
    masterPlanner: async (context) => {
      assert.deepEqual(context.feedback, ['missing_field'])
      assert.doesNotMatch(JSON.stringify(context), /private feedback/)
      return 'inspect'
    }
  })
  app.server.listen(0, '127.0.0.1')
  await once(app.server, 'listening')
  t.after(() => app.close())
  const task = await app.store.create({ url: `http://127.0.0.1:${board.address().port}/`, actions: [{ type: 'open' }, { type: 'fill', fields: [] }] })
  const other = await app.store.create({ url: `http://127.0.0.1:${board.address().port}/other` })
  const different = await app.store.create({ url: 'https://other.example/job' })
  const base = `http://127.0.0.1:${app.server.address().port}`
  const call = async (path, method = 'GET', body) => {
    const response = await fetch(base + path, { method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body && JSON.stringify(body) })
    return { status: response.status, body: await response.json() }
  }
  const path = `/api/tasks/${task.id}/feedback`
  const saved = await call(path, 'POST', { operation: 'add', category: 'missing_field', text: 'private feedback', reuse: true })
  assert.equal(saved.status, 200)
  assert.equal((await call(`/api/tasks/${other.id}/feedback`)).body.length, 1)
  assert.equal((await call(`/api/tasks/${different.id}/feedback`)).body.length, 0)
  const context = (await call(`/api/tasks/${task.id}/context`)).body
  assert.deepEqual(context.feedback, ['missing_field'])
  assert.ok(!context.allowed.includes('start'))
  assert.doesNotMatch(JSON.stringify(context), /private feedback/)
  assert.equal((await call(`/api/tasks/${task.id}/advise`, 'POST')).body.recommendation, 'inspect')
  const reloaded = new FeedbackStore(join(dir, 'feedback.json'))
  await reloaded.load()
  assert.equal(reloaded.forTask(other)[0].text, 'private feedback')
  await app.store.enqueue(task.id)
  await app.runner.start()
  assert.equal(task.status, 'failed')
  assert.match(task.error, /Unresolved feedback/)
  assert.equal((await call(path, 'POST', { operation: 'resolve', id: saved.body[0].id })).status, 200)
  assert.deepEqual((await call(`/api/tasks/${other.id}/context`)).body.feedback, [])
  assert.equal((await call(path, 'POST', { operation: 'delete', id: saved.body[0].id })).body.length, 0)
  const browser = await launch()
  t.after(() => browser.close())
  const ui = await browser.newPage()
  await ui.setViewport({ width: 1440, height: 900 })
  await ui.goto(base)
  await ui.waitForSelector(`[data-task-id="${task.id}"]`)
  await ui.click(`[data-task-id="${task.id}"]`)
  await ui.click('[data-view="feedback"]')
  await ui.waitForFunction(() => !document.querySelector('[aria-label="Feedback note"]')?.disabled)
  await ui.type('[aria-label="Feedback note"]', 'Example local correction')
  await ui.evaluate(() => [...document.querySelectorAll('#panel button')].find((button) => button.textContent === 'Save feedback').click())
  await ui.waitForFunction(() => document.querySelector('#panel')?.textContent.includes('Feedback saved locally'))
  assert.equal((await call(path)).body[0].text, 'Example local correction')
})

test('training corrects selected fields and remembers only explicitly saved answers', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'job-apply-training-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  let submissions = 0
  const board = createServer((req, res) => {
    if (req.method === 'POST') submissions++
    res.setHeader('Content-Type', 'text/html')
    res.end(`<form method="post"><label for="name">Name</label><input id="name">
      <label for="salary">Salary</label><input id="salary">
      <label for="role">Role</label><select id="role"><option value="a">A</option><option value="b">B</option></select>
      <button type="submit">Submit</button></form>`)
  })
  board.listen(0, '127.0.0.1')
  await once(board, 'listening')
  t.after(() => board.close())
  const app = await createApp({ dataFile: join(dir, 'tasks.json'), launch })
  app.server.listen(0, '127.0.0.1')
  await once(app.server, 'listening')
  t.after(() => app.close())
  const task = await app.store.create({ url: `http://127.0.0.1:${board.address().port}/`, actions: [{ type: 'open' }], autoQueue: true })
  await app.runner.start()
  assert.equal((await app.runner.pageInventories.get(task.id)).length, 1)
  const reloadedInventory = new PageInventoryStore(join(dir, 'page-inventories'))
  assert.equal((await reloadedInventory.get(task.id)).length, 1)
  const serverUrl = `http://127.0.0.1:${app.server.address().port}`
  const base = `${serverUrl}/api/tasks/${task.id}/train`
  const inventories = await (await fetch(`${serverUrl}/api/tasks/${task.id}/inventory`)).json()
  assert.equal(inventories.length, 1)
  assert.equal((await fetch(`${serverUrl}/api/tasks/${task.id}/inventory`, { method: 'POST' })).status, 200)
  const validation = await (await fetch(`${serverUrl}/api/tasks/${task.id}/validation`, { method: 'POST' })).json()
  assert.deepEqual(validation.unanswered.map((field) => field.label), ['Name', 'Salary'])
  const call = async (body) => {
    const response = await fetch(base, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
    return { status: response.status, body: await response.json() }
  }
  const point = async (selector) => app.runner.page.$eval(selector, (element) => {
    const r = element.getBoundingClientRect()
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 }
  })
  let frame = (await call({ operation: 'frame' })).body
  let selected = await call({ operation: 'select', frameToken: frame.token, ...await point('button') })
  assert.equal(selected.status, 400)
  selected = await call({ operation: 'select', frameToken: frame.token, ...await point('#name') })
  assert.equal(selected.body.label, 'Name')
  assert.equal(selected.body.canSave, true)
  assert.equal((await call({ operation: 'apply', token: selected.body.token, value: 'Example answer', save: true })).status, 200)
  assert.equal(await app.runner.page.$eval('#name', (node) => node.value), 'Example answer')
  assert.equal(submissions, 0)
  const reloaded = new TrainingStore(join(dir, 'training.json'))
  await reloaded.load()
  assert.equal(reloaded.get(reloaded.key(new URL(task.url).origin, { tag: 'input', type: 'text', label: 'Name' })), 'Example answer')

  frame = (await call({ operation: 'frame' })).body
  selected = await call({ operation: 'select', frameToken: frame.token, ...await point('#name') })
  assert.equal(selected.body.saved, 'Example answer')
  assert.equal((await call({ operation: 'forget', token: selected.body.token })).status, 200)
  await reloaded.load()
  assert.equal(reloaded.answers.length, 0)
  selected = await call({ operation: 'select', frameToken: frame.token, ...await point('#salary') })
  assert.equal(selected.body.canSave, false)
  assert.equal((await call({ operation: 'apply', token: selected.body.token, value: '123', save: true })).status, 400)
  selected = await call({ operation: 'select', frameToken: frame.token, ...await point('#role') })
  assert.equal((await call({ operation: 'apply', token: selected.body.token, value: 'b', save: false })).status, 200)
  assert.equal(await app.runner.page.$eval('#role', (node) => node.value), 'b')

  const browser = await launch()
  t.after(() => browser.close())
  const ui = await browser.newPage()
  await ui.setViewport({ width: 1440, height: 900 })
  await ui.goto(serverUrl)
  await ui.waitForSelector('.task')
  await ui.click('.task')
  await ui.click('[data-view="training"]')
  await ui.evaluate(() => [...document.querySelectorAll('#panel button')].find((button) => button.textContent === 'Refresh training screen').click())
  await ui.waitForFunction(() => document.querySelector('#panel')?.textContent.includes('Click a text field'))
  await ui.waitForFunction(() => document.querySelector('#screen').naturalWidth > 0)
  const namePoint = await point('#name')
  const imagePoint = await ui.$eval('#screen', (image, point) => {
    const r = image.getBoundingClientRect()
    return {
      x: r.left + image.clientLeft + point.x * image.clientWidth / image.naturalWidth,
      y: r.top + image.clientTop + point.y * image.clientHeight / image.naturalHeight
    }
  }, namePoint)
  await ui.mouse.click(imagePoint.x, imagePoint.y)
  await ui.waitForFunction(() => document.querySelector('input[aria-label="Correction"]') ||
    /stale|changed|inside|Select an enabled/.test(document.querySelector('#panel')?.textContent), { timeout: 5000 })
  assert.ok(await ui.$('input[aria-label="Correction"]'), await ui.$eval('#panel', (node) => node.textContent))
  await ui.type('input[aria-label="Correction"]', 'From workstation')
  await ui.evaluate(() => [...document.querySelectorAll('#panel button')].find((button) => button.textContent === 'Apply correction').click())
  await ui.waitForFunction(() => document.querySelector('#panel')?.textContent.includes('Correction applied'))
  assert.equal(await app.runner.page.$eval('#name', (node) => node.value), 'From workstation')

  frame = (await call({ operation: 'frame' })).body
  await app.runner.page.$eval('#name', (node) => { node.labels[0].textContent = 'Changed name' })
  assert.equal((await call({ operation: 'select', frameToken: frame.token, ...await point('#name') })).status, 409)
  assert.equal(submissions, 0)
  const second = await app.store.create({
    url: task.url, actions: [{ type: 'open' }, { type: 'submit' }], autoQueue: true
  })
  const run = app.runner.start()
  await until(() => app.runner.state().awaitingApproval === second.id)
  app.runner.reject(second.id)
  await run
  assert.equal(second.status, 'failed')
  assert.equal(submissions, 0)
  assert.ok((await app.runner.trainingFrame(second.id)).token)
})

test('a rejected task can rerun with a missed location and stops at review', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'job-apply-correction-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const profilePath = join(dir, 'profile.json')
  await writeFile(profilePath, JSON.stringify({ values: { email: 'sample@example.test' } }))
  let submissions = 0
  const board = createServer((req, res) => {
    if (req.method === 'POST') submissions++
    res.setHeader('Content-Type', 'text/html')
    res.end(`<form method="post"><label>Email<input id="email" type="email" required></label>
      <label>Location<input id="location" role="combobox" required></label><button type="submit">Submit</button></form>`)
  })
  board.listen(0, '127.0.0.1')
  await once(board, 'listening')
  t.after(() => board.close())
  const app = await createApp({ dataFile: join(dir, 'tasks.json'), profilePath, launch })
  app.server.listen(0, '127.0.0.1')
  await once(app.server, 'listening')
  t.after(() => app.close())
  const task = await app.store.create({
    url: `http://127.0.0.1:${board.address().port}/`,
    actions: [
      { type: 'open' }, { type: 'fill', fields: [{ selector: '#email', profileKey: 'email' }] },
      { type: 'screenshot' }, { type: 'submit' }
    ],
    autoQueue: true
  })
  const initialRun = app.runner.start()
  await until(() => app.runner.state().awaitingApproval === task.id)
  assert.equal(await app.runner.page.$eval('#location', (node) => node.value), '')
  app.runner.reject(task.id)
  await initialRun
  assert.equal(task.submitAttempted, false)
  assert.equal(task.status, 'failed')
  const base = `http://127.0.0.1:${app.server.address().port}`
  const scan = await (await fetch(`${base}/api/tasks/${task.id}/correction`)).json()
  const location = scan.fields.find((field) => field.label === 'Location')
  assert.ok(location)
  assert.ok(scan.fields.find((field) => field.label === 'Email').number < location.number)
  await app.runner.page.evaluate(() => {
    const label = document.createElement('label')
    label.id = 'duplicate'
    label.innerHTML = 'Location<input>'
    document.querySelector('form').append(label)
  })
  const stale = await fetch(`${base}/api/tasks/${task.id}/correction`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: scan.token, number: location.number, value: 'Example city' })
  })
  assert.equal(stale.status, 409)
  assert.equal(task.status, 'failed')
  await app.runner.page.$eval('#duplicate', (node) => node.remove())

  const browser = await launch()
  t.after(() => browser.close())
  const ui = await browser.newPage()
  await ui.setViewport({ width: 1440, height: 900 })
  await ui.goto(base)
  await ui.waitForSelector(`[data-task-id="${task.id}"]`)
  await ui.click(`[data-task-id="${task.id}"]`)
  await ui.click('[data-view="correction"]')
  await ui.evaluate(() => [...document.querySelectorAll('#panel button')].find((button) => button.textContent === 'Find fields on the open page').click())
  await ui.waitForSelector('[aria-label="Missed field"]')
  const option = await ui.$eval('[aria-label="Missed field"]', (select) =>
    [...select.options].find((item) => item.textContent.endsWith('Location')).value)
  await ui.select('[aria-label="Missed field"]', option)
  await ui.type('[aria-label="Correct answer"]', 'Example city')
  await ui.evaluate(() => [...document.querySelectorAll('#panel button')].find((button) => button.textContent === 'Save correction and rerun').click())
  await until(() => app.runner.state().awaitingApproval === task.id)
  assert.equal(await app.runner.page.$eval('#email', (node) => node.value), 'sample@example.test')
  assert.equal(await app.runner.page.$eval('#location', (node) => node.value), 'Example city')
  assert.ok(task.pending.some((item) => item.includes('Verify corrected field: Location')))
  assert.equal(submissions, 0)
  assert.doesNotMatch(JSON.stringify(taskContext(task, app.runner.state())), /Example city/)
  app.runner.reject(task.id)
  await app.runner.looping
  assert.equal(submissions, 0)
  task.submitAttempted = true
  await assert.rejects(app.store.enqueue(task.id), /Submission may already have occurred/)
})

test('failure reports contain only an allowed stage', async () => {
  const calls = []
  const report = createFailureReporter('owner/repo', async (...args) => { calls.push(args) })
  await report('fill')
  assert.equal(calls[0][0], 'gh')
  assert.match(calls[0][1].join(' '), /fill failed/)
  assert.doesNotMatch(calls[0][1].join(' '), /private@example\.test/)
  await assert.rejects(report('private error text'), /Invalid failure report stage/)
  assert.equal(calls.length, 1)
  assert.throws(() => createFailureReporter('https://invalid/repo'), /owner\/repository/)
})

test('AI-assisted tasks dismiss browser dialogs and stop without submitting', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'job-apply-assist-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const profilePath = join(dir, 'profile.json')
  await writeFile(profilePath, JSON.stringify({ values: { firstName: 'Jordan' } }))
  const board = createServer((req, res) => {
    res.setHeader('Content-Type', 'text/html')
    res.end(req.url === '/job'
      ? '<a href="/apply">Apply now</a>'
      : '<script>alert("private dialog text")</script><form><input name="first_name"><button type="submit">Submit</button></form>')
  })
  board.listen(0, '127.0.0.1')
  await once(board, 'listening')
  t.after(() => board.close())
  let task
  const app = await createApp({
    profilePath, launch, aiAssist: true,
    planner: async () => {
      assert.equal((await app.runner.pageInventories.get(task.id)).length, 3)
      return [{ index: 0, key: 'firstName' }]
    }
  })
  t.after(() => app.close())
  task = await app.store.create({ url: `http://127.0.0.1:${board.address().port}/job`, autoQueue: true })
  await app.runner.start()
  assert.equal(task.status, 'done')
  assert.equal(await app.runner.page.$eval('[name=first_name]', (input) => input.value), 'Jordan')
  assert.equal(new URL(app.runner.page.url()).pathname, '/apply')
  assert.ok(app.runner.logs.some((entry) => /Opening the application link/.test(entry.message)))
  assert.ok(app.runner.logs.some((entry) => /dismissing/.test(entry.message)))
  assert.ok(!JSON.stringify(app.runner.logs).includes('private dialog text'))
  assert.ok(!task.actions.some((action) => action.type === 'submit'))
})

test('workstation API runs a task row and waits for approval before submit', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'job-apply-app-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await writeFile(join(dir, 'resume.txt'), 'Sample resume')
  await writeFile(join(dir, 'profile.json'), JSON.stringify({
    values: { firstName: 'Jordan', lastName: 'Example', email: 'jordan@example.com', resume: 'resume.txt' }
  }))

  const board = createServer((req, res) => {
    res.setHeader('Content-Type', 'text/html')
    res.end(req.url === '/thanks' ? '<h1 id="confirmation">Thanks</h1>' : `
      <form action="/thanks" method="post">
        <input id="first_name" required><input id="last_name" required>
        <input id="email" type="email" required><input id="phone" type="tel">
        <input id="resume" type="file" required>
        <button type="submit">Submit</button>
      </form>`)
  })
  board.listen(0, '127.0.0.1')
  await once(board, 'listening')
  t.after(() => board.close())
  const jobUrl = `http://127.0.0.1:${board.address().port}/`

  const app = await createApp({ dataFile: join(dir, 'tasks.json'), profilePath: join(dir, 'profile.json'), launch })
  app.server.listen(0, '127.0.0.1')
  await once(app.server, 'listening')
  t.after(() => app.close())
  const base = `http://127.0.0.1:${app.server.address().port}`
  const call = async (path, method = 'GET', body) => {
    const res = await fetch(base + path, { method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body && JSON.stringify(body) })
    return { status: res.status, body: await res.json() }
  }

  assert.equal((await call('/api')).status, 200)
  assert.equal((await call('/api/tasks', 'POST', { url: 'ftp://nope' })).status, 400)
  const html = await fetch(base + '/')
  assert.match(await html.text(), /Workstation/)

  const created = await call('/api/tasks', 'POST', {
    url: jobUrl,
    title: 'Demo',
    actions: [
      { type: 'open' },
      { type: 'fill', fields: greenhouseFields },
      { type: 'screenshot' },
      { type: 'submit', successSelector: '#confirmation' }
    ]
  })
  assert.equal(created.status, 201)
  const id = created.body.id
  assert.equal((await call(`/api/tasks/${id}/approve`, 'POST')).status, 409)

  assert.equal((await call(`/api/tasks/${id}/queue`, 'POST')).status, 202)
  await until(async () => (await call('/api/state')).body.runner.awaitingApproval === id)
  const waiting = (await call(`/api/tasks/${id}`)).body
  assert.deepEqual(waiting.pending, ['phone'])
  assert.deepEqual(waiting.actions.map((a) => a.status), ['done', 'done', 'done', 'running'])
  const frame = await fetch(base + '/api/frame.jpg')
  assert.equal(frame.headers.get('content-type'), 'image/jpeg')

  assert.equal((await call(`/api/tasks/${id}/approve`, 'POST')).status, 200)
  await until(async () => (await call(`/api/tasks/${id}`)).body.status === 'done')
  assert.ok((await call('/api/logs')).body.some((l) => /confirmation appeared/.test(l.message)))
})

test('API rejects foreign hosts and cross-origin writes', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'job-apply-sec-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const app = await createApp({ dataFile: join(dir, 'tasks.json'), profilePath: join(dir, 'profile.json') })
  app.server.listen(0, '127.0.0.1')
  await once(app.server, 'listening')
  t.after(() => app.close())
  const { port } = app.server.address()
  const status = (headers, method = 'GET') => new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path: '/api/tasks', method, headers }, (res) => { res.resume(); resolve(res.statusCode) })
    req.on('error', reject)
    req.end()
  })
  assert.equal(await status({ Host: 'evil.example' }), 403)
  assert.equal(await status({ Origin: 'http://evil.example' }, 'POST'), 403)
  assert.equal(await status({}), 200)
})
