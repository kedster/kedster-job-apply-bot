import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createConnection, createServer } from 'node:net'
import { once } from 'node:events'
import { createBackup, verifyBackup, restoreBackup } from '../backup.mjs'

const [operation, ...args] = process.argv.slice(2)
const options = {}
for (let i = 0; i < args.length; i += 2) {
  if (!['--project', '--destination', '--archive', '--target', '--port', '--keep'].includes(args[i]) || !args[i + 1] || args[i + 1].startsWith('--')) throw new Error('Use named backup arguments with values.')
  options[args[i].slice(2)] = args[i + 1]
}
const projectRoot = resolve(options.project ?? dirname(dirname(fileURLToPath(import.meta.url))))
try {
  let result
  if (operation === 'create') {
    if (!options.port && !process.env.PORT) throw new Error('Specify the actual app --port before an offline backup.')
    const port = Number(options.port ?? process.env.PORT)
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Use a valid app port.')
    const running = await new Promise((resolve, reject) => {
      const socket = createConnection({ host: '127.0.0.1', port })
      socket.setTimeout(1500)
      socket.once('connect', () => { socket.destroy(); resolve(true) })
      socket.once('timeout', () => { socket.destroy(); reject(new Error('Cannot establish that the app is stopped; backup cancelled.')) })
      socket.once('error', error => { socket.destroy(); error.code === 'ECONNREFUSED' ? resolve(false) : reject(new Error('Cannot establish that the app is stopped; backup cancelled.')) })
    })
    if (running) throw new Error('Stop the app with its guarded restart before creating a consistent backup.')
    const lock = createServer(socket => socket.destroy())
    lock.listen({ host: '127.0.0.1', port, exclusive: true })
    try {
      await once(lock, 'listening')
      result = await createBackup({ projectRoot, destination: options.destination && resolve(options.destination),
        keep: options.keep === undefined ? 7 : Number(options.keep), profilePath: process.env.PROFILE ?? 'profile.json',
        dataFile: process.env.DATA_FILE ?? 'data/tasks.json', traceRoot: 'traces', buildSha: process.env.WORKSTATION_BUILD_SHA ?? null })
    } finally { if (lock.listening) await new Promise(done => lock.close(done)) }
  } else if (operation === 'verify' && options.archive) result = await verifyBackup(options.archive)
  else if (operation === 'restore' && options.archive && options.target) result = await restoreBackup(options.archive, options.target)
  else throw new Error('Use create, verify --archive PATH, or restore --archive PATH --target NEW_DIRECTORY.')
  console.log(JSON.stringify(result))
} catch (error) { console.error(error.message); process.exitCode = 1 }
