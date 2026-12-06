import { collectJobs, jobsToCsv } from './collector.mjs'
import { defaultDiscover } from './discovery.mjs'
import { ApplicationPacer } from './pacing.mjs'
import { Recorder } from './recorder.mjs'
import { WorkstationContract } from './workstation-contract.mjs'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Funnel, MAX_RUN, STAGES } from './funnel.mjs'
import { adviseTask, planTask, summarizePage, taskContext } from './master.mjs'
import { Runner } from './runner.mjs'
import { createFailureReporter } from './report.mjs'
import { readSearchPreferences, searchGreenhouse } from './search.mjs'
import { ACTION_TYPES, assertCorrectionEligible, assertHttpUrl, normalizeAction, TaskStore } from './tasks.mjs'
import { TrainingStore } from './training.mjs'
import { PageInventoryStore } from './page-inventory.mjs'
import { FeedbackStore } from './feedback.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const MAX_BODY = 256 * 1024
const MAX_CSV_BODY = 4 * 1024 * 1024
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]'])

const send = (response, status, body, type = 'application/json') => {
  response.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' })
  response.end(type === 'application/json' ? JSON.stringify(body) : body)
}

async function readBody(request, limit = MAX_BODY) {
  const chunks = []
  let size = 0
  for await (const chunk of request) {
    size += chunk.length
    if (size > limit) throw Object.assign(new Error('Request body too large.'), { status: 413 })
    chunks.push(chunk)
  }
  if (!size) return {}
  if (!request.headers['content-type']?.startsWith('application/json')) {
    throw Object.assign(new Error('Send JSON with Content-Type: application/json.'), { status: 415 })
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw Object.assign(new Error('Body is not valid JSON.'), { status: 400 })
  }
}

export const API_DESCRIPTION = {
  name: 'job-apply-bot workstation API',
  notes: 'Local only. POST/PATCH bodies are JSON. You submit in Chrome. Continue resumes sign-in and verification holds.',
  actionTypes: ACTION_TYPES,
  endpoints: {
    'GET /api/state': 'Tasks, runner state, recent logs.',
    'GET /api/events': 'Server-sent events: state, task, log, frame.',
    'GET /api/frame.jpg': 'Latest browser screenshot (JPEG).',
    'GET /api/tasks': 'List tasks.',
    'POST /api/tasks': '{url, title?, actions?, autoQueue?} create a task. Default actions: open, fill, screenshot (+submit for Greenhouse).',
    'GET|PATCH|DELETE /api/tasks/:id': 'Read, edit (title, url, actions) or delete a task.',
    'GET /api/tasks/:id/context': 'Task context and ordered page captures for agent handoff.',
    'GET|POST /api/tasks/:id/inventory': 'Read local page inventories, or capture the open page for this task.',
    'GET|POST /api/tasks/:id/feedback': 'Read or manage local feedback notes for this task and opted-in site matches.',
    'POST /api/tasks/:id/validation': 'Inspect visible fields on the current task page without changing it.',
    'GET|POST /api/tasks/:id/correction': 'Scan a stopped task page, or save a selected text correction and rerun to review.',
    'POST /api/tasks/:id/train': 'Inspect a stopped task page and manually correct supported fields; optionally save a local reusable answer.',
    'POST /api/tasks/:id/advise': 'Get an AI recommendation; does not execute actions.',
    'POST /api/tasks/:id/actions': 'Append one action, e.g. {type:"click", selector:"#next"}.',
    'POST /api/tasks/:id/queue': 'Put the task in the run queue.',
    'POST /api/tasks/:id/stop': 'Stop a running task or dequeue a queued one.',
    'POST /api/tasks/:id/approve | reject | focus': 'Continue or stop a human-input hold, or focus a prepared Chrome tab.',
    'GET|POST /api/tasks/:id/trace': 'Read the latest application trace, save an operator field mapping, or request template promotion.',
    'POST /api/queue/start | pause': 'Start or pause the sequential queue.',
    'GET /api/logs': 'Recent log entries.',
    'GET /api/job-search/preferences': 'Read optional jobSearch preferences from the local profile.',
    'POST /api/job-search': '{boards, titles?, locations?, remoteOnly?} search Greenhouse boards; filters are applied locally.',
    'GET /api/funnel': 'Job funnel: jobs, counts by stage, stages, and the per-run limit.',
    'GET /api/funnel/resumes': 'Configured local resume options and file availability.',
    'POST /api/funnel/preview': '{csv, validate?} parse a CSV (url column required; company, title, location, notes optional) and report row validation, duplicates, and link status.',
    'POST /api/funnel/collect': '{url, maxJobs?} use the Chrome session on port 9222 to collect job links and import them into the funnel.',
    'POST /api/funnel/import': '{csv, rows?} import every valid row (or only the listed row numbers).',
    'POST /api/funnel/jobs': '{url, company?, title?, location?, notes?} add one job and review it.',
    'GET|PATCH|DELETE /api/funnel/jobs/:id': 'Read, edit, or delete a funnel job. Changing the URL reruns validation and discovery.',
    'POST /api/funnel/jobs/:id/review | recheck | stop': 'Rerun validation + discovery, recheck readiness against the profile, or stop a queued/running job.',
    'POST /api/funnel/jobs/:id/answers': '{answers:[{key, value, save?}]} answer required questions; save:true reuses the answer on other jobs.',
    'POST /api/funnel/jobs/:id/resolve': '{outcome:"submitted"|"not_submitted"} settle a Needs Review job after checking the employer confirmation.',
    'POST /api/funnel/review': '{ids} rerun validation + discovery for many jobs.',
    'POST /api/funnel/run': `{ids} queue up to ${MAX_RUN} Ready jobs. Forms are prepared one at a time for manual submission in Chrome.`,
    'POST /api/funnel/retry': '{ids, confirmNotSubmitted?} requeue Failed jobs; Needs Review jobs need confirmNotSubmitted. Submitted jobs are never resubmitted.',
    'POST /api/funnel/delete': '{ids} delete many jobs.'
  }
}

export async function createApp({ dataFile, profilePath, draft, launch, checkLink, discover, collect = collectJobs, chromeProfile, aiAssist = false, planner, reportFailure, searchJobs = searchGreenhouse, masterPlanner = planTask, applicationLimit = 5, fieldDelay = 250, emailWait = 90_000, traceRoot } = {}) {
  const store = new TaskStore(dataFile)
  await store.load()
  const training = new TrainingStore(dataFile && resolve(dirname(dataFile), 'training.json'))
  await training.load()
  const feedback = new FeedbackStore(dataFile && resolve(dirname(dataFile), 'feedback.json'))
  await feedback.load()
  const inventories = new PageInventoryStore(dataFile && resolve(dirname(dataFile), 'page-inventories'))
  if (!Number.isInteger(fieldDelay) || fieldDelay < 0 || !Number.isInteger(emailWait) || emailWait < 1) {
    throw new Error('FIELD_DELAY_MS and EMAIL_VERIFICATION_WAIT_MS must be valid millisecond counts.')
  }
  const pacer = new ApplicationPacer(dataFile && resolve(dirname(dataFile), 'application-pacing.json'), applicationLimit)
  const reviewTabs = new Map()
  const takeTab = (task) => {
    const job = funnel.list().find((candidate) => candidate.taskId === task.id)
    const page = reviewTabs.get(job?.id)
    if (!page || page.isClosed()) return null
    reviewTabs.delete(job.id)
    return page
  }
  const recorder = traceRoot ? new Recorder(traceRoot, (error) => runner.log(`Trace write failed (${error.code ?? 'unknown error'}).`, 'error')) : null
  const runner = new Runner(store, { profilePath, draft, launch, takeTab, aiAssist, planner, reportFailure, training, inventories, feedback, recorder, pacer, fieldDelay, emailWait })
  const reviewCooldowns = new Map()
  const rateLimitNotice = (url) => {
    const until = reviewCooldowns.get(new URL(url).origin)
    return until > Date.now()
      ? { status: 'unverified', detail: `Chrome received HTTP 429 from this site. Review can be retried after ${new Date(until).toLocaleTimeString()}.` }
      : null
  }
  let reviewTail = Promise.resolve()
  const browserReview = (id, url) => {
    const inspection = reviewTail.then(async () => {
      const origin = new URL(url).origin
      const blocked = rateLimitNotice(url)
      if (blocked) return { browserLink: blocked }
      const browser = await runner.getBrowser()
      let page = reviewTabs.get(id)
      if (!page || page.isClosed()) {
        page = await browser.newPage()
        reviewTabs.set(id, page)
        page.once('close', () => {
          if (reviewTabs.get(id) === page) reviewTabs.delete(id)
        })
      }
      runner.log('Opening a posting in its Chrome review tab.', 'info', null)
      const found = await defaultDiscover(url, { page, browserReview: true, beforeNavigate: rateLimitNotice })
      if (found.browserLink.rateLimited) {
        const retry = found.browserLink.retryAfter
        const next = /^\d+$/.test(retry ?? '') ? Date.now() + Number(retry) * 1000 : Date.parse(retry)
        const until = Math.max(Date.now() + 60_000, Number.isFinite(next) ? next : Date.now() + 300_000)
        reviewCooldowns.set(origin, until)
        reviewCooldowns.set(found.browserLink.limitedOrigin, until)
      }
      runner.log(`Chrome review recorded ${found.browserLink.status} and ${found.pages.length} page capture(s).`, 'info', null)
      return found
    })
    reviewTail = inspection.catch(() => {})
    return inspection
  }
  const clients = new Set()
  const broadcast = (event, data) => {
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
    for (const client of clients) if (!client.writableEnded && !client.destroyed) client.write(payload)
  }
  const funnel = new Funnel({
    file: dataFile && resolve(dirname(dataFile), 'funnel.json'),
    tasks: store,
    profilePath: profilePath ?? 'profile.json',
    checkLink,
    discover: discover ?? ((url) => defaultDiscover(url, { launch })),
    browserReview: !checkLink && !discover ? browserReview : undefined,
    concurrency: 1,
    start: () => runner.start(),
    stop: (taskId) => runner.stop(taskId)
  })
  await funnel.load()
  const contract = new WorkstationContract({
    funnel, recorder,
    file: dataFile && resolve(dirname(dataFile), 'workstation-contract.json'),
    flagFile: resolve('flags.json'),
    onFlagRead: ({ host, name, value }) => runner.log(`Flag ${name} on ${host} resolved to ${value}.`, 'info', null)
  })
  runner.contract = contract
  const discoveryPages = (task) => {
    const job = funnel.list().find((job) => job.taskId === task.id || (!job.taskId && job.url === task.url))
    return job?.reviewPages?.length ? job.reviewPages : job?.discovery?.pages
  }
  const pageHistory = (discovered, captured) => [...(discovered ?? []), ...captured]
    .sort((left, right) => (left.capturedAt ?? '').localeCompare(right.capturedAt ?? ''))
  funnel.on('change', (job) => broadcast('job', job))
  store.on('change', (task) => broadcast('task', task))
  runner.on('state', (state) => broadcast('state', state))
  runner.on('log', (entry) => broadcast('log', entry))
  runner.on('frame', (frame) => broadcast('frame', frame))

  const html = await readFile(resolve(here, 'public/index.html'), 'utf8')

  const funnelState = () => ({ jobs: funnel.list(), counts: funnel.counts(), stages: STAGES, maxRun: MAX_RUN, concurrency: 1 })

  async function funnelRoute(request, response, method, path) {
    if (method === 'GET' && path === '/api/funnel') return send(response, 200, funnelState())
    if (method === 'GET' && path === '/api/funnel/resumes') return send(response, 200, await funnel.resumeOptions())
    if (method === 'POST') {
      const bulk = { '/api/funnel/review': (body) => funnel.reviewMany(body.ids), '/api/funnel/run': (body) => funnel.run(body.ids), '/api/funnel/retry': (body) => funnel.retry(body.ids, body) }
      if (path === '/api/funnel/preview') {
        const body = await readBody(request, MAX_CSV_BODY)
        return send(response, 200, await funnel.preview(String(body.csv ?? ''), { validate: body.validate !== false }))
      }
      if (path === '/api/funnel/import') {
        const body = await readBody(request, MAX_CSV_BODY)
        return send(response, 201, await funnel.importCsv(String(body.csv ?? ''), { rows: Array.isArray(body.rows) ? body.rows : undefined }))
      }
      if (path === '/api/funnel/collect') {
        const body = await readBody(request)
        const jobs = await collect(assertHttpUrl(body.url), { userDataDir: chromeProfile, maxJobs: body.maxJobs })
        return send(response, 201, { collected: jobs.length, ...(await funnel.importCsv(jobsToCsv(jobs), { source: 'collector' })) })
      }
      if (path === '/api/funnel/jobs') return send(response, 201, await contract.call('job.create', await readBody(request), { review: true }))
      if (path === '/api/funnel/delete') {
        const { ids } = await readBody(request)
        if (!Array.isArray(ids)) throw Object.assign(new Error('ids must be an array.'), { status: 400 })
        const jobs = ids.map((id) => funnel.get(id))
        for (const job of jobs) await funnel.remove(job.id)
        return send(response, 200, { deleted: jobs.length })
      }
      if (bulk[path]) {
        const jobs = await bulk[path](await readBody(request))
        return send(response, 202, { count: jobs.length, ...funnelState().counts })
      }
    }
    const match = path.match(/^\/api\/funnel\/jobs\/([0-9a-f-]{36})(?:\/([a-z]+))?$/)
    if (!match) return send(response, 404, { error: 'Not found.' })
    const [, id, verb] = match
    if (!verb && method === 'GET') return send(response, 200, await contract.call('job.get', { id }))
    if (!verb && method === 'PATCH') return send(response, 200, await funnel.update(id, await readBody(request)))
    if (!verb && method === 'DELETE') {
      await funnel.remove(id)
      return send(response, 200, { ok: true })
    }
    if (method === 'POST') {
      if (verb === 'focus') {
        const job = funnel.get(id)
        const page = reviewTabs.get(id)
        if (page && !page.isClosed()) await page.bringToFront()
        else if (job.taskId) await runner.focusPrepared(job.taskId)
        else return send(response, 409, { error: 'Run discovery to open a Chrome review tab for this job.' })
        return send(response, 200, { ok: true })
      }
      if (verb === 'review') {
        funnel.reviewMany([id])
        return send(response, 202, funnel.get(id))
      }
      if (verb === 'recheck') return send(response, 200, await funnel.recheck(id))
      if (verb === 'stop') return send(response, 200, await funnel.stopJob(id))
      if (verb === 'answers') return send(response, 200, await funnel.answer(id, (await readBody(request)).answers))
      if (verb === 'resolve') {
        const { outcome } = await readBody(request)
        const job = await funnel.resolve(id, outcome)
        const task = store.list().find((candidate) => candidate.id === job.taskId)
        if (outcome === 'submitted' && task) await recorder?.confirm(task)
        return send(response, 200, job)
      }
    }
    return send(response, 404, { error: 'Not found.' })
  }

  async function route(request, response, url) {
    const { method } = request
    const path = url.pathname
    if (method === 'GET' && (path === '/' || path === '/index.html')) return send(response, 200, html, 'text/html; charset=utf-8')
    if (method === 'GET' && path === '/api') return send(response, 200, API_DESCRIPTION)
    if (method === 'GET' && path === '/api/state') {
      return send(response, 200, { tasks: store.list(), runner: runner.state(), logs: runner.logs.slice(-100), frame: runner.lastFrame })
    }
    if (method === 'GET' && path === '/api/logs') return send(response, 200, runner.logs)
    if (method === 'GET' && path === '/api/job-search/preferences') {
      return send(response, 200, await readSearchPreferences(profilePath ?? 'profile.json'))
    }
    if (method === 'POST' && path === '/api/job-search') {
      return send(response, 200, await searchJobs(await readBody(request)))
    }
    if (method === 'GET' && path === '/api/frame.jpg') {
      if (!runner.lastFrame) return send(response, 404, { error: 'No frame yet.' })
      return send(response, 200, Buffer.from(runner.lastFrame.data, 'base64'), 'image/jpeg')
    }
    if (method === 'GET' && path === '/api/events') {
      response.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' })
      response.write(`event: state\ndata: ${JSON.stringify(runner.state())}\n\n`)
      clients.add(response)
      request.on('close', () => clients.delete(response))
      return
    }
    if (method === 'GET' && path === '/api/tasks') return send(response, 200, store.list())
    if (method === 'POST' && path === '/api/tasks') {
      const task = await store.create(await readBody(request))
      if (task.status === 'queued') runner.start()
      return send(response, 201, task)
    }
    if (method === 'POST' && path === '/api/queue/start') {
      runner.start()
      return send(response, 202, runner.state())
    }
    if (method === 'POST' && path === '/api/queue/pause') {
      runner.pause()
      return send(response, 200, runner.state())
    }

    if (path.startsWith('/api/funnel')) return funnelRoute(request, response, method, path)

    const match = path.match(/^\/api\/tasks\/([0-9a-f-]{36})(?:\/([a-z]+))?$/)
    if (match) {
      const [, id, verb] = match
      if (verb === 'trace' && (method === 'GET' || method === 'POST')) {
        if (!recorder) return send(response, 409, { error: 'Recording is unavailable in this workstation session.' })
        return send(response, 200, await recorder.review(store.get(id), method === 'POST' ? await readBody(request) : undefined))
      }
      if (verb === 'correction') {
        const task = store.get(id)
        assertCorrectionEligible(task)
        if (method === 'GET') return send(response, 200, await runner.correctionFields(id))
        if (method === 'POST') {
          if (feedback.pendingCategories(task).length) {
            throw Object.assign(new Error('Resolve outstanding feedback notes before rerunning.'), { status: 409 })
          }
          const body = await readBody(request)
          const correction = { ...await runner.selectCorrection(id, body.token, body.number, body.value), taskUrl: task.url }
          const queued = await store.queueCorrection(id, correction)
          runner.start()
          return send(response, 202, queued)
        }
      }
      if (verb === 'feedback') {
        const task = store.get(id)
        if (method === 'GET') return send(response, 200, feedback.forTask(task))
        if (method === 'POST') {
          const body = await readBody(request)
          if (body.operation === 'add') await feedback.add(task, body)
          else await feedback.update(task, body.id, body.operation)
          return send(response, 200, feedback.forTask(task))
        }
      }
      if (verb === 'inventory') {
        store.get(id)
        if (method === 'GET') return send(response, 200, await runner.pageInventories.get(id))
        if (method === 'POST') return send(response, 200, await runner.capturePage(id))
      }
      if (verb === 'validation' && method === 'POST') {
        store.get(id)
        return send(response, 200, await runner.validatePage(id))
      }
      if (verb === 'train' && method === 'POST') {
        const body = await readBody(request)
        if (body.operation === 'frame') return send(response, 200, await runner.trainingFrame(id))
        if (body.operation === 'select') return send(response, 200, await runner.selectTrainingField(id, body.x, body.y, body.frameToken))
        if (body.operation === 'apply') return send(response, 200, await runner.applyTraining(id, body.token, body.value, body.save))
        if (body.operation === 'forget') {
          await runner.forgetTraining(id, body.token)
          return send(response, 200, { ok: true })
        }
        throw new Error('Unknown training operation.')
      }
      if (verb === 'context' && method === 'GET') {
        const task = store.get(id)
        const pages = pageHistory(discoveryPages(task), await runner.pageInventories.get(id))
        const context = taskContext(task, runner.state(), summarizePage(pages), feedback.pendingCategories(task), { pages, notes: feedback.priorityContext(task) })
        return send(response, 200, { ...context, pages })
      }
      if (verb === 'advise' && method === 'POST') {
        const task = store.get(id)
        const snapshot = JSON.stringify(task)
        const feedbackRevision = feedback.revision
        const captured = await runner.pageInventories.get(id)
        const discovered = discoveryPages(task)
        const pages = pageHistory(discovered, captured)
        const result = await adviseTask(task, runner.state(), masterPlanner, summarizePage(pages), feedback.pendingCategories(task), { pages, notes: feedback.priorityContext(task) })
        const current = store.get(id)
        const latestCaptured = await runner.pageInventories.get(id)
        const latestDiscovered = discoveryPages(current)
        const latestPages = pageHistory(latestDiscovered, latestCaptured)
        const context = taskContext(current, runner.state(), summarizePage(latestPages), feedback.pendingCategories(current), { pages: latestPages, notes: feedback.priorityContext(current) })
        if (latestCaptured !== captured || latestDiscovered !== discovered || feedback.revision !== feedbackRevision || JSON.stringify(current) !== snapshot || JSON.stringify(context) !== JSON.stringify(result.context)) {
          throw Object.assign(new Error('Task changed while the master was planning; request a new recommendation.'), { status: 409 })
        }
        return send(response, 200, { ...result, context })
      }
      if (!verb && method === 'GET') return send(response, 200, store.get(id))
      if (!verb && method === 'PATCH') return send(response, 200, await store.update(id, await readBody(request)))
      if (!verb && method === 'DELETE') {
        await store.remove(id)
        return send(response, 200, { ok: true })
      }
      if (method === 'POST') {
        if (verb === 'actions') {
          const task = store.get(id)
          const next = [...task.actions.map(({ id: _id, status: _s, error: _e, ...rest }) => rest)]
          const body = await readBody(request)
          normalizeAction(body)
          next.push(body)
          return send(response, 201, await store.update(id, { actions: next }))
        }
        if (verb === 'queue') {
          const task = await store.enqueue(id)
          runner.start()
          return send(response, 202, task)
        }
        if (verb === 'stop') {
          await runner.stop(id)
          return send(response, 200, store.get(id))
        }
        if (verb === 'approve') {
          await runner.approve(id)
          return send(response, 200, store.get(id))
        }
        if (verb === 'focus') {
          await runner.focusPrepared(id)
          return send(response, 200, { ok: true })
        }
        if (verb === 'reject') {
          await runner.reject(id)
          return send(response, 200, store.get(id))
        }
      }
    }
    return send(response, 404, { error: 'Not found.' })
  }

  const server = createServer(async (request, response) => {
    try {
      // Reject DNS-rebinding and cross-site requests; this API controls a real browser.
      const host = request.headers.host ?? ''
      if (!LOCAL_HOSTS.has(host.replace(/:\d+$/, ''))) return send(response, 403, { error: 'Forbidden host.' })
      const origin = request.headers.origin
      if (origin && request.method !== 'GET' && new URL(origin).host !== host) {
        return send(response, 403, { error: 'Cross-origin requests are not allowed.' })
      }
      await route(request, response, new URL(request.url, `http://${host}`))
    } catch (error) {
      send(response, error.status ?? 400, { error: error.message, ...(error.blocked && { blocked: error.blocked }) })
    }
  })

  const close = async () => {
    for (const client of clients) client.end()
    clients.clear()
    await funnel.save()
    await runner.close()
    server.closeAllConnections?.()
    await new Promise((done) => server.close(done))
  }
  return { server, store, runner, funnel, contract, close }
}

async function main() {
  const port = Number(process.env.PORT ?? 3000)
  const app = await createApp({
    dataFile: resolve(process.env.DATA_FILE ?? 'data/tasks.json'),
    traceRoot: resolve('traces'),
    profilePath: process.env.PROFILE ?? 'profile.json',
    aiAssist: process.env.AI_ASSIST === '1',
    reportFailure: createFailureReporter(process.env.GITHUB_ERROR_REPORT_REPO),
    applicationLimit: Number(process.env.APPLICATIONS_PER_HOUR ?? 5),
    fieldDelay: Number(process.env.FIELD_DELAY_MS ?? 250),
    emailWait: Number(process.env.EMAIL_VERIFICATION_WAIT_MS ?? 90_000)
  })
  app.runner.on('log', ({ time, level, message }) => {
    const output = level === 'error' ? console.error : level === 'warn' ? console.warn : console.log
    output(`[${time}] ${message}`)
  })
  app.server.listen(port, '127.0.0.1', () => {
    console.log(`Workstation ready at http://127.0.0.1:${port}`)
  })
  const stop = () => app.close().finally(() => process.exit(0))
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error.message)
    process.exitCode = 1
  })
}
