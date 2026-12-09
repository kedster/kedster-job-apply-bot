import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, extname, join, resolve } from 'node:path'
import { renderMarkdownResume } from './resume-markdown.mjs'

const MAX_BYTES = 12 * 1024 * 1024
const MAX_PRIORITY = 100
const MAX_BASE64 = Math.ceil(MAX_BYTES / 3) * 4
export const MAX_RESUME_BODY = MAX_BASE64 + 64 * 1024
const MARKDOWN = new Set(['.md', '.markdown'])
const EXTENSIONS = new Set(['.pdf', '.doc', '.docx', '.rtf', '.txt', ...MARKDOWN])
const fail = (status, message) => Object.assign(new Error(message), { status })

export function resumeVariants(profile) {
  const variants = profile.resumes ?? []
  if (!Array.isArray(variants) || variants.length > 50) throw new Error('Profile resumes must be an array of up to 50 entries.')
  const ids = new Set()
  for (const item of variants) {
    if (!item || typeof item.id !== 'string' || !/^[a-z0-9_-]{1,80}$/i.test(item.id) || ids.has(item.id) ||
        typeof item.label !== 'string' || !item.label.trim() || item.label.length > 100 ||
        typeof item.path !== 'string' || !item.path.trim() || item.path.length > 5000 ||
        (item.draftingFacts !== undefined && typeof item.draftingFacts !== 'string') ||
        (item.priority !== undefined && !validPriority(item.priority)) ||
        (item.titleKeywords !== undefined && !validKeywords(item.titleKeywords))) {
      throw new Error('Each profile resume needs a unique id, label, path, and valid optional titleKeywords, draftingFacts, and priority.')
    }
    ids.add(item.id)
  }
  return variants
}

function validKeywords(value) {
  return Array.isArray(value) && value.length <= 20 && value.every((word) => typeof word === 'string' && word.trim() && word.length <= 100)
}

function validPriority(value) {
  return Number.isInteger(value) && value >= 0 && value <= MAX_PRIORITY
}

function titleMatch(item, title) {
  const normalized = title.toLowerCase().replace(/[-\s]+/g, ' ').trim()
  return (item.titleKeywords ?? []).reduce((longest, keyword) => {
    const phrase = keyword.toLowerCase().replace(/[-\s]+/g, ' ').trim()
    const escaped = phrase.replace(/[.*+?^$(){}|[\]\\]/g, '\\$&')
    const pattern = new RegExp('(?:^|[^a-z0-9])' + escaped + '(?:$|[^a-z0-9])')
    return pattern.test(normalized) ? Math.max(longest, phrase.length) : longest
  }, 0)
}

export function managementRole(title = '', notes = '') {
  const track = String(notes).match(/(?:^|\|)\s*Track:\s*([^|]+)/i)?.[1]?.trim() ?? ''
  if (track) return /^(?:it manager jobs|director|management)\b/i.test(track)
  const name = String(title)
  if (/\b(?:director|chief information officer|chief technology officer|cio|cto|vice president|vp)\b/i.test(name)) return true
  if (/\b(?:account|product|sales|customer success|project|program) manager\b/i.test(name)) return false
  const technical = '(?:IT|information technology|technology|infrastructure|systems?|network|platform|engineering|service desk|security|enterprise applications|ERP|cloud|devops)'
  return new RegExp(`\\b${technical}\\b.{0,60}\\bmanager\\b|\\bmanager\\b.{0,60}\\b${technical}\\b`, 'i').test(name)
}

function recommend(items, title, isDefault, notes = '') {
  if (managementRole(title, notes)) {
    const management = items.find((item) => item.defaultRole === 'management')
    if (management) return management
  }
  const highest = Math.max(0, ...items.map((item) => item.priority ?? 0))
  if (!highest) return items.find(isDefault)
  const preferred = items.filter((item) => item.priority === highest)
  const match = preferred.map((item) => ({ item, length: titleMatch(item, title) }))
    .filter(({ length }) => length > 0)
    .sort((a, b) => b.length - a.length || Number(isDefault(b.item)) - Number(isDefault(a.item)))[0]
  return match?.item ?? preferred.find(isDefault) ?? preferred[0]
}

function decodeUpload(file) {
  const { name, contentBase64 } = file ?? {}
  if (typeof name !== 'string' || name.length > 160 || name !== name.trim() || /[/\\:<>"|?*\u0000-\u001f]/u.test(name) ||
      /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])\./i.test(name) || !EXTENSIONS.has(extname(name).toLowerCase())) {
    throw fail(400, 'Choose a PDF, DOC, DOCX, RTF, TXT, or Markdown file with a valid filename.')
  }
  if (typeof contentBase64 !== 'string' || !contentBase64 || contentBase64.length > MAX_BASE64) {
    throw fail(400, 'Upload a nonempty résumé of up to 12 MiB.')
  }
  const bytes = Buffer.from(contentBase64, 'base64')
  if (!bytes.length || bytes.length > MAX_BYTES || bytes.toString('base64') !== contentBase64) throw fail(400, 'Invalid résumé file content.')
  return { name, bytes }
}

export class ResumeLibrary {
  #tail = Promise.resolve()

  constructor(profilePath) {
    this.profilePath = resolve(profilePath)
    this.root = dirname(this.profilePath)
  }

  async readProfile() {
    try {
      const profile = JSON.parse(await readFile(this.profilePath, 'utf8'))
      if (!profile || typeof profile !== 'object' || Array.isArray(profile)) throw new Error('Expected a profile object.')
      return profile
    } catch (error) {
      if (error.code === 'ENOENT') return { values: {} }
      throw new Error(`Could not read the profile: ${error.message}`)
    }
  }

  #isDefault(profile, item) {
    const path = profile.values?.resume
    return typeof path === 'string' && Boolean(path) && resolve(this.root, path) === resolve(this.root, item.path)
  }

  selection(profile, id, title = '', notes = '') {
    const items = resumeVariants(profile)
    if (id) return items.find((item) => item.id === id)
    return recommend(items.filter((item) => !item.archived), title, (item) => this.#isDefault(profile, item), notes)
  }

  async #describe(profile, item) {
    const info = await stat(resolve(this.root, item.path)).catch((error) => {
      if (['ENOENT', 'ENOTDIR'].includes(error.code)) return null
      throw error
    })
    return { id: item.id, label: item.label, titleKeywords: item.titleKeywords ?? [], draftingFacts: item.draftingFacts ?? '',
      filename: basename(item.path), sourceFilename: item.sourcePath ? basename(item.sourcePath) : null,
      version: item.version ?? 1, priority: item.priority ?? 0, defaultRole: item.defaultRole ?? null, archived: item.archived === true,
      isDefault: !item.archived && this.#isDefault(profile, item), available: Boolean(info?.isFile()) }
  }

  async list(title = '', notes = '') {
    const profile = await this.readProfile()
    const items = await Promise.all(resumeVariants(profile).map((item) => this.#describe(profile, item)))
    const preferred = recommend(items.filter((item) => !item.archived && item.available), title, (item) => item.isDefault, notes)
    return items.map((item) => ({ ...item, recommended: item === preferred, matched: titleMatch(item, title) > 0 }))
      .sort((a, b) => Number(b.recommended) - Number(a.recommended) || b.priority - a.priority)
  }

  async file(id, { source = false } = {}) {
    const profile = await this.readProfile()
    const item = resumeVariants(profile).find((variant) => variant.id === id)
    const relative = source ? item?.sourcePath : item?.path
    if (!relative) throw fail(404, 'Résumé file not found.')
    const path = resolve(this.root, relative)
    try {
      const info = await stat(path)
      if (!info.isFile()) throw fail(404, 'The résumé file is unavailable.')
      if (info.size > MAX_BYTES) throw fail(413, 'The résumé exceeds the 12 MiB download limit.')
      return { filename: basename(relative), bytes: await readFile(path) }
    } catch (error) {
      if (['ENOENT', 'ENOTDIR'].includes(error.code)) throw fail(404, 'The résumé file is unavailable.')
      throw error
    }
  }

  change(id, input) {
    const request = this.#tail.then(() => this.#change(id, input))
    this.#tail = request.catch(() => {})
    return request
  }

  async #change(id, input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw fail(400, 'Send résumé details as a JSON object.')
    const profile = await this.readProfile()
    const variants = resumeVariants(profile)
    const original = id ? variants.find((item) => item.id === id) : null
    if (id && !original) throw fail(404, 'Résumé not found.')
    if (!id && variants.length >= 50) throw fail(409, 'The profile supports up to 50 résumé entries.')
    if (!id && !input.file) throw fail(400, 'Choose a résumé file to upload.')

    const label = input.label ?? original?.label
    if (typeof label !== 'string' || !label.trim() || label.length > 100) throw fail(400, 'Enter a label up to 100 characters.')
    if (input.titleKeywords !== undefined && !validKeywords(input.titleKeywords)) throw fail(400, 'Enter up to 20 job-title keywords, each up to 100 characters.')
    if (input.priority !== undefined && !validPriority(input.priority)) throw fail(400, 'Résumé priority must be an integer from 0 to 100.')
    if (input.draftingFacts !== undefined && (typeof input.draftingFacts !== 'string' || input.draftingFacts.length > 7000)) throw fail(400, 'Drafting facts must be text up to 7,000 characters.')
    if (['archived', 'makeDefault'].some((key) => input[key] !== undefined && typeof input[key] !== 'boolean')) throw fail(400, 'Use true or false for archive and default settings.')

    const item = { ...original, id: original?.id ?? randomUUID(), label: label.trim() }
    if (input.priority !== undefined) item.priority = input.priority
    if (input.titleKeywords !== undefined) item.titleKeywords = input.titleKeywords.map((word) => word.trim())
    if (input.draftingFacts !== undefined) item.draftingFacts = input.draftingFacts.trim()
    if (input.archived !== undefined) item.archived = input.archived
    if (item.archived && input.makeDefault) throw fail(400, 'Restore this résumé before making it the default.')

    const upload = input.file === undefined ? null : decodeUpload(input.file)
    let sourceFile
    if (upload) {
      const folder = ['private', 'resume-library', randomUUID()].join('/')
      delete item.resumeFacts
      delete item.resumeFactsTruncated
      delete item.sourcePath
      const extension = extname(upload.name)
      if (MARKDOWN.has(extension.toLowerCase())) {
        if (upload.bytes.length > 512 * 1024) throw fail(400, 'Markdown résumés must be 512 KiB or smaller.')
        let source
        try { source = new TextDecoder('utf-8', { fatal: true }).decode(upload.bytes) } catch { throw fail(400, 'Save the Markdown file as UTF-8.') }
        const { bytes, facts, factsTruncated } = await renderMarkdownResume(source, item.label)
        if (bytes.length > MAX_BYTES) throw fail(400, 'The formatted résumé exceeds 12 MiB.')
        item.sourcePath = `${folder}/${upload.name}`
        sourceFile = { path: join(this.root, item.sourcePath), bytes: upload.bytes }
        item.resumeFacts = facts
        item.resumeFactsTruncated = factsTruncated
        upload.name = `${basename(upload.name, extension)}.pdf`
        upload.bytes = bytes
      }
      item.path = `${folder}/${upload.name}`
      item.version = original ? (original.version ?? 1) + 1 : 1
    }
    const wasDefault = original && this.#isDefault(profile, original)
    if (input.makeDefault && !upload && !(await this.#describe(profile, item)).available) throw fail(400, 'Replace the missing file before making it the default.')
    if (item.archived && wasDefault) delete profile.values.resume
    else if (input.makeDefault || (upload && wasDefault && !item.archived)) profile.values = { ...profile.values, resume: item.path }
    profile.resumes = original ? variants.map((variant) => variant === original ? item : variant) : [...variants, item]

    const uploadPath = upload && join(this.root, item.path)
    const temp = `${this.profilePath}.${randomUUID()}.tmp`
    let ownsUploadDirectory = false
    try {
      await mkdir(this.root, { recursive: true })
      if (uploadPath) {
        await mkdir(dirname(dirname(uploadPath)), { recursive: true })
        await mkdir(dirname(uploadPath))
        ownsUploadDirectory = true
        await writeFile(uploadPath, upload.bytes, { flag: 'wx' })
        if (sourceFile) await writeFile(sourceFile.path, sourceFile.bytes, { flag: 'wx' })
      }
      await writeFile(temp, JSON.stringify(profile, null, 2) + '\n', { flag: 'wx' })
      await rename(temp, this.profilePath)
    } catch (error) {
      await Promise.allSettled([unlink(temp), ownsUploadDirectory && unlink(uploadPath), ownsUploadDirectory && sourceFile && unlink(sourceFile.path)])
      throw error
    }
    return this.#describe(profile, item)
  }
}
