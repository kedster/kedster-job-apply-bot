import assert from 'node:assert/strict'
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { watch } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:http'
import { createServer as createTcpServer } from 'node:net'
import { promisify } from 'node:util'
import { gzipSync, gunzipSync } from 'node:zlib'
import nodeTest from 'node:test'
import { createBackup, verifyBackup, restoreBackup } from './backup.mjs'
import { protectLocalBytes, unprotectLocalBytes } from './login-vault.mjs'
const test = (name, run) => nodeTest(name, { skip: process.platform !== 'win32' }, run)

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'funnel-backup-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  for (const folder of ['data/contract-files', 'data/chrome-cdp', 'data/test-temp', 'private/resumes', 'traces/run']) await mkdir(join(root, folder), { recursive: true })
  for (const [path, contents] of Object.entries({
    '.env': 'API_TOKEN=PRIVATE_BACKUP_SECRET', 'profile.json': '{"values":{"email":"fictional@example.test"}}',
    'data/tasks.json': '[]', 'data/funnel.json': '{"jobs":[]}', 'data/workstation-contract.json': '{"files":[]}',
    'data/contract-files/blob': 'attached bytes', 'private/resumes/resume.pdf': 'fictional PDF bytes',
    'traces/run/events.json': '[]', 'data/chrome-cdp/Cookies': 'BROWSER_COOKIE_EXCLUDED', 'data/test-temp/test.json': 'FIXTURE_EXCLUDED'
  })) await writeFile(join(root, path), contents)
  return { root, options: { projectRoot: root, destination: join(root, 'data/backups'), keep: 2 } }
}

async function changePayload(path, mutate) {
  const envelope = JSON.parse(await readFile(path, 'utf8'))
  const key = await unprotectLocalBytes(Buffer.from(envelope.wrappedKey, 'base64'))
  const { wrappedKey, nonce, tag, payload, ...metadata } = envelope
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(nonce, 'base64'))
  decipher.setAAD(Buffer.from(JSON.stringify(metadata)))
  decipher.setAuthTag(Buffer.from(tag, 'base64'))
  const manifest = JSON.parse(gunzipSync(Buffer.concat([decipher.update(Buffer.from(payload, 'base64')), decipher.final()])))
  mutate(manifest)
  const cipher = createCipheriv('aes-256-gcm', key, Buffer.from(nonce, 'base64'))
  cipher.setAAD(Buffer.from(JSON.stringify(metadata)))
  const changed = Buffer.concat([cipher.update(gzipSync(Buffer.from(JSON.stringify(manifest)))), cipher.final()])
  await writeFile(path, JSON.stringify({ ...metadata, wrappedKey, nonce, tag: cipher.getAuthTag().toString('base64'), payload: changed.toString('base64') }))
  key.fill(0)
}

test('encrypted snapshot restores stores, configuration, attachments and traces without Chrome or caches', async t => {
  const { root, options } = await fixture(t)
  const backup = await createBackup(options)
  assert.equal((await verifyBackup(backup.path)).files, 8)
  const encoded = await readFile(backup.path, 'utf8')
  assert.equal(encoded.includes('PRIVATE_BACKUP_SECRET'), false)
  assert.equal(encoded.includes('fictional@example.test'), false)
  assert.equal(encoded.includes('BROWSER_COOKIE_EXCLUDED'), false)
  const target = join(root, 'restored')
  await restoreBackup(backup.path, target)
  assert.equal(await readFile(join(target, '.env'), 'utf8'), 'API_TOKEN=PRIVATE_BACKUP_SECRET')
  assert.equal(await readFile(join(target, 'data/contract-files/blob'), 'utf8'), 'attached bytes')
  assert.equal(await readFile(join(target, 'traces/run/events.json'), 'utf8'), '[]')
  await assert.rejects(readFile(join(target, 'data/chrome-cdp/Cookies')), { code: 'ENOENT' })
  await assert.rejects(readFile(join(target, 'data/test-temp/test.json')), { code: 'ENOENT' })
  await assert.rejects(restoreBackup(backup.path, target), /exist/i)
  assert.equal(await readFile(join(target, '.env'), 'utf8'), 'API_TOKEN=PRIVATE_BACKUP_SECRET')
})

test('corruption and unauthenticated metadata cannot be restored or treated as verified', async t => {
  const { root, options } = await fixture(t)
  const backup = await createBackup(options)
  const envelope = JSON.parse(await readFile(backup.path, 'utf8'))
  envelope.totalBytes++
  await writeFile(backup.path, JSON.stringify(envelope))
  await assert.rejects(verifyBackup(backup.path), /integrity|authentic|corrupt/i)
  await assert.rejects(restoreBackup(backup.path, join(root, 'must-not-exist')), /integrity|authentic|corrupt/i)
  assert.equal((await readdir(root)).includes('must-not-exist'), false)
})

test('authenticated malformed paths, duplicate paths and changed file bytes fail before creating a destination', async t => {
  const { root, options } = await fixture(t)
  const backup = await createBackup(options)
  const original = await readFile(backup.path)
  for (const [name, mutate] of [
    ['traversal', manifest => { manifest.files[0].path = '../outside.txt' }],
    ['backslash', manifest => { manifest.files[0].path = 'data\\..\\outside.txt' }],
    ['duplicate', manifest => { manifest.files[1].path = manifest.files[0].path.toUpperCase() }],
    ['corrupt', manifest => { manifest.files[0].contentBase64 = Buffer.from('changed').toString('base64') }]
  ]) {
    await writeFile(backup.path, original)
    await changePayload(backup.path, mutate)
    await assert.rejects(restoreBackup(backup.path, join(root, name)), /path|duplicate|integrity|corrupt/i)
    assert.equal((await readdir(root)).includes(name), false)
  }
})

test('retention removes only verified owned archives and preserves unrelated files', async t => {
  const { options } = await fixture(t)
  const first = await createBackup(options)
  await writeFile(join(options.destination, 'operator-note.txt'), 'keep this')
  await writeFile(join(options.destination, 'unrecognized.funnelbak'), 'not an owned archive')
  const second = await createBackup(options)
  const third = await createBackup(options)
  await assert.rejects(readFile(first.path), { code: 'ENOENT' })
  await verifyBackup(second.path); await verifyBackup(third.path)
  assert.equal(await readFile(join(options.destination, 'operator-note.txt'), 'utf8'), 'keep this')
  assert.equal(await readFile(join(options.destination, 'unrecognized.funnelbak'), 'utf8'), 'not an owned archive')
})

test('snapshot rejects symlinked sources and invalid retention rather than following them', async t => {
  const { root, options } = await fixture(t)
  await mkdir(join(root, 'other'))
  await symlink(join(root, 'other'), join(root, 'private/linked'), process.platform === 'win32' ? 'junction' : 'dir')
  await assert.rejects(createBackup(options), /symbolic|symlink|link/i)
  await assert.rejects(createBackup({ ...options, keep: 0 }), /retention|keep/i)
})

test('Windows backup key protection round-trips without retaining its plaintext', async () => {
  const original = randomBytes(32)
  const protectedBytes = await protectLocalBytes(original)
  assert.equal(protectedBytes.includes(original), false)
  assert.deepEqual(await unprotectLocalBytes(protectedBytes), original)
})

test('offline backup command rejects a running server before reading application data', async t => {
  const { root, options } = await fixture(t)
  const server = createServer((request, response) => { response.end('{"status":"ok"}') })
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  t.after(() => new Promise(done => server.close(done)))
  await assert.rejects(promisify(execFile)(process.execPath, ['deploy/backup-workstation.mjs', 'create', '--project', root, '--port', String(server.address().port)]), error => {
    assert.match(error.stderr, /Stop the app/)
    return true
  })
  await assert.rejects(readdir(options.destination), { code: 'ENOENT' })
})

test('declared attachments and nested applicant facts are included, with missing dependencies rejected', async t => {
  const { root, options } = await fixture(t)
  await mkdir(join(root, 'documents'))
  await mkdir(join(root, 'configuration/private/profiles'), { recursive: true })
  await writeFile(join(root, 'documents/selected.pdf'), 'selected attachment')
  await writeFile(join(root, 'documents/source.md'), 'selected source')
  await writeFile(join(root, 'configuration/private/profiles/facts.md'), 'selected applicant facts')
  await writeFile(join(root, 'configuration/profile.json'), JSON.stringify({ values: { resume: '../documents/selected.pdf' }, resumes: [{ path: '../documents/selected.pdf', sourcePath: '../documents/source.md' }] }))
  const configuration = { ...options, profilePath: 'configuration/profile.json' }
  const backup = await createBackup(configuration)
  await restoreBackup(backup.path, join(root, 'restored'))
  for (const path of ['documents/selected.pdf', 'documents/source.md', 'configuration/private/profiles/facts.md']) {
    assert.equal(await readFile(join(root, 'restored', path), 'utf8'), await readFile(join(root, path), 'utf8'))
  }
  await writeFile(join(root, 'configuration/profile.json'), JSON.stringify({ values: { resume: '../documents/missing.pdf' } }))
  await assert.rejects(createBackup(configuration), /missing|dependenc|declared/i)
})

test('junction ancestors cannot redirect backup writes, archive reads or restore publication', async t => {
  const { root, options } = await fixture(t)
  const backup = await createBackup(options)
  const actual = join(root, 'actual-output')
  await mkdir(actual)
  const alias = join(root, 'alias')
  await symlink(actual, alias, process.platform === 'win32' ? 'junction' : 'dir')
  await assert.rejects(createBackup({ ...options, destination: join(alias, 'new/backups') }), /link|junction/i)
  assert.deepEqual(await readdir(actual), [])
  await mkdir(join(actual, 'existing-parent'))
  await assert.rejects(restoreBackup(backup.path, join(alias, 'existing-parent/restored')), /link|junction/i)
  const archiveAlias = join(root, 'archive-alias')
  await symlink(options.destination, archiveAlias, process.platform === 'win32' ? 'junction' : 'dir')
  await assert.rejects(verifyBackup(join(archiveAlias, backup.path.split(/[\\/]/).at(-1))), /link|junction/i)
})

test('restored files become visible only as a complete directory and interrupted staging is cleaned', async t => {
  const { root, options } = await fixture(t)
  const backup = await createBackup(options)
  const target = join(root, 'atomic-restore')
  let publication
  const observed = new Promise(resolve => { publication = resolve })
  const watcher = watch(root, (_event, name) => {
    if (name === 'atomic-restore') readFile(join(target, '.funnel-restore.json'), 'utf8').then(() => publication(true), () => publication(false))
  })
  t.after(() => watcher.close())
  await restoreBackup(backup.path, target)
  assert.equal(await observed, true)
  const controller = new AbortController()
  const abortWatcher = watch(root, (_event, name) => { if (name?.startsWith('.restore-')) controller.abort() })
  try {
    await assert.rejects(restoreBackup(backup.path, join(root, 'interrupted'), { signal: controller.signal }), { name: 'AbortError' })
  } finally { abortWatcher.close() }
  assert.equal((await readdir(root)).some(name => name === 'interrupted' || name.startsWith('.restore-')), false)
})

test('truncated authentication tags are rejected', async t => {
  const { options } = await fixture(t)
  const backup = await createBackup(options)
  const envelope = JSON.parse(await readFile(backup.path, 'utf8'))
  envelope.tag = Buffer.from(envelope.tag, 'base64').subarray(0, 4).toString('base64')
  await writeFile(backup.path, JSON.stringify(envelope))
  await assert.rejects(verifyBackup(backup.path), /integrity|authentic|corrupt/i)
})

test('a live listener that resets HTTP still prevents an offline snapshot', async t => {
  const { root } = await fixture(t)
  const server = createTcpServer(socket => socket.destroy())
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  t.after(() => new Promise(done => server.close(done)))
  await assert.rejects(promisify(execFile)(process.execPath, ['deploy/backup-workstation.mjs', 'create', '--project', root, '--port', String(server.address().port)]), error => {
    assert.match(error.stderr, /Stop the app|stopped|listener/i)
    return true
  })
})

test('shared backup destinations retain each project independently', async t => {
  const { root, options } = await fixture(t)
  const first = await createBackup({ ...options, keep: 1 })
  const secondRoot = join(root, 'second-project')
  await mkdir(join(secondRoot, 'data'), { recursive: true })
  await writeFile(join(secondRoot, 'profile.json'), '{"values":{}}')
  const other = await createBackup({ ...options, projectRoot: secondRoot, keep: 1 })
  assert.notEqual(first.sourceId, other.sourceId)
  await verifyBackup(first.path)
  await verifyBackup(other.path)
})

test('a source directory cannot be used as the archive destination', async t => {
  const { root, options } = await fixture(t)
  for (const destination of [join(root, 'data'), join(root, 'private'), root]) {
    await assert.rejects(createBackup({ ...options, destination }), /destination|source/i)
  }
})
