import { RECORD_SCHEMA } from './record-schema.mjs'

// Adapts ProspectAI CompanyData.to_dict() to the workstation's local job record.
// See upstream/PROSPECTAI-LICENSE and README.md for provenance.
const fail = (message) => Object.assign(new Error(message), { status: 400 })

function optionalText(value, label, limit) {
  if (value === undefined || value === null || value === '') return null
  if (typeof value !== 'string' || value.length > limit) throw fail(`${label} must be text up to ${limit} characters.`)
  return value.trim() || null
}

export function importProspectCompany(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw fail('Choose one ProspectAI company JSON record.')
  const name = optionalText(data.name, 'Company name', 200)
  if (!name) throw fail('Enter the company name from the ProspectAI record.')
  const description = optionalText(data.description, 'Company description', 24_000)
  const domainText = optionalText(data.domain, 'Company domain', 253)
  const domain = domainText?.toLowerCase() || null
  if (domain && !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{1,62}$/i.test(domain)) {
    throw fail('Use a company hostname for the ProspectAI domain.')
  }

  const product = optionalText(data.product_url, 'Product URL', 2000)
  let productUrl = null
  if (product) {
    const url = URL.parse(product)
    if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw fail('Use an HTTP or HTTPS product URL.')
    url.search = ''
    url.hash = ''
    productUrl = url.href
  }

  const launch = optionalText(data.launch_date, 'Launch date', 60)
  const timestamp = launch && Date.parse(launch)
  if (launch && (!/^\d{4}-\d{2}-\d{2}(?:T|$)/.test(launch) || !Number.isFinite(timestamp))) throw fail('Use an ISO launch date.')
  const launchedAt = launch ? new Date(timestamp).toISOString() : null
  if (!description && !domain && !productUrl) throw fail('Add a company description, domain, or product URL.')
  return { schema: RECORD_SCHEMA, source: 'ProspectAI', name, domain, productUrl, description, launchedAt }
}
