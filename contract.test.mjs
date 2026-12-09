import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { Funnel } from './funnel.mjs'
import { TaskStore } from './tasks.mjs'
import { WorkstationContract } from './workstation-contract.mjs'
import { Recorder } from './recorder.mjs'
import { createApp } from './server.mjs'
import { selectAvailableOption } from './browser-fields.mjs'

test('shared creation rejects submission history and does not return a mutable store record', async () => {
  const funnel = new Funnel({ tasks: new TaskStore() })
  const contract = new WorkstationContract({ funnel })
  for (const key of ['submittedAt', 'submitted_at']) await assert.rejects(contract.call('job.create', { url: 'https://jobs.example/forged-' + key, [key]: '2030-01-01T00:00:00Z' }), { status: 400 })
  const result = await contract.call('job.create', { url: 'https://jobs.example/immutable-create' })
  result.submittedAt = '2030-01-01T00:00:00Z'; result.answers.forged = 'do not store'
  const read = await contract.call('job.get', { id: result.id })
  assert.equal(read.submitted_at, null)
  assert.equal(read.answers.forged, undefined)
})

test('shared submission timestamp is immutable across transitions and reload', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'contract-submitted-at-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const options = { file: join(dir, 'funnel.json'), tasks: new TaskStore() }
  const funnel = new Funnel(options)
  const contract = new WorkstationContract({ funnel })
  const job = await funnel.create({ url: 'https://www.linkedin.com/jobs/view/1234567890' }, { review: false })
  assert.equal((await contract.call('job.get', { id: job.id })).submitted_at, null)
  await funnel.trackLinkedInApplied(['1234567890'], [])
  const first = (await contract.call('job.get', { id: job.id })).submitted_at
  assert.equal(first, job.submittedAt)
  assert.equal(Number.isFinite(Date.parse(first)), true)
  await contract.call('job.update', { id: job.id, patch: { notes: 'Reviewed after submission' } })
  await funnel.trackLinkedInApplied(['1234567890'], [])
  assert.equal((await contract.call('job.state', { id: job.id })).submitted_at, first)
  assert.equal((await contract.call('job.list')).jobs[0].submitted_at, first)
  await assert.rejects(contract.call('job.update', { id: job.id, patch: { submitted_at: '2030-01-01T00:00:00Z' } }), { status: 400 })
  await assert.rejects(contract.call('job.state', { id: job.id, submitted_at: '2030-01-01T00:00:00Z' }), { status: 400 })
  const restored = new Funnel(options)
  await restored.load()
  assert.equal((await new WorkstationContract({ funnel: restored }).call('job.get', { id: job.id })).submitted_at, first)
})

test('generated file provenance survives persistence and byte reuse without relabeling uploads', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'contract-generated-file-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const options = { file: join(dir, 'contract.json') }
  let contract = new WorkstationContract(options)
  const input = { jobId: 'fixture-job', kind: 'cover_letter', name: 'letter.txt', contentBase64: Buffer.from('Fictional cover letter.').toString('base64'),
    model: 'provider-model-version', requestedModel: 'requested-alias', generatedAt: '2026-12-09T12:00:00.000Z' }
  const file = await contract.call('file.put', input)
  assert.equal(file.model, input.model)
  assert.equal(file.requestedModel, input.requestedModel)
  contract = new WorkstationContract(options)
  const reused = await contract.call('file.put', { jobId: 'other-job', kind: input.kind, reused_from: file.id })
  assert.equal(reused.model, input.model)
  assert.equal(reused.generatedAt, input.generatedAt)
  assert.equal((await contract.call('file.get', { id: reused.id })).model, input.model)
  await assert.rejects(contract.call('file.put', { ...input, generatedAt: 'yesterday' }), { status: 400 })
  await assert.rejects(contract.call('file.put', { ...input, model: { invented: true } }), { status: 400 })
  await assert.rejects(contract.call('file.put', { jobId: 'other-job', kind: input.kind, reused_from: file.id, model: 'rewritten-model' }), { status: 400 })
  const upload = await contract.call('file.put', { jobId: 'fixture-job', kind: 'resume', name: 'uploaded.pdf', contentBase64: Buffer.from('Uploaded bytes').toString('base64') })
  assert.equal(upload.model, null)
  assert.equal(upload.generatedAt, null)
})

test('job.list filters and paginates without exposing mutable store records', async () => {
  const funnel = new Funnel({ tasks: new TaskStore() })
  const contract = new WorkstationContract({ funnel })
  for (const title of ['Platform Engineer', 'Data Engineer', 'Accountant']) await contract.call('job.create', { url: 'https://jobs.example/' + encodeURIComponent(title), title })
  const page = await contract.call('job.list', { search: 'engineer', limit: 1 })
  assert.equal(page.total, 2)
  assert.equal(page.jobs.length, 1)
  assert.equal(page.nextOffset, 1)
  const next = await contract.call('job.list', { search: 'engineer', offset: page.nextOffset, limit: 1 })
  assert.notEqual(next.jobs[0].id, page.jobs[0].id)
  assert.equal(next.nextOffset, null)
  assert.equal((await contract.call('job.list', { state: 'Ready' })).total, 0)
  page.jobs[0].answers.changed = 'Do not mutate the store'
  assert.equal(funnel.get(page.jobs[0].id).answers.changed, undefined)
  await assert.rejects(contract.call('job.list', { limit: 0 }), { status: 400 })
  await assert.rejects(contract.call('job.list', { state: 'Invented' }), { status: 400 })
})

test('job.update and answer.put reuse record guards and survive reload', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'contract-write-handlers-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const profilePath = join(dir, 'profile.json')
  await writeFile(profilePath, JSON.stringify({ values: {} }))
  const options = { file: join(dir, 'funnel.json'), tasks: new TaskStore(), profilePath,
    checkLink: async () => ({ status: 'valid' }), discover: async () => ({ title: 'Role', questions: [{ key: 'reason', label: 'Why this role?', type: 'textarea', required: true }] }) }
  const funnel = new Funnel(options)
  const contract = new WorkstationContract({ funnel })
  const job = await contract.call('job.create', { url: 'https://jobs.example/answers' }, { review: true })
  await funnel.settled()
  await contract.call('job.update', { id: job.id, patch: { notes: 'Reviewed through the shared contract' } })
  const saved = await contract.call('answer.put', { jobId: job.id, key: 'reason', value: 'My build and reliability experience.' })
  assert.equal(saved.value, 'My build and reliability experience.')
  assert.equal((await contract.call('job.get', { id: job.id })).notes, 'Reviewed through the shared contract')
  await assert.rejects(contract.call('job.update', { id: job.id, patch: { stage: 'Submitted', submittedAt: 'fake' } }), { status: 400 })
  await assert.rejects(contract.call('answer.put', { jobId: job.id, key: 'unknown', value: 'No invented fields' }), { status: 400 })
  const reopened = new Funnel(options)
  await reopened.load()
  assert.equal((await new WorkstationContract({ funnel: reopened }).call('answer.get', { jobId: job.id, key: 'reason' })).value, saved.value)
  await funnel.closeDiscovery()
  await reopened.closeDiscovery()
})

test('trace.get returns only the requested owner trace and excludes a seeded secret', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'contract-trace-read-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const funnel = new Funnel({ tasks: new TaskStore() })
  const recorder = new Recorder(join(dir, 'traces'))
  let contract = new WorkstationContract({ funnel, recorder })
  const first = await contract.call('job.create', { url: 'https://jobs.example/first' })
  const other = await contract.call('job.create', { url: 'https://jobs.example/other' })
  const trace = await contract.call('trace.open', { jobId: first.id })
  await contract.call('trace.append', { jobId: first.id, traceId: trace.id, event: 'input', selector: '#email', value: 'SEEDED_SECRET_DO_NOT_PERSIST_123' })
  await contract.call('trace.close', { jobId: first.id, traceId: trace.id, outcome: 'abandoned' })
  contract = new WorkstationContract({ funnel, recorder: new Recorder(join(dir, 'traces')) })
  const read = await contract.call('trace.get', { jobId: first.id, traceId: trace.id })
  assert.equal(read.meta.id, trace.id)
  assert.equal(read.events.length, 1)
  assert.equal(read.events[0].value, '[REDACTED]')
  assert.equal(JSON.stringify(read).includes('SEEDED_SECRET'), false)
  await assert.rejects(contract.call('trace.get', { jobId: other.id, traceId: trace.id }), { status: 404 })
})

test('dropdown abort after eligibility lookup prevents a late field write', async () => {
  const controller = new AbortController()
  let calls = 0
  const element = { evaluate: async () => {
    calls++
    controller.abort(new Error('Writer lease lost'))
    return 'Location'
  } }
  await assert.rejects(selectAvailableOption(element, 'Remote', controller.signal), /Writer lease lost/)
  assert.equal(calls, 1)
})

test('writer leases renew for 90 seconds and reject stale tokens', async () => {
  let time = 1000
  const store = new WorkstationContract({ now: () => time })
  const input = { jobId: 'lease-job', tabId: 'cdp-target', host: 'example.test', writer: 'basic' }
  const lease = await store.call('claim.acquire', input)
  assert.equal(lease.expiresAt, time + 90_000)
  time += 30_000
  await assert.rejects(store.call('claim.renew', { jobId: input.jobId, token: 'wrong' }), { status: 409 })
  const renewed = await store.call('claim.renew', { jobId: input.jobId, token: lease.token })
  assert.equal(renewed.token, lease.token)
  assert.equal(renewed.expiresAt, time + 90_000)
  time += 90_000
  await assert.rejects(store.call('claim.renew', { jobId: input.jobId, token: lease.token }), { status: 409 })
  await assert.rejects(store.call('claim.release', { tabId: input.tabId, token: lease.token }), { status: 409 })
})

test('expired persisted leases recover the linked task once and prevent automatic requeue', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'claim-recovery-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  let time = Date.now()
  const tasks = new TaskStore(join(dir, 'tasks.json'))
  const task = await tasks.create({ url: 'https://example.test/job', actions: [{ type: 'open' }] })
  const funnel = new Funnel({ tasks })
  const options = { funnel, file: join(dir, 'claims.json'), now: () => time }
  const store = new WorkstationContract(options)
  await store.call('claim.acquire', { jobId: task.id, tabId: 'target', host: 'example.test', writer: 'basic' })
  time += 90_001
  const restarted = new WorkstationContract(options)
  await assert.rejects(restarted.call('claim.acquire', { jobId: 'other-job', tabId: 'target', host: 'example.test', writer: 'basic' }), { status: 409 })
  await restarted.reapExpiredClaims()
  assert.equal(task.status, 'operator_filled')
  assert.match(task.attention, /claim expired/i)
  assert.deepEqual(await restarted.activeClaims(), [])
  await assert.rejects(tasks.enqueue(task.id), { status: 409 })
  await assert.rejects(tasks.update(task.id, { actions: [{ type: 'open' }] }), { status: 409 })
  await assert.rejects(restarted.call('claim.acquire', { jobId: task.id, tabId: 'other-target', host: 'example.test', writer: 'basic' }), { status: 409 })
  const updated = task.updatedAt
  await tasks.setStatus(task, 'awaiting_approval', { attention: 'Late result from the former writer' })
  assert.equal(task.status, 'operator_filled')
  assert.match(task.attention, /claim expired/i)
  await restarted.reapExpiredClaims()
  assert.equal(task.updatedAt, updated)
  assert.equal((await restarted.snapshot()).claims.at(-1).status, 'expired')
})

test('a renewal and expiry sweep serialize without expiring a renewed lease', async () => {
  let time = 0
  const store = new WorkstationContract({ now: () => time })
  const lease = await store.call('claim.acquire', { jobId: 'race-job', tabId: 'target', host: 'example.test', writer: 'basic' })
  time = 89_000
  await Promise.all([store.call('claim.renew', { jobId: lease.jobId, token: lease.token }), store.reapExpiredClaims()])
  time = 91_000
  await store.reapExpiredClaims()
  assert.equal((await store.activeClaims()).length, 1)
})

test('workstation imports Kedster captures once over MCP and discovers them in the background', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'workstation-kedster-import-'))
  const captured = { id: 'captured', url: 'https://jobs.example/new', title: 'Platform Engineer', company: 'Example', state: 'captured' }
  const records = [
    captured,
    { ...captured, id: 'existing', url: 'https://jobs.example/local?utm_source=mail' },
    { ...captured, id: 'held', url: 'https://jobs.example/held', state: 'HELD' },
    { ...captured, id: 'submitted', url: 'https://jobs.example/submitted', state: 'submitted' }
  ]
  let schema = 1
  const remote = createServer(async (request, response) => {
    if (request.headers.authorization !== 'Bearer fixture-kedster-token') return response.writeHead(401).end()
    const server = new McpServer({ name: 'kedster-fixture', version: '1.0.0' })
    server.registerTool('job.get', {}, async () => ({
      content: [], structuredContent: { schema, jobs: records }
    }))
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })
    response.on('close', () => { void server.close() })
    await server.connect(transport)
    await transport.handleRequest(request, response)
  })
  remote.listen(0, '127.0.0.1')
  await once(remote, 'listening')
  const options = { dataFile: join(dir, 'tasks.json'), checkLink: async () => ({ status: 'sign_in', detail: 'Fixture sign-in.' }), kedsterMcp: {
    endpoint: `http://127.0.0.1:${remote.address().port}/mcp`, token: 'fixture-kedster-token'
  } }
  let app = await createApp(options)
  t.after(async () => {
    await app.close()
    remote.closeAllConnections()
    await new Promise((resolve) => remote.close(resolve))
    await rm(dir, { recursive: true, force: true })
  })
  const start = async () => {
    app.server.listen(0, '127.0.0.1')
    await once(app.server, 'listening')
    return `http://127.0.0.1:${app.server.address().port}`
  }
  let base = await start()
  const pull = () => fetch(`${base}/api/funnel/import-kedster`, { method: 'POST' })
  const { id: localId } = await app.funnel.create({ url: 'https://jobs.example/local' }, { review: false })
  const response = await pull()
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), { imported: 1, skipped: 3 })
  const job = app.funnel.list().find((entry) => entry.id !== localId)
  await app.funnel.settled()
  assert.equal(job.title, 'Platform Engineer')
  assert.equal(job.company, 'Example')
  assert.equal(job.stage, 'Needs Review')
  assert.equal(job.discoveryWork.status, 'needs_review')
  assert.deepEqual(job.external_ids, ['kedster:captured'])
  assert.equal(app.store.list().length, 0)
  await app.close()

  app = await createApp(options)
  base = await start()
  assert.deepEqual(await (await pull()).json(), { imported: 0, skipped: 4 })
  assert.equal(app.funnel.list().length, 2)
  schema = 2
  assert.equal((await pull()).status, 502)
  assert.equal(app.funnel.list().length, 2)
})

test('funnel migration preserves historical jobs and answers and is safe to rerun', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'workstation-legacy-funnel-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = join(dir, 'funnel.json')
  const historical = {
    id: 'historical-job', url: 'https://jobs.example/previous/?utm_source=mail#form',
    stage: 'Submitted', taskId: 'historical-task', createdAt: '2026-01-01T00:00:00Z',
    answers: { website: 'https://personal.example/' }, discovery: { questions: [] },
    files_used: [{ id: 'historical-file', kind: 'resume', version: 2 }]
  }
  const current = {
    schema: 1, id: 'current-job', url: 'https://jobs.example/current', stage: 'Imported',
    source: 'bookmark', prior_job_id: historical.id, external_ids: ['board:42'], files_used: [],
    dedupe: { schema: 1, key: 'https://jobs.example/current', windowDays: 180 }
  }
  const answers = { website: 'https://saved.example/' }
  const extra = { importedBy: 'original workstation' }
  await writeFile(file, JSON.stringify({ jobs: [historical, current], answers, extra }))

  const options = { file, tasks: new TaskStore(), profilePath: join(dir, 'profile.json') }
  const funnel = new Funnel(options)
  await funnel.load()
  const store = new WorkstationContract({ funnel })
  const migrated = {
    ...historical, schema: 1, source: null, prior_job_id: null, external_ids: [],
    dedupe: { schema: 1, key: 'https://jobs.example/previous', windowDays: 180 },
    files_used: [{ ...historical.files_used[0], schema: 1 }]
  }
  assert.deepEqual(await store.call('job.get', { id: historical.id }), { ...migrated, submitted_at: null })
  assert.equal((await store.call('answer.get', { jobId: historical.id, key: 'website' })).value, historical.answers.website)
  assert.equal((await store.call('answer.get', { jobId: current.id, key: 'website' })).value, answers.website)
  const saved = await readFile(file, 'utf8')
  assert.deepEqual(JSON.parse(saved), { schema: 1, jobs: [migrated, current], answers, extra })

  // An already-migrated file needs no write, even when its formatting differs from the writer's.
  const compact = JSON.stringify(JSON.parse(saved))
  await writeFile(file, compact)
  await new Funnel(options).load()
  assert.equal(await readFile(file, 'utf8'), compact)
})

test('funnel migration leaves unsupported versions on disk intact', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'workstation-future-funnel-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = join(dir, 'funnel.json')
  const job = { id: 'job', url: 'https://jobs.example/posting', stage: 'Imported' }
  for (const snapshot of [
    { schema: 2, jobs: [job] },
    { schema: 1, jobs: [{ ...job, schema: 2 }] },
    { schema: 1, jobs: [{ ...job, dedupe: { schema: 2 } }] },
    { schema: 1, jobs: [{ ...job, files_used: [{ schema: 2 }] }] }
  ]) {
    const contents = JSON.stringify(snapshot)
    await writeFile(file, contents)
    await assert.rejects(new Funnel({ file, tasks: new TaskStore() }).load(), /unsupported schema/i)
    assert.equal(await readFile(file, 'utf8'), contents)
  }
})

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

test('contract store migrates legacy history and keeps existing tab claims active', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'workstation-legacy-contract-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = join(dir, 'workstation-contract.json')
  const options = { file, now: () => 1000 }
  const claim = { tabId: 'saved-tab', host: 'jobs.example', jobId: 'job-id', writer: 'basic',
    token: 'old-token', status: 'active', expiresAt: 2000 }
  const notification = { id: 'old-note', jobId: claim.jobId, kind: 'held', channel: 'drawer', message: 'Review required.' }
  const history = { schema: 1, claims: [claim], notifications: [notification], flagReads: [], metadata: { migratedFrom: 'local' } }
  await writeFile(file, JSON.stringify(history))
  const store = new WorkstationContract(options)
  const [snapshot, attempt] = await Promise.allSettled([store.snapshot(), store.call('claim.acquire', claim)])
  assert.deepEqual(snapshot.value, { ...history, claims: [{ ...claim, schema: 1 }],
    notifications: [{ ...notification, schema: 1 }], files: [] })
  assert.equal(attempt.reason.status, 409)
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), snapshot.value)
  assert.equal((await store.call('claim.release', { tabId: claim.tabId, token: claim.token })).status, 'released')

  const unsupported = JSON.stringify({ ...history, notifications: [{ ...notification, schema: 2 }] })
  await writeFile(file, unsupported)
  await assert.rejects(new WorkstationContract(options).snapshot(), /unsupported schema/i)
  assert.equal(await readFile(file, 'utf8'), unsupported)
})

test('reserved board IDs and posting screenshots round-trip through the local stores', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'workstation-reserved-records-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const options = { file: join(dir, 'funnel.json'), tasks: new TaskStore() }
  const storeFile = join(dir, 'workstation-contract.json')
  const funnel = new Funnel(options)
  let store = new WorkstationContract({ file: storeFile, funnel })
  const externalIds = ['greenhouse:1234', 'lever:abcd']
  const job = await funnel.create({ url: 'https://jobs.example/capture' }, { review: false, externalIds })
  const contentBase64 = Buffer.from('posting screenshot fixture').toString('base64')
  const shot = await store.call('file.put', { jobId: job.id, kind: 'posting_shot', name: 'posting.png', contentBase64 })
  const reopened = new Funnel(options)
  await reopened.load()
  store = new WorkstationContract({ file: storeFile, funnel: reopened })
  assert.deepEqual((await store.call('job.get', { id: job.id })).external_ids, externalIds)
  assert.deepEqual((await store.call('file.list', { jobId: job.id })).files, [shot])
  assert.equal((await store.call('file.get', { id: shot.id })).contentBase64, contentBase64)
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
