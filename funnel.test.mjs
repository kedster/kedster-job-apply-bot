import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import puppeteer from 'puppeteer'
import { classifyResponse, defaultDiscover, extractPosting, fromGreenhouse } from './discovery.mjs'
import { chooseApplicationEntry, identifyApplication, sameApplication } from './application-entry.mjs'
import { Funnel, MAX_RUN, missingInfo, parseCsv, parseJobsCsv, urlKey } from './funnel.mjs'
import { searchGreenhouse } from './search.mjs'
import { createApp } from './server.mjs'
import { TaskStore } from './tasks.mjs'

// CI containers often lack the user namespaces Chrome's sandbox needs.
const launch = () => puppeteer.launch({ headless: true, args: process.env.CI_NO_SANDBOX ? ['--no-sandbox'] : [] })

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
  page.on('request', (request) => {
    const url = request.url()
    const html = url === posting ? `<title>Engineer</title><a href="${application}">Apply now</a>` :
      url === application ? '<form><label>Email<input id="email" type="email" required></label></form>' : ''
    request.respond({ status: 200, contentType: 'text/html', body: html }).catch(() => {})
  })
  const tasks = new TaskStore()
  const funnel = new Funnel({ tasks, profilePath, browserReview: (_id, url) => defaultDiscover(url, { page, browserReview: true }) })
  const job = await funnel.create({ url: posting }, { review: false })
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
  await page.click('#open-funnel')
  await page.click('#f-find')
  await page.waitForSelector('[aria-label="Job title keywords (comma-separated)"]')
  assert.equal(await page.$eval('[aria-label="Job title keywords (comma-separated)"]', (input) => input.value), 'engineer')
  await page.evaluate(() => [...document.querySelectorAll('#f-body button')].find((button) => button.textContent === 'Search boards').click())
  await page.waitForFunction(() => [...document.querySelectorAll('#f-body button')].some((button) => button.textContent === 'Add to funnel'))
  assert.equal(app.funnel.list().length, 0)
  await page.evaluate(() => [...document.querySelectorAll('#f-body button')].find((button) => button.textContent === 'Add to funnel').click())
  await until(() => app.funnel.list().length === 1)
  assert.equal(app.funnel.list()[0].url, 'https://job-boards.greenhouse.io/acme/jobs/1')
  assert.equal(app.store.list().length, 0)
  await page.evaluate(() => [...document.querySelectorAll('#f-body button')].find((button) => button.textContent === 'Back to jobs').click())
  await page.waitForFunction(() => [...document.querySelectorAll('#f-body button')].some((button) => button.textContent === 'Details'))
  await page.evaluate(() => [...document.querySelectorAll('#f-body button')].find((button) => button.textContent === 'Details').click())
  await page.waitForSelector('select[aria-label="Resume"]')
  assert.match(await page.$eval('select[aria-label="Resume"] option[value="engineering"]', (option) => option.textContent), /suggested/)
  assert.equal(await page.$eval('select[aria-label="Resume"]', (select) => select.value), '')
  await page.select('select[aria-label="Resume"]', 'engineering')
  await page.evaluate(() => [...document.querySelectorAll('#f-body button')].find((button) => button.textContent === 'Save changes').click())
  await until(() => app.funnel.list()[0].resumeId === 'engineering')
  await page.click('#f-find')
  await page.waitForSelector('#f-body input[type=url]')
  await page.type('#f-body input[type=url]', filteredUrl)
  await page.evaluate(() => [...document.querySelectorAll('#f-body button')].find((button) => button.textContent === 'Import jobs from URL').click())
  await page.waitForFunction(() => document.querySelector('#f-msg')?.textContent.includes('Imported 1'))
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
    { key: 'visa', label: 'Visa?', required: true, type: 'text', profileKey: null },
    { key: 'extra', label: 'Extra', required: false, type: 'text', profileKey: null }
  ] } }
  assert.deepEqual(missingInfo(job, { values: {} }).map((m) => m.key), ['email', 'visa'])
  assert.deepEqual(missingInfo(job, { values: { email: 'a@b.c' } }, { visa: 'yes' }), [])
  job.answers.visa = 'no'
  assert.deepEqual(missingInfo(job, { values: { email: 'a@b.c' } }), [])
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

test('browser review keeps one tab per job and respects a site rate limit', async (t) => {
  const requests = []
  const board = createServer((req, res) => {
    requests.push({ path: req.url, preflight: /posting check/.test(req.headers['user-agent']) })
    res.setHeader('Content-Type', 'text/html')
    if (/posting check/.test(req.headers['user-agent'])) {
      res.statusCode = 403
      return res.end('Blocked HTTP check')
    }
    if (req.url === '/limited') {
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
  assert.ok(!requests.some((request) => request.preflight))
  const [tab] = (await app.runner.browser.pages()).filter((page) => page.url() === url)
  assert.ok(tab)
  await app.funnel.review(posting.id)
  assert.deepEqual((await app.runner.browser.pages()).filter((page) => page.url() === url), [tab])
  const focus = await fetch(`http://127.0.0.1:${app.server.address().port}/api/funnel/jobs/${posting.id}/focus`, { method: 'POST' })
  assert.equal(focus.status, 200)
  const throttled = await app.funnel.create({ url: `${origin}/limited` })
  await app.funnel.settled()
  assert.equal(throttled.link.status, 'unverified')
  assert.equal(throttled.reviewPages.length, 1)
  const next = await app.funnel.create({ url: `${origin}/next` })
  await app.funnel.settled()
  assert.match(next.reason, /retried after/)
  assert.ok(!requests.some((request) => request.path === '/next'))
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
  const okTab = tabs.find((page) => page.url() === ok.url)
  assert.equal(tabs.filter((page) => page.url() === ok.url).length, 1)
  await okTab.bringToFront()
  assert.equal(await okTab.$eval('#resume', (input) => input.files[0].name), 'selected.txt')
  for (const tab of [tabs.find((page) => page.url() === needs.url), tabs.find((page) => page.url().endsWith('/needs2/apply'))]) {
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
