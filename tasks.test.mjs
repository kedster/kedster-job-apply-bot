import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createApp } from './server.mjs'
import { TaskManager, validateActions, validateUrl } from './tasks.mjs'

const fakeLaunch = (calls) => () => ({
  connected: true,
  newPage: async () => {
    let current = ''
    return {
    goto: async (url) => { current = url; calls.push(['goto', url]) },
    url: () => current,
    title: async () => 'Example job',
    screenshot: async () => 'ZnJhbWU=',
    isClosed: () => false,
    close: async () => {}
    }
  },
  close: async () => {}
})

async function setup(t) {
  const dir = await mkdtemp(join(tmpdir(), 'job-apply-tasks-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const calls = []
  const manager = new TaskManager({ storePath: join(dir, 'tasks.json'), launch: fakeLaunch(calls) })
  t.after(() => manager.close())
  return { manager, calls, dir }
}

test('validation rejects unsafe URLs and bad action lists', () => {
  assert.throws(() => validateUrl('http://example.com'))
  assert.throws(() => validateUrl('file:///etc/passwd'))
  assert.equal(validateUrl('http://127.0.0.1:8080/x'), 'http://127.0.0.1:8080/x')
  assert.throws(() => validateActions(['fill'], 'https://example.com'))
  assert.throws(() => validateActions(['open', 'explode'], 'https://example.com'))
  assert.deepEqual(validateActions(undefined, 'https://example.com'), ['open', 'screenshot'])
})

test('queue runs tasks in order, persists them, and emits frames', async (t) => {
  const { manager, calls, dir } = await setup(t)
  const frames = []
  manager.on('frame', (frame) => frames.push(frame))
  await manager.add({ url: 'https://example.com/a' })
  await manager.add({ url: 'https://example.com/b' })
  await manager.runQueue()
  assert.deepEqual(calls.map((c) => c[1]), ['https://example.com/a', 'https://example.com/b'])
  assert.deepEqual(manager.tasks.map((task) => task.status), ['done', 'done'])
  assert.ok(frames.length > 0)

  const reloaded = new TaskManager({ storePath: join(dir, 'tasks.json') })
  await reloaded.load()
  assert.equal(reloaded.tasks.length, 2)
})

test('submit waits for approval and rejection fails the task', async (t) => {
  const { manager } = await setup(t)
  const task = await manager.add({ url: 'https://job-boards.greenhouse.io/x/jobs/1', actions: ['open', 'submit'] })
  const running = manager.runTask(task.id)
  while (manager.review?.taskId !== task.id) await new Promise((r) => setTimeout(r, 10))
  assert.equal(task.status, 'review')
  await manager.approve(task.id, false)
  await running
  assert.equal(task.status, 'failed')
  assert.match(task.error, /not approved/)
})

test('HTTP API adds tasks, guards host and content type', async (t) => {
  const { manager } = await setup(t)
  const server = createApp(manager)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  const base = `http://127.0.0.1:${server.address().port}`
  const headers = { 'Content-Type': 'application/json' }

  const created = await fetch(`${base}/api/tasks`, { method: 'POST', headers, body: JSON.stringify({ url: 'https://example.com/j' }) })
  assert.equal(created.status, 201)
  const state = await (await fetch(`${base}/api/state`)).json()
  assert.equal(state.tasks.length, 1)

  const bad = await fetch(`${base}/api/tasks`, { method: 'POST', headers, body: JSON.stringify({ url: 'http://example.com' }) })
  assert.equal(bad.status, 400)
  const noType = await fetch(`${base}/api/tasks`, { method: 'POST', body: '{}' })
  assert.equal(noType.status, 415)
  const crossOrigin = await fetch(`${base}/api/queue/stop`, { method: 'POST', headers: { ...headers, Origin: 'https://evil.example' }, body: '{}' })
  assert.equal(crossOrigin.status, 403)
  assert.equal((await fetch(`${base}/`)).status, 200)
})
