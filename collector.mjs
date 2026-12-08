import { connectChrome, releaseChrome } from './chrome.mjs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { assertHttpUrl } from './tasks.mjs'

const ATS_HOSTS = /(^|\.)(greenhouse\.io|lever\.co|ashbyhq\.com|workable\.com|smartrecruiters\.com|myworkdayjobs\.com|icims\.com|jobvite\.com|bamboohr\.com)$/i
const JOB_PATH = /\/(jobs?|job-detail|viewjob|positions?|postings?|openings?|careers?)\/[^/?#]+/i
const NOT_JOB = /\/(login|signin|sign-in|signup|search|saved|alerts?|company|companies|profile|settings|help)(\/|$)/i
const MAX_TEXT = 200

function parse(value, base) {
  try {
    const url = new URL(value, base)
    return /^https?:$/.test(url.protocol) ? url : null
  } catch {
    return null
  }
}

const clean = (text) => String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, MAX_TEXT)

/** Anchors from a listing page that look like individual job postings, de-duplicated. */
export function jobLinks(anchors, pageUrl) {
  const out = new Map()
  for (const anchor of anchors) {
    const url = parse(anchor.href, pageUrl)
    if (!url) continue
    const ats = ATS_HOSTS.test(url.hostname)
    const indeedDirect = url.protocol === 'https:' && ['indeed.com', 'www.indeed.com'].includes(url.hostname)
      && /^\/viewjob\/?$/i.test(url.pathname) && /^[a-z0-9]{8,64}$/i.test(url.searchParams.get('jk') ?? '')
    if (!ats && !JOB_PATH.test(url.pathname) && !indeedDirect) continue
    if (NOT_JOB.test(url.pathname)) continue
    if (url.hostname === 'my.greenhouse.io' && !JOB_PATH.test(url.pathname)) continue
    if (url.pathname === '/' || url.pathname === new URL(pageUrl).pathname) continue
    url.hash = ''
    if (!out.has(url.href)) out.set(url.href, { url: url.href, title: clean(anchor.text) })
  }
  return [...out.values()]
}

/** The URL of the real application on a job's detail page: an off-site/ATS "Apply" link, else the page itself. */
export function applyLink(anchors, pageUrl) {
  const page = new URL(pageUrl)
  const candidates = []
  for (const anchor of anchors) {
    const url = parse(anchor.href, pageUrl)
    if (!url) continue
    const ats = ATS_HOSTS.test(url.hostname)
    const applyText = /\bapply\b/i.test(anchor.text ?? '')
    const external = url.hostname !== page.hostname
    if ((applyText && external) || (ats && external)) candidates.push({ url, score: (ats ? 2 : 0) + (applyText ? 1 : 0) })
  }
  candidates.sort((a, b) => b.score - a.score)
  const best = candidates[0]?.url
  if (best) { best.hash = ''; return best.href }
  return pageUrl
}

const readAnchors = (page) => page.evaluate(() => [...document.querySelectorAll('a[href]')].map((a) => ({
  href: a.href,
  text: a.innerText || a.getAttribute('aria-label') || '',
  rel: a.rel,
  label: a.getAttribute('aria-label')
})))

function nextResultsPage(anchors, currentUrl, start) {
  for (const anchor of anchors) {
    if (!anchor.rel?.split(/\s+/).includes('next') && !/^next(?: page)?\s*[›»→]?$/i.test((anchor.label || anchor.text).trim())) continue
    const target = parse(anchor.href, currentUrl)
    if (target?.origin !== start.origin || target.pathname !== start.pathname) continue
    for (const key of new Set(start.searchParams.keys())) {
      if (!target.searchParams.has(key)) {
        for (const value of start.searchParams.getAll(key)) target.searchParams.append(key, value)
      }
    }
    target.hash = ''
    return target.href
  }
  return null
}

/**
 * Open a job-board page using a persistent (already signed-in) Chrome profile,
 * collect job links, follow each to find the real application URL.
 * Returns [{url, title, company, notes}] ready for Funnel.importJobs.
 */
export async function collectJobs(startUrl, { maxJobs = 25, launch, onProgress = () => {}, canContinue = () => true } = {}) {
  assertHttpUrl(startUrl)
  const start = new URL(startUrl)
  const limit = Math.min(Math.max(Number(maxJobs) || 25, 1), 5000)
  const browser = await (launch ?? connectChrome)()
  let page
  try {
    page = await browser.newPage({ background: true })
    const results = new Map()
    const visited = new Set()
    let listing = start.href
    while (canContinue() && listing && !visited.has(listing) && results.size < limit) {
      visited.add(listing)
      await page.goto(listing, { waitUntil: 'networkidle2', timeout: 45000 })
      if (start.hostname === 'my.greenhouse.io' && new URL(page.url()).pathname !== start.pathname) {
        throw new Error('Chrome did not reach the Greenhouse search results. Open this URL in the configured Chrome profile and check whether Greenhouse asks you to sign in.')
      }
      let anchors
      let idle = 0
      while (canContinue() && idle < 3 && results.size < limit) {
        anchors = await readAnchors(page)
        const before = results.size
        for (const job of jobLinks(anchors, page.url())) {
          if (!results.has(job.url)) results.set(job.url, job)
        }
        idle = before === results.size ? idle + 1 : 0
        if (canContinue() && idle < 3 && results.size < limit) {
          await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight))
          await new Promise((done) => setTimeout(done, 500))
        }
      }
      listing = nextResultsPage(anchors, page.url(), start)
    }
    const found = [...results.values()].slice(0, limit)
    onProgress(`Found ${found.length} job link(s).`)
    const jobs = []
    for (const job of found) {
      if (!canContinue()) break
      try {
        await page.goto(job.url, { waitUntil: 'domcontentloaded', timeout: 30000 })
        const title = clean(await page.evaluate(() => document.querySelector('h1')?.innerText || document.title))
        jobs.push({ url: applyLink(await readAnchors(page), page.url()), title: title || job.title, company: '', location: '', notes: `Collected from ${new URL(startUrl).hostname}` })
      } catch (error) {
        onProgress(`Skipped ${job.url}: ${error.message}`)
        jobs.push({ url: job.url, title: job.title, company: '', location: '', notes: `Collected from ${new URL(startUrl).hostname}` })
      }
    }
    return jobs
  } finally {
    await page?.close().catch(() => {})
    await releaseChrome(browser, Boolean(launch))
  }
}

const cell = (value) => `"${String(value ?? '').replaceAll('"', '""')}"`

export function jobsToCsv(jobs) {
  return ['url,title,company,location,notes', ...jobs.map((j) => [j.url, j.title, j.company, j.location, j.notes].map(cell).join(','))].join('\n')
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [url, max] = process.argv.slice(2)
  if (!url) { console.error('Usage: npm run collect -- <job-board-url> [maxJobs] (start Chrome with npm run chrome)'); process.exit(1) }
  const jobs = await collectJobs(url, { maxJobs: max, onProgress: console.error })
  console.log(jobsToCsv(jobs))
}
