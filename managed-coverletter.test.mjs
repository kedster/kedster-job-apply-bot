import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { stageCoverLetter, reconcileCoverLetter } from './deploy/managed-coverletter.mjs'

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'managed-coverletter-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const source = join(root, 'source'), managed = join(root, 'managed')
  await mkdir(source)
  await writeFile(join(source, 'manifest.json'), '{"manifest_version":3,"version":"2.6","background":{"service_worker":"legacy.js"}}')
  await writeFile(join(source, 'kedster-coverletterai.mjs'), "import './kedster-job-apply.mjs';")
  await writeFile(join(source, 'kedster-job-apply.mjs'), "import './extension-runtime.mjs';")
  await writeFile(join(source, 'legacy.js'), "fetch('http://127.0.0.1:3000/job')")
  await writeFile(join(source, '.env'), 'NEVER_COPY=fixture')
  return { source, managed }
}

test('managed job extension keeps source untouched and excludes legacy generator and secrets', async t => {
  const { source, managed } = await fixture(t)
  const result = await stageCoverLetter({ source, managed })
  assert.equal(result.state, 'ready')
  const manifest = JSON.parse(await readFile(join(managed, 'extension', 'manifest.json'), 'utf8'))
  assert.equal(manifest.name, 'Kedster Job Bot')
  assert.equal(manifest.background, undefined)
  assert.ok(manifest.permissions.includes('debugger'))
  assert.match(await readFile(join(managed, 'extension', 'popup.html'), 'utf8'), /kedster-coverletterai\.mjs/)
  for (const file of ['.env', 'legacy.js']) await assert.rejects(readFile(join(managed, 'extension', file)), { code: 'ENOENT' })
  assert.match(await readFile(join(source, 'legacy.js'), 'utf8'), /:3000/)
})

test('recovery restores missing files, reports edits, and refuses damaged baseline', async t => {
  const { source, managed } = await fixture(t)
  await stageCoverLetter({ source, managed })
  const popup = join(managed, 'extension', 'popup.html')
  const original = await readFile(popup, 'utf8')
  await rm(popup)
  assert.equal((await reconcileCoverLetter({ managed })).state, 'missing')
  assert.equal((await reconcileCoverLetter({ managed, repair: true })).state, 'recovered')
  assert.equal(await readFile(popup, 'utf8'), original)
  await writeFile(popup, 'local edit')
  assert.equal((await reconcileCoverLetter({ managed, repair: true })).state, 'needs_review')
  assert.equal(await readFile(popup, 'utf8'), 'local edit')
  await rm(popup)
  await writeFile(join(managed, 'baseline', 'popup.html'), 'altered')
  assert.equal((await reconcileCoverLetter({ managed, repair: true })).state, 'baseline_invalid')
  await assert.rejects(readFile(popup), { code: 'ENOENT' })
})

test('refuses to adopt an existing destination and does not overwrite it', async t => {
  const { source, managed } = await fixture(t)
  await mkdir(managed)
  await assert.rejects(stageCoverLetter({ source, managed }), { code: 'EEXIST' })
})
test('web health observes recovery without triggering it', async t => {
  const { source, managed } = await fixture(t)
  await stageCoverLetter({ source, managed })
  const { createCoverLetterMonitor } = await import('./deploy/managed-coverletter.mjs')
  const monitor = createCoverLetterMonitor({ managed, intervalMs: 60_000 })
  t.after(() => monitor.close())
  assert.equal(monitor.status().state, 'checking')
  await monitor.check()
  assert.equal(monitor.status().state, 'ready')
  await rm(join(managed, 'extension', 'popup.html'))
  assert.equal(monitor.status().state, 'ready')
  await monitor.check()
  assert.equal(monitor.status().state, 'recovered')
  assert.ok(monitor.status().lastRecoveredAt)
  await monitor.check()
  assert.equal(monitor.status().state, 'ready')
  assert.ok(monitor.status().lastRecoveredAt)
})
test('managed popup does not tell the operator that a failed draft was sent', async () => {
  const { patchCoverLetterPopup } = await import('./deploy/managed-coverletter.mjs')
  const source = "async function requestDrafts() { if (result.status === 'unavailable') return draftStatus.textContent; return 'Draft request sent to Kedster.'; }"
  assert.match(patchCoverLetterPopup(source), /result\.status === 'failed'.*return result\.message/)
})
