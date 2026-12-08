import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { WorkstationOps } from './workstation-ops.mjs'

const host = 'jobs.example'
const hour = 60 * 60 * 1000

async function store(t) {
  const dir = await mkdtemp(join(tmpdir(), 'workstation-ops-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = join(dir, 'ops.json')
  return { dir, file, ops: await WorkstationOps.open({ file }) }
}

function event(index, fields = {}) {
  return { host, jobId: `job-${index}`, runId: `run-${index}`, outcome: 'observed', ...fields }
}

test('only consecutive verified clean completions at the current tier earn promotion', async (t) => {
  const { file, ops } = await store(t)
  await ops.record(event(1, { verified: true }))
  await ops.record(event(2, { verified: true }))
  await ops.record(event(3))
  assert.equal(ops.host(host).clean, 2)
  assert.equal(ops.host(host).tier, 0)

  await ops.record(event(4, { verified: true, tier: 1 }))
  await ops.record(event(5, { verified: true, tier: 0 }))
  await ops.record(event(6, { verified: true, tier: 0 }))
  assert.equal(ops.host(host).tier, 0)
  const reopened = await WorkstationOps.open({ file })
  assert.equal((await reopened.record(event(7, { verified: true, tier: 0 }))).tier, 1)
})

test('concurrent retries and multiple outcomes of one run count as one failure strike', async (t) => {
  const { file, ops } = await store(t)
  const failure = event(1, { outcome: 'failed', reason: 'validation' })
  await Promise.all([ops.record(failure), ops.record(failure)])
  await ops.record({ ...failure, outcome: 'escalated' })
  const reopened = await WorkstationOps.open({ file })
  await reopened.record(failure)
  assert.equal(reopened.host(host).strikes, 1)
  assert.equal(reopened.host(host).escalations, 1)
  assert.deepEqual(reopened.status().events.map(({ outcome }) => outcome), ['failed', 'escalated'])
})

test('a later escalation of an already-counted failure preserves the next runs’ clean streak', async (t) => {
  const { ops } = await store(t)
  await ops.record(event(1, { outcome: 'failed', reason: 'validation' }))
  await ops.record(event(2, { verified: true }))
  await ops.record(event(1, { outcome: 'escalated', reason: 'validation' }))
  await ops.record(event(3, { verified: true }))
  await ops.record(event(4, { verified: true }))
  assert.equal(ops.host(host).tier, 1)
})

test('demotion and breaker track different streaks, and resume clears the breaker after restart', async (t) => {
  const { file, ops } = await store(t)
  for (const index of [1, 2, 3]) await ops.record(event(index, { verified: true }))
  await ops.record(event(4, { outcome: 'failed', reason: 'transport' }))
  await ops.record(event(5, { outcome: 'escalated', reason: 'validation' }))
  assert.equal(ops.host(host).tier, 0)
  assert.equal(ops.host(host).strikes, 1)
  await ops.record(event(6, { outcome: 'failed', reason: 'validation' }))
  assert.equal(ops.host(host).held, false)
  await ops.record(event(7, { host: 'other.example', outcome: 'failed', reason: 'validation' }))
  await ops.record(event(8, { outcome: 'escalated', reason: 'validation' }))

  const reopened = await WorkstationOps.open({ file })
  assert.equal(reopened.host(host).held, true)
  assert.equal(reopened.host(host).reason, 'validation')
  assert.equal(reopened.host('other.example').strikes, 1)
  await reopened.resume('JOBS.EXAMPLE.')
  const resumed = (await WorkstationOps.open({ file })).host(host)
  assert.equal(resumed.held, false)
  assert.equal(resumed.strikes, 0)
  assert.equal(resumed.reason, null)
})

test('verified heals count once per run and healed completions cannot qualify as clean', async (t) => {
  const { ops } = await store(t)
  await ops.record(event(1, { outcome: 'healed', verified: true, tier: 0 }))
  await ops.record(event(1, { outcome: 'healed', verified: true, tier: 0 }))
  await ops.record(event(1, { outcome: 'submitted', verified: true, tier: 0 }))
  await ops.record(event(2, { outcome: 'healed', tier: 2 }))
  assert.equal(ops.host(host).clean, 0)
  assert.equal(ops.host(host).heals, 1)
  assert.equal(ops.host(host).lastHealTier, 0)
})

test('events age out of the projection and persisted history after 90 days', async (t) => {
  const { file } = await store(t)
  let time = Date.parse('2026-09-01T00:00:00.000Z')
  const ops = await WorkstationOps.open({ file, now: () => time })
  await ops.record(event(1, { verified: true }))
  time += 90 * 24 * hour
  assert.equal(ops.status().events.length, 1)
  time += hour
  assert.equal(ops.status().events.length, 0)
  await ops.record(event(2, { outcome: 'parked' }))

  const reopened = await WorkstationOps.open({ file, now: () => time })
  assert.deepEqual(reopened.status().events, [{
    jobId: 'job-2', host, outcome: 'parked', at: '2026-11-30T01:00:00.000Z', tier: 0, reason: null,
  }])
  assert.equal(reopened.host(host).clean, 0)
})

test('malformed host lookups return T0, and malformed writes never create a host', async (t) => {
  const { ops } = await store(t)
  for (const name of ['__proto__', 'https://jobs.example', 'jobs.example/path', 'jobs..example']) {
    assert.equal(ops.host(name).tier, 0)
    await assert.rejects(ops.record(event(1, { host: name })), { status: 400 })
    await assert.rejects(ops.resume(name), { status: 400 })
  }
  assert.deepEqual(ops.status(), { hosts: {}, events: [] })
})

test('a failed atomic write publishes no state and a later write can recover', async (t) => {
  const { dir } = await store(t)
  const destination = join(dir, 'data')
  const ops = await WorkstationOps.open({ file: join(destination, 'ops.json') })
  await writeFile(destination, 'A file blocks the store directory')
  await assert.rejects(ops.record(event(1, { verified: true })))
  assert.deepEqual(ops.status(), { hosts: {}, events: [] })
  await rm(destination)
  await ops.record(event(1, { verified: true }))
  assert.equal(ops.host(host).clean, 1)
})
