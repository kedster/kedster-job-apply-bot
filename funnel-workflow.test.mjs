import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import puppeteer from 'puppeteer'
import { createApp } from './server.mjs'
import { chromeTargetId } from './chrome.mjs'

const until = async (check, message, timeout = 20_000) => {
  const end = Date.now() + timeout
  while (Date.now() < end) {
    if (await check()) return
    await new Promise(done => setTimeout(done, 50))
  }
  throw new Error(message)
}

// Catches broken UI/API wiring, lost authenticated tabs, missing Drive writes,
// premature submission, lost confirmations and duplicate submission after restart.
test('Funnel UI executes import, sign-in, answers, Drive and durable submission in an isolated browser', { timeout: 90_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'funnel-workflow-'))
  const artifacts = process.env.FUNNEL_WORKFLOW_ARTIFACT_DIR && resolve(process.env.FUNNEL_WORKFLOW_ARTIFACT_DIR)
  if (artifacts) await mkdir(artifacts, { recursive: true })
  const steps = []
  const submissions = []
  let applicationVisits = 0
  let app, ui
  const browser = await puppeteer.launch({ headless: true, args: process.env.CI_NO_SANDBOX ? ['--no-sandbox'] : [] })
  const employer = createServer(async (request, response) => {
    response.setHeader('Content-Type', 'text/html')
    if (request.url === '/sign-in' && request.method === 'POST') {
      let body = ''; for await (const chunk of request) body += chunk
      const login = new URLSearchParams(body)
      if (login.get('email') !== 'jordan@example.test' || login.get('password') !== 'fixture-password') {
        response.statusCode = 401; return response.end('Incorrect fixture credentials')
      }
      response.writeHead(303, { 'Set-Cookie': 'fixture_session=authenticated; Path=/; HttpOnly', Location: '/jobs/engineer#application' })
      return response.end()
    }
    if (!request.headers.cookie?.includes('fixture_session=authenticated')) {
      response.statusCode = 401
      return response.end('<h1>Sign in</h1><form method="post" action="/sign-in"><label>Email<input id="login-email" name="email" type="email" required></label><label>Password<input id="login-password" name="password" type="password" required></label><button id="sign-in">Sign in</button></form>')
    }
    if (request.method === 'POST' && request.url === '/submit') {
      let body = ''; for await (const chunk of request) body += chunk
      submissions.push(body)
      return response.end('<h1 id="confirmation">Thank you for applying. Your application has been received.</h1>')
    }
    if (request.url.startsWith('/jobs/engineer')) applicationVisits++
    response.end('<title>Workflow Engineer</title><main><h1>Workflow Engineer</h1><p>Example Test Company</p><p>Build reliable software workflows.</p><form method="post" action="/submit" enctype="multipart/form-data"><label>First name<input id="first_name" name="first_name" required></label><label>Last name<input id="last_name" name="last_name" required></label><label>Email<input id="email" name="email" type="email" required></label><label>Resume<input id="resume" name="resume" type="file" required></label><label>Preferred work style<select id="work_style" name="work_style" required><option value="">Choose</option><option value="Remote">Remote</option><option value="Hybrid">Hybrid</option></select></label><button id="submit-application" type="submit">Submit application</button></form></main>')
  })
  employer.listen(0, '127.0.0.1'); await once(employer, 'listening')
  t.after(async () => {
    if (artifacts) {
      await writeFile(join(artifacts, 'steps.json'), JSON.stringify({ steps, submissions: submissions.length, jobs: app?.funnel.list(), logs: app?.runner.logs }, null, 2))
      if (ui && !ui.isClosed()) {
        await ui.bringToFront().catch(() => {})
        await ui.screenshot({ path: join(artifacts, 'last-screen.png'), fullPage: true }).catch(() => {})
      }
    }
    await ui?.close().catch(() => {})
    await app?.close()
    await browser.close()
    employer.closeAllConnections(); await new Promise(done => employer.close(done))
    await rm(dir, { recursive: true, force: true })
  })
  const employerOrigin = `http://127.0.0.1:${employer.address().port}`
  const posting = employerOrigin + '/jobs/engineer'
  await writeFile(join(dir, 'resume.txt'), 'Fictional Jordan Example resume for workflow testing only.')
  await writeFile(join(dir, 'profile.json'), JSON.stringify({ values: {
    firstName: 'Jordan', lastName: 'Example', email: 'jordan@example.test', resume: 'resume.txt'
  } }))
  // Only the temporary fixture host is preconfigured for T1 supervised filling.
  await writeFile(join(dir, 'workstation-ops.json'), JSON.stringify({ schema: 1, events: [], hosts: {
    '127.0.0.1': { tier: 1, cleanStreak: 0, failureStreak: 0, strikes: 0, held: false, reason: null, lastEventAt: null }
  } }))
  const start = async () => {
    app = await createApp({ dataFile: join(dir, 'tasks.json'), profilePath: join(dir, 'profile.json'), fieldDelay: 0,
      manualSearchSession: true, launch: () => puppeteer.connect({ browserWSEndpoint: browser.wsEndpoint(), defaultViewport: null }) })
    app.runner.ownsBrowser = false
    app.server.listen(0, '127.0.0.1'); await once(app.server, 'listening')
    return `http://127.0.0.1:${app.server.address().port}`
  }
  let base = await start()
  const call = async (path, method = 'GET', body) => {
    const response = await fetch(base + path, { method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body && JSON.stringify(body) })
    return { status: response.status, body: await response.json() }
  }
  ui = await browser.newPage()
  ui.setDefaultTimeout(8_000)
  ui.setDefaultNavigationTimeout(10_000)
  await ui.setViewport({ width: 1440, height: 1000 })
  await ui.goto(base + '/funnel#/funnel')
  await ui.waitForSelector('[data-action="search-access"]')
  await ui.click('[data-action="search-access"]')
  await until(async () => (await call('/api/state')).body.searchSession?.active, 'Search session did not start')
  await ui.goto(base + '/funnel#/import/csv')
  await ui.waitForSelector('[data-form="csv-text"] textarea')
  await ui.type('[data-form="csv-text"] textarea', `url,title,company\n${posting},Workflow Engineer,Example Test Company\n${posting}?utm_source=test,Duplicate,Example Test Company`)
  await ui.click('[data-form="csv-text"] button[type="submit"]')
  await ui.waitForSelector('[data-action="import-csv"]')
  assert.match(await ui.$eval('[data-action="import-csv"]', node => node.textContent), /Import 1/)
  assert.equal(app.funnel.list().length, 0, 'Preview must not import')
  await Promise.all([
    ui.waitForResponse(response => response.url().endsWith('/api/funnel/import')),
    ui.click('[data-action="import-csv"]')
  ])
  await until(() => app.funnel.list().length === 1, 'CSV import did not create one deduplicated job')
  await app.funnel.settled()
  const job = app.funnel.list()[0]
  assert.equal(job.link.status, 'sign_in')
  steps.push('CSV preview/import: one job, tracking-link duplicate skipped; sign-in wall detected')
  console.log(steps.at(-1))

  // Use the actual Workstation job-tools button to enter the manual-login flow.
  await ui.goto(base + '/workstation?jobTools=' + job.id)
  await ui.waitForSelector('::-p-text(Open manual login)')
  await ui.click('::-p-text(Open manual login)')
  await until(() => Boolean(job.taskId && app.runner.taskPage(job.taskId)), 'Manual-login task tab was not opened')
  const application = app.runner.taskPage(job.taskId)
  application.setDefaultTimeout(8_000)
  application.setDefaultNavigationTimeout(10_000)
  await application.waitForSelector('#login-email')
  await application.bringToFront()
  await until(() => app.runner.login.isPrivate(job.taskId), 'Login privacy was not enabled')
  assert.equal((await call('/api/tasks/' + job.taskId + '/screenshots', 'POST')).status, 409)
  const target = await chromeTargetId(application)
  await application.type('#login-email', 'jordan@example.test')
  await application.type('#login-password', 'fixture-password')
  await Promise.all([application.waitForNavigation(), application.click('#sign-in')])
  console.log('Fixture sign-in completed')
  assert.equal(new URL(application.url()).hash, '#application')
  const visits = applicationVisits
  await ui.goto(base + '/funnel#/job/' + job.id)
  await ui.bringToFront()
  await ui.waitForSelector('[data-action="continue-review"]')
  await Promise.all([
    ui.waitForResponse(response => response.url().endsWith('/continue-review')),
    ui.click('[data-action="continue-review"]')
  ])
  await until(() => job.link.status === 'valid' && job.stage === 'Needs Information', 'Signed-in review did not discover the missing answer')
  assert.equal(job.reviewTabId, target)
  assert.equal(applicationVisits, visits, 'Continue must not navigate the signed-in form again')
  const savedPosting = `a[href="${base}/api/funnel/jobs/${job.id}/posting"]`
  await ui.waitForSelector(savedPosting)
  const postingText = await fetch(base + '/api/funnel/jobs/' + job.id + '/posting')
  assert.equal(postingText.status, 200)
  assert.match(await postingText.text(), /Build reliable software workflows/)
  steps.push('Manual sign-in and Continue: exact authenticated application tab reused without navigation')
  console.log(steps.at(-1))

  const question = job.missing.find(field => /work style/i.test(field.label))
  assert.ok(question, 'Required work-style question must block Queue')
  assert.equal((await call('/api/funnel/queue', 'POST', { ids: [job.id] })).body.queued.length, 0)
  const fieldLink = `a[href="#/field/${job.id}/${encodeURIComponent(question.key)}"]`
  await ui.waitForSelector(fieldLink)
  await ui.click(fieldLink)
  await ui.waitForSelector('[data-form="field"] textarea[name="value"]')
  await ui.type('[data-form="field"] textarea[name="value"]', 'Remote')
  await ui.click('[data-form="field"] button[type="submit"]')
  await until(() => job.stage === 'Ready', 'Saved answer did not make the job Ready')
  await ui.goto(base + '/funnel#/funnel')
  await ui.bringToFront()
  const card = `[data-job-card="${job.id}"]`
  await ui.waitForSelector(card + ' [data-action="queue-one"]')
  await ui.click(card + ' [data-action="queue-one"]')
  await until(() => job.stage === 'Queued', 'Queue button did not queue the job')
  assert.equal(submissions.length, 0)
  await ui.waitForSelector(card + ' [data-action="drive"]:not([disabled])')
  await ui.click(card + ' [data-action="drive"]')
  await until(() => app.store.get(job.taskId).prepared && app.store.get(job.taskId).status === 'done', 'Drive did not prepare the application')
  const task = app.store.get(job.taskId)
  assert.equal(await chromeTargetId(app.runner.taskPage(task.id)), target)
  assert.equal(await application.$eval('#email', node => node.value), 'jordan@example.test')
  assert.equal(await application.$eval('#work_style', node => node.value), 'Remote')
  assert.equal(await application.$eval('#resume', node => node.files[0]?.name), 'resume.txt')
  assert.equal(app.runner.login.isPrivate(task.id), false, 'Completed sign-in must release capture privacy')
  assert.equal(submissions.length, 0, 'Drive must leave submission for review')
  if (artifacts) await ui.screenshot({ path: join(artifacts, 'drive-prepared.png'), fullPage: true })
  steps.push('Missing answer saved in UI; Queue and Drive prepared contact data, selected answer and résumé; no automatic submit')
  console.log(steps.at(-1))

  await application.bringToFront()
  await Promise.all([application.waitForNavigation(), application.click('#submit-application')])
  await application.waitForSelector('#confirmation')
  await until(() => job.stage === 'Submitted', 'Employer confirmation was not recorded as Submitted')
  assert.equal(submissions.length, 1)
  assert.match(submissions[0], /jordan@example\.test/)
  assert.match(submissions[0], /Fictional Jordan Example resume/)
  assert.match(submissions[0], /Remote/)
  const submittedAt = job.submittedAt
  assert.ok(submittedAt)
  await ui.goto(base + '/funnel#/funnel')
  await ui.bringToFront()
  await ui.waitForFunction(id => document.querySelector(`[data-job-card="${id}"]`)?.textContent.includes('Submitted'), {}, job.id)
  await ui.$eval(card, node => node.scrollIntoView({ block: 'nearest', inline: 'center' }))
  if (artifacts) await ui.screenshot({ path: join(artifacts, 'funnel-submitted.png'), fullPage: true })
  steps.push('Local employer received exactly one complete application; confirmation appeared as Submitted on the board')

  await app.close(); app = null
  base = await start()
  const persisted = (await call('/api/funnel/jobs/' + job.id)).body
  assert.equal(persisted.stage, 'Submitted')
  assert.equal(persisted.submittedAt, submittedAt)
  assert.equal((await call('/api/funnel/retry', 'POST', { ids: [job.id] })).status, 409)
  assert.equal(submissions.length, 1)
  assert.equal((await call('/api/health')).body.status, 'ok')
  assert.ok(JSON.parse(await readFile(join(dir, 'tasks.json'), 'utf8')).some(item => item.id === task.id && item.confirmed))
  steps.push('App restart retained Submitted and its timestamp; retry rejected; no second application sent')
  for (const step of steps) t.diagnostic(step)
})
