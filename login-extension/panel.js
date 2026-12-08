const $ = (id) => document.getElementById(id)
let tabId, token, login, sending = false

const status = (message) => { $('status').textContent = message }
const resetSecrets = () => $('save').reset()
const clipboardMappings = () => Object.fromEntries(Object.entries(login?.mappings ?? {}).map(([kind, { selector, x, y }]) => [kind, { selector, x, y }]))
function show({ title, login: value }) {
  login = value
  $('task').textContent = title
  $('connected').hidden = false
  $('mappings').textContent = ['username', 'password'].map((kind) => {
    const field = login.mappings[kind]
    return field ? `${kind}: ${field.selector}\n(${field.x}, ${field.y}) · ${field.pathname}` : `${kind}: choose a field`
  }).join('\n\n')
  $('steps').replaceChildren(...login.steps.map((step) => Object.assign(document.createElement('li'), { textContent: step })))
}

async function call(operation, body = {}) {
  if (!token) throw new Error('Connect to the task’s Chrome tab first.')
  const port = $('port').valueAsNumber
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) throw new Error('Enter the workstation’s local port.')
  const endpoint = `http://127.0.0.1:${port}/api/login-recorder`
  const response = await fetch(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token, operation, ...body }) })
  const result = await response.json()
  if (!response.ok) throw new Error(result.error || 'The workstation could not complete the request.')
  return result
}

function act(fn) {
  return async (event) => {
    event?.preventDefault()
    try { await fn() } catch (error) { status(error.message) }
  }
}

const connect = act(async () => {
  resetSecrets()
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true })
  if (!tab?.id) throw new Error('Open the task’s Chrome tab first.')
  const [response] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: () => document.querySelector('meta[name="workstation-login-recorder"]')?.content ?? null })
  if (!response?.result) throw new Error('Choose Record login on the workstation task, then return to its Chrome tab.')
  tabId = tab.id
  token = response.result
  show(await call('read'))
  status('Connected. Map the sign-in fields before completing login.')
})
$('connect').onclick = connect

const pick = (kind) => act(async () => {
  if (!token) throw new Error('Connect to the task’s Chrome tab first.')
  await chrome.scripting.executeScript({ target: { tabId }, files: ['picker.js'] })
  await chrome.tabs.sendMessage(tabId, { type: 'login-picker-start', kind, mappings: clipboardMappings() })
  status('Picker active in the task tab. Press Esc to stop.')
})
$('pick-username').onclick = pick('username')
$('pick-password').onclick = pick('password')
$('stop-picker').onclick = act(async () => {
  await chrome.tabs.sendMessage(tabId, { type: 'login-picker-stop' }).catch(() => {})
  status('Picker stopped.')
})
chrome.runtime.onMessage.addListener((message, sender) => {
  if (sender.tab?.id !== tabId || message.type !== 'login-field' || !token) return
  call('map', { mapping: message.mapping }).then((result) => {
    show(result)
    status('Mapping saved. Use Copy both mappings to copy both fields.')
  }).catch((error) => status(error.message))
})
$('copy').onclick = act(async () => {
  if (!login) return
  await navigator.clipboard.writeText(JSON.stringify(clipboardMappings(), null, 2))
  status('Field mappings copied.')
})
$('record-step').onclick = act(async () => { show(await call('step', { step: $('step').value })); status('Step recorded.') })
$('save').onsubmit = act(async () => {
  if (sending) return
  sending = true
  const values = { username: $('username').value, password: $('password').value, working: $('working').checked }
  resetSecrets()
  try {
    show(await call('save', values))
    token = null
    status('Login saved in the Windows vault.')
  } finally { sending = false }
})
$('failure').onclick = act(async () => {
  resetSecrets()
  await chrome.tabs.sendMessage(tabId, { type: 'login-picker-stop' }).catch(() => {})
  show(await call('failure', { reason: $('reason').value }))
  token = null
  status('Failure recorded and saved login cleared.')
})
void connect()
