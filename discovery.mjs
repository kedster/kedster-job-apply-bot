import { parseGreenhouse } from './greenhouse.mjs'
import { connectChrome, releaseChrome } from './chrome.mjs'
import { applicationEntry, identifyApplication, sameApplication } from './application-entry.mjs'
import { inspectPage } from './page-inventory.mjs'
import { browserGate, GATE_MESSAGES } from './browser-gates.mjs'
import { visiblePageText } from './generation-context.mjs'
import { cleanQuestionLabel } from './applicant-context.mjs'

const USER_AGENT = 'Mozilla/5.0 (compatible; job-apply-bot/1.0; posting check)'
const MAX_HTML = 500_000
const LIST_LIMIT = 25
const DESCRIPTION_LIMIT = 24_000

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', rsquo: "'", lsquo: "'", ndash: '-', mdash: '-' }
const decode = (value) => value
  .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
  .replace(/&#x([0-9a-f]+);/gi, (_, code) => String.fromCodePoint(parseInt(code, 16)))
  .replace(/&([a-z]+);/gi, (match, name) => ENTITIES[name.toLowerCase()] ?? match)

/** Convert HTML to readable text with one line per block and "- " for list items. */
export function htmlToText(html) {
  return decode(String(html)
    .replace(/<(script|style|noscript|svg)\b[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<li\b[^>]*>/gi, '\n- ')
    .replace(/<\/(p|div|h[1-6]|ul|ol|tr|section|article|header|footer|label|form)>|<br\s*\/?>/gi, '\n')
    .replace(/<[^>]*>/g, ' '))
    .split('\n')
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .join('\n')
}

const CLOSED_TEXT = /\b(no longer (available|accepting applications|open)|(job|position|posting|role) (is |has been |was )?(no longer available|closed|filled|expired)|this (job|position|posting|role) (has )?(expired|closed|been filled)|applications? (for this (job|position) )?(are|is) closed)\b/i
const SIGN_IN_PATH = /\/(log-?in|sign-?in|sso|auth|oauth|authenticate)(\/|$)/i

/** Classify a fetched page and record its retry time when the site asks for a pause. */
export function classifyResponse({ status, finalUrl = '', html = '', retryAfter, visibleForm = false }) {
  if (status === 404) return { status: 'broken', detail: 'The page returned 404 Not Found.' }
  if (status === 410) return { status: 'closed', detail: 'The page returned 410 Gone; the posting was removed.' }
  if (status === 401) return { status: 'sign_in', detail: 'The page requires sign-in (HTTP 401).' }
  if ([403, 407, 451].includes(status)) return { status: 'unverified', accessRestricted: true, detail: `Access was denied (HTTP ${status}).` }
  if (status === 429) {
    const now = Date.now()
    const parsed = /^\d+$/.test(retryAfter ?? '') ? now + Number(retryAfter) * 1000 : Date.parse(retryAfter)
    return { status: 'unverified', detail: 'Temporary failure (HTTP 429).', retryable: true, rateLimited: true,
      retryAt: Math.max(now + 60_000, Number.isFinite(parsed) ? parsed : now + 300_000) }
  }
  if (status === 408 || status >= 500) {
    return { status: 'unverified', detail: `Temporary failure (HTTP ${status}).`, retryable: true }
  }
  if (status >= 400) return { status: 'broken', detail: `The page returned HTTP ${status}.` }
  if (/[?&]error=true\b/.test(finalUrl)) return { status: 'closed', detail: 'The job board redirected to its closed-posting page.' }
  let path = ''
  try { path = new URL(finalUrl).pathname } catch { /* keep empty */ }
  if (SIGN_IN_PATH.test(path)) return { status: 'sign_in', detail: 'The link redirected to a sign-in page.' }
  const text = htmlToText(html)
  const heading = htmlToText((html.match(/<(?:title|h1)\b[^>]*>[\s\S]*?<\/(?:title|h1)>/gi) ?? []).slice(0, 4).join(' '))
  if (/verify (?:that )?you(?: are|.re) human|checking your browser|just a moment|access denied|request blocked/i.test(heading)) {
    return { status: 'unverified', accessRestricted: true, detail: 'The site presented an access or verification screen.' }
  }
  if (CLOSED_TEXT.test(text)) return { status: 'closed', detail: 'The page says the posting is closed or no longer available.' }
  if (!visibleForm && /type=["']?password/i.test(html) && /sign in|log in/i.test(text) && !/"JobPosting"/.test(html)) {
    return { status: 'sign_in', detail: 'The page asks you to sign in before showing the posting.' }
  }
  return { status: 'valid', detail: 'The posting page is reachable.' }
}

export async function fetchPostingPage(url, fetchImpl = fetch, timeout = 7000, redirect = 'follow') {
  const response = await fetchImpl(url, {
    redirect,
    signal: AbortSignal.timeout(timeout),
    headers: { 'User-Agent': USER_AGENT, Accept: 'text/html,application/json;q=0.9,*/*;q=0.5' }
  })
  let html = ''
  let truncated = false
  if (response.body?.getReader) {
    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let bytes = 0
    for (;;) {
      const { value, done } = await reader.read()
      if (done) { html += decoder.decode(); break }
      const remaining = MAX_HTML - bytes
      html += decoder.decode(value.subarray(0, remaining), { stream: true })
      bytes += value.length
      if (bytes > MAX_HTML) { truncated = true; await reader.cancel().catch(() => {}); break }
    }
  } else if (response.text) {
    const body = await response.text()
    html = body.slice(0, MAX_HTML)
    truncated = body.length > MAX_HTML
  }
  return { status: response.status, finalUrl: response.url || url, html, truncated,
    retryAfter: response.headers?.get?.('retry-after'), location: response.headers?.get?.('location') }
}

const greenhouseApi = ({ token, jobId }, questions = false) =>
  `https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(token)}/jobs/${encodeURIComponent(jobId)}${questions ? '?questions=true' : ''}`

/** Validate one posting link. Never throws; returns {status, detail}. */
export async function defaultCheckLink(url, { fetchImpl = fetch, timeout = 10_000 } = {}) {
  try {
    const board = parseGreenhouse(url)
    if (board) {
      const api = await fetchPostingPage(greenhouseApi(board), fetchImpl, timeout).catch(() => null)
      if (api?.status === 200) return { status: 'valid', detail: 'The posting is on its Greenhouse board.' }
      if (api?.status === 404) return { status: 'closed', detail: 'The posting is no longer on its Greenhouse board.' }
      if (api?.status === 429) return classifyResponse(api)
    }
    return classifyResponse(await fetchPostingPage(url, fetchImpl, timeout))
  } catch (error) {
    const code = error.cause?.code ?? error.code ?? ''
    if (code === 'ENOTFOUND') return { status: 'broken', detail: 'The domain name could not be found.' }
    if (code === 'ECONNREFUSED') return { status: 'broken', detail: 'The server refused the connection.' }
    if (/CERT|SSL|TLS/.test(code)) return { status: 'broken', detail: `The site has a certificate problem (${code}).` }
    return { status: 'unverified', retryable: error.name === 'TimeoutError' || ['ECONNRESET', 'EAI_AGAIN', 'ETIMEDOUT'].includes(code),
      detail: `Could not reach the page (${error.name === 'TimeoutError' ? 'timed out' : error.message}). Rerun validation later.` }
  }
}

/** Read public posting data. Chrome is still used to confirm the live form controls. */
export async function readPublicPosting(url, { request = (target) => fetchPostingPage(target, fetch, 7000, 'manual'), cooldown = () => null } = {}) {
  const read = async (target) => {
    for (let redirects = 0; redirects < 3; redirects++) {
      const blocked = cooldown(target)
      if (blocked) return { link: blocked }
      const response = await request(target)
      if (!(response.status >= 300 && response.status < 400)) {
        return { response, link: { ...classifyResponse(response), limitedOrigin: new URL(response.finalUrl || target).origin } }
      }
      if (!response.location || !URL.canParse(response.location, target)) break
      const next = new URL(response.location, target)
      if (next.username || next.password || (next.origin !== new URL(target).origin && !sameApplication(target, next.href))) {
        return { link: { status: 'unverified', accessRestricted: true, detail: 'The public request redirected to a different site.' } }
      }
      const redirectStatus = classifyResponse({ status: 200, finalUrl: next.href })
      if (redirectStatus.status !== 'valid') return { link: redirectStatus }
      target = next.href
    }
    return { link: { status: 'unverified', detail: 'The posting returned an incomplete redirect chain.' } }
  }
  const route = identifyApplication(url)
  if (route?.provider === 'greenhouse') {
    const api = await read(greenhouseApi(parseGreenhouse(url), true)).catch(() => null)
    if (api?.link.status === 'broken' && api.response?.status === 404) {
      return { link: { ...api.link, status: 'closed', detail: 'The posting is no longer on its Greenhouse board.' }, source: 'Greenhouse API' }
    }
    if (api?.link.rateLimited || api?.link.deferred || api?.link.accessRestricted || api?.link.status === 'sign_in' || api?.link.status === 'closed') {
      return { link: api.link, source: 'Greenhouse API' }
    }
    if (api?.link.status === 'valid') {
      let record
      try { record = JSON.parse(api.response.html) } catch { /* use the public posting page if JSON was unavailable */ }
      if (record && typeof record.title === 'string' && String(record.id) === parseGreenhouse(url).jobId) {
        const { questions: _questions, ...posting } = fromGreenhouse(record, url)
        return { link: { ...api.link, detail: 'The posting is on its Greenhouse board.' }, posting, source: 'Greenhouse API' }
      }
    }
  }
  const { response, link } = await read(url)
  if (link.status !== 'valid') return { link, source: 'Public posting' }
  const finalUrl = response.finalUrl || url
  if (new URL(finalUrl).origin !== new URL(url).origin && !sameApplication(url, finalUrl)) {
    return { link: { status: 'unverified', detail: 'The public request redirected to a different site.' }, source: 'Public posting' }
  }
  if (route && identifyApplication(finalUrl) && !sameApplication(url, finalUrl)) {
    return { link: { status: 'unverified', detail: 'The public request redirected to a different posting.' }, source: 'Public posting' }
  }
  const { questions: _questions, ...posting } = extractPosting(response.html, finalUrl, [])
  return { link, posting: { ...posting, descriptionTruncated: Boolean(response.truncated || posting.descriptionTruncated) }, source: 'Public posting' }
}

export const slug = (value) => String(value).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 80) || 'question'

/** Map common contact/résumé questions to profile.values keys. */
export function standardProfileKey({ name = '', label = '', type = 'text' }) {
  const hint = `${name} ${label}`.toLowerCase()
  if (type === 'file') return /resume|\bcv\b|curriculum/.test(hint) ? 'resume' : null
  if (/first[ _-]?name|given[ _-]?name/.test(hint)) return 'firstName'
  if (/last[ _-]?name|family[ _-]?name|surname/.test(hint)) return 'lastName'
  if (/e-?mail/.test(hint)) return 'email'
  if (/phone|mobile|telephone/.test(hint)) return 'phone'
  const contact = {
    city: /^(?:(?:applicant |current )?city|city of residence)$/,
    state: /^(?:state|province|state\s*\/\s*province|state or province)$/,
    postalCode: /^(?:zip|zip code|postal code|zipcode|postalcode)$/,
    country: /^(?:(?:applicant |current )?country|country of residence)$/,
    location: /^(?:(?:current |home )?location|where are you (?:currently )?(?:located|based)\??)$/,
    linkedin: /^(?:linkedin|linkedin profile|linkedin url|linkedin profile url)$/,
    website: /^(?:personal website|website|portfolio|portfolio url|website url)$/
  }
  for (const [key, pattern] of Object.entries(contact)) {
    if ([label, name].some((value) => pattern.test(cleanQuestionLabel(value).toLowerCase().replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim()))) return key
  }
  return null
}

const SAFE_ID = /^[\w:.-]+$/
function buildQuestions(raw) {
  const used = new Set()
  return raw.map(({ name, label, required, type, selector }) => {
    let key = slug(label || name)
    for (let n = 2; used.has(key); n++) key = `${slug(label || name)}-${n}`
    used.add(key)
    const fillable = ['text', 'textarea', 'file'].includes(type)
    return {
      key,
      label: String(label || name).slice(0, 300),
      required: Boolean(required),
      type,
      selector: ['select', 'combobox'].includes(type) ? selector ?? null
        : fillable ? selector ?? (name && SAFE_ID.test(name) ? `[id="${name}"]` : null) : null,
      profileKey: standardProfileKey({ name, label, type })
    }
  })
}

const HEADING = {
  responsibilities: /^(key |core |main |your )?(responsibilities|what you('ll| will) do|the role|in this role|your (role|impact)|day[- ]to[- ]day|duties)\b/i,
  qualifications: /^(minimum |basic |preferred |required )?(qualifications|requirements|what you('ll| will) bring|what you bring|who you are|about you|skills|nice to have|you have)\b/i,
  other: /^(about( us| the (company|team))?|benefits|perks|compensation|salary|why (join|us)|equal opportunity|how to apply|our (values|mission)|what we offer)\b/i
}

/** Pull responsibility and qualification bullets out of plain text. */
export function extractSections(text) {
  const result = { responsibilities: [], qualifications: [] }
  let current = null
  for (const raw of text.replace(/[’‘]/g, "'").split('\n')) {
    const line = raw.replace(/:$/, '').trim()
    const plain = line.replace(/^- /, '')
    if (line.length <= 80 && !line.startsWith('- ')) {
      const kind = Object.keys(HEADING).find((name) => HEADING[name].test(plain))
      if (kind) { current = kind === 'other' ? null : kind; continue }
    }
    if (current && plain.length > 3 && result[current].length < LIST_LIMIT) result[current].push(plain.slice(0, 500))
  }
  return result
}

function remotePolicy(text, telecommute) {
  if (telecommute) return 'Remote'
  const match = text.match(/\b(fully remote|remote[- ]first|hybrid|on-?site|in[- ]office|remote)\b/i)
  return match ? match[1].replace(/^./, (c) => c.toUpperCase()) : null
}

function finish(found, url) {
  const unknown = []
  const scalar = (name) => {
    const value = typeof found[name] === 'string' ? found[name].trim() : ''
    if (!value) unknown.push(name)
    return value ? value.slice(0, 300) : 'unknown'
  }
  const list = (name) => {
    if (!found[name]?.length) unknown.push(name)
    return found[name] ?? []
  }
  const posting = {
    company: scalar('company'),
    title: scalar('title'),
    location: scalar('location'),
    remotePolicy: scalar('remotePolicy'),
    description: found.description?.slice(0, DESCRIPTION_LIMIT) ?? '',
    descriptionSource: found.descriptionSource ?? null,
    descriptionTruncated: Boolean(found.descriptionTruncated) || (found.description?.length ?? 0) > DESCRIPTION_LIMIT,
    employmentTypes: found.employmentTypes ?? [],
    postedAt: found.postedAt ?? null,
    applyBy: found.applyBy ?? null,
    salary: found.salary ?? null,
    responsibilities: list('responsibilities'),
    qualifications: list('qualifications'),
    questions: buildQuestions(found.questions ?? [])
  }
  if (!posting.questions.length) unknown.push('applicationQuestions')
  return { ...posting, unknown, sourceUrl: url, checkedAt: new Date().toISOString() }
}

/** Map a Greenhouse job-board API response (with questions) into a discovery record. */
export function fromGreenhouse(json, url) {
  const text = htmlToText(decode(json.content ?? ''))
  const sections = extractSections(text)
  const questions = (json.questions ?? []).flatMap((q) => {
    const field = q.fields?.[0]
    if (!field) return []
    const type = { input_text: 'text', textarea: 'textarea', input_file: 'file' }[field.type] ?? 'select'
    return [{ name: field.name, label: q.label, required: q.required, type }]
  })
  return finish({
    company: json.company_name,
    title: json.title,
    location: json.location?.name,
    remotePolicy: remotePolicy(`${json.location?.name ?? ''} ${text}`),
    description: text,
    descriptionSource: 'Greenhouse posting',
    postedAt: typeof json.first_published === 'string' ? json.first_published : null,
    ...sections,
    questions
  }, url)
}

const attributes = (tag) => {
  const attrs = {}
  for (const [, name, , dq, sq, bare] of tag.matchAll(/([\w:-]+)(?:\s*=\s*("([^"]*)"|'([^']*)'|([^\s>]+)))?/g)) {
    attrs[name.toLowerCase()] ??= dq ?? sq ?? bare ?? ''
  }
  return attrs
}

function jobPostingLd(html) {
  for (const [, body] of html.matchAll(/<script[^>]+application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)) {
    try {
      const stack = [JSON.parse(body)]
      while (stack.length) {
        const node = stack.pop()
        if (Array.isArray(node)) stack.push(...node)
        else if (node && typeof node === 'object') {
          const types = [].concat(node['@type'] ?? [])
          if (types.includes('JobPosting')) return node
          if (node['@graph']) stack.push(node['@graph'])
        }
      }
    } catch { /* ignore malformed JSON-LD */ }
  }
  return null
}

function ldLocation(posting) {
  const places = [].concat(posting.jobLocation ?? [])
  const parts = places.map((place) => {
    const a = place.address ?? {}
    const country = typeof a.addressCountry === 'object' ? a.addressCountry?.name : a.addressCountry
    return [a.addressLocality, a.addressRegion, country].filter(Boolean).join(', ')
  }).filter(Boolean)
  return parts.join('; ')
}

function ldSalary(salary) {
  const amount = salary?.value
  const min = amount?.minValue ?? amount?.value ?? amount
  const max = amount?.maxValue ?? amount?.value ?? amount
  if (!Number.isFinite(min) && !Number.isFinite(max)) return null
  return { currency: typeof salary.currency === 'string' ? salary.currency.slice(0, 20) : null,
    min: Number.isFinite(min) ? min : null, max: Number.isFinite(max) ? max : null,
    unit: typeof amount?.unitText === 'string' ? amount.unitText.slice(0, 40) : null }
}

function formQuestions(html) {
  const labels = new Map()
  for (const [, tag, inner] of html.matchAll(/<label\b([^>]*)>([\s\S]*?)<\/label>/gi)) {
    const target = attributes(tag).for
    if (target) labels.set(target, htmlToText(inner).replace(/\s*\*$/, '').trim())
  }
  const questions = []
  for (const [, tagName, tag] of html.matchAll(/<(input|textarea|select)\b([^>]*)>/gi)) {
    const attrs = attributes(tag)
    const inputType = (attrs.type ?? 'text').toLowerCase()
    if (tagName.toLowerCase() === 'input' && !['text', 'email', 'tel', 'url', 'number', 'file'].includes(inputType)) continue
    const name = attrs.id || attrs.name
    if (!name) continue
    const type = tagName.toLowerCase() === 'textarea' ? 'textarea' : tagName.toLowerCase() === 'select' ? 'select' : inputType === 'file' ? 'file' : 'text'
    const label = labels.get(attrs.id) || attrs['aria-label'] || attrs.placeholder || name
    const selector = type === 'select' && !('multiple' in attrs) && SAFE_ID.test(attrs.id ?? '') ? `[id="${attrs.id}"]` : undefined
    questions.push({ name: attrs.id ? attrs.id : undefined, label, required: 'required' in attrs || attrs['aria-required'] === 'true', type, selector })
  }
  return questions
}

/** Extract the posting details and visible application questions from page HTML. */
export function extractPosting(html, url, questions = formQuestions(html), inventory) {
  const ld = jobPostingLd(html)
  const meta = (property) => html.match(new RegExp(`<meta[^>]+(?:property|name)=["']${property}["'][^>]*content=["']([^"']*)["']`, 'i'))?.[1]
  const pageTitle = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1]
  const bodyText = htmlToText(html)
  const structured = typeof ld?.description === 'string' ? htmlToText(decode(ld.description)) : ''
  const description = structured || (inventory ? visiblePageText(inventory) : bodyText)
  const sections = extractSections(structured.includes('\n') ? structured : bodyText)
  for (const key of ['responsibilities', 'qualifications']) {
    const additional = [].concat(ld?.[key] ?? []).filter((value) => typeof value === 'string')
      .flatMap((value) => htmlToText(value).split('\n')).map((line) => line.replace(/^- /, '').slice(0, 500)).filter(Boolean)
    sections[key] = [...new Set([...sections[key], ...additional])].slice(0, LIST_LIMIT)
  }
  return finish({
    company: ld?.hiringOrganization?.name ?? meta('og:site_name'),
    title: ld?.title ?? decode(meta('og:title') ?? pageTitle ?? ''),
    location: ld ? ldLocation(ld) : '',
    remotePolicy: remotePolicy(`${ld ? ldLocation(ld) : ''} ${description}`, ld?.jobLocationType === 'TELECOMMUTE'),
    description,
    descriptionSource: structured ? 'employer structured posting' : 'posting page',
    descriptionTruncated: !structured && inventory?.truncated,
    employmentTypes: [].concat(ld?.employmentType ?? []).filter((type) => typeof type === 'string').slice(0, 10).map((type) => type.slice(0, 80)),
    postedAt: typeof ld?.datePosted === 'string' ? ld.datePosted.slice(0, 40) : null,
    applyBy: typeof ld?.validThrough === 'string' ? ld.validThrough.slice(0, 40) : null,
    salary: ldSalary(ld?.baseSalary),
    ...sections,
    questions
  }, url)
}

export function matchesOpenPosting(expected, current) {
  if (sameApplication(expected, current)) return true
  if (identifyApplication(expected) || !URL.canParse(current)) return false
  const normalize = (value) => {
    const url = new URL(value)
    for (const key of [...url.searchParams.keys()]) if (/^(?:utm_.+|source|refId|trackingId)$/i.test(key)) url.searchParams.delete(key)
    url.searchParams.sort()
    return `${url.origin}${url.pathname.replace(/\/$/, '')}${url.search}`
  }
  return normalize(expected) === normalize(current)
}

const formFields = (snapshot) => (snapshot?.entries ?? []).filter((entry) =>
  (entry.kind === 'field' || entry.kind === 'dropdown') && !entry.siteControl && !entry.disabled && !entry.readOnly &&
  !['password', 'hidden'].includes(entry.type))

const gateLink = (gate) => ({ status: ['login', 'account'].includes(gate) ? 'sign_in' : 'unverified',
  accessRestricted: true, gate,
  detail: GATE_MESSAGES[gate].replace(', then choose Continue.', ', then choose Continue in review tab.') })

export async function defaultDiscover(url, { launch, page, browserReview = false, beforeNavigate, resumeInTab = false, verifiedEntryUrl } = {}) {
  if (resumeInTab && !page) throw new Error('Open the review tab for this posting before continuing.')
  const browser = page ? null : await (launch ?? connectChrome)()
  try {
    page ??= await browser.newPage({ background: true })
    const pages = []
    let entryUrl = url
    let browserLink
    const capture = async (target, navigate = true) => {
      const blocked = navigate && beforeNavigate?.(target)
      if (blocked) {
        browserLink = blocked
        return null
      }
      const response = navigate && await page.goto(target, { waitUntil: 'domcontentloaded', timeout: 30_000 })
      if (navigate && (!response || response.ok())) await page.waitForNetworkIdle({ idleTime: 500, timeout: 3000 }).catch(() => {})
      const changedJob = identifyApplication(target) && identifyApplication(page.url()) && !sameApplication(target, page.url())
      const unexpectedDestination = changedJob ||
        (new URL(page.url()).origin !== new URL(target).origin && !sameApplication(target, page.url()))
      if (resumeInTab && unexpectedDestination) {
        browserLink = { status: 'unverified', accessRestricted: true, detail: 'Chrome left the verified application. Return to this job in Chrome before continuing.' }
        return null
      }
      const inventory = await inspectPage(page)
      pages.push({ capturedAt: new Date().toISOString(), ...inventory })
      if (browserReview) {
        const status = response ? response.status() : 200
        const gate = await browserGate(page)
        browserLink = gate
          ? gateLink(gate)
          : classifyResponse({ status, finalUrl: page.url(), html: await page.content(), visibleForm: Boolean(formFields(inventory).length) })
        if (status === 403 && !gate) browserLink.detail = 'Chrome received HTTP 403. Open the review tab to inspect the access message.'
        if (status === 429) {
          const limited = classifyResponse({ status, retryAfter: response.headers()['retry-after'] })
          browserLink = { ...limited, ...(gate && { ...browserLink, retryable: false }), limitedOrigin: new URL(page.url()).origin }
        }
        if (browserLink.status === 'valid' && unexpectedDestination) {
          browserLink = { status: 'unverified', detail: 'Chrome reached an unexpected application. Review the tab and verify the direct URL.' }
        }
        return inventory
      }
      if (response && !response.ok()) throw new Error(`The page returned HTTP ${response.status()}.`)
      if (unexpectedDestination) {
        throw new Error('The application redirected to another site. Add the direct application URL.')
      }
      return inventory
    }
    if (resumeInTab) {
      const current = page.url()
      const allowed = [url, verifiedEntryUrl].filter((value) => value && URL.canParse(value))
      const matched = allowed.find((value) => matchesOpenPosting(value, current))
      if (!matched) {
        const sameOrigin = URL.canParse(current) && allowed.some((value) => new URL(value).origin === new URL(current).origin)
        const gate = sameOrigin && await browserGate(page)
        return { pages, browserLink: gate ? gateLink(gate) : {
          status: 'sign_in', accessRestricted: true,
          detail: 'Finish any sign-in in Chrome, then return to this job or its verified application tab before continuing.'
        } }
      }
      entryUrl = matched
    }
    let inventory = await capture(resumeInTab ? page.url() : url, !resumeInTab)
    if (browserLink && browserLink.status !== 'valid') return { browserLink, pages, applicationEntryUrl: entryUrl }
    const posting = extractPosting(await page.content(), url, [], inventory)
    const visited = new Set([page.url().split('#')[0]])
    while (!formFields(inventory).length && visited.size < 3) {
      const target = await applicationEntry(page, { external: true })
      if (!target || visited.has(target)) break
      if (new URL(target).origin !== new URL(page.url()).origin) entryUrl = target
      visited.add(target)
      inventory = await capture(target)
      if (browserLink && browserLink.status !== 'valid') break
    }
    if (browserLink && browserLink.status !== 'valid') return { ...posting, browserLink, pages, applicationEntryUrl: entryUrl }
    const questions = formFields(inventory).map((field) => ({
      name: field.id ?? field.name ?? undefined,
      label: field.label || field.name || `Field ${field.number}`,
      required: field.required,
      type: field.tag === 'select' ? 'select' : field.role === 'combobox' ? 'combobox'
        : field.tag === 'textarea' ? 'textarea' : field.tag === 'input' && ['', 'text', 'email', 'tel', 'url', 'number', 'search'].includes(field.type)
          ? 'text' : field.type === 'file' ? 'file' : field.type || 'other',
      selector: field.id && SAFE_ID.test(field.id) && !field.selector.includes(' >>>> ')
        ? `[id="${field.id}"]` : field.selector
    }))
    return {
      ...posting,
      unknown: posting.unknown.filter((key) => key !== 'applicationQuestions' || !questions.length),
      questions: buildQuestions(questions),
      applicationUrl: page.url(),
      applicationEntryUrl: entryUrl,
      provider: identifyApplication(page.url())?.provider ?? null,
      ...(browserLink ? { browserLink } : {}),
      pages
    }
  } finally {
    if (browser) {
      await page?.close().catch(() => {})
      await releaseChrome(browser, Boolean(launch))
    }
  }
}
