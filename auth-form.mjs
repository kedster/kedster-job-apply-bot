import { randomUUID } from 'node:crypto'
import { browserGate } from './browser-gates.mjs'

const fail = message => Object.assign(new Error(message), { status: 409 })

// Executed in the page. Values are not returned except hidden CSRF material inside
// the in-memory signature, which is hashed before any persistence.
export function inspectAuthForm(mode) {
  const visible = node => {
    const box = node.getBoundingClientRect()
    if (box.width < 2 || box.height < 2 || box.right <= 0 || node.matches(':disabled,[aria-disabled=true]')) return false
    for (let parent = node; parent; parent = parent.parentElement) {
      const style = getComputedStyle(parent)
      if (style.display === 'none' || style.visibility !== 'visible' || Number(style.opacity) === 0 || parent.matches('[hidden],[inert],[aria-hidden=true]')) return false
      if (box.bottom <= 0 && ['absolute', 'fixed'].includes(style.position)) return false
    }
    return true
  }
  const path = node => {
    const parts = []
    for (let item = node; item?.parentNode; item = item.parentElement) parts.unshift(`${CSS.escape(item.localName)}:nth-of-type(${[...item.parentNode.children].filter(other => other.localName === item.localName).indexOf(item) + 1})`)
    return parts.join(' > ')
  }
  const label = node => [node.name, node.id, node.getAttribute('aria-label'), ...(node.labels ?? [])].map(value => typeof value === 'string' ? value : value?.textContent ?? '').join(' ').toLowerCase()
  const inputs = [...document.querySelectorAll('input')].filter(visible)
  if ([...document.querySelectorAll('iframe')].some(visible)) return null
  const targets = inputs.filter(node => mode === 'email' ? node.autocomplete === 'one-time-code' : node.type === 'password')
  if (!targets.length || mode === 'email' && targets.length !== 1 || mode !== 'email' && targets.length > 2) return null
  const form = targets[0].form
  if (!form || targets.some(node => node.form !== form) || form.method !== 'post' || form.querySelector('input[type=file]') ||
      mode === 'account' && targets.some(node => node.autocomplete === 'current-password')) return null
  if ([...form.elements].some(node => !node.matches(':disabled') &&
      (node.type === 'password' || node.autocomplete === 'one-time-code') && !visible(node)) ||
      [...form.querySelectorAll('input[type=hidden]')].some(node => /^(?:password|pass|confirmpassword|email|username|code|otp)$/i.test(node.name))) return null
  const buttons = [...form.elements].filter(node => visible(node) && (node.tagName === 'BUTTON' && node.type === 'submit' || node.tagName === 'INPUT' && node.type === 'submit'))
  if ([...form.elements].some(node => ['BUTTON', 'INPUT'].includes(node.tagName) && node.type === 'submit' && /^(?:submit application|apply|apply now)$/i.test((node.innerText || node.value || '').trim()))) return null
  const buttonPattern = mode === 'account' ? /^(?:create (?:(?:an?|my|your) )?(?:candidate |applicant )?account|sign up|register)$/i :
    mode === 'login' ? /^(?:sign in|log in|login)$/i : /^(?:verify(?: (?:code|email|account|email address))?|confirm(?: (?:code|email|account))?|continue)$/i
  if (buttons.length !== 1 || !buttonPattern.test((buttons[0].innerText || buttons[0].value || '').trim())) return null
  const button = buttons[0], action = button.hasAttribute('formaction') ? button.formAction : form.action
  const target = button.getAttribute('formtarget') ?? form.getAttribute('target') ?? document.querySelector('base[target]')?.target ?? ''
  const method = (button.getAttribute('formmethod') || form.method).toLowerCase()
  const actionUrl = new URL(action)
  const actionPattern = mode === 'account' ? /\/(?:sign[-_]?up|register|registration|create[-_]?account|accounts?|users?)(?:\/|$)/i :
    mode === 'login' ? /\/(?:sign[-_]?in|log[-_]?in|login|auth(?:enticate)?|sessions?)(?:\/|$)/i : /\/(?:verify|verification|confirm(?:ation)?|otp|mfa|two[-_]?factor)(?:\/|$)/i
  const formAction = new URL(form.action)
  if (actionUrl.origin !== location.origin || formAction.origin !== location.origin || !actionPattern.test(formAction.pathname) ||
      !actionPattern.test(actionUrl.pathname) || method !== 'post' || target && target !== '_self') return null
  const fields = []
  for (const node of [...form.elements].filter(node => visible(node) && !['hidden', 'submit', 'button'].includes(node.type))) {
    if (node.tagName !== 'INPUT') return null
    const hints = label(node)
    const kind = mode === 'email' ? node === targets[0] ? 'code' : node.type === 'email' && node.readOnly ? 'email' : 'other' :
      node.type === 'password' ? 'password' : node.type === 'checkbox' && /privacy|terms|consent|agree|newsletter|notification|updates/.test(hints) ? 'consent' :
        node.type === 'email' || ['email', 'username'].includes(node.autocomplete) || /\b(?:e-?mail|username)\b/.test(hints) ? 'email' :
          mode !== 'login' && (node.autocomplete === 'given-name' || /\bfirst[-_ ]?name\b/.test(hints)) ? 'firstName' :
            mode !== 'login' && (node.autocomplete === 'family-name' || /\blast[-_ ]?name\b/.test(hints)) ? 'lastName' :
              mode !== 'login' && (node.autocomplete === 'name' || /\bfull[-_ ]?name\b/.test(hints)) ? 'name' : mode !== 'login' && node.type === 'tel' ? 'phone' : 'other'
    if (kind === 'other') return null
    fields.push({ selector: path(node), kind, type: node.type, readOnly: node.readOnly, min: node.minLength, max: node.maxLength,
      required: node.required || node.getAttribute('aria-required') === 'true', signature: [node.type, node.id, node.name, node.autocomplete, node.required, node.readOnly, node.minLength, node.maxLength, node.pattern, node.getAttribute('aria-required'), node.getAttribute('aria-invalid')] })
  }
  if (mode !== 'email' && !fields.some(field => field.kind === 'email')) return null
  return { mode, url: location.href, form: path(form), button: path(button), action, target, method, fields,
    signature: JSON.stringify([location.href, document.baseURI, action, method, target, fields.map(field => [field.selector, field.signature]),
      [...form.querySelectorAll('input[type=hidden]')].map(node => [node.name, node.value]), path(button), button.innerText || button.value]) }
}

export async function pinAuthForm(page, mode) {
  const form = await page.evaluate(inspectAuthForm, mode)
  if (!form) return null
  form.handle = await page.$(form.form)
  form.buttonHandle = await page.$(form.button)
  for (const field of form.fields) field.handle = await page.$(field.selector)
  form.dispose = async () => { await Promise.all([form.handle, form.buttonHandle, ...form.fields.map(field => field.handle)].map(handle => handle?.dispose())) }
  return form
}

export async function validateAuthForm(page, form, selected) {
  const gate = await browserGate(page)
  if (gate === 'captcha') throw Object.assign(fail('CAPTCHA needs your input in Chrome.'), { gate: 'captcha' })
  const current = await page.evaluate(inspectAuthForm, form.mode)
  if (!current || current.signature !== form.signature) throw fail('The account form changed. Review it manually before entering more information.')
  const targets = selected ? [selected] : form.fields
  for (const field of targets) {
    if (!field.handle || !await field.handle.evaluate((node, selector, expectedForm) => node.isConnected && node === document.querySelector(selector) &&
        node.form === expectedForm && !node.matches(':disabled,[aria-disabled=true]'), field.selector, form.handle)) throw fail('An account field was replaced. Review the original tab manually.')
  }
  if (!await form.handle.evaluate((node, selector) => node.isConnected && node === document.querySelector(selector), form.form) ||
      !await form.buttonHandle.evaluate((node, selector, expectedForm) => node.isConnected && node === document.querySelector(selector) && node.form === expectedForm, form.button, form.handle)) throw fail('The account control was replaced. Review it manually.')
}

export async function validAuthValues(form, values, beforeInput = false) {
  return form.handle.evaluate((node, fields, values, before) => {
    if (node.querySelector('[aria-invalid=true],[aria-invalid=grammar],[aria-invalid=spelling]')) return false
    for (const field of fields) {
      const live = document.querySelector(field.selector)
      if (!live) return false
      if (field.kind === 'consent') { if (field.required && !live.checked) return false; continue }
      const expected = values[field.kind]
      if (live.readOnly && expected && live.value !== expected) return false
      const copy = live.cloneNode()
      if (before && typeof expected === 'string') copy.value = expected
      if (field.required && !copy.value || copy.value && (field.max > 0 && copy.value.length > field.max || field.min > 0 && copy.value.length < field.min)) return false
      if (!copy.checkValidity()) return false
    }
    return [...node.elements].every(control => fields.some(field => document.querySelector(field.selector) === control) ||
      !control.willValidate || control.checkValidity())
  }, form.fields.map(({ handle, ...field }) => field), values, beforeInput)
}

export async function authSubmissionProbe(page, form) {
  const key = '__privateAuth_' + randomUUID().replaceAll('-', '')
  let requested = false
  const onRequest = request => { if (!['GET', 'HEAD', 'OPTIONS'].includes(request.method()) && request.url().split('#')[0] === form.action.split('#')[0]) requested = true }
  page.on('request', onRequest)
  await form.handle.evaluate((node, key, expected, selectors) => {
    const controls = selectors.map(selector => document.querySelector(selector))
    const state = { armed: false, submitted: false }
    const guard = event => {
      const button = document.querySelector(expected.button)
      const submitter = event.submitter
      const action = submitter?.hasAttribute('formaction') ? submitter.formAction : node.action
      const target = submitter?.getAttribute('formtarget') ?? node.getAttribute('target') ?? document.querySelector('base[target]')?.target ?? ''
      const method = (submitter?.getAttribute('formmethod') || node.method).toLowerCase()
      if (!state.armed || !node.isConnected || submitter && submitter !== button || action !== expected.action || target !== expected.target || method !== expected.method ||
          !node.checkValidity() || node.querySelector('[aria-invalid=true],[aria-invalid=grammar],[aria-invalid=spelling]') ||
          controls.some((control, index) => !control?.isConnected || control !== document.querySelector(selectors[index]) ||
            control.type !== expected.fields[index].type || control.readOnly !== expected.fields[index].readOnly || control.matches(':disabled,[aria-disabled=true]') ||
            expected.fields[index].required && (control.type === 'checkbox' ? !control.checked : !control.value))) { event.preventDefault(); return }
      state.submitted = true
    }
    node.addEventListener('submit', guard, true)
    window[key] = { state, dispose: () => node.removeEventListener('submit', guard, true) }
  }, key, { action: form.action, target: form.target, method: form.method, button: form.button, fields: form.fields.map(({ type, readOnly, required }) => ({ type, readOnly, required })) }, form.fields.map(field => field.selector))
  return {
    arm: () => page.evaluate(key => { if (window[key]) window[key].state.armed = true }, key),
    submitted: async () => requested || await page.evaluate(key => Boolean(window[key]?.state.submitted), key).catch(() => requested),
    dispose: async () => { page.off('request', onRequest); await page.evaluate(key => { window[key]?.dispose(); delete window[key] }, key).catch(() => {}) }
  }
}

export async function applicationReady(page, task) {
  if (!page || page.isClosed() || new URL(page.url()).origin !== new URL(task.url).origin) return false
  const expected = task.actions.filter(action => action.type === 'fill').flatMap(action => action.fields ?? []).map(field => field.selector).filter(Boolean)
  return page.evaluate(selectors => {
    const visible = node => node.getClientRects().length && getComputedStyle(node).visibility === 'visible' && !node.closest('[hidden],[aria-hidden=true]')
    if (document.readyState !== 'complete' || [...document.querySelectorAll('iframe')].some(visible) ||
        [...document.querySelectorAll('input[type=password],input[autocomplete="one-time-code"]')].some(node => visible(node) || node.value) ||
        /\b(?:code|password|verification).{0,60}\b(?:expired|invalid|incorrect|failed|error)\b/i.test(document.body?.innerText ?? '')) return false
    return [...document.querySelectorAll('button,input[type=submit]')].some(button => {
      if (!visible(button) || button.disabled || !button.form) return false
      const text = (button.innerText || button.value || '').trim()
      const explicit = /^submit application$/i.test(text)
      if (!explicit && (!/^(?:submit|apply|apply now)$/i.test(text) || /\/(?:login|signin|signup|register|verify)(?:\/|$)/i.test(location.pathname))) return false
      const matched = selectors.some(selector => { try { const node = document.querySelector(selector); return node && node.form === button.form && visible(node) && node.matches('input:not([type=hidden]):not([type=password]),textarea,select') } catch { return false } })
      return matched || !selectors.length && explicit && [...button.form.elements].some(node => visible(node) && node.required && node.matches('input:not([type=password]):not([type=hidden]),textarea,select'))
    })
  }, expected)
}
