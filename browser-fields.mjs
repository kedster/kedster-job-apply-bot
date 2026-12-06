const isExtended = (selector) => /^(?:aria|pierce|text|xpath)[/=]|>>>|::-p-/.test(selector)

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

export async function typeText(page, element, value, signal) {
  signal?.throwIfAborted()
  await element.focus()
  const editable = await element.evaluate((node, multiline) =>
    node.getRootNode().activeElement === node &&
    node.matches('textarea, input:is([type=text], [type=email], [type=tel], [type=url], [type=number], [type=search], [type=password], :not([type]))') &&
    !node.matches(':disabled,[readonly],[aria-readonly=true]') && (!multiline || node.localName === 'textarea'), /[\r\n]/.test(value))
  if (!editable) throw new Error('Could not focus an editable text field.')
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
  await element.evaluate((node) => node.blur())
  return element.evaluate((node, expected) => node.isConnected && node.value === expected, value)
}
