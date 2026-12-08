import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import puppeteer from 'puppeteer'
import { LoginVault } from './login-vault.mjs'
import { createApp } from './server.mjs'

test('Windows login vault encrypts credentials and binds each reference to its task and origin', { skip: process.platform !== 'win32' }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'job-login-vault-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const vault = new LoginVault(root)
  const job = 'fixture-task'
  const origin = 'https://jobs.example'
  const login = { username: 'fixture@example.test', password: 'fixture secret' }
  const ref = await vault.save(job, origin, login)
  const [file] = await readdir(root)
  assert.doesNotMatch(await readFile(join(root, file), 'utf8'), /fixture|jobs\.example/)
  assert.deepEqual(await new LoginVault(root).read(ref, job, origin), login)
  assert.equal(await vault.read(ref, job, 'https://other.example'), null)
  assert.equal(await vault.read(ref, 'other-task', origin), null)
  await vault.remove(ref)
  assert.equal(await vault.read(ref, job, origin), null)
})

test('Chrome recorder maps both login fields, stays active, and reuses only the verified task login', { skip: process.platform !== 'win32', timeout: 40_000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'job-login-flow-'))
  const fixture = createServer((request, response) => {
    response.setHeader('Content-Type', 'text/html')
    if (request.url === '/welcome') return response.end('<h1>Welcome</h1>')
    if (request.url === '/finish' && request.method === 'POST') { response.writeHead(303, { Location: '/welcome' }); return response.end() }
    const hidden = request.url === '/login?open=1' ? '' : 'hidden'
    response.end(`<h1>Sign in</h1><button id="open" type="button">Open login form</button>
      <form id="form" action="/finish" method="post" ${hidden}><label>Email <input id="username" name="username" autocomplete="username" type="email"></label>
        <button id="next" type="button">Next</button><div id="second" ${hidden}><label>Password <input id="password" name="password" autocomplete="current-password" type="password"></label><button id="sign-in">Sign in</button></div>
      </form><script>
        openButton = document.querySelector('#open'); openButton.onclick = () => { document.querySelector('#form').hidden = false; };
        document.querySelector('#next').onclick = () => { document.querySelector('#second').hidden = false; };
        document.querySelectorAll('input').forEach(input => input.onclick = () => { window.fieldClickCount = (window.fieldClickCount ?? 0) + 1; });
      </script>`)
  })
  fixture.listen(0, '127.0.0.1')
  await once(fixture, 'listening')
  const site = `http://127.0.0.1:${fixture.address().port}`
  const browser = await puppeteer.launch({ headless: true, enableExtensions: true, pipe: true,
    args: process.env.CI_NO_SANDBOX ? ['--no-sandbox'] : [] })
  let app
  t.after(async () => {
    fixture.closeAllConnections()
    await Promise.allSettled([app ? app.close() : browser.close(), new Promise((done) => fixture.close(done))])
    await rm(dir, { recursive: true, force: true })
  })
  const extension = await browser.installExtension(resolve('login-extension'))
  app = await createApp({ launch: async () => browser, dataFile: join(dir, 'tasks.json'), traceRoot: join(dir, 'traces') })
  app.server.listen(0, '127.0.0.1')
  await once(app.server, 'listening')
  const base = `http://127.0.0.1:${app.server.address().port}`
  const task = await app.store.create({ url: `${site}/login`, actions: [{ type: 'open' }, { type: 'manual', message: 'Review' }] })
  const taskUrl = `${base}/api/tasks/${task.id}`
  const post = (path, body) => fetch(`${taskUrl}/${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
  assert.equal((await post('login', { operation: 'record' })).status, 200)
  const page = app.runner.taskPage(task.id)
  const token = await page.$eval('meta[name="workstation-login-recorder"]', (node) => node.content)
  assert.equal((await fetch(`${base}/api/login-recorder`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: site }, body: JSON.stringify({ token }) })).status, 403)
  await extension.triggerAction(page)
  // Use the same extension principal for network calls and drive the real picker in the task tab.
  const panel = await browser.newPage()
  await panel.goto(`chrome-extension://${extension.id}/panel.html`)
  const request = (operation, body = {}) => panel.evaluate(async (endpoint, data) => {
    const reply = await fetch(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) })
    return { status: reply.status, json: await reply.json() }
  }, `${base}/api/login-recorder`, { token, operation, ...body })
  assert.equal((await request('read')).status, 200)
  assert.equal((await request('save', { working: true, username: 'sample-user@example.test', password: 'sample-password' })).status, 409)
  const tabId = await panel.evaluate(async (url) => (await chrome.tabs.query({})).find((tab) => tab.url === url)?.id, page.url())
  await panel.evaluate(async (tabId) => {
    await chrome.scripting.executeScript({ target: { tabId }, files: ['picker.js'] })
    chrome.runtime.onMessage.addListener((message) => { if (message.type === 'login-field') window.picked = message.mapping })
  }, tabId)
  await page.bringToFront()
  const picker = (kind) => panel.evaluate((tab, kind) => chrome.tabs.sendMessage(tab, { type: kind ? 'login-picker-start' : 'login-picker-stop', kind }), tabId, kind)
  const choose = async (kind, selector, start = true) => {
    await panel.evaluate(() => { delete window.picked })
    if (start) await picker(kind)
    const { x, y } = await page.$eval(selector, (field) => {
      const box = field.getBoundingClientRect()
      return { x: box.left + box.width / 2, y: box.top + box.height / 2 }
    })
    await page.mouse.move(x, y)
    await page.mouse.click(x, y)
    await panel.waitForFunction(() => Boolean(window.picked), { timeout: 8_000 })
    const mapping = await panel.evaluate(() => window.picked)
    assert.equal(mapping.kind, kind)
    assert.ok(mapping.x > 0 && mapping.y > 0)
    assert.equal((await request('map', { mapping })).status, 200)
    assert.equal(page.url(), `${site}/login`)
    assert.equal(await page.evaluate(() => window.fieldClickCount ?? 0), 0)
  }
  await page.click('#open')
  await choose('username', '#username')
  await choose('username', '#username', false)
  await picker(null)
  await page.click('#next')
  await choose('password', '#password')
  await picker(null)
  assert.equal((await request('step', { step: 'Reached password form' })).status, 200)
  const credentials = { username: 'sample-user@example.test', password: 'sample-password' }
  await page.type('#username', credentials.username)
  await page.type('#password', credentials.password)
  await Promise.all([page.waitForNavigation(), page.click('#sign-in')])
  const saved = await request('save', { ...credentials, working: true })
  assert.equal(saved.status, 200)
  assert.ok(saved.json.login.ref)
  assert.doesNotMatch(JSON.stringify(saved.json), /sample-user|sample-password/)
  assert.doesNotMatch(await readFile(join(dir, 'tasks.json'), 'utf8'), /sample-user|sample-password/)
  await page.goto(`${site}/login`)
  await page.click('#open')
  assert.deepEqual(await (await post('login', { operation: 'fill' })).json(), { filled: 1 })
  assert.equal(await page.$eval('#username', (field) => field.value), credentials.username)
  assert.equal(await page.$eval('#password', (field) => field.value), '')
  await page.click('#next')
  assert.deepEqual(await (await post('login', { operation: 'fill' })).json(), { filled: 1 })
  assert.equal(await page.$eval('#password', (field) => field.value), credentials.password)
  assert.equal(page.url(), `${site}/login`)
  const rejectedOrigin = `http://localhost:${fixture.address().port}`
  await page.goto(`${rejectedOrigin}/login`)
  await page.click('#open')
  await page.click('#next')
  assert.equal((await post('login', { operation: 'fill' })).status, 409)
  assert.equal(await page.$eval('#password', (field) => field.value), '')
  await app.store.update(task.id, { url: `${site}/login?open=1` })
  assert.equal((await post('queue', {})).status, 202)
  await app.runner.looping
  assert.equal(task.status, 'awaiting_approval')
  assert.match(task.attention, /Saved login filled/)
  const updatedPage = app.runner.taskPage(task.id)
  assert.equal(page.isClosed(), false)
  assert.equal(await updatedPage.$eval('#password', (field) => field.value), credentials.password)
  assert.equal(updatedPage.url(), `${site}/login?open=1`)
  const traceFiles = await readdir(join(dir, 'traces'), { recursive: true, withFileTypes: true })
  for (const file of traceFiles.filter((entry) => entry.isFile())) {
    assert.doesNotMatch(await readFile(join(file.parentPath, file.name), 'utf8'), /sample-user|sample-password/)
  }
  assert.doesNotMatch(JSON.stringify(app.runner.logs), /sample-user|sample-password/)
  assert.equal((await post('login', { operation: 'failure', reason: 'credentials' })).status, 200)
  assert.equal(await updatedPage.$eval('#password', (field) => field.value), '')
  assert.equal(task.login.ref, undefined)
  assert.equal(task.error, 'Login credentials did not work.')
  assert.equal((await readdir(join(dir, 'login-vault'))).length, 0)
  assert.equal((await fetch(taskUrl, { method: 'DELETE' })).status, 200)
})
