import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, open, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import test from 'node:test'

test('Windows restart admission treats a live extension claim as active even with idle runner tasks', { skip: process.platform !== 'win32' }, async () => {
  const helper = fileURLToPath(new URL('./deploy/workstation-activity.ps1', import.meta.url)).replaceAll("'", "''")
  const script = `$ErrorActionPreference='Stop'; . '${helper}';
    $idle = @{ runner = @{ running = $null; awaitingApproval = $null; queued = @() }; tasks = @(@{status='idle'}) };
    $results = @(
      (Test-WorkstationActive -State $idle -Funnel @{claims=@(@{jobId='claimed-job';writer='extension'})}),
      (Test-WorkstationActive -State $idle -Funnel @{claims=@()}),
      (Test-WorkstationActive -State @{runner=@{queued=@('queued')};tasks=@()} -Funnel @{claims=@()}),
      (Test-WorkstationActive -State @{runner=@{};tasks=@(@{status='awaiting_approval'})} -Funnel @{claims=@()})
    ); ConvertTo-Json -Compress -InputObject $results`
  const { stdout } = await promisify(execFile)('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true })
  assert.deepEqual(JSON.parse(stdout), [true, false, true, true])
})

test('a failed snapshot reports failure after restarting only the isolated app', { skip: process.platform !== 'win32', timeout: 45_000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'backup-restart-'))
  const profilePath = join(directory, 'profile.json')
  await writeFile(profilePath, '{"values":{}}')
  const fakeServer = join(directory, 'server.mjs')
  await writeFile(fakeServer, `import {createServer} from 'node:http';
    const server=createServer((request,response)=>{response.setHeader('Content-Type','application/json');response.end(JSON.stringify(
      request.url==='/api'?{name:'job-apply-bot workstation API'}:request.url==='/api/state'?{runner:{queued:[]},tasks:[]}:
      request.url==='/api/funnel'?{jobs:[],claims:[]}:{status:'ok',pid:process.pid}));});
    server.listen(0,'127.0.0.1',()=>console.log(server.address().port));`)
  const original = spawn(process.execPath, [fakeServer], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
  const [chunk] = await once(original.stdout, 'data')
  const port = Number(String(chunk).trim())
  let replacement
  t.after(async () => {
    if (replacement) { try { process.kill(replacement) } catch {} }
    try { original.kill() } catch {}
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  })
  const script = fileURLToPath(new URL('./deploy/start-workstation.ps1', import.meta.url))
  const stdout = await open(join(directory, 'restart.log'), 'w')
  const stderr = await open(join(directory, 'restart.err.log'), 'w')
  const restart = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, '-Port', String(port), '-Restart'], {
    windowsHide: true, timeout: 30_000, stdio: ['ignore', stdout.fd, stderr.fd],
    env: { ...process.env, DATA_FILE: join(directory, 'data/tasks.json'), PROFILE: profilePath, JOB_SEARCH_MANUAL_SESSION: '1' }
  })
  const exited = once(restart, 'exit')
  await stdout.close(); await stderr.close()
  const [code, signal] = await exited
  const health = await (await fetch(`http://127.0.0.1:${port}/api/health`)).json()
  if (health.pid !== original.pid) replacement = health.pid
  assert.equal(signal, null, 'The restart command must exit by itself rather than timing out')
  assert.notEqual(code, 0)
  assert.match(await readFile(join(directory, 'restart.err.log'), 'utf8'), /app restarted.*backup failed/is)
  assert.equal(health.status, 'ok')
  assert.notEqual(health.pid, original.pid)
  const api = await (await fetch(`http://127.0.0.1:${port}/api`)).json()
  assert.equal(api.name, 'job-apply-bot workstation API')
})
