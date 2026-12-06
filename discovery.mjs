import { parseGreenhouse } from './greenhouse.mjs'
import { connectChrome, releaseChrome } from './chrome.mjs'
import { applicationEntry, identifyApplication, sameApplication } from './application-entry.mjs'
import { inspectPage } from './page-inventory.mjs'
import { browserGate, GATE_MESSAGES } from './browser-gates.mjs'

const USER_AGENT = 'Mozilla/5.0 (compatible; job-apply-bot/1.0; posting check)'
const MAX_HTML = 500_000
const LIST_LIMIT = 25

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

/** Classify a fetched page as valid, closed, broken, sign_in, or unverified (temporary). */
export function classifyResponse({ status, finalUrl = '', html = '' }) {
  if (status === 404) return { status: 'broken', detail: 'The page returned 404 Not Found.' }
  if (status === 410) return { status: 'closed', detail: 'The page returned 410 Gone; the posting was removed.' }
  if (status === 401) return { status: 'sign_in', detail: 'The page requires sign-in (HTTP 401).' }
  if (status === 403) return { status: 'unverified', detail: 'The site blocked the automated check (HTTP 403). Open it manually to verify.' }
  if (status === 408 || status === 429 || status >= 500) {
    return { status: 'unverified', detail: `Temporary failure (HTTP ${status}). Rerun validation later.` }
  }
  if (status >= 400) return { status: 'broken', detail: `The page returned HTTP ${status}.` }
  if (/[?&]error=true\b/.test(finalUrl)) return { status: 'closed', detail: 'The job board redirected to its closed-posting page.' }
  let path = ''
  try { path = new URL(finalUrl).pathname } catch { /* keep empty */ }
  if (SIGN_IN_PATH.test(path)) return { status: 'sign_in', detail: 'The link redirected to a sign-in page.' }
  const text = htmlToText(html)
  if (CLOSED_TEXT.test(text)) return { status: 'closed', detail: 'The page says the posting is closed or no longer available.' }
  if (/type=["']?password/i.test(html) && /sign in|log in/i.test(text) && !/"JobPosting"/.test(html)) {
    return { status: 'sign_in', detail: 'The page asks you to sign in before showing the posting.' }
  }
  return { status: 'valid', detail: 'The posting page is reachable.' }
}

async function fetchPage(url, fetchImpl, timeout) {
  const response = await fetchImpl(url, {
    redirect: 'follow',
    signal: AbortSignal.timeout(timeout),
    headers: { 'User-Agent': USER_AGENT, Accept: 'text/html,application/json;q=0.9,*/*;q=0.5' }
  })
  const html = (await response.text()).slice(0, MAX_HTML)
  return { status: response.status, finalUrl: response.url || url, html }
}

const greenhouseApi = ({ token, jobId }, questions = false) =>
  `https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(token)}/jobs/${encodeURIComponent(jobId)}${questions ? '?questions=true' : ''}`

/** Validate one posting link. Never throws; returns {status, detail}. */
export async function defaultCheckLink(url, { fetchImpl = fetch, timeout = 10_000 } = {}) {
  try {
    const board = parseGreenhouse(url)
    if (board) {
      const api = await fetchPage(greenhouseApi(board), fetchImpl, timeout).catch(() => null)
      if (api?.status === 200) return { status: 'valid', detail: 'The posting is on its Greenhouse board.' }
      if (api?.status === 404) return { status: 'closed', detail: 'The posting is no longer on its Greenhouse board.' }
    }
    return classifyResponse(await fetchPage(url, fetchImpl, timeout))
  } catch (error) {
    const code = error.cause?.code ?? error.code ?? ''
    if (code === 'ENOTFOUND') return { status: 'broken', detail: 'The domain name could not be found.' }
    if (code === 'ECONNREFUSED') return { status: 'broken', detail: 'The server refused the connection.' }
    if (/CERT|SSL|TLS/.test(code)) return { status: 'broken', detail: `The site has a certificate problem (${code}).` }
    return { status: 'unverified', detail: `Could not reach the page (${error.name === 'TimeoutError' ? 'timed out' : error.message}). Rerun validation later.` }
  }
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
    city: /^(?:applicant )?city$/,
    state: /^(?:state|province|state\/province|state or province)$/,
    postalCode: /^(?:zip|zip code|postal code|zipcode|postalcode)$/,
    country: /^(?:applicant )?country$/,
    location: /^(?:current |home )?location$/,
    linkedin: /^(?:linkedin|linkedin profile|linkedin url|linkedin profile url)$/,
    website: /^(?:personal website|website|portfolio|portfolio url|website url)$/
  }
  for (const [key, pattern] of Object.entries(contact)) {
    if ([label, name].some((value) => pattern.test(value.toLowerCase().replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim()))) return key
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
      selector: fillable ? selector ?? (name && SAFE_ID.test(name) ? `[id="${name}"]` : null) : null,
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
    questions.push({ name: attrs.id ? attrs.id : undefined, label, required: 'required' in attrs || attrs['aria-required'] === 'true', type })
  }
  return questions
}

/** Extract the posting details and visible application questions from page HTML. */
export function extractPosting(html, url, questions = formQuestions(html)) {
  const ld = jobPostingLd(html)
  const meta = (property) => html.match(new RegExp(`<meta[^>]+(?:property|name)=["']${property}["'][^>]*content=["']([^"']*)["']`, 'i'))?.[1]
  const pageTitle = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1]
  const description = ld?.description ? htmlToText(decode(String(ld.description))) : htmlToText(html)
  const bodyText = htmlToText(html)
  return finish({
    company: ld?.hiringOrganization?.name ?? meta('og:site_name'),
    title: ld?.title ?? decode(meta('og:title') ?? pageTitle ?? ''),
    location: ld ? ldLocation(ld) : '',
    remotePolicy: remotePolicy(`${ld ? ldLocation(ld) : ''} ${description}`, ld?.jobLocationType === 'TELECOMMUTE'),
    ...extractSections(description.includes('\n') ? description : bodyText),
    questions
  }, url)
}

export async function defaultDiscover(url, { launch, page, browserReview = false, beforeNavigate } = {}) {
  const browser = page ? null : await (launch ?? connectChrome)()
  try {
    page ??= await browser.newPage()
    const pages = []
    let entryUrl = url
    let browserLink
    const capture = async (target) => {
      const blocked = beforeNavigate?.(target)
      if (blocked) {
        browserLink = blocked
        return null
      }
      const response = await page.goto(target, { waitUntil: 'domcontentloaded', timeout: 30_000 })
      if (!response || response.ok()) await page.waitForNetworkIdle({ idleTime: 500, timeout: 3000 }).catch(() => {})
      const inventory = await inspectPage(page)
      pages.push({ capturedAt: new Date().toISOString(), ...inventory })
      const changedJob = identifyApplication(target) && identifyApplication(page.url()) && !sameApplication(target, page.url())
      const unexpectedDestination = changedJob ||
        (new URL(page.url()).origin !== new URL(target).origin && !sameApplication(target, page.url()))
      if (browserReview) {
        const status = response?.status() ?? 200
        const gate = await browserGate(page)
        browserLink = gate
          ? { status: gate === 'login' ? 'sign_in' : 'unverified', detail: GATE_MESSAGES[gate].replace(', then choose Continue.', ', then rerun discovery.') }
          : classifyResponse({ status, finalUrl: page.url(), html: await page.content() })
        if (status === 403 && !gate) browserLink.detail = 'Chrome received HTTP 403. Open the review tab to inspect the access message.'
        if (status === 429) {
          browserLink = { ...classifyResponse({ status }), rateLimited: true, retryAfter: response.headers()['retry-after'],
            limitedOrigin: new URL(page.url()).origin }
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
    let inventory = await capture(url)
    if (browserLink && browserLink.status !== 'valid') return { browserLink, pages }
    const posting = extractPosting(await page.content(), url, [])
    const fields = (snapshot) => snapshot.entries.filter((entry) =>
      (entry.kind === 'field' || entry.kind === 'dropdown') && !entry.siteControl && !entry.disabled && !entry.readOnly)
    const visited = new Set([page.url().split('#')[0]])
    while (!fields(inventory).length && visited.size < 3) {
      const target = await applicationEntry(page, { external: true })
      if (!target || visited.has(target)) break
      if (new URL(target).origin !== new URL(page.url()).origin) entryUrl = target
      visited.add(target)
      inventory = await capture(target)
      if (browserLink && browserLink.status !== 'valid') break
    }
    if (browserLink && browserLink.status !== 'valid') return { browserLink, pages }
    const questions = fields(inventory).map((field) => ({
      name: field.id ?? field.name ?? undefined,
      label: field.label || field.name || `Field ${field.number}`,
      required: field.required,
      type: field.tag === 'textarea' ? 'textarea' : field.tag === 'input' && ['', 'text', 'email', 'tel', 'url', 'number', 'search'].includes(field.type)
        ? 'text' : field.type === 'file' ? 'file' : field.kind === 'dropdown' ? 'select' : field.type || 'other',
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
