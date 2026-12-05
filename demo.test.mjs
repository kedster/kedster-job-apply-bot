import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import puppeteer from 'puppeteer'
import { clickSubmit, fillApplication } from './apply.mjs'
import { greenhouseFields, parseGreenhouse } from './greenhouse.mjs'

test('Puppeteer completes a sample application and submits after review', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'job-apply-demo-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await writeFile(join(dir, 'resume.txt'), 'Sample resume')

  const server = createServer((request, response) => {
    response.setHeader('Content-Type', 'text/html')
    response.end(request.url === '/thanks' ? '<h1 id="confirmation">Thanks</h1>' : `
      <form action="/thanks" enctype="multipart/form-data" method="post">
        <input id="first_name" name="first_name" required>
        <input id="last_name" name="last_name" required>
        <input id="email" type="email" name="email" required>
        <input id="phone" type="tel" name="phone">
        <input id="resume" type="file" name="resume" required>
        <textarea id="experience" name="experience" required></textarea>
        <textarea id="salary" name="salary"></textarea>
        <button type="submit">Submit application</button>
      </form>
    `)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())

  const browser = await puppeteer.launch({ headless: true })
  t.after(() => browser.close())
  const page = await browser.newPage()
  const url = `http://127.0.0.1:${server.address().port}`
  await page.goto(url)
  const job = {
    url,
    submitSelector: 'button[type=submit]',
    fields: [
      ...greenhouseFields,
      { selector: '#experience', question: 'Describe your reporting work.' },
      { selector: '#salary', question: 'What salary do you expect?' }
    ]
  }
  const profile = {
    values: { firstName: 'Jordan', lastName: 'Example', email: 'jordan@example.com', resume: 'resume.txt' },
    draftingFacts: 'I automated CSV exports.'
  }

  assert.deepEqual(parseGreenhouse('https://job-boards.greenhouse.io/example/jobs/123'), {
    token: 'example', jobId: '123'
  })
  const pending = await fillApplication(page, job, profile, join(dir, 'profile.json'), async (question, facts) => {
    assert.equal(question, 'Describe your reporting work.')
    return facts
  })
  assert.deepEqual(pending, ['phone', 'What salary do you expect?'])
  assert.equal(await page.$eval('#email', (input) => input.value), 'jordan@example.com')
  assert.equal(await page.$eval('#resume', (input) => input.files[0].name), 'resume.txt')
  assert.equal(await page.$eval('#experience', (input) => input.value), profile.draftingFacts)
  assert.equal(await page.$eval('#salary', (input) => input.value), '')
  assert.equal(new URL(page.url()).pathname, '/')
  await clickSubmit(page, job)
  await page.waitForSelector('#confirmation')
})
