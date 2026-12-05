import { collectJobs, jobsToCsv } from './collector.mjs'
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
  notes: 'Local only. POST/PATCH bodies are JSON. Submissions always wait for approval via POST /api/tasks/:id/approve.',
  actionTypes: ACTION_TYPES,
  endpoints: {
    'GET /api/state': 'Tasks, runner state, recent logs.',
    'GET /api/events': 'Server-sent events: state, task, log, frame.',
    'GET /api/frame.jpg': 'Latest browser screenshot (JPEG).',
    'GET /api/tasks': 'List tasks.',
    'POST /api/tasks': '{url, title?, actions?, autoQueue?} create a task. Default actions: open, fill, screenshot (+submit for Greenhouse).',
    'GET|PATCH|DELETE /api/tasks/:id': 'Read, edit (title, url, actions) or delete a task.',
    'GET /api/tasks/:id/context': 'Privacy-minimized task context for the master helper.',
    'GET|POST /api/tasks/:id/inventory': 'Read local page inventories, or capture the open page for this task.',
    'GET|POST /api/tasks/:id/feedback': 'Read or manage local feedback notes for this task and opted-in site matches.',
    'POST /api/tasks/:id/validation': 'Inspect visible fields on the current task page without changing it.',
    'GET|POST /api/tasks/:id/correction': 'Scan a stopped task page, or save a selected text correction and rerun to review.',
    'POST /api/tasks/:id/train': 'Inspect a stopped task page and manually correct supported fields; optionally save a local reusable answer.',
    'POST /api/tasks/:id/advise': 'Get an AI recommendation; does not execute actions.',
    'POST /api/tasks/:id/actions': 'Append one action, e.g. {type:"click", selector:"#next"}.',
    'POST /api/tasks/:id/queue': 'Put the task in the run queue.',
    'POST /api/tasks/:id/stop': 'Stop a running task or dequeue a queued one.',
    'POST /api/tasks/:id/approve | reject': 'Resolve a pending submit action.',
    'POST /api/queue/start | pause': 'Start or pause the sequential queue.',
    'GET /api/logs': 'Recent log entries.',
    'GET /api/job-search/preferences': 'Read optional jobSearch preferences from the local profile.',
    'POST /api/job-search': '{boards, titles?, locations?, remoteOnly?} search Greenhouse boards; filters are applied locally.',
    'GET /api/funnel': 'Job funnel: jobs, counts by stage, stages, and the per-run limit.',
    'GET /api/funnel/resumes': 'Configured local resume options and file availability.',
    'POST /api/funnel/preview': '{csv, validate?} parse a CSV (url column required; company, title, location, notes optional) and report row validation, duplicates, and link status.',
    'POST /api/funnel/collect': '{url, maxJobs?} open a job board in the signed-in Chrome profile (CHROME_PROFILE), collect job links, follow each to the real application URL, and import them into the funnel.',
    'POST /api/funnel/import': '{csv, rows?} import every valid row (or only the listed row numbers).',
    'POST /api/funnel/jobs': '{url, company?, title?, location?, notes?} add one job and review it.',
    'GET|PATCH|DELETE /api/funnel/jobs/:id': 'Read, edit, or delete a funnel job. Changing the URL reruns validation and discovery.',
    'POST /api/funnel/jobs/:id/review | recheck | stop': 'Rerun validation + discovery, recheck readiness against the profile, or stop a queued/running job.',
    'POST /api/funnel/jobs/:id/answers': '{answers:[{key, value, save?}]} answer required questions; save:true reuses the answer on other jobs.',
    'POST /api/funnel/jobs/:id/resolve': '{outcome:"submitted"|"not_submitted"} settle a Needs Review job after checking the employer confirmation.',
    'POST /api/funnel/review': '{ids} rerun validation + discovery for many jobs.',
    'POST /api/funnel/run': `{ids} queue up to ${MAX_RUN} Ready jobs (more are rejected). Jobs run one at a time and each submit still waits for approval.`,
    'POST /api/funnel/retry': '{ids, confirmNotSubmitted?} requeue Failed jobs; Needs Review jobs need confirmNotSubmitted. Submitted jobs are never resubmitted.',
    'POST /api/funnel/delete': '{ids} delete many jobs.'
  }
}

export async function createApp({ dataFile, profilePath, headless = true, chromeArgs = [], draft, launch, checkLink, discover, collect = collectJobs, chromeProfile, aiAssist = false, planner, reportFailure, searchJobs = searchGreenhouse, masterPlanner = planTask } = {}) {
  const store = new TaskStore(dataFile)
  await store.load()
  const training = new TrainingStore(dataFile && resolve(dirname(dataFile), 'training.json'))
  await training.load()
  const feedback = new FeedbackStore(dataFile && resolve(dirname(dataFile), 'feedback.json'))
  await feedback.load()
  const inventories = new PageInventoryStore(dataFile && resolve(dirname(dataFile), 'page-inventories'))
  const runner = new Runner(store, { profilePath, headless, chromeArgs, draft, launch, aiAssist, planner, reportFailure, training, inventories, feedback })
  const clients = new Set()
  const broadcast = (event, data) => {
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
    for (const client of clients) client.write(payload)
  }
  const funnel = new Funnel({
    file: dataFile && resolve(dirname(dataFile), 'funnel.json'),
    tasks: store,
    profilePath: profilePath ?? 'profile.json',
    checkLink,
    discover,
    start: () => runner.start(),
    stop: (taskId) => runner.stop(taskId)
  })
  await funnel.load()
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
        const jobs = await collect(assertHttpUrl(body.url), { userDataDir: chromeProfile, headless, chromeArgs, maxJobs: body.maxJobs })
        return send(response, 201, { collected: jobs.length, ...(await funnel.importCsv(jobsToCsv(jobs))) })
      }
      if (path === '/api/funnel/jobs') return send(response, 201, await funnel.create(await readBody(request)))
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
    if (!verb && method === 'GET') return send(response, 200, funnel.get(id))
    if (!verb && method === 'PATCH') return send(response, 200, await funnel.update(id, await readBody(request)))
    if (!verb && method === 'DELETE') {
      await funnel.remove(id)
      return send(response, 200, { ok: true })
    }
    if (method === 'POST') {
      if (verb === 'review') {
        funnel.reviewMany([id])
        return send(response, 202, funnel.get(id))
      }
      if (verb === 'recheck') return send(response, 200, await funnel.recheck(id))
      if (verb === 'stop') return send(response, 200, await funnel.stopJob(id))
      if (verb === 'answers') return send(response, 200, await funnel.answer(id, (await readBody(request)).answers))
      if (verb === 'resolve') return send(response, 200, await funnel.resolve(id, (await readBody(request)).outcome))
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
        return send(response, 200, taskContext(task, runner.state(), summarizePage(await runner.pageInventories.get(id)), feedback.pendingCategories(task)))
      }
      if (verb === 'advise' && method === 'POST') {
        const task = store.get(id)
        const snapshot = JSON.stringify(task)
        const feedbackRevision = feedback.revision
        const page = summarizePage(await runner.pageInventories.get(id))
        const result = await adviseTask(task, runner.state(), masterPlanner, page, feedback.pendingCategories(task))
        const current = store.get(id)
        const context = taskContext(current, runner.state(), summarizePage(await runner.pageInventories.get(id)), feedback.pendingCategories(current))
        if (feedback.revision !== feedbackRevision || JSON.stringify(current) !== snapshot || JSON.stringify(context) !== JSON.stringify(result.context)) {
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
          runner.approve(id)
          return send(response, 200, store.get(id))
        }
        if (verb === 'reject') {
          runner.reject(id)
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
    await funnel.save()
    await runner.close()
    server.closeAllConnections?.()
    await new Promise((done) => server.close(done))
  }
  return { server, store, runner, funnel, close }
}

async function main() {
  const port = Number(process.env.PORT ?? 3000)
  const app = await createApp({
    dataFile: resolve(process.env.DATA_FILE ?? 'data/tasks.json'),
    profilePath: process.env.PROFILE ?? 'profile.json',
    headless: process.env.HEADFUL !== '1',
    chromeProfile: process.env.CHROME_PROFILE ?? 'data/chrome-profile',
    aiAssist: process.env.AI_ASSIST === '1',
    reportFailure: createFailureReporter(process.env.GITHUB_ERROR_REPORT_REPO),
    chromeArgs: process.env.CHROME_ARGS?.split(' ').filter(Boolean)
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
