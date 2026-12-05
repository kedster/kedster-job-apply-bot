import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer, request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import puppeteer from 'puppeteer'
import { createApp } from './server.mjs'
import { greenhouseFields } from './greenhouse.mjs'
import { TaskStore } from './tasks.mjs'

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
  await until(async () => (await call(`/api/tasks/${id}`)).body.status === 'awaiting_approval')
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
