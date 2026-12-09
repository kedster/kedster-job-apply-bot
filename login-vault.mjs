import { randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

export const loginError = (status, message) => Object.assign(new Error(message), { status })
const reference = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i

function dpapi(operation, input) {
  if (process.platform !== 'win32') throw loginError(503, 'The Windows credential vault is unavailable on this system.')
  return new Promise((resolve, reject) => {
    const script = `$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Security; ` +
      `$bytes=[Convert]::FromBase64String([Console]::In.ReadToEnd()); ` +
      `$result=[Security.Cryptography.ProtectedData]::${operation}($bytes,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser); ` +
      `[Console]::Out.Write([Convert]::ToBase64String($result))`
    const child = spawn('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script],
      { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'], timeout: 15_000 })
    const fail = () => reject(loginError(503, 'The Windows credential vault could not complete the request.'))
    let output = ''
    child.stdout.setEncoding('ascii').on('data', (chunk) => { output += chunk })
    child.once('error', fail)
    child.stdin.on('error', fail)
    child.once('close', (code) => code === 0 && output ? resolve(Buffer.from(output, 'base64')) : fail())
    child.stdin.end(input.toString('base64'))
  })
}

export const protectLocalBytes = bytes => dpapi('Protect', bytes)
export const unprotectLocalBytes = bytes => dpapi('Unprotect', bytes)

export class LoginVault {
  constructor(directory) { this.directory = directory }

  get available() { return Boolean(this.directory) && process.platform === 'win32' }

  async save(taskId, origin, { username, password }) {
    if (!this.available) throw loginError(503, 'The Windows credential vault is unavailable.')
    if (typeof username !== 'string' || !username.trim() || username.length > 320 || /[\x00-\x1F\x7F]/.test(username) ||
        typeof password !== 'string' || !password.trim() || password.length > 1024 || /[\r\n\x00]/.test(password)) {
      throw loginError(400, 'Enter a valid username and password.')
    }
    const ref = randomUUID()
    const plaintext = Buffer.from(JSON.stringify({ taskId, origin, username, password }))
    try {
      const ciphertext = await dpapi('Protect', plaintext)
      await mkdir(this.directory, { recursive: true })
      await writeFile(join(this.directory, ref), ciphertext.toString('base64'), { flag: 'wx' })
      return ref
    } finally { plaintext.fill(0) }
  }

  async read(ref, taskId, origin) {
    if (!this.available || !reference.test(ref ?? '')) return null
    const data = await readFile(join(this.directory, ref), 'ascii').catch((error) => {
      if (error.code === 'ENOENT') return null
      throw error
    })
    if (!data) return null
    const plaintext = await dpapi('Unprotect', Buffer.from(data, 'base64'))
    try {
      const saved = JSON.parse(plaintext)
      return saved.taskId === taskId && saved.origin === origin ? { username: saved.username, password: saved.password } : null
    } finally { plaintext.fill(0) }
  }

  async remove(ref) {
    if (!this.directory || !reference.test(ref ?? '')) return
    await unlink(join(this.directory, ref)).catch((error) => { if (error.code !== 'ENOENT') throw error })
  }
}
