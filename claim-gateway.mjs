import { createHash, timingSafeEqual } from 'node:crypto'
import { findChromePage } from './chrome.mjs'
import { urlKey } from './funnel.mjs'
import { assertHttpUrl } from './tasks.mjs'

const fail = (status, message) => Object.assign(new Error(message), { status })
const tools = new Set(['claim.acquire', 'claim.renew', 'claim.release'])
const digest = value => createHash('sha256').update(value).digest()

/** A narrow, opt-in entry to the same lease store used by Runner. */
export function createClaimGateway({ contract, runner, funnel, extensionId, token, available = () => true }) {
  const configured = Boolean(extensionId || token)
  if (configured && (!/^[a-p]{32}$/.test(extensionId ?? '') || typeof token !== 'string' || token.length < 32 || /[\r\n]/.test(token))) {
    throw new Error('Extension claims require a Chrome extension ID and a separate credential of at least 32 characters.')
  }
  const origin = configured ? `chrome-extension://${extensionId}` : null
  return {
    authorize(request, response) {
      if (!configured) throw fail(403, 'Extension claim access is not configured.')
      if (request.headers.origin !== origin) throw fail(403, 'Open the configured claim client extension.')
      response.setHeader('Access-Control-Allow-Origin', origin)
      response.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS')
      response.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization')
      response.setHeader('Vary', 'Origin')
      if (request.method === 'OPTIONS') { response.writeHead(204); response.end(); return true }
      if (request.method !== 'POST') throw fail(405, 'Use POST for claim operations.')
      if (!timingSafeEqual(digest(request.headers.authorization ?? ''), digest(`Bearer ${token}`))) {
        throw fail(401, 'The extension claim credential is missing or invalid.')
      }
      return false
    },
    async call(envelope) {
      if (!configured) throw fail(403, 'Extension claim access is not configured.')
      if (envelope?.v !== 1 || envelope?.schema !== 1 || !tools.has(envelope.tool)) throw fail(400, 'Use a version 1 claim operation.')
      const input = envelope.input
      if (!input || typeof input !== 'object' || Array.isArray(input) ||
          !((typeof input.jobId === 'string' && input.jobId && input.jobId.length <= 200 && input.jobUrl === undefined) ||
            (envelope.tool === 'claim.acquire' && input.jobId === undefined && typeof input.jobUrl === 'string' && input.jobUrl.length <= 8192)) ||
          typeof input.tabId !== 'string' || !/^\d{1,12}$/.test(input.tabId) ||
          typeof input.targetId !== 'string' || !input.targetId || input.targetId.length > 200) {
        throw fail(400, 'A job ID, Chrome tab ID, and CDP target ID are required.')
      }
      if (input.review !== undefined && (envelope.tool !== 'claim.release' || !['prepared', 'interrupted'].includes(input.review))) {
        throw fail(400, 'Use a supported release review reason.')
      }
      let job
      if (input.jobId) job = funnel.get(input.jobId)
      else {
        const key = urlKey(assertHttpUrl(input.jobUrl))
        const matches = funnel.list().filter(item => [item.url, item.discovery?.applicationUrl].filter(Boolean).some(url => urlKey(url) === key))
        const queued = matches.filter(item => item.stage === 'Queued')
        if (!matches.length) throw fail(404, 'Import this posting into the Funnel, then queue it before filling.')
        if (queued.length !== 1) throw fail(409, 'Queue one matching job in the Funnel before filling this tab.')
        job = queued[0]
      }
      const context = { extensionClientId: extensionId, clientTabId: input.tabId, canAcquire: available }
      let result
      if (envelope.tool === 'claim.acquire') {
        if (!available()) throw fail(409, 'Start a search session before claiming a job.')
        if (job.stage !== 'Queued') throw fail(409, 'Queue this job in the Funnel before claiming it.')
        const page = await findChromePage(await runner.getBrowser(), input.targetId)
        if (!page || ![job.url, job.discovery?.applicationUrl].filter(Boolean).some(url => urlKey(url) === urlKey(page.url()))) {
          throw fail(409, 'The Chrome target is not the queued application tab.')
        }
        result = await contract.call(envelope.tool, { jobId: job.id, tabId: input.targetId,
          host: new URL(job.url).hostname, writer: 'extension' }, context)
      } else {
        if (envelope.tool === 'claim.renew' && !available()) throw fail(409, 'The search session has ended.')
        if (input.review) context.reviewReason = input.review === 'prepared'
          ? 'The Chrome extension prepared this application. Review the original tab and confirm the outcome.'
          : 'The Chrome extension stopped before completing its work. Review the original tab before retrying.'
        result = await contract.call(envelope.tool, { jobId: job.id, tabId: input.targetId, token: input.claimToken }, context)
        if (input.review) await contract.reapExpiredClaims()
      }
      return { v: 1, schema: 1, result }
    }
  }
}
