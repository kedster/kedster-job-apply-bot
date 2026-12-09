import { setTimeout as delay } from 'node:timers/promises'

const isExtended = (selector) => /^(?:aria|pierce|text|xpath)[/=]|>>>|::-p-/.test(selector)

export function reviewOnlyQuestion(text) {
  return /\b(?:honeypot|captcha|human verification|leave (?:this (?:field|question) |it )?(?:blank|empty)|do not fill (?:this|in this)|not for (?:humans?|applicants?)|(?:bots?|robots?|automated (?:agents?|systems?)) only|only (?:bots?|robots?|automated (?:agents?|systems?))|if you(?: are|['’]re) (?:an? )?(?:ai|bot|robot|llm|language model|automated)|(?:ignore|disregard) (?:all |any |the )?(?:previous|prior|above|earlier) instructions|(?:system|developer) prompt)\b/i.test(String(text ?? ''))
}

export async function mayAutofill(element) {
  const field = await element.evaluate((node) => {
    if (!node.isConnected || node.matches('input:is([type=hidden],[type=password],[autocomplete="one-time-code"]),:disabled,[readonly],[aria-readonly=true]')) return null
    const rect = node.getBoundingClientRect()
    if (rect.width < 2 || rect.height < 2 || rect.right <= 0) return null
    for (let ancestor = node; ancestor; ancestor = ancestor.parentElement ?? ancestor.getRootNode().host) {
      const style = getComputedStyle(ancestor)
      if (style.display === 'none' || style.visibility !== 'visible' || Number(style.opacity) === 0 ||
          ancestor.matches('[hidden],[inert],[aria-hidden=true]')) return null
      if (rect.bottom <= 0 && ['absolute', 'fixed'].includes(style.position)) return null
    }
    const referenceText = (name) => (node.getAttribute(name) ?? '').split(/\s+/).filter(Boolean)
      .map((id) => node.getRootNode().getElementById?.(id)?.textContent)
    return [node.name, node.id, node.getAttribute('aria-label'), node.getAttribute('placeholder'), node.getAttribute('title'),
      ...Array.from(node.labels ?? [], (label) => label.textContent), ...referenceText('aria-labelledby'), ...referenceText('aria-describedby')]
      .filter(Boolean).join(' ')
  })
  return field !== null && !reviewOnlyQuestion(field)
}

export async function findElements(page, selector) {
  const matches = await page.$$(selector)
  if (matches.length || isExtended(selector)) return matches
  return page.$$(`pierce/${selector}`)
}

export async function actionSelector(page, selector) {
  if (isExtended(selector)) return selector
  const match = await page.$(selector)
  if (!match) return `pierce/${selector}`
  await match.dispose()
  return selector
}

export function controlPath(node) {
  const parts = []
  for (let element = node; element; element = element.parentElement) {
    const siblings = [...element.parentNode.children].filter((sibling) => sibling.localName === element.localName)
    parts.unshift(`${CSS.escape(element.localName)}:nth-of-type(${siblings.indexOf(element) + 1})`)
  }
  const root = node.getRootNode()
  return root.host ? `${controlPath(root.host)} >>>> ${parts.join(' > ')}` : parts.join(' > ')
}

// Runs in the browser for a selector produced by the page inventory.
export function matchesCapturedTarget(node, selector) {
  if (!node.isConnected || node.matches(':disabled,[readonly],[aria-readonly=true]')) return false
  for (const part of selector.split(' >>>> ').reverse()) {
    const root = node?.getRootNode()
    if (!root || root.querySelector(part) !== node) return false
    node = root.host
  }
  return true
}

export async function typeText(page, element, value, signal, { blur = true } = {}) {
  signal?.throwIfAborted()
  if (!await mayAutofill(element)) throw new Error('This field needs manual review.')
  await element.focus()
  const editable = await element.evaluate((node, multiline) =>
    node.getRootNode().activeElement === node &&
    node.matches('textarea, input:is([type=text], [type=email], [type=tel], [type=url], [type=number], [type=search], [type=password], :not([type]))') &&
    !node.matches(':disabled,[readonly],[aria-readonly=true]') && (!multiline || node.localName === 'textarea'), /[\r\n]/.test(value))
  if (!editable) throw new Error('Could not focus an editable text field.')
  signal?.throwIfAborted()
  await page.keyboard.down(process.platform === 'darwin' ? 'Meta' : 'Control')
  try {
    await page.keyboard.press('KeyA')
  } finally {
    await page.keyboard.up(process.platform === 'darwin' ? 'Meta' : 'Control')
  }
  signal?.throwIfAborted()
  await page.keyboard.press('Backspace')
  if (signal) {
    for (const character of value) {
      signal.throwIfAborted()
      await page.keyboard.type(character)
    }
    signal.throwIfAborted()
  } else if (value) await element.type(value)
  if (blur) await element.evaluate((node) => node.blur())
  return element.evaluate((node, expected) => node.isConnected && node.value === expected, value)
}

const normalizeOption = (label) => label.trim().normalize('NFC').toLowerCase().replace(/\s+/g, ' ').replace(/\s*,\s*/g, ', ')
const normalizeCountry = value => {
  const normalized = normalizeOption(value)
  return ['us', 'u.s.', 'usa', 'u.s.a.', 'united states', 'united states of america'].includes(normalized) ? 'us' : normalized
}

export async function selectAvailableOption(element, value, signal) {
  if (!await mayAutofill(element)) return false
  signal?.throwIfAborted()
  return element.evaluate((node, answer) => {
    if (!node.isConnected || !node.matches('select:not([multiple]):not(:disabled)')) return false
    const normalize = (label) => label.trim().normalize('NFC').toLowerCase().replace(/\s+/g, ' ')
    const options = [...node.options].filter((option) => option.value && !option.matches(':disabled,[hidden]') && !option.closest('optgroup[hidden]'))
    const matches = options.filter((option) => option.value === answer || normalize(option.label) === normalize(answer))
    if (matches.length !== 1) return false
    node.selectedIndex = matches[0].index
    node.dispatchEvent(new Event('input', { bubbles: true }))
    node.dispatchEvent(new Event('change', { bubbles: true }))
    return node.isConnected && node.selectedOptions[0] === matches[0]
  }, value)
}

export async function selectComboboxOption(page, element, query, answers, signal, filterPopup = false, country) {
  if (!await mayAutofill(element)) return false
  const url = page.url()
  const control = await element.evaluate((node) => ({ editable: node instanceof HTMLInputElement,
    valid: node.matches('[role="combobox"]') && (!node.matches('a,button:not([type="button"])') || node.matches('button') && node.type === 'button'),
    alreadyFilled: node instanceof HTMLInputElement && Boolean(node.value),
    gravityPopup: Boolean(node.closest('.g-select')) && ![...document.querySelectorAll('.g-select-popup')].some((popup) => popup.getClientRects().length) }))
  if (!control.valid || control.alreadyFilled) return false
  signal?.throwIfAborted()
  if (control.editable) {
    if (!await typeText(page, element, query, signal, { blur: false })) return false
  } else {
    await element.evaluate((node) => { node.focus(); node.click() })
  }

  const wanted = answers.map(normalizeOption)
  const qualifiedCountry = filterPopup && typeof country === 'string' && country.trim() ? normalizeCountry(country) : null
  let previous = null
  let filtered = false
  for (let attempt = 0; attempt < 24; attempt++) {
    await delay(100, null, { signal })
    if (page.url() !== url || !await mayAutofill(element)) return false
    const scope = await element.evaluateHandle((node, allowGravityPopup) => {
      const visible = (box) => box.getClientRects().length && !box.closest('[hidden],[aria-hidden="true"]') && getComputedStyle(box).visibility === 'visible'
      const ids = [...new Set(`${node.getAttribute('aria-controls') ?? ''} ${node.getAttribute('aria-owns') ?? ''}`.trim().split(/\s+/).filter(Boolean))]
      const root = node.getRootNode()
      const linked = ids.map((id) => root.getElementById?.(id) ?? document.getElementById(id)).filter((option) => option && visible(option))
      if (linked.length === 1) return linked[0].closest('.g-select-popup,[role="dialog"],[popover]') ?? linked[0]
      const nested = [...node.querySelectorAll('[role="listbox"]')].filter(visible)
      if (!linked.length && nested.length === 1) return nested[0]
      if (linked.length || !allowGravityPopup || node.getAttribute('aria-expanded') !== 'true') return null
      const popups = [...document.querySelectorAll('.g-select-popup')].filter(visible)
      return popups.length === 1 ? popups[0] : null
    }, control.gravityPopup)
    const popup = scope.asElement()
    let options = []
    try {
      if (!popup) continue
      if (filterPopup && !control.editable && !filtered) {
        const filters = await popup.$$('input[type="search"], input[aria-autocomplete="list"], .g-select-filter input')
        try {
          if (filters.length === 1 && await mayAutofill(filters[0])) {
            filtered = true
            await typeText(page, filters[0], query, signal, { blur: false })
            continue
          }
        } finally { await Promise.all(filters.map((input) => input.dispose())) }
      }
      const list = await popup.evaluateHandle((node) => {
        const boxes = (node.matches('[role="listbox"]') ? [node] : [...node.querySelectorAll('[role="listbox"]')])
          .filter((box) => box.getClientRects().length && !box.matches('[aria-multiselectable="true"]') && !box.closest('[hidden],[aria-hidden="true"]'))
        return boxes.length === 1 ? boxes[0] : null
      })
      try { options = await list.asElement()?.$$('[role="option"]') ?? [] } finally { await list.dispose() }
      const items = await Promise.all(options.map(async (option) => ({ option, label: await option.evaluate((node) =>
        node.matches('a,input,[aria-disabled="true"],:disabled') || (node instanceof HTMLButtonElement && node.type !== 'button') ||
        !node.getClientRects().length ? '' : (node.getAttribute('aria-label') || node.innerText || '').trim()) })))
      const enabled = items.filter((item) => item.label)
      const fingerprint = JSON.stringify(enabled.map(({ label }) => label))
      const selection = wanted.map(answer => {
        const exact = enabled.filter(({ label }) => normalizeOption(label) === answer)
        if (exact.length) return exact
        const requested = answer.split(',').map(part => part.trim())
        if (!qualifiedCountry || requested.length !== 2 || requested.some(part => !part)) return []
        return enabled.filter(({ label }) => {
          const parts = label.split(',').map(part => normalizeOption(part))
          return parts.length >= 3 && parts[0] === requested[0] && parts.at(-2) === requested[1] &&
            normalizeCountry(parts.at(-1)) === qualifiedCountry
        })
      }).find(matches => matches.length)
      if (selection && fingerprint === previous) {
        if (selection.length !== 1) break
        const { option, label } = selection[0]
        signal?.throwIfAborted()
        if (page.url() !== url || !await mayAutofill(option)) return false
        signal?.throwIfAborted()
        const clicked = await option.evaluate((node, expected) => {
          if (!node.isConnected || !node.getClientRects().length || node.matches('a,input,[aria-disabled="true"],:disabled') ||
              (node instanceof HTMLButtonElement && node.type !== 'button') ||
              (node.getAttribute('aria-label') || node.innerText || '').trim() !== expected) return false
          node.click()
          return true
        }, label)
        if (!clicked) return false
        await delay(70, null, { signal })
        if (page.url() !== url) return false
        const shown = await element.evaluate((node) => {
          if (node.getAttribute('aria-expanded') === 'true') return []
          if (node.matches('.g-select-control__button') && node.closest('.g-select')) {
            const visible = child => child.getClientRects().length && getComputedStyle(child).visibility !== 'hidden' && getComputedStyle(child).display !== 'none'
            const values = [...node.querySelectorAll('.g-select-control__option-text')].filter(visible)
            if (node.getAttribute('aria-expanded') !== 'false' || values.length !== 1 ||
                [...node.querySelectorAll('.g-select-control__placeholder')].some(visible)) return []
            return [values[0].innerText]
          }
          const surrounding = [node.parentElement, node.parentElement?.parentElement].filter((parent) => parent && !parent.matches('body,form,main'))
          const nearby = surrounding.flatMap((parent) => [...parent.children].filter((child) =>
            !child.contains(node) && !child.matches('[role="listbox"],label') && child.getClientRects().length).map((child) => child.innerText))
          return [node.value, node.getAttribute('aria-valuetext'), node.innerText, ...nearby].filter((value) => typeof value === 'string')
        })
        return shown.some((value) => normalizeOption(value) === normalizeOption(label))
      }
      previous = fingerprint
    } finally {
      await Promise.all(options.map((option) => option.dispose()))
      await scope.dispose()
    }
  }
  if (page.url() === url && await mayAutofill(element)) {
    if (control.editable) await typeText(page, element, '', signal)
    else if (await element.evaluate((node) => node.getRootNode().activeElement === node)) await page.keyboard.press('Escape')
  }
  return false
}

export function selectDropdownAnswer(page, element, kind, profileKey, value, location, signal, country) {
  signal?.throwIfAborted()
  if (kind === 'select') return selectAvailableOption(element, value, signal)
  const qualifiedCity = profileKey === 'city' && typeof location === 'string' && normalizeOption(location.split(',')[0]) === normalizeOption(value)
  const answers = qualifiedCity ? [location, value] : [value]
  const isLocation = ['city', 'location'].includes(profileKey)
  const query = isLocation ? value.split(',')[0].trim() : value
  return selectComboboxOption(page, element, query, answers, signal, isLocation, country)
}
