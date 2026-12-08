import { createHash, randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'

const run = promisify(execFile)
const hash = data => createHash('sha256').update(data).digest('hex')
const root = fileURLToPath(new URL('../', import.meta.url))
const absent = async path => { try { return await readFile(path) } catch (error) { if (error.code === 'ENOENT') return null; throw error } }

function replaceOnce(source, before, after) {
  if (source.split(before).length !== 2) throw new Error('Unsupported extension signature; review this client version before migration.')
  return source.replace(before, after)
}

export async function migrateExtension({ source, backupRoot = resolve('data/extension-backups'), apply = false }) {
  source = resolve(source)
  const originals = new Map()
  for (const name of ['manifest.json', 'kedster-job-apply.mjs', 'kedster-coverletterai.mjs', 'extension-runtime.mjs', 'extension-claims.mjs']) {
    originals.set(name, await absent(join(source, name)))
  }
  for (const name of ['manifest.json', 'kedster-job-apply.mjs', 'kedster-coverletterai.mjs']) {
    if (!originals.get(name)) throw new Error('Missing installed client file: ' + name)
  }
  let core = originals.get('kedster-job-apply.mjs').toString('utf8')
  let popup = originals.get('kedster-coverletterai.mjs').toString('utf8')
  const newline = core.includes('\r\n') ? '\r\n' : '\n'
  const migrated = core.includes("from './extension-runtime.mjs'")
  if (!migrated) {
    const functions = core.match(/async function withTabClaim\(client, tab, job, action\) \{[\s\S]*?\r?\n\}/g)
    if (functions?.length !== 1) throw new Error('Unsupported claim function layout; review this client version.')
    core = `import { withSharedTabClaim } from './extension-runtime.mjs';${newline}` + core.replace(functions[0],
      `async function withTabClaim(client, tab, job, action) {${newline}  return withSharedTabClaim(client, tab, job, action);${newline}}`)
    core = replaceOnce(core, "{ mode = 'fill', target } = {})", "{ mode = 'fill', target, leaseToken } = {})")
    core = replaceOnce(core, 'fillMaterialField(expectedUrl, expiresAt, material)', 'fillMaterialField(expectedUrl, expiresAt, material, leaseToken)')
    const before = 'const active = () => location.href === expectedUrl && Date.now() < leaseEnd;'
    if (core.split(before).length !== 3) throw new Error('Unsupported writer guard layout; review this client version.')
    core = core.replaceAll(before, [
      'const active = () => {',
      '    const permit = globalThis.__workstationWriterPermit;',
      '    return location.href === expectedUrl && Number.isFinite(leaseEnd) && permit?.active &&',
      '      permit.token === leaseToken && Date.now() < permit.expiresAt;',
      '  };'
    ].join(newline))
    popup = replaceOnce(popup, 'args: [tab.url, claim.expires_at, answers, true]', 'args: [tab.url, claim.expires_at, answers, true, { leaseToken: claim.id }]')
    popup = replaceOnce(popup, 'args: [tab.url, claim.expires_at, stored]', 'args: [tab.url, claim.expires_at, stored, claim.id]')
  } else if (!core.includes('return withSharedTabClaim(client, tab, job, action)') ||
      core.split('permit.token === leaseToken').length !== 3 || !popup.includes('{ leaseToken: claim.id }') ||
      !popup.includes('stored, claim.id]')) throw new Error('Unsupported migrated client layout; review this version.')
  const manifest = JSON.parse(originals.get('manifest.json').toString('utf8'))
  if (manifest.manifest_version !== 3 || !Array.isArray(manifest.permissions)) throw new Error('Unsupported extension manifest version.')
  if (!manifest.permissions.includes('debugger')) manifest.permissions.push('debugger')
  const outputs = new Map([
    ['manifest.json', Buffer.from(JSON.stringify(manifest, null, 2) + '\n')],
    ['kedster-job-apply.mjs', Buffer.from(core)], ['kedster-coverletterai.mjs', Buffer.from(popup)]
  ])
  for (const name of ['extension-runtime.mjs', 'extension-claims.mjs']) {
    const original = originals.get(name)?.toString('utf8')
    const exported = name === 'extension-runtime.mjs' ? 'withSharedTabClaim' : 'createExtensionClaimClient'
    if (original && !original.includes(exported)) throw new Error('Refusing to overwrite an unrelated existing ' + name)
    outputs.set(name, await readFile(join(root, name)))
  }
  const changed = [...outputs.keys()].filter(name => !originals.get(name)?.equals(outputs.get(name)))
  const summary = { source, changed, applied: false }
  if (!apply || !changed.length) return summary
  const backup = join(resolve(backupRoot), new Date().toISOString().replace(/[:.]/g, '-') + '-' + randomUUID())
  await mkdir(join(backup, 'original'), { recursive: true })
  await mkdir(join(backup, 'staged'))
  for (const name of changed) {
    if (originals.get(name)) await writeFile(join(backup, 'original', name), originals.get(name))
    await writeFile(join(backup, 'staged', name), outputs.get(name))
    if (name.endsWith('.mjs')) await run(process.execPath, ['--check', join(backup, 'staged', name)], { windowsHide: true })
  }
  await writeFile(join(backup, 'migration.json'), JSON.stringify({ source, files: changed.map(name => ({ name,
    before: originals.get(name) ? hash(originals.get(name)) : null, after: hash(outputs.get(name)) })) }, null, 2))
  const written = []
  try {
    for (const name of changed) {
      const current = await absent(join(source, name))
      if ((current ? hash(current) : null) !== (originals.get(name) ? hash(originals.get(name)) : null)) {
        throw new Error('The installed file changed during migration: ' + name)
      }
      const temporary = join(source, '.' + basename(name) + '.' + randomUUID() + '.tmp')
      try { await writeFile(temporary, outputs.get(name)); await rename(temporary, join(source, name)) }
      finally { await rm(temporary, { force: true }).catch(() => {}) }
      written.push(name)
    }
  } catch (error) {
    for (const name of written.reverse()) {
      const current = await absent(join(source, name))
      if (!current?.equals(outputs.get(name))) continue
      if (originals.get(name)) await writeFile(join(source, name), originals.get(name))
      else await rm(join(source, name), { force: true })
    }
    throw error
  }
  return { ...summary, backup, applied: true }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const args = process.argv.slice(2)
  const source = args[args.indexOf('--source') + 1]
  if (!args.includes('--source') || !source) throw new Error('Use --source <installed extension folder>; add --apply after reviewing the dry run.')
  console.log(JSON.stringify(await migrateExtension({ source, apply: args.includes('--apply') }), null, 2))
}
