import assert from 'node:assert/strict'
import test from 'node:test'
import { applyLink, jobLinks, jobsToCsv } from './collector.mjs'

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
