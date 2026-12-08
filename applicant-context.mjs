import { readdir, readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { SENSITIVE_PATTERNS, sensitiveCategory } from './upstream/sensitive-questions.mjs'

const countryAliases = new Map(Object.entries({
  'united states': 'US', 'united states of america': 'US', us: 'US', usa: 'US',
  canada: 'CA', 'united kingdom': 'GB', uk: 'GB', germany: 'DE', netherlands: 'NL',
  france: 'FR', india: 'IN', australia: 'AU', ireland: 'IE', spain: 'ES',
  poland: 'PL', switzerland: 'CH', 'united arab emirates': 'AE'
}))

const normalize = (value) => typeof value === 'string' ? value.trim().toLowerCase() : ''
const country = (value) => countryAliases.get(normalize(value).replace(/\./g, '').replace(/^the\s+/, ''))
const policy = SENSITIVE_PATTERNS.find(({ category }) => category === 'consent').pattern

export function cleanQuestionLabel(label) {
  return String(label ?? '').trim().replace(/\s*\(required\)$/i, '').replace(/\s*\*+$/, '').trim()
}

export async function readApplicantFacts(profilePath, values) {
  const folder = join(dirname(profilePath), 'private', 'profiles')
  const files = await readdir(folder, { withFileTypes: true }).catch((error) => {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return []
    throw error
  })
  const exports = await Promise.all(files.filter((file) => file.isFile() && /\.md$/i.test(file.name)).map(async (file) => {
    const markdown = await readFile(join(folder, file.name), 'utf8')
    const json = markdown.match(/^```json[^\S\r\n]*\r?\n([\s\S]*?)^```[^\S\r\n]*$/im)?.[1]
    try { return JSON.parse(json)?.sections } catch { return null }
  }))
  const preferences = exports.map((sections) => sections?.['Job Preferences']).filter(Boolean)
  const declarations = preferences.map((record) => {
    const value = record['Authorized Work Countries']
    return (Array.isArray(value) ? value : String(value ?? '').split(/[,;\n]/)).filter((entry) => normalize(entry))
  }).filter((countries) => countries.length).map((countries) => countries.map(country).filter(Boolean))
  const authorizedCountries = (declarations[0] ?? []).filter((code) => declarations.every((countries) => countries.includes(code)))
  const residences = new Set([values?.country, ...exports.map((sections) => sections?.['Personal Information']?.Country)]
    .filter((value) => normalize(value)).map(country))
  const residenceCountry = residences.size === 1 ? [...residences][0] : undefined
  const visa = preferences.map((record) => normalize(record['Visa Requirement'])).filter(Boolean)
  const sponsorshipUnneeded = visa.length > 0 && visa.every((value) => ['not required', 'no', 'no sponsorship required'].includes(value))
  return { authorizedCountries, residenceCountry, sponsorshipUnneeded }
}

export function applicantQuestion(question) {
  const label = normalize(cleanQuestionLabel(question.label)).replace(/[?!.]$/, '')
  if (policy.test(label)) return { kind: 'consent' }
  if (/^have you (?:ever |previously )?(?:been employed by|worked (?:at|for))\b/.test(label)) return { kind: 'employment' }
  if (/^(?:do you currently (?:reside|live)|are you currently based) in (?:the )?(?:location|country) (?:specified|listed) for this (?:role|position)$/.test(label)) {
    return { kind: 'residence' }
  }
  const authorization = label.match(/^are you (?:currently )?(?:legally )?authori[sz]ed to work in (.+?)(?:,? without requiring sponsorship,? now or in the future)?$/)
  if (authorization) {
    const namedCountry = country(authorization[1])
    const postingCountry = /^(?:the )?country where this (?:position|role|job) is located$/.test(authorization[1])
    if (namedCountry || postingCountry) return { kind: 'authorization', namedCountry, withoutSponsorship: label.includes('without requiring sponsorship') }
  }
  const category = sensitiveCategory(label)
  if (category === 'work-authorization' || category === 'visa') return { kind: 'eligibility' }
  return null
}

function postingCountry(job) {
  const locations = String(job.location ?? '').split(/\s*[,;/|]\s*|\s+[-–—]\s+/)
  const countries = new Set(locations.map(country).filter(Boolean))
  return countries.size === 1 ? [...countries][0] : undefined
}

export function answerReuse(job, question, rule = applicantQuestion(question)) {
  if (!rule) return { key: question.key, label: 'Reuse this answer on other jobs' }
  if (rule.kind === 'employment' && normalize(job.company)) {
    return { key: `employer:${normalize(job.company)}:${question.key}`, label: 'Reuse this answer for this employer' }
  }
  if (rule.kind === 'authorization') {
    if (rule.namedCountry) return { key: question.key, label: 'Reuse this answer for this country' }
    const code = postingCountry(job)
    if (code) return { key: `country:${code}:${question.key}`, label: 'Reuse this answer for this country' }
  }
  return null
}

export function answerFromApplicantFacts(job, rule, facts) {
  if (!rule || !facts) return null
  if (rule.kind === 'authorization') {
    const code = rule.namedCountry ?? postingCountry(job)
    if (code && facts.authorizedCountries.includes(code) && (!rule.withoutSponsorship || facts.sponsorshipUnneeded)) return 'Yes'
  }
  if (rule.kind === 'residence' && facts.residenceCountry) {
    const remote = normalize(job.location).match(/^remote\s*[-–—:]\s*(.+)$/)?.[1]
    if (country(remote) === facts.residenceCountry) return 'Yes'
  }
  return null
}
