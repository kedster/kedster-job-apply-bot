import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto'
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, unlink, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path'
import { gzipSync, gunzipSync } from 'node:zlib'
import { protectLocalBytes, unprotectLocalBytes } from './login-vault.mjs'

const MAX_BYTES = 256 * 1024 * 1024
const MAX_ARCHIVE = MAX_BYTES * 2
const MAX_FILES = 50_000
const EXCLUDED_DATA = new Set(['chrome-cdp', 'backups', 'deploy-backups', 'extension-backups', 'integration', 'test-temp', 'g3-verification', 'workflow-verification', 'cancelled-process-maps'])
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const archiveName = /^backup-[0-9TZ-]+-[0-9a-f-]{36}\.funnelbak$/
const fail = message => new Error(message)

function safePath(path) {
  if (typeof path !== 'string' || path.length > 1000 || path.includes('\\') || path.startsWith('/') ||
      path.split('/').some(part => !part || part === '.' || part === '..' || /[<>:"|?*\x00-\x1f]/.test(part) ||
        /[. ]$/.test(part) || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part)) ||
      ['.git', '.worktrees', 'node_modules', '.funnel-restore.json'].includes(path.split('/')[0].toLowerCase())) throw fail('Invalid backup file path.')
  return path
}

function inside(root, path) {
  const name = relative(root, resolve(path))
  if (!name || isAbsolute(name) || name === '..' || name.startsWith('..' + sep)) throw fail('Backup sources must be inside the project directory.')
  return safePath(name.split(sep).join('/'))
}

async function noLinks(path, allowMissing = false) {
  const root = parse(resolve(path)).root
  const parts = relative(root, resolve(path)).split(sep)
  let current = root
  for (const part of ['', ...parts]) {
    if (part) current = join(current, part)
    let info
    try { info = await lstat(current) } catch (error) { if (allowMissing && error.code === 'ENOENT') return; throw error }
    if (info.isSymbolicLink()) throw fail('Backup paths cannot contain symbolic links or junctions.')
  }
}

function decode(value, max) {
  if (typeof value !== 'string' || value.length > Math.ceil(max / 3) * 4 || !/^[A-Za-z0-9+/]*={0,2}$/.test(value)) throw fail('Corrupt backup encoding.')
  const bytes = Buffer.from(value, 'base64')
  if (bytes.length > max || bytes.toString('base64') !== value) throw fail('Corrupt backup encoding.')
  return bytes
}

async function openArchive(path) {
  await noLinks(path)
  const info = await lstat(path)
  if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_ARCHIVE) throw fail('Invalid backup archive.')
  let envelope
  try { envelope = JSON.parse(await readFile(path, 'utf8')) } catch { throw fail('Corrupt backup archive.') }
  const { wrappedKey, nonce, tag, payload, ...metadata } = envelope
  if (metadata.schema !== 1 || metadata.kind !== 'funnel-backup' ||
      !/^[0-9a-f-]{36}$/.test(metadata.id ?? '') || !/^[0-9a-f]{64}$/.test(metadata.sourceId ?? '') || !Number.isFinite(Date.parse(metadata.createdAt)) ||
      !Number.isSafeInteger(metadata.files) || metadata.files < 1 || metadata.files > MAX_FILES ||
      !Number.isSafeInteger(metadata.totalBytes) || metadata.totalBytes < 1 || metadata.totalBytes > MAX_BYTES) throw fail('Invalid backup metadata.')
  const key = await unprotectLocalBytes(decode(wrappedKey, 16_384))
  let manifest
  try {
    const iv = decode(nonce, 12), authentication = decode(tag, 16)
    if (iv.length !== 12 || authentication.length !== 16) throw fail('Corrupt backup authentication.')
    const decipher = createDecipheriv('aes-256-gcm', key, iv, { authTagLength: 16 })
    decipher.setAAD(Buffer.from(JSON.stringify(metadata)))
    decipher.setAuthTag(authentication)
    const compressed = Buffer.concat([decipher.update(decode(payload, MAX_BYTES * 1.5)), decipher.final()])
    manifest = JSON.parse(gunzipSync(compressed, { maxOutputLength: MAX_BYTES * 1.5 + 16 * 1024 * 1024 }))
  } catch { throw fail('Backup integrity/authentication failed; archive is corrupt or modified.') }
  finally { key.fill(0) }
  if (manifest.schema !== 1 || !Array.isArray(manifest.files) || manifest.files.length !== metadata.files) throw fail('Corrupt backup manifest.')
  const names = new Set()
  let total = 0
  const files = manifest.files.map(file => {
    const name = safePath(file.path)
    const normalized = name.toLowerCase()
    if (names.has(normalized)) throw fail('Duplicate backup file path.')
    names.add(normalized)
    const bytes = decode(file.contentBase64, MAX_BYTES)
    total += bytes.length
    if (total > MAX_BYTES || file.bytes !== bytes.length || file.sha256 !== hash(bytes)) throw fail('Backup file integrity failed.')
    return { path: name, bytes }
  })
  for (const name of names) {
    const parts = name.split('/')
    while (parts.pop() && parts.length) if (names.has(parts.join('/'))) throw fail('Conflicting backup file paths.')
  }
  if (total !== metadata.totalBytes) throw fail('Backup total integrity failed.')
  return { metadata, files }
}

export async function verifyBackup(path) {
  return (await openArchive(resolve(path))).metadata
}

export async function restoreBackup(path, target, { signal } = {}) {
  const archive = await openArchive(resolve(path))
  const output = resolve(target)
  await noLinks(output, true)
  try { await lstat(output); throw fail('The restore destination already exists.') } catch (error) { if (error.code !== 'ENOENT') throw error }
  signal?.throwIfAborted()
  let staging = await mkdtemp(join(dirname(output), '.restore-'))
  try {
    for (const file of archive.files) {
      signal?.throwIfAborted()
      const destination = join(staging, ...file.path.split('/'))
      await mkdir(dirname(destination), { recursive: true })
      await writeFile(destination, file.bytes, { flag: 'wx' })
      if (hash(await readFile(destination)) !== hash(file.bytes)) throw fail('Restored file integrity failed.')
    }
    await writeFile(join(staging, '.funnel-restore.json'), JSON.stringify({ schema: 1, backupId: archive.metadata.id, restoredAt: new Date().toISOString(), files: archive.files.length }), { flag: 'wx' })
    signal?.throwIfAborted()
    await noLinks(output, true)
    try { await lstat(output); throw fail('The restore destination already exists.') } catch (error) { if (error.code !== 'ENOENT') throw error }
    // DPAPI limits this path to Windows, whose directory rename rejects an existing target.
    await rename(staging, output)
    staging = null
  } finally {
    if (staging) {
      await noLinks(staging)
      if (dirname(staging) !== dirname(output) || !staging.startsWith(join(dirname(output), '.restore-'))) throw fail('Invalid restore staging directory.')
      await rm(staging, { recursive: true, force: true })
    }
  }
  return { ...archive.metadata, target: output }
}

export async function createBackup({ projectRoot, destination, profilePath = 'profile.json', dataFile = 'data/tasks.json', traceRoot = 'traces', keep = 7, buildSha = null }) {
  if (!Number.isInteger(keep) || keep < 1 || keep > 90) throw fail('Backup retention keep must be from 1 to 90.')
  const root = resolve(projectRoot)
  const output = resolve(destination ?? join(root, 'data/backups'))
  await noLinks(root)
  await noLinks(output, true)
  const dataDirectory = dirname(resolve(root, dataFile))
  inside(root, dataDirectory)
  const profileFile = resolve(root, profilePath)
  inside(root, profileFile)
  await noLinks(profileFile)
  const profile = JSON.parse(await readFile(profileFile, 'utf8'))
  const sources = [resolve(root, '.env'), profileFile, resolve(root, 'private'), resolve(dirname(profileFile), 'private'), resolve(root, 'jobs'), resolve(root, traceRoot), dataDirectory]
  const references = [profile.values?.resume, ...(profile.resumes ?? []).flatMap(item => [item.path, item.sourcePath])].filter(value => value !== undefined && value !== null && value !== '')
  for (const reference of references) {
    if (typeof reference !== 'string') throw fail('Invalid declared attachment dependency.')
    const path = resolve(dirname(profileFile), reference)
    inside(root, path)
    await noLinks(path).catch(error => { if (error.code === 'ENOENT') throw fail('A declared attachment dependency is missing.'); throw error })
    if (!(await lstat(path)).isFile()) throw fail('A declared attachment dependency is not a file.')
    sources.push(path)
  }
  if (output === root || sources.some(source => source === output || !relative(output, source).startsWith('..') && !isAbsolute(relative(output, source)))) throw fail('The backup destination cannot contain or replace a source directory.')
  const files = []
  const seen = new Set()
  let totalBytes = 0
  const scan = async path => {
    if (path === output) return
    const name = inside(root, path)
    let info
    try { info = await lstat(path) } catch (error) { if (error.code === 'ENOENT') return; throw error }
    await noLinks(path)
    if (info.isDirectory()) {
      for (const entry of (await readdir(path)).sort()) {
        if (path === dataDirectory && (EXCLUDED_DATA.has(entry) || /\.(?:log|tmp)$/.test(entry) ||
            ['d1-live-baseline.json', 'g3-live-candidates.json'].includes(entry) || entry.startsWith('restore-check-'))) continue
        await scan(join(path, entry))
      }
    } else if (info.isFile() && !seen.has(name.toLowerCase())) {
      totalBytes += info.size
      if (files.length >= MAX_FILES || totalBytes > MAX_BYTES) throw fail('Backup exceeds the 256 MiB or 50,000 file limit.')
      const bytes = await readFile(path)
      const after = await lstat(path)
      if (info.size !== bytes.length || info.size !== after.size || info.mtimeMs !== after.mtimeMs) throw fail('A backup source changed; stop the app before snapshotting.')
      seen.add(name.toLowerCase())
      files.push({ path: name, bytes: bytes.length, sha256: hash(bytes), contentBase64: bytes.toString('base64') })
    } else if (!info.isFile()) throw fail('Unsupported backup source type.')
  }
  for (const source of sources) await scan(source)
  if (!files.length || !totalBytes) throw fail('No application data was found to back up.')
  await mkdir(output, { recursive: true })
  await noLinks(output)
  const sourceId = hash(Buffer.from((await realpath(root)).toLowerCase()))
  const metadata = { schema: 1, kind: 'funnel-backup', id: randomUUID(), sourceId, createdAt: new Date().toISOString(), buildSha, files: files.length, totalBytes }
  const key = randomBytes(32)
  const nonce = randomBytes(12)
  let envelope
  try {
    const wrappedKey = await protectLocalBytes(key)
    const cipher = createCipheriv('aes-256-gcm', key, nonce)
    cipher.setAAD(Buffer.from(JSON.stringify(metadata)))
    const payload = Buffer.concat([cipher.update(gzipSync(Buffer.from(JSON.stringify({ schema: 1, files })))), cipher.final()])
    envelope = { ...metadata, wrappedKey: wrappedKey.toString('base64'), nonce: nonce.toString('base64'), tag: cipher.getAuthTag().toString('base64'), payload: payload.toString('base64') }
  } finally { key.fill(0) }
  const name = `backup-${metadata.createdAt.replace(/[:.]/g, '-')}-${metadata.id}.funnelbak`
  const path = join(output, name)
  const temporary = path + '.tmp'
  try {
    await writeFile(temporary, JSON.stringify(envelope), { flag: 'wx' })
    await verifyBackup(temporary)
    await rename(temporary, path)
  } finally { await unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error }) }
  const owned = []
  for (const entry of await readdir(output)) {
    if (!archiveName.test(entry)) continue
    try {
      const summary = await verifyBackup(join(output, entry))
      if (summary.sourceId === sourceId && entry.endsWith(`-${summary.id}.funnelbak`)) owned.push({ name: entry, createdAt: summary.createdAt })
    } catch { /* Preserve unverified or foreign archives. */ }
  }
  owned.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.name.localeCompare(a.name))
  for (const entry of owned.slice(keep)) await unlink(join(output, entry.name))
  return { ...metadata, path }
}
