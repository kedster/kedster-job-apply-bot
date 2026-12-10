import { createCoverLetterMonitor } from './deploy/managed-coverletter.mjs'
import { collectJobs, jobsToCsv } from './collector.mjs'
import { defaultDiscover } from './discovery.mjs'
import { ApplicationPacer } from './pacing.mjs'
import { Recorder } from './recorder.mjs'
import { WorkstationContract } from './workstation-contract.mjs'
import { createClaimGateway } from './claim-gateway.mjs'
import { WorkstationImports } from './workstation-imports.mjs'
import { WorkstationOps } from './workstation-ops.mjs'
import { draftAnswer, draftAnswerRecord } from './apply.mjs'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Funnel, MAX_RUN, STAGES } from './funnel.mjs'
import { adviseTask, planTask, summarizePage, taskContext } from './master.mjs'
import { Runner } from './runner.mjs'
import { createFailureReporter } from './report.mjs'
import { readSearchPreferences, searchGreenhouse } from './search.mjs'
import { ACTION_TYPES, assertCorrectionEligible, assertHttpUrl, normalizeAction, TaskStore } from './tasks.mjs'
import { TrainingStore } from './training.mjs'
import { PageInventoryStore } from './page-inventory.mjs'
import { FeedbackStore } from './feedback.mjs'
import { MAX_RESUME_BODY } from './resume-library.mjs'
import { ChromeTabs, CHROME_PROFILE_URL, LOGIN_EXTENSION_ID, chromeTargetId, findChromePage, openWorkstationChrome } from './chrome.mjs'
import { ApplicationReview } from './application-review.mjs'
import { configuredDiscoveryProxies, createConnectionStrategy, searchPublicPosting } from './connection-strategy.mjs'
import { LoginVault } from './login-vault.mjs'
import { LoginWorkflow } from './login-workflow.mjs'
import { Mailbox } from './mailbox.mjs'
import { AccountAutomation } from './account-automation.mjs'
import { GoogleMailOAuth } from './google-mail-oauth.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const MAX_BODY = 256 * 1024
const MAX_CSV_BODY = 4 * 1024 * 1024
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]'])
const LOGIN_EXTENSION = `chrome-extension://${LOGIN_EXTENSION_ID}`

const send = (response, status, body, type = 'application/json') => {
  response.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' })
  response.end(type === 'application/json' ? JSON.stringify(body) : body)
}

async function readBody(request, limit = MAX_BODY) {
  const chunks = []
  let size = 0
  for await (const chunk of request) {
    size += chunk.length
    if (size > limit) throw Object.assign(new Error('Request body too large.'), { status: 413 })
    chunks.push(chunk)
  }
  if (!size) return {}
  if (!request.headers['content-type']?.startsWith('application/json')) {
    throw Object.assign(new Error('Send JSON with Content-Type: application/json.'), { status: 415 })
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw Object.assign(new Error('Body is not valid JSON.'), { status: 400 })
  }
}

export const API_DESCRIPTION = {
  name: 'job-apply-bot workstation API',
  notes: 'Local only. POST/PATCH bodies are JSON. You submit in Chrome. Continue resumes sign-in and verification holds.',
  actionTypes: ACTION_TYPES,
  endpoints: {
    'GET /api/state': 'Tasks, runner state, recent logs.',
    'GET /api/health': 'App liveness, running build, process and non-secret connection readiness. Does not open Chrome.',
    'POST /api/chrome/open': 'Open the persistent workstation profile at Chrome account settings.',
    'GET /api/events': 'Server-sent events: state, task, log, frame.',
    'GET /api/frame.jpg': 'Latest browser screenshot (JPEG).',
    'GET|PATCH /api/settings': 'Read or change the pauseBeforeSubmit setting.',
    'POST /api/tasks/:id/screenshots': 'Save the current application page to the task screenshot history.',
    'GET /api/tasks/:id/screenshots/:imageId': 'Read a saved application screenshot (JPEG).',
    'GET /api/tasks': 'List tasks.',
    'POST /api/tasks': '{url, title?, actions?, autoQueue?} create a task. Default actions: open, fill, screenshot (+submit for Greenhouse).',
    'GET|PATCH|DELETE /api/tasks/:id': 'Read, edit (title, url, actions) or delete a task.',
    'GET /api/tasks/:id/context': 'Task context and ordered page captures for agent handoff.',
    'GET|POST /api/tasks/:id/inventory': 'Read local page inventories, or capture the open page for this task.',
    'GET|POST /api/tasks/:id/feedback': 'Read or manage local feedback notes for this task and opted-in site matches.',
    'POST /api/tasks/:id/validation': 'Inspect visible fields on the current task page without changing it.',
    'GET|POST /api/tasks/:id/correction': 'Scan a stopped task page, or save a selected text correction and rerun to review.',
    'POST /api/tasks/:id/train': 'Inspect a stopped task page and manually correct supported fields; optionally save a local reusable answer.',
    'POST /api/tasks/:id/advise': 'Get an AI recommendation; does not execute actions.',
    'POST /api/tasks/:id/actions': 'Append one action, e.g. {type:"click", selector:"#next"}.',
    'POST /api/tasks/:id/queue': 'Put the task in the run queue.',
    'POST /api/tasks/:id/stop': 'Stop a running task or dequeue a queued one.',
    'POST /api/tasks/:id/approve | reject | focus': 'Continue or stop a human-input hold, or open its dedicated Chrome tab.',
    'POST /api/tasks/:id/pause | manual-step': 'Pause the current application or remember a completed manual step for future reruns of this task.',
    'GET|POST /api/tasks/:id/trace': 'Read the latest application trace, save an operator field mapping, or request template promotion.',
    'POST /api/tasks/:id/login': 'Record or fill a login in the task’s Chrome tab, or record a signup failure.',
    'GET|PATCH /api/account-settings': 'Configure approved automatic-signup hosts and verified-TLS IMAP with per-application sender rules. Mailbox credentials are encrypted and write-only.',
    'POST /api/account-settings/test': 'Open the configured IMAP mailbox read-only and check its connection.',
    'POST /api/account-settings/google/begin': '{username, clientId, clientSecret} start a same-window Google desktop authorization with PKCE. Client details stay local; pending authorization expires after ten minutes.',
    'GET /api/account-settings/google/callback': 'One-use loopback Google return. Verify read-only mailbox access, save encrypted refresh authorization, then return to Data & API.',
    'POST /api/tasks/:id/account': 'Reveal a saved temporary credential on explicit request, or attest that its password was reset and remove the temporary credential.',
    'POST /api/queue/start | pause': 'Start or pause the sequential queue.',
    'GET /api/search-session': 'Current job-site session and application preparation limit.',
    'POST /api/search-session/start | end': 'Open or close the workstation search session.',
    'GET /api/logs': 'Recent log entries.',
    'GET /api/job-search/preferences': 'Read optional jobSearch preferences from the local profile.',
    'POST /api/job-search': '{boards, titles?, locations?, remoteOnly?} search Greenhouse boards; filters are applied locally.',
    'GET /api/funnel': 'Job funnel: jobs, counts by stage, stages, and the per-run limit.',
    'GET /api/funnel/resumes': 'Configured local resume options and file availability.',
    'POST /api/funnel/resumes': 'Upload a résumé with a label and optional title keywords, drafting facts, and default selection.',
    'PATCH|DELETE /api/funnel/resumes/:id': 'Update, replace, restore, or archive a résumé.',
    'GET /api/funnel/resumes/:id/file': 'Download the current file for a résumé entry.',
    'GET /api/funnel/resumes/:id/source': 'Download the original source for a Markdown résumé.',
    'POST /api/funnel/preview': '{csv, validate?} parse a CSV (url column required; company, title, location, notes optional) and report row validation, duplicates, and link status.',
    'POST /api/funnel/track-linkedin-applied': 'Mark existing exact matches Submitted for tracking.',
    'POST /api/funnel/collect': '{url, maxJobs?} use the Chrome session on port 9222 to collect job links and import them into the funnel.',
    'POST /api/funnel/import': '{csv, rows?} import every valid row (or only the listed row numbers).',
    'POST /api/funnel/import-kedster': 'Import recent captured jobs from the configured Kedster MCP server.',
    'GET|PATCH /api/funnel/import-settings': 'Read or update local import sources and scheduling. Connection tokens are write-only.',
    'POST /api/funnel/auto-import': 'Run the configured source once during an active search session.',
    'POST /api/funnel/queue': '{ids, bulk?} queue jobs without starting Chrome. Returns queued IDs, per-job skips, and host warnings.',
    'POST /api/funnel/jobs/:id/drive': 'Arm a queued job or attach to its active Drive session.',
    'POST /api/funnel/jobs/:id/drive/:action': 'Control the job-owned Drive session.',
    'POST /api/funnel/resume-host': '{host} clear a tripped host breaker.',
    'POST /api/funnel/jobs': '{url, company?, title?, location?, notes?} add one job and review it.',
    'GET|PATCH|DELETE /api/funnel/jobs/:id': 'Read, edit, or delete a funnel job. Changing the URL reruns validation and discovery.',
    'GET /api/funnel/jobs/:id/context': 'Preview the posting context and applicant facts used for drafting.',
    'GET /api/funnel/jobs/:id/connection': 'Get the last discovery routes, link status, and public lookup candidates as JSON.',
    'POST /api/funnel/jobs/:id/intervention': 'Pause discovery, record a correction, or resume validation for a posting.',
    'POST /api/funnel/jobs/:id/continue-review': 'Continue discovery from the posting’s existing signed-in Chrome review tab.',
    'POST /api/funnel/jobs/:id/login': 'Open or create a task for manual sign-in.',
    'POST|DELETE /api/funnel/jobs/:id/prospect': 'Attach or remove a ProspectAI company JSON record for drafting context.',
    'POST /api/funnel/jobs/:id/draft': '{key} draft an answer to a discovered free-text question for review.',
    'POST /api/funnel/jobs/:id/review | recheck | stop': 'Rerun validation + discovery, recheck readiness against the profile, or stop a queued/running job.',
    'POST /api/funnel/jobs/:id/answers': '{answers:[{key, value, save?}]} answer required questions and optionally reuse eligible answers.',
    'POST /api/funnel/jobs/:id/resolve': '{outcome:"submitted"|"not_submitted"} settle a Needs Review job after checking the employer confirmation.',
    'POST /api/funnel/review': '{ids} rerun validation + discovery for many jobs.',
    'POST /api/funnel/run': `{ids} queue up to ${MAX_RUN} Ready jobs. Forms are prepared one at a time for manual submission in Chrome.`,
    'POST /api/funnel/retry': '{ids, confirmNotSubmitted?} requeue Failed jobs; Needs Review jobs need confirmNotSubmitted. Submitted jobs are never resubmitted.',
    'POST /api/funnel/delete': '{ids} delete many jobs.'
  }
}

export async function createApp({ dataFile, profilePath, draft = draftAnswer, launch, reopenBrowser, checkLink, discover, collect = collectJobs, chromeProfile, aiAssist = false, planner, reportFailure, searchJobs = searchGreenhouse, masterPlanner = planTask, applicationLimit = 5, fieldDelay = 250, emailWait = 90_000, traceRoot, kedsterMcp, discoveryProxies, lookupPosting, manualSearchSession = false, extensionClaims, mailClientFactory, googleTokenRequester, coverLetterManagedPath, buildSha = process.env.WORKSTATION_BUILD_SHA } = {}) {
  const startedAt = new Date().toISOString()
  const runningBuild = typeof buildSha === 'string' && /^[a-f0-9]{40}$/.test(buildSha) ? buildSha : null
  let searchSessionActive = !manualSearchSession
  let searchSessionRevision = 0
  const searchSession = () => ({ required: manualSearchSession, active: searchSessionActive, applicationLimit })
  const sessionMessage = 'Start a search session before connecting to job sites.'
  const requireSearchSession = () => {
    if (!searchSessionActive) throw Object.assign(new Error(sessionMessage), { status: 409 })
  }
  let imports
  let importsReady = false
  const store = new TaskStore(dataFile)
  await store.load()
  const training = new TrainingStore(dataFile && resolve(dirname(dataFile), 'training.json'))
  await training.load()
  const feedback = new FeedbackStore(dataFile && resolve(dirname(dataFile), 'feedback.json'))
  await feedback.load()
  const inventories = new PageInventoryStore(dataFile && resolve(dirname(dataFile), 'page-inventories'))
  const review = new ApplicationReview(dataFile && resolve(dirname(dataFile)))
  await review.load()
  if (!Number.isInteger(fieldDelay) || fieldDelay < 0 || !Number.isInteger(emailWait) || emailWait < 1) {
    throw new Error('FIELD_DELAY_MS and EMAIL_VERIFICATION_WAIT_MS must be valid millisecond counts.')
  }
  const pacer = new ApplicationPacer(dataFile && resolve(dirname(dataFile), 'application-pacing.json'), applicationLimit)
  const reviewTabs = new ChromeTabs()
  const profileTabs = new ChromeTabs()
  let focusRequest = 0
  const focusChrome = async (openTab) => {
    const request = ++focusRequest
    const page = await openTab()
    if (request === focusRequest) await page.bringToFront()
  }
  const recorder = traceRoot ? new Recorder(traceRoot, (error) => runner.log(`Trace write failed (${error.code ?? 'unknown error'}).`, 'error')) : null
  const runner = new Runner(store, { profilePath, draft, launch, reopenBrowser, aiAssist, planner, reportFailure, training, inventories, feedback, recorder, review, pacer, fieldDelay, emailWait,
    networkAllowed: () => searchSessionActive })
  const login = new LoginWorkflow({ store, vault: new LoginVault(dataFile && resolve(dirname(dataFile), 'login-vault')),
    pageForTask: (id) => runner.taskPage(id), stopTask: (id) => runner.stop(id) })
  runner.login = login
  const mailbox = new Mailbox({ file: dataFile && resolve(dirname(dataFile), 'account-settings.json'), clientFactory: mailClientFactory, requestTokens: googleTokenRequester })
  await mailbox.load()
  const googleMail = new GoogleMailOAuth({ mailbox, requestTokens: googleTokenRequester })
  const accounts = new AccountAutomation({ mailbox, vault: login.vault, store, profilePath: runner.profilePath, privacy: login, verifyWaitMs: emailWait })
  runner.accounts = accounts
  for (const task of store.list()) {
    if (task.authPrivacy) login.protect(task.id)
    if (task.credentialCleanup?.length) await login.forget(task).catch(() => runner.log('Retired credential cleanup remains pending.', 'warn', task.id))
    if (task.account?.cleanupRef) await accounts.resetCompleted(task.id, true).catch(() => runner.log('Temporary credential cleanup remains pending.', 'warn', task.id))
  }
  store.forgetLogin = (task) => login.change(async () => { await runner.retireTaskTab(task.id); await login.forget(task) })
  if (recorder) {
    recorder.isPrivate = (id) => login.isPrivate(id) || Boolean(store.list().find(task => task.id === id)?.authPrivacy)
    recorder.privacyEpoch = (id) => login.epoch(id)
  }
  const startRunner = () => { if (searchSessionActive) runner.start() }
  const rateLimitNotice = (url) => {
    if (!searchSessionActive) return { status: 'unverified', detail: sessionMessage, retryable: true, deferred: true }
    const until = funnel.discoveryCooldown(new URL(url).origin)
    return until > Date.now()
      ? { status: 'unverified', detail: `This site returned HTTP 429. Review can be retried after ${new Date(until).toLocaleString()}.`,
        retryable: true, retryAt: until, deferred: true }
      : null
  }
  const openReviewTab = async (id, { existingOnly = false, reopen = false, initialize } = {}) => {
    const job = funnel.get(id)
    const browser = await runner.getBrowser({ reopen })
    const task = job.taskId && store.list().find(task => task.id === job.taskId)
    if (task && (task.browserTargetId || runner.taskPage(task.id))) {
      const page = await runner.openTaskTab(task.id, { existingOnly: true })
      await reviewTabs.adopt(id, browser, page)
      await funnel.rememberReviewTab(id, await chromeTargetId(page))
      return page
    }
    const existing = reviewTabs.get(id)
    if (existing) return existing
    const page = await reviewTabs.open(id, browser, {
      restore: async () => {
        const saved = await findChromePage(browser, job.reviewTabId)
        if (!saved && existingOnly) {
          throw Object.assign(new Error('Open the Chrome review tab, finish signing in there, and return to the posting before continuing.'), { status: 409 })
        }
        return saved
      },
      initialize
    })
    const targetId = await chromeTargetId(page).catch(() => null)
    if (targetId) await funnel.rememberReviewTab(id, targetId)
    return page
  }
  let reviewTail = Promise.resolve()
  const inspectInChrome = (id, url, canContinue = () => true, resumeInTab = false) => {
    const taskId = funnel.get(id).taskId
    const task = taskId && store.list().find(task => task.id === taskId)
    resumeInTab ||= Boolean(task && (task.browserTargetId || runner.taskPage(task.id)))
    const inspection = reviewTail.then(async () => {
      const beforeNavigate = (target) => canContinue() ? rateLimitNotice(target) :
        { status: 'unverified', deferred: true, retryable: true, detail: 'Discovery paused for manual review.' }
      const blocked = resumeInTab && searchSessionActive && canContinue() ? null : beforeNavigate(url)
      if (blocked) return { browserLink: blocked }
      let page
      try { page = await openReviewTab(id, { existingOnly: resumeInTab }) } catch (error) {
        if (!resumeInTab || error.status !== 409) throw error
        return { browserLink: { status: 'sign_in', accessRestricted: true, detail: error.message } }
      }
      runner.log(resumeInTab ? 'Continuing discovery in the existing Chrome review tab.' : 'Opening a posting in its Chrome review tab.', 'info', null)
      const found = await defaultDiscover(url, { page, browserReview: true, beforeNavigate, resumeInTab,
        verifiedEntryUrl: funnel.get(id).reviewEntryUrl })
      runner.log(`Chrome review recorded ${found.browserLink.status} and ${found.pages.length} page capture(s).`, 'info', null)
      if (!resumeInTab) return found
      return { ...found, connection: { checkedAt: new Date().toISOString(), attempts: [{ route: 'chrome-session', status: found.browserLink.status,
        detail: found.browserLink.detail, target: new URL(url).origin }], lookup: funnel.get(id).connection?.lookup } }
    })
    reviewTail = inspection.catch(() => {})
    return inspection
  }
  const browserReview = createConnectionStrategy({ render: inspectInChrome, cooldown: rateLimitNotice,
    proxies: discoveryProxies, lookup: lookupPosting && ((job) => {
      requireSearchSession()
      return lookupPosting(job)
    }) })
  const clients = new Set()
  const broadcast = (event, data) => {
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
    for (const client of clients) if (!client.writableEnded && !client.destroyed) client.write(payload)
  }
  const funnel = new Funnel({
    file: dataFile && resolve(dirname(dataFile), 'funnel.json'),
    tasks: store,
    profilePath: profilePath ?? 'profile.json',
    checkLink,
    discover: discover ?? ((url) => defaultDiscover(url, { launch })),
    browserReview: !checkLink && !discover ? browserReview : undefined,
    resumeBrowserReview: (id, url, canContinue) => inspectInChrome(id, url, canContinue, true),
    readKedsterPosting: (id) => imports.readPosting(id),
    discoveryPaused: !searchSessionActive,
    backfillDiscovery: true,
    concurrency: 1,
    start: startRunner,
    stop: (taskId) => runner.stop(taskId)
  })
  funnel.on('discoveryError', (error) => runner.log(`Could not persist discovery progress: ${error.message}`, 'error', null))
  const operations = await WorkstationOps.open({ file: dataFile && resolve(dirname(dataFile), 'workstation-ops.json') })
  imports = await WorkstationImports.open({
    file: dataFile && resolve(dirname(dataFile), 'workstation-imports.json'),
    kedsterMcp,
    available: () => importsReady && searchSessionActive,
    search: searchJobs,
    collect: (url, maxJobs, canContinue) => collect(url, { userDataDir: chromeProfile, maxJobs, canContinue }),
    importKedster: (jobs) => funnel.importKedsterJobs(jobs),
    importPostings: (jobs) => funnel.importCsv(jobsToCsv(jobs.map((job) => ({ ...job, company: job.company ?? job.board }))), { source: 'collector' }),
    onChange: (state) => broadcast('imports', state)
  })
  const contract = new WorkstationContract({
    funnel, recorder,
    file: dataFile && resolve(dirname(dataFile), 'workstation-contract.json'),
    flagFile: resolve('flags.json'),
    onFlagRead: ({ host, name, value }) => runner.log(`Flag ${name} on ${host} resolved to ${value}.`, 'info', null)
  })
  funnel.capturePosting = async (job, found) => {
    const file = await contract.call('file.put', { jobId: job.id, kind: 'posting_text', name: 'posting.txt',
      sourceUrl: found.sourceUrl ?? job.url, capturedAt: found.checkedAt ?? job.link.checkedAt,
      truncated: found.descriptionTruncated === true, contentBase64: Buffer.from(found.description.trim(), 'utf8').toString('base64') })
    return { schema: 1, fileId: file.id, version: file.version, sha256: file.sha256, sourceUrl: file.sourceUrl,
      capturedAt: file.capturedAt, truncated: file.truncated }
  }
  await funnel.load()
  for (const [host, state] of Object.entries(operations.status().hosts)) {
    if (state.held) await funnel.setDriveHold(host, true)
  }
  runner.contract = contract
  const claimGateway = createClaimGateway({ contract, runner, funnel, ...extensionClaims, available: () => searchSessionActive })
  await contract.reapExpiredClaims()
  const claimReaper = setInterval(() => {
    contract.reapExpiredClaims().catch((error) => runner.log(`Claim recovery failed: ${error.message}`, 'error', null))
  }, 15_000)
  claimReaper.unref()
  importsReady = true
  imports.wake()
  const discoveryPages = (task) => {
    const job = funnel.list().find((job) => job.taskId === task.id || (!job.taskId && job.url === task.url))
    return job?.reviewPages?.length ? job.reviewPages : job?.discovery?.pages
  }
  const pageHistory = (discovered, captured) => [...(discovered ?? []), ...captured]
    .sort((left, right) => (left.capturedAt ?? '').localeCompare(right.capturedAt ?? ''))
  funnel.on('change', (job) => broadcast('job', job))
  store.on('change', (task) => {
    broadcast('task', task)
    trackDrive(task).catch((error) => runner.log(`Could not save Drive telemetry: ${error.message}`, 'error', null))
  })
  runner.on('state', (state) => broadcast('state', state))
  runner.on('log', (entry) => broadcast('log', entry))
  runner.on('frame', (frame) => broadcast('frame', frame))

  const workstationToolsHtml = await readFile(resolve(here, 'public/index.html'), 'utf8')

  const funnelState = () => ({ jobs: funnel.list(), counts: funnel.counts(), stages: STAGES, maxRun: MAX_RUN,
    concurrency: 1, kedsterConfigured: imports.status().kedster.configured })
  const applicationHost = (job) => {
    try { return new URL(job.discovery?.applicationUrl || job.url).hostname } catch { return '' }
  }
  const driveError = (message, status = 409) => Object.assign(new Error(message), { status })
  async function trackDrive(task) {
    if (!task.driveOnly || !task.driveStartedAt || task.removed) return
    const job = funnel.list().find((item) => item.taskId === task.id)
    if (!job) return
    const handoff = task.handoffHistory?.at(-1)
    const tier = Number(String(task.driveTier ?? 'T0').replace(/^T/i, '')) || 0
    let outcome, reason, verified = false
    if (task.confirmed) { outcome = 'submitted'; verified = true }
    else if (job.stage === 'Blocked') { outcome = 'blocked'; reason = 'posting_gone' }
    else if (['Needs Human', 'Needs Account'].includes(job.stage) && !['operator-pause', 'session'].includes(handoff?.kind)) {
      outcome = 'escalated'; reason = handoff?.kind ?? 'needs_human'
    } else if (task.status === 'failed') { outcome = 'failed'; reason = task.actions.find((a) => a.status === 'failed')?.type ?? 'runtime' }
    else if (task.status === 'cancelled' && job.stage === 'Needs Review') { outcome = 'parked'; reason = 'operator' }
    else if (task.status === 'done' && tier === 0) { outcome = 'observed'; verified = task.driveVerified === true }
    else return
    const host = applicationHost(job)
    if (!host) return
    const state = await operations.record({ host, jobId: job.id, runId: `${task.id}:${task.driveStartedAt}`,
      outcome, reason, verified, tier })
    if (state.held && !funnel.driveHolds().includes(host)) await funnel.setDriveHold(host, true)
    broadcast('operations', operations.status())
  }
  async function queueForDrive(body) {
    if (!Array.isArray(body.ids) || !body.ids.length || body.ids.length > MAX_RUN || body.ids.some((id) => typeof id !== 'string')) {
      throw driveError(`Send up to ${MAX_RUN} job IDs.`, 400)
    }
    const activeClaims = await contract.activeClaims()
    const claimed = new Map(activeClaims.map((claim) => [claim.jobId, claim.writer ?? claim.holder ?? 'another session']))
    const queued = [], skipped = [], warnings = []
    const hostCounts = new Map()
    for (const job of funnel.list().filter((item) => ['Queued', 'Held'].includes(item.stage))) {
      const host = applicationHost(job)
      hostCounts.set(host, (hostCounts.get(host) ?? 0) + 1)
    }
    const bulk = body.bulk === true || body.ids.length > 1
    for (const id of new Set(body.ids)) {
      try {
        const job = funnel.get(id)
        const host = applicationHost(job)
        if (claimed.has(id)) throw driveError(`Already claimed by ${claimed.get(id)}.`)
        if (job.stage === 'Needs Human') throw driveError('Currently escalated.')
        if (job.stage === 'Needs Account') throw driveError('Account creation is waiting in the original Chrome tab.')
        if (funnel.driveHolds().includes(host) || operations.host(host).held) throw driveError(`Host breaker tripped for ${host}.`)
        if (bulk && Number(operations.host(host).tier) === 0) throw driveError(`Host ${host} is at T0 Observe.`)
        if (job.stage !== 'Ready') throw driveError(`Job is ${job.stage}, not Ready.`)
        await contract.call('job.state', { id, state: 'Queued' }, { funnelDrive: true })
        queued.push(id)
        hostCounts.set(host, (hostCounts.get(host) ?? 0) + 1)
        const warning = `More than 10 jobs are queued on ${host}.`
        if (hostCounts.get(host) > 10 && !warnings.includes(warning)) warnings.push(warning)
      } catch (error) {
        if (!error.status || error.status >= 500) throw error
        skipped.push({ id, reason: error.message })
      }
    }
    return { queued, skipped, warnings }
  }
  async function driveRoute(id, action) {
    const job = funnel.get(id)
    const task = job.taskId && store.list().find((item) => item.id === job.taskId)
    if (!action) {
      if (task && ['running', 'awaiting_approval'].includes(task.status)) return { task, attached: true }
      requireSearchSession()
      if (job.stage !== 'Queued') throw driveError('Queue this job before starting Drive.')
      const host = applicationHost(job)
      if (operations.host(host).held || funnel.driveHolds().includes(host)) throw driveError(`Host breaker tripped for ${host}.`)
      const armed = await funnel.armDrive(id, { tier: `T${operations.host(host).tier}` })
      try { runner.startDrive(armed.id) } catch (error) { await runner.stopDrive(armed.id); throw error }
      return { task: armed, attached: false }
    }
    if (!task?.driveOnly) throw driveError('This job has no managed Drive session.')
    switch (action) {
      case 'pause': runner.pauseTask(task.id); break
      case 'resume': requireSearchSession(); await runner.approve(task.id); break
      case 'stop': await runner.stopDrive(task.id); break
      case 'abort': await runner.abortDrive(task.id); break
      case 'park': await runner.parkDrive(task.id); break
      case 'skip': await runner.skipDriveField(task.id); break
      case 'takeover': requireSearchSession(); await focusChrome(() => runner.openTaskTab(task.id)); break
      default: throw driveError('Unknown Drive action.', 404)
    }
    return { task: store.get(task.id), job: funnel.get(id) }
  }
  const importSettings = () => ({ ...imports.status(), accounts: mailbox.status(), api: {
    path: '/api', eventsPath: '/api/events', dataFile: dataFile ?? null, profilePath: profilePath ?? 'profile.json',
    openAIConfigured: Boolean(process.env.OPENAI_API_KEY), aiAssist, searchSession: searchSession()
  } })
  const kedsterPreviews = new Map()
  let previewRevision = 0
  const jobFeedback = (id) => {
    const job = funnel.get(id)
    const task = job.taskId && store.list().find((candidate) => candidate.id === job.taskId)
    return feedback.priorityContext(task || { id: job.id, url: job.discovery?.applicationUrl ?? job.url })
  }

  async function funnelRoute(request, response, method, path, searchParams) {
    if (method === 'GET' && path === '/api/funnel') return send(response, 200, {
      ...funnelState(), operations: operations.status(), claims: await contract.activeClaims()
    })
    if (path === '/api/funnel/import-settings' && method === 'GET') return send(response, 200, importSettings())
    if (path === '/api/funnel/import-settings' && method === 'PATCH') {
      const settings = await readBody(request, 24 * 1024)
      await imports.configure(settings)
      if (settings.kedster) { previewRevision++; kedsterPreviews.clear() }
      return send(response, 200, importSettings())
    }
    if (path === '/api/funnel/auto-import' && method === 'POST') {
      requireSearchSession()
      return send(response, 200, await imports.run())
    }
    if (path === '/api/funnel/queue' && method === 'POST') return send(response, 200, await queueForDrive(await readBody(request)))
    if (path === '/api/funnel/resume-host' && method === 'POST') {
      const { host } = await readBody(request, 2048)
      await operations.resume(host)
      await funnel.setDriveHold(host, false)
      broadcast('operations', operations.status())
      return send(response, 200, operations.status())
    }
    const drive = path.match(/^\/api\/funnel\/jobs\/([0-9a-f-]{36})\/drive(?:\/([a-z-]+))?$/)
    if (drive && method === 'POST') return send(response, 200, await driveRoute(drive[1], drive[2]))
    if (method === 'GET' && path === '/api/funnel/resumes') return send(response, 200, await funnel.resumeOptions(searchParams.get('title')?.slice(0, 300), searchParams.get('notes')?.slice(0, 2000)))
    if (method === 'POST' && path === '/api/funnel/resumes') return send(response, 201, await funnel.saveResume(null, await readBody(request, MAX_RESUME_BODY)))
    const resume = path.match(/^\/api\/funnel\/resumes\/([a-z0-9_-]{1,80})(?:\/(file|source))?$/i)
    if (resume) {
      const [, id, download] = resume
      if (download && method === 'GET') {
        const { filename, bytes } = await funnel.resumeLibrary.file(id, { source: download === 'source' })
        response.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(filename).replaceAll("'", '%27')}`)
        return send(response, 200, bytes, 'application/octet-stream')
      }
      if (!download && method === 'PATCH') return send(response, 200, await funnel.saveResume(id, await readBody(request, MAX_RESUME_BODY)))
      if (!download && method === 'DELETE') return send(response, 200, await funnel.saveResume(id, { archived: true }))
      return send(response, 404, { error: 'Not found.' })
    }
    if (method === 'POST') {
      const bulk = { '/api/funnel/review': (body) => funnel.reviewMany(body.ids), '/api/funnel/run': (body) => funnel.run(body.ids), '/api/funnel/retry': (body) => funnel.retry(body.ids, body) }
      if (path === '/api/funnel/preview') {
        const body = await readBody(request, MAX_CSV_BODY)
        return send(response, 200, await funnel.preview(String(body.csv ?? ''), { validate: body.validate !== false, cachedOnly: !searchSessionActive }))
      }
      if (path === '/api/funnel/import') {
        const body = await readBody(request, MAX_CSV_BODY)
        return send(response, 201, await funnel.importCsv(String(body.csv ?? ''), { rows: Array.isArray(body.rows) ? body.rows : undefined }))
      }
      if (path === '/api/funnel/import-kedster') {
        requireSearchSession()
        const preview = new URL(request.url, 'http://localhost').searchParams.get('preview') === '1'
        if (preview) {
          const revision = previewRevision
          const { jobs } = await imports.previewKedster()
          if (revision !== previewRevision) throw driveError('Connection changed. Preview captures again.')
          const previewId = randomUUID()
          if (kedsterPreviews.size >= 10) kedsterPreviews.delete(kedsterPreviews.keys().next().value)
          kedsterPreviews.set(previewId, { jobs, expiresAt: Date.now() + 15 * 60_000 })
          return send(response, 200, { jobs, previewId })
        }
        const { previewId } = await readBody(request)
        requireSearchSession()
        if (previewId === undefined) return send(response, 200, await imports.importKedster())
        const reviewed = kedsterPreviews.get(previewId)
        kedsterPreviews.delete(previewId)
        if (!reviewed || reviewed.expiresAt < Date.now()) throw driveError('Preview captures again before importing.')
        return send(response, 200, await funnel.importKedsterJobs(reviewed.jobs))
      }
      if (path === '/api/funnel/track-linkedin-applied') {
        if (!['none', 'same-origin', undefined].includes(request.headers['sec-fetch-site'])) {
          return send(response, 403, { error: 'Use the local job tracker.' })
        }
        const { posting_ids: ids, kedster_matches: matches = [] } = await readBody(request, 32 * 1024)
        if (!Array.isArray(ids) || ids.length < 1 || ids.length > 100 || !ids.every((id) => typeof id === 'string' && /^\d{1,20}$/.test(id))
            || !Array.isArray(matches) || matches.length > 100 || !matches.every((record) => ids.includes(record?.posting_id)
              && typeof record.job_id === 'string' && /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(record.job_id))) {
          return send(response, 400, { error: 'Send valid LinkedIn posting IDs and Kedster matches.' })
        }
        return send(response, 200, await funnel.trackLinkedInApplied(ids, matches))
      }
      if (path === '/api/funnel/collect') {
        const body = await readBody(request)
        requireSearchSession()
        const revision = searchSessionRevision
        const canContinue = () => searchSessionActive && searchSessionRevision === revision
        const jobs = await collect(assertHttpUrl(body.url), { userDataDir: chromeProfile, maxJobs: body.maxJobs,
          canContinue })
        if (!canContinue()) throw driveError('Search session ended before the collection finished.')
        return send(response, 201, { collected: jobs.length, ...(await funnel.importCsv(jobsToCsv(jobs), { source: 'collector' })) })
      }
      if (path === '/api/funnel/jobs') {
        const review = new URL(request.url, 'http://localhost').searchParams.get('review') !== '0'
        return send(response, 201, await contract.call('job.create', await readBody(request), { review }))
      }
      if (path === '/api/funnel/delete') {
        const { ids } = await readBody(request)
        if (!Array.isArray(ids)) throw Object.assign(new Error('ids must be an array.'), { status: 400 })
        const jobs = ids.map((id) => funnel.get(id))
        for (const job of jobs) await funnel.remove(job.id)
        return send(response, 200, { deleted: jobs.length })
      }
      if (bulk[path]) {
        const jobs = await bulk[path](await readBody(request))
        return send(response, 202, { count: jobs.length, ...funnelState().counts })
      }
    }
    const match = path.match(/^\/api\/funnel\/jobs\/([0-9a-f-]{36})(?:\/([a-z-]+))?$/)
    if (!match) return send(response, 404, { error: 'Not found.' })
    const [, id, verb] = match
    if (!verb && method === 'GET') return send(response, 200, await contract.call('job.get', { id }))
    if (verb === 'draft-file' && method === 'GET') {
      const draftId = new URL(request.url, 'http://localhost').searchParams.get('draft')
      const draft = funnel.get(id).drafts?.find(item => item.id === draftId)
      if (!draft?.fileId) return send(response, 404, { error: 'No saved artifact exists for this draft.' })
      const file = await contract.call('file.get', { id: draft.fileId })
      if (file.jobId !== id || file.kind !== 'answer_draft') return send(response, 409, { error: 'The draft artifact does not belong to this job.' })
      response.setHeader('Content-Disposition', 'attachment; filename="answer-draft.txt"')
      return send(response, 200, Buffer.from(file.contentBase64, 'base64'), 'text/plain; charset=utf-8')
    }
    if (verb === 'confirmation' && method === 'GET') {
      const job = funnel.get(id)
      if (!job.manualConfirmation) return send(response, 404, { error: 'No manual submission confirmation has been recorded for this job.' })
      response.setHeader('Content-Disposition', `attachment; filename="confirmation-${id}.json"`)
      return send(response, 200, { schema: 1, buildSha: runningBuild, jobId: id, taskId: job.taskId,
        employer: job.company, title: job.title, postingUrl: job.url, submittedAt: job.submittedAt,
        manualConfirmation: job.manualConfirmation, manualResolutions: job.manualResolutions })
    }
    if (verb === 'posting' && method === 'GET') {
      const snapshot = funnel.get(id).postingSnapshot
      if (!snapshot?.fileId) return send(response, 404, { error: 'No posting text has been captured for this job.' })
      const file = await contract.call('file.get', { id: snapshot.fileId })
      if (file.jobId !== id || file.kind !== 'posting_text') return send(response, 409, { error: 'The posting snapshot does not belong to this job.' })
      response.setHeader('Content-Disposition', 'inline; filename="posting.txt"')
      return send(response, 200, Buffer.from(file.contentBase64, 'base64'), 'text/plain; charset=utf-8')
    }
    if (verb === 'connection' && method === 'GET') {
      const job = funnel.get(id)
      return send(response, 200, { url: job.url, correctedPostingUrl: job.discoveryOverride ?? null, link: job.link,
        connection: job.connection ?? null, history: job.discoveryHistory ?? [] })
    }
    if (verb === 'context' && method === 'GET') return send(response, 200, await funnel.generationContext(id, jobFeedback(id)))
    if (verb === 'prospect' && method === 'DELETE') return send(response, 200, await funnel.saveProspectCompany(id, null))
    if (!verb && method === 'PATCH') return send(response, 200, await funnel.update(id, await readBody(request)))
    if (!verb && method === 'DELETE') {
      await funnel.remove(id)
      return send(response, 200, { ok: true })
    }
    if (method === 'POST') {
      if (verb === 'intervention') return send(response, 200, await funnel.controlDiscovery(id, await readBody(request)))
      if (verb === 'prospect') return send(response, 200, await funnel.saveProspectCompany(id, await readBody(request)))
      if (verb === 'login') {
        requireSearchSession()
        const task = await funnel.openLoginTask(id)
        await focusChrome(async () => {
          const tab = await runner.openTaskTab(task.id, { forLogin: true })
          await login.change(() => login.begin(task.id, tab))
          return tab
        })
        return send(response, 200, task)
      }
      if (verb === 'focus') {
        requireSearchSession()
        const job = funnel.get(id)
        const target = job.discoveryOverride ?? job.url
        await focusChrome(() => openReviewTab(id, {
          reopen: true,
          initialize: async (tab) => {
            const blocked = rateLimitNotice(target)
            if (blocked || !searchSessionActive) {
              await tab.close().catch(() => {})
              requireSearchSession()
              throw Object.assign(new Error(blocked.detail), { status: 409 })
            }
            return tab.goto(target, { waitUntil: 'domcontentloaded', timeout: 30_000 })
          }
        }))
        return send(response, 200, { ok: true })
      }
      if (verb === 'continue-review') {
        requireSearchSession()
        await openReviewTab(id, { existingOnly: true })
        return send(response, 200, await funnel.continueReview(id))
      }
      if (verb === 'review') {
        await funnel.reviewMany([id])
        return send(response, 202, funnel.get(id))
      }
      if (verb === 'recheck') return send(response, 200, await funnel.recheck(id))
      if (verb === 'stop') return send(response, 200, await funnel.stopJob(id))
      if (verb === 'answers') return send(response, 200, await funnel.answer(id, (await readBody(request)).answers))
      if (verb === 'draft') {
        const { key } = await readBody(request)
        requireSearchSession()
        return send(response, 200, await funnel.draftQuestion(id, key, draft === draftAnswer ? draftAnswerRecord : draft, jobFeedback(id), record =>
          contract.call('file.put', { jobId: id, kind: 'answer_draft', name: `draft-${record.id}.txt`,
            contentBase64: Buffer.from(`${record.question}\n\n${record.answer}\n`).toString('base64'),
            model: record.model, requestedModel: record.requestedModel, generatedAt: record.generatedAt })))
      }
      if (verb === 'resolve') {
        const { outcome, evidence } = await readBody(request)
        if ((await contract.activeClaims()).some(claim => claim.jobId === id)) throw driveError('Stop the active writer before resolving this application outcome.')
        const alreadyConfirmed = funnel.get(id).stage === 'Submitted'
        const job = await funnel.resolve(id, outcome, evidence)
        const task = store.list().find((candidate) => candidate.id === job.taskId)
        if (outcome === 'submitted' && task && !alreadyConfirmed) await recorder?.confirm(task)
        return send(response, 200, job)
      }
    }
    return send(response, 404, { error: 'Not found.' })
  }

  async function route(request, response, url) {
    const { method } = request
    const path = url.pathname
    if (path === '/api/account-settings/google/begin' && method === 'POST') {
      const callback = `http://127.0.0.1:${server.address().port}/api/account-settings/google/callback`
      return send(response, 200, await googleMail.begin(await readBody(request, 16 * 1024), callback))
    }
    if (path === '/api/account-settings/google/callback' && method === 'GET') {
      response.setHeader('Referrer-Policy', 'no-referrer')
      response.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'; base-uri 'none'")
      if (url.host !== `127.0.0.1:${server.address().port}`) return send(response, 400, 'Use the original local Google callback.', 'text/plain')
      try {
        await googleMail.finish(url.searchParams)
        response.writeHead(303, { Location: '/#/settings/data', 'Cache-Control': 'no-store' })
        return response.end()
      } catch (error) {
        const status = Number.isInteger(error.status) && error.status >= 400 && error.status <= 599 ? error.status : 409
        return send(response, status, '<!doctype html><title>Google mailbox connection</title><h1>Google connection needs another step</h1><p>Sign-in expired, was declined, or could not verify this mailbox. Your previous connection was kept.</p><p><a href="/#/settings/data">Return to Data &amp; API and retry</a></p>', 'text/html; charset=utf-8')
      }
    }
    if (path === '/api/account-settings' && method === 'GET') return send(response, 200, mailbox.status())
    if (path === '/api/account-settings' && method === 'PATCH') return send(response, 200, await mailbox.update(await readBody(request, 64 * 1024)))
    if (path === '/api/account-settings/test' && method === 'POST') return send(response, 200, await mailbox.check())
    if (method === 'GET' && path === '/workstation') return send(response, 200, workstationToolsHtml, 'text/html; charset=utf-8')
    if (method === 'GET' && ['/', '/index.html', '/funnel'].includes(path)) {
      if (path !== '/funnel' && url.searchParams.has('jobTools')) {
        response.writeHead(302, { Location: '/workstation' + url.search, 'Cache-Control': 'no-store' })
        return response.end()
      }
      return send(response, 200, await readFile(resolve(here, 'public/funnel.html'), 'utf8'), 'text/html; charset=utf-8')
    }
    if (method === 'GET' && path === '/api') return send(response, 200, API_DESCRIPTION)
    if (method === 'GET' && path === '/api/health') return send(response, 200, {
      schema: 1, name: 'job-apply-bot', status: 'ok', buildSha: runningBuild, startedAt, pid: process.pid,
      chrome: { connected: Boolean(runner.browser?.connected), endpoint: 'http://localhost:9222' },
      extensionClaims: { configured: Boolean(extensionClaims?.extensionId && extensionClaims?.token) },
      coverLetter: coverLetter.status(),
      accounts: { signupEnabled: mailbox.status().signup.enabled, mailEnabled: mailbox.status().mail.enabled, mailCredentialSet: mailbox.status().mail.credentialSet },
      jobs: funnel.list().length, tasks: store.list().length
    })
    if (method === 'GET' && path === '/api/state') {
      return send(response, 200, { tasks: store.list(), runner: runner.state(), searchSession: searchSession(), logs: runner.logs.slice(-100), frame: runner.lastFrame })
    }
    if (method === 'GET' && path === '/api/logs') return send(response, 200, runner.logs)
    if (method === 'POST' && path === '/api/chrome/open') {
      await focusChrome(async () => {
        const browser = await runner.getBrowser({ reopen: true })
        return profileTabs.open('workstation-profile', browser, {
          restore: async () => (await browser.pages()).find(page => page.url().startsWith(CHROME_PROFILE_URL)),
          initialize: page => page.goto(CHROME_PROFILE_URL, { waitUntil: 'domcontentloaded' })
        })
      })
      return send(response, 200, { ok: true })
    }
    if (path === '/api/settings' && method === 'GET') return send(response, 200, review.settings())
    if (path === '/api/settings' && method === 'PATCH') return send(response, 200, await review.setSettings(await readBody(request)))
    if (path === '/api/search-session' && method === 'GET') return send(response, 200, searchSession())
    if (method === 'POST' && ['/api/search-session/start', '/api/search-session/end'].includes(path)) {
      const active = path.endsWith('/start')
      if (searchSessionActive !== active) searchSessionRevision++
      searchSessionActive = active
      funnel.setDiscoveryPaused(!searchSessionActive)
      if (!searchSessionActive) runner.pause()
      if (!searchSessionActive) { previewRevision++; kedsterPreviews.clear() }
      imports.wake()
      const session = searchSession()
      broadcast('search-session', session)
      return send(response, 200, session)
    }
    if (method === 'GET' && path === '/api/job-search/preferences') {
      return send(response, 200, await readSearchPreferences(profilePath ?? 'profile.json'))
    }
    if (method === 'POST' && path === '/api/job-search') {
      const body = await readBody(request)
      requireSearchSession()
      return send(response, 200, await searchJobs(body))
    }
    if (method === 'GET' && path === '/api/frame.jpg') {
      if (!runner.lastFrame) return send(response, 404, { error: 'No frame yet.' })
      return send(response, 200, Buffer.from(runner.lastFrame.data, 'base64'), 'image/jpeg')
    }
    if (method === 'GET' && path === '/api/events') {
      response.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' })
      response.write(`event: state\ndata: ${JSON.stringify(runner.state())}\n\n`)
      response.write(`event: search-session\ndata: ${JSON.stringify(searchSession())}\n\n`)
      clients.add(response)
      request.on('close', () => clients.delete(response))
      return
    }
    if (method === 'GET' && path === '/api/tasks') return send(response, 200, store.list())
    if (method === 'POST' && path === '/api/tasks') {
      const task = await store.create(await readBody(request))
      if (task.status === 'queued') startRunner()
      return send(response, 201, task)
    }
    if (method === 'POST' && path === '/api/queue/start') {
      requireSearchSession()
      startRunner()
      return send(response, 202, runner.state())
    }
    if (method === 'POST' && path === '/api/queue/pause') {
      runner.pause()
      return send(response, 200, runner.state())
    }

    if (path.startsWith('/api/funnel')) return funnelRoute(request, response, method, path, url.searchParams)

    const image = path.match(/^\/api\/tasks\/([0-9a-f-]{36})\/screenshots\/([0-9a-f-]{36})$/)
    if (image && method === 'GET') {
      const bytes = await review.image(store.get(image[1]), image[2])
      if (!bytes) return send(response, 404, { error: 'Screenshot not found.' })
      return send(response, 200, bytes, 'image/jpeg')
    }
    const match = path.match(/^\/api\/tasks\/([0-9a-f-]{36})(?:\/([a-z-]+))?$/)
    if (match) {
      const [, id, verb] = match
      if (verb === 'login' && method === 'POST') {
        const body = await readBody(request, 4096)
        if (body.operation === 'failure') return send(response, 200, await login.change(() => login.markFailure(store.get(id), body.reason)))
        requireSearchSession()
        if (body.operation === 'fill') return send(response, 200, await runner.fillSavedLogin(id))
        if (body.operation === 'record') {
          await focusChrome(async () => {
            const tab = await runner.openTaskTab(id, { forLogin: true })
            await login.change(() => login.begin(id, tab))
            return tab
          })
          return send(response, 200, { ok: true })
        }
        throw Object.assign(new Error('Choose a task login operation.'), { status: 400 })
      }
      if (verb === 'screenshots' && method === 'POST') return send(response, 201, await runner.captureReviewPage(id, { manual: true }))
      if (verb === 'trace' && (method === 'GET' || method === 'POST')) {
        if (!recorder) return send(response, 409, { error: 'Recording is unavailable in this workstation session.' })
        return send(response, 200, await recorder.review(store.get(id), method === 'POST' ? await readBody(request) : undefined))
      }
      if (verb === 'correction') {
        const task = store.get(id)
        assertCorrectionEligible(task)
        if (method === 'GET') return send(response, 200, await runner.correctionFields(id))
        if (method === 'POST') {
          if (feedback.pendingCategories(task).length) {
            throw Object.assign(new Error('Resolve outstanding feedback notes before rerunning.'), { status: 409 })
          }
          const body = await readBody(request)
          const correction = { ...await runner.selectCorrection(id, body.token, body.number, body.value), taskUrl: task.url }
          const queued = await store.queueCorrection(id, correction)
          startRunner()
          return send(response, 202, queued)
        }
      }
      if (verb === 'feedback') {
        const task = store.get(id)
        if (method === 'GET') return send(response, 200, feedback.forTask(task))
        if (method === 'POST') {
          const body = await readBody(request)
          if (body.operation === 'add') await feedback.add(task, body)
          else await feedback.update(task, body.id, body.operation)
          return send(response, 200, feedback.forTask(task))
        }
      }
      if (verb === 'inventory') {
        store.get(id)
        if (method === 'GET') return send(response, 200, await runner.pageInventories.get(id))
        if (method === 'POST') return send(response, 200, await runner.capturePage(id))
      }
      if (verb === 'validation' && method === 'POST') {
        store.get(id)
        return send(response, 200, await runner.validatePage(id))
      }
      if (verb === 'train' && method === 'POST') {
        const body = await readBody(request)
        if (body.operation === 'frame') return send(response, 200, await runner.trainingFrame(id))
        if (body.operation === 'select') return send(response, 200, await runner.selectTrainingField(id, body.x, body.y, body.frameToken))
        if (body.operation === 'apply') {
          requireSearchSession()
          return send(response, 200, await runner.applyTraining(id, body.token, body.value, body.save))
        }
        if (body.operation === 'forget') {
          await runner.forgetTraining(id, body.token)
          return send(response, 200, { ok: true })
        }
        throw new Error('Unknown training operation.')
      }
      if (verb === 'context' && method === 'GET') {
        const task = store.get(id)
        const pages = pageHistory(discoveryPages(task), await runner.pageInventories.get(id))
        const context = taskContext(task, runner.state(), summarizePage(pages), feedback.pendingCategories(task), { pages, notes: feedback.priorityContext(task) })
        return send(response, 200, { ...context, pages })
      }
      if (verb === 'advise' && method === 'POST') {
        requireSearchSession()
        const task = store.get(id)
        const snapshot = JSON.stringify(task)
        const feedbackRevision = feedback.revision
        const captured = await runner.pageInventories.get(id)
        const discovered = discoveryPages(task)
        const pages = pageHistory(discovered, captured)
        const result = await adviseTask(task, runner.state(), masterPlanner, summarizePage(pages), feedback.pendingCategories(task), { pages, notes: feedback.priorityContext(task) })
        const current = store.get(id)
        const latestCaptured = await runner.pageInventories.get(id)
        const latestDiscovered = discoveryPages(current)
        const latestPages = pageHistory(latestDiscovered, latestCaptured)
        const context = taskContext(current, runner.state(), summarizePage(latestPages), feedback.pendingCategories(current), { pages: latestPages, notes: feedback.priorityContext(current) })
        if (latestCaptured !== captured || latestDiscovered !== discovered || feedback.revision !== feedbackRevision || JSON.stringify(current) !== snapshot || JSON.stringify(context) !== JSON.stringify(result.context)) {
          throw Object.assign(new Error('Task changed while the master was planning; request a new recommendation.'), { status: 409 })
        }
        return send(response, 200, { ...result, context })
      }
      if (!verb && method === 'GET') return send(response, 200, store.get(id))
      if (!verb && method === 'PATCH') return send(response, 200, await store.update(id, await readBody(request)))
      if (!verb && method === 'DELETE') {
        const task = store.get(id)
        if (task.status === 'queued' || (task.status === 'awaiting_approval' && !task.submitAttempted)) await runner.stop(id)
        const job = funnel.list().find((item) => item.taskId === id)
        if (job) await funnel.remove(job.id)
        else await store.remove(id)
        return send(response, 200, { ok: true })
      }
      if (method === 'POST') {
        if (verb === 'actions') {
          const task = store.get(id)
          const next = [...task.actions.map(({ id: _id, status: _s, error: _e, ...rest }) => rest)]
          const body = await readBody(request)
          normalizeAction(body)
          next.push(body)
          return send(response, 201, await store.update(id, { actions: next }))
        }
        if (verb === 'queue') {
          const task = await store.enqueue(id)
          startRunner()
          return send(response, 202, task)
        }
        if (verb === 'account') {
          const body = await readBody(request, 2048)
          if (body.operation === 'reveal') return send(response, 200, await accounts.reveal(id))
          if (body.operation !== 'reset-completed') throw Object.assign(new Error('Choose a supported account operation.'), { status: 400 })
          const job = funnel.list().find(job => job.taskId === id)
          if ((await contract.activeClaims()).some(claim => claim.jobId === (job?.id ?? id))) throw driveError('Stop the active account writer before recording a password reset.')
          return send(response, 200, await accounts.resetCompleted(id, body.confirmed))
        }
        if (verb === 'stop') {
          await runner.stop(id)
          return send(response, 200, store.get(id))
        }
        if (verb === 'park') return send(response, 200, await runner.parkTask(id))
        if (verb === 'pause') return send(response, 202, runner.pauseTask(id))
        if (verb === 'manual-step') {
          const { message } = await readBody(request)
          return send(response, 200, await store.rememberManualStep(id, message))
        }
        if (verb === 'approve') {
          requireSearchSession()
          await runner.approve(id)
          return send(response, 200, store.get(id))
        }
        if (verb === 'focus') {
          requireSearchSession()
          await focusChrome(() => runner.openTaskTab(id))
          return send(response, 200, { ok: true })
        }
        if (verb === 'reject') {
          await runner.reject(id)
          return send(response, 200, store.get(id))
        }
      }
    }
    return send(response, 404, { error: 'Not found.' })
  }

  const server = createServer(async (request, response) => {
    try {
      // Reject DNS-rebinding and cross-site requests; this API controls a real browser.
      const host = request.headers.host ?? ''
      if (!LOCAL_HOSTS.has(host.replace(/:\d+$/, ''))) return send(response, 403, { error: 'Forbidden host.' })
      const origin = request.headers.origin
      if (request.url === '/api/extension-claims') {
        if (claimGateway.authorize(request, response)) return
        return send(response, 200, await claimGateway.call(await readBody(request, 8192)))
      }
      if (request.url === '/api/login-recorder') {
        if (origin !== LOGIN_EXTENSION) return send(response, 403, { error: 'Open the workstation login recorder extension.' })
        response.setHeader('Access-Control-Allow-Origin', LOGIN_EXTENSION)
        response.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS')
        response.setHeader('Access-Control-Allow-Headers', 'Content-Type')
        if (request.method === 'OPTIONS') { response.writeHead(204); return response.end() }
        if (request.method !== 'POST') return send(response, 405, { error: 'Use POST for login recorder operations.' })
        requireSearchSession()
        return send(response, 200, await login.extension(await readBody(request, 8192)))
      }
      if (origin && request.method !== 'GET' && new URL(origin).host !== host) {
        return send(response, 403, { error: 'Cross-origin requests are not allowed.' })
      }
      await route(request, response, new URL(request.url, `http://${host}`))
    } catch (error) {
      send(response, error.status ?? 400, { error: error.message, ...(error.blocked && { blocked: error.blocked }) })
    }
  })

  const coverLetter = createCoverLetterMonitor({ managed: coverLetterManagedPath })
  void coverLetter.check()

  const close = async () => {
    coverLetter.close()
    googleMail.close()
    mailbox.close()
    clearInterval(claimReaper)
    for (const client of clients) client.end()
    clients.clear()
    importsReady = false
    await imports.close()
    await funnel.closeDiscovery()
    await runner.close()
    server.closeAllConnections?.()
    await new Promise((done) => server.close(done))
  }
  return { server, store, runner, funnel, contract, mailbox, accounts, close }
}

async function main() {
  const port = Number(process.env.PORT ?? 3000)
  const app = await createApp({
    dataFile: resolve(process.env.DATA_FILE ?? 'data/tasks.json'),
    traceRoot: resolve('traces'),
    coverLetterManagedPath: process.env.COVERLETTER_MANAGED_PATH,
    profilePath: process.env.PROFILE ?? 'profile.json',
    extensionClaims: { extensionId: process.env.WORKSTATION_CLAIM_EXTENSION_ID, token: process.env.WORKSTATION_CLAIM_TOKEN },
    reopenBrowser: openWorkstationChrome,
    aiAssist: process.env.AI_ASSIST === '1',
    reportFailure: createFailureReporter(process.env.GITHUB_ERROR_REPORT_REPO),
    discoveryProxies: configuredDiscoveryProxies(process.env.JOB_DISCOVERY_PROXIES),
    manualSearchSession: process.env.JOB_SEARCH_MANUAL_SESSION === '1',
    lookupPosting: process.env.JOB_DISCOVERY_LOOKUP === '0' ? undefined : searchPublicPosting,
    applicationLimit: Number(process.env.APPLICATIONS_PER_HOUR ?? 5),
    fieldDelay: Number(process.env.FIELD_DELAY_MS ?? 250),
    emailWait: Number(process.env.EMAIL_VERIFICATION_WAIT_MS ?? 90_000),
    kedsterMcp: process.env.JOB_APPLY_MCP_URL ? {
      endpoint: process.env.JOB_APPLY_MCP_URL, token: process.env.JOB_APPLY_MCP_TOKEN
    } : undefined
  })
  app.runner.on('log', ({ time, level, message }) => {
    const output = level === 'error' ? console.error : level === 'warn' ? console.warn : console.log
    output(`[${time}] ${message}`)
  })
  app.server.listen(port, '127.0.0.1', () => {
    console.log(`Workstation ready at http://127.0.0.1:${port}`)
  })
  const stop = () => app.close().finally(() => process.exit(0))
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error.message)
    process.exitCode = 1
  })
}
