import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { applyLink, jobLinks, jobsToCsv } from './collector.mjs'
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

test('applyLink prefers external ATS apply links', () => {
  const page = 'https://board.example/jobs/1'
  assert.equal(applyLink([{ href: 'https://boards.greenhouse.io/acme/jobs/9', text: 'Apply now' }], page), 'https://boards.greenhouse.io/acme/jobs/9')
  assert.equal(applyLink([{ href: '/about', text: 'About' }], page), page)
})

test('jobsToCsv quotes values', () => {
  assert.match(jobsToCsv([{ url: 'https://a.b/jobs/1', title: 'He said "hi"' }]), /"He said ""hi"""/)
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
