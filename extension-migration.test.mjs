import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'extension-migration-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const files = {
    'manifest.json': JSON.stringify({ manifest_version: 3, permissions: ['activeTab', 'scripting', 'storage'], untouched: 'keep me' }),
    'kedster-job-apply.mjs': `// Existing custom functionality stays here.
async function withTabClaim(client, tab, job, action) {
  const ownership = await client.call('claim.acquire', { tab_id: tab.id, url: tab.url });
  return action(ownership.claim);
}
export async function fillContactFields(expectedUrl, expiresAt, answers, report = false, { mode = 'fill', target } = {}) {
  const leaseEnd = Date.parse(expiresAt);
  const active = () => location.href === expectedUrl && Date.now() < leaseEnd;
  return active();
}
export async function fillMaterialField(expectedUrl, expiresAt, material) {
  const leaseEnd = Date.parse(expiresAt);
  const active = () => location.href === expectedUrl && Date.now() < leaseEnd;
  return active();
}
export const unrelated = 42;
`,
    'kedster-coverletterai.mjs': `// Existing popup additions stay here.
const fields = { args: [tab.url, claim.expires_at, answers, true] };
const material = { args: [tab.url, claim.expires_at, stored] };
`,
    'other-user-file.txt': 'Never touch this file'
  }
  for (const [name, content] of Object.entries(files)) await writeFile(join(directory, name), content)
  return { directory, files }
}

test('extension migration preserves unrelated code, backs up originals and is repeatable', async t => {
  const { migrateExtension } = await import('./deploy/migrate-extension.mjs')
  const { directory, files } = await fixture(t)
  const backupRoot = join(directory, 'backups')
  const preview = await migrateExtension({ source: directory, backupRoot, apply: false })
  assert.ok(preview.changed.includes('kedster-job-apply.mjs'))
  assert.equal(await readFile(join(directory, 'kedster-job-apply.mjs'), 'utf8'), files['kedster-job-apply.mjs'])
  const deployed = await migrateExtension({ source: directory, backupRoot, apply: true })
  assert.equal(await readFile(join(deployed.backup, 'original', 'kedster-job-apply.mjs'), 'utf8'), files['kedster-job-apply.mjs'])
  const core = await readFile(join(directory, 'kedster-job-apply.mjs'), 'utf8')
  assert.ok(core.includes('export const unrelated = 42'))
  assert.ok(core.includes('withSharedTabClaim(client, tab, job, action)'))
  const manifest = JSON.parse(await readFile(join(directory, 'manifest.json'), 'utf8'))
  assert.equal(manifest.untouched, 'keep me')
  assert.ok(manifest.permissions.includes('debugger'))
  assert.equal(await readFile(join(directory, 'other-user-file.txt'), 'utf8'), 'Never touch this file')
  const repeated = await migrateExtension({ source: directory, backupRoot, apply: true })
  assert.deepEqual(repeated.changed, [])
})

test('an unexpected client layout aborts before changing any installed file', async t => {
  const { migrateExtension } = await import('./deploy/migrate-extension.mjs')
  const { directory, files } = await fixture(t)
  await writeFile(join(directory, 'kedster-job-apply.mjs'), 'Different version; needs review')
  await assert.rejects(migrateExtension({ source: directory, backupRoot: join(directory, 'backups'), apply: true }), /layout|signature|version/i)
  assert.equal(await readFile(join(directory, 'manifest.json'), 'utf8'), files['manifest.json'])
  assert.equal(await readFile(join(directory, 'kedster-coverletterai.mjs'), 'utf8'), files['kedster-coverletterai.mjs'])
  assert.equal((await readdir(directory)).includes('extension-runtime.mjs'), false)
})
