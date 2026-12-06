import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Funnel } from './funnel.mjs'
import { TaskStore } from './tasks.mjs'
import { WorkstationContract } from './workstation-contract.mjs'
import { Recorder } from './recorder.mjs'

test('basic app contract stores versioned jobs, claims, flags, and notifications', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'workstation-contract-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const options = {
    funnel: new Funnel({ tasks: new TaskStore() }),
    file: join(dir, 'contract.json'),
    flagFile: join(dir, 'flags.json'),
    now: () => 1_000_000
  }
  let store = new WorkstationContract(options)
  const call = (tool, input) => store.call(tool, input)
  assert.deepEqual(await call('job.canonicalize', { url: 'https://jobs.example/posting/?utm_source=mail#form' }),
    { schema: 1, url: 'https://jobs.example/posting' })
  const job = await call('job.create', { url: 'https://jobs.example/posting', source: 'bookmark' })
  assert.equal(job.schema, 1)
  assert.equal(job.source, 'bookmark')
  assert.deepEqual(job.external_ids, [])
  assert.equal(job.prior_job_id, null)
  assert.equal((await call('job.get', { id: job.id })).id, job.id)
  assert.equal((await call('job.state', { id: job.id })).state, 'Imported')
  await assert.rejects(call('job.create', { url: 'https://jobs.example/posting?utm_source=another' }), { status: 409 })
  options.funnel.get(job.id).createdAt = new Date(Date.now() - 181 * 86_400_000).toISOString()
  const repost = await call('job.create', { url: 'https://jobs.example/posting?utm_source=another' })
  assert.equal(repost.prior_job_id, job.id)
  assert.notEqual(repost.id, job.id)

  assert.deepEqual(await call('flag.get', { host: 'jobs.example', name: 'extension.fill' }),
    { schema: 1, host: 'jobs.example', name: 'extension.fill', value: false })
  await writeFile(options.flagFile, JSON.stringify({ schema: 1, hosts: { 'jobs.example': { 'extension.fill': true } } }))
  assert.equal((await call('flag.get', { host: 'jobs.example', name: 'extension.fill' })).value, true)
  const coordinates = { tabId: 'chrome-tab', jobId: job.id, host: 'jobs.example' }
  await assert.rejects(call('claim.acquire', { ...coordinates, writer: 'extension' }), { status: 403 })
  const [first, second] = await Promise.allSettled([
    call('claim.acquire', { ...coordinates, writer: 'basic' }),
    call('claim.acquire', { ...coordinates, writer: 'basic' })
  ])
  assert.equal(first.status, 'fulfilled')
  assert.equal(first.value.schema, 1)
  assert.equal(second.status, 'rejected')
  assert.equal(second.reason.status, 409)

  const notification = await call('notify', { jobId: job.id, channel: 'drawer', kind: 'held', message: 'Operator review required.' })
  assert.equal(notification.schema, 1)
  store = new WorkstationContract(options)
  await assert.rejects(call('claim.release', { tabId: coordinates.tabId, token: 'wrong' }), { status: 409 })
  assert.equal((await call('claim.release', { tabId: coordinates.tabId, token: first.value.token })).status, 'released')
  assert.equal((await call('claim.acquire', { ...coordinates, writer: 'basic' })).status, 'active')
  const history = await store.snapshot()
  assert.deepEqual(history.flagReads.map((item) => item.value), [false, true])
  assert.deepEqual(history.notifications, [notification])
  assert.ok(history.claims.every((item) => item.schema === 1))
})

test('contract fixtures persist files, resolve reuse, read saved answers, and close traces', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'workstation-artifact-contract-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const funnel = new Funnel({ tasks: new TaskStore(), profilePath: join(dir, 'profile.json') })
  const recorder = new Recorder(join(dir, 'traces'))
  const options = { funnel, recorder, file: join(dir, 'contract.json') }
  let store = new WorkstationContract(options)
  const call = (tool, input) => store.call(tool, input)
  const [first, second] = await Promise.all([
    call('job.create', { url: 'https://jobs.example/one' }),
    call('job.create', { url: 'https://jobs.example/two' })
  ])
  const contentBase64 = Buffer.from('Fixture résumé').toString('base64')
  const file = await call('file.put', { jobId: first.id, kind: 'resume', name: 'fixture.txt', contentBase64 })
  assert.equal(file.schema, 1)
  const alias = await call('file.put', { jobId: second.id, kind: 'resume', reused_from: file.id })
  assert.equal(alias.reused_from, file.id)
  store = new WorkstationContract(options)
  assert.deepEqual((await call('file.list', { jobId: second.id })).files, [alias])
  const resolved = await call('file.get', { id: alias.id })
  assert.equal(resolved.contentBase64, contentBase64)
  assert.equal(resolved.resolvedId, file.id)
  funnel.answers.website = 'https://portfolio.example/'
  assert.equal((await call('answer.get', { jobId: first.id, key: 'website' })).value, 'https://portfolio.example/')
  const trace = await call('trace.open', { jobId: first.id })
  assert.equal(trace.schema, 1)
  const event = await call('trace.append', { jobId: first.id, traceId: trace.id, event: 'input', value: 'never saved' })
  assert.equal(event.value, '[REDACTED]')
  const closed = await call('trace.close', { jobId: first.id, traceId: trace.id, outcome: 'abandoned' })
  assert.equal(closed.outcome, 'abandoned')
  await assert.rejects(call('trace.append', { jobId: first.id, traceId: trace.id, event: 'click' }), { status: 409 })
})
