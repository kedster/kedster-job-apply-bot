import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import puppeteer from 'puppeteer'
import { classifyResponse, defaultDiscover, extractPosting, fromGreenhouse } from './discovery.mjs'
import { chooseApplicationEntry, identifyApplication, sameApplication } from './application-entry.mjs'
import { Funnel, MAX_RUN, missingInfo, parseCsv, parseJobsCsv, urlKey } from './funnel.mjs'
import { searchGreenhouse } from './search.mjs'
import { createApp } from './server.mjs'
import { ChromeTabs, chromeTargetId } from './chrome.mjs'
import { configuredDiscoveryProxies, createConnectionStrategy, searchPublicPosting } from './connection-strategy.mjs'
import { TaskStore } from './tasks.mjs'
import { ResumeLibrary } from './resume-library.mjs'
import { fillApplication } from './apply.mjs'

test('management résumé defaults use role evidence and preserve explicit overrides', () => {
  const library = new ResumeLibrary('/tmp/synthetic-profile.json')
  const profile = { values: { resume: 'private/general.pdf' }, resumes: [
    { id: 'general', label: 'General', path: 'private/general.pdf' },
    { id: 'it-manager', label: 'IT Manager', path: 'private/manager.docx', defaultRole: 'management' }
  ] }
  assert.equal(library.selection(profile, '', 'Senior Manager IT').id, 'it-manager')
  assert.equal(library.selection(profile, '', 'Director of Enterprise Systems').id, 'it-manager')
  assert.equal(library.selection(profile, '', 'Platform Support Operations Manager', 'Track: IT manager jobs (search list)').id, 'it-manager')
  assert.equal(library.selection(profile, '', 'Account Manager').id, 'general')
  assert.equal(library.selection(profile, '', 'IT Account Manager').id, 'general')
  assert.equal(library.selection(profile, '', 'Product Manager').id, 'general')
  assert.equal(library.selection(profile, '', 'Solution Architect', 'Track: Architect/Principal').id, 'general')
  assert.equal(library.selection(profile, 'general', 'Director of IT').id, 'general')
})

test('board posting URLs use one key across CSV and Kedster imports', () => {
  const cases = [
    ['https://www.linkedin.com/jobs/view/engineer-12345/?trk=search', 'https://www.linkedin.com/jobs/view/12345'],
    ['https://indeed.com/viewjob?jk=AaA01234&from=serp', 'https://www.indeed.com/viewjob?jk=aaa01234'],
    ['https://dice.com/job-detail/7EA8E69B-3A20-4CAE-B7A7-9FC7D28537A4?campaign=search',
      'https://www.dice.com/job-detail/7ea8e69b-3a20-4cae-b7a7-9fc7d28537a4']
  ]
  for (const [source, canonical] of cases) assert.equal(urlKey(source), urlKey(canonical))
})

test('Funnel saves import settings, waits for a search session, and imports from the configured source', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'funnel-import-settings-'))
  const profilePath = join(dir, 'profile.json')
  await writeFile(profilePath, '{}')
  const posting = { url: 'https://example.test/jobs/import-fixture', title: 'Engineer', board: 'acme', location: 'Remote' }
  let calls = 0
  const app = await createApp({ dataFile: join(dir, 'tasks.json'), profilePath, manualSearchSession: true,
    searchJobs: async (input) => { calls++; assert.deepEqual(input.boards, ['acme']); return { jobs: [posting] } },
    checkLink: async () => ({ status: 'valid' }), discover: async () => ({ title: posting.title, questions: [] }) })
  app.server.listen(0, '127.0.0.1')
  await once(app.server, 'listening')
  t.after(async () => { await app.close(); await rm(dir, { recursive: true, force: true }) })
  const base = `http://127.0.0.1:${app.server.address().port}`
  const request = (path, method = 'GET', body) => fetch(base + path, { method,
    ...(body && { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) })
  const settingsPath = '/api/funnel/import-settings'
  const initial = await (await request(settingsPath)).json()
  assert.equal(initial.auto.enabled, false)
  assert.equal(initial.api.searchSession.active, false)
  const response = await request(settingsPath, 'PATCH', {
    auto: { source: 'greenhouse', enabled: true, intervalMinutes: 30, greenhouse: { boards: ['acme'] } },
    kedster: { endpoint: 'https://kedster.example.test/mcp', token: 'test-private-token' }
  })
  assert.equal(response.status, 200)
  assert.doesNotMatch(await response.text(), /test-private-token/)
  assert.equal((await request('/api/funnel/auto-import', 'POST')).status, 409)
  assert.equal(calls, 0)
  assert.equal((await request('/api/search-session/start', 'POST')).status, 200)
  const first = await (await request('/api/funnel/auto-import', 'POST')).json()
  assert.equal(first.imported, 1)
  const second = await (await request('/api/funnel/auto-import', 'POST')).json()
  assert.equal(second.imported, 0)
  assert.equal(app.funnel.list()[0].company, 'acme')
  assert.equal(app.store.list().length, 0)
})

test('a manual search session keeps queued work local until explicitly started and closes on restart', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'search-session-'))
  const profilePath = join(dir, 'profile.json')
  await writeFile(profilePath, '{}')
  let discoveryRequests = 0
  let searchRequests = 0
  const options = { dataFile: join(dir, 'tasks.json'), profilePath, manualSearchSession: true, applicationLimit: 10,
    checkLink: async () => { discoveryRequests++; return { status: 'valid' } },
    discover: async () => ({ title: 'Engineer', company: 'Example', description: 'Build systems.',
      questions: [{ key: 'email', label: 'Email', type: 'text', required: true }] }),
    searchJobs: async () => { searchRequests++; return { results: [] } } }
  let app = await createApp(options)
  t.after(async () => { await app.close(); await rm(dir, { recursive: true, force: true }) })
  const listen = async () => {
    app.server.listen(0, '127.0.0.1')
    await once(app.server, 'listening')
    return `http://127.0.0.1:${app.server.address().port}`
  }
  let base = await listen()
  const post = (path, payload = {}) => fetch(`${base}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) })
  const first = await (await post('/api/funnel/jobs', { url: 'https://careers.example/one' })).json()
  const staged = await (await post('/api/funnel/preview', { csv: 'url\nhttps://careers.example/imported' })).json()
  assert.equal(staged.summary.importable, 1)
  assert.deepEqual(await (await fetch(`${base}/api/search-session`)).json(), { required: true, active: false, applicationLimit: 10 })
  assert.equal((await post('/api/job-search')).status, 409)
  assert.equal((await post('/api/queue/start')).status, 409)
  await app.funnel.settled()
  assert.equal(discoveryRequests, 0)
  assert.equal(searchRequests, 0)
  assert.equal(first.discoveryWork.status, 'queued')

  assert.equal((await post('/api/search-session/start')).status, 200)
  await app.funnel.settled()
  assert.equal(discoveryRequests, 1)
  assert.equal((await post('/api/job-search')).status, 200)
  assert.equal(searchRequests, 1)
  assert.equal((await post('/api/search-session/end')).status, 200)
  const second = await (await post('/api/funnel/jobs', { url: 'https://careers.example/two' })).json()
  await app.funnel.settled()
  assert.equal(discoveryRequests, 1)

  await app.close()
  app = await createApp(options)
  base = await listen()
  await app.funnel.settled()
  assert.equal(app.funnel.get(second.id).discoveryWork.status, 'queued')
  assert.equal((await (await fetch(`${base}/api/search-session`)).json()).active, false)
  assert.equal(discoveryRequests, 1)
})

test('ending a search session leaves the next discovery step queued without opening the form', async (t) => {
  let linkStarted, finishLink
  const started = new Promise((resolve) => { linkStarted = resolve })
  const link = new Promise((resolve) => { finishLink = resolve })
  let formReads = 0
  const app = await createApp({ manualSearchSession: true, checkLink: () => { linkStarted(); return link },
    discover: async () => { formReads++; return { questions: [] } } })
  t.after(async () => { finishLink({ status: 'valid' }); await app.close() })
  app.server.listen(0, '127.0.0.1')
  await once(app.server, 'listening')
  const base = `http://127.0.0.1:${app.server.address().port}`
  const job = await app.funnel.create({ url: 'https://careers.example/in-flight' })
  await fetch(`${base}/api/search-session/start`, { method: 'POST' })
  await started
  await fetch(`${base}/api/search-session/end`, { method: 'POST' })
  finishLink({ status: 'valid' })
  await app.funnel.settled()
  assert.equal(formReads, 0)
  assert.equal(job.discoveryWork.status, 'queued')
  assert.equal(job.discoveryWork.attempts, 0)
})

test('pausing a posting records the intervention and resumes with the saved corrected URL', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'discovery-intervention-'))
  const file = join(dir, 'funnel.json')
  const original = 'https://board.example.org/jobs/engineer'
  const corrected = 'https://careers.example.org/roles/engineer'
  const lookedUp = []
  let start, complete
  const started = new Promise((resolve) => { start = resolve })
  const blocked = new Promise((resolve) => { complete = resolve })
  const options = { file, tasks: new TaskStore(), profilePath: join(dir, 'profile.json'), browserReview: async (_id, url, _job, { canContinue }) => {
    lookedUp.push(url)
    if (url === original) {
      start(canContinue)
      return blocked
    }
    return { browserLink: { status: 'valid' }, company: 'Example', title: 'Engineer', description: 'Build systems.',
      questions: [{ key: 'email', required: true, label: 'Email', type: 'text' }] }
  } }
  const funnel = new Funnel(options)
  const replaced = new Funnel(options)
  t.after(async () => { complete({ browserLink: { status: 'sign_in' } }); await funnel.closeDiscovery(); await replaced.closeDiscovery(); await rm(dir, { recursive: true, force: true }) })
  const job = await funnel.create({ url: original })
  const canContinue = await started
  await funnel.controlDiscovery(job.id, { action: 'pause' })
  assert.equal(canContinue(), false)
  await assert.rejects(funnel.controlDiscovery(job.id, { action: 'record', postingUrl: 'https://accounts.google.com/signin' }), /public job posting/)
  await funnel.controlDiscovery(job.id, { action: 'record', note: 'Found the current posting on the employer site.', postingUrl: corrected })
  complete({ browserLink: { status: 'sign_in', detail: 'Sign-in required.' } })
  await funnel.settled()
  await funnel.reviewMany([job.id])
  await funnel.settled()
  assert.equal(job.discoveryWork.status, 'paused')
  assert.deepEqual(lookedUp, [original])
  await funnel.closeDiscovery()
  await replaced.load()
  assert.equal(replaced.get(job.id).discoveryWork.status, 'paused')
  await replaced.controlDiscovery(job.id, { action: 'resume' })
  await replaced.settled()
  const reopened = replaced.get(job.id)
  assert.equal(reopened.url, original)
  assert.equal(reopened.discoveryOverride, corrected)
  assert.deepEqual(reopened.discoveryHistory.map(({ event }) => event), ['paused', 'correction', 'resumed'])
  assert.deepEqual(lookedUp, [original, corrected])
  assert.equal(reopened.discoveryWork.status, 'complete')
})

test('background discovery retries incomplete context and stops once all required fields are captured', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'funnel-discovery-worker-'))
  const requests = []
  const funnel = new Funnel({ file: join(dir, 'funnel.json'), profilePath: join(dir, 'profile.json'), tasks: new TaskStore(), discoveryRetryMs: 25,
    checkLink: async () => ({ status: 'valid' }),
    discover: async (url) => {
      requests.push(url)
      return { title: 'Engineer', company: 'Acme', description: requests.length > 1 ? 'Maintain build pipelines.' : '',
        questions: [{ key: 'email', label: 'Email', required: true, type: 'text', profileKey: 'email' }] }
    } })
  t.after(async () => { await funnel.closeDiscovery(); await rm(dir, { recursive: true, force: true }) })
  const job = await funnel.create({ url: 'https://jobs.example/opening' })
  await until(() => job.discoveryWork?.status === 'complete')
  await funnel.settled()
  assert.equal(requests.length, 2)
  assert.deepEqual(job.discoveryWork.missing, [])
  assert.equal(job.stage, 'Needs Information', 'applicant answers are separate from discovery completeness')
  const saved = JSON.parse(await readFile(join(dir, 'funnel.json'), 'utf8'))
  assert.equal(saved.jobs[0].discoveryWork.status, 'complete')
})

test('background discovery resumes interrupted work and keeps blocked pages for manual review', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'funnel-discovery-restart-'))
  const file = join(dir, 'funnel.json')
  const url = 'https://jobs.example/opening'
  const previous = new Funnel({ file, tasks: new TaskStore() })
  const job = await previous.create({ url }, { review: false })
  job.stage = 'In Review'
  job.discoveryWork = { schema: 1, status: 'running', attempts: 1, nextAt: null, missing: [] }
  await previous.save()
  let requests = 0
  const funnel = new Funnel({ file, tasks: new TaskStore(), discoveryRetryMs: 25,
    browserReview: async () => { requests++; return { browserLink: { status: 'sign_in', detail: 'Sign in required.' } } } })
  t.after(async () => { await funnel.closeDiscovery(); await rm(dir, { recursive: true, force: true }) })
  await funnel.load()
  await funnel.settled()
  assert.equal(requests, 1)
  const recovered = funnel.get(job.id)
  assert.equal(recovered.stage, 'Needs Review')
  assert.equal(recovered.discoveryWork.status, 'needs_review')
  assert.equal(recovered.discoveryWork.nextAt, null)
})

test('a persisted cooldown delays new jobs after restart without using a discovery attempt', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'funnel-discovery-cooldown-'))
  const file = join(dir, 'funnel.json')
  const origin = 'https://jobs.example'
  const retryAt = Date.now() + 120_000
  const previous = new Funnel({ file, tasks: new TaskStore() })
  await previous.deferDiscovery([origin], retryAt)
  let requests = 0
  const funnel = new Funnel({ file, tasks: new TaskStore(), checkLink: async () => { requests++; return { status: 'valid' } } })
  t.after(async () => { await funnel.closeDiscovery(); await rm(dir, { recursive: true, force: true }) })
  await funnel.load()
  const job = await funnel.create({ url: `${origin}/opening` })
  await funnel.settled()
  assert.equal(requests, 0)
  assert.equal(job.discoveryWork.status, 'waiting')
  assert.equal(job.discoveryWork.attempts, 0)
  assert.equal(job.discoveryWork.nextAt, retryAt)
})

test('ProspectAI company records attach to the selected job and persist in generation context', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'funnel-prospect-import-'))
  const options = { dataFile: join(dir, 'tasks.json'), profilePath: join(dir, 'profile.json'),
    checkLink: async () => ({ status: 'valid' }), discover: async () => ({ questions: [] }) }
  let app = await createApp(options)
  t.after(async () => { await app.close(); await rm(dir, { recursive: true, force: true }) })
  app.server.listen(0, '127.0.0.1')
  await once(app.server, 'listening')
  const base = `http://127.0.0.1:${app.server.address().port}`
  const job = await app.funnel.create({ url: 'https://jobs.example/position', company: 'Acme' }, { review: false })
  const url = `${base}/api/funnel/jobs/${job.id}/prospect`
  const company = { name: 'Acme', domain: 'ACME.EXAMPLE', product_url: 'https://products.example/launch?utm_source=feed',
    description: 'Builds deployment tooling for infrastructure teams.', launch_date: '2026-11-05T14:00:00+00:00',
    email: 'private-contact@example.test', team: [{ name: 'Personal contact' }] }
  const importCompany = (record) => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(record) })
  assert.equal((await importCompany({ ...company, product_url: 'javascript:alert(1)' })).status, 400)
  const result = await importCompany(company)
  assert.equal(result.status, 200)
  const research = await result.json()
  assert.deepEqual(research, { schema: 1, source: 'ProspectAI', name: 'Acme', domain: 'acme.example',
    productUrl: 'https://products.example/launch', description: company.description, launchedAt: '2026-11-05T14:00:00.000Z' })
  assert.equal(job.url, 'https://jobs.example/position')
  assert.equal(job.stage, 'Imported')
  assert.equal(app.store.list().length, 0)
  await app.close()

  app = await createApp(options)
  await app.funnel.settled()
  const context = (await app.funnel.generationContext(job.id)).jobContext
  assert.deepEqual(context.companyResearch, research)
  assert.doesNotMatch(JSON.stringify(context), /private-contact|Personal contact/)
  await app.funnel.update(job.id, { url: 'https://jobs.example/other-position' })
  assert.equal((await app.funnel.generationContext(job.id)).jobContext.companyResearch, null)
})

test('role profiles answer matching U.S. eligibility and residence while keeping employer confirmations local', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'funnel-applicant-facts-'))
  const roleDir = join(dir, 'private', 'profiles')
  t.after(() => rm(dir, { recursive: true, force: true }))
  await mkdir(roleDir, { recursive: true })
  await writeFile(join(roleDir, 'Systems.md'), '# Systems\n```json\n' + JSON.stringify({ sections: {
    'Personal Information': { Country: 'United States' },
    'Job Preferences': { 'Authorized Work Countries': 'United States', 'Visa Requirement': 'Not Required' },
    'Work Experience': [{ organization_and_location: 'Example company' }]
  } }) + '\n```\n')
  const profilePath = join(dir, 'profile.json')
  await writeFile(profilePath, JSON.stringify({ values: { location: 'Chicago, IL, United States' } }))
  const items = [
    ['location', 'Location * (required)'],
    ['authorization', 'Are you currently authorized to work in the country where this position is located, without requiring sponsorship, now or in the future? * (required)'],
    ['residence', 'Do you currently reside in the location specified for this role? * (required)'],
    ['history', 'Have you ever been employed by Nebius before? * (required)'],
    ['privacy', 'I have read Nebius’s Candidates Privacy Policy. * (required)'],
    ['retention', 'Do you consent to Nebius retaining your data for consideration for future employment opportunities for up to 720 days? * (required)']
  ]
  const tasks = new TaskStore()
  const options = { file: join(dir, 'funnel.json'), tasks, profilePath, checkLink: async () => ({ status: 'valid' }),
    discover: async () => ({ questions: items.map(([key, label]) => ({ key, label, required: true, type: 'select', selector: null })) }) }
  const funnel = new Funnel(options)
  funnel.answers.privacy = 'Yes'
  funnel.answers.retention = 'Yes'
  const job = await funnel.create({ url: 'https://jobs.example/us', company: 'Nebius', location: 'Remote - United States' }, { review: false })
  await funnel.review(job.id)
  assert.deepEqual(job.missing.map(({ key }) => key), ['history', 'privacy', 'retention'])
  assert.deepEqual(job.manualAnswers.map(({ key, value }) => [key, value]), [
    ['location', 'Chicago, IL, United States'], ['authorization', 'Yes'], ['residence', 'Yes']
  ])
  const [task] = await tasks.createBatch([{ url: job.url, autoQueue: true }])
  job.taskId = task.id
  await tasks.setStatus(task, 'failed', { error: 'The application did not retain the corrected answer.', updatedAt: '2025-01-01T00:00:00.000Z' })
  assert.equal(job.stage, 'Failed')
  await funnel.recheck(job.id)
  assert.equal(job.stage, 'Needs Information')
  const reopened = new Funnel(options)
  await reopened.load()
  assert.equal(reopened.get(job.id).stage, 'Needs Information')
  await funnel.answer(job.id, [{ key: 'privacy', value: 'Yes', save: true }, { key: 'history', value: 'No', save: true }])
  const another = await funnel.create({ url: 'https://jobs.example/other', company: 'Nebius', location: 'Remote - Canada' }, { review: false })
  await funnel.review(another.id)
  assert.equal((await funnel.answerValue(another.id, 'history')).value, 'No')
  assert.deepEqual(another.missing.map(({ key }) => key), ['authorization', 'residence', 'privacy', 'retention'])
  const different = await funnel.create({ url: 'https://jobs.example/different-employer', company: 'Other', location: 'Remote - United States' }, { review: false })
  await funnel.review(different.id)
  assert.ok(different.missing.some(({ key }) => key === 'history'))
  await funnel.update(job.id, { location: 'Remote - Canada' })
  assert.deepEqual(job.missing.map(({ key }) => key), ['authorization', 'residence', 'retention'])
  await funnel.update(job.id, { url: 'https://jobs.example/new-position' })
  await funnel.settled()
  assert.ok(job.missing.some(({ key }) => key === 'privacy'))
})

test('funnel generation uses posting and role facts while keeping draft review local', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'funnel-generation-context-'))
  const profilePath = join(dir, 'profile.json')
  await writeFile(profilePath, JSON.stringify({
    draftingFacts: 'Built reliable data pipelines.', values: { email: 'private@example.test', resume: 'private-resume.pdf' },
    resumes: [{ id: 'platform', label: 'Platform profile', path: 'selected-private.pdf', draftingFacts: 'Maintained CI automation.' }]
  }))
  const url = 'https://jobs.example/platform?internal_session=private-token'
  const question = 'Why are you interested in this role?'
  const posting = extractPosting(`<script type="application/ld+json">${JSON.stringify({ '@type': 'JobPosting', title: 'Platform Engineer',
    employmentType: 'FULL_TIME', datePosted: '2026-12-01', validThrough: '2026-12-31',
    baseSalary: { currency: 'USD', value: { minValue: 90000, maxValue: 115000, unitText: 'YEAR' } },
    qualifications: '<p>Experience with build automation</p>',
    hiringOrganization: { name: 'Example' }, description: '<p>Support a team building shared deployment tools.</p><h2>Responsibilities</h2><ul><li>Maintain build pipelines</li></ul>' })}</script>
    <label for="why">${question}</label><textarea id="why" required></textarea>
    <label for="visa">Are you authorized to work in the US?</label><input id="visa" required>
    <label for="email">Email</label><input id="email" type="email" value="private-from-form@example.test">`, url)
  const requests = []
  const app = await createApp({ dataFile: join(dir, 'tasks.json'), profilePath, checkLink: async () => ({ status: 'valid' }),
    discover: async () => posting, draft: async (...args) => { requests.push(args); return 'I would bring experience maintaining build pipelines.' } })
  t.after(async () => { await app.close(); await rm(dir, { recursive: true, force: true }) })
  app.server.listen(0, '127.0.0.1')
  await once(app.server, 'listening')
  const base = `http://127.0.0.1:${app.server.address().port}`
  const job = await app.funnel.create({ url }, { review: false })
  await app.funnel.update(job.id, { resumeId: 'platform' })
  await app.funnel.review(job.id)
  const read = await fetch(`${base}/api/funnel/jobs/${job.id}/context`)
  assert.equal(read.status, 200)
  const preview = await read.json()
  assert.match(preview.facts, /Built reliable data pipelines/)
  assert.match(preview.facts, /Maintained CI automation/)
  assert.match(preview.jobContext.descriptions[0].text, /Support a team building shared deployment tools/)
  assert.deepEqual(preview.jobContext.responsibilities, ['Maintain build pipelines'])
  assert.deepEqual(preview.jobContext.qualifications, ['Experience with build automation'])
  assert.deepEqual(preview.jobContext.employmentTypes, ['FULL_TIME'])
  assert.equal(preview.jobContext.postedAt, '2026-12-01')
  assert.equal(preview.jobContext.applyBy, '2026-12-31')
  assert.deepEqual(preview.jobContext.salary, { currency: 'USD', min: 90_000, max: 115_000, unit: 'YEAR' })
  assert.equal(preview.jobContext.title, 'Platform Engineer')
  assert.doesNotMatch(JSON.stringify(preview), /private@example|private-from-form|private-token|private\.pdf|selector/)

  const draft = (label) => fetch(`${base}/api/funnel/jobs/${job.id}/draft`, { method: 'POST',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ key: posting.questions.find((item) => item.label === label).key }) })
  assert.equal((await draft('Are you authorized to work in the US?')).status, 400)
  const result = await draft(question)
  assert.equal(result.status, 200)
  assert.match((await result.json()).answer, /maintaining build pipelines/)
  assert.deepEqual(requests, [[question, preview.facts, preview.jobContext]])
  assert.equal(job.stage, 'Needs Information')
  assert.deepEqual(job.answers, {})
  assert.equal(app.store.list().length, 0)
})

// CI containers often lack the user namespaces Chrome's sandbox needs.
const launch = () => puppeteer.launch({ headless: true, args: process.env.CI_NO_SANDBOX ? ['--no-sandbox'] : [] })

test('the funnel selects native and autocomplete location options and leaves ambiguous choices for review', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'funnel-location-picker-'))
  const profilePath = join(dir, 'profile.json')
  await writeFile(profilePath, JSON.stringify({ values: { city: 'Springfield', location: 'Springfield, Illinois, United States', country: 'United States' } }))
  const board = createServer((_request, response) => {
    response.setHeader('Content-Type', 'text/html')
    response.end(`<title>Example Job</title><form>
      <label>Country<select id="country" required><option value="">Choose</option><option value="US">United States</option></select></label>
      <label>City<input id="city" role="combobox" aria-controls="cities" aria-expanded="false" required></label>
      <ul id="cities" role="listbox" hidden></ul>
      <label for="apply-location">Current location</label>
      <div class="g-select"><button id="apply-location" type="button" role="combobox" aria-haspopup="listbox" aria-expanded="false" aria-required="true">Select your city</button></div>
      <div class="g-select-popup" id="city-popup" hidden><div class="g-select-filter"><input type="search" id="city-search"></div><div id="location-options" role="listbox"></div></div>
      <label>Office preference<input id="office" role="combobox" aria-controls="offices" aria-expanded="false" required></label>
      <ul id="offices" role="listbox" hidden></ul>
      <script>
        function autocomplete(id, listId, options) {
          const input = document.getElementById(id), list = document.getElementById(listId);
          input.oninput = () => setTimeout(() => {
            if (!input.value || document.activeElement !== input) return;
            list.replaceChildren(...options.map(label => {
              const option = document.createElement('li'); option.setAttribute('role', 'option'); option.textContent = label;
              option.onclick = () => { input.value = label; input.dataset.selected = label; list.hidden = true; input.setAttribute('aria-expanded', 'false'); };
              return option;
            }));
            list.hidden = false; input.setAttribute('aria-expanded', 'true');
          }, 80);
        }
        autocomplete('city', 'cities', ['Springfield, Massachusetts, United States', 'Springfield, Illinois, United States']);
        autocomplete('office', 'offices', ['Springfield', 'Springfield']);
        const locationButton = document.getElementById('apply-location'), popup = document.getElementById('city-popup');
        const locationOptions = document.getElementById('location-options');
        locationButton.onclick = () => { popup.hidden = false; locationButton.setAttribute('aria-expanded', 'true'); };
        document.getElementById('city-search').oninput = (event) => {
          if (event.target.value !== 'Springfield') return;
          const option = document.createElement('div'); option.setAttribute('role', 'option'); option.textContent = 'Springfield, Illinois, United States';
          option.onclick = () => { locationButton.textContent = option.textContent; popup.hidden = true; locationButton.setAttribute('aria-expanded', 'false'); };
          locationOptions.append(option);
        };
      </script><button type="submit">Submit</button></form>`)
  })
  board.listen(0, '127.0.0.1')
  await once(board, 'listening')
  const app = await createApp({ profilePath, launch, fieldDelay: 0 })
  t.after(async () => { await app.close(); board.closeAllConnections(); await new Promise((done) => board.close(done)); await rm(dir, { recursive: true, force: true }) })
  const job = await app.funnel.create({ url: `http://127.0.0.1:${board.address().port}/job` }, { review: false })
  await app.funnel.review(job.id)
  assert.equal(job.discovery.questions.find(({ key }) => key === 'country').type, 'select')
  assert.equal(job.discovery.questions.find(({ key }) => key === 'city').type, 'combobox')
  await app.funnel.answer(job.id, [{ key: 'office-preference', value: 'Springfield' }])
  await app.funnel.run([job.id])
  await app.runner.looping
  const task = app.store.get(job.taskId)
  assert.equal(await app.runner.page.$eval('#country', (node) => node.value), 'US')
  assert.equal(await app.runner.page.$eval('#city', (node) => node.dataset.selected), 'Springfield, Illinois, United States')
  assert.equal(await app.runner.page.$eval('#apply-location', (node) => node.textContent), 'Springfield, Illinois, United States')
  assert.deepEqual(await app.runner.page.$eval('#office', (node) => [node.dataset.selected ?? null, node.value]), [null, ''])
  assert.ok(task.pending.some((message) => message.includes('Office preference')))
  assert.equal(task.submitAttempted, false)
})

test('recognizes six ATS routes and requires an unambiguous application target', () => {
  const uuid = '12345678-1234-1234-1234-123456789abc'
  const samples = [
    ['greenhouse', 'https://job-boards.greenhouse.io/acme/jobs/1234'],
    ['lever', `https://jobs.lever.co/acme/${uuid}/apply`],
    ['ashby', `https://jobs.ashbyhq.com/acme/${uuid}/application`],
    ['workday', 'https://acme.wd5.myworkdayjobs.com/en-US/careers/job/US/Engineer_R1234/apply'],
    ['smartrecruiters', 'https://jobs.smartrecruiters.com/Acme/123456789-Engineer'],
    ['workable', 'https://apply.workable.com/acme/j/ABCD1234/']
  ]
  const employer = 'https://careers.example/jobs/example'
  for (const [provider, href] of samples) {
    assert.equal(identifyApplication(href).provider, provider)
    assert.equal(chooseApplicationEntry([{ text: 'Apply now', href }], employer, { external: true }), href)
  }
  assert.ok(sameApplication('https://boards.greenhouse.io/embed/job_app?for=acme&token=1234', samples[0][1]))
  assert.equal(chooseApplicationEntry(samples.map(([, href]) => ({ href, text: 'Apply' })), employer, { external: true }), null)
  assert.equal(chooseApplicationEntry([{ href: 'https://jobs.lever.co.example/apply', text: 'Apply' }], employer, { external: true }), null)
  assert.equal(chooseApplicationEntry([{ href: samples[0][1], text: 'Apply' }], employer), null)
})

test('Chrome follows the employer Apply link and the funnel queues the captured ATS origin', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'workstation-ats-route-'))
  const browser = await launch()
  t.after(async () => { await browser.close(); await rm(dir, { recursive: true, force: true }) })
  const page = await browser.newPage()
  const posting = 'https://careers.example/jobs/engineer'
  const application = 'https://job-boards.greenhouse.io/acme/jobs/1234'
  const profilePath = join(dir, 'profile.json')
  await writeFile(profilePath, JSON.stringify({ values: { email: 'fixture@example.test' } }))
  await page.setRequestInterception(true)
  let needsSignIn = true
  page.on('request', (request) => {
    const url = request.url()
    const gated = url === application && needsSignIn
    const html = url === posting ? `<title>Engineer</title><p>Maintain automated deployments for the platform team.</p><a href="${application}">Apply now</a>` :
      gated ? '<h1>Sign in before applying</h1><input type="password">' :
        url === application ? '<form><label>Email<input id="email" type="email" required></label></form>' : ''
    request.respond({ status: gated ? 401 : 200, contentType: 'text/html', body: html }).catch(() => {})
  })
  const tasks = new TaskStore()
  const funnel = new Funnel({ tasks, profilePath, browserReview: (_id, url) => defaultDiscover(url, { page, browserReview: true }) })
  const job = await funnel.create({ url: posting }, { review: false })
  await funnel.review(job.id)
  assert.equal(job.stage, 'Needs Review')
  const context = (await funnel.generationContext(job.id)).jobContext
  assert.match(context.descriptions[0].text, /Maintain automated deployments/)
  assert.doesNotMatch(JSON.stringify(context), /Sign in before applying/)
  needsSignIn = false
  await funnel.review(job.id)
  assert.equal(job.stage, 'Ready', job.reason)
  assert.equal(job.discovery.provider, 'greenhouse')
  assert.equal(job.discovery.pages.length, 2)
  await funnel.run([job.id])
  const task = tasks.get(job.taskId)
  assert.equal(job.url, posting)
  assert.equal(task.url, application)
  assert.equal(task.actions.find((action) => action.type === 'fill').fields[0].profileKey, 'email')
  await tasks.setStatus(task, 'done', { prepared: true })
  const capturedCount = task.pageCopies.length
  await funnel.review(job.id)
  assert.ok(task.pageCopies.length > capturedCount)
})

const until = async (check, timeout = 20_000) => {
  const end = Date.now() + timeout
  while (Date.now() < end) {
    const value = await check()
    if (value) return value
    await new Promise((done) => setTimeout(done, 50))
  }
  throw new Error('Timed out waiting for condition.')
}

const form = (extra = '') => `
  <script type="application/ld+json">${JSON.stringify({
    '@context': 'https://schema.org', '@type': 'JobPosting', title: 'Report Developer',
    hiringOrganization: { '@type': 'Organization', name: 'Acme' },
    jobLocation: { address: { addressLocality: 'Chicago', addressRegion: 'IL' } },
    description: '<p>Hybrid role.</p><h3>Responsibilities</h3><ul><li>Build reports</li></ul><h3>Qualifications</h3><ul><li>JavaScript</li></ul>'
  })}</script>
  <form action="/thanks" method="post">
    <label for="first_name">First name</label><input id="first_name" required>
    <label for="last_name">Last name</label><input id="last_name" required>
    <label for="email">Email</label><input id="email" type="email" required>
    <label for="resume">Resume</label><input id="resume" type="file" required>
    ${extra}
    <button type="submit">Submit</button>
  </form>`

const question = '<label for="q1">Are you authorized to work in the US?</label><input id="q1" required>'

test('Greenhouse search filters locally, ranks title matches, and reports board errors', async () => {
  const requests = []
  const fetchImpl = async (url) => {
    requests.push(url)
    if (url.includes('/bad/')) return new Response('', { status: 404 })
    return Response.json({ jobs: [
      { id: 1, title: 'Data Engineer', location: { name: 'Remote, US' } },
      { id: 2, title: 'Data Engineer Manager', location: { name: 'Remote, US' } },
      { id: 3, title: 'Data Engineer', location: { name: 'Chicago' } },
      { id: 4, title: 'Accountant', location: { name: 'Remote, US' } },
      null
    ] })
  }
  const result = await searchGreenhouse({
    boards: ['acme', 'bad'], titles: ['data engineer', 'manager'], locations: ['US'], remoteOnly: true
  }, { fetchImpl })
  assert.deepEqual(result.jobs.map((job) => job.title), ['Data Engineer Manager', 'Data Engineer'])
  assert.equal(result.total, 2)
  assert.equal(result.jobs[0].url, 'https://job-boards.greenhouse.io/acme/jobs/2')
  assert.deepEqual(result.errors, [{ board: 'bad', error: 'HTTP 404' }])
  assert.ok(requests.every((url) => !url.includes('engineer') && !url.includes('US')))
  await assert.rejects(searchGreenhouse({ boards: ['../invalid'] }, { fetchImpl }), /Board names/)
})

test('funnel search reads preferences and adds only a user-selected result', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'job-search-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const profilePath = join(dir, 'profile.json')
  await writeFile(join(dir, 'engineering.pdf'), 'resume')
  await writeFile(profilePath, JSON.stringify({
    values: { email: 'private@example.test' },
    jobSearch: { boards: ['acme'], titles: ['engineer'], locations: ['remote'], remoteOnly: true },
    resumes: [{ id: 'engineering', label: 'Engineering', path: 'engineering.pdf', titleKeywords: ['engineer'] }]
  }))
  const filteredUrl = 'https://my.greenhouse.io/jobs/search?query=solutions%20engineer&work_type[]=remote&employment_type[]=full_time&employment_type[]=contract'
  const app = await createApp({
    profilePath, launch,
    collect: async (url) => {
      assert.equal(url, filteredUrl)
      return [{ url: 'https://job-boards.greenhouse.io/acme/jobs/2', title: 'Solutions Engineer' }]
    },
    searchJobs: (input) => searchGreenhouse(input, { fetchImpl: async () => Response.json({
      jobs: [{ id: 1, title: 'Engineer', location: { name: 'Remote' } }]
    }) }),
    checkLink: async () => ({ status: 'valid', detail: 'fixture' }),
    discover: async () => ({ company: 'Acme', title: 'Engineer', location: 'Remote', questions: [], unknown: [] })
  })
  app.server.listen(0, '127.0.0.1')
  await once(app.server, 'listening')
  t.after(() => app.close())
  const browser = await launch()
  t.after(() => browser.close())
  const page = await browser.newPage()
  await page.goto(`http://127.0.0.1:${app.server.address().port}/`)
  assert.ok(await page.$('[data-screen=funnel]'), 'The root URL opens the redesigned Funnel')
  await page.waitForSelector('#app[data-ready=true]')
  await page.waitForSelector('[href="#/find"]')
  await page.click('a[href="#/import"]')
  await page.waitForSelector('[data-screen=import] a[href="#/import/auto"]')
  await page.click('[data-screen=import] a[href="#/import/auto"]')
  await page.waitForSelector('[data-form=auto-import]')
  await page.click('[data-screen=auto] a[href="#/settings/data"]')
  await page.waitForSelector('dialog[open] [data-form=data-settings] input[type=password]')
  await page.keyboard.press('Escape')
  await page.waitForFunction(() => !document.querySelector('dialog[open]'))
  await page.click('.rail [href="#/funnel"]')
  await page.click('a[href="#/glance"]')
  await page.waitForSelector('[data-screen=glance]')
  assert.equal(await page.$('[data-screen=funnel]'), null)
  await page.click('[data-action=leave-glance]')
  await page.waitForSelector('[data-screen=funnel]')
  const workstationLink = '.rail a[aria-label="Workstation tools"]'
  assert.equal(await page.$eval(workstationLink, (link) => link.getAttribute('href')), '/workstation')
  await page.click(workstationLink)
  await page.waitForSelector('main[aria-label="Workstation"] #stage')
  await page.click('#open-funnel')
  await page.waitForSelector('#app[data-ready=true]')
  assert.equal(new URL(page.url()).pathname, '/')
  await page.waitForSelector('[href="#/find"]')
  await page.click('[href="#/find"]')
  await page.waitForFunction(() => document.querySelector('[data-form=find] [name=titles]')?.value === 'engineer')
  await page.click('[data-form=find] [type=submit]')
  await page.waitForSelector('[data-action=find-add]')
  assert.equal(app.funnel.list().length, 0)
  await page.click('[data-action=find-add]')
  await until(() => app.funnel.list().length === 1)
  assert.equal(app.funnel.list()[0].url, 'https://job-boards.greenhouse.io/acme/jobs/1')
  assert.equal(app.store.list().length, 0)
  await page.click('.rail [href="#/funnel"]')
  const jobLink = `a[href="#/job/${app.funnel.list()[0].id}"]`
  await page.waitForSelector(jobLink)
  await page.click(jobLink)
  await page.click('a[href^="#/resume-pick/"]')
  await page.waitForSelector('[data-choice=pick-resume] [aria-haspopup]')
  await page.click('[data-choice=pick-resume] [aria-haspopup]')
  const resumeOption = '[data-choice=pick-resume] [data-value=engineering]'
  assert.match(await page.$eval(resumeOption, (option) => option.textContent), /suggested/i)
  assert.equal(await page.$eval('[data-choice=pick-resume] [data-value=""]', (option) => option.getAttribute('aria-selected')), 'true')
  await page.click(resumeOption)
  await until(() => app.funnel.list()[0].resumeId === 'engineering')
  await page.waitForFunction(() => !document.querySelector('dialog[open]'))
  await page.click('.rail [href="#/find"]')
  await page.waitForSelector('[data-form=collect] input[type=url]')
  await page.type('[data-form=collect] input[type=url]', filteredUrl)
  await page.locator('[data-form=collect] [type=submit]').click()
  await page.waitForFunction(() => document.querySelector('#notice')?.textContent.includes('Imported 1'))
  assert.ok(app.funnel.list().some((job) => job.url.endsWith('/jobs/2')))
  assert.equal(app.store.list().length, 0)
})

test('CSV parsing handles quotes, blank lines, and column aliases', () => {
  assert.deepEqual(parseCsv('a,"b,""c""",d\r\n1,2,3\n'), [['a', 'b,"c"', 'd'], ['1', '2', '3']])
  const rows = parseJobsCsv('\uFEFFJob URL,Company,Job Title,Notes\nhttps://a.example/1,"Acme, Inc",Dev,"two\nlines"\n\n,,,\nhttps://a.example/2\n')
  assert.deepEqual(rows.map((r) => r.row), [2, 5])
  assert.equal(rows[0].company, 'Acme, Inc')
  assert.equal(rows[0].notes, 'two\nlines')
  assert.throws(() => parseJobsCsv('company,title\nAcme,Dev'), /url/)
  assert.equal(urlKey('https://A.example/jobs/1/?utm_source=x#top'), urlKey('https://a.example/jobs/1'))
})

test('link classification separates closed, broken, sign-in, and unverified pages', () => {
  const kind = (input) => classifyResponse(input).status
  assert.equal(kind({ status: 404 }), 'broken')
  assert.equal(kind({ status: 410 }), 'closed')
  assert.equal(kind({ status: 401 }), 'sign_in')
  assert.equal(kind({ status: 403 }), 'unverified')
  assert.equal(kind({ status: 503 }), 'unverified')
  assert.equal(kind({ status: 200, finalUrl: 'https://boards.greenhouse.io/acme?error=true' }), 'closed')
  assert.equal(kind({ status: 200, html: '<p>Sorry, this position is no longer available.</p>' }), 'closed')
  assert.equal(kind({ status: 200, finalUrl: 'https://x.example/login?next=/job' }), 'sign_in')
  assert.equal(kind({ status: 200, html: '<h1>Dev</h1>' }), 'valid')
})

test('discovery records posting details, questions, and marks the rest unknown', () => {
  const found = extractPosting(form(question), 'https://x.example/job')
  assert.equal(found.company, 'Acme')
  assert.equal(found.title, 'Report Developer')
  assert.equal(found.location, 'Chicago, IL')
  assert.equal(found.remotePolicy, 'Hybrid')
  assert.deepEqual(found.responsibilities, ['Build reports'])
  assert.deepEqual(found.qualifications, ['JavaScript'])
  assert.equal(found.sourceUrl, 'https://x.example/job')
  assert.ok(Date.parse(found.checkedAt))
  assert.deepEqual(found.questions.map((q) => [q.label, q.required, q.profileKey]), [
    ['First name', true, 'firstName'], ['Last name', true, 'lastName'], ['Email', true, 'email'],
    ['Resume', true, 'resume'], ['Are you authorized to work in the US?', true, null]
  ])
  const bare = extractPosting('<html><body>Hello</body></html>', 'https://x.example/')
  assert.equal(bare.company, 'unknown')
  assert.equal(bare.location, 'unknown')
  assert.ok(bare.unknown.includes('responsibilities') && bare.unknown.includes('applicationQuestions'))

  const gh = fromGreenhouse({
    title: 'Engineer', company_name: 'Acme', location: { name: 'Remote - US' }, content: '&lt;h3&gt;Responsibilities&lt;/h3&gt;&lt;ul&gt;&lt;li&gt;Ship&lt;/li&gt;&lt;/ul&gt;',
    questions: [{ label: 'Phone', required: true, fields: [{ name: 'phone', type: 'input_text' }] }, { label: 'Visa?', required: false, fields: [{ name: 'question_1', type: 'multi_value_single_select' }] }]
  }, 'https://job-boards.greenhouse.io/acme/jobs/1')
  assert.equal(gh.questions[0].profileKey, 'phone')
  assert.equal(gh.questions[1].selector, null)
  assert.deepEqual(gh.responsibilities, ['Ship'])
})

test('missingInfo compares questions with profile, saved, and per-job answers', () => {
  const job = { answers: {}, discovery: { questions: [
    { key: 'email', label: 'Email', required: true, type: 'text', profileKey: 'email' },
    { key: 'visa', label: 'Are you authorized to work in the US?', required: true, type: 'text', profileKey: null },
    { key: 'extra', label: 'Extra', required: false, type: 'text', profileKey: null }
  ] } }
  assert.deepEqual(missingInfo(job, { values: {} }).map((m) => m.key), ['email', 'visa'])
  assert.deepEqual(missingInfo(job, { values: { email: 'a@b.c' } }, { visa: 'yes' }), [])
  job.answers.visa = 'no'
  assert.deepEqual(missingInfo(job, { values: { email: 'a@b.c' } }), [])
})

test('résumé library uploads, replaces, downloads and archives local files without changing queued attachments', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'funnel-resume-library-'))
  const profilePath = join(dir, 'profile.json')
  await writeFile(join(dir, 'existing.txt'), 'Existing résumé')
  await writeFile(profilePath, JSON.stringify({ values: { email: 'private@example.test', resume: 'existing.txt' },
    resumes: [{ id: 'existing', label: 'Existing', path: 'existing.txt' }] }))
  const app = await createApp({ profilePath, dataFile: join(dir, 'tasks.json'), checkLink: async () => ({ status: 'valid' }),
    discover: async () => ({ unknown: [], questions: [{ key: 'resume', label: 'Resume', required: true, type: 'file', selector: '#resume', profileKey: 'resume' }] }) })
  t.after(async () => { await app.close(); await rm(dir, { recursive: true, force: true }) })
  app.server.listen(0, '127.0.0.1')
  await once(app.server, 'listening')
  const base = `http://127.0.0.1:${app.server.address().port}`
  const resumes = '/api/funnel/resumes'
  const call = (path, method = 'GET', body) => fetch(base + path, { method,
    headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined })
  const upload = (name, text) => ({ name, contentBase64: Buffer.from(text).toString('base64') })

  assert.equal((await (await call(resumes)).json())[0].id, 'existing')
  const added = await call(resumes, 'POST', { label: 'Systems', titleKeywords: ['platform'], file: upload('resume.txt', 'Version one'), makeDefault: true })
  assert.equal(added.status, 201)
  const entry = await added.json()
  const path = `${resumes}/${entry.id}`
  assert.equal(entry.version, 1)
  assert.equal(entry.isDefault, true)
  assert.equal(await (await call(`${path}/file`)).text(), 'Version one')
  const job = await app.funnel.create({ url: 'https://jobs.example/engineer' }, { review: false })
  await app.funnel.review(job.id)
  app.funnel.start = () => {}
  await app.funnel.run([job.id])
  const queued = app.store.get(job.taskId).actions.find(({ type }) => type === 'fill').values.resume

  const replaced = await call(path, 'PATCH', { label: 'Updated systems', file: upload('new-resume.txt', 'Version two') })
  assert.equal(replaced.status, 200)
  assert.equal((await replaced.json()).version, 2)
  assert.equal(await (await call(`${path}/file`)).text(), 'Version two')
  assert.equal(await readFile(resolve(dir, queued), 'utf8'), 'Version one')
  assert.equal((await call(path, 'PATCH', { file: upload('../outside.txt', 'Invalid filename') })).status, 400)
  assert.equal((await call(path, 'DELETE')).status, 200)
  const library = await (await call(resumes)).json()
  assert.equal(library.find(({ id }) => id === entry.id).archived, true)
  assert.equal(library.some(({ isDefault }) => isDefault), false)
  const profile = JSON.parse(await readFile(profilePath, 'utf8'))
  assert.equal(profile.values.email, 'private@example.test')
  assert.equal(profile.values.resume, undefined)
  assert.equal(await readFile(join(dir, 'existing.txt'), 'utf8'), 'Existing résumé')
  const other = await app.funnel.create({ url: 'https://jobs.example/another' }, { review: false })
  assert.equal((await call(`/api/funnel/jobs/${other.id}`, 'PATCH', { resumeId: entry.id })).status, 400)
  assert.equal((await call(path, 'PATCH', { archived: false })).status, 200)
  assert.equal((await call(`/api/funnel/jobs/${other.id}`, 'PATCH', { resumeId: entry.id })).status, 200)
})

test('resume selection checks local files and queues the chosen variant', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'job-resumes-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const profilePath = join(dir, 'profile.json')
  await writeFile(join(dir, 'data.pdf'), 'data resume')
  await writeFile(profilePath, JSON.stringify({
    values: { resume: 'missing.pdf' },
    resumes: [
      { id: 'data', label: 'Data', path: 'data.pdf', titleKeywords: ['analyst'] },
      { id: 'missing', label: 'Unavailable', path: 'missing.pdf' }
    ]
  }))
  const tasks = new TaskStore()
  const funnel = new Funnel({
    tasks, profilePath,
    checkLink: async () => ({ status: 'valid', detail: 'fixture' }),
    discover: async () => ({
      company: 'Acme', title: 'Analyst', location: 'Remote',
      questions: [{ key: 'resume', label: 'Resume', required: true, type: 'file', selector: '#resume', profileKey: 'resume' }]
    })
  })
  const job = await funnel.create({ url: 'https://example.test/job' }, { review: false })
  await funnel.review(job.id)
  assert.equal(job.stage, 'Needs Information')
  assert.match(job.missing[0].label, /file not found/)
  assert.deepEqual((await funnel.resumeOptions()).map(({ id, available }) => [id, available]), [['data', true], ['missing', false]])
  await assert.rejects(funnel.update(job.id, { resumeId: 'unknown' }), /not in the profile/)
  await funnel.update(job.id, { resumeId: 'data' })
  assert.equal(job.stage, 'Ready')
  await funnel.run([job.id])
  assert.equal(tasks.list()[0].actions.find((action) => action.type === 'fill').values.resume, 'data.pdf')

  const other = await funnel.create({ url: 'https://example.test/other' }, { review: false })
  await funnel.review(other.id)
  await funnel.update(other.id, { resumeId: 'data' })
  await rm(join(dir, 'data.pdf'))
  await assert.rejects(funnel.run([other.id]), /not ready/i)
  assert.equal(tasks.list().length, 1)
})

test('Markdown profile produces a PDF and supplies only the chosen career context', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'job-markdown-resume-'))
  const tasks = new TaskStore()
  const profilePath = join(dir, 'profile.json')
  await writeFile(profilePath, JSON.stringify({ values: {}, draftingFacts: 'Shared applicant facts.' }))
  const questions = [
    { key: 'resume', label: 'Résumé', required: true, type: 'file', selector: '#resume', profileKey: 'resume' },
    { key: 'experience', label: 'Describe your experience.', required: true, type: 'textarea', selector: '#experience' }
  ]
  const funnel = new Funnel({ tasks, profilePath, checkLink: async () => ({ status: 'valid' }), discover: async () => ({ questions }) })
  t.after(async () => { await funnel.closeDiscovery(); await rm(dir, { recursive: true, force: true }) })
  const upload = (name, text) => ({ name, contentBase64: Buffer.from(text).toString('base64') })
  const source = { sections: { 'Personal Information': { 'First Name': 'Example', Email: 'private@example.test', Address: 'Private street' },
    'Job Preferences': { 'Expected Salary': 'Private salary' }, 'Work Experience': [{ title: 'Platform engineer', description: 'Built platform pipelines.' }],
    'Additional Context': 'Private notes' } }
  const platform = await funnel.saveResume(null, { label: 'Platform', makeDefault: true,
    file: upload('platform.md', `# Platform profile\n\n\x60\x60\x60json\n${JSON.stringify(source)}\n\x60\x60\x60`) })
  const data = await funnel.saveResume(null, { label: 'Data', file: upload('data.md', '# Data résumé\n\n## Experience\n- Built data pipelines.') })
  assert.equal(platform.filename, 'platform.pdf')
  assert.equal((await funnel.resumeLibrary.file(platform.id)).bytes.subarray(0, 5).toString(), '%PDF-')
  const job = await funnel.create({ url: 'https://jobs.example/role' }, { review: false })
  await funnel.review(job.id)
  const initial = await funnel.generationContext(job.id)
  assert.equal(initial.jobContext.resumeProfile, 'Platform')
  assert.match(initial.facts, /Built platform pipelines/)
  assert.doesNotMatch(initial.facts, /data pipelines|private@example|Private street|Private salary|Private notes/)
  await funnel.answer(job.id, [{ key: 'experience', value: 'Platform answer', save: true }])
  await funnel.update(job.id, { resumeId: data.id })
  assert.equal(job.stage, 'Needs Information')
  const result = await funnel.draftQuestion(job.id, 'experience', async (_question, facts) => facts)
  assert.match(result.answer, /Built data pipelines/)
  assert.doesNotMatch(result.answer, /platform pipelines/)
  await funnel.answer(job.id, [{ key: 'experience', value: 'Data answer' }])
  await funnel.run([job.id])
  const values = tasks.get(job.taskId).actions.find(({ type }) => type === 'fill').values
  assert.match(values.resume, /\/data\.pdf$/)
  assert.deepEqual(await readFile(resolve(dir, values.resume)), (await funnel.resumeLibrary.file(data.id)).bytes)
  const browser = await launch()
  t.after(() => browser.close())
  const page = await browser.newPage()
  await page.setContent('<label for="resume">Résumé</label><input type="file" id="resume" accept=".pdf"><label for="cover">Cover letter</label><input type="file" id="cover"><textarea id="experience"></textarea>')
  const { fields } = tasks.get(job.taskId).actions.find(({ type }) => type === 'fill')
  assert.deepEqual(await fillApplication(page, { fields }, { values }, profilePath), [])
  assert.equal(await page.$eval('#resume', (input) => input.files[0].name), 'data.pdf')
  assert.equal(await page.$eval('#cover', (input) => input.files.length), 0)
  assert.equal(await page.$eval('#experience', (input) => input.value), 'Data answer')
})

test('the backend queues 1,000 ready jobs and rejects 1,001', async () => {
  const tasks = new TaskStore()
  let started = 0
  const funnel = new Funnel({ tasks, profilePath: '/nonexistent/profile.json', start: () => { started++ } })
  const discovery = { questions: [{ key: 'email', label: 'Email', required: true, type: 'text', selector: '[id="email"]', profileKey: 'email' }] }
  const dir = await mkdtemp(join(tmpdir(), 'job-funnel-limit-'))
  const profilePath = join(dir, 'profile.json')
  await writeFile(profilePath, JSON.stringify({ values: { email: 'a@b.c' } }))
  funnel.profilePath = profilePath
  for (let i = 0; i < MAX_RUN + 1; i++) {
    funnel.jobs.push({ id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`, url: `https://jobs.example/${i}`, company: 'Acme', title: `Job ${i}`, stage: 'Ready', answers: {}, missing: [], discovery, taskId: null, attempted: false })
  }
  const ids = funnel.list().map((job) => job.id)
  await assert.rejects(funnel.run(ids), (error) => error.status === 400 && /up to 1,000 jobs per run; 1,001 were selected/.test(error.message))
  assert.equal(tasks.list().length, 0)
  await funnel.run(ids.slice(0, MAX_RUN))
  assert.equal(tasks.list().length, MAX_RUN)
  assert.equal(funnel.counts().stages.Queued, MAX_RUN)
  assert.equal(funnel.counts().stages.Ready, 1)
  assert.equal(started, 1)
  await rm(dir, { recursive: true, force: true })
})

test('a submit that may have gone through is flagged, never resubmitted, and Submitted needs confirmation', async () => {
  const tasks = new TaskStore()
  const funnel = new Funnel({ tasks, start: () => {} })
  const discovery = { questions: [] }
  const make = (n) => ({ id: `00000000-0000-4000-8000-00000000000${n}`, url: `https://jobs.example/${n}`, stage: 'Queued', answers: {}, missing: [], discovery, taskId: null, attempted: false })
  const [a, b, c] = [make(1), make(2), make(3)]
  funnel.jobs.push(a, b, c)
  const [ta, tb, tc] = await tasks.createBatch([a, b, c].map((job) => ({ url: job.url, autoQueue: true })))
  a.taskId = ta.id; b.taskId = tb.id; c.taskId = tc.id

  await tasks.setStatus(ta, 'done', { confirmed: true, submitAttempted: true })
  assert.equal(a.stage, 'Submitted')
  await tasks.setStatus(tb, 'done', { confirmed: false, submitAttempted: true })
  assert.equal(b.stage, 'Needs Review')
  await tasks.setStatus(tc, 'failed', { error: 'boom', submitAttempted: false })
  assert.equal(c.stage, 'Failed')

  await assert.rejects(funnel.retry([a.id]), /cannot be retried/)
  await assert.rejects(funnel.retry([b.id]), (error) => error.blocked[0].reason.includes('Check the employer confirmation'))
  await tasks.setStatus(ta, 'failed') // a stale event must not demote a submitted job
  assert.equal(a.stage, 'Submitted')
  await funnel.resolve(b.id, 'not_submitted')
  assert.equal(b.stage, 'Failed')
  assert.equal(tb.submitAttempted, false)
  await tasks.setStatus(tc, 'done', { prepared: true, confirmed: false })
  await funnel.resolve(c.id, 'submitted')
  assert.equal(c.stage, 'Submitted')
  assert.equal(c.reason, 'Confirmed manually.')
  assert.equal(tc.confirmed, true)
  await assert.rejects(tasks.enqueue(tc.id), /Submission may already have occurred/)
})

test('discovery rotates up to three approved routes only for connection failures', async () => {
  const routes = configuredDiscoveryProxies('http://proxy-one:8080, http://proxy-two:8080,http://proxy-one:8080, https://proxy-three:8080,http://unused:8080')
  const url = 'https://jobs.company.com/careers/platform'
  const calls = []
  const networkFailure = () => Object.assign(new Error('Timeout'), { code: 'ETIMEDOUT' })
  const strategy = createConnectionStrategy({ proxies: routes,
    read: async (target, { request }) => {
      if (request) return request(target)
      calls.push('direct')
      throw networkFailure()
    }, proxyRequest: async (_url, proxy) => {
      calls.push(proxy)
      if (proxy !== routes[2]) throw networkFailure()
      return { link: { status: 'valid' }, posting: { title: 'Platform Engineer', company: 'Company', description: 'Own system reliability.' } }
    }, render: async () => {
      calls.push('chrome')
      return { browserLink: { status: 'valid' }, questions: [{ label: 'Email' }] }
    } })
  const found = await strategy('job', url)
  assert.deepEqual(calls, ['direct', ...routes, 'chrome'])
  assert.deepEqual(found.connection.attempts.map(({ route }) => route), ['direct', 'proxy-1', 'proxy-2', 'proxy-3', 'chrome'])
  assert.equal(found.title, 'Platform Engineer')
  for (const link of [{ status: 'sign_in' }, { status: 'unverified', accessRestricted: true },
    { status: 'unverified', retryable: true, rateLimited: true }]) {
    const blocked = await createConnectionStrategy({ proxies: routes, read: async () => ({ link }),
      proxyRequest: () => assert.fail('A restriction must not rotate connections.'),
      render: () => assert.fail('A restriction must not automatically reopen the posting.') })('job', url)
    assert.equal(blocked.connection.attempts.length, 1)
    assert.equal(blocked.browserLink, link)
  }
})

test('a JSON lookup uses public search sources and only rechecks the same application automatically', async () => {
  const original = 'https://boards.greenhouse.io/acme/jobs/789?session=private-token'
  const exact = 'https://job-boards.greenhouse.io/acme/jobs/789'
  const nearby = 'https://job-boards.greenhouse.io/acme/jobs/790'
  const invented = 'https://job-boards.greenhouse.io/acme/jobs/791'
  const lookup = (job) => searchPublicPosting(job, { apiKey: 'fixture-only', fetchImpl: async (_url, request) => {
    assert.equal(JSON.parse(request.body).max_tool_calls, 1)
    assert.doesNotMatch(request.body, /private-token/)
    return { ok: true, json: async () => ({ output: [
      { type: 'web_search_call', action: { sources: [{ url: exact }, { url: nearby }] } },
      { type: 'message', content: [{ type: 'output_text', text: JSON.stringify({ candidates: [
        { url: nearby, title: 'Related role' }, { url: invented, title: 'Fabricated' }, { url: exact, title: 'Platform Engineer' }
      ] }) }] }
    ] }) }
  } })
  const requests = []
  const strategy = createConnectionStrategy({ lookup, read: async (url) => {
    requests.push(url)
    return { link: { status: url === original ? 'broken' : 'valid' } }
  }, render: async (_id, url) => ({ browserLink: { status: 'valid' }, applicationUrl: url,
    applicationEntryUrl: url, questions: [{ label: 'Email' }] }) })
  const found = await strategy('job', original, { company: 'Acme', title: 'Platform Engineer' }, { lastAttempt: true })
  assert.deepEqual(requests, [original, exact])
  assert.equal(found.connection.verifiedAlternate, exact)
  assert.deepEqual(found.connection.lookup.candidates.map(({ url, exactPosting }) => [url, exactPosting]), [[nearby, false], [exact, true]])
  assert.doesNotMatch(JSON.stringify(found.connection), /private-token|791/)
})

test('discovery continues in the signed-in Chrome tab and remembers the successful route', async (t) => {
  const requests = []
  const board = createServer((request, response) => {
    requests.push(request.url)
    response.setHeader('Content-Type', 'text/html')
    if (request.url === '/finish-sign-in') {
      response.writeHead(302, { 'Set-Cookie': 'local_fixture=accepted; Path=/', Location: '/jobs/engineer' })
      return response.end()
    }
    if (request.url === '/jobs/different-role') return response.end('<h1>Different role</h1><input type="email">')
    if (!request.headers.cookie?.includes('local_fixture=accepted')) {
      response.statusCode = 401
      return response.end('<h1>Sign in</h1><input type="password">')
    }
    response.end('<script type="application/ld+json">{"@type":"JobPosting","title":"Engineer","description":"Build systems.","hiringOrganization":{"name":"Example"}}</script><h1>Engineer</h1><form><label>Email <input id="email" type="email" required></label></form>')
  })
  board.listen(0, '127.0.0.1')
  await once(board, 'listening')
  const app = await createApp({ launch })
  t.after(async () => { await app.close(); await new Promise((done) => board.close(done)) })
  app.server.listen(0, '127.0.0.1')
  await once(app.server, 'listening')
  const origin = `http://127.0.0.1:${board.address().port}`
  const base = `http://127.0.0.1:${app.server.address().port}`
  const job = await app.funnel.create({ url: `${origin}/jobs/engineer` })
  const post = (action) => fetch(`${base}/api/funnel/jobs/${job.id}/${action}`, { method: 'POST' })
  await app.funnel.settled()
  assert.equal(job.link.status, 'sign_in')
  assert.equal((await post('continue-review')).status, 409)
  assert.equal((await post('focus')).status, 200)
  const tab = (await app.runner.browser.pages()).find((page) => page.url() === job.url)
  assert.ok(tab)
  assert.equal((await post('continue-review')).status, 200)
  assert.equal(job.link.status, 'sign_in')
  assert.equal(job.discoveryViaChrome, undefined)
  await tab.goto(`${origin}/jobs/different-role`)
  assert.equal((await post('continue-review')).status, 200)
  assert.match(job.link.detail, /return to this job/i)
  await tab.goto(`${origin}/finish-sign-in`)
  const before = requests.filter((url) => url === '/jobs/engineer').length
  assert.equal((await post('continue-review')).status, 200)
  assert.equal(job.link.status, 'valid')
  assert.equal(job.discovery.questions[0].label, 'Email')
  assert.equal(job.discoveryViaChrome, true)
  await app.funnel.reviewMany([job.id])
  await app.funnel.settled()
  assert.equal(requests.filter((url) => url === '/jobs/engineer').length, before)
  assert.equal(job.discoveryWork.status, 'complete')
})

test('manual login hands its actual authenticated tab back to Funnel review', async t => {
  const requests = []
  const board = createServer((request, response) => {
    requests.push(request.url)
    response.setHeader('Content-Type', 'text/html')
    if (request.url === '/finish-sign-in') {
      response.writeHead(302, { 'Set-Cookie': 'signed_in=yes; Path=/', Location: '/jobs/engineer' })
      return response.end()
    }
    if (!request.headers.cookie?.includes('signed_in=yes')) {
      response.statusCode = 401
      return response.end('<h1>Sign in</h1><input type="password">')
    }
    response.end('<h1>Engineer</h1><label>Email<input type="email" required></label>')
  })
  board.listen(0, '127.0.0.1')
  await once(board, 'listening')
  t.after(() => { board.closeAllConnections(); board.close() })
  const app = await createApp({ launch })
  app.server.listen(0, '127.0.0.1')
  await once(app.server, 'listening')
  t.after(() => app.close())
  const origin = `http://127.0.0.1:${board.address().port}`
  const base = `http://127.0.0.1:${app.server.address().port}`
  const job = await app.funnel.create({ url: origin + '/jobs/engineer' })
  await app.funnel.settled()
  const post = action => fetch(`${base}/api/funnel/jobs/${job.id}/${action}`, { method: 'POST' })
  assert.equal((await post('focus')).status, 200)
  const oldReviewTarget = job.reviewTabId
  const loginResponse = await post('login')
  assert.equal(loginResponse.status, 200)
  const task = await loginResponse.json()
  const loginTab = app.runner.taskPage(task.id)
  await loginTab.goto(origin + '/finish-sign-in')
  const currentTarget = await chromeTargetId(loginTab)
  const before = requests.filter(path => path === '/jobs/engineer').length
  assert.equal((await post('continue-review')).status, 200)
  assert.equal(job.reviewTabId, currentTarget)
  assert.equal(job.link.status, 'valid')
  assert.equal(requests.filter(path => path === '/jobs/engineer').length, before)
  assert.ok(oldReviewTarget)
})

test('bulk revalidation keeps sign-in, access blocks and scheduled cooldowns on hold', async (t) => {
  let requests = 0
  const funnel = new Funnel({ tasks: new TaskStore(), checkLink: async () => { requests++; return { status: 'closed' } } })
  t.after(() => funnel.closeDiscovery())
  const jobs = await Promise.all(['sign-in', 'blocked', 'cooldown', 'ordinary'].map((label) => funnel.create({ url: `https://fixture.example/${label}` }, { review: false })))
  jobs[0].link = { status: 'sign_in' }
  jobs[1].link = { status: 'unverified', accessRestricted: true }
  const nextAt = Date.now() + 100_000
  jobs[2].discoveryWork = { status: 'waiting', attempts: 1, nextAt }
  const queued = await funnel.reviewMany(jobs.map(({ id }) => id))
  await funnel.settled()
  assert.deepEqual(queued.map(({ id }) => id), [jobs[3].id])
  assert.deepEqual(jobs[2].discoveryWork, { status: 'waiting', attempts: 1, nextAt })
  assert.equal(requests, 1)
})

test('browser review starts with public HTTP, keeps its tab, and respects a site rate limit', async (t) => {
  const requests = []
  const board = createServer((req, res) => {
    requests.push({ path: req.url, preflight: /posting check/.test(req.headers['user-agent']) })
    res.setHeader('Content-Type', 'text/html')
    if (req.url === '/blocked') {
      res.statusCode = 403
      return res.end('Blocked HTTP check')
    }
    if (req.url === '/limited' && !/posting check/.test(req.headers['user-agent'])) {
      res.statusCode = 429
      res.setHeader('Retry-After', '120')
      return res.end('<h1>Too many requests</h1>')
    }
    res.end('<title>Chrome application</title><form><label>Email <input type="email" required></label></form>')
  })
  board.listen(0, '127.0.0.1')
  await once(board, 'listening')
  t.after(() => board.close())
  const app = await createApp({ launch })
  app.server.listen(0, '127.0.0.1')
  await once(app.server, 'listening')
  t.after(() => app.close())
  const origin = `http://127.0.0.1:${board.address().port}`
  const url = `${origin}/posting`
  await app.funnel.importCsv(`url\n${url}`)
  await app.funnel.settled()
  const [posting] = app.funnel.list()
  assert.equal(posting.link.status, 'valid')
  assert.equal(posting.discovery.pages.length, 1)
  assert.deepEqual(requests.filter((request) => request.path === '/posting').map(({ preflight }) => preflight), [true, false])
  assert.deepEqual(posting.connection.attempts.map(({ route }) => route), ['direct', 'chrome'])
  const [tab] = (await app.runner.browser.pages()).filter((page) => page.url() === url)
  assert.ok(tab)
  await app.funnel.review(posting.id)
  assert.deepEqual((await app.runner.browser.pages()).filter((page) => page.url() === url), [tab])
  const focus = await fetch(`http://127.0.0.1:${app.server.address().port}/api/funnel/jobs/${posting.id}/focus`, { method: 'POST' })
  assert.equal(focus.status, 200)
  const blocked = await app.funnel.create({ url: `${origin}/blocked` })
  await app.funnel.settled()
  assert.equal(blocked.link.accessRestricted, true)
  assert.deepEqual(requests.filter((request) => request.path === '/blocked').map(({ preflight }) => preflight), [true])
  const report = await fetch(`http://127.0.0.1:${app.server.address().port}/api/funnel/jobs/${blocked.id}/connection`).then((response) => response.json())
  assert.deepEqual(report.connection.attempts.map(({ route }) => route), ['direct'])
  const throttled = await app.funnel.create({ url: `${origin}/limited` })
  await app.funnel.settled()
  assert.equal(throttled.link.status, 'unverified')
  assert.equal(throttled.reviewPages.length, 1)
  assert.equal(throttled.discoveryWork.status, 'waiting')
  assert.ok(throttled.discoveryWork.nextAt > Date.now() + 100_000)
  const next = await app.funnel.create({ url: `${origin}/next` })
  await app.funnel.settled()
  assert.match(next.reason, /retried after/)
  assert.equal(next.discoveryWork.attempts, 0)
  assert.equal(next.discoveryWork.nextAt, throttled.discoveryWork.nextAt)
  assert.ok(!requests.some((request) => request.path === '/next'))
})

test('clicking tasks switches Chrome tabs while funnel review follows its linked task and shares cookies', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'funnel-owned-tabs-'))
  const profilePath = join(dir, 'profile.json')
  await writeFile(profilePath, JSON.stringify({ values: { email: 'candidate@example.test' } }))
  let releaseSlow
  const slowRequested = new Promise((done) => { releaseSlow = done })
  const board = createServer((request, response) => {
    response.setHeader('Content-Type', 'text/html')
    if (request.url === '/posting') {
      response.setHeader('Set-Cookie', 'session=fixture; Path=/')
      return response.end('<title>Local posting</title><a href="/application">Apply now</a>')
    }
    if (request.url === '/application') {
      return response.end('<title>Local application</title><input id="email" type="email" aria-label="Email" required>')
    }
    if (request.url === '/slow') return releaseSlow(() => response.end('<title>Slow task</title>'))
    response.end('<title>Other task</title>')
  })
  board.listen(0, '127.0.0.1')
  await once(board, 'listening')
  const app = await createApp({ launch, profilePath, fieldDelay: 0 })
  t.after(async () => { await app.close(); await new Promise((done) => board.close(done)); await rm(dir, { recursive: true, force: true }) })
  app.server.listen(0, '127.0.0.1')
  await once(app.server, 'listening')
  const origin = `http://127.0.0.1:${board.address().port}`
  const workstation = `http://127.0.0.1:${app.server.address().port}`
  const job = await app.funnel.create({ url: `${origin}/posting` })
  await app.funnel.settled()
  const [review] = (await app.runner.browser.pages()).filter((page) => page.url() === `${origin}/application`)
  await app.funnel.run([job.id])
  await app.runner.looping
  const task = app.store.get(job.taskId)
  const application = app.runner.page
  assert.ok(task.prepared)
  assert.notEqual(application, review)
  assert.equal(await application.evaluate(() => document.cookie), 'session=fixture')
  assert.equal(await application.$eval('#email', (field) => field.value), 'candidate@example.test')
  assert.equal(await review.$eval('#email', (field) => field.value), '')
  assert.equal((await fetch(`${workstation}/api/funnel/jobs/${job.id}/focus`, { method: 'POST' })).status, 200)
  assert.equal(await application.evaluate(() => document.visibilityState), 'visible')

  const other = await app.store.create({ url: `${origin}/other`, actions: [{ type: 'open' }] })
  const ui = await app.runner.browser.newPage()
  await ui.goto(`${workstation}/workstation`)
  await ui.click(`[data-task-id="${other.id}"] .title`)
  await app.runner.browser.waitForTarget((target) => target.url() === other.url)
  const [otherPage] = (await app.runner.browser.pages()).filter((page) => page.url() === other.url)
  assert.equal(await otherPage.evaluate(() => document.cookie), 'session=fixture')
  assert.equal(other.status, 'idle')
  await otherPage.waitForFunction(() => document.visibilityState === 'visible', { polling: 50 })
  assert.equal(await otherPage.evaluate(() => document.visibilityState), 'visible')
  await ui.bringToFront()
  await ui.click(`[data-task-id="${task.id}"] .title`)
  await application.waitForFunction(() => document.visibilityState === 'visible')
  assert.equal(await application.$eval('#email', (field) => field.value), 'candidate@example.test')
  assert.equal(otherPage.url(), other.url)
  assert.equal(review.url(), application.url())
  const slow = await app.store.create({ url: `${origin}/slow`, actions: [{ type: 'open' }] })
  const focusSlow = fetch(`${workstation}/api/tasks/${slow.id}/focus`, { method: 'POST' })
  const finishSlow = await slowRequested
  try {
    assert.equal((await fetch(`${workstation}/api/funnel/jobs/${job.id}/focus`, { method: 'POST' })).status, 200)
  } finally {
    finishSlow()
  }
  assert.equal((await focusSlow).status, 200)
  assert.equal(await application.evaluate(() => document.visibilityState), 'visible')
  app.runner.taskTabs = new ChromeTabs()
  assert.equal((await fetch(`${workstation}/api/tasks/${task.id}/focus`, { method: 'POST' })).status, 200)
  assert.equal(await application.evaluate(() => document.visibilityState), 'visible')
  assert.equal(await application.$eval('#email', (field) => field.value), 'candidate@example.test')
})

test('funnel flow: preview, import, discovery, answers, queue, approval, and retry', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'job-funnel-app-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await writeFile(join(dir, 'resume.txt'), 'Sample resume')
  await writeFile(join(dir, 'selected.txt'), 'Selected resume')
  await writeFile(join(dir, 'profile.json'), JSON.stringify({
    values: { firstName: 'Jordan', lastName: 'Example', email: 'jordan@example.com', resume: 'resume.txt' },
    resumes: [{ id: 'selected', label: 'Selected', path: 'selected.txt', titleKeywords: ['developer'] }]
  }))

  const submissions = []
  const board = createServer((req, res) => {
    res.setHeader('Content-Type', 'text/html')
    const path = req.url.split('?')[0]
    if (req.method === 'POST') { submissions.push(path); res.end('<h1>Thank you for applying</h1>'); return }
    if (path === '/job/ok') res.end(form())
    else if (path === '/job/needs') res.end(form(question))
    else if (path === '/job/needs2') res.end('<h1>Analyst II posting</h1><a href="/job/needs2/apply">Apply now</a>')
    else if (path === '/job/needs2/apply') res.end(form(`<script>document.currentScript.insertAdjacentHTML('beforebegin', ${JSON.stringify(question)})</script>`))
    else if (path === '/job/closed') { res.statusCode = 410; res.end('gone') }
    else if (path === '/job/login') { res.statusCode = 401; res.end('sign in') }
    else if (path === '/job/flaky') { res.statusCode = 503; res.end('later') }
    else { res.statusCode = 404; res.end('missing') }
  })
  board.listen(0, '127.0.0.1')
  await once(board, 'listening')
  t.after(() => board.close())
  const origin = `http://127.0.0.1:${board.address().port}`

  const app = await createApp({ dataFile: join(dir, 'tasks.json'), profilePath: join(dir, 'profile.json'), launch })
  app.server.listen(0, '127.0.0.1')
  await once(app.server, 'listening')
  t.after(() => app.close())
  const base = `http://127.0.0.1:${app.server.address().port}`
  const call = async (path, method = 'GET', body) => {
    const res = await fetch(base + path, { method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body && JSON.stringify(body) })
    return { status: res.status, body: await res.json() }
  }
  const stageOf = async (id) => (await call(`/api/funnel/jobs/${id}`)).body.stage
  const settle = () => app.funnel.settled()

  const csv = [
    'url,company,job title,location,notes',
    `${origin}/job/ok,Acme,,Chicago,first`,
    `${origin}/job/ok?utm_source=newsletter,Acme,Duplicate,,`,
    `${origin}/job/missing,Ghost,Gone,,`,
    `${origin}/job/needs,Acme,Analyst,,`,
    `${origin}/job/needs2,Acme,Analyst II,,`,
    `${origin}/job/closed,Acme,Old,,`,
    `${origin}/job/login,Acme,Private,,`,
    `${origin}/job/flaky,Acme,Flaky,,`,
    'not a url,Bad,Row,,'
  ].join('\n')

  assert.match((await fetch(base + '/')).headers.get('content-type'), /html/)
  assert.equal((await call('/api/funnel/preview', 'POST', { csv: 'company\nAcme' })).status, 400)
  const preview = (await call('/api/funnel/preview', 'POST', { csv })).body
  const byRow = Object.fromEntries(preview.rows.map((row) => [row.row, row]))
  assert.equal(byRow[2].link.status, 'valid')
  assert.deepEqual(byRow[3].duplicate, { of: 'csv', row: 2 })
  assert.equal(byRow[4].link.status, 'broken')
  assert.equal(byRow[7].link.status, 'closed')
  assert.equal(byRow[8].link.status, 'sign_in')
  assert.equal(byRow[9].link.status, 'unverified')
  assert.match(byRow[10].errors[0], /valid url/i)
  assert.deepEqual(
    { importable: preview.summary.importable, duplicates: preview.summary.duplicates, invalid: preview.summary.invalid, closed: preview.summary.closed, broken: preview.summary.broken, signIn: preview.summary.signIn, unverified: preview.summary.unverified },
    { importable: 5, duplicates: 1, invalid: 1, closed: 1, broken: 1, signIn: 1, unverified: 1 }
  )
  assert.equal((await call('/api/funnel')).body.jobs.length, 0, 'preview imports nothing')

  const imported = await call('/api/funnel/import', 'POST', { csv })
  assert.equal(imported.status, 201)
  assert.equal(imported.body.imported, 5)
  assert.deepEqual(imported.body.skipped.map((s) => s.row), [3, 4, 7, 10])
  await settle()

  const jobs = Object.fromEntries((await call('/api/funnel')).body.jobs.map((job) => [job.title || job.discovery?.title, job]))
  const ok = jobs['Report Developer']
  assert.equal(ok.stage, 'Ready')
  assert.equal(ok.company, 'Acme')
  assert.equal(ok.discovery.sourceUrl, `${origin}/job/ok`)
  assert.deepEqual(ok.discovery.responsibilities, ['Build reports'])
  assert.equal((await call(`/api/funnel/jobs/${ok.id}`, 'PATCH', { resumeId: 'selected' })).body.resumeId, 'selected')
  const needs = jobs.Analyst
  assert.equal(needs.stage, 'Needs Information')
  assert.deepEqual(needs.missing.map((m) => m.label), ['Are you authorized to work in the US?'])
  assert.equal(jobs['Analyst II'].stage, 'Needs Information')
  const browserJob = jobs['Analyst II']
  assert.equal((await call(`/api/funnel/jobs/${browserJob.id}/review`, 'POST')).status, 202)
  await settle()
  const reread = (await call(`/api/funnel/jobs/${browserJob.id}`)).body
  assert.equal(reread.discovery.applicationUrl, `${origin}/job/needs2/apply`)
  assert.equal(reread.discovery.pages.length, 2)
  assert.deepEqual(reread.missing.map((field) => field.label), ['Are you authorized to work in the US?'])
  assert.equal(jobs.Private.stage, 'Needs Review')
  assert.match(jobs.Private.reason, /sign-in/)
  assert.equal(jobs.Flaky.stage, 'Needs Review')
  assert.match(jobs.Flaky.reason, /could not be verified/)
  assert.equal((await call('/api/funnel')).body.counts.stages['Needs Information'], 2)

  // Jobs with unanswered required questions cannot be queued.
  const blocked = await call('/api/funnel/run', 'POST', { ids: [ok.id, needs.id] })
  assert.equal(blocked.status, 409)
  assert.equal(blocked.body.blocked[0].id, needs.id)
  assert.equal((await call('/api/tasks')).body.length, 0)

  // Answer once, reuse on the other job, and readiness is rechecked.
  assert.equal((await call(`/api/funnel/jobs/${needs.id}/answers`, 'POST', { answers: [{ key: 'nope', value: 'x' }] })).status, 400)
  const answered = await call(`/api/funnel/jobs/${needs.id}/answers`, 'POST', { answers: [{ key: needs.missing[0].key, value: 'Yes', save: true }] })
  assert.equal(answered.body.stage, 'Ready')
  assert.equal(await stageOf(jobs['Analyst II'].id), 'Ready')

  // CRUD: add, edit, delete.
  const added = await call('/api/funnel/jobs', 'POST', { url: `${origin}/job/ok`, title: 'dup' })
  assert.equal(added.status, 409)
  const fresh = (await call('/api/funnel/jobs', 'POST', { url: `${origin}/job/closed` })).body
  await settle()
  assert.equal(await stageOf(fresh.id), 'Needs Review')
  const fixed = await call(`/api/funnel/jobs/${fresh.id}`, 'PATCH', { url: `${origin}/job/ok?variant=b`, notes: 'corrected' })
  assert.equal(fixed.body.notes, 'corrected')
  await settle()
  assert.equal(await stageOf(fresh.id), 'Ready')
  assert.equal((await call(`/api/funnel/jobs/${fresh.id}`, 'DELETE')).status, 200)
  assert.equal((await call(`/api/funnel/jobs/${fresh.id}`)).status, 404)

  // Prepare all jobs without waiting or submitting. Fixture clicks represent the user.
  const ready = [ok.id, needs.id, jobs['Analyst II'].id]
  const run = await call('/api/funnel/run', 'POST', { ids: ready })
  assert.equal(run.status, 202)
  await until(async () => (await Promise.all(ready.map(stageOf))).every((stage) => stage === 'Needs Review'), 60_000)
  assert.equal(submissions.length, 0)
  await app.runner.looping
  const records = await app.contract.snapshot()
  assert.equal(records.claims.filter((claim) => claim.status === 'active').length, 3)
  assert.equal(records.claims.filter((claim) => claim.status === 'released').length, 3)
  assert.equal(records.notifications.filter((notice) => notice.kind === 'prepared').length, 3)
  assert.equal(app.funnel.get(ok.id).files_used[0].kind, 'resume')
  const tabs = await app.runner.browser.pages()
  const okTab = app.runner.taskTabs.page(app.funnel.get(ok.id).taskId)
  assert.equal(tabs.filter((page) => page.url() === ok.url).length, 2)
  await okTab.bringToFront()
  assert.equal(await okTab.$eval('#resume', (input) => input.files[0].name), 'selected.txt')
  for (const job of [needs, jobs['Analyst II']]) {
    const tab = app.runner.taskTabs.page(app.funnel.get(job.id).taskId)
    await tab.bringToFront()
    await tab.click('button[type=submit]')
  }
  await until(async () => (await stageOf(needs.id)) === 'Submitted' && (await stageOf(jobs['Analyst II'].id)) === 'Submitted')
  const discoveredTask = (await call('/api/tasks')).body.find((task) => task.url === browserJob.url)
  const handoff = (await call(`/api/tasks/${discoveredTask.id}/context`)).body
  assert.deepEqual(handoff.pages.slice(0, 2), reread.discovery.pages)
  assert.match(discoveredTask.pageCopies[0].text, /Analyst II posting/)
  assert.match(discoveredTask.pageCopies[1].text, /Are you authorized to work in the US/)
  await app.store.writeTail
  const savedTasks = JSON.parse(await readFile(join(dir, 'tasks.json'), 'utf8'))
  const savedTask = savedTasks.find((task) => task.id === discoveredTask.id)
  assert.deepEqual(savedTask.pageCopies, discoveredTask.pageCopies)
  assert.equal(submissions.length, 2)
  assert.equal((await call('/api/funnel/retry', 'POST', { ids: [needs.id] })).status, 409)
  assert.equal((await call('/api/funnel/retry', 'POST', { ids: [ok.id] })).status, 409)
  const retried = await call('/api/funnel/retry', 'POST', { ids: [ok.id], confirmNotSubmitted: true })
  assert.equal(retried.status, 202, retried.body.error)
  await until(async () => (await stageOf(ok.id)) === 'Needs Review')
  await app.runner.page.bringToFront()
  await app.runner.page.click('button[type=submit]')
  await until(async () => (await stageOf(ok.id)) === 'Submitted')
  assert.equal(submissions.length, 3)
  assert.equal((await call('/api/funnel')).body.counts.stages.Submitted, 3)

  // Progress is persisted for the next session.
  await app.funnel.save()
  const reopened = new Funnel({ file: join(dir, 'funnel.json'), tasks: new TaskStore(join(dir, 'tasks.json')) })
  await reopened.tasks.load()
  await reopened.load()
  assert.equal(reopened.counts().stages.Submitted, 3)
  assert.equal(reopened.answers['are-you-authorized-to-work-in-the-us'], 'Yes')
})


test('tracks existing LinkedIn Applied matches without starting application actions', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'linkedin-applied-test-'))
  const app = await createApp({ dataFile: join(directory, 'tasks.json'), profilePath: join(directory, 'profile.json'),
    launch: async () => { throw new Error('Tracking must never start a browser') } })
  t.after(async () => { await app.close(); await rm(directory, { recursive: true, force: true }) })
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve))
  const url = 'http://127.0.0.1:' + app.server.address().port + '/api/funnel/track-linkedin-applied'
  const tracked = await app.funnel.create({ url: 'https://www.linkedin.com/jobs/view/example-role-123456/?trk=test' }, { review: false })
  const active = await app.funnel.create({ url: 'https://www.linkedin.com/jobs/view/222222' }, { review: false })
  const linked = await app.funnel.create({ url: 'https://careers.example.com/posting/300' },
    { review: false, externalIds: ['kedster:20ea0500-d01d-4038-9f28-452f31edae37'] })
  const task = await app.store.create({ url: tracked.url, autoQueue: true })
  tracked.taskId = task.id
  tracked.stage = 'Queued'
  active.stage = 'In Progress'
  const body = { posting_ids: ['123456', '222222', '333333', '444444'], kedster_matches: [
    { posting_id: '333333', job_id: '20ea0500-d01d-4038-9f28-452f31edae37' }
  ] }
  const post = (headers = {}) => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) })
  assert.equal((await post({ 'Sec-Fetch-Site': 'cross-site' })).status, 403)
  const response = await post()
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), { updated: 2, alreadyApplied: 0, busy: 1, unmatched: 1 })
  assert.equal(tracked.stage, 'Submitted')
  assert.equal(linked.stage, 'Submitted')
  assert.equal(active.stage, 'In Progress')
  assert.equal(task.status, 'done')
  assert.equal(task.submitAttempted, false)
  assert.ok(task.actions.every((action) => action.status === 'pending'))
  assert.equal(app.funnel.list().length, 3)
  assert.deepEqual(await (await post()).json(), { updated: 0, alreadyApplied: 2, busy: 1, unmatched: 1 })
})
