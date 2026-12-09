import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { STAGES, urlKey } from './funnel.mjs'
import { assertHttpUrl } from './tasks.mjs'
import { RECORD_SCHEMA, versionRecord, versionRecords } from './record-schema.mjs'

export const CONTRACT_SCHEMA = RECORD_SCHEMA
const LEASE_MS = 90_000
const fail = (status, message) => Object.assign(new Error(message), { status })
const record = (fields) => ({ schema: CONTRACT_SCHEMA, ...fields })
const sharedJob = job => record({ ...structuredClone(job), submitted_at: job.submittedAt ?? null })
const empty = () => record({ claims: [], notifications: [], flagReads: [], files: [] })
const MAX_FILE = 12 * 1024 * 1024
const FILE_KINDS = new Set(['resume', 'cover_letter', 'answer_draft', 'posting_text', 'posting_shot', 'submit_shot', 'resume_txt', 'attachment'])

async function readJson(path, fallback) {
  if (!path) return fallback
  try { return JSON.parse(await readFile(path, 'utf8')) } catch (error) {
    if (error.code === 'ENOENT') return fallback
    throw error
  }
}

function required(value, name, max = 200) {
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw fail(400, `Invalid ${name}.`)
  return value
}

function currentClaims(history, now) {
  const latest = new Map(history.map((claim) => [claim.tabId, claim]))
  return [...latest.values()].filter((claim) => claim.status === 'active' && claim.expiresAt > now)
}

export class WorkstationContract {
  constructor({ funnel, recorder, file, flagFile, now = Date.now, onFlagRead = () => {} } = {}) {
    Object.assign(this, { funnel, recorder, file, flagFile, now, tail: Promise.resolve(), data: null,
      blobDir: file ? join(dirname(file), 'contract-files') : null, blobs: new Map(), onFlagRead })
  }

  async #load() {
    if (this.data) return this.data
    const saved = await readJson(this.file, empty())
    const envelope = versionRecord(saved, 'workstation contract store')
    const data = { ...envelope }
    for (const key of ['claims', 'notifications', 'flagReads', 'files']) {
      const records = key === 'files' ? envelope.files ?? [] : envelope[key]
      data[key] = versionRecords(records, `workstation contract ${key}`)
    }
    if (envelope !== saved || Object.keys(data).some((key) => data[key] !== saved[key])) await this.#save(data)
    this.data = data
    return data
  }

  async #save(data) {
    if (!this.file) return
    await mkdir(dirname(this.file), { recursive: true })
    const tmp = this.file + '.tmp'
    await writeFile(tmp, JSON.stringify(data, null, 2))
    await rename(tmp, this.file)
  }

  #queue(operation) {
    const pending = this.tail.then(operation)
    this.tail = pending.catch(() => {})
    return pending
  }

  #write(change) {
    return this.#queue(async () => {
      const data = structuredClone(await this.#load())
      const result = change(data)
      await this.#save(data)
      this.data = data
      return structuredClone(result)
    })
  }

  snapshot() {
    return this.#queue(async () => structuredClone(await this.#load()))
  }

  async activeClaims() {
    return currentClaims((await this.snapshot()).claims, this.now()).map(({ token, ...claim }) => claim)
  }

  reapExpiredClaims() {
    this.reaping ??= this.#recoverExpiredClaims().finally(() => { this.reaping = null })
    return this.reaping
  }

  async #recoverExpiredClaims() {
    const latest = new Map((await this.snapshot()).claims.map((claim) => [claim.tabId, claim]))
    if (![...latest.values()].some((claim) => claim.recoveryPending || claim.status === 'active' && claim.expiresAt <= this.now())) return 0
    const pending = await this.#write((data) => {
      const latest = new Map(data.claims.map((claim) => [claim.tabId, claim]))
      for (const claim of latest.values()) {
        if (claim.status !== 'active' || claim.expiresAt > this.now()) continue
        data.claims.push({ ...claim, status: 'expired', recoveryPending: true, timestamp: new Date(this.now()).toISOString() })
      }
      return [...new Map(data.claims.map((claim) => [claim.tabId, claim])).values()]
        .filter((claim) => ['expired', 'review'].includes(claim.status) && claim.recoveryPending)
    })
    for (const claim of pending) {
      const job = this.funnel?.list().find((item) => item.id === claim.jobId)
      const task = this.funnel?.tasks.list().find((item) => item.id === (job?.taskId ?? claim.jobId))
      if (task && !task.confirmed) {
        await this.funnel.tasks.setStatus(task, 'operator_filled', {
          attention: claim.reviewReason ?? 'Writer claim expired. Review the original Chrome tab before continuing.',
          ...(claim.status === 'expired' && { claimExpiredAt: claim.timestamp })
        })
      }
      await this.#write((data) => {
        const entry = data.claims.findLast((item) => item.token === claim.token && ['expired', 'review'].includes(item.status))
        if (entry) entry.recoveryPending = false
      })
    }
    return pending.length
  }

  async #storeBlob(bytes) {
    const digest = createHash('sha256').update(bytes).digest('hex')
    if (this.blobDir) {
      await mkdir(this.blobDir, { recursive: true })
      const target = join(this.blobDir, digest)
      const temp = join(this.blobDir, `${digest}.${randomUUID()}.tmp`)
      try {
        await writeFile(temp, bytes, { flag: 'wx' })
        await rename(temp, target)
      } finally {
        await unlink(temp).catch((error) => { if (error.code !== 'ENOENT') throw error })
      }
    } else this.blobs.set(digest, bytes)
    return digest
  }

  #resolvedFile(files, id) {
    let file = files.find((item) => item.id === id)
    if (!file) throw fail(404, 'File not found.')
    const seen = new Set()
    while (file.reused_from) {
      if (seen.has(file.id)) throw fail(409, 'The file reuse chain contains a loop.')
      seen.add(file.id)
      file = files.find((item) => item.id === file.reused_from)
      if (!file) throw fail(409, 'The reused file is unavailable.')
    }
    return file
  }

  #traceOwner(id) {
    const job = this.funnel.list().find((item) => item.id === id)
    return this.funnel.tasks.list().find((task) => task.id === (job?.taskId ?? id)) ?? job ?? this.funnel.get(id)
  }

  async call(tool, input = {}, options = {}) {
    const timestamp = () => new Date(this.now()).toISOString()
    switch (tool) {
      case 'job.canonicalize':
        return record({ url: urlKey(assertHttpUrl(input.url)) })
      case 'job.create':
        if (input.submitted_at !== undefined || input.submittedAt !== undefined) throw fail(400, 'Submission history is read-only.')
        return sharedJob(await this.funnel.create(input, { review: options.review ?? false, link: options.link ?? null }))
      case 'job.get':
        return sharedJob(this.funnel.get(required(input.id, 'job id')))
      case 'job.list': {
        const { offset = 0, limit = 50, state, search = '' } = input
        if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100 ||
            state !== undefined && !STAGES.includes(state) || typeof search !== 'string' || search.length > 200) {
          throw fail(400, 'Use a valid state, search text, offset, and a page size from 1 to 100.')
        }
        const needle = search.trim().toLowerCase()
        const jobs = this.funnel.list().filter(job => (!state || job.stage === state) &&
          (!needle || [job.title, job.company, job.url].some(value => String(value ?? '').toLowerCase().includes(needle))))
        return record({ jobs: jobs.slice(offset, offset + limit).map(sharedJob), total: jobs.length, offset, limit,
          nextOffset: offset + limit < jobs.length ? offset + limit : null })
      }
      case 'job.update': {
        const id = required(input.id, 'job id')
        const patch = input.patch
        const allowed = new Set(['url', 'title', 'company', 'location', 'notes', 'sourceLabel', 'resumeId', 'successSelector'])
        if (!patch || typeof patch !== 'object' || Array.isArray(patch) || !Object.keys(patch).length ||
            Object.keys(patch).some(key => !allowed.has(key))) throw fail(400, 'Use editable job fields; state and submission history are managed separately.')
        return sharedJob(await this.funnel.update(id, patch))
      }
      case 'job.state': {
        const id = required(input.id, 'job id')
        if (input.submitted_at !== undefined || input.submittedAt !== undefined) throw fail(400, 'Submission history is read-only.')
        if (options.funnelDrive && input.state !== undefined) {
          if (input.state !== 'Queued') throw fail(400, 'The supported job transition is Queued.')
          const job = await this.funnel.queueDrive(id)
          return record({ id, state: job.stage, reason: job.reason, taskId: job.taskId, submitted_at: job.submittedAt ?? null })
        }
        const job = this.funnel.get(id)
        return record({ id: job.id, state: job.stage, reason: job.reason, submitted_at: job.submittedAt ?? null })
      }
      case 'file.put': {
        const jobId = required(input.jobId, 'job id')
        const kind = required(input.kind, 'file kind')
        if (!FILE_KINDS.has(kind)) throw fail(400, 'Unsupported file kind.')
        const reused = input.reused_from === undefined ? null : required(input.reused_from, 'reused file id')
        const provenance = { model: input.model ?? null, requestedModel: input.requestedModel ?? null, generatedAt: input.generatedAt ?? null }
        if ([provenance.model, provenance.requestedModel].some(value => value !== null && (typeof value !== 'string' || !value.trim() || value.length > 200)) ||
            provenance.generatedAt !== null && (typeof provenance.generatedAt !== 'string' || !Number.isFinite(Date.parse(provenance.generatedAt))) ||
            (provenance.model !== null || provenance.requestedModel !== null) && provenance.generatedAt === null ||
            reused && Object.values(provenance).some(value => value !== null)) throw fail(400, 'Use valid generated-file provenance; reuse keeps the original model and timestamp.')
        let posting
        if (kind === 'posting_text') {
          this.funnel.get(jobId)
          const sourceUrl = assertHttpUrl(input.sourceUrl)
          if (typeof input.capturedAt !== 'string' || !Number.isFinite(Date.parse(input.capturedAt))) throw fail(400, 'Use a valid posting capture timestamp.')
          if (reused) throw fail(400, 'Posting snapshots are versioned within their job, not reused across jobs.')
          posting = { sourceUrl, capturedAt: input.capturedAt, truncated: input.truncated === true }
        }
        let stored
        if (!reused) {
          const name = required(input.name, 'file name', 240)
          if (name !== basename(name) || /[/\\]/.test(name)) throw fail(400, 'Use a file name without a path.')
          const encoded = options.sourcePath ? null : required(input.contentBase64, 'file content', MAX_FILE * 2)
          if (encoded && !/^[\w+/]+={0,2}$/.test(encoded)) throw fail(400, 'File content must be base64.')
          const bytes = options.sourcePath ? await readFile(options.sourcePath) : Buffer.from(encoded, 'base64')
          if (!bytes.length || bytes.length > MAX_FILE) throw fail(400, 'Unsupported file size.')
          stored = { name, bytes: bytes.length, sha256: await this.#storeBlob(bytes) }
        }
        return this.#write((data) => {
          if (reused) {
            const original = this.#resolvedFile(data.files, reused)
            if (original.kind !== kind) throw fail(409, 'A reuse pointer must reference the same file kind.')
            stored = { name: original.name, bytes: original.bytes, sha256: original.sha256 }
            for (const key of Object.keys(provenance)) provenance[key] = original[key] ?? null
          }
          const previous = posting && data.files.filter(file => file.jobId === jobId && file.kind === kind)
          const latest = previous?.at(-1)
          if (latest && latest.sha256 === stored.sha256 && latest.sourceUrl === posting.sourceUrl && latest.truncated === posting.truncated) return latest
          const version = previous ? Math.max(0, ...previous.map(file => file.version)) + 1 : 1
          const file = record({ id: randomUUID(), jobId, kind, ...stored, ...posting, ...provenance, reused_from: reused, version, timestamp: timestamp() })
          data.files.push(file)
          return file
        })
      }
      case 'file.get': {
        const id = required(input.id, 'file id')
        const file = this.#resolvedFile((await this.snapshot()).files, id)
        if (!/^[0-9a-f]{64}$/.test(file.sha256)) throw fail(409, 'The stored file reference is invalid.')
        const bytes = this.blobDir ? await readFile(join(this.blobDir, file.sha256)) : this.blobs.get(file.sha256)
        if (!bytes) throw fail(404, 'File content is unavailable.')
        return record({ ...file, id, resolvedId: file.id, contentBase64: bytes.toString('base64') })
      }
      case 'file.list':
        return record({ files: (await this.snapshot()).files.filter((file) => file.jobId === input.jobId) })
      case 'answer.get': {
        const jobId = required(input.jobId, 'job id')
        const key = required(input.key, 'answer key')
        const answer = await this.funnel.answerValue(jobId, key)
        return record({ jobId, key, value: answer?.value ?? null, source: answer?.source ?? null })
      }
      case 'answer.put': {
        const jobId = required(input.jobId, 'job id')
        const key = required(input.key, 'answer key')
        if (input.save !== undefined && typeof input.save !== 'boolean') throw fail(400, 'save must be true or false.')
        await this.funnel.answer(jobId, [{ key, value: input.value, save: input.save === true }])
        const answer = await this.funnel.answerValue(jobId, key)
        return record({ jobId, key, value: answer?.value ?? null, source: answer?.source ?? null })
      }
      case 'trace.get': {
        if (!this.recorder) throw fail(409, 'Recording is unavailable.')
        const task = this.#traceOwner(required(input.jobId, 'job or task id'))
        return this.recorder.get(task, required(input.traceId, 'trace id'))
      }
      case 'trace.open': {
        if (!this.recorder) throw fail(409, 'Recording is unavailable.')
        const task = options.task ?? this.#traceOwner(required(input.jobId, 'job id'))
        if (this.recorder.current(task.id)?.active) throw fail(409, 'The application already has an open trace.')
        await this.recorder.start(task)
        return this.recorder.current(task.id)
      }
      case 'trace.append':
      case 'trace.close': {
        const id = this.#traceOwner(required(input.jobId, 'job or task id')).id
        const meta = this.recorder?.current(id)
        if (!meta?.active || meta.id !== required(input.traceId, 'trace id')) throw fail(409, 'This trace is not open.')
        if (tool === 'trace.append') {
          const event = await this.recorder.record(id, input, options.source)
          if (!event) throw fail(400, 'Unsupported trace event.')
          return event
        }
        if (!['complete', 'abandoned', 'blocked'].includes(input.outcome)) throw fail(400, 'Unsupported trace outcome.')
        await this.recorder.outcome(id, input.outcome, Boolean(options.active))
        return this.recorder.current(id)
      }
      case 'flag.get': {
        const host = required(input.host, 'host').toLowerCase()
        const name = required(input.name, 'flag')
        const flags = await readJson(this.flagFile, null)
        if (flags && flags.schema !== CONTRACT_SCHEMA) throw fail(409, 'Unsupported flags schema.')
        const hostFlags = flags && Object.hasOwn(flags.hosts ?? {}, host) ? flags.hosts[host] : null
        const value = Boolean(hostFlags && Object.hasOwn(hostFlags, name) && hostFlags[name] === true)
        const resolved = record({ host, name, value })
        await this.#write((data) => data.flagReads.push({ ...resolved, timestamp: timestamp() }))
        this.onFlagRead(resolved)
        return resolved
      }
      case 'claim.acquire': {
        const tabId = required(input.tabId, 'tab id')
        const jobId = required(input.jobId, 'job id')
        const host = required(input.host, 'host')
        const extension = input.writer === 'extension' && options.extensionClientId && options.clientTabId
        if (input.writer !== 'basic' && !extension) throw fail(403, 'The extension remains read-only until it passes the shared contract and is enabled.')
        const job = this.funnel?.list().find((item) => item.id === jobId)
        const task = this.funnel?.tasks.list().find((item) => item.id === (job?.taskId ?? jobId))
        return this.#write((data) => {
          if (task?.status === 'operator_filled' || task?.claimExpiredAt) throw fail(409, 'Review this job after its writer claim expired.')
          if (extension && (this.funnel?.get(jobId).stage !== 'Queued' || options.canAcquire?.() === false)) {
            throw fail(409, 'This job is no longer queued for an active search session.')
          }
          const active = currentClaims(data.claims, this.now())
          const unresolved = new Map(data.claims.map((claim) => [claim.tabId, claim]))
          if ([...unresolved.values()].some((claim) => (claim.jobId === jobId || claim.tabId === tabId) &&
            (claim.recoveryPending || claim.status === 'active' && claim.expiresAt <= this.now()))) {
            throw fail(409, 'The previous writer expired. Recover the claim and review this job first.')
          }
          if (active.some((claim) => claim.tabId === tabId)) throw fail(409, 'This tab already has a writer.')
          if (active.some((claim) => claim.jobId === jobId)) throw fail(409, 'This job already has a writer.')
          const claim = record({ tabId, jobId, host, writer: input.writer, token: randomUUID(), status: 'active',
            ...(extension && { extensionClientId: options.extensionClientId, clientTabId: options.clientTabId }),
            timestamp: timestamp(), expiresAt: this.now() + LEASE_MS })
          data.claims.push(claim)
          return claim
        })
      }
      case 'claim.renew': {
        const jobId = required(input.jobId, 'job id')
        const token = required(input.token, 'claim token')
        return this.#write((data) => {
          const lease = currentClaims(data.claims, this.now()).find((claim) => claim.jobId === jobId && claim.token === token)
          if (!lease) throw fail(409, 'The writer claim expired or belongs to another writer.')
          if (lease.extensionClientId !== options.extensionClientId || lease.clientTabId !== options.clientTabId ||
              input.tabId !== undefined && lease.tabId !== input.tabId) throw fail(409, 'The writer claim belongs to another client binding.')
          if (lease.extensionClientId && options.canAcquire?.() === false) throw fail(409, 'The search session has ended.')
          const renewed = { ...lease, timestamp: timestamp(), expiresAt: this.now() + LEASE_MS }
          data.claims.push(renewed)
          return renewed
        })
      }
      case 'claim.release': {
        const tabId = required(input.tabId, 'tab id')
        const token = required(input.token, 'claim token')
        return this.#write((data) => {
          const latest = data.claims.findLast((claim) => claim.tabId === tabId)
          if (latest?.status !== 'active' || latest.token !== token || latest.expiresAt <= this.now()) throw fail(409, 'The tab claim expired, is missing, or belongs to another writer.')
          if (latest.extensionClientId !== options.extensionClientId || latest.clientTabId !== options.clientTabId ||
              input.jobId !== undefined && latest.jobId !== input.jobId) throw fail(409, 'The writer claim belongs to another client binding.')
          const released = { ...latest, status: options.reviewReason ? 'review' : 'released', timestamp: timestamp(),
            ...(options.reviewReason && { recoveryPending: true, reviewReason: options.reviewReason }) }
          data.claims.push(released)
          return released
        })
      }
      case 'notify': {
        const jobId = required(input.jobId, 'job id')
        const kind = required(input.kind, 'notification kind')
        const message = required(input.message, 'notification message', 1500)
        const channel = input.channel ?? 'drawer'
        if (channel !== 'drawer') throw fail(400, 'Only local drawer notifications are enabled.')
        return this.#write((data) => {
          const notification = record({ id: randomUUID(), jobId, kind, message, channel, timestamp: timestamp() })
          data.notifications.push(notification)
          return notification
        })
      }
      default:
        throw fail(404, 'This contract tool has not been implemented.')
    }
  }
}
