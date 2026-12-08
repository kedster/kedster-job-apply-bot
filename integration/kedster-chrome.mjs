import assert from 'node:assert/strict'
import { once } from 'node:events'
import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import puppeteer from 'puppeteer'
import { createApp } from '../server.mjs'
import { extractPosting } from '../discovery.mjs'

const checkout = process.env.KEDSTER_MCP_CHECKOUT
if (!checkout) throw new Error('Set KEDSTER_MCP_CHECKOUT to a KedsterMCP checkout with its dependencies installed.')
const { createWorkstationServer } = await import(pathToFileURL(resolve(checkout, 'src/server.js')).href)

const workspace = await mkdtemp(join(tmpdir(), 'kedster-chrome-handoff-'))
const extensionPath = join(workspace, 'extension')
const root = join(workspace, 'mcp-root')
const jobData = join(workspace, 'mcp-jobs')
const listen = async (server) => {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return `http://127.0.0.1:${server.address().port}`
}
const basicToken = 'basic-fixture-only'
const readToken = 'reader-fixture-only'
let browser, mcp, app
const employer = createServer((request, response) => {
  response.setHeader('Content-Type', 'text/html')
  response.end(`<title>${request.url === '/fill' ? 'Fixture fill' : 'Fixture platform role'}</title>
    <main><h1>Fixture platform role</h1><div id="job-description">Run build pipelines and help engineers improve their delivery workflows.</div>
    <form onsubmit="document.body.dataset.submitted='yes'; return false"><input id="email" autocomplete="email"><button>Apply</button></form></main>`)
})
try {
  await Promise.all([mkdir(extensionPath), mkdir(root), mkdir(jobData)])
  await Promise.all([
    cp(resolve(checkout, 'clients'), extensionPath, { recursive: true }),
    writeFile(join(extensionPath, 'manifest.json'), JSON.stringify({
      manifest_version: 3, name: 'Kedster Job Apply test fixture', version: '1.0.0',
      permissions: ['activeTab', 'storage', 'scripting', 'notifications'], host_permissions: ['http://127.0.0.1/*'],
      action: { default_popup: 'popup.html' }
    })),
    writeFile(join(extensionPath, 'popup.html'), '<title>Kedster fixture</title><button id="sendBtn">Draft</button><script type="module" src="kedster-coverletterai.mjs"></script>'),
    writeFile(join(extensionPath, 'setup.html'), '<title>Setup fixture</title>'),
    writeFile(join(jobData, 'answers.json'), JSON.stringify({ schema: 1, answers: { email: 'fixture@example.test' } }))
  ])
  browser = await puppeteer.launch({ headless: true, pipe: true, enableExtensions: true,
    args: process.env.CI_NO_SANDBOX ? ['--no-sandbox', '--disable-gpu'] : [] })
  const extension = await browser.installExtension(extensionPath)
  assert.equal(extension.enabled, true)
  mcp = await createWorkstationServer({ token: 'mcp-fixture-only', root,
    jobApply: { directory: jobData, extensionId: extension.id, basicToken, fancyToken: readToken } })
  const mcpOrigin = await listen(mcp.httpServer)
  const endpoint = `${mcpOrigin}/mcp`
  const employerOrigin = await listen(employer)
  const profilePath = join(workspace, 'profile.json')
  await writeFile(profilePath, JSON.stringify({ draftingFacts: 'I maintained Jenkins build pipelines.' }))
  const draftQuestion = 'What interests you about platform engineering?'
  let draftRequests = 0
  app = await createApp({ dataFile: join(workspace, 'local', 'tasks.json'), profilePath, kedsterMcp: { endpoint, token: readToken },
    checkLink: async (url) => url.endsWith('/draft') ? { status: 'valid' } :
      { status: 'sign_in', detail: 'Fixture posting is unavailable to workstation discovery.' },
    discover: async (url) => extractPosting(`<p>Work on platform engineering and build reliability.</p>
      <label for="why">${draftQuestion}</label><textarea id="why" required></textarea>`, url),
    draft: async (question, facts, context) => {
      draftRequests++
      assert.equal(question, draftQuestion)
      assert.match(facts, /Jenkins/)
      assert.match(context.descriptions[0].text, /build reliability/)
      assert.equal(context.companyResearch.name, 'Fixture product')
      return 'I maintained Jenkins build pipelines and would like to improve build reliability.'
    } })
  const appOrigin = await listen(app.server)

  const setup = await browser.newPage()
  await setup.goto(`chrome-extension://${extension.id}/setup.html`)
  await setup.evaluate((endpoint) => chrome.storage.local.set({ kedsterJobApplyConnection: { endpoint, browserId: 'fixture-chrome' } }), endpoint)
  await setup.close()
  const posting = await browser.newPage()
  await posting.goto(`${employerOrigin}/posting`)
  const openPopup = async () => {
    await posting.bringToFront()
    await extension.triggerAction(posting)
    const popupUrl = `chrome-extension://${extension.id}/popup.html`
    const target = await browser.waitForTarget((target) => target.url() === popupUrl, { timeout: 5000 })
    return target.asPage()
  }
  let popup = await openPopup()
  await popup.locator('[data-action=bookmark]').click()
  await popup.waitForFunction(() => document.querySelector('[role=status]')?.textContent.includes('saved'))
  await popup.close()

  const workstation = await browser.newPage()
  workstation.setDefaultTimeout(10_000)
  await workstation.goto(`${appOrigin}/#/import/kedster`)
  await workstation.locator('#app[data-ready=true] [data-form=kedster] button[type=submit]').click()
  await workstation.locator('[data-action=import-kedster]:not(:disabled)').click()
  await workstation.waitForFunction(() => document.querySelector('#notice')?.textContent.includes('Imported 1'))
  await app.funnel.settled()
  assert.equal(app.funnel.list()[0].title, 'Fixture platform role')
  assert.equal(app.funnel.list()[0].stage, 'Needs Review')
  assert.equal(app.store.list().length, 0)
  await workstation.goto(`${appOrigin}/#/import/kedster`)
  await workstation.locator('[data-form=kedster] button[type=submit]').click()
  await workstation.waitForFunction(() => document.querySelector('[data-action=import-kedster]')?.disabled)
  assert.equal(app.funnel.list().length, 1)
  const jobId = app.funnel.list()[0].id
  const context = await fetch(`${appOrigin}/api/funnel/jobs/${jobId}/context`).then((response) => response.json())
  assert.match(context.jobContext.descriptions[0].text, /Run build pipelines/)

  const job = await app.funnel.create({ url: `${employerOrigin}/draft`, location: 'Chicago, IL' })
  await app.funnel.settled()
  await workstation.goto(`${appOrigin}/#/funnel`)
  await workstation.reload()
  await workstation.locator('#app[data-ready=true] [data-choice=location] [data-action=choice]').click()
  await workstation.locator('[data-choice=location] [data-value="Chicago, IL"]').click()
  assert.deepEqual(await workstation.$$eval('[data-job-card]', (cards) => cards.map((card) => card.dataset.jobCard)), [job.id])
  await workstation.locator(`[data-job-card="${job.id}"] h3 a`).click()
  await workstation.locator('a[href^="/workstation?jobTools="]').click()
  await workstation.locator('#funnel[open]').wait()
  const resumePath = join(workspace, 'fixture-resume.txt')
  await writeFile(resumePath, 'Personal fixture résumé')
  await workstation.locator('#f-resumes').click()
  await workstation.locator('#resume-library input[required]:not([type=file])').fill('Personal fixture')
  const upload = await workstation.$('#resume-library input[type=file]')
  await upload.uploadFile(resumePath)
  await upload.dispose()
  await workstation.locator('#resume-library input[type=checkbox]').click()
  await workstation.locator('#resume-library button[type=submit]').click()
  await workstation.locator('#resume-library button[aria-label="Archive Personal fixture"]').wait()
  assert.equal((await app.funnel.resumeOptions())[0].isDefault, true)
  await workstation.select('#resume-library-content > select', 'TXT')
  assert.equal(await workstation.$eval('#resume-library-content > select', (filter) => filter.value), 'TXT')
  await workstation.locator('#resume-library button[aria-label="Archive Personal fixture"]').click()
  await workstation.locator('#resume-library-content > details > summary').click()
  await workstation.locator('#resume-library button[aria-label="Restore Personal fixture"]').click()
  await workstation.locator('#resume-library button[aria-label="Archive Personal fixture"]').wait()
  await workstation.locator('#resume-library-close').click()
  const prospect = '[aria-label="ProspectAI company context"]'
  await workstation.locator(`${prospect} > summary`).click()
  await workstation.locator(`${prospect} textarea`).fill(JSON.stringify({ name: 'Fixture product', description: 'Deployment tooling' }))
  await workstation.locator(`${prospect} button`).click()
  await workstation.waitForFunction(() => document.querySelector('#f-msg')?.textContent.includes('Company context imported'))
  await workstation.locator(`button[aria-label="Draft answer for ${draftQuestion}"]`).click()
  await workstation.waitForFunction(() => document.querySelector('#f-body textarea')?.value.includes('Jenkins'))
  assert.equal(draftRequests, 1)
  assert.deepEqual(job.answers, {})

  await posting.goto(`${employerOrigin}/fill`)
  popup = await openPopup()
  await popup.locator('[data-action=fill]').click()
  await popup.waitForFunction(() => document.querySelector('[role=status]')?.textContent.startsWith('Filled 1 field'))
  assert.equal(await posting.$eval('#email', (input) => input.value), 'fixture@example.test')
  assert.equal(await posting.$eval('body', (body) => body.dataset.submitted), undefined)
  console.log('Native Chrome filtered résumés and jobs, imported company and posting context, and previewed a funnel draft.')
} finally {
  await browser?.close()
  await app?.close()
  await mcp?.close()
  employer.close()
  await rm(workspace, { recursive: true, force: true })
}
