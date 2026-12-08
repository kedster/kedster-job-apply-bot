import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import puppeteer from 'puppeteer'
import { applyLink, collectJobs, jobLinks, jobsToCsv } from './collector.mjs'
import { createApp } from './server.mjs'

test('jobLinks keeps posting links and drops navigation', () => {
  const links = jobLinks([
    { href: '/jobs/123-engineer', text: 'Engineer' },
    { href: '/jobs/123-engineer#x', text: 'dup' },
    { href: '/login', text: 'Sign in' },
    { href: 'https://boards.greenhouse.io/acme/jobs/9', text: 'Acme' },
    { href: 'mailto:a@b.c', text: 'mail' }
  ], 'https://board.example/search')
  assert.deepEqual(links.map((l) => l.url), ['https://board.example/jobs/123-engineer', 'https://boards.greenhouse.io/acme/jobs/9'])
})

test('jobLinks recognizes direct Indeed results while dropping non-posting links', () => {
  const links = jobLinks([
    { href: 'https://www.indeed.com/viewjob?jk=aaa01234&from=serp', text: 'Engineer' },
    { href: 'https://www.indeed.com/rc/clk?jk=bbb01234', text: 'Tracking redirect' },
    { href: 'https://www.indeed.com/jobs?q=engineer', text: 'Search' }
  ], 'https://www.indeed.com/jobs?q=engineer')
  assert.deepEqual(links.map((job) => job.url), ['https://www.indeed.com/viewjob?jk=aaa01234&from=serp'])
})

test('applyLink prefers external ATS apply links', () => {
  const page = 'https://board.example/jobs/1'
  assert.equal(applyLink([{ href: 'https://boards.greenhouse.io/acme/jobs/9', text: 'Apply now' }], page), 'https://boards.greenhouse.io/acme/jobs/9')
  assert.equal(applyLink([{ href: '/about', text: 'About' }], page), page)
})

test('jobsToCsv quotes values', () => {
  const csv = jobsToCsv([{ url: 'https://a.b/jobs/1', title: 'He said "hi"' }])
  assert.equal(csv.split('\n')[0], 'url,title,company,location,notes')
  assert.match(csv, /"He said ""hi"""/)
})

test('collector CLI displays usage when started without a URL', () => {
  const result = spawnSync(process.execPath, [fileURLToPath(new URL('./collector.mjs', import.meta.url))], { encoding: 'utf8' })
  assert.equal(result.status, 1)
  assert.match(result.stderr, /Usage: npm run collect/)
})

test('workstation imports collected jobs without queueing tasks', async (t) => {
  let options
  const app = await createApp({
    chromeProfile: 'test-profile',
    collect: async (url, settings) => {
      assert.equal(url, 'https://board.example/search')
      options = settings
      return [{ url: 'https://employer.example/jobs/1', title: 'Engineer' }]
    },
    checkLink: async () => ({ status: 'valid', detail: 'fixture' }),
    discover: async () => ({ company: 'Example', title: 'Engineer', location: 'Remote', questions: [], unknown: [] })
  })
  app.server.listen(0, '127.0.0.1')
  await once(app.server, 'listening')
  t.after(() => app.close())
  const response = await fetch(`http://127.0.0.1:${app.server.address().port}/api/funnel/collect`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: 'https://board.example/search', maxJobs: 3 })
  })
  const result = await response.json()
  assert.equal(response.status, 201)
  assert.equal(result.collected, 1)
  assert.equal(result.imported, 1)
  assert.equal(options.userDataDir, 'test-profile')
  assert.equal(options.maxJobs, 3)
  assert.equal(app.store.list().length, 0)
  await app.funnel.settled()
})

test('collector follows search result pages and keeps the pasted filters', async (t) => {
  const searches = []
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost')
    res.setHeader('Content-Type', 'text/html')
    if (url.pathname === '/jobs/search') {
      searches.push(url)
      res.end(url.searchParams.has('page')
        ? '<a href="/jobs/2">Engineer 2</a>'
        : '<a href="/jobs/1">Engineer 1</a><a rel="next" href="?page=2">Next</a>')
    } else {
      res.end('<h1>Solutions engineer</h1>')
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  const base = `http://127.0.0.1:${server.address().port}`
  const jobs = await collectJobs(`${base}/jobs/search?query=solutions%20engineer&employment_type[]=full_time&employment_type[]=contract`, {
    launch: () => puppeteer.launch({ headless: true, args: process.env.CI_NO_SANDBOX ? ['--no-sandbox'] : [] })
  })
  assert.deepEqual(jobs.map(({ url }) => url), [`${base}/jobs/1`, `${base}/jobs/2`])
  assert.equal(searches[1].searchParams.get('query'), 'solutions engineer')
  assert.deepEqual(searches[1].searchParams.getAll('employment_type[]'), ['full_time', 'contract'])
})
