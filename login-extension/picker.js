(() => {
  if (globalThis.workstationLoginPicker) return
  globalThis.workstationLoginPicker = true
  let overlay, outline, hint, kind
  const close = () => {
    overlay?.remove()
    overlay = null
    removeEventListener('keydown', escape, true)
  }
  const escape = (event) => {
    if (event.key !== 'Escape' || !overlay) return
    event.preventDefault()
    event.stopImmediatePropagation()
    close()
  }
  function fieldAt(event) {
    overlay.style.pointerEvents = 'none'
    const node = document.elementFromPoint(event.clientX, event.clientY)
    overlay.style.pointerEvents = 'auto'
    if (!(node instanceof HTMLInputElement) || node.disabled || node.readOnly || node.autocomplete === 'one-time-code') return null
    if (kind === 'password') return node.type === 'password' && node.autocomplete !== 'new-password' ? node : null
    return ['text', 'email', 'tel'].includes(node.type) ? node : null
  }
  function selectorFor(node) {
    const parts = []
    for (let element = node; element; element = element.parentElement) {
      const siblings = [...element.parentNode.children].filter((part) => part.localName === element.localName)
      parts.unshift(`${CSS.escape(element.localName)}:nth-of-type(${siblings.indexOf(element) + 1})`)
    }
    return parts.join(' > ')
  }
  function start(fieldKind, previous) {
    close()
    kind = fieldKind
    overlay = document.createElement('div')
    overlay.setAttribute('popover', 'manual')
    Object.assign(overlay.style, { position: 'fixed', inset: '0', zIndex: '2147483647', cursor: 'crosshair', pointerEvents: 'auto',
      width: '100vw', height: '100vh', margin: '0', padding: '0', border: '0', maxWidth: 'none', maxHeight: 'none', background: 'transparent' })
    const shadow = overlay.attachShadow({ mode: 'closed' })
    outline = document.createElement('div')
    Object.assign(outline.style, { position: 'fixed', pointerEvents: 'none', outline: '3px solid #38bdf8', background: '#38bdf822', display: 'none' })
    hint = document.createElement('div')
    Object.assign(hint.style, { position: 'fixed', top: '8px', right: '8px', padding: '8px 12px', color: '#fff', background: '#0f172a', borderRadius: '6px', font: '14px system-ui', pointerEvents: 'none' })
    hint.textContent = `Pick ${kind === 'username' ? 'a username or email field' : 'a password field'}. Esc exits the picker.`
    shadow.append(outline, hint)
    overlay.addEventListener('pointermove', (event) => {
      const field = fieldAt(event)
      outline.style.display = field ? 'block' : 'none'
      if (!field) return
      const rect = field.getBoundingClientRect()
      Object.assign(outline.style, { top: `${rect.top}px`, left: `${rect.left}px`, width: `${rect.width}px`, height: `${rect.height}px` })
    })
    for (const type of ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'click', 'dblclick', 'contextmenu']) {
      overlay.addEventListener(type, (event) => {
        event.preventDefault()
        event.stopImmediatePropagation()
        if (type !== 'pointerdown' || event.button !== 0) return
        const field = fieldAt(event)
        if (!field) return
        const mapping = { kind, selector: selectorFor(field), pathname: location.pathname,
          x: Math.max(0, Math.round(event.pageX)), y: Math.max(0, Math.round(event.pageY)) }
        const clipboard = { ...previous, [kind]: { selector: mapping.selector, x: mapping.x, y: mapping.y } }
        void chrome.runtime.sendMessage({ type: 'login-field', mapping }).catch(() => {})
        void navigator.clipboard?.writeText(JSON.stringify(clipboard, null, 2)).catch(() => {})
        hint.textContent = 'Field selected. Click again to correct the mapping, or press Esc to exit.'
      }, true)
    }
    const parent = document.querySelector('dialog:modal') ?? document.documentElement
    parent.append(overlay)
    overlay.showPopover()
    addEventListener('keydown', escape, true)
  }
  chrome.runtime.onMessage.addListener((message, _sender, reply) => {
    if (message.type === 'login-picker-stop') { close(); reply(true) }
    if (message.type === 'login-picker-start' && ['username', 'password'].includes(message.kind)) { start(message.kind, message.mappings ?? {}); reply(true) }
  })
})()
