import { appendFile, mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { fieldDescriptor, resolveField } from './resolver.mjs'
import { inspectPage } from './page-inventory.mjs'
import { versionRecord, versionRecords } from './record-schema.mjs'
import { browserGate } from './browser-gates.mjs'

const cleanHost = (url) => {
  const host = encodeURIComponent(new URL(url).hostname)
  return /^\.{1,2}$|^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(host) ? 'host-' + host : host
}
const safeText = (value, max = 500) => typeof value === 'string' ? value.slice(0, max) : null
const events = new Set(['focus', 'input', 'change', 'click', 'select', 'file', 'nav', 'submit', 'intervention', 'drift', 'failure'])
async function replaceFile(path, contents) {
  await writeFile(path + '.tmp', contents)
  await rename(path + '.tmp', path)
}
const fieldsIn = (page) => page.entries.filter((entry) => ['field', 'dropdown'].includes(entry.kind) &&
  !entry.siteControl && !entry.disabled && !entry.readOnly && !['password', 'hidden'].includes(entry.type))

function installCapture(binding) {
  const describe = (node) => {
    const parts = []
    for (let element = node; element; element = element.parentElement) {
      const siblings = [...(element.parentNode?.children ?? [element])].filter((sibling) => sibling.localName === element.localName)
      parts.unshift(`${CSS.escape(element.localName)}:nth-of-type(${siblings.indexOf(element) + 1})`)
    }
    const root = node.getRootNode()
    return root.host ? `${describe(root.host)} >>>> ${parts.join(' > ')}` : parts.join(' > ')
  }
  const framePath = () => {
    const parts = []
    for (let view = window; view !== view.top; view = view.parent) {
      const parent = view.parent
      let index = 0
      while (index < parent.length && parent[index] !== view) index++
      parts.unshift(index)
    }
    return parts.length ? `main/${parts.join('/')}` : 'main'
  }
  for (const type of ['focusin', 'input', 'change', 'click', 'select', 'submit']) {
    document.addEventListener(type, (event) => {
      if (!event.isTrusted) return
      const node = event.composedPath().find((target) => target instanceof Element)
      if (!node) return
      if (node.matches('input[autocomplete="username"],input[type="password"],input[autocomplete="one-time-code"]') ||
          [...document.querySelectorAll('input[type="password"],input[autocomplete="one-time-code"]')].some((field) => field.getClientRects().length)) return
      const selector = describe(node)
      const input = node.matches('input,textarea,select,[contenteditable],[role="combobox"]')
      const eventType = type === 'focusin' ? 'focus' : type === 'change' && node.type === 'file' ? 'file'
        : type === 'change' && node.localName === 'select' ? 'select' : type
      const applicationSubmit = type === 'submit' && node.matches('form') &&
        !node.closest('header,nav,footer,[role="search"]') &&
        !node.querySelector('input[type="password"],input[autocomplete="one-time-code"]')
      let label = node.getAttribute('aria-label') ||
        [...(node.labels ?? [])].map((item) => [...item.childNodes]
          .filter((child) => child.nodeType === Node.TEXT_NODE).map((child) => child.textContent).join(' ')).join(' ') ||
        node.getAttribute('placeholder') || null
      if (label && input && node.type !== 'file' && typeof node.value === 'string' && node.value) {
        label = label.replaceAll(node.value, '[REDACTED]')
      }
      window[binding]({ event: eventType, selector, label, type: node.getAttribute('type') || node.localName,
        frame: framePath(), shadowPath: selector.split(' >>>> ').slice(0, -1),
        value: input ? '[REDACTED]' : null, applicationSubmit }).catch(() => {})
    }, { capture: true })
  }
}

function sanitizedSnapshot(omitPageText) {
  const inert = document.implementation.createHTMLDocument('')
  const restricted = omitPageText || [...document.querySelectorAll('input')].some((node) =>
    node.getClientRects().length && node.matches('[type=password],[autocomplete="one-time-code"]')) ||
    /verify (?:your |the )?e-?mail|check your (?:e-?mail|inbox)|thank you for (applying|your application)|successfully submitted|application (has been |was )?(received|submitted)/i
      .test(document.body?.innerText ?? '')
  const valueAttrs = /^(?:value|checked|selected|aria-checked|aria-selected|aria-pressed|aria-valuetext|aria-valuenow|data-value|data-answer|data-selected)$/i
  const urlAttrs = /^(?:href|src|srcset|action|formaction|poster|xlink:href|ping|background|srcdoc)$/i
  const secrets = new Set()
  const gather = (root) => {
    for (const node of root.querySelectorAll('*')) {
      if (node.shadowRoot) gather(node.shadowRoot)
      if (node.matches('input:not([type=file]),textarea,select') && node.value?.length >= 3) secrets.add(node.value)
      if (node.matches('input[type=file]')) for (const file of node.files) secrets.add(file.name)
      if (node.matches('select')) {
        for (const option of node.selectedOptions) if (option.value && option.text.length >= 3) secrets.add(option.text)
      }
      if (node.matches('[contenteditable]:not([contenteditable=false])') && node.innerText?.length >= 3) secrets.add(node.innerText)
    }
  }
  gather(document)
  const redact = (text) => {
    for (const secret of secrets) text = text.replaceAll(secret, '[REDACTED]')
    return text
  }
  const clone = (node) => {
    if (node.nodeType === Node.TEXT_NODE) return inert.createTextNode(restricted ? '' : redact(node.textContent))
    if (!(node instanceof Element) || node.matches('script,style,meta[http-equiv],base')) return null
    const copy = inert.importNode(node, false)
    for (const attr of [...copy.attributes]) {
      if (/^on/i.test(attr.name) || attr.name === 'style' || valueAttrs.test(attr.name) || urlAttrs.test(attr.name) ||
          /token|secret|password|session|csrf/i.test(attr.name)) copy.removeAttribute(attr.name)
      else if (restricted && !['type', 'role', 'class', 'required', 'disabled', 'readonly'].includes(attr.name)) copy.removeAttribute(attr.name)
      else copy.setAttribute(attr.name, redact(attr.value))
    }
    if (node.matches('textarea,[contenteditable]:not([contenteditable=false]),[aria-live],[role=alert]')) {
      copy.textContent = '[REDACTED]'
      return copy
    }
    for (const child of node.childNodes) {
      const item = clone(child)
      if (item) copy.append(item)
    }
    if (node.shadowRoot) {
      const shadow = inert.createElement('template')
      shadow.setAttribute('shadowrootmode', 'open')
      for (const child of node.shadowRoot.childNodes) {
        const item = clone(child)
        if (item) shadow.content.append(item)
      }
      copy.append(shadow)
    }
    return copy
  }
  return '<!doctype html>\n' + clone(document.documentElement).outerHTML
}

export class Recorder {
  constructor(root, onError = () => {}) {
    Object.assign(this, { root, onError, runs: new Map() })
  }

  current(taskId) {
    const meta = this.runs.get(taskId)?.meta
    return meta ? { ...meta } : null
  }

  async start(task) {
    const host = cleanHost(task.url)
    const id = randomUUID()
    const dir = join(this.root, host, id)
    const meta = { schema: 1, id, taskId: task.id, host: new URL(task.url).hostname, startedAt: new Date().toISOString(),
      active: true, outcome: 'abandoned', promoted: false }
    const run = { dir, meta, page: null, fieldPlan: {}, candidates: [], index: 0, snapshots: 0, tail: Promise.resolve() }
    this.runs.set(task.id, run)
    await mkdir(join(dir, 'snapshots'), { recursive: true })
    await writeFile(join(dir, 'meta.json'), JSON.stringify(meta, null, 2))
    await writeFile(join(dir, 'steps.jsonl'), '')
    await this.savePlan(run)
    return id
  }

  async attach(task, page) {
    const run = this.runs.get(task.id)
    if (!run) return
    run.page = page
    const binding = '__applicationTrace_' + run.meta.id.replaceAll('-', '')
    await page.exposeFunction(binding, (entry) => {
      if (this.runs.get(task.id) !== run || !run.meta.active || this.isPrivate?.(task.id)) return
      const resolvedBy = Object.values(run.fieldPlan).find((item) => item.expected.selector === entry?.selector)?.resolvedBy
      this.record(task.id, { ...entry, resolvedBy }, run.source ?? 'operator')
      if (entry?.event === 'submit') {
        if (entry.applicationSubmit) run.submitObserved = true
        this.snapshot(task.id)
      }
    })
    await page.evaluateOnNewDocument(installCapture, binding)
    page.on('framenavigated', (frame) => {
      if (this.runs.get(task.id) !== run || !run.meta.active) return
      const parts = ['main']
      for (let current = frame, parent = current.parentFrame(); parent; current = parent, parent = parent.parentFrame()) {
        parts.splice(1, 0, parent.childFrames().indexOf(current))
      }
      this.record(task.id, { event: 'nav', frame: parts.join('/') })
      if (frame === page.mainFrame()) this.snapshot(task.id)
    })
    page.once('close', () => {
      if (this.runs.get(task.id) === run && run.meta.active) this.outcome(task.id, 'abandoned')
    })
  }

  write(run, callback) {
    const work = run.tail.then(callback)
    run.tail = work.catch((error) => this.onError(error))
    return run.tail
  }

  record(taskId, payload, source = 'operator') {
    const run = this.runs.get(taskId)
    if (!run || !events.has(payload?.event)) return
    const entry = {
      schema: 1, index: ++run.index, timestamp: new Date().toISOString(), event: payload.event,
      selector: safeText(payload.selector, 2000), label: safeText(payload.label), type: safeText(payload.type, 80),
      frame: safeText(payload.frame, 80) ?? 'main',
      shadowPath: Array.isArray(payload.shadowPath) ? payload.shadowPath.slice(0, 16).map((part) => safeText(part, 1000)) : [],
      value: payload.value == null ? null : '[REDACTED]', source: source === 'profile' ? 'profile' : 'operator',
      resolvedBy: safeText(payload.resolvedBy, 80) ??
        (source === 'operator' && ['input', 'change', 'select', 'file'].includes(payload.event) ? 'operator' : null),
      ...(payload.event === 'drift' ? { reason: safeText(payload.reason) } : {})
    }
    return this.write(run, () => appendFile(join(run.dir, 'steps.jsonl'), JSON.stringify(entry) + '\n')).then(() => entry)
  }

  source(taskId, value) {
    const run = this.runs.get(taskId)
    if (run) run.source = value
  }

  assertRequired(taskId, { ok, unresolved, truncated }) {
    const run = this.runs.get(taskId)
    if (!run) return
    const entry = { schema: 1, index: ++run.index, timestamp: new Date().toISOString(),
      event: 'assert', source: 'runner', scope: 'required-fields', ok: ok === true,
      unresolved: Number.isSafeInteger(unresolved) && unresolved >= 0 ? unresolved : 0,
      truncated: truncated === true }
    return this.write(run, () => appendFile(join(run.dir, 'steps.jsonl'), JSON.stringify(entry) + '\n'))
  }

  async snapshot(taskId) {
    const run = this.runs.get(taskId)
    if (!run?.page || run.page.isClosed() || this.isPrivate?.(taskId)) return
    const privacyEpoch = this.privacyEpoch?.(taskId)
    const index = ++run.snapshots
    const frames = run.page.frames()
    await Promise.all(frames.map(async (frame, offset) => {
      const frameUrl = URL.canParse(frame.url()) ? new URL(frame.url()) : null
      const html = await frame.evaluate(sanitizedSnapshot, Boolean(run.submitObserved) || frameUrl?.hostname !== run.meta.host).catch(() => null)
      if (html && !this.isPrivate?.(taskId) && this.privacyEpoch?.(taskId) === privacyEpoch) await this.write(run, () =>
        !this.isPrivate?.(taskId) && this.privacyEpoch?.(taskId) === privacyEpoch ? writeFile(join(run.dir, 'snapshots', `${index}-${offset}.html`), html) : undefined)
    }))
  }

  outcome(taskId, outcome, active = false) {
    const run = this.runs.get(taskId)
    if (!run) return
    Object.assign(run.meta, { outcome, active, updatedAt: new Date().toISOString() })
    if (outcome === 'complete' && run.meta.promotionRequested) run.meta.promoted = true
    const contents = JSON.stringify(run.meta, null, 2)
    return this.write(run, () => replaceFile(join(run.dir, 'meta.json'), contents))
  }

  async confirm(task) {
    if (this.runs.has(task.id)) return this.outcome(task.id, 'complete')
    const trace = (await this.traces(task)).find(({ meta }) => meta.taskId === task.id)
    if (!trace) return
    Object.assign(trace.meta, { active: false, outcome: 'complete', updatedAt: new Date().toISOString() })
    if (trace.meta.promotionRequested) trace.meta.promoted = true
    await replaceFile(join(trace.dir, 'meta.json'), JSON.stringify(trace.meta, null, 2))
  }

  async close() {
    await Promise.all([...this.runs].map(([id, run]) =>
      run.meta.active ? this.outcome(id, 'abandoned') : run.tail))
  }

  savePlan(run) {
    const contents = JSON.stringify({ schema: 1, fields: run.fieldPlan, candidates: run.candidates }, null, 2)
    return this.write(run, () => replaceFile(join(run.dir, 'resolved.json'), contents))
  }

  async traces(task) {
    const hostDir = join(this.root, cleanHost(task.url))
    const entries = await readdir(hostDir, { withFileTypes: true }).catch((error) => {
      if (error.code === 'ENOENT') return []
      throw error
    })
    const traces = await Promise.all(entries.filter((entry) => entry.isDirectory() && /^[\da-f-]{36}$/.test(entry.name))
      .map(async (entry) => {
        const dir = join(hostDir, entry.name)
        try { return { dir, meta: JSON.parse(await readFile(join(dir, 'meta.json'), 'utf8')) } } catch { return null }
      }))
    return traces.filter(Boolean).sort((a, b) => b.meta.startedAt.localeCompare(a.meta.startedAt))
  }

  async get(task, traceId) {
    const trace = (await this.traces(task)).find(({ meta }) => meta.taskId === task.id && meta.id === traceId)
    if (!trace) throw Object.assign(new Error('No trace with that ID belongs to this record.'), { status: 404 })
    const run = this.runs.get(task.id)
    if (run?.meta.id === traceId) await run.tail
    const lines = (await readFile(join(trace.dir, 'steps.jsonl'), 'utf8')).split(/\r?\n/).filter(Boolean)
    return { schema: 1, meta: versionRecord(trace.meta, 'trace metadata'),
      events: versionRecords(lines.map(line => JSON.parse(line)), 'trace events') }
  }

  async plan(task, snapshot, configured, mode = 'configured') {
    const run = this.runs.get(task.id)
    if (!run) return { fields: configured, pending: [] }
    const live = fieldsIn(snapshot)
    run.candidates = live.map(({ number, ...entry }) => ({ number, ...fieldDescriptor(entry) }))
    const prior = (await this.traces(task)).filter(({ meta }) => (meta.promoted || meta.taskId === task.id) && meta.id !== run.meta.id)
    const templates = await Promise.all(prior.map(async ({ dir, meta }) => ({
      promoted: meta.promoted, fields: JSON.parse(await readFile(join(dir, 'resolved.json'), 'utf8')).fields
    })))
    const fields = []
    const pending = []
    for (const [index, field] of configured.entries()) {
      const uniqueAIKey = mode === 'ai' && configured.filter((entry) => entry.profileKey === field.profileKey).length === 1
      const key = mode + ':' + (uniqueAIKey ? field.profileKey : `${index}:${field.profileKey ?? 'draft'}`)
      const local = run.fieldPlan[key]
      const old = local?.operatorMapping ? local : templates
        .filter((template) => template.promoted || template.fields[key]?.operatorMapping)
        .map((template) => template.fields[key]).find((candidate) => candidate && (uniqueAIKey || candidate.configuredSelector === field.selector))
      const exact = live.filter((entry) => entry.selector === field.selector ||
        (entry.id && (field.selector === '#' + entry.id || field.selector === `[id="${entry.id}"]`)))
      const result = old ? resolveField(old.expected, live, old.operatorMapping) :
        exact.length === 1 ? resolveField(exact[0], live) : null
      if (result?.field) {
        const descriptor = fieldDescriptor(result.field)
        run.fieldPlan[key] = { configuredSelector: field.selector, expected: descriptor,
          ...(old?.operatorMapping ? { operatorMapping: descriptor } : {}), tier: result.tier, resolvedBy: result.resolvedBy }
        fields.push({ ...field, selector: descriptor.selector })
      } else if (old) {
        run.fieldPlan[key] = { configuredSelector: field.selector, expected: old.expected, resolvedBy: 'operator' }
        this.record(task.id, { event: 'drift', label: old.expected.label, selector: old.expected.selector,
          type: old.expected.type, frame: old.expected.frame, shadowPath: old.expected.shadowPath,
          resolvedBy: 'operator', reason: result?.drift })
        pending.push(`Map the changed field in Trace review: ${old.expected.label ?? field.profileKey ?? 'application field'}`)
      } else {
        fields.push(field)
      }
    }
    await this.savePlan(run)
    return { fields, pending }
  }

  async review(task, body) {
    const trace = (await this.traces(task)).find(({ meta }) => meta.taskId === task.id && (!body?.traceId || meta.id === body.traceId))
    if (!trace) throw Object.assign(new Error('No application trace is available for this task.'), { status: 404 })
    const run = this.runs.get(task.id)
    if (run?.meta.id === trace.meta.id) await run.tail
    const path = join(trace.dir, 'resolved.json')
    const saved = JSON.parse(await readFile(path, 'utf8'))
    if (body?.operation === 'map' || body?.operation === 'promote') {
      if (['queued', 'running'].includes(task.status)) throw new Error('Wait for the active fill to stop before reviewing its trace.')
      if (!run?.page || run.meta.id !== trace.meta.id || run.page.isClosed()) throw new Error('Open the captured application tab before validating a mapping.')
      if (this.isPrivate?.(task.id) || await browserGate(run.page) || new URL(run.page.url()).origin !== new URL(task.url).origin) throw new Error('Return to the public application form before reviewing a mapping.')
      const snapshot = await inspectPage(run.page)
      if (this.isPrivate?.(task.id) || await browserGate(run.page)) throw new Error('Trace review was cancelled for private account entry.')
      if (snapshot.truncated || new URL(run.page.url()).hostname !== trace.meta.host) throw new Error('Return to the captured application form before reviewing its mapping.')
      const live = fieldsIn(snapshot)
      if (body.operation === 'map') {
        const field = Object.hasOwn(saved.fields, body.key) && saved.fields[body.key]
        const candidate = saved.candidates.find((entry) => entry.number === body.number)
        if (!field || !candidate || field.expected.tag !== candidate.tag || field.expected.type !== candidate.type ||
            !resolveField(candidate, live, candidate).field) throw new Error('Select a live field of the same control type as the original.')
        saved.fields[body.key] = { ...field, expected: fieldDescriptor(candidate), operatorMapping: fieldDescriptor(candidate),
          tier: 1, resolvedBy: 'operator-mapping' }
        run.fieldPlan = saved.fields
        await this.savePlan(run)
        await this.record(task.id, { event: 'intervention', selector: candidate.selector, label: candidate.label, resolvedBy: 'operator-mapping' })
      } else {
        if ((!task.prepared && trace.meta.outcome !== 'complete') || !Object.keys(saved.fields).length ||
            Object.values(saved.fields).some((field) => field.resolvedBy === 'operator' || !resolveField(field.expected, live, field.operatorMapping).field)) {
          throw new Error('Promotion requires mappings that still match the live application form. Request it before submitting.')
        }
        run.meta.promotionRequested = true
        await this.outcome(task.id, run.meta.outcome, run.meta.active)
        Object.assign(trace.meta, run.meta)
      }
    } else if (body) throw new Error('Unknown trace operation.')
    return { meta: trace.meta, ...saved }
  }
}
