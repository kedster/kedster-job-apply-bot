import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { versionRecord, versionRecords } from './record-schema.mjs'

export function copyPageText({ capturedAt, entries, truncated }) {
  const text = entries.flatMap((entry) => {
    if (entry.kind === 'text') return [entry.text]
    return [entry.label, ...(entry.options ?? [])].filter(Boolean)
  }).join('\n')
  return { capturedAt, text, truncated }
}

export class PageInventoryStore {
  constructor(directory) {
    this.directory = directory
    this.cache = new Map()
    this.writes = new Map()
  }

  async get(id) {
    if (!/^[0-9a-f-]{36}$/.test(id)) throw new Error('Invalid task ID.')
    if (!this.cache.has(id)) {
      const read = this.#load(id).catch((error) => {
        this.cache.delete(id)
        throw error
      })
      this.cache.set(id, read)
    }
    return this.cache.get(id)
  }

  async #load(id) {
    if (!this.directory) return []
    let saved
    try {
      saved = JSON.parse(await readFile(join(this.directory, `${id}.json`), 'utf8'))
    } catch (error) {
      if (error.code === 'ENOENT') return []
      throw error
    }
    const migrated = versionRecords(saved, 'page inventory')
    if (migrated !== saved) await this.#save(id, migrated)
    return migrated
  }

  async #save(id, inventories) {
    if (!this.directory) return
    await mkdir(this.directory, { recursive: true })
    const path = join(this.directory, `${id}.json`)
    await writeFile(`${path}.tmp`, JSON.stringify(inventories, null, 2))
    await rename(`${path}.tmp`, path)
  }

  async add(id, snapshot) {
    const previous = this.writes.get(id) ?? Promise.resolve()
    const write = previous.then(async () => {
      const inventories = [...await this.get(id)]
      const inventory = versionRecord({ capturedAt: new Date().toISOString(), ...snapshot }, 'page inventory')
      inventories.push(inventory)
      await this.#save(id, inventories)
      this.cache.set(id, Promise.resolve(inventories))
      return inventory
    })
    this.writes.set(id, write.then(() => undefined, () => undefined))
    return write
  }
}

export async function inspectPage(page) {
  return page.evaluate(() => {
    const entries = []
    const maxEntries = 2000
    const maxText = 100000
    let textSize = 0
    let truncated = false
    const forms = new Map()
    const visible = (element) => {
      const style = getComputedStyle(element)
      return style.display !== 'none' && style.visibility !== 'hidden' && element.getClientRects().length > 0
    }
    const selector = (element) => {
      const parts = []
      for (let node = element; node && node.nodeType === Node.ELEMENT_NODE; node = node.parentElement) {
        const tag = node.localName
        const siblings = [...node.parentNode.children].filter((child) => child.localName === tag)
        parts.unshift(`${CSS.escape(tag)}:nth-of-type(${siblings.indexOf(node) + 1})`)
      }
      const path = parts.join(' > ')
      const root = element.getRootNode()
      return root.host ? `${selector(root.host)} >>>> ${path}` : path
    }
    const append = (entry) => {
      if (entries.length >= maxEntries) { truncated = true; return false }
      const size = JSON.stringify(entry).length
      if (textSize + size > maxText) { truncated = true; return false }
      textSize += size
      entries.push({ number: entries.length + 1, ...entry })
      return true
    }
    const label = (element) => {
      const labels = element.labels ? [...element.labels].map((item) => {
        const copy = item.cloneNode(true)
        copy.querySelectorAll('input, textarea, select, button').forEach((control) => control.remove())
        return copy.textContent.trim()
      }).filter(Boolean) : []
      const labelledBy = (element.getAttribute('aria-labelledby') ?? '').split(/\s+/)
        .map((id) => element.getRootNode().getElementById(id)?.textContent?.trim()).filter(Boolean).join(' ')
      const text = ['input', 'textarea', 'select'].includes(element.localName) ||
        element.matches('[contenteditable="true"], [role="textbox"], [role="combobox"]') ? '' : element.innerText?.trim()
      return element.getAttribute('aria-label') || labelledBy || labels.join(' ') || text ||
        element.getAttribute('placeholder') || element.getAttribute('title') || element.getAttribute('name') || ''
    }
    const formNumber = (element, custom) => {
      const form = element.form ?? (custom ? element.closest('form') : null)
      if (!form) return null
      if (!forms.has(form)) forms.set(form, forms.size + 1)
      return forms.get(form)
    }
    const inSiteChrome = (element) => {
      for (let node = element; node; node = node.getRootNode().host) {
        if (node.closest('header, nav, footer, [role="banner"], [role="navigation"], [role="contentinfo"], [role="search"]')) return true
      }
      return false
    }
    function* walk(root) {
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT)
      let node
      while ((node = walker.nextNode())) {
        yield node
        if (node.shadowRoot) yield* walk(node.shadowRoot)
      }
    }
    for (const node of walk(document.body)) {
      if (node.nodeType === Node.TEXT_NODE) {
        const parent = node.parentElement ?? node.getRootNode().host
        if (!parent || parent.closest('button, select, textarea, script, style, noscript, [contenteditable="true"]') || !visible(parent)) continue
        const text = node.textContent.replace(/\s+/g, ' ').trim()
        if (text && !append({ kind: 'text', text })) break
        continue
      }
      if (!visible(node)) continue
      const tag = node.localName
      const role = node.getAttribute('role')
      const type = tag === 'input' ? node.type.toLowerCase() : ''
      if (tag === 'input' && type === 'hidden') continue
      const nativeField = ['input', 'textarea', 'select'].includes(tag) && !['submit', 'button', 'reset', 'image'].includes(type)
      const customField = !nativeField && ['textbox', 'combobox', 'checkbox', 'radio', 'switch', 'listbox'].includes(role) &&
        ![...node.querySelectorAll('input, textarea, select')].some(visible)
      const isField = nativeField || customField
      const isClick = tag === 'button' || (tag === 'a' && node.hasAttribute('href')) ||
        (tag === 'input' && ['submit', 'button', 'reset', 'image'].includes(type)) || role === 'button'
      if (!isField && !isClick) continue
      const entry = {
        kind: isField ? (tag === 'select' || ['combobox', 'listbox'].includes(role) ? 'dropdown' : 'field') : 'click',
        label: label(node),
        selector: selector(node),
        tag,
        ...(role && { role }),
        type: type || (tag === 'button' ? node.type : customField ? `custom:${role}` : ''),
        form: formNumber(node, customField),
        disabled: node.matches(':disabled') || node.getAttribute('aria-disabled') === 'true',
        readOnly: Boolean(node.readOnly || node.getAttribute('aria-readonly') === 'true'),
        rect: (() => { const r = node.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height } })()
      }
      if (isField) {
        entry.siteControl = inSiteChrome(node)
        entry.id = node.id || null
        entry.name = node.getAttribute('name')
        entry.ariaLabel = node.getAttribute('aria-label')
        entry.placeholder = node.getAttribute('placeholder')
        const preceding = node.previousElementSibling
        entry.precedingText = preceding?.matches('label,legend,p,span') ? preceding.textContent.trim().slice(0, 300) : null
        const fieldset = node.closest('fieldset')
        entry.fieldsetPosition = fieldset
          ? `${fieldset.querySelector('legend')?.textContent.trim() ?? ''}:${[...fieldset.querySelectorAll('input,textarea,select')].indexOf(node) + 1}`
          : null
        entry.frame = 'main'
        entry.shadowPath = entry.selector.split(' >>>> ').slice(0, -1)
        entry.required = Boolean(node.required || node.getAttribute('aria-required') === 'true' ||
          (entry.form !== null && /(?:[*]\s*$|\(required\)\s*$)/i.test(entry.label)))
        const gravitySelect = customField && role === 'combobox' && tag === 'button' &&
          node.matches('.g-select-control__button') && Boolean(node.closest('.g-select'))
        const selectedOptions = gravitySelect ? [...node.querySelectorAll('.g-select-control__option-text')].filter(visible) : []
        const placeholders = gravitySelect ? [...node.querySelectorAll('.g-select-control__placeholder')].filter(visible) : []
        const gravitySelected = Boolean(selectedOptions.length === 1 && selectedOptions[0].textContent.trim() &&
          node.getAttribute('aria-expanded') === 'false' && placeholders.length === 0)
        entry.missing = gravitySelect ? entry.required && !gravitySelected : node.required ? Boolean(node.validity?.valueMissing) : null
        entry.invalid = Boolean((node.validity && !node.validity.valid) ||
          ['true', 'grammar', 'spelling'].includes(node.getAttribute('aria-invalid')) || gravitySelect && entry.required && !gravitySelected)
        const radioGroup = type === 'radio' && node.name
          ? [...(node.form?.elements ?? node.getRootNode().querySelectorAll('input[type="radio"]'))]
            .filter((other) => other.type === 'radio' && other.name === node.name && other.form === node.form)
          : [node]
        entry.filled = gravitySelect ? gravitySelected : customField ? null : type === 'radio' ? radioGroup.some((radio) => radio.checked)
          : type === 'checkbox' ? Boolean(node.checked)
          : type === 'file' ? Boolean(node.files?.length)
            : Boolean(String(node.value ?? '').trim())
        if (tag === 'select') entry.options = [...node.options].map((option) => option.label)
      }

      if (!append(entry)) break
    }
    for (const entry of entries) {
      if (entry.kind !== 'click') continue
      entry.requiredFields = entry.form === null ? null : entries
        .filter((field) => field.form === entry.form && field.required && !field.disabled)
        .map((field) => field.number)
      entry.missingRequiredFields = entry.requiredFields === null ? null : entry.requiredFields
        .filter((number) => entries[number - 1].missing === true)
    }
    const alerts = []
    for (const node of walk(document.body)) {
      if (node.nodeType !== Node.ELEMENT_NODE || !node.matches('[role="alert"], [aria-live="assertive"]')) continue
      if (!visible(node)) continue
      const copy = node.cloneNode(true)
      copy.querySelectorAll('input, textarea, select').forEach((control) => control.remove())
      const message = copy.textContent.replace(/\s+/g, ' ').trim()
      if (message) alerts.push(message.slice(0, 500))
      if (alerts.length >= 100) { truncated = true; break }
    }
    return {
      entries,
      alerts,
      counts: {
        text: entries.filter((entry) => entry.kind === 'text').length,
        fields: entries.filter((entry) => entry.kind === 'field').length,
        dropdowns: entries.filter((entry) => entry.kind === 'dropdown').length,
        clicks: entries.filter((entry) => entry.kind === 'click').length
      },
      truncated,
      limitations: 'Visible elements in the document and open shadow roots only; frames, closed shadow roots, future steps, and non-semantic controls are not mapped. Form requirements do not prove which action is safe.'
    }
  })
}

export function summarizeValidation(inventory) {
  const fields = inventory.entries.filter((entry) =>
    (entry.kind === 'field' || entry.kind === 'dropdown') && !entry.siteControl && !entry.disabled && !entry.readOnly)
  const describe = ({ number, label, selector, required, type }) => ({ number, label, selector, required, type })
  return {
    unanswered: fields.filter((field) => field.filled === false).map(describe),
    invalid: fields.filter((field) => field.invalid).map(describe),
    unknownRequired: fields.filter((field) => field.required && field.missing === null).map(describe),
    unknownValues: fields.filter((field) => field.filled === null).map(describe),
    alerts: inventory.alerts ?? [],
    truncated: inventory.truncated,
    limitations: inventory.limitations
  }
}
