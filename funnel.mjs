import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { EventEmitter } from 'node:events'
import { isIP } from 'node:net'
import { defaultCheckLink, defaultDiscover, standardProfileKey } from './discovery.mjs'
import { applicantQuestion, answerFromApplicantFacts, answerReuse, readApplicantFacts } from './applicant-context.mjs'
import { copyPageText } from './page-inventory.mjs'
import { identifyApplication, sameApplication } from './application-entry.mjs'
import { assertHttpUrl } from './tasks.mjs'
import { RECORD_SCHEMA, versionRecord } from './record-schema.mjs'
import { canDraftQuestion, generationContext, visiblePageText } from './generation-context.mjs'
import { ResumeLibrary, resumeVariants } from './resume-library.mjs'
import { importProspectCompany } from './prospectai.mjs'
import { reviewOnlyQuestion } from './browser-fields.mjs'
import { sensitiveCategory } from './upstream/sensitive-questions.mjs'

export const STAGES = ['Imported', 'In Review', 'Needs Information', 'Ready', 'Queued', 'In Progress', 'Submitted', 'Failed', 'Needs Review', 'Needs Human', 'Needs Account', 'Held', 'Blocked', 'Duplicate']
export const MAX_RUN = 1000
export const MAX_IMPORT_ROWS = 5000
export const LINK_STATUSES = ['valid', 'closed', 'broken', 'sign_in', 'unverified']

const BUSY = new Set(['Queued', 'In Progress', 'Needs Human', 'Needs Account', 'Held'])
const DRIVE_HOLD_REASON = 'This application host is on hold. Clear the hold before choosing Drive.'
const LINK_REASONS = {
  closed: 'The posting is closed',
  broken: 'The link is broken',
  sign_in: 'The posting requires sign-in or an applicant account',
  unverified: 'The link could not be verified (this may be temporary); rerun validation'
}
const COLUMN_ALIASES = {
  url: ['url', 'joburl', 'jobpostingurl', 'postingurl', 'jobposting', 'link', 'joblink', 'applicationurl'],
  company: ['company', 'companyname', 'employer'],
  title: ['title', 'jobtitle', 'role', 'position'],
  location: ['location', 'joblocation'],
  notes: ['notes', 'note', 'comments'],
  sourceLabel: ['source', 'sourcelabel']
}
const LIMITS = { company: 200, title: 200, location: 200, notes: 2000, sourceLabel: 200 }
const DISCOVERY_ATTEMPTS = 3
const PENDING_DISCOVERY = new Set(['queued', 'waiting'])
const BACKFILL_DISCOVERY = new Set(['Imported', 'Ready', 'Needs Information', 'Needs Review'])
const canDiscover = (job) => !BUSY.has(job.stage) && !['Submitted', 'Duplicate'].includes(job.stage) && !job.attempted
const discoveryWork = () => ({ schema: RECORD_SCHEMA, status: 'queued', attempts: 0, nextAt: null, missing: [] })
const pausedDiscovery = () => ({ status: 'unverified', detail: 'Search session ended. Start a session to continue discovery.', deferred: true, retryable: true })

function missingDiscovery(job) {
  const discovery = job.discovery
  const posting = job.posting ?? discovery
  const known = (value) => typeof value === 'string' && value.trim() && value.trim().toLowerCase() !== 'unknown'
  const missing = []
  if (!known(job.title) && !known(posting?.title)) missing.push('job title')
  if (!known(job.company) && !known(posting?.company)) missing.push('employer')
  if (!(posting?.description && !posting.descriptionTruncated) &&
      !(job.kedsterPosting?.description && !job.kedsterPosting.truncated) &&
      !(!posting?.description && !discovery?.pages?.[0]?.truncated && visiblePageText(discovery?.pages?.[0]))) {
    missing.push('full posting description')
  }
  if (job.link?.status !== 'valid' || !discovery?.questions?.length || discovery.pages?.some((page) => page.truncated)) {
    missing.push('application questions')
  }
  return missing
}

const fail = (status, message, extra = {}) => Object.assign(new Error(message), { status, ...extra })

function noteDiscovery(job, event, detail) {
  job.discoveryHistory = [...(job.discoveryHistory ?? []), { event, detail: String(detail).slice(0, 1000), at: new Date().toISOString() }].slice(-50)
}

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
const DEDUPE_WINDOW_DAYS = 180
const DEDUPE_WINDOW_MS = DEDUPE_WINDOW_DAYS * 86_400_000

/** Stable key for duplicate detection. */
export function urlKey(value) {
  try {
    const url = new URL(value)
    if (url.protocol === 'https:') {
      const linkedInId = linkedinPostingId(url.href)
      if (linkedInId) return `https://www.linkedin.com/jobs/view/${linkedInId}`
      if (['indeed.com', 'www.indeed.com'].includes(url.hostname) && /^\/viewjob\/?$/i.test(url.pathname)) {
        const id = url.searchParams.get('jk')
        if (/^[a-z0-9]{8,64}$/i.test(id ?? '')) return `https://www.indeed.com/viewjob?jk=${id.toLowerCase()}`
      }
      if (['dice.com', 'www.dice.com'].includes(url.hostname)) {
        const id = url.pathname.match(/^\/job-detail\/([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\/?$/i)?.[1]
        if (id) return `https://www.dice.com/job-detail/${id.toLowerCase()}`
      }
    }
    for (const name of [...url.searchParams.keys()]) if (TRACKING_PARAM.test(name)) url.searchParams.delete(name)
    url.searchParams.sort()
    url.hash = ''
    const path = url.pathname.length > 1 ? url.pathname.replace(/\/+$/, '') : url.pathname
    return `${url.protocol}//${url.host.toLowerCase()}${path}${url.search}`
  } catch {
    return String(value).trim()
  }
}

function linkedinPostingId(value) {
  if (typeof value !== 'string') return null
  try {
    const url = new URL(value)
    if (!['https:', 'http:'].includes(url.protocol) || !/(^|\.)linkedin\.com$/i.test(url.hostname)
        || url.username || url.password || !url.pathname.startsWith('/jobs/')) return null
    const id = url.pathname.match(/^\/jobs\/view\/(?:[^/]+-)?(\d{1,20})\/?$/)?.[1] ?? url.searchParams.get('currentJobId')
    return /^\d{1,20}$/.test(id ?? '') ? id : null
  } catch {
    return null
  }
}

function dedupeRecord(key) {
  return { schema: RECORD_SCHEMA, key, windowDays: DEDUPE_WINDOW_DAYS }
}

function migrateJob(job) {
  const versioned = versionRecord(job, 'funnel job', { source: null, prior_job_id: null, external_ids: [] })
  const dedupe = versionRecord(job.dedupe ?? {}, 'job dedupe record', dedupeRecord(urlKey(job.url)))
  const files = (job.files_used ?? []).map((file) => versionRecord(file, 'job file reference'))
  if (versioned === job && dedupe === job.dedupe && job.files_used && files.every((file, index) => file === job.files_used[index])) return job
  return { ...versioned, dedupe, files_used: files }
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
function careerAnswerKey(profile, question) {
  return canDraftQuestion(question) ? `resume:${profile.answerResumeId ?? 'default'}:${question.key}` : null
}

function reusableAnswer(job, question, profile, rule) {
  const reuse = answerReuse(job, question, rule)
  return reuse && profile.answerResumeId && canDraftQuestion(question)
    ? { key: careerAnswerKey(profile, question), label: 'Reuse this answer with this résumé' } : reuse
}

export function resolveAnswer(job, question, profile, saved = {}) {
  if (reviewOnlyQuestion(question.label)) return null
  const filled = (value) => typeof value === 'string' && value.trim() ? value : null
  if ((job.resumeId || profile.answerResumeId) && question.profileKey === 'resume') {
    const selected = filled(profile.values?.resume)
    return selected ? { value: selected, source: 'profile' } : null
  }
  const own = filled(job.answers?.[careerAnswerKey(profile, question)]) ?? filled(job.answers?.[question.key])
  if (own) return { value: own, source: 'job' }
  const rule = applicantQuestion(question)
  const profileKey = question.profileKey ?? standardProfileKey(question) ?? question.key
  const fromProfile = rule ? null : filled(profile.values?.[profileKey])
  if (fromProfile) return { value: fromProfile, source: 'profile' }
  const reuse = reusableAnswer(job, question, profile, rule)
  const reusable = reuse && Object.hasOwn(saved, reuse.key) && filled(saved[reuse.key])
  if (reusable) return { value: reusable, source: 'saved' }
  const derived = answerFromApplicantFacts(job, rule, profile.applicantFacts)
  return derived ? { value: derived, source: 'profile' } : null
}

function questionTarget(job, question) {
  if (['text', 'textarea', 'file'].includes(question.type)) return question.selector && { selector: question.selector, kind: question.type === 'file' ? 'file' : 'text' }
  if (!['select', 'combobox'].includes(question.type) || applicantQuestion(question) || sensitiveCategory(question.label)) return null
  if (question.selector) return { selector: question.selector, kind: question.type }
  // Older captures kept the live control in inventory but discarded its selector from the question.
  const inventory = job.discovery?.pages?.at(-1)
  const matches = inventory?.truncated ? [] : (inventory?.entries ?? []).filter((field) => field.kind === 'dropdown' && field.label === question.label &&
    !field.siteControl && !field.disabled && !field.readOnly && (['select', 'button'].includes(field.tag) || field.role === 'combobox' || field.type === 'custom:combobox'))
  if (matches.length !== 1) return null
  const [field] = matches
  const selector = /^[\w:.-]+$/.test(field.id ?? '') && !field.selector.includes(' >>>> ')
    ? `[id="${field.id}"]` : field.selector
  return { selector, kind: field.tag === 'select' ? 'select' : 'combobox' }
}

/** Required questions that the profile, résumé, and saved answers cannot answer. */
export function missingInfo(job, profile, saved = {}) {
  return (job.discovery?.questions ?? [])
    .filter((question) => question.required && !reviewOnlyQuestion(question.label) && !resolveAnswer(job, question, profile, saved))
    .map((question) => ({ key: question.key, label: question.label, type: question.type,
      standard: Boolean(question.profileKey ?? standardProfileKey(question)) }))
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
  #persistedFields = {}
  #discoveryRun = null
  #discoveryTimer = null
  #discoveryClosed = false
  #discoveryPaused = false

  constructor({ file, tasks, profilePath = 'profile.json', checkLink = defaultCheckLink, discover = defaultDiscover, browserReview, resumeBrowserReview, readKedsterPosting, start = () => {}, stop = async () => {}, concurrency = 4, discoveryRetryMs = 60_000, backfillDiscovery = false, discoveryPaused = false } = {}) {
    super()
    Object.assign(this, { file, tasks, profilePath, checkLink, discover, browserReview, resumeBrowserReview, readKedsterPosting, start, stop,
      concurrency, discoveryRetryMs, backfillDiscovery })
    this.jobs = []
    this.answers = {}
    this.linkCache = new Map()
    this.dirty = false
    this.flushing = null
    this.#discoveryPaused = discoveryPaused
    tasks.on('change', (task) => { if (!task.removed && this.#sync(task)) this.save().catch(() => {}) })
  }

  get profilePath() { return this.resumeLibrary.profilePath }
  set profilePath(path) { this.resumeLibrary = new ResumeLibrary(path) }

  async load() {
    if (!this.file) return
    let data
    try {
      data = JSON.parse(await readFile(this.file, 'utf8'))
    } catch (error) {
      if (error.code === 'ENOENT') return
      throw error
    }

    const { schema, jobs, answers, ...extra } = versionRecord(data, 'funnel store')
    const originalJobs = jobs ?? []
    const migrated = originalJobs.map(migrateJob)
    let changed = data.schema !== schema || jobs == null || answers == null || migrated.some((job, index) => job !== originalJobs[index])
    this.jobs = migrated
    this.answers = answers ?? {}
    this.#persistedFields = extra
    for (const job of migrated) {
      if (!canDiscover(job)) continue
      if (job.discoveryWork?.status !== 'paused' && (job.stage === 'In Review' || job.discoveryWork?.status === 'running')) {
        job.stage = 'Imported'
        job.reason = 'Discovery will resume after restart.'
        job.discoveryWork = { ...discoveryWork(), attempts: job.discoveryWork?.attempts ?? 0 }
        changed = true
      } else if (this.backfillDiscovery && BACKFILL_DISCOVERY.has(job.stage) && !job.discoveryWork && !job.taskId) {
        const missing = missingDiscovery(job)
        const reviewable = !job.link || job.link.status === 'valid' || job.link.retryable
        const status = !missing.length ? 'complete' : reviewable ? 'queued' : 'needs_review'
        job.discoveryWork = { ...discoveryWork(), status, missing }
        changed = true
      }
    }
    await Promise.all([this.syncAll(), changed ? this.save() : undefined])
    this.#kickDiscovery()
  }

  /** Reconcile funnel stages with task state, e.g. after a restart. */
  async syncAll() {
    let changed = false
    for (const job of this.jobs) {
      const task = job.taskId && this.tasks.list().find((candidate) => candidate.id === job.taskId)
      if (task && job.stage === 'Submitted' && job.manualConfirmation?.outcome === 'submitted' &&
          job.manualConfirmation.taskId === task.id && (!task.confirmed || task.manualResolution?.id !== job.manualConfirmation.id)) {
        await this.tasks.setStatus(task, 'done', { confirmed: true, submitAttempted: true, attention: null, error: null,
          manualResolution: structuredClone(job.manualConfirmation) })
        changed = true
      }
      const negative = job.manualResolutions?.at(-1)
      if (task && job.stage === 'Failed' && negative?.outcome === 'not_submitted' && negative.taskId === task.id &&
          negative.previousTask?.status === task.status && negative.previousTask.updatedAt === task.updatedAt &&
          JSON.stringify(negative.previousTask.actionIds) === JSON.stringify(task.actions.map(action => action.id))) {
        await this.tasks.setStatus(task, 'failed', { confirmed: false, submitAttempted: false, prepared: false,
          claimExpiredAt: null, attention: null, manualResolution: structuredClone(negative) })
        changed = true
      }
      if (task?.status === 'done' && !task.confirmed && !task.submitAttempted && job.link?.status === 'sign_in' && !job.attempted) {
        const reason = `${LINK_REASONS.sign_in}. ${job.link.detail}`
        if (job.reason !== reason || job.stage !== 'Needs Review') {
          Object.assign(job, { stage: 'Needs Review', reason })
          changed = true
        }
        continue
      }
      if (task?.status === 'failed' && !task.submitAttempted && !job.attempted && Array.isArray(job.manualAnswers) &&
          ['Needs Information', 'Ready', 'Needs Review'].includes(job.stage) && job.updatedAt >= task.updatedAt) continue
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
        await writeFile(temp, JSON.stringify({ ...this.#persistedFields, schema: RECORD_SCHEMA, jobs: this.jobs, answers: this.answers }, null, 2))
        await rename(temp, this.file)
      }
    } finally {
      this.flushing = null
    }
  }

  /** Wait for reviews that can run now. Future retries remain scheduled. */
  async settled() {
    while (this.#discoveryRun) await this.#discoveryRun
    await this.save()
  }

  async closeDiscovery() {
    this.#discoveryClosed = true
    clearTimeout(this.#discoveryTimer)
    await this.settled()
  }

  setDiscoveryPaused(paused) {
    this.#discoveryPaused = paused
    this.#kickDiscovery()
  }

  discoveryCooldown(origin) {
    return this.#persistedFields.discoveryCooldowns?.[origin] ?? 0
  }

  async deferDiscovery(origins, until) {
    const cooldowns = Object.fromEntries(Object.entries(this.#persistedFields.discoveryCooldowns ?? {}).filter(([, value]) => value > Date.now()))
    for (const origin of origins.filter(Boolean)) cooldowns[origin] = Math.max(cooldowns[origin] ?? 0, until)
    this.#persistedFields.discoveryCooldowns = cooldowns
    await this.save()
  }

  driveHolds() { return [...(this.#persistedFields.driveHolds ?? [])].sort() }

  async setDriveHold(host, held) {
    const normalized = typeof host === 'string' ? host.toLowerCase().trim() : ''
    const url = URL.parse(`https://${normalized}`)
    if (!url || url.hostname !== normalized || typeof held !== 'boolean') throw fail(400, 'Provide a valid host and hold state.')
    const holds = new Set(this.driveHolds())
    if (held) holds.add(normalized)
    else holds.delete(normalized)
    this.#persistedFields.driveHolds = [...holds]
    const tasks = new Map(this.tasks.list().map((task) => [task.id, task]))
    for (const job of this.jobs) {
      const task = tasks.get(job.taskId)
      if (task?.driveOnly && ['Queued', 'Held'].includes(job.stage)) this.#sync(task)
    }
    await this.save()
    return this.driveHolds()
  }

  driveHeld(url) { return this.#persistedFields.driveHolds?.includes(URL.parse(url)?.hostname) ?? false }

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
    const task = job.taskId && this.tasks.list().find(task => task.id === job.taskId)
    if (task?.status === 'operator_filled' && !task.confirmed) {
      stage = 'Needs Review'
      reason = task.attention ?? 'Review the original Chrome tab and resolve the application outcome.'
    }
    Object.assign(job, extra, { stage, reason, updatedAt: new Date().toISOString() })
    if (stage === 'Submitted') job.submittedAt ??= job.updatedAt
    this.emit('change', job)
    return this.save()
  }

  #nextDiscovery() {
    return this.jobs.reduce((next, job) => {
      const work = job.discoveryWork
      if (!canDiscover(job) || !PENDING_DISCOVERY.has(work?.status)) return next
      return !next || (work.nextAt ?? 0) < (next.discoveryWork.nextAt ?? 0) ? job : next
    }, null)
  }

  #kickDiscovery() {
    clearTimeout(this.#discoveryTimer)
    if (this.#discoveryClosed || this.#discoveryPaused || this.#discoveryRun) return
    const job = this.#nextDiscovery()
    if (!job) return
    const remaining = (job.discoveryWork.nextAt ?? 0) - Date.now()
    if (remaining > 0) {
      this.#discoveryTimer = setTimeout(() => this.#kickDiscovery(), Math.min(remaining, 2_147_483_647)).unref()
      return
    }
    this.#discoveryRun = this.#runDiscovery().finally(() => {
      this.#discoveryRun = null
      this.#kickDiscovery()
    })
  }

  async #runDiscovery() {
    while (!this.#discoveryClosed && !this.#discoveryPaused) {
      const job = this.#nextDiscovery()
      if (!job || job.discoveryWork.nextAt > Date.now()) return
      const work = job.discoveryWork
      work.status = 'running'
      ++work.attempts
      try {
        await this.save()
        if (this.#discoveryPaused) {
          if (job.discoveryWork === work) Object.assign(work, { status: 'queued', attempts: work.attempts - 1 })
          await this.save()
          return
        }
        await this.review(job.id)
        if (!this.jobs.includes(job) || job.discoveryWork !== work) continue
        const missing = missingDiscovery(job)
        const { status, retryable, retryAt, deferred } = job.link ?? {}
        if (deferred) --work.attempts
        if (deferred && this.#discoveryPaused) {
          Object.assign(work, { missing, status: 'queued', nextAt: null })
          await this.save()
          this.emit('change', job)
          return
        }
        const complete = !missing.length
        const retry = !complete && (retryable || status === 'valid') && work.attempts < DISCOVERY_ATTEMPTS
        Object.assign(work, { missing, status: complete ? 'complete' : retry ? 'waiting' : 'needs_review',
          nextAt: retry ? Math.max(retryAt ?? 0, Date.now() + this.discoveryRetryMs * Math.max(1, work.attempts)) : null })
        await this.save()
        this.emit('change', job)
      } catch (error) {
        if (job.discoveryWork === work) Object.assign(work, { status: 'waiting', nextAt: Date.now() + this.discoveryRetryMs })
        this.emit('discoveryError', error)
      }
    }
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
    if (this.#discoveryPaused) return pausedDiscovery()
    const origin = new URL(url).origin
    const retryAt = this.discoveryCooldown(origin)
    if (retryAt > Date.now()) return { status: 'unverified', detail: 'The site asked discovery to wait.', retryable: true, retryAt, deferred: true }
    const cached = this.linkCache.get(url)
    if (!fresh && cached && Date.now() - cached.at < 300_000) return cached.result
    const result = await this.checkLink(url)
    if (result.rateLimited && result.retryAt) await this.deferDiscovery([origin, result.limitedOrigin], result.retryAt)
    this.linkCache.set(url, { result, at: Date.now() })
    return result
  }

  async #profile() {
    const profile = await this.resumeLibrary.readProfile()
    return { ...profile, applicantFacts: await readApplicantFacts(this.profilePath, profile.values) }
  }

  #profileForJob(job, profile) {
    const variant = this.resumeLibrary.selection(profile, job.resumeId, job.title, job.notes)
    if (job.resumeId && !variant) throw new Error('The selected resume is no longer in the profile. Choose another resume.')
    return variant ? { ...profile, answerResumeId: variant.id, values: { ...profile.values, resume: variant.path } } : profile
  }

  async #fileExists(path) {
    try {
      return (await stat(resolve(dirname(this.profilePath), path))).isFile()
    } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false
      throw new Error(`Could not check the attachment: ${error.message}`)
    }
  }

  resumeOptions(title, notes) { return this.resumeLibrary.list(title, notes) }

  async saveResume(id, input) {
    const item = await this.resumeLibrary.change(id, input)
    await Promise.allSettled(this.jobs.filter((job) => job.discovery?.questions.some((question) => question.profileKey === 'resume') &&
      (!job.resumeId || job.resumeId === item.id)).map((job) => this.recheck(job.id)))
    return item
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
  async create(input = {}, { review = true, link = null, externalIds = [] } = {}) {
    const fields = this.#clean(input, true)
    const source = input.source ?? 'url'
    if (!['url', 'bookmark', 'csv', 'collector', 'email', 'linkedin'].includes(source)) throw fail(400, 'Unsupported job source.')
    const key = urlKey(fields.url)
    if (this.#existingKeys().has(key)) throw fail(409, 'This posting is already in the funnel or task list.')
    const prior = this.jobs.findLast((job) => urlKey(job.url) === key)
    const now = new Date().toISOString()
    const job = {
      schema: RECORD_SCHEMA, id: randomUUID(), source, external_ids: externalIds, prior_job_id: prior?.id ?? null, files_used: [],
      dedupe: dedupeRecord(key),
      company: '', title: '', location: '', notes: '', successSelector: '', ...fields,
      stage: 'Imported', reason: null, link, discovery: null, answers: {}, missing: [],
      ...(review ? { discoveryWork: discoveryWork() } : {}),
      taskId: null, attempted: false, createdAt: now, updatedAt: now
    }
    this.jobs.push(job)
    this.emit('change', job)
    await this.save()
    if (review) this.#kickDiscovery()
    return job
  }

  async importKedsterJobs(records) {
    let imported = 0
    for (const record of records) {
      if (record?.state !== 'captured' || typeof record.id !== 'string' || !record.id) continue
      const externalId = `kedster:${record.id}`
      if (this.jobs.some((job) => job.external_ids?.includes(externalId))) continue
      let url
      try { url = assertHttpUrl(record.url) } catch { continue }
      const label = (value) => typeof value === 'string' ? value.trim().slice(0, 200) : ''
      try {
        await this.create({ url, source: record.source === 'bookmark' ? 'bookmark' : 'url',
          title: label(record.title), company: label(record.company) }, { externalIds: [externalId] })
        imported++
      } catch (error) {
        if (error.status !== 409) throw error
      }
    }
    return { imported, skipped: records.length - imported }
  }

  async trackLinkedInApplied(postingIds, kedsterMatches) {
    const summary = { updated: 0, alreadyApplied: 0, busy: 0, unmatched: 0 }
    const exactPosting = (record, id) => [record.url, record.discovery?.applicationUrl, record.link?.finalUrl]
      .some((url) => linkedinPostingId(url) === id)
    for (const id of new Set(postingIds)) {
      const linked = kedsterMatches.filter((entry) => entry.posting_id === id).map((entry) => 'kedster:' + entry.job_id)
      const matches = this.jobs.filter((job) => exactPosting(job, id) || linked.some((key) => job.external_ids?.includes(key)))
      const standalone = this.tasks.list().filter((task) => exactPosting(task, id) && !this.jobs.some((job) => job.taskId === task.id))
      if (matches.length > 1 || standalone.length > 1) {
        summary.busy++
        continue
      }
      const [job] = matches
      const task = job?.taskId ? this.tasks.list().find((entry) => entry.id === job.taskId) : standalone[0]
      if (!job && !task) {
        summary.unmatched++
        continue
      }
      if (job?.stage === 'Submitted' || (!job && task.status === 'done' && task.confirmed)) {
        summary.alreadyApplied++
        continue
      }
      if ((job && (this.#queueing.has(job.id) || ['In Review', 'In Progress'].includes(job.stage)))
          || ['running', 'awaiting_approval'].includes(task?.status)
          || (standalone.length && job?.taskId && standalone[0].id !== job.taskId)) {
        summary.busy++
        continue
      }
      const saveJob = job && this.#set(job, 'Submitted', 'Tracked from LinkedIn Applied.', {
        attempted: true, discoveryWork: null, ...(task && !job.taskId ? { taskId: task.id } : {})
      })
      const saveTask = task && this.tasks.setStatus(task, 'done', { confirmed: true, attention: null, error: null })
      await Promise.all([saveJob, saveTask])
      summary.updated++
    }
    return summary
  }

  async recordFile(id, file) {
    const job = this.get(id)
    job.files_used ??= []
    job.files_used.push({ schema: RECORD_SCHEMA, id: file.id, kind: file.kind, version: file.version })
    await this.save()
  }

  /** Preview a CSV without importing anything. */
  preview(csv, options = {}) {
    const { cachedOnly, ...previewOptions } = options
    return previewCsv(csv, {
      existing: this.#existingKeys(),
      checkLink: (url) => {
        if (!cachedOnly && !this.#discoveryPaused) return this.#check(url, false)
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
    const review = job.taskId && this.tasks.list().find(task => task.id === job.taskId)?.status === 'operator_filled'
    if (review && ((patch.url !== undefined && urlKey(patch.url) !== urlKey(job.url)) ||
        (patch.resumeId !== undefined && patch.resumeId !== (job.resumeId ?? '')))) {
      throw fail(409, 'Resolve the original application outcome before changing its URL or resume.')
    }
    if (BUSY.has(job.stage)) throw fail(409, 'Stop the job before editing it.')
    const fields = this.#clean(patch, false)
    if (patch.resumeId !== undefined) {
      if (typeof patch.resumeId !== 'string' || patch.resumeId.length > 80) throw fail(400, 'resumeId must be a profile resume id or empty.')
      if (job.stage === 'Submitted' || job.attempted) throw fail(409, 'Resolve the application before changing its resume.')
      if (patch.resumeId && patch.resumeId !== job.resumeId &&
          !resumeVariants(await this.resumeLibrary.readProfile()).some((item) => item.id === patch.resumeId && !item.archived)) {
        throw fail(400, 'The selected resume is not in the profile or is archived.')
      }
      fields.resumeId = patch.resumeId
    }
    const urlChanged = fields.url !== undefined && urlKey(fields.url) !== urlKey(job.url)
    if (urlChanged) {
      if (job.stage === 'Submitted') throw fail(409, 'This application was already submitted.')
      if (job.attempted) throw fail(409, 'Submission may already have occurred. Resolve that before changing the URL.')
      if (this.#existingKeys(id).has(urlKey(fields.url))) throw fail(409, 'Another job already uses that URL.')
    }
    const companyChanged = fields.company !== undefined && fields.company.toLowerCase() !== job.company?.toLowerCase()
    const locationChanged = fields.location !== undefined && fields.location.toLowerCase() !== job.location?.toLowerCase()
    if (!urlChanged && fields.resumeId !== undefined && fields.resumeId !== (job.resumeId ?? '')) {
      const original = this.resumeLibrary.selection(await this.resumeLibrary.readProfile(), job.resumeId, job.title, job.notes)
      const profile = { answerResumeId: original?.id }
      for (const question of job.discovery?.questions ?? []) {
        const scoped = careerAnswerKey(profile, question)
        if (scoped && Object.hasOwn(job.answers, question.key)) {
          job.answers[scoped] ??= job.answers[question.key]
          delete job.answers[question.key]
        }
      }
    }
    Object.assign(job, fields, { updatedAt: new Date().toISOString() })
    if (urlChanged) {
      const paused = job.discoveryWork?.status === 'paused'
      job.reviewToken = null
      delete job.discoveryWork
      if (job.taskId) await this.tasks.remove(job.taskId).catch(() => {})
      delete job.posting
      delete job.postingSnapshot
      delete job.connection
      delete job.discoveryOverride
      delete job.discoveryViaChrome
      delete job.reviewEntryUrl
      delete job.reviewTabId
      delete job.kedsterPosting
      delete job.prospectCompany
      const key = urlKey(job.url)
      const prior = this.jobs.findLast((candidate) => candidate.id !== id && urlKey(candidate.url) === key)
      Object.assign(job, { taskId: null, discovery: null, link: null, answers: {}, missing: [], manualAnswers: [], stage: 'Imported', reason: null,
        dedupe: dedupeRecord(key), prior_job_id: prior?.id ?? null, external_ids: [], files_used: [], discoveryWork: discoveryWork() })
      if (paused) job.discoveryWork.status = 'paused'
      this.emit('change', job)
      await this.save()
      this.#kickDiscovery()
    } else {
      if ((companyChanged || locationChanged) && !job.attempted && job.stage !== 'Submitted') {
        for (const question of job.discovery?.questions ?? []) {
          const rule = applicantQuestion(question)
          if (rule && ((companyChanged && ['consent', 'employment'].includes(rule.kind)) ||
              (locationChanged && ['eligibility', 'residence', 'authorization'].includes(rule.kind) && !rule.namedCountry))) {
            delete job.answers[question.key]
          }
        }
        job.manualAnswers = []
      }
      this.emit('change', job)
      await this.save()
      if (fields.resumeId !== undefined || companyChanged || locationChanged) await this.recheck(id)
    }
    return job
  }

  async remove(id) {
    const job = this.get(id)
    if (BUSY.has(job.stage)) throw fail(409, 'Stop the job before deleting it.')
    if (job.taskId && this.tasks.list().some((task) => task.id === job.taskId)) await this.tasks.remove(job.taskId)
    this.jobs = this.jobs.filter((candidate) => candidate !== job)
    this.emit('change', { id, removed: true })
    await this.save()
  }

  async openLoginTask(id) {
    const job = this.get(id)
    if (!canDiscover(job) || job.link?.status !== 'sign_in') throw fail(409, 'Open login from a job waiting for sign-in.')
    const linked = job.taskId && this.tasks.list().find((task) => task.id === job.taskId)
    if (linked) return linked
    if (this.#queueing.has(id)) throw fail(409, 'This job already has work in progress.')
    this.#queueing.add(id)
    try {
      const task = await this.tasks.create({ url: job.reviewEntryUrl ?? job.discoveryOverride ?? job.url,
        title: [job.company, job.title].filter(Boolean).join(' / ') || undefined,
        actions: [{ type: 'open' }, { type: 'manual', message: 'Complete sign-in or account creation manually in Chrome.' }] })
      await this.#set(job, job.stage, job.reason, { taskId: task.id })
      return task
    } finally { this.#queueing.delete(id) }
  }

  /** Rerun link validation and discovery. */
  async review(id, { fresh = true, continueInChrome = false } = {}) {
    const job = this.get(id)
    if (job.taskId && this.tasks.list().find(task => task.id === job.taskId)?.status === 'operator_filled') {
      throw fail(409, 'Resolve the writer review in the original Chrome tab before rediscovering this job.')
    }
    if (BUSY.has(job.stage) || ['Submitted', 'Duplicate'].includes(job.stage)) throw fail(409, `A ${job.stage.toLowerCase()} job cannot be reviewed.`)
    if (job.attempted) throw fail(409, 'Submission may already have occurred. Resolve that before reviewing.')
    if (job.discoveryWork?.status === 'paused' && !continueInChrome) return job
    const target = job.discoveryOverride ?? job.url
    const token = randomUUID()
    const current = () => this.jobs.includes(job) && job.reviewToken === token && job.discoveryWork?.status !== 'paused'
    await this.#set(job, 'In Review', 'Checking the link and reading the posting.', { reviewToken: token })
    if (!current()) return job
    try {
      const remoteId = job.external_ids?.find((id) => typeof id === 'string' && id.startsWith('kedster:'))?.slice(8)
      if (this.#discoveryPaused) {
        job.link = pausedDiscovery()
        await this.#set(job, 'Imported', job.link.detail)
        return job
      }
      const readPosting = remoteId && this.readKedsterPosting ? this.readKedsterPosting(remoteId) : undefined
      const lastAttempt = job.discoveryWork?.status !== 'running' || job.discoveryWork.attempts >= DISCOVERY_ATTEMPTS
      const inspected = (continueInChrome || job.discoveryViaChrome) && this.resumeBrowserReview
        ? this.resumeBrowserReview(job.id, target, current)
        : this.browserReview?.(job.id, target, job, { lastAttempt, canContinue: current })
      const [browserReview, remote] = await Promise.allSettled([inspected, readPosting])
      const browser = browserReview.value
      if (browser?.browserLink?.rateLimited && browser.browserLink.retryAt) {
        await this.deferDiscovery([new URL(target).origin, browser.browserLink.limitedOrigin], browser.browserLink.retryAt)
      }
      if (!current()) return job
      if (remote.value) job.kedsterPosting = remote.value
      else if (remote.value === null) delete job.kedsterPosting
      if (browserReview.status === 'rejected') throw browserReview.reason
      const checked = browser?.browserLink ?? await this.#check(target, fresh)
      const result = !browser && this.#discoveryPaused && checked.status === 'valid' ? pausedDiscovery() : checked
      if (!current()) return job
      if (browser?.connection?.lookup?.status === 'failed' && browser.connection.lookup.checkedAt !== job.connection?.lookup?.checkedAt) {
        noteDiscovery(job, 'lookup', browser.connection.lookup.detail || 'Public lookup failed.')
      }
      if (browser?.connection) job.connection = browser.connection
      if (browser?.applicationEntryUrl) job.reviewEntryUrl = browser.applicationEntryUrl
      const { status, detail, retryable, retryAt, deferred } = result
      job.link = { status, detail, checkedAt: new Date().toISOString(), ...(retryable && { retryable }),
        ...(retryAt && { retryAt }), ...(deferred && { deferred }), ...(result.accessRestricted && { accessRestricted: true }), ...(result.gate && { gate: result.gate }) }
      if (result.status !== 'valid') {
        if (!deferred) noteDiscovery(job, 'blocked', detail)
        if (browser?.pages?.length) job.reviewPages = browser.pages
        if (browser?.description) {
          const { pages, browserLink, questions, connection, ...posting } = browser
          job.posting = posting
        }
        await this.#set(job, 'Needs Review', `${LINK_REASONS[result.status]}. ${result.detail}`)
        return job
      }
      const { browserLink: _browserLink, connection: _connection, ...found } = browser ?? await this.discover(target)
      if (!current()) return job
      if ((continueInChrome || job.discoveryViaChrome) && found.descriptionSource === 'posting page') {
        const previous = [job.discovery, job.posting].find((posting) => posting?.description && !posting.descriptionTruncated)
        if (previous) {
          for (const key of ['description', 'descriptionSource', 'descriptionTruncated', 'responsibilities', 'qualifications']) found[key] = previous[key]
          for (const key of ['company', 'title', 'location', 'remotePolicy']) {
            if (!found[key] || found[key] === 'unknown') found[key] = previous[key]
          }
        } else if (found.provider === 'workday' && found.questions?.length) {
          found.descriptionTruncated = true
        }
      }
      delete job.reviewPages
      delete job.posting
      job.discovery = found
      if (this.capturePosting && typeof found.description === 'string' && found.description.trim()) {
        const snapshot = await this.capturePosting(job, found)
        if (!current()) return job
        job.postingSnapshot = snapshot
      }
      if (continueInChrome && browser && found.questions?.length && !found.pages?.some((page) => page.truncated)) {
        job.discoveryViaChrome = true
        noteDiscovery(job, 'chrome-session', 'Captured the application after manual review. Future checks for this posting reuse its Chrome tab.')
      }
      const linked = job.taskId && this.tasks.list().find((task) => task.id === job.taskId &&
        (task.url === job.url || sameApplication(task.url, found.applicationUrl)))
      if (linked && found.pages?.length) await this.tasks.update(linked.id, {}, found.pages.map(copyPageText))
      for (const name of ['company', 'title', 'location']) if (!job[name] && found[name] !== 'unknown') job[name] = found[name]
      await this.#evaluate(job, current)
    } catch (error) {
      if (current()) {
        const detail = `Could not read the posting: ${error.message}`
        const retryable = error.name === 'TimeoutError' || /net::ERR_(?:CONNECTION_RESET|CONNECTION_TIMED_OUT|INTERNET_DISCONNECTED)/.test(error.message)
        noteDiscovery(job, 'blocked', detail)
        job.link = { status: 'unverified', detail, retryable, checkedAt: new Date().toISOString() }
        await this.#set(job, 'Needs Review', detail)
      }
    }
    return job
  }

  async reviewMany(ids) {
    if (!Array.isArray(ids)) throw fail(400, 'ids must be an array.')
    const jobs = [...new Set(ids)].map((id) => this.get(id))
    const scheduled = []
    for (const job of jobs) {
      const work = job.discoveryWork
      const coolingDown = this.discoveryCooldown(new URL(job.discoveryOverride ?? job.url).origin) > Date.now()
      if (!canDiscover(job) || ['running', 'paused'].includes(work?.status) || coolingDown ||
          (work?.status === 'waiting' && work.nextAt > Date.now()) ||
          job.link?.status === 'sign_in' || job.link?.accessRestricted) continue
      job.discoveryWork = discoveryWork()
      scheduled.push(job)
      this.emit('change', job)
    }
    await this.save()
    this.#kickDiscovery()
    return scheduled
  }

  async rememberReviewTab(id, targetId) {
    const job = this.get(id)
    if (job.reviewTabId === targetId) return
    job.reviewTabId = targetId
    await this.save()
  }

  async continueReview(id) {
    const job = this.get(id)
    if (!canDiscover(job) || job.discoveryWork?.status === 'running') throw fail(409, 'Wait for the current work on this posting to finish.')
    if (this.#discoveryPaused) throw fail(409, 'Start a search session before continuing discovery.')
    const work = { ...discoveryWork(), status: 'running', attempts: job.discoveryWork?.attempts ?? 0 }
    job.discoveryWork = work
    try {
      await this.review(id, { continueInChrome: true })
    } finally {
      if (this.jobs.includes(job) && job.discoveryWork === work) {
        work.missing = missingDiscovery(job)
        work.status = work.missing.length ? 'needs_review' : 'complete'
        await this.save()
        this.emit('change', job)
      }
    }
    return job
  }

  async controlDiscovery(id, input) {
    const job = this.get(id)
    if (!canDiscover(job)) throw fail(409, 'Resolve or stop the application task before changing discovery.')
    const paused = job.discoveryWork?.status === 'paused'
    switch (input?.action) {
      case 'pause': {
        if (paused) return job
        const work = job.discoveryWork ?? discoveryWork()
        job.discoveryWork = { ...work, status: 'paused', nextAt: null, attempts: work.status === 'running' ? Math.max(0, work.attempts - 1) : work.attempts }
        return this.#recordDiscoveryControl(job, 'paused', 'Discovery paused for manual review.', 'Needs Review', { reviewToken: null })
      }
      case 'record': {
        if (!paused) throw fail(409, 'Pause discovery before saving a correction.')
        const note = typeof input.note === 'string' ? input.note.trim() : ''
        if (note.length > 1000) throw fail(400, 'Use up to 1000 characters for the correction note.')
        const supplied = typeof input.postingUrl === 'string' ? input.postingUrl.trim() : ''
        const clearOverride = job.discoveryOverride && input.postingUrl === ''
        if (!note && !supplied && !clearOverride) throw fail(400, 'Enter a note or the corrected job posting URL.')
        if (supplied) {
          const corrected = new URL(assertHttpUrl(supplied))
          if (corrected.protocol !== 'https:' || corrected.username || corrected.password ||
              isIP(corrected.hostname) || corrected.hostname.startsWith('[') || !corrected.hostname.includes('.') ||
              /\.(?:localhost|local|internal|onion)$/.test(corrected.hostname) ||
              /^(?:accounts|auth|login|signin|sso)\./i.test(corrected.hostname) ||
              /\/(?:login|log-in|signin|sign-in|sso|oauth|verify|captcha)(?:\/|$)/i.test(corrected.pathname) ||
              [...corrected.searchParams.keys()].some((key) => /^(?:password|session|access_token|id_token|code|state)$/i.test(key))) {
            throw fail(400, 'Use the public job posting link after completing sign-in or verification.')
          }
          if (identifyApplication(job.url) && identifyApplication(corrected.href) && !sameApplication(job.url, corrected.href)) {
            throw fail(400, 'That link identifies a different posting. Add it as a new job.')
          }
          job.discoveryOverride = corrected.href
        }
        if (clearOverride) delete job.discoveryOverride
        if (supplied || clearOverride) {
          delete job.discoveryViaChrome
          delete job.reviewEntryUrl
          delete job.reviewTabId
        }
        return this.#recordDiscoveryControl(job, 'correction', note ||
          (clearOverride ? 'Restored the original posting URL for future checks.' : 'Saved a corrected posting URL.'), job.stage)
      }
      case 'resume':
        if (!paused) throw fail(409, 'This job is not paused.')
        job.discoveryWork = { ...discoveryWork(), missing: job.discoveryWork.missing ?? [] }
        await this.#recordDiscoveryControl(job, 'resumed', 'Discovery queued after manual review.', 'Imported')
        this.#kickDiscovery()
        return job
      default:
        throw fail(400, 'Choose pause, record, or resume.')
    }
  }

  async #recordDiscoveryControl(job, event, detail, stage, extra) {
    noteDiscovery(job, event, detail)
    await this.#set(job, stage, event === 'correction' ? job.reason : detail, extra)
    return job
  }

  async #evaluate(job, current = () => true) {
    const profile = this.#profileForJob(job, await this.#profile())
    const missingInfo = await this.#missing(job, profile)
    if (!current()) return
    job.missing = missingInfo.map((item) => ({ ...item,
      draftable: canDraftQuestion({ ...item, profileKey: item.standard }),
      reuseLabel: reusableAnswer(job, job.discovery.questions.find(({ key }) => key === item.key), profile)?.label ?? null }))
    const missing = new Set(job.missing.map(({ key }) => key))
    job.manualAnswers = job.discovery.questions.flatMap((question) => {
      if (!question.required || questionTarget(job, question) || missing.has(question.key)) return []
      const answer = resolveAnswer(job, question, profile, this.answers)
      return answer ? [{ key: question.key, label: question.label, ...answer }] : []
    })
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
    if (job.discoveryWork?.status === 'paused') return job
    if (!job.discovery || BUSY.has(job.stage) || job.stage === 'Submitted' || job.attempted) return job
    if (!['Needs Information', 'Ready', 'Needs Review', 'Failed'].includes(job.stage)) return job
    if (job.link?.status && job.link.status !== 'valid') return job
    await this.#evaluate(job)
    return job
  }

  /** Save answers to missing questions; optionally keep them for other applications. */
  async answer(id, items) {
    const job = this.get(id)
    if (!Array.isArray(items) || !items.length) throw fail(400, 'Send answers as [{key, value, save?}].')
    if (!job.discovery || BUSY.has(job.stage) || job.stage === 'Submitted') throw fail(409, 'This job cannot take answers right now.')
    const profile = this.#profileForJob(job, await this.#profile())
    const changes = items.map(({ key, value, save }) => {
      const question = job.discovery.questions.find((item) => item.key === key)
      if (!question) throw fail(400, `Unknown question: ${key}`)
      if (typeof value !== 'string' || value.length > 5000) throw fail(400, 'Answers must be text up to 5000 characters.')
      return { key: (profile.answerResumeId && careerAnswerKey(profile, question)) || key,
        retiredKey: careerAnswerKey(profile, question), legacyKey: key, value: value.trim(), reuse: save && reusableAnswer(job, question, profile) }
    })
    for (const { key, legacyKey, retiredKey, value, reuse } of changes) {
      if (legacyKey !== key) delete job.answers[legacyKey]
      if (retiredKey && retiredKey !== key) delete job.answers[retiredKey]
      if (value) job.answers[key] = value
      else delete job.answers[key]
      if (value && reuse) this.answers[reuse.key] = value
    }
    await this.save()
    await this.recheck(id)
    const reusedKeys = new Set(changes.filter(({ value, reuse }) => value && reuse).map(({ reuse }) => reuse.key))
    if (reusedKeys.size) {
      for (const other of this.jobs) {
        if (other === job || !other.discovery) continue
        const variant = this.resumeLibrary.selection(profile, other.resumeId, other.title, other.notes)
        const otherProfile = { answerResumeId: variant?.id }
        if (other.discovery.questions.some((question) => reusedKeys.has(reusableAnswer(other, question, otherProfile)?.key))) {
          await this.recheck(other.id)
        }
      }
    }
    return job
  }

  async answerValue(id, key) {
    const job = this.get(id)
    const profile = this.#profileForJob(job, await this.#profile())
    const question = job.discovery?.questions.find((entry) => entry.key === key) ?? { key }
    return resolveAnswer(job, question, profile, this.answers)
  }

  async generationContext(id, priorityFeedback = []) {
    const job = this.get(id)
    const profile = await this.resumeLibrary.readProfile()
    return generationContext(job, profile, priorityFeedback, this.resumeLibrary.selection(profile, job.resumeId, job.title, job.notes))
  }

  async saveProspectCompany(id, record) {
    const job = this.get(id)
    const prospectCompany = record === null ? null : importProspectCompany(record)
    await this.#set(job, job.stage, job.reason, { prospectCompany })
    return prospectCompany
  }

  async draftQuestion(id, key, draft, priorityFeedback, storeArtifact) {
    const job = this.get(id)
    const question = job.discovery?.questions.find((item) => item.key === key)
    if (!canDraftQuestion(question)) throw fail(400, 'Choose a discovered free-text question that can be drafted from experience.')
    if (BUSY.has(job.stage) || job.stage === 'Submitted' || job.attempted) throw fail(409, 'This job is unavailable for drafting.')
    const context = () => JSON.stringify([job.url, job.title, job.company, job.location, job.resumeId, job.discovery, job.posting, job.kedsterPosting, job.prospectCompany])
    const original = context()
    const assertCurrent = () => {
      if (!this.jobs.includes(job) || context() !== original || BUSY.has(job.stage) || job.stage === 'Submitted' || job.attempted) {
        throw fail(409, 'The job context changed while this answer was being generated. Review the current posting and draft again.')
      }
    }
    const { facts, jobContext } = await this.generationContext(id, priorityFeedback)
    assertCurrent()
    if (!facts) throw fail(409, 'Add draftingFacts to the profile before requesting a draft.')
    const generated = await draft(question.label, facts, jobContext)
    assertCurrent()
    const value = typeof generated === 'string' ? generated : generated?.answer
    const answer = typeof value === 'string' ? value.trim().slice(0, 5000) : ''
    if (!answer) return { answer: '' }
    const model = key => typeof generated?.[key] === 'string' && generated[key].length <= 200 ? generated[key] : null
    const record = { schema: RECORD_SCHEMA, id: randomUUID(), key, question: question.label, answer,
      model: model('model'), requestedModel: model('requestedModel'), sourceUrl: job.url, resumeId: job.resumeId ?? null,
      generatedAt: typeof generated?.generatedAt === 'string' && Number.isFinite(Date.parse(generated.generatedAt)) ? generated.generatedAt : new Date().toISOString() }
    if (storeArtifact) {
      const file = await storeArtifact(record)
      assertCurrent()
      record.fileId = file.id
    }
    await this.#set(job, job.stage, job.reason, { drafts: [...(Array.isArray(job.drafts) ? job.drafts : []), record] })
    return record
  }

  async #actions(job, profile) {
    const fields = []
    const values = {}
    for (const question of job.discovery.questions) {
      const target = questionTarget(job, question)
      if (!target) continue
      const found = resolveAnswer(job, question, profile, this.answers)
      if (!found) continue
      let profileKey = question.profileKey ?? standardProfileKey(question) ?? question.key
      if (found.source === 'profile' && question.profileKey === 'resume' && question.type === 'file') values.resume = found.value
      if (found.source !== 'profile' || found.value !== profile.values?.[profileKey]) {
        profileKey = `answer:${question.key}`
        values[profileKey] = found.value
      }
      fields.push({ ...target, profileKey, ...(target.kind !== 'text' && target.kind !== 'file' && { label: question.label }), optional: true })
    }
    const submit = { type: 'submit', ...(job.successSelector ? { successSelector: job.successSelector } : {}) }
    const applicationUrl = job.discovery.applicationUrl
    const open = applicationUrl && URL.canParse(applicationUrl) && new URL(applicationUrl).origin === new URL(this.#taskUrl(job)).origin
      ? { type: 'open', url: applicationUrl } : { type: 'open' }
    return [open, { type: 'fill', fields, ...(Object.keys(values).length ? { values } : {}) }, { type: 'screenshot' }, submit]
  }

  #taskUrl(job) {
    const applicationUrl = job.discovery?.applicationUrl
    return sameApplication(job.discovery?.applicationEntryUrl, applicationUrl) ? applicationUrl : job.discoveryOverride ?? job.url
  }

  /** Queue jobs through the shared TaskStore/Runner. All-or-nothing validation. */
  #queueing = new Set()

  async #queue(jobs, options) {
    if (jobs.some((job) => this.#queueing.has(job.id))) throw fail(409, 'A selected job is already being prepared.')
    for (const job of jobs) this.#queueing.add(job.id)
    try {
      return await this.#prepareQueue(jobs, options)
    } finally {
      for (const job of jobs) this.#queueing.delete(job.id)
    }
  }

  async #prepareQueue(jobs, { driveOnly = false } = {}) {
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

    if (jobs.some((job) => job.stage === 'In Review' || ['paused', 'running'].includes(job.discoveryWork?.status))) {
      throw fail(409, 'Wait for the current discovery attempt before preparing an application.')
    }
    for (const job of jobs) {
      if (PENDING_DISCOVERY.has(job.discoveryWork?.status)) Object.assign(job.discoveryWork, { status: 'needs_review', nextAt: null })
    }

    const fresh = []
    const reused = []
    for (const job of jobs) {
      const task = job.taskId && this.tasks.list().find((candidate) => candidate.id === job.taskId)
      if (task) reused.push([job, task])
      else fresh.push(job)
    }
    const title = (job) => [job.company, job.title].filter(Boolean).join(' / ') || undefined
    const created = await this.tasks.createBatch(await Promise.all(fresh.map(async (job) => ({
      url: this.#taskUrl(job), title: title(job), actions: await this.#actions(job, profiles.get(job.id)), autoQueue: !driveOnly
    }))), fresh.map((job) => job.discovery.pages?.map(copyPageText)), { driveOnly })
    created.forEach((task, index) => { fresh[index].taskId = task.id })
    for (const [job, task] of reused) {
      Object.assign(task, { submitAttempted: false, confirmed: false })
      await this.tasks.update(task.id, { url: this.#taskUrl(job), actions: await this.#actions(job, profiles.get(job.id)) }, job.discovery.pages?.map(copyPageText), { preserveApplicationTab: true })
      if (driveOnly) {
        await this.tasks.setStatus(task, 'idle', { driveOnly: true, driveStartedAt: null, driveEndedAt: null, prepared: false,
          attention: null, pending: [], handoffHistory: [], driveVerified: false, driveBlocked: null, driveDuplicate: false, driveTermination: null,
          driveOptionalTargets: [], driveSkippedFields: [] })
      } else await this.tasks.enqueue(task.id)
    }
    for (const job of jobs) {
      job.attempted = false
      if (driveOnly) job.driveOnly = true
      job.stage = 'Queued'; job.reason = null; job.updatedAt = new Date().toISOString()
      if (!driveOnly || !this.#sync(this.tasks.get(job.taskId))) this.emit('change', job)
    }
    await this.save()
    if (!driveOnly) this.start()
    return jobs
  }

  async queueDrive(id) {
    const job = this.get(id)
    if (job.stage === 'Queued' && job.driveOnly) return job
    if (job.stage !== 'Ready') throw fail(409, 'Only a Ready job can be queued for Drive.')
    if (this.driveHeld(this.#taskUrl(job)) || (job.discovery?.applicationUrl && this.driveHeld(job.discovery.applicationUrl))) {
      throw fail(409, DRIVE_HOLD_REASON)
    }
    await this.#queue([job], { driveOnly: true })
    return job
  }

  async armDrive(id, { tier = 'T1' } = {}) {
    const job = this.get(id)
    if (job.stage === 'Held') throw fail(409, DRIVE_HOLD_REASON)
    if (job.stage !== 'Queued' || !job.driveOnly || !job.taskId) throw fail(409, 'Queue this job before choosing Drive.')
    const task = this.tasks.get(job.taskId)
    if (!task.driveOnly || !['idle', 'paused'].includes(task.status) || task.submitAttempted) {
      throw fail(409, 'This job already has Drive work or requires manual review.')
    }
    if (this.driveHeld(task.url)) throw fail(409, DRIVE_HOLD_REASON)
    if (!['T0', 'T1', 'T2', 'T3'].includes(tier)) throw fail(400, 'Unsupported Drive tier.')
    await this.tasks.setStatus(task, 'queued', { attention: null, driveTier: tier })
    return task
  }

  /** Queue up to MAX_RUN Ready jobs. */
  async run(ids) {
    if (!Array.isArray(ids)) throw fail(400, 'ids must be an array of job ids.')
    if (new Set(ids).size !== ids.length) throw fail(400, 'ids must not repeat.')
    if (ids.length > MAX_RUN) throw fail(400, `You can queue up to ${MAX_RUN.toLocaleString('en-US')} jobs per run; ${ids.length.toLocaleString('en-US')} were selected.`)
    const jobs = ids.map((id) => this.get(id))
    const blocked = jobs.filter((job) => job.stage !== 'Ready' || job.driveOnly)
      .map((job) => ({ id: job.id, stage: job.stage, reason: job.driveOnly ? 'Queue this job for Drive.' : job.reason }))
    if (blocked.length) throw fail(409, `${blocked.length} selected job(s) are not Ready.`, { blocked })
    return this.#queue(jobs)
  }

  /** Requeue failed jobs. Jobs that may already be submitted need explicit confirmation. */
  async retry(ids, { confirmNotSubmitted = false } = {}) {
    if (!Array.isArray(ids) || new Set(ids).size !== ids.length) throw fail(400, 'ids must be an array of distinct job ids.')
    const jobs = ids.map((id) => this.get(id))
    const blocked = []
    for (const job of jobs) {
      if (job.driveOnly) blocked.push({ id: job.id, stage: job.stage, reason: 'Review this job in the Funnel before queuing it for Drive.' })
      else if (job.stage === 'Submitted') blocked.push({ id: job.id, stage: job.stage, reason: 'Already submitted; it will not be submitted again.' })
      else if (job.stage === 'Failed' && !job.attempted) continue
      else if (job.stage === 'Needs Review' && job.taskId) {
        if (!confirmNotSubmitted) blocked.push({ id: job.id, stage: job.stage, reason: 'Check the employer confirmation, then mark it submitted or confirm it was not submitted.' })
      } else blocked.push({ id: job.id, stage: job.stage, reason: 'Only failed jobs can be retried.' })
    }
    if (blocked.length) throw fail(409, `${blocked.length} selected job(s) cannot be retried.`, { blocked })
    return this.#queue(jobs)
  }

  /** Settle a Needs Review job after checking the employer's confirmation yourself. */
  async resolve(id, outcome, evidence) {
    const job = this.get(id)
    if (!['submitted', 'not_submitted'].includes(outcome)) throw fail(400, 'outcome must be "submitted" or "not_submitted".')
    const task = this.tasks.list().find((candidate) => candidate.id === job.taskId)
    if (job.stage === 'Submitted' && outcome === 'submitted' && task?.confirmed) return job
    if (job.stage !== 'Needs Review' || !job.taskId) throw fail(409, 'Only a job with an unresolved submission can be resolved.')
    if (!task || ['running', 'queued', 'awaiting_approval'].includes(task.status)) throw fail(409, 'The linked task must be available and stopped before resolving its outcome.')
    let note = null, url = null
    if (evidence !== undefined) {
      if (!evidence || typeof evidence !== 'object' || Array.isArray(evidence) || evidence.confirmed !== true ||
          typeof evidence.note !== 'string' || !evidence.note.trim() || evidence.note.length > 2000) {
        throw fail(400, 'Confirm that you checked the employer outcome and include a note up to 2000 characters.')
      }
      note = evidence.note.trim()
      if (evidence.url) {
        if (typeof evidence.url !== 'string' || evidence.url.length > 2000) throw fail(400, 'Use a valid confirmation URL up to 2000 characters.')
        url = assertHttpUrl(evidence.url)
        if (new URL(url).username || new URL(url).password) throw fail(400, 'The confirmation URL must not contain credentials.')
      }
    }
    const resolution = { schema: RECORD_SCHEMA, id: randomUUID(), outcome, note, url,
      taskId: task.id, browserTargetId: task.browserTargetId ?? null,
      previousTask: { status: task.status, updatedAt: task.updatedAt, actionIds: task.actions.map(action => action.id) },
      at: new Date().toISOString(), method: 'operator', evidenceProvided: evidence !== undefined }
    const manualResolutions = [...(job.manualResolutions ?? []), resolution]
    if (outcome === 'submitted') {
      await this.tasks.setStatus(task, 'done', { confirmed: true, submitAttempted: true, attention: null, error: null, manualResolution: resolution })
      await this.#set(job, 'Submitted', 'Confirmed manually.', { attempted: true, manualConfirmation: resolution, manualResolutions })
      return job
    }
    await this.tasks.setStatus(task, 'failed', { submitAttempted: false, confirmed: false, prepared: false, claimExpiredAt: null, attention: null, manualResolution: resolution })
    await this.#set(job, 'Failed', 'Marked as not submitted; safe to retry.', { attempted: false, manualResolutions })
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
    if (!job) return false
    let resolutionChanged = false
    const resolution = task.manualResolution
    if (resolution?.schema === RECORD_SCHEMA && resolution.taskId === task.id &&
        ['submitted', 'not_submitted'].includes(resolution.outcome) &&
        (resolution.outcome === 'submitted' ? task.confirmed : !task.confirmed) &&
        !job.manualResolutions?.some(record => record.id === resolution.id)) {
      const saved = structuredClone(resolution)
      job.manualResolutions = [...(job.manualResolutions ?? []), saved]
      if (resolution.outcome === 'submitted') job.manualConfirmation = saved
      else job.attempted = false
      resolutionChanged = true
    }
    if (['Submitted', 'Duplicate'].includes(job.stage)) return resolutionChanged
    if (task.submitAttempted) job.attempted = true
    let stage
    let reason = null
    switch (task.status) {
      case 'operator_filled': stage = 'Needs Review'; reason = task.attention; break
      case 'idle':
        if (!task.driveOnly || !['Queued', 'Held'].includes(job.stage)) return false
        stage = 'Queued'; break
      case 'queued': stage = 'Queued'; break
      case 'running': stage = 'In Progress'; break
      case 'awaiting_approval':
        stage = task.handoffHistory?.at(-1)?.kind === 'account' ? 'Needs Account' : task.driveOnly ? 'Needs Human' : 'In Progress'
        reason = task.attention ?? 'Waiting for you to continue in Chrome.'; break
      case 'paused':
        if (!task.driveOnly) return false
        stage = 'Queued'; reason = task.attention ?? 'Stopped after the current step. Choose Drive to continue.'; break
      case 'done':
        if (task.confirmed) stage = 'Submitted'
        else { stage = 'Needs Review'; reason = task.attention ?? (task.prepared
          ? 'Prepared for manual submission. Review and submit in Chrome.'
          : 'Check the outcome in Chrome before retrying.') }
        break
      case 'failed':
        if (task.driveOnly && task.driveBlocked) { stage = 'Blocked'; reason = task.error }
        else if (job.attempted) { stage = 'Needs Review'; reason = `Submission may already have occurred. ${task.error ?? ''}`.trim() }
        else { stage = 'Failed'; reason = task.error ?? 'The run failed.' }
        break
      case 'cancelled':
        if (task.driveOnly && task.driveDuplicate) { stage = 'Duplicate'; reason = task.attention }
        else if (task.driveOnly) { stage = 'Needs Review'; reason = task.attention ?? 'Review this application manually.' }
        else if (job.attempted) { stage = 'Needs Review'; reason = 'Stopped after submit was attempted. Check before retrying.' }
        else { stage = 'Ready'; reason = 'The run was stopped.' }
        break
      default: return false
    }
    if (stage === 'Queued' && task.driveOnly && (this.driveHeld(task.url) ||
        (job.discovery?.applicationUrl && this.driveHeld(job.discovery.applicationUrl)))) {
      stage = 'Held'; reason = DRIVE_HOLD_REASON
    }
    if (job.stage === stage && job.reason === reason) return resolutionChanged
    Object.assign(job, { stage, reason, updatedAt: new Date().toISOString() })
    if (stage === 'Submitted') job.submittedAt ??= job.manualConfirmation?.at ?? job.updatedAt
    this.emit('change', job)
    return true
  }
}
