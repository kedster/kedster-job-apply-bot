import { Marked } from 'marked'
import puppeteer from 'puppeteer'

const text = (value) => typeof value === 'string' ? value.trim() : ''
const escape = (value) => text(value).replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char])
const markdown = new Marked({ renderer: {
  html: () => '',
  // Résumés are rendered offline. Keep the link label and omit embedded images.
  link(token) { return this.parser.parseInline(token.tokens) },
  image: ({ text }) => escape(text)
} })

function structuredResume(source) {
  const fenced = source.match(/^```json[^\S\r\n]*\r?\n([\s\S]*?)^```[^\S\r\n]*$/im)?.[1]
  if (!fenced) return null
  try {
    const profile = JSON.parse(fenced)
    const sections = profile?.sections
    return sections && typeof sections === 'object' && !Array.isArray(sections) ? { sections, title: text(profile.profile) } : null
  } catch { return null }
}

function exportHtml(sections, label) {
  const person = sections['Personal Information'] ?? {}
  const name = [text(person['First Name']), text(person['Last Name'])].filter(Boolean).join(' ') || label
  const location = [person.City, person.State].map(text).filter(Boolean).join(', ')
  const contact = [person.Email, person.Phone, location].map(escape).filter(Boolean).join(' · ')
  const header = `<header><h1>${escape(name)}</h1><p class="role">${escape(label)}</p>${contact ? `<p>${contact}</p>` : ''}</header>`
  const section = (name, keys) => {
    const records = Array.isArray(sections[name]) ? sections[name] : []
    const entries = records.flatMap((record) => {
      const title = escape(record?.[keys[0]])
      if (!title) return []
      const meta = keys.slice(1).map((key) => escape(record[key])).filter(Boolean).join(' · ')
      const description = text(record.description)
      return [`<article><h3>${title}</h3>${meta ? `<p class="meta">${meta}</p>` : ''}${description ? markdown.parse(description) : ''}</article>`]
    })
    return entries.length ? `<section><h2>${name}</h2>${entries.join('')}</section>` : ''
  }
  const skills = Array.isArray(sections.Skills) ? [...new Set(sections.Skills.map((item) => text(item?.skill)).filter(Boolean))] : []
  return `${header}<main>${section('Work Experience', ['title', 'organization_and_location', 'dates'])}
    ${section('Education', ['degree', 'institution_and_location', 'dates'])}${section('Certifications', ['name', 'issuer', 'dates'])}
    ${section('Achievements', ['title', 'issuer'])}${section('Languages', ['language', 'proficiency'])}
    ${skills.length ? `<section><h2>Skills</h2><p>${skills.map(escape).join(' · ')}</p></section>` : ''}</main>`
}

const style = `
  @page { size: Letter; margin: .58in .65in; }
  * { box-sizing: border-box; }
  body { margin: 0; color: #17212b; font: 10pt/1.42 Arial, sans-serif; overflow-wrap: anywhere; }
  h1, h2, h3, h4 { break-after: avoid; }
  h1 { margin: 0 0 4pt; font-size: 24pt; line-height: 1.12; }
  h2 { margin: 13pt 0 6pt; padding-bottom: 2pt; border-bottom: 1px solid #c4ced7; font-size: 13pt; color: #173d56; }
  h3 { margin: 8pt 0 2pt; font-size: 11pt; }
  p { margin: 0 0 5pt; orphans: 2; widows: 2; }
  .role { font-size: 12pt; font-weight: bold; }
  .meta { color: #455766; }
  ul, ol { margin: 3pt 0 7pt; padding-left: 18pt; }
  li { margin: 0 0 2pt; break-inside: avoid; }
  pre { white-space: pre-wrap; }
  table { width: 100%; border-collapse: collapse; }
  th, td { border-bottom: 1px solid #c4ced7; padding: 3pt; text-align: left; }
  tr { break-inside: avoid; }
`

export async function renderMarkdownResume(source, label) {
  const profile = structuredResume(source)
  const title = profile?.title || label
  const content = profile ? exportHtml(profile.sections, title) : `<main>${markdown.parse(source)}</main>`
  const browser = await puppeteer.launch({ headless: true, args: ['--disable-background-networking', ...(process.env.CI_NO_SANDBOX ? ['--no-sandbox'] : [])] })
  try {
    const page = await browser.newPage()
    await page.setJavaScriptEnabled(false)
    await page.setContent(`<!doctype html><html lang="en"><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"><title>${escape(title)}</title><style>${style}</style><body>${content}</body></html>`)
    const facts = await page.$eval('main', (main) => {
      let excludedLevel = 0
      return [...main.children].flatMap((item) => {
        const value = item.innerText?.trim()
        const heading = item.nodeName.match(/^H([1-6])$/)
        if (heading) {
          const level = Number(heading[1])
          if (excludedLevel && level <= excludedLevel) excludedLevel = 0
          if (/^(?:contact(?: information| details)?|personal (?:information|details)|job preferences|additional context|cover letter)$/i.test(value)) excludedLevel = level
          if (level === 1) return []
        }
        if (!value || excludedLevel) return []
        return [value.split('\n').filter((line) => !/\b[^\s@]+@[^\s@]+\.[A-Za-z]{2,}\b|(?:\+?1[ .-])?\(?\d{3}\)?[ .-]\d{3}[ .-]\d{4}\b/.test(line)).join('\n')]
      }).filter(Boolean).join('\n\n')
    })
    if (!facts) throw Object.assign(new Error('The Markdown file has no résumé content to render.'), { status: 400 })
    const pdf = await page.pdf({ preferCSSPageSize: true, printBackground: true, tagged: true, waitForFonts: false })
    return { bytes: Buffer.from(pdf), facts: facts.slice(0, 16_000), factsTruncated: facts.length > 16_000 }
  } finally {
    await browser.close()
  }
}
