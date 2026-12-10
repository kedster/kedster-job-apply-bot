import { createHash, randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { copyFile, lstat, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { constants } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'

const run = promisify(execFile)
const copied = ['kedster-coverletterai.mjs', 'kedster-job-apply.mjs']
const runtime = ['extension-runtime.mjs', 'extension-claims.mjs']
const files = [...copied, ...runtime, 'manifest.json', 'popup.html']
const digest = value => createHash('sha256').update(value).digest('hex')
const installed = managed => join(managed, 'extension')
const baseline = managed => join(managed, 'baseline')
const manifest = version => ({
  manifest_version: 3, name: 'Kedster Job Bot', version, description: 'Capture jobs and prepare drafts for review.',
  permissions: ['activeTab', 'scripting', 'storage', 'downloads', 'notifications', 'debugger'],
  host_permissions: ['http://127.0.0.1/*', 'http://localhost/*'],
  action: { default_popup: 'popup.html', default_title: 'Kedster Job Bot' }
})
const html = `<!doctype html>
<html lang="en"><meta charset="utf-8"><title>Kedster Job Bot</title>
<style>
body{font:14px system-ui;margin:12px;width:385px;color:#232b41}button{cursor:pointer;padding:6px 9px}input,textarea,select{max-width:100%;box-sizing:border-box}details{margin:10px 0}textarea{width:100%}.card-title{font-size:17px;font-weight:650}.btn-primary{background:#26315b;color:white}
</style>
<h1>Job Bot</h1>
<button id="selectElementBtn" type="button">Save highlighted description</button>
<div id="pasteModal"><label for="pasteTextarea">Or paste a description</label>
<textarea id="pasteTextarea" maxlength="24000"></textarea>
<button id="pasteConfirmBtn" type="button">Save pasted description</button></div>
<div id="messageContainer"></div>
<details id="appTrackerSidebar"><summary class="app-tracker-sidebar-header">Saved in Kedster</summary></details>
<script type="module" src="kedster-coverletterai.mjs"></script></html>
`
async function regular(path) {
  let stat
  try { stat = await lstat(path) } catch (error) { if (error.code === 'ENOENT') return null; throw error }
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Managed extension expects regular files.')
  return readFile(path)
}
async function plainDirectory(path, create = false) {
  if (create) await mkdir(path).catch(error => { if (error.code !== 'EEXIST') throw error })
  const stat = await lstat(path)
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Managed extension expects a real directory.')
}
async function atomic(path, value) {
  const temp = path + '.' + randomUUID()
  try { await writeFile(temp, value, { flag: 'wx' }); await rename(temp, path) }
  finally { await rm(temp, { force: true }).catch(() => {}) }
}
export async function stageCoverLetter({ source, managed }) {
  source = resolve(source)
  managed = resolve(managed)
  const legacy = JSON.parse((await regular(join(source, 'manifest.json')))?.toString('utf8').replace(/^\uFEFF/, '') ?? 'null')
  if (legacy?.manifest_version !== 3 || !/^\d+(?:\.\d+){0,3}$/.test(legacy.version)) throw new Error('Unrecognized CoverLetterAI manifest.')
  const bundle = new Map()
  for (const name of copied) {
    const contents = await regular(join(source, name))
    if (!contents || !contents.length) throw new Error('Missing source module: ' + name)
    const text = contents.toString('utf8')
    const expected = name === copied[0] ? './kedster-job-apply.mjs' : './extension-runtime.mjs'
    if (!text.includes(expected) || /(?:127\.0\.0\.1|localhost):3000\b/.test(text)) throw new Error('Unexpected or legacy extension module: ' + name)
    bundle.set(name, name === copied[0] ? Buffer.from(patchCoverLetterPopup(text)) : contents)
  }
  for (const name of runtime) bundle.set(name, await readFile(new URL('../' + name, import.meta.url)))
  bundle.set('manifest.json', Buffer.from(JSON.stringify(manifest(legacy.version), null, 2) + '\n'))
  bundle.set('popup.html', Buffer.from(html))
  await mkdir(managed)
  await mkdir(baseline(managed))
  await mkdir(installed(managed))
  for (const [name, contents] of bundle) {
    const path = join(baseline(managed), name)
    await writeFile(path, contents, { flag: 'wx' })
    if (name.endsWith('.mjs')) await run(process.execPath, ['--check', path], { windowsHide: true })
  }
  // This lock approves one local snapshot; recovery never fetches upstream or deploys code.
  await writeFile(join(managed, 'approved.json'), JSON.stringify({
    schema: 1, files: Object.fromEntries([...bundle].map(([name, contents]) => [name, digest(contents)]))
  }), { flag: 'wx' })
  return reconcileCoverLetter({ managed, repair: true, initial: true })
}
export async function reconcileCoverLetter({ managed, repair = false, initial = false }) {
  managed = resolve(managed)
  await plainDirectory(managed)
  const report = async (state, extra = {}) => {
    const result = { schema: 1, component: 'job-bot-coverletter', state, checkedAt: new Date().toISOString(), ...extra }
    await atomic(join(managed, 'health.json'), JSON.stringify(result))
    return result
  }
  let approved
  try {
    await plainDirectory(baseline(managed))
    approved = JSON.parse((await regular(join(managed, 'approved.json')))?.toString('utf8') ?? 'null')
    if (approved?.schema !== 1 || Object.keys(approved.files ?? {}).length !== files.length) return report('baseline_invalid')
    for (const name of files) {
      const bytes = await regular(join(baseline(managed), name))
      if (!bytes || digest(bytes) !== approved.files[name]) return report('baseline_invalid')
    }
  } catch { return report('baseline_invalid') }

  const missing = [], modified = []
  const dir = installed(managed)
  try { await plainDirectory(dir) } catch (error) {
    if (error.code !== 'ENOENT') return report('needs_review', { reason: 'invalid_install_directory' })
    if (!repair) return report('missing', { files: [...files] })
    await plainDirectory(dir, true)
  }
  for (const name of files) {
    try {
      const bytes = await regular(join(dir, name))
      if (!bytes) missing.push(name)
      else if (digest(bytes) !== approved.files[name]) modified.push(name)
    } catch { modified.push(name) }
  }
  if (modified.length) return report('needs_review', { files: modified })
  if (!missing.length) return report('ready')
  if (!repair) return report('missing', { files: missing })
  const restored = []
  for (const name of missing) {
    // Check bytes again before using them; exclusively create, never replace a live file.
    const bytes = await regular(join(baseline(managed), name))
    if (!bytes || digest(bytes) !== approved.files[name]) return report('baseline_invalid', { restored })
    const tmp = join(dir, '.' + randomUUID())
    try {
      await writeFile(tmp, bytes, { flag: 'wx' })
      await copyFile(tmp, join(dir, name), constants.COPYFILE_EXCL)
    } catch (error) {
      if (error.code === 'EEXIST') return report('needs_review', { files: [name], restored })
      throw error
    } finally { await rm(tmp, { force: true }).catch(() => {}) }
    restored.push(name)
  }
  return report(initial ? 'ready' : 'recovered', { restored })
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [action, managed, source] = process.argv.slice(2)
  if (!managed || !['stage','check','repair'].includes(action) || (action === 'stage' && !source)) {
    throw new Error('Usage: managed-coverletter.mjs stage <managed-path> <local-source>; check|repair <managed-path>')
  }
  const result = action === 'stage' ? await stageCoverLetter({ source, managed }) : await reconcileCoverLetter({ managed, repair: action === 'repair' })
  console.log(JSON.stringify(result))
  if (!['ready','recovered'].includes(result.state)) process.exitCode = 1
}
export function createCoverLetterMonitor({ managed, intervalMs = 30_000 } = {}) {
  let current = { state: managed ? 'checking' : 'unconfigured' }
  let pending
  const check = () => {
    if (!managed) return Promise.resolve(current)
    pending ??= reconcileCoverLetter({ managed, repair: true }).then(({ state, checkedAt }) => {
      const lastRecoveredAt = state === 'recovered' ? checkedAt : current.lastRecoveredAt
      current = { state, checkedAt, ...(lastRecoveredAt && { lastRecoveredAt }) }
      return current
    }).catch(() => {
      current = { ...current, state: 'unavailable', checkedAt: new Date().toISOString() }
      return current
    }).finally(() => { pending = undefined })
    return pending
  }
  const timer = managed ? setInterval(() => { void check() }, intervalMs) : undefined
  timer?.unref()
  return { status: () => ({ ...current }), check, close: () => clearInterval(timer) }
}
export function patchCoverLetterPopup(text) {
  const before = "if (result.status === 'unavailable') return draftStatus.textContent;"
  const lines = text.split(before)
  if (lines.length === 1) return text
  if (lines.length !== 2) throw new Error('Ambiguous draft reply handler in CoverLetterAI.')
  return lines.join("if (result.status === 'unavailable') return draftStatus.textContent;\n  if (result.status === 'failed') return result.message || 'Draft generation failed. Review the saved job and retry.';")
}
