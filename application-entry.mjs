import { parseGreenhouse } from './greenhouse.mjs'

const uuid = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}'
const tenantPosting = new RegExp(`^/([^/]+)/(${uuid})(?:/(?:apply|application))?/?$`, 'i')

export function identifyApplication(value) {
  if (typeof value !== 'string' || !URL.canParse(value)) return null
  const url = new URL(value)
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return null
  const host = url.hostname
  if (/^(?:boards|job-boards)(?:\.eu)?\.greenhouse\.io$/.test(host) &&
      /^\/(?:[^/]+\/jobs\/\d+|embed\/job_app)\/?$/.test(url.pathname)) {
    const parsed = parseGreenhouse(url.href)
    if (parsed && /^\d+$/.test(parsed.jobId)) return { provider: 'greenhouse', key: `${parsed.token}/${parsed.jobId}` }
  }
  const posting = url.pathname.match(tenantPosting)
  if (posting && /^jobs(?:\.eu)?\.lever\.co$/.test(host)) return { provider: 'lever', key: posting.slice(1).join('/') }
  if (posting && host === 'jobs.ashbyhq.com') return { provider: 'ashby', key: posting.slice(1).join('/') }
  if (host.endsWith('.myworkdayjobs.com') || host.endsWith('.myworkdaysite.com')) {
    const job = url.pathname.match(/\/job\/(.+?)(?:\/apply(?:\/[^/]*)?|\/)?$/i)
    if (job) return { provider: 'workday', key: `${host}/${job[1]}` }
  }
  if (host === 'jobs.smartrecruiters.com') {
    const job = url.pathname.match(/^\/([^/]+)\/(\d+)(?:-[^/]+)?(?:\/apply)?\/?$/i)
    if (job) return { provider: 'smartrecruiters', key: job.slice(1).join('/') }
  }
  if (host === 'apply.workable.com') {
    const job = url.pathname.match(/^\/([^/]+)\/j\/([a-z0-9]+)(?:\/apply)?\/?$/i)
    if (job) return { provider: 'workable', key: job.slice(1).join('/') }
  }
  return null
}

export function sameApplication(first, second) {
  const a = identifyApplication(first)
  const b = identifyApplication(second)
  return !!a && a.provider === b?.provider && a.key.toLowerCase() === b.key.toLowerCase()
}

export function chooseApplicationEntry(entries, currentUrl, { external = false } = {}) {
  const current = new URL(currentUrl)
  const candidates = new Map()
  for (const entry of entries) {
    if (!URL.canParse(entry.href, current)) continue
    const url = new URL(entry.href, current)
    const route = identifyApplication(url.href)
    if (url.username || url.password || !['http:', 'https:'].includes(url.protocol)) continue
    if (url.origin !== current.origin && (!external || !route)) continue
    if (route && identifyApplication(current.href) && !sameApplication(current.href, url.href)) continue
    if (entry.frame ? !external || !route : !/^(?:apply|apply now|apply for this job|start application|apply manually)$/i.test((entry.text ?? '').trim())) continue
    url.hash = ''
    if (url.href === current.href.split('#')[0]) continue
    const key = route ? `${route.provider}:${route.key.toLowerCase()}` : url.href
    const previous = candidates.get(key)
    const direct = entry.frame || /\/(?:apply|application)\/?$/.test(url.pathname)
    if (!previous || (direct && !previous.direct)) candidates.set(key, { url: url.href, direct })
  }
  return candidates.size === 1 ? candidates.values().next().value.url : null
}

export async function applicationEntry(page, options) {
  const elements = await page.$$('pierce/a[href],iframe[src]')
  try {
    const entries = []
    for (const element of elements) {
      if (!await element.isVisible()) continue
      entries.push(await element.evaluate((node) => ({
        href: node.href || node.src,
        text: node.getAttribute('aria-label') || node.textContent || '',
        frame: node.localName === 'iframe'
      })))
    }
    return chooseApplicationEntry(entries, page.url(), options)
  } finally {
    await Promise.all(elements.map((element) => element.dispose()))
  }
}
