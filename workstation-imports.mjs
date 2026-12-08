import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { createKedsterReader } from './kedster-mcp.mjs'
import { searchPreferences } from './search.mjs'
import { assertHttpUrl } from './tasks.mjs'

const MINUTE = 60_000
const SOURCES = new Set(['kedster', 'greenhouse', 'board'])
const SESSION_MESSAGE = 'Start a search session before connecting to job sites.'
const KEDSTER_MESSAGE = 'Unable to read jobs from Kedster MCP. Check its connection, job-client token, and contract version.'

class ImportError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

function object(value, name) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ImportError(400, `${name} must be an object.`)
}

function endpoint(value) {
  try {
    if (typeof value !== 'string' || value.length > 2000) throw new Error()
    if (!value.trim()) return ''
    const url = new URL(assertHttpUrl(value.trim()))
    if (url.username || url.password || url.hash) throw new Error()
    return url.href
  } catch {
    throw new ImportError(400, 'Use an HTTPS Kedster MCP URL or an HTTP loopback URL, without embedded credentials or a fragment.')
  }
}

function token(value) {
  if (typeof value !== 'string' || value.length > 8192 || /[\x00-\x1f\x7f]/.test(value)) {
    throw new ImportError(400, 'Enter a valid Kedster job-client token.')
  }
  return value.trim()
}

function autoSettings(current, patch, now) {
  object(patch, 'Auto-import settings')
  const { enabled = current.enabled, source = current.source, intervalMinutes = current.intervalMinutes } = patch
  const auto = { ...current, enabled, source, intervalMinutes }
  if (typeof auto.enabled !== 'boolean') throw new ImportError(400, 'Auto-import enabled must be true or false.')
  if (!SOURCES.has(auto.source)) throw new ImportError(400, 'Select an auto-import source.')
  if (!Number.isSafeInteger(auto.intervalMinutes) || auto.intervalMinutes < 15 ||
      !Number.isFinite(new Date(now + auto.intervalMinutes * MINUTE).getTime())) {
    throw new ImportError(400, 'Enter an interval of at least 15 whole minutes.')
  }
  if (patch.greenhouse !== undefined) {
    object(patch.greenhouse, 'Greenhouse settings')
    try { auto.greenhouse = searchPreferences({ ...current.greenhouse, ...patch.greenhouse }) }
    catch (error) { throw new ImportError(400, error.message) }
  }
  if (patch.board !== undefined) {
    object(patch.board, 'Board settings')
    const { url = current.board.url, maxJobs = current.board.maxJobs } = patch.board
    if (!Number.isInteger(maxJobs) || maxJobs < 1 || maxJobs > 5000) throw new ImportError(400, 'Enter a board limit from 1 to 5000 jobs.')
    let boardUrl = ''
    try {
      if (typeof url !== 'string' || url.length > 4000) throw new Error()
      if (url.trim()) {
        boardUrl = assertHttpUrl(url.trim())
        const parsed = new URL(boardUrl)
        if (parsed.username || parsed.password) throw new Error()
      }
    } catch { throw new ImportError(400, 'Enter an HTTPS board URL or an HTTP loopback URL without embedded credentials.') }
    auto.board = { url: boardUrl, maxJobs }
  }
  if (auto.enabled) checkAutoSource(auto)
  return auto
}

function checkAutoSource(auto) {
  if (auto.source === 'greenhouse' && !auto.greenhouse.boards.length) throw new ImportError(400, 'Enter at least one Greenhouse board name.')
  if (auto.source === 'board' && !auto.board.url) throw new ImportError(400, 'Enter a board URL.')
}

function localSettings() {
  return {
    schema: 1,
    kedster: { endpoint: '', credential: null },
    auto: { enabled: false, source: 'kedster', intervalMinutes: 30, greenhouse: searchPreferences(), board: { url: '', maxJobs: 25 } },
    lastRun: null,
    nextRunAt: null
  }
}

export class WorkstationImports {
  #state = localSettings()
  #environment = {}
  #reader = null
  #timer = null
  #inFlight = null
  #tail = Promise.resolve()
  #scheduleRevision = 0
  #sessionRevision = 0
  #closed = false

  constructor({ file, kedsterMcp, available, search, collect, importKedster, importPostings,
    onChange = () => {}, now = Date.now, createReader = createKedsterReader }) {
    Object.assign(this, { file, available, search, collect, addKedster: importKedster, importPostings, onChange, now, createReader })
    try { this.#environment.endpoint = endpoint(kedsterMcp?.endpoint ?? '') } catch {}
    try { this.#environment.token = token(kedsterMcp?.token ?? '') } catch {}
  }

  static async open(options) {
    const service = new WorkstationImports(options)
    if (service.file) {
      try {
        const saved = JSON.parse(await readFile(service.file, 'utf8'))
        if (saved?.schema !== 1) throw new Error('Unsupported settings schema.')
        service.#state = saved
      } catch (error) {
        if (error.code !== 'ENOENT') throw new Error('Could not read the workstation import settings.')
      }
    }
    service.#reader = service.#getReader(service.#state.kedster)
    service.#schedule()
    return service
  }

  #effectiveEndpoint(kedster) { return kedster.endpoint || this.#environment.endpoint || '' }

  #getReader(kedster) {
    const url = this.#effectiveEndpoint(kedster)
    if (!url) return null
    const credential = kedster.credential?.endpoint === url ? kedster.credential.token : null
    const secret = credential || (url === this.#environment.endpoint && this.#environment.token)
    return secret ? this.createReader({ endpoint: url, token: secret }) : null
  }

  status() {
    const { kedster, auto, lastRun, nextRunAt } = this.#state
    const effective = this.#effectiveEndpoint(kedster)
    const shownEndpoint = effective ? new URL(effective) : null
    if (shownEndpoint) shownEndpoint.search = ''
    const configured = Boolean(this.#reader)
    return {
      kedster: { endpoint: shownEndpoint?.href ?? '', configured, tokenConfigured: configured },
      auto: { ...structuredClone(auto), running: Boolean(this.#inFlight),
        waitingForSession: auto.enabled && !this.available(), lastRun: structuredClone(lastRun), nextRunAt }
    }
  }

  #emit() { this.onChange(this.status()) }

  #queue(action) {
    const pending = this.#tail.then(action)
    this.#tail = pending.catch(() => {})
    return pending
  }

  async #save(state) {
    if (!this.file) return
    const temp = `${this.file}.${randomUUID()}.tmp`
    try {
      await mkdir(dirname(this.file), { recursive: true, mode: 0o700 })
      await writeFile(temp, JSON.stringify(state, null, 2), { flag: 'wx', mode: 0o600 })
      await rename(temp, this.file)
    } catch {
      await unlink(temp).catch(() => {})
      throw new ImportError(500, 'Could not save the workstation import settings.')
    }
  }

  configure(body) {
    return this.#queue(async () => {
      if (this.#closed) throw new ImportError(503, 'The workstation import service is closing.')
      object(body, 'Import settings')
      const now = this.now()
      const previous = this.#state
      const auto = body.auto === undefined ? previous.auto : autoSettings(previous.auto, body.auto, now)
      let kedster = previous.kedster
      let reader = this.#reader
      if (body.kedster !== undefined) {
        object(body.kedster, 'Kedster settings')
        const selected = body.kedster.endpoint === undefined ? kedster.endpoint : endpoint(body.kedster.endpoint)
        const effective = this.#effectiveEndpoint({ endpoint: selected })
        const replacement = body.kedster.token === undefined ? '' : token(body.kedster.token)
        if (replacement && !effective) throw new ImportError(400, 'Enter a Kedster MCP URL before saving its token.')
        const credential = replacement ? { endpoint: effective, token: replacement }
          : kedster.credential?.endpoint === effective ? kedster.credential : null
        kedster = { endpoint: selected, credential }
        reader = this.#getReader(kedster)
      }
      const reschedule = JSON.stringify(auto) !== JSON.stringify(previous.auto)
      const nextRunAt = !auto.enabled ? null : reschedule || !previous.nextRunAt
        ? new Date(now + auto.intervalMinutes * MINUTE).toISOString() : previous.nextRunAt
      const next = { ...previous, auto, kedster, nextRunAt }
      await this.#save(next)
      this.#state = next
      this.#reader = reader
      if (reschedule) this.#scheduleRevision++
      this.#schedule()
      this.#emit()
      return this.status()
    })
  }

  #requireSession(revision = this.#sessionRevision) {
    if (revision !== this.#sessionRevision || !this.available()) throw new ImportError(409, SESSION_MESSAGE)
    if (this.#closed) throw new ImportError(503, 'The workstation import service is closing.')
  }

  async #recent(reader) {
    if (!reader) throw new ImportError(503, 'Configure a Kedster MCP connection before importing.')
    try { return await reader.readRecentJobs() }
    catch { throw new ImportError(502, KEDSTER_MESSAGE) }
  }

  async previewKedster() {
    this.#requireSession()
    return { jobs: await this.#recent(this.#reader) }
  }

  async importKedster() {
    const revision = this.#sessionRevision
    const { jobs } = await this.previewKedster()
    this.#requireSession(revision)
    return this.addKedster(jobs)
  }

  async readPosting(id) {
    if (this.#closed || !this.available()) return undefined
    return this.#reader?.readPosting(id)
  }

  #schedule(runDue = false) {
    clearTimeout(this.#timer)
    this.#timer = null
    const { auto, nextRunAt } = this.#state
    if (this.#closed || this.#inFlight || !auto.enabled || !nextRunAt || !this.available()) return
    const delay = Date.parse(nextRunAt) - this.now()
    if (!Number.isFinite(delay)) return
    if (runDue && delay <= 0) {
      this.run().catch(() => {})
      return
    }
    this.#timer = setTimeout(() => this.#schedule(true), Math.min(Math.max(delay, 0), 2 ** 31 - 1))
    this.#timer.unref()
  }

  wake() {
    const running = Boolean(this.#inFlight)
    if (!this.available()) this.#sessionRevision++
    this.#schedule(true)
    if (running || !this.#inFlight) this.#emit()
  }

  run() {
    if (this.#inFlight) return this.#inFlight
    try { this.#requireSession() } catch (error) { return Promise.reject(error) }
    const { auto } = this.#state
    const reader = this.#reader
    const revision = this.#scheduleRevision
    const session = this.#sessionRevision
    this.#inFlight = Promise.resolve().then(() => this.#execute(auto, reader, revision, session)).finally(() => {
      this.#inFlight = null
      this.#schedule()
      this.#emit()
    })
    this.#schedule()
    this.#emit()
    return this.#inFlight
  }

  async #execute(auto, reader, revision, session) {
    const { source } = auto
    const startedAt = new Date(this.now()).toISOString()
    let outcome = {}
    let failure
    let failureMessage = 'Could not read the selected import source.'
    try {
      this.#requireSession(session)
      checkAutoSource(auto)
      let jobs
      let warning
      if (source === 'kedster') jobs = await this.#recent(reader)
      else if (source === 'board') {
        failureMessage = 'Could not collect jobs from the selected board. Check the board URL and Chrome session.'
        jobs = await this.collect(auto.board.url, auto.board.maxJobs,
          () => session === this.#sessionRevision && this.available() && !this.#closed)
      } else {
        failureMessage = 'Could not search the selected Greenhouse boards.'
        const result = await this.search(auto.greenhouse)
        const errors = result.errors?.length ?? 0
        if (errors >= auto.greenhouse.boards.length && !result.jobs.length) throw new ImportError(502, failureMessage)
        if (errors) warning = `Could not search ${errors} of ${auto.greenhouse.boards.length} Greenhouse boards.`
        jobs = result.jobs.map(({ url, title, location, board }) => ({ url, title, location, company: board }))
      }
      this.#requireSession(session)
      failureMessage = 'Could not import results into the funnel.'
      const result = jobs.length ? await (source === 'kedster' ? this.addKedster(jobs) : this.importPostings(jobs, source))
        : { imported: 0, skipped: 0 }
      outcome = { imported: result.imported, skipped: Array.isArray(result.skipped) ? result.skipped.length : result.skipped,
        ...(warning && { warning }) }
    } catch (error) {
      failure = error instanceof ImportError ? error : new ImportError(502, failureMessage)
      outcome = { error: failure.message }
    }
    const finished = this.now()
    const lastRun = { source, startedAt, finishedAt: new Date(finished).toISOString(), ...outcome }
    await this.#queue(async () => {
      const current = this.#state
      const nextRunAt = revision === this.#scheduleRevision && current.auto.enabled && failure?.status !== 409
        ? new Date(finished + current.auto.intervalMinutes * MINUTE).toISOString() : current.nextRunAt
      const next = { ...current, lastRun, nextRunAt }
      try { await this.#save(next) } finally { this.#state = next }
    })
    if (failure) throw failure
    return lastRun
  }

  async close() {
    this.#closed = true
    this.#schedule()
    await Promise.allSettled([this.#inFlight, this.#tail])
  }
}
