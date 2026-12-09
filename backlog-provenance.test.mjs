import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createApp } from './server.mjs'
import * as drafting from './apply.mjs'

test('discovery retains versioned posting text across rechecks, URL edits and app restart', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'posting-provenance-'))
  let description = 'Build reliable deployment tooling.'
  const options = { dataFile: join(dir, 'tasks.json'), checkLink: async url => ({ status: url.endsWith('/login') ? 'sign_in' : 'valid' }),
    discover: async url => ({ title: 'Engineer', description, sourceUrl: url, checkedAt: '2026-12-08T12:00:00.000Z', questions: [] }) }
  let app = await createApp(options)
  t.after(async () => { await app.close(); await rm(dir, { recursive: true, force: true }) })
  const start = async () => { app.server.listen(0, '127.0.0.1'); await once(app.server, 'listening'); return `http://127.0.0.1:${app.server.address().port}` }
  let base = await start()
  const job = await app.funnel.create({ url: 'https://jobs.example/engineer' })
  await app.funnel.settled()
  const files = async () => (await app.contract.call('file.list', { jobId: job.id })).files.filter(file => file.kind === 'posting_text')
  assert.equal((await files()).length, 1, 'Successful discovery must save a posting_text artifact')
  const first = (await files())[0]
  assert.equal(first.sourceUrl, job.url)
  assert.equal(first.capturedAt, '2026-12-08T12:00:00.000Z')
  assert.equal(first.version, 1)
  assert.equal(Buffer.from((await app.contract.call('file.get', { id: first.id })).contentBase64, 'base64').toString(), description)
  const downloaded = await fetch(`${base}/api/funnel/jobs/${job.id}/posting`)
  assert.equal(downloaded.status, 200)
  assert.match(downloaded.headers.get('content-type'), /text\/plain/)
  assert.equal(await downloaded.text(), description)
  await app.funnel.review(job.id)
  assert.equal((await files()).length, 1)
  description = 'Build and maintain deployment tooling with on-call rotations.'
  await app.funnel.review(job.id)
  assert.equal((await files()).length, 2)
  assert.equal((await files())[1].version, 2)
  assert.equal(job.postingSnapshot.fileId, (await files())[1].id)
  description = 'Build reliable deployment tooling.'
  await app.funnel.review(job.id)
  assert.equal((await files()).length, 3, 'Reverting content must retain its chronological version history')
  assert.equal(job.postingSnapshot.version, 3)
  await app.close()
  app = await createApp(options); base = await start()
  assert.equal(await (await fetch(`${base}/api/funnel/jobs/${job.id}/posting`)).text(), description)
  await app.funnel.update(job.id, { url: 'https://jobs.example/another' }, { review: false })
  assert.equal(app.funnel.get(job.id).postingSnapshot, undefined)
  assert.equal((await files()).length, 3, 'URL edits must preserve historical artifacts')
  const gated = await app.funnel.create({ url: 'https://jobs.example/login' }); await app.funnel.settled()
  assert.equal(gated.postingSnapshot, undefined)
  assert.equal((await fetch(`${base}/api/funnel/jobs/${gated.id}/posting`)).status, 404)
})

test('draft metadata pins the provider model while preserving string-returning callers', async t => {
  const env = { ...process.env }
  t.after(() => { for (const key of ['OPENAI_API_KEY', 'OPENAI_DRAFT_MODEL', 'OPENAI_MODEL']) {
    if (env[key] === undefined) delete process.env[key]; else process.env[key] = env[key]
  } })
  process.env.OPENAI_API_KEY = 'synthetic-test-key'
  process.env.OPENAI_DRAFT_MODEL = 'requested-model-alias'
  let providerModel = 'provider-model-2026-12-01'
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    assert.equal(JSON.parse(options.body).model, 'requested-model-alias')
    return { ok: true, json: async () => ({ status: 'completed', model: providerModel,
      output: [{ content: [{ type: 'output_text', text: '{"answer":"Built reliable services."}' }] }] }) }
  })
  assert.equal(typeof drafting.draftAnswerRecord, 'function', 'Generation needs a model-aware record interface')
  const record = await drafting.draftAnswerRecord('Why this role?', 'Built reliable services.', {})
  assert.equal(record.answer, 'Built reliable services.')
  assert.equal(record.requestedModel, 'requested-model-alias')
  assert.equal(record.model, 'provider-model-2026-12-01')
  assert.ok(Date.parse(record.generatedAt))
  providerModel = undefined
  const unknown = await drafting.draftAnswerRecord('Why this role?', 'Built reliable services.', {})
  assert.equal(unknown.model, null, 'The requested alias must not be presented as a provider-reported version')
  assert.equal(unknown.requestedModel, 'requested-model-alias')
  assert.equal(await drafting.draftAnswer('Why this role?', 'Built reliable services.', {}), 'Built reliable services.')
})

test('generated answer drafts persist their model and reject results for changed job context', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'draft-provenance-'))
  const profilePath = join(dir, 'profile.json')
  await writeFile(profilePath, JSON.stringify({ draftingFacts: 'Built reliable services.', values: {} }))
  let pending, started
  const options = { dataFile: join(dir, 'tasks.json'), profilePath, checkLink: async () => ({ status: 'valid' }),
    discover: async () => ({ description: 'Build services.', questions: [{ key: 'why', label: 'Why this role?', type: 'textarea', required: true }] }),
    draft: async () => { started?.(); return pending ?? { answer: 'I built reliable services.', model: 'pinned-provider-model', requestedModel: 'model-alias', generatedAt: '2026-12-08T12:00:00.000Z' } } }
  let app = await createApp(options)
  t.after(async () => { await app.close(); await rm(dir, { recursive: true, force: true }) })
  const job = await app.funnel.create({ url: 'https://jobs.example/role' }); await app.funnel.settled()
  app.server.listen(0, '127.0.0.1'); await once(app.server, 'listening')
  const base = `http://127.0.0.1:${app.server.address().port}`
  const response = await fetch(`${base}/api/funnel/jobs/${job.id}/draft`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ key: 'why' }) })
  assert.equal(response.status, 200)
  const result = await response.json()
  assert.equal(result.model, 'pinned-provider-model')
  assert.equal(result.answer, 'I built reliable services.')
  assert.equal(job.drafts.at(-1).model, result.model)
  assert.equal(typeof result.fileId, 'string')
  const artifact = await app.contract.call('file.get', { id: result.fileId })
  assert.equal(artifact.kind, 'answer_draft')
  assert.equal(artifact.model, result.model)
  assert.equal(artifact.generatedAt, result.generatedAt)
  const download = await fetch(`${base}/api/funnel/jobs/${job.id}/draft-file?draft=${result.id}`)
  assert.equal(download.status, 200)
  assert.match(await download.text(), /I built reliable services\./)
  assert.deepEqual(job.answers, {}, 'A generated draft must remain separate from reviewed answers')
  await app.close(); app = await createApp(options)
  assert.equal(app.funnel.get(job.id).drafts.at(-1).model, 'pinned-provider-model')
  assert.equal((await app.contract.call('file.get', { id: result.fileId })).model, 'pinned-provider-model')
  let finish
  pending = new Promise(resolve => { finish = resolve })
  const generationStarted = new Promise(resolve => { started = resolve })
  const stale = app.funnel.draftQuestion(job.id, 'why', options.draft)
  await generationStarted
  await app.funnel.update(job.id, { title: 'Different role context' }, { review: false })
  finish({ answer: 'Stale answer', model: 'wrong-context-model' })
  await assert.rejects(stale, { status: 409 })
  assert.equal(app.funnel.get(job.id).drafts.length, 1)
  pending = undefined
  let releaseContext, enteredContext
  const contextWait = new Promise(resolve => { releaseContext = resolve })
  const contextEntered = new Promise(resolve => { enteredContext = resolve })
  const readContext = app.funnel.generationContext.bind(app.funnel)
  t.mock.method(app.funnel, 'generationContext', async (...args) => {
    enteredContext(); await contextWait; return readContext(...args)
  })
  const duringProfileLoad = app.funnel.draftQuestion(job.id, 'why', options.draft)
  await contextEntered
  app.funnel.get(job.id).discovery = { ...app.funnel.get(job.id).discovery,
    questions: [{ key: 'why', label: 'Describe a different achievement.', type: 'textarea', required: true }] }
  releaseContext()
  await assert.rejects(duringProfileLoad, { status: 409 })
  assert.equal(app.funnel.get(job.id).drafts.length, 1)
})
