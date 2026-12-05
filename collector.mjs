import puppeteer from 'puppeteer'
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
    if (!ats && !JOB_PATH.test(url.pathname)) continue
    if (NOT_JOB.test(url.pathname) && !ats) continue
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

const readAnchors = (page) => page.evaluate(() => [...document.querySelectorAll('a[href]')].map((a) => ({ href: a.href, text: a.innerText || a.getAttribute('aria-label') || '' })))

/**
 * Open a job-board page using a persistent (already signed-in) Chrome profile,
 * collect job links, follow each to find the real application URL.
 * Returns [{url, title, company, notes}] ready for Funnel.importJobs.
 */
export async function collectJobs(startUrl, { userDataDir, headless = false, maxJobs = 25, chromeArgs = [], launch, onProgress = () => {} } = {}) {
  assertHttpUrl(startUrl)
  const limit = Math.min(Math.max(Number(maxJobs) || 25, 1), 200)
  const browser = await (launch ?? (() => puppeteer.launch({ headless, userDataDir, args: chromeArgs })))()
  try {
    const page = await browser.newPage()
    await page.goto(startUrl, { waitUntil: 'networkidle2', timeout: 45000 })
    for (let i = 0; i < 3; i++) {
      await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight))
      await new Promise((resolve) => setTimeout(resolve, 500))
    }
    const found = jobLinks(await readAnchors(page), page.url()).slice(0, limit)
    onProgress(`Found ${found.length} job link(s).`)
    const jobs = []
    for (const job of found) {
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
    await browser.close()
  }
}

const cell = (value) => `"${String(value ?? '').replaceAll('"', '""')}"`

export function jobsToCsv(jobs) {
  return ['url,company,title,location,notes', ...jobs.map((j) => [j.url, j.company, j.title, j.location, j.notes].map(cell).join(','))].join('\n')
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [url, max] = process.argv.slice(2)
  if (!url) { console.error('Usage: npm run collect -- <job-board-url> [maxJobs]  (set CHROME_PROFILE to your signed-in Chrome profile dir)'); process.exit(1) }
  const jobs = await collectJobs(url, { userDataDir: process.env.CHROME_PROFILE ?? 'data/chrome-profile', maxJobs: max, onProgress: console.error })
  console.log(jobsToCsv(jobs))
}
