import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { WorkstationImports } from './workstation-imports.mjs'

async function fixture(t, options = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'workstation-imports-'))
  const file = join(directory, 'settings.json')
  const services = []
  t.after(async () => {
    await Promise.all(services.map((service) => service.close()))
    await rm(directory, { recursive: true })
  })
  const open = async () => {
    const service = await WorkstationImports.open({ file, available: () => true, ...options })
    services.push(service)
    return service
  }
  return { service: await open(), open }
}

test('binds Kedster credentials to their configured endpoint and hides them in status', async (t) => {
  const connections = []
  const { service, open } = await fixture(t, {
    kedsterMcp: { endpoint: 'https://original.example/mcp', token: 'environment-secret' },
    createReader(connection) {
      connections.push(connection)
      return {
        readRecentJobs: async () => [{ id: 'recent' }],
        readPosting: async (id) => ({ id })
      }
    }
  })
  assert.equal(service.status().kedster.configured, true)
  assert.deepEqual(await service.previewKedster(), { jobs: [{ id: 'recent' }] })
  await service.configure({ kedster: { endpoint: 'https://original.example/new-mcp?connection=private', token: '' } })
  assert.equal(service.status().kedster.configured, false)
  assert.equal(service.status().kedster.endpoint, 'https://original.example/new-mcp')
  await assert.rejects(service.previewKedster(), { status: 503 })
  assert.equal(await service.readPosting('recent'), undefined)
  await service.configure({ kedster: { token: 'replacement-secret' } })
  assert.deepEqual(await service.readPosting('recent'), { id: 'recent' })
  await service.close()
  const reloaded = await open()
  assert.equal(reloaded.status().kedster.configured, true)
  assert.deepEqual(connections.at(-1), { endpoint: 'https://original.example/new-mcp?connection=private', token: 'replacement-secret' })
  assert.doesNotMatch(JSON.stringify(reloaded.status()), /environment-secret|replacement-secret/)
  await assert.rejects(reloaded.configure({ kedster: { endpoint: 'https://user:password@example.test/mcp' } }), { status: 400 })
  await reloaded.configure({ kedster: { endpoint: '' } })
  assert.deepEqual(connections.at(-1), { endpoint: 'https://original.example/mcp', token: 'environment-secret' })
})

test('keeps a run single-flight and pauses its import when the search session ends', async (t) => {
  let active = true
  let started = 0
  let imported = 0
  const rows = [{ board: 'example', title: 'Engineer', url: 'https://example.test/jobs/1' }]
  const search = Promise.withResolvers()
  const { service } = await fixture(t, {
    available: () => active,
    search(input) {
      assert.deepEqual(input, { boards: ['example'], titles: ['Engineer'], locations: [], remoteOnly: false })
      started++
      return search.promise
    },
    importPostings() { imported++; return { imported: 1, skipped: [] } }
  })
  assert.equal(service.status().auto.enabled, false)
  await assert.rejects(service.configure({ auto: { intervalMinutes: 14 } }), { status: 400 })
  await service.configure({ auto: { source: 'greenhouse', greenhouse: { boards: ['example'], titles: ['Engineer'] } } })
  const first = service.run()
  const second = service.run()
  assert.equal(first, second)
  assert.equal(service.status().auto.running, true)
  await Promise.resolve()
  assert.equal(started, 1)
  active = false
  service.wake()
  active = true
  service.wake()
  search.resolve({ jobs: rows })
  await assert.rejects(first, { status: 409 })
  assert.equal(imported, 0)
  assert.equal(service.status().auto.running, false)
})

test('runs an overdue board import when the search session resumes and persists its outcome', async (t) => {
  let active = false
  let time = Date.parse('2026-12-07T12:00:00Z')
  const finished = Promise.withResolvers()
  const postings = [{ title: 'Analyst', url: 'https://example.test/jobs/1' }]
  const { service, open } = await fixture(t, {
    available: () => active,
    now: () => time,
    collect(url, maxJobs) {
      assert.equal(url, 'https://example.test/jobs')
      assert.equal(maxJobs, 4)
      return postings
    },
    importPostings(rows) {
      assert.deepEqual(rows, postings)
      return { imported: 1, skipped: [{ reason: 'Duplicate posting.' }] }
    },
    onChange(status) { if (status.auto.lastRun?.imported === 1) finished.resolve(status) }
  })
  await service.configure({ auto: { enabled: true, intervalMinutes: 15, source: 'board', board: { url: 'https://example.test/jobs', maxJobs: 4 } } })
  assert.equal(service.status().auto.waitingForSession, true)
  assert.equal(service.status().auto.nextRunAt, '2026-12-07T12:15:00.000Z')
  time += 16 * 60_000
  active = true
  service.wake()
  const status = await finished.promise
  assert.equal(status.auto.running, false)
  assert.equal(status.auto.lastRun.skipped, 1)
  assert.equal(status.auto.nextRunAt, '2026-12-07T12:31:00.000Z')
  await service.close()
  const reloaded = await open()
  assert.equal(reloaded.status().auto.lastRun.imported, 1)
  assert.equal(reloaded.status().auto.nextRunAt, status.auto.nextRunAt)
})
