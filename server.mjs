import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ACTIONS, TaskManager } from './tasks.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const MAX_BODY = 64 * 1024

export const apiDescription = {
  name: 'Job Apply Bot work station',
  note: 'JSON over HTTP on localhost. Mutating requests need Content-Type: application/json. Submitting always waits for approval.',
  actions: ACTIONS,
  endpoints: [
    'GET /api/state - queue state and all tasks',
    'GET /api/events - server-sent events: state, task, log, frame, removed',
    'GET /api/frame - latest browser frame as {taskId, data (base64 jpeg)}',
    'POST /api/tasks {url, title?, actions?, jobFile?} - add a task',
    'PATCH /api/tasks/:id {title?, actions?} - edit a task',
    'DELETE /api/tasks/:id - remove a task',
    'POST /api/tasks/:id/run - run one task',
    'POST /api/tasks/:id/requeue - reset a finished task to queued',
    'POST /api/tasks/:id/move {offset} - reorder in the queue',
    'POST /api/tasks/:id/approve {approved} - approve or reject a pending submit',
    'POST /api/queue/run - run all queued tasks in order',
    'POST /api/queue/stop - stop after the current action'
  ]
}

async function readBody(request) {
  let size = 0
  const chunks = []
  for await (const chunk of request) {
    size += chunk.length
    if (size > MAX_BODY) throw Object.assign(new Error('Request body too large.'), { status: 413 })
    chunks.push(chunk)
  }
  if (!chunks.length) return {}
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw Object.assign(new Error('Body must be valid JSON.'), { status: 400 })
  }
}

export function createApp(manager) {
  const clients = new Set()
  const send = (event, data) => {
    const message = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
    for (const client of clients) client.write(message)
  }
  manager.on('task', (task) => send('task', task))
  manager.on('log', (entry) => send('log', entry))
  manager.on('frame', (frame) => send('frame', frame))
  manager.on('removed', (entry) => send('removed', entry))
  manager.on('state', (state) => send('state', state))
  manager.on('reordered', (state) => send('state', state))

  const server = createServer(async (request, response) => {
    const json = (status, body) => {
      response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
      response.end(JSON.stringify(body))
    }
    try {
      const { port } = server.address()
      const allowedHosts = [`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`]
      if (!allowedHosts.includes(request.headers.host)) return json(403, { error: 'Forbidden host.' })
      const url = new URL(request.url, `http://${request.headers.host}`)
      const path = url.pathname

      if (request.method === 'GET' && (path === '/' || path === '/index.html')) {
        response.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'",
          'X-Content-Type-Options': 'nosniff'
        })
        return response.end(await readFile(resolve(here, 'public/index.html')))
      }
      if (path !== '/api' && !path.startsWith('/api/')) return json(404, { error: 'Not found.' })

      if (request.method !== 'GET') {
        const origin = request.headers.origin
        if (origin && !allowedHosts.includes(new URL(origin).host)) return json(403, { error: 'Forbidden origin.' })
        if (!request.headers['content-type']?.startsWith('application/json')) {
          return json(415, { error: 'Use Content-Type: application/json.' })
        }
      }

      if (request.method === 'GET') {
        if (path === '/api') return json(200, apiDescription)
        if (path === '/api/state') return json(200, manager.state())
        if (path === '/api/frame') return json(200, manager.lastFrame)
        if (path === '/api/events') {
          response.writeHead(200, {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-store',
            Connection: 'keep-alive'
          })
          response.write(`event: state\ndata: ${JSON.stringify(manager.state())}\n\n`)
          if (manager.lastFrame) response.write(`event: frame\ndata: ${JSON.stringify(manager.lastFrame)}\n\n`)
          clients.add(response)
          request.on('close', () => clients.delete(response))
          return
        }
        return json(404, { error: 'Not found.' })
      }

      const body = await readBody(request)
      const route = path.match(/^\/api\/tasks\/([\w-]+)(?:\/(\w+))?$/)
      if (path === '/api/tasks' && request.method === 'POST') return json(201, await manager.add(body))
      if (path === '/api/queue/run' && request.method === 'POST') {
        if (manager.queueActive) throw new Error('The queue is already running.')
        manager.runQueue().catch((error) => console.error(error.message))
        return json(202, manager.state())
      }
      if (path === '/api/queue/stop' && request.method === 'POST') {
        manager.stop()
        return json(200, manager.state())
      }
      if (route) {
        const [, id, verb] = route
        if (!verb && request.method === 'PATCH') return json(200, await manager.update(id, body))
        if (!verb && request.method === 'DELETE') {
          await manager.remove(id)
          return json(200, { ok: true })
        }
        if (request.method === 'POST') {
          if (verb === 'run') {
            const task = manager.get(id)
            if (manager.current) throw new Error('Another task is already running.')
            if (task.status !== 'queued') await manager.requeue(id)
            manager.runTask(id).catch((error) => console.error(error.message))
            return json(202, task)
          }
          if (verb === 'requeue') return json(200, await manager.requeue(id))
          if (verb === 'move') {
            if (!Number.isInteger(body.offset)) throw new Error('offset must be an integer.')
            await manager.move(id, body.offset)
            return json(200, manager.state())
          }
          if (verb === 'approve') {
            await manager.approve(id, body.approved !== false)
            return json(200, { ok: true })
          }
        }
      }
      return json(404, { error: 'Not found.' })
    } catch (error) {
      if (!response.headersSent) json(error.status ?? 400, { error: error.message })
    }
  })
  server.on('close', () => clients.forEach((client) => client.end()))
  return server
}

async function main() {
  const { default: puppeteer } = await import('puppeteer')
  const { draftAnswer } = await import('./apply.mjs')
  const manager = new TaskManager({
    profilePath: process.env.PROFILE_PATH || 'profile.json',
    draft: draftAnswer,
    launch: () => puppeteer.launch({
      headless: process.env.HEADLESS !== 'false',
      args: process.env.BOT_NO_SANDBOX === '1' ? ['--no-sandbox'] : [],
      defaultViewport: { width: 1280, height: 800 }
    })
  })
  await manager.load()
  const server = createApp(manager)
  const port = Number(process.env.PORT || 3000)
  server.listen(port, '127.0.0.1', () => {
    console.log(`Work station: http://127.0.0.1:${server.address().port}`)
  })
  const shutdown = async () => {
    await manager.close()
    server.close()
    process.exit(0)
  }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error.message)
    process.exitCode = 1
  })
}
