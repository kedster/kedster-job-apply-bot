import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { EventEmitter } from 'node:events'
import { defaultCheckLink, defaultDiscover } from './discovery.mjs'
import { copyPageText } from './page-inventory.mjs'
import { sameApplication } from './application-entry.mjs'
import { assertHttpUrl } from './tasks.mjs'

export const STAGES = ['Imported', 'In Review', 'Needs Information', 'Ready', 'Queued', 'In Progress', 'Submitted', 'Failed', 'Needs Review']
export const MAX_RUN = 1000
export const MAX_IMPORT_ROWS = 5000
export const LINK_STATUSES = ['valid', 'closed', 'broken', 'sign_in', 'unverified']

const BUSY = new Set(['Queued', 'In Progress'])
const LINK_REASONS = {
  closed: 'The posting is closed',
  broken: 'The link is broken',
  sign_in: 'The posting requires sign-in; open it yourself and add the details manually',
  unverified: 'The link could not be verified (this may be temporary); rerun validation'
}
const COLUMN_ALIASES = {
  url: ['url', 'joburl', 'jobpostingurl', 'postingurl', 'jobposting', 'link', 'joblink', 'applicationurl'],
  company: ['company', 'companyname', 'employer'],
  title: ['title', 'jobtitle', 'role', 'position'],
  location: ['location', 'joblocation'],
  notes: ['notes', 'note', 'comments']
}
const LIMITS = { company: 200, title: 200, location: 200, notes: 2000 }

const fail = (status, message, extra = {}) => Object.assign(new Error(message), { status, ...extra })

/** Parse RFC 4180 CSV into rows of cells. */
export function parseCsv(input) {
  const text = String(input).replace(/^\uFEFF/, '')
  const rows = []
  let row = []
  let cell = ''
  let quoted = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (quoted) {
      if (c !== '"') cell += c
      else if (text[i + 1] === '"') { cell += '"'; i++ } else quoted = false
    } else if (c === '"' && cell === '') quoted = true
    else if (c === ',') { row.push(cell); cell = '' }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++
      row.push(cell); cell = ''
      rows.push(row); row = []
    } else cell += c
  }
  if (quoted) throw new Error('The CSV has an unterminated quoted value.')
  if (cell !== '' || row.length) { row.push(cell); rows.push(row) }
  return rows
}

/** Parse a job CSV. Only a URL column is required. Row numbers match a spreadsheet (header is row 1). */
export function parseJobsCsv(text) {
  const rows = parseCsv(text)
  const headerAt = rows.findIndex((cells) => cells.some((cell) => cell.trim()))
  if (headerAt < 0) throw new Error('The CSV is empty.')
  const header = rows[headerAt].map((cell) => cell.toLowerCase().replace(/[^a-z0-9]/g, ''))
  const columns = Object.fromEntries(Object.entries(COLUMN_ALIASES).map(([name, aliases]) => [name, header.findIndex((h) => aliases.includes(h))]))
  if (columns.url < 0) throw new Error('The CSV needs a header row with a "url" column (job posting URL).')
  const records = []
  for (let i = headerAt + 1; i < rows.length; i++) {
    const cells = rows[i]
    if (!cells.some((cell) => cell.trim())) continue
    const record = { row: i + 1 }
    for (const name of Object.keys(COLUMN_ALIASES)) record[name] = columns[name] < 0 ? '' : (cells[columns[name]] ?? '').trim()
    records.push(record)
  }
  if (records.length > MAX_IMPORT_ROWS) throw new Error(`Import up to ${MAX_IMPORT_ROWS} rows at a time.`)
  return records
}

const TRACKING_PARAM = /^(utm_.*|gh_src|ref|fbclid|gclid|source|src)$/i
const DEDUPE_WINDOW_MS = 180 * 86_400_000

/** Stable key for duplicate detection. */
export function urlKey(value) {
  try {
    const url = new URL(value)
    for (const name of [...url.searchParams.keys()]) if (TRACKING_PARAM.test(name)) url.searchParams.delete(name)
    url.searchParams.sort()
    url.hash = ''
    const path = url.pathname.length > 1 ? url.pathname.replace(/\/+$/, '') : url.pathname
    return `${url.protocol}//${url.host.toLowerCase()}${path}${url.search}`
  } catch {
    return String(value).trim()
  }
}

async function mapLimit(items, limit, fn) {
  const results = new Array(items.length)
  let next = 0
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++
      results[index] = await fn(items[index], index)
    }
  }))
  return results
}

/** The saved answer for a discovered question, from the job, the profile, or reusable answers. */
export function resolveAnswer(job, question, profile, saved = {}) {
  const filled = (value) => typeof value === 'string' && value.trim() ? value : null
  if (job.resumeId && question.profileKey === 'resume') {
    const selected = filled(profile.values?.resume)
    return selected ? { value: selected, source: 'profile' } : null
  }
  const own = filled(job.answers?.[question.key])
  if (own) return { value: own, source: 'job' }
  const fromProfile = filled(profile.values?.[question.profileKey ?? question.key])
  if (fromProfile) return { value: fromProfile, source: 'profile' }
  const reusable = filled(saved[question.key])
  return reusable ? { value: reusable, source: 'saved' } : null
}

/** Required questions that the profile, résumé, and saved answers cannot answer. */
export function missingInfo(job, profile, saved = {}) {
  return (job.discovery?.questions ?? [])
    .filter((question) => question.required && !resolveAnswer(job, question, profile, saved))
    .map(({ key, label, type, profileKey }) => ({ key, label, type, standard: Boolean(profileKey) }))
}

function resumeVariants(profile) {
  const variants = profile.resumes ?? []
  if (!Array.isArray(variants) || variants.length > 50) throw new Error('Profile resumes must be an array of up to 50 entries.')
  const ids = new Set()
  for (const item of variants) {
    if (!item || typeof item !== 'object' ||
        typeof item.id !== 'string' || !/^[a-z0-9_-]{1,80}$/i.test(item.id) ||
        typeof item.label !== 'string' || !item.label.trim() || item.label.length > 100 ||
        typeof item.path !== 'string' || !item.path.trim() || item.path.length > 5000 ||
        (item.titleKeywords !== undefined && (!Array.isArray(item.titleKeywords) ||
          item.titleKeywords.length > 20 || item.titleKeywords.some((word) => typeof word !== 'string' || !word.trim() || word.length > 100))) ||
        ids.has(item.id)) {
      throw new Error('Each profile resume needs a unique id, label, path, and optional titleKeywords.')
    }
    ids.add(item.id)
  }
  return variants
}

/**
 * Parse a CSV and report, per row, validation problems, duplicates (within the CSV and
 * against existing jobs), and the link check result. Rows are importable when they have no
 * problems, are not duplicates, and the posting is not closed or broken.
 */
export async function previewCsv(text, { existing = new Map(), checkLink, validate = true, concurrency = 8 } = {}) {
  const records = parseJobsCsv(text)
  const firstSeen = new Map()
  const rows = records.map((record) => {
    const errors = []
    let url = ''
    if (!record.url) errors.push('Missing job posting URL.')
    else {
      try { url = assertHttpUrl(record.url) } catch (error) { errors.push(error.message) }
    }
    for (const [name, max] of Object.entries(LIMITS)) if (record[name].length > max) errors.push(`${name} is longer than ${max} characters.`)
    const row = { ...record, url: url || record.url, errors, duplicate: null, link: null, importable: false }
    if (url) {
      const key = urlKey(url)
      if (firstSeen.has(key)) row.duplicate = { of: 'csv', row: firstSeen.get(key) }
      else {
        firstSeen.set(key, record.row)
        const match = existing.get(key)
        if (match) row.duplicate = { of: 'existing', id: match.id, source: match.source }
      }
    }
    return row
  })
  const checkable = rows.filter((row) => !row.errors.length && !row.duplicate)
  if (validate) await mapLimit(checkable, concurrency, async (row) => { row.link = await checkLink(row.url) })
  for (const row of checkable) row.importable = !['closed', 'broken'].includes(row.link?.status)
  const count = (fn) => rows.filter(fn).length
  return {
    rows,
    summary: {
      total: rows.length,
      importable: count((row) => row.importable),
      invalid: count((row) => row.errors.length),
      duplicates: count((row) => row.duplicate),
      closed: count((row) => row.link?.status === 'closed'),
      broken: count((row) => row.link?.status === 'broken'),
      signIn: count((row) => row.link?.status === 'sign_in'),
      unverified: count((row) => row.link?.status === 'unverified')
    }
  }
}

/**
 * Job funnel: imported postings move through review, applicant-information checks, and a
 * queued run. Submission reuses the TaskStore and Runner, so funnel jobs follow the same
 * path (and the same approval gate) as tasks added individually.
 */
export class Funnel extends EventEmitter {
  constructor({ file, tasks, profilePath = 'profile.json', checkLink = defaultCheckLink, discover = defaultDiscover, browserReview, start = () => {}, stop = async () => {}, concurrency = 4 } = {}) {
    super()
    Object.assign(this, { file, tasks, profilePath, checkLink, discover, browserReview, start, stop, concurrency })
    this.jobs = []
    this.answers = {}
    this.inflight = new Set()
    this.linkCache = new Map()
    this.dirty = false
    this.flushing = null
    tasks.on('change', (task) => { if (!task.removed && this.#sync(task)) this.save().catch(() => {}) })
  }

  async load() {
    if (!this.file) return
    try {
      const data = JSON.parse(await readFile(this.file, 'utf8'))
      this.jobs = data.jobs ?? []
      this.answers = data.answers ?? {}
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
    for (const job of this.jobs) {
      if (job.stage === 'In Review') Object.assign(job, { stage: 'Imported', reason: 'Review was interrupted; rerun validation.' })
    }
    this.syncAll()
  }

  /** Reconcile funnel stages with task state, e.g. after a restart. */
  syncAll() {
    let changed = false
    for (const job of this.jobs) {
      const task = job.taskId && this.tasks.list().find((candidate) => candidate.id === job.taskId)
      if (task) changed = this.#sync(task) || changed
    }
    return changed ? this.save() : Promise.resolve()
  }

  save() {
    if (!this.file) return Promise.resolve()
    this.dirty = true
    this.flushing ??= this.#flush()
    return this.flushing
  }

  async #flush() {
    try {
      while (this.dirty) {
        this.dirty = false
        await mkdir(dirname(this.file), { recursive: true })
        const temp = `${this.file}.tmp`
        await writeFile(temp, JSON.stringify({ schema: 1, jobs: this.jobs, answers: this.answers }, null, 2))
        await rename(temp, this.file)
      }
    } finally {
      this.flushing = null
    }
  }

  /** Resolve when background reviews finish (used by tests and shutdown). */
  async settled() {
    while (this.inflight.size) await Promise.allSettled([...this.inflight])
    await this.save()
  }

  list() { return this.jobs }

  get(id) {
    const job = this.jobs.find((candidate) => candidate.id === id)
    if (!job) throw fail(404, 'Job not found.')
    return job
  }

  counts() {
    const counts = Object.fromEntries(STAGES.map((stage) => [stage, 0]))
    for (const job of this.jobs) counts[job.stage]++
    return { total: this.jobs.length, stages: counts }
  }

  #set(job, stage, reason = null, extra = {}) {
    Object.assign(job, extra, { stage, reason, updatedAt: new Date().toISOString() })
    this.emit('change', job)
    return this.save()
  }

  #schedule(promise) {
    const tracked = promise.catch(() => {}).finally(() => this.inflight.delete(tracked))
    this.inflight.add(tracked)
  }

  #existingKeys(excludeId) {
    const keys = new Map()
    const linked = new Set(this.jobs.map((job) => job.taskId))
    const since = Date.now() - DEDUPE_WINDOW_MS
    const recent = (record) => {
      const created = Date.parse(record.createdAt)
      return !Number.isFinite(created) || created >= since
    }
    for (const task of this.tasks.list()) {
      if (!linked.has(task.id) && recent(task)) keys.set(urlKey(task.url), { id: task.id, source: 'task' })
    }
    for (const job of this.jobs) {
      if (job.id !== excludeId && recent(job)) keys.set(urlKey(job.url), { id: job.id, source: 'funnel' })
    }
    return keys
  }

  async #check(url, fresh) {
    const cached = this.linkCache.get(url)
    if (!fresh && cached && Date.now() - cached.at < 300_000) return cached.result
    const result = await this.checkLink(url)
    this.linkCache.set(url, { result, at: Date.now() })
    return result
  }

  async #profile() {
    try {
      return JSON.parse(await readFile(this.profilePath, 'utf8'))
    } catch (error) {
      if (error.code === 'ENOENT') return { values: {} }
      throw new Error(`Could not read the profile: ${error.message}`)
    }
  }

  #profileForJob(job, profile) {
    if (!job.resumeId) return profile
    const variant = resumeVariants(profile).find((item) => item.id === job.resumeId)
    if (!variant) throw new Error('The selected resume is no longer in the profile. Choose another resume.')
    return { ...profile, values: { ...profile.values, resume: variant.path } }
  }

  async #fileExists(path) {
    try {
      return (await stat(resolve(dirname(this.profilePath), path))).isFile()
    } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false
      throw new Error(`Could not check the attachment: ${error.message}`)
    }
  }

  async resumeOptions() {
    const profile = await this.#profile()
    return Promise.all(resumeVariants(profile).map(async (item) => ({
      id: item.id, label: item.label, titleKeywords: item.titleKeywords ?? [],
      available: await this.#fileExists(item.path)
    })))
  }

  async #missing(job, profile) {
    const missing = missingInfo(job, profile, this.answers)
    for (const question of job.discovery.questions) {
      if (!question.required || question.type !== 'file') continue
      const answer = resolveAnswer(job, question, profile, this.answers)
      if (answer && !await this.#fileExists(answer.value)) {
        missing.push({ key: question.key, label: `${question.label} (file not found)`, type: question.type, standard: Boolean(question.profileKey) })
      }
    }
    return missing
  }

  #clean(input, requireUrl) {
    const out = {}
    if (requireUrl || input.url !== undefined) out.url = assertHttpUrl(input.url)
    for (const [name, max] of [...Object.entries(LIMITS), ['successSelector', 500]]) {
      if (input[name] === undefined) continue
      if (typeof input[name] !== 'string' || input[name].length > max) throw new Error(`${name} must be text up to ${max} characters.`)
      out[name] = input[name].trim()
    }
    return out
  }

  /** Add one job. Reviews it in the background unless review is false. */
  async create(input = {}, { review = true, link = null } = {}) {
    const fields = this.#clean(input, true)
    const source = input.source ?? 'url'
    if (!['url', 'bookmark', 'csv', 'collector', 'email', 'linkedin'].includes(source)) throw fail(400, 'Unsupported job source.')
    const key = urlKey(fields.url)
    if (this.#existingKeys().has(key)) throw fail(409, 'This posting is already in the funnel or task list.')
    const prior = this.jobs.findLast((job) => urlKey(job.url) === key)
    const now = new Date().toISOString()
    const job = {
      schema: 1, id: randomUUID(), source, external_ids: [], prior_job_id: prior?.id ?? null, files_used: [],
      dedupe: { schema: 1, key, windowDays: 180 },
      company: '', title: '', location: '', notes: '', successSelector: '', ...fields,
      stage: 'Imported', reason: null, link, discovery: null, answers: {}, missing: [],
      taskId: null, attempted: false, createdAt: now, updatedAt: now
    }
    this.jobs.push(job)
    this.emit('change', job)
    await this.save()
    if (review) this.#schedule(this.review(job.id, { fresh: false }))
    return job
  }

  async recordFile(id, file) {
    const job = this.get(id)
    job.files_used ??= []
    job.files_used.push({ schema: 1, id: file.id, kind: file.kind, version: file.version })
    await this.save()
  }

  /** Preview a CSV without importing anything. */
  preview(csv, options = {}) {
    const { cachedOnly, ...previewOptions } = options
    return previewCsv(csv, {
      existing: this.#existingKeys(),
      checkLink: (url) => {
        if (!cachedOnly) return this.#check(url, false)
        const cached = this.linkCache.get(url)
        return cached && Date.now() - cached.at < 300_000 ? cached.result : null
      },
      concurrency: this.concurrency * 2,
      ...previewOptions
    })
  }

  /** Import every valid row (optionally only the listed row numbers); other rows are reported. */
  async importCsv(csv, { rows: only, source = 'csv' } = {}) {
    const { rows, summary } = await this.preview(csv, { cachedOnly: Boolean(this.browserReview) })
    const imported = []
    const skipped = []
    for (const row of rows) {
      let reason = null
      if (row.errors.length) reason = row.errors[0]
      else if (row.duplicate) reason = 'Duplicate posting.'
      else if (!row.importable) reason = `${LINK_REASONS[row.link?.status]}.`
      else if (only && !only.includes(row.row)) reason = 'Not selected.'
      if (reason) { skipped.push({ row: row.row, url: row.url, reason }); continue }
      try {
        const link = row.link && { ...row.link, checkedAt: new Date().toISOString() }
        imported.push(await this.create({ ...row, source }, { link }))
      } catch (error) {
        skipped.push({ row: row.row, url: row.url, reason: error.message })
      }
    }
    return { summary, imported: imported.length, jobs: imported, skipped }
  }

  async update(id, patch = {}) {
    const job = this.get(id)
    if (BUSY.has(job.stage)) throw fail(409, 'Stop the job before editing it.')
    const fields = this.#clean(patch, false)
    if (patch.resumeId !== undefined) {
      if (typeof patch.resumeId !== 'string' || patch.resumeId.length > 80) throw fail(400, 'resumeId must be a profile resume id or empty.')
      if (job.stage === 'Submitted' || job.attempted) throw fail(409, 'Resolve the application before changing its resume.')
      if (patch.resumeId && !resumeVariants(await this.#profile()).some((item) => item.id === patch.resumeId)) {
        throw fail(400, 'The selected resume is not in the profile.')
      }
      fields.resumeId = patch.resumeId
    }
    const urlChanged = fields.url !== undefined && urlKey(fields.url) !== urlKey(job.url)
    if (urlChanged) {
      if (job.stage === 'Submitted') throw fail(409, 'This application was already submitted.')
      if (job.attempted) throw fail(409, 'Submission may already have occurred. Resolve that before changing the URL.')
      if (this.#existingKeys(id).has(urlKey(fields.url))) throw fail(409, 'Another job already uses that URL.')
    }
    Object.assign(job, fields, { updatedAt: new Date().toISOString() })
    if (urlChanged) {
      if (job.taskId) await this.tasks.remove(job.taskId).catch(() => {})
      const key = urlKey(job.url)
      const prior = this.jobs.findLast((candidate) => candidate.id !== id && urlKey(candidate.url) === key)
      Object.assign(job, { taskId: null, discovery: null, link: null, missing: [], stage: 'Imported', reason: null,
        dedupe: { schema: 1, key, windowDays: 180 }, prior_job_id: prior?.id ?? null, external_ids: [], files_used: [] })
      this.emit('change', job)
      await this.save()
      this.#schedule(this.review(id, { fresh: true }))
    } else {
      this.emit('change', job)
      await this.save()
      if (fields.resumeId !== undefined) await this.recheck(id)
    }
    return job
  }

  async remove(id) {
    const job = this.get(id)
    if (BUSY.has(job.stage)) throw fail(409, 'Stop the job before deleting it.')
    if (job.taskId) await this.tasks.remove(job.taskId).catch(() => {})
    this.jobs = this.jobs.filter((candidate) => candidate !== job)
    this.emit('change', { id, removed: true })
    await this.save()
  }

  /** Rerun link validation and discovery. */
  async review(id, { fresh = true } = {}) {
    const job = this.get(id)
    if (BUSY.has(job.stage) || job.stage === 'Submitted') throw fail(409, `A ${job.stage.toLowerCase()} job cannot be reviewed.`)
    if (job.attempted) throw fail(409, 'Submission may already have occurred. Resolve that before reviewing.')
    const token = randomUUID()
    await this.#set(job, 'In Review', this.browserReview ? 'Opening the posting in Chrome.' : 'Checking the link and reading the posting.', { reviewToken: token })
    const current = () => this.jobs.includes(job) && job.reviewToken === token
    try {
      const browser = this.browserReview ? await this.browserReview(job.id, job.url) : null
      const result = browser?.browserLink ?? await this.#check(job.url, fresh)
      if (!current()) return job
      job.link = { status: result.status, detail: result.detail, checkedAt: new Date().toISOString() }
      if (result.status !== 'valid') {
        if (browser?.pages) job.reviewPages = browser.pages
        await this.#set(job, 'Needs Review', `${LINK_REASONS[result.status]}. ${result.detail}`)
        return job
      }
      const { browserLink: _browserLink, ...found } = browser ?? await this.discover(job.url)
      if (!current()) return job
      delete job.reviewPages
      job.discovery = found
      const linked = job.taskId && this.tasks.list().find((task) => task.id === job.taskId &&
        (task.url === job.url || sameApplication(task.url, found.applicationUrl)))
      if (linked && found.pages?.length) await this.tasks.update(linked.id, {}, found.pages.map(copyPageText))
      for (const name of ['company', 'title', 'location']) if (!job[name] && found[name] !== 'unknown') job[name] = found[name]
      await this.#evaluate(job)
    } catch (error) {
      if (current()) await this.#set(job, 'Needs Review', `Could not read the posting: ${error.message}`)
    }
    return job
  }

  reviewMany(ids) {
    if (!Array.isArray(ids)) throw fail(400, 'ids must be an array.')
    const jobs = ids.map((id) => this.get(id))
    for (const job of jobs) if (BUSY.has(job.stage) || job.stage === 'Submitted' || job.attempted) throw fail(409, `"${job.url}" cannot be reviewed while ${job.attempted ? 'submission is unresolved' : job.stage.toLowerCase()}.`)
    this.#schedule(mapLimit(jobs, this.concurrency, (job) => this.review(job.id).catch(() => {})))
    return jobs
  }

  async #evaluate(job) {
    const profile = this.#profileForJob(job, await this.#profile())
    job.missing = await this.#missing(job, profile)
    if (job.discovery.pages?.some((page) => page.truncated)) {
      return this.#set(job, 'Needs Review', 'The browser capture was incomplete. Check the application before running.')
    }
    if (!job.discovery.questions.length) {
      return this.#set(job, 'Needs Review', 'No application form was found at this URL. The posting may link to an external form.')
    }
    if (job.missing.length) {
      const n = job.missing.length
      return this.#set(job, 'Needs Information', `${n} required question${n === 1 ? ' is' : 's are'} unanswered.`)
    }
    return this.#set(job, 'Ready')
  }

  /** Recheck readiness against the profile and saved answers without refetching the posting. */
  async recheck(id) {
    const job = this.get(id)
    if (!job.discovery || BUSY.has(job.stage) || job.stage === 'Submitted' || job.attempted) return job
    if (!['Needs Information', 'Ready', 'Needs Review'].includes(job.stage)) return job
    if (job.link?.status && job.link.status !== 'valid') return job
    await this.#evaluate(job)
    return job
  }

  /** Save answers to missing questions; optionally keep them for other applications. */
  async answer(id, items) {
    const job = this.get(id)
    if (!Array.isArray(items) || !items.length) throw fail(400, 'Send answers as [{key, value, save?}].')
    if (!job.discovery || BUSY.has(job.stage) || job.stage === 'Submitted') throw fail(409, 'This job cannot take answers right now.')
    let reusable = false
    for (const { key, value, save } of items) {
      if (!job.discovery.questions.some((question) => question.key === key)) throw fail(400, `Unknown question: ${key}`)
      if (typeof value !== 'string' || value.length > 5000) throw fail(400, 'Answers must be text up to 5000 characters.')
      if (value.trim()) {
        job.answers[key] = value.trim()
        if (save) { this.answers[key] = value.trim(); reusable = true }
      } else delete job.answers[key]
    }
    await this.recheck(id)
    if (reusable) for (const other of this.jobs) if (other !== job) await this.recheck(other.id)
    return job
  }

  async answerValue(id, key) {
    const job = this.get(id)
    const profile = this.#profileForJob(job, await this.#profile())
    const question = job.discovery?.questions.find((entry) => entry.key === key) ?? { key }
    return resolveAnswer(job, question, profile, this.answers)
  }

  async #actions(job, profile) {
    const fields = []
    const values = {}
    for (const question of job.discovery.questions) {
      if (!question.selector || !['text', 'textarea', 'file'].includes(question.type)) continue
      const found = resolveAnswer(job, question, profile, this.answers)
      if (!found) continue
      let profileKey = question.profileKey ?? question.key
      if (job.resumeId && question.profileKey === 'resume') values.resume = found.value
      if (found.source !== 'profile') {
        profileKey = `answer:${question.key}`
        values[profileKey] = found.value
      }
      fields.push({ selector: question.selector, profileKey, kind: question.type === 'file' ? 'file' : 'text', optional: true })
    }
    const submit = { type: 'submit', ...(job.successSelector ? { successSelector: job.successSelector } : {}) }
    const applicationUrl = job.discovery.applicationUrl
    const open = applicationUrl && URL.canParse(applicationUrl) && new URL(applicationUrl).origin === new URL(this.#taskUrl(job)).origin
      ? { type: 'open', url: applicationUrl } : { type: 'open' }
    return [open, { type: 'fill', fields, ...(Object.keys(values).length ? { values } : {}) }, { type: 'screenshot' }, submit]
  }

  #taskUrl(job) {
    const applicationUrl = job.discovery?.applicationUrl
    return sameApplication(job.discovery?.applicationEntryUrl, applicationUrl) ? applicationUrl : job.url
  }

  /** Queue jobs through the shared TaskStore/Runner. All-or-nothing validation. */
  async #queue(jobs) {
    if (!jobs.length) throw fail(400, 'Select at least one job.')
    if (jobs.length > MAX_RUN) throw fail(400, `You can queue up to ${MAX_RUN.toLocaleString('en-US')} jobs per run; ${jobs.length.toLocaleString('en-US')} were selected.`)
    const profile = await this.#profile()
    const profiles = new Map(jobs.map((job) => [job.id, this.#profileForJob(job, profile)]))
    const blocked = []
    for (const job of jobs) {
      const missing = job.discovery ? await this.#missing(job, profiles.get(job.id)) : [{ label: 'Posting has not been reviewed' }]
      if (missing.length) blocked.push({ id: job.id, stage: job.stage, reason: `${missing.length} required answer(s) missing.` })
    }
    if (blocked.length) throw fail(409, `${blocked.length} selected job(s) are not ready.`, { blocked })

    const fresh = []
    const reused = []
    for (const job of jobs) {
      const task = job.taskId && this.tasks.list().find((candidate) => candidate.id === job.taskId)
      if (task) reused.push([job, task])
      else fresh.push(job)
    }
    const title = (job) => [job.company, job.title].filter(Boolean).join(' / ') || undefined
    const created = await this.tasks.createBatch(await Promise.all(fresh.map(async (job) => ({
      url: this.#taskUrl(job), title: title(job), actions: await this.#actions(job, profiles.get(job.id)), autoQueue: true
    }))), fresh.map((job) => job.discovery.pages?.map(copyPageText)))
    created.forEach((task, index) => { fresh[index].taskId = task.id })
    for (const [job, task] of reused) {
      Object.assign(task, { submitAttempted: false, confirmed: false })
      await this.tasks.update(task.id, { url: this.#taskUrl(job), actions: await this.#actions(job, profiles.get(job.id)) }, job.discovery.pages?.map(copyPageText))
      await this.tasks.enqueue(task.id)
    }
    for (const job of jobs) {
      job.attempted = false
      job.stage = 'Queued'; job.reason = null; job.updatedAt = new Date().toISOString()
      this.emit('change', job)
    }
    await this.save()
    this.start()
    return jobs
  }

  /** Queue up to MAX_RUN Ready jobs. */
  async run(ids) {
    if (!Array.isArray(ids)) throw fail(400, 'ids must be an array of job ids.')
    if (new Set(ids).size !== ids.length) throw fail(400, 'ids must not repeat.')
    if (ids.length > MAX_RUN) throw fail(400, `You can queue up to ${MAX_RUN.toLocaleString('en-US')} jobs per run; ${ids.length.toLocaleString('en-US')} were selected.`)
    const jobs = ids.map((id) => this.get(id))
    const blocked = jobs.filter((job) => job.stage !== 'Ready').map((job) => ({ id: job.id, stage: job.stage, reason: job.reason }))
    if (blocked.length) throw fail(409, `${blocked.length} selected job(s) are not Ready.`, { blocked })
    return this.#queue(jobs)
  }

  /** Requeue failed jobs. Jobs that may already be submitted need explicit confirmation. */
  async retry(ids, { confirmNotSubmitted = false } = {}) {
    if (!Array.isArray(ids) || new Set(ids).size !== ids.length) throw fail(400, 'ids must be an array of distinct job ids.')
    const jobs = ids.map((id) => this.get(id))
    const blocked = []
    for (const job of jobs) {
      if (job.stage === 'Submitted') blocked.push({ id: job.id, stage: job.stage, reason: 'Already submitted; it will not be submitted again.' })
      else if (job.stage === 'Failed' && !job.attempted) continue
      else if (job.stage === 'Needs Review' && job.taskId) {
        if (!confirmNotSubmitted) blocked.push({ id: job.id, stage: job.stage, reason: 'Check the employer confirmation, then mark it submitted or confirm it was not submitted.' })
      } else blocked.push({ id: job.id, stage: job.stage, reason: 'Only failed jobs can be retried.' })
    }
    if (blocked.length) throw fail(409, `${blocked.length} selected job(s) cannot be retried.`, { blocked })
    return this.#queue(jobs)
  }

  /** Settle a Needs Review job after checking the employer's confirmation yourself. */
  async resolve(id, outcome) {
    const job = this.get(id)
    if (job.stage !== 'Needs Review' || !job.taskId) throw fail(409, 'Only a job with an unresolved submission can be resolved.')
    const task = this.tasks.list().find((candidate) => candidate.id === job.taskId)
    if (outcome === 'submitted') {
      if (task) await this.tasks.setStatus(task, 'done', { confirmed: true, submitAttempted: true, attention: null, error: null })
      return this.#set(job, 'Submitted', 'Confirmed manually.', { attempted: true })
    }
    if (outcome !== 'not_submitted') throw fail(400, 'outcome must be "submitted" or "not_submitted".')
    if (task) { task.submitAttempted = false; await this.tasks.touch(task) }
    await this.#set(job, 'Failed', 'Marked as not submitted; safe to retry.', { attempted: false })
    return job
  }

  async stopJob(id) {
    const job = this.get(id)
    if (!BUSY.has(job.stage) || !job.taskId) throw fail(409, 'The job is not queued or running.')
    await this.stop(job.taskId)
    return job
  }

  /** Mirror task progress onto the funnel job. Returns true when the job changed. */
  #sync(task) {
    const job = this.jobs.find((candidate) => candidate.taskId === task.id)
    if (!job || job.stage === 'Submitted') return false
    if (task.submitAttempted) job.attempted = true
    let stage
    let reason = null
    switch (task.status) {
      case 'queued': stage = 'Queued'; break
      case 'running': stage = 'In Progress'; break
      case 'awaiting_approval': stage = 'In Progress'; reason = task.attention ?? 'Waiting for you to continue in Chrome.'; break
      case 'done':
        if (task.confirmed) stage = 'Submitted'
        else { stage = 'Needs Review'; reason = task.attention ?? (task.prepared
          ? 'Prepared for manual submission. Review and submit in Chrome.'
          : 'Check the outcome in Chrome before retrying.') }
        break
      case 'failed':
        if (job.attempted) { stage = 'Needs Review'; reason = `Submission may already have occurred. ${task.error ?? ''}`.trim() }
        else { stage = 'Failed'; reason = task.error ?? 'The run failed.' }
        break
      case 'cancelled':
        if (job.attempted) { stage = 'Needs Review'; reason = 'Stopped after submit was attempted. Check before retrying.' }
        else { stage = 'Ready'; reason = 'The run was stopped.' }
        break
      default: return false
    }
    if (job.stage === stage && job.reason === reason) return false
    Object.assign(job, { stage, reason, updatedAt: new Date().toISOString() })
    this.emit('change', job)
    return true
  }
}
