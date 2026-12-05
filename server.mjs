import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Runner } from './runner.mjs'
import { ACTION_TYPES, normalizeAction, TaskStore } from './tasks.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const MAX_BODY = 256 * 1024
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]'])

const send = (response, status, body, type = 'application/json') => {
  response.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' })
  response.end(type === 'application/json' ? JSON.stringify(body) : body)
}

async function readBody(request) {
  const chunks = []
  let size = 0
  for await (const chunk of request) {
    size += chunk.length
    if (size > MAX_BODY) throw Object.assign(new Error('Request body too large.'), { status: 413 })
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
    'POST /api/tasks/:id/actions': 'Append one action, e.g. {type:"click", selector:"#next"}.',
    'POST /api/tasks/:id/queue': 'Put the task in the run queue.',
    'POST /api/tasks/:id/stop': 'Stop a running task or dequeue a queued one.',
    'POST /api/tasks/:id/approve | reject': 'Resolve a pending submit action.',
    'POST /api/queue/start | pause': 'Start or pause the sequential queue.',
    'GET /api/logs': 'Recent log entries.'
  }
}

export async function createApp({ dataFile, profilePath, headless = true, chromeArgs = [], draft, launch } = {}) {
  const store = new TaskStore(dataFile)
  await store.load()
  const runner = new Runner(store, { profilePath, headless, chromeArgs, draft, launch })
  const clients = new Set()
  const broadcast = (event, data) => {
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
    for (const client of clients) client.write(payload)
  }
  store.on('change', (task) => broadcast('task', task))
  runner.on('state', (state) => broadcast('state', state))
  runner.on('log', (entry) => broadcast('log', entry))
  runner.on('frame', (frame) => broadcast('frame', frame))

  const html = await readFile(resolve(here, 'public/index.html'), 'utf8')

  async function route(request, response, url) {
    const { method } = request
    const path = url.pathname
    if (method === 'GET' && (path === '/' || path === '/index.html')) return send(response, 200, html, 'text/html; charset=utf-8')
    if (method === 'GET' && path === '/api') return send(response, 200, API_DESCRIPTION)
    if (method === 'GET' && path === '/api/state') {
      return send(response, 200, { tasks: store.list(), runner: runner.state(), logs: runner.logs.slice(-100), frame: runner.lastFrame })
    }
    if (method === 'GET' && path === '/api/logs') return send(response, 200, runner.logs)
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

    const match = path.match(/^\/api\/tasks\/([0-9a-f-]{36})(?:\/([a-z]+))?$/)
    if (match) {
      const [, id, verb] = match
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
      send(response, error.status ?? 400, { error: error.message })
    }
  })

  const close = async () => {
    for (const client of clients) client.end()
    await runner.close()
    server.closeAllConnections?.()
    await new Promise((done) => server.close(done))
  }
  return { server, store, runner, close }
}

async function main() {
  const port = Number(process.env.PORT ?? 3000)
  const app = await createApp({
    dataFile: resolve(process.env.DATA_FILE ?? 'data/tasks.json'),
    profilePath: process.env.PROFILE ?? 'profile.json',
    headless: process.env.HEADFUL !== '1',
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
