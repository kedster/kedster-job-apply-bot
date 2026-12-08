import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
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
