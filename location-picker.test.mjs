import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import puppeteer from 'puppeteer'
import { selectDropdownAnswer } from './browser-fields.mjs'
import { assistFill } from './assist.mjs'
import { inspectPage, summarizeValidation } from './page-inventory.mjs'
import { createApp } from './server.mjs'

const launch = () => puppeteer.launch({ headless: true, args: process.env.CI_NO_SANDBOX ? ['--no-sandbox'] : [] })
const html = (options, { commit = true, hint = '', inlineLabel = '', placeholder = 'Select your city' } = {}) => `
  <form><label for="location">Location * (required)</label><div class="g-select">
  <button id="location" class="g-select-control__button" type="button" role="combobox" aria-haspopup="listbox" aria-expanded="false" aria-required="true"><span class="g-select-control__placeholder"></span></button>
  <span id="nearby-hint"></span></div><div class="g-select-popup" hidden><div class="g-select-filter"><input type="search" aria-label="Search cities"></div><ul role="listbox"></ul></div>
  <button type="submit">Submit application</button></form><script>
  (()=>{window.selected=[]; window.queries=[];
  document.querySelector('#nearby-hint').textContent=${JSON.stringify(hint)};
  document.querySelector('.g-select-control__placeholder').textContent=${JSON.stringify(placeholder)};
  const control=document.querySelector('#location'), popup=document.querySelector('.g-select-popup'), list=document.querySelector('[role=listbox]');
  control.onclick=()=>{popup.hidden=false;control.setAttribute('aria-expanded','true')};
  document.querySelector('input[type=search]').oninput=event=>{
    window.queries.push(event.target.value);
    list.replaceChildren(...${JSON.stringify(options)}.map(label=>{
      const option=document.createElement('li');option.setAttribute('role','option');option.textContent=label;
      option.onclick=()=>{window.selected.push(label);popup.hidden=true;control.setAttribute('aria-expanded','false');
        if(${JSON.stringify(commit)}){control.replaceChildren();const value=document.createElement('span');value.className='g-select-control__option-text';value.textContent=label;control.append(value);const caption=document.createElement('span');caption.textContent=${JSON.stringify(inlineLabel)};control.prepend(caption)}};
      return option;
    }));
  };
  })();</script>`

test('a city/region answer selects only the unique option qualified by the configured country', async t => {
  const browser = await launch(); t.after(() => browser.close())
  const page = await browser.newPage()
  await page.setContent(html(['Springfield, Massachusetts, United States', 'Springfield, Illinois, Canada', 'Springfield, Illinois, United States']))
  const field = await page.$('#location')
  assert.equal(await selectDropdownAnswer(page, field, 'combobox', 'location', 'Springfield, Illinois', 'Springfield, Illinois', undefined, 'United States'), true)
  assert.deepEqual(await page.evaluate(() => window.selected), ['Springfield, Illinois, United States'])
  const queries = await page.evaluate(() => window.queries)
  assert.equal(queries.at(-1), 'Springfield')
  assert.equal(queries.every(query => 'Springfield'.startsWith(query)), true)
  const inventory = await inspectPage(page)
  const location = inventory.entries.find(entry => entry.id === 'location')
  assert.equal(location.filled, true)
  assert.equal(location.missing, false)
  assert.equal(summarizeValidation(inventory).unknownRequired.some(entry => entry.label.includes('Location')), false)
})

test('location qualification leaves missing country, region conflicts and duplicate options for review', async t => {
  const browser = await launch(); t.after(() => browser.close())
  const page = await browser.newPage()
  for (const { options, country } of [
    { options: ['Springfield, Illinois, United States'], country: undefined },
    { options: ['Springfield, Massachusetts, United States'], country: 'United States' },
    { options: ['Springfield, Illinois, Canada'], country: 'United States' },
    { options: ['Springfield Heights, Illinois, United States'], country: 'United States' },
    { options: ['Springfield, Illinois, United States', 'Springfield, Illinois, United States'], country: 'United States' }
  ]) {
    await page.setContent(html(options))
    assert.equal(await selectDropdownAnswer(page, await page.$('#location'), 'combobox', 'location', 'Springfield, Illinois', 'Springfield, Illinois', undefined, country), false)
    assert.deepEqual(await page.evaluate(() => window.selected), [])
  }
})

test('a neighboring location hint cannot stand in for a committed picker value', async t => {
  const browser = await launch(); t.after(() => browser.close())
  const page = await browser.newPage()
  const label = 'Springfield, Illinois, United States'
  await page.setContent(html([label], { commit: false, hint: label }))
  assert.equal(await selectDropdownAnswer(page, await page.$('#location'), 'combobox', 'location', label, label), false)
  const field = (await inspectPage(page)).entries.find(entry => entry.id === 'location')
  assert.equal(field.filled, false)
  assert.equal(field.missing, true)
  assert.equal(field.invalid, true)
})

test('Gravity readback uses its committed value despite inline labels and rejects matching placeholders', async t => {
  const browser = await launch(); t.after(() => browser.close())
  const page = await browser.newPage()
  const label = 'Springfield, Illinois, United States'
  await page.setContent(html([label], { inlineLabel: 'Location ' }))
  assert.equal(await selectDropdownAnswer(page, await page.$('#location'), 'combobox', 'location', label, label), true)
  await page.setContent(html([label], { commit: false, placeholder: label }))
  assert.equal(await selectDropdownAnswer(page, await page.$('#location'), 'combobox', 'location', label, label), false)
})

test('country-qualified city answers, county labels and cancellation preserve picker boundaries', async t => {
  const browser = await launch(); t.after(() => browser.close())
  const page = await browser.newPage()
  const label = 'Springfield, Sangamon County, Illinois, United States'
  await page.setContent(html([label]))
  assert.equal(await selectDropdownAnswer(page, await page.$('#location'), 'combobox', 'city', 'Springfield', 'Springfield, Illinois', undefined, 'US'), true)
  assert.deepEqual(await page.evaluate(() => window.selected), [label])
  await page.setContent(html([label]))
  const controller = new AbortController()
  const pending = selectDropdownAnswer(page, await page.$('#location'), 'combobox', 'location', 'Springfield, Illinois', 'Springfield, Illinois', controller.signal, 'United States')
  setTimeout(() => controller.abort(), 30)
  await assert.rejects(pending, error => error.name === 'AbortError')
  assert.deepEqual(await page.evaluate(() => window.selected), [])
})

test('only a closed committed Gravity picker passes required validation', async t => {
  const browser = await launch(); t.after(() => browser.close())
  const page = await browser.newPage()
  await page.setContent(html([]))
  const state = async () => (await inspectPage(page)).entries.find(entry => entry.id === 'location')
  assert.equal((await state()).missing, true)
  await page.$eval('#location', node => {
    node.innerHTML = '<span class="g-select-control__option-text">Springfield, Illinois, United States</span>'
    node.setAttribute('aria-expanded', 'true')
  })
  assert.equal((await state()).filled, false)
  await page.$eval('#location', node => node.setAttribute('aria-expanded', 'false'))
  assert.equal((await state()).filled, true)
  await page.$eval('#location', node => node.setAttribute('aria-invalid', 'true'))
  assert.equal((await state()).invalid, true)
  await page.$eval('#location', node => {
    node.removeAttribute('aria-invalid')
    node.className = 'other-picker'
  })
  assert.equal((await state()).filled, null)
  assert.equal(summarizeValidation(await inspectPage(page)).unknownRequired.length, 1)
})

test('assisted location mapping uses the configured country without a model request', async t => {
  const browser = await launch(); t.after(() => browser.close())
  const page = await browser.newPage()
  await page.setContent(html(['Springfield, Illinois, Canada', 'Springfield, Illinois, United States']))
  const pending = await assistFill(page, { values: { location: 'Springfield, Illinois', country: 'United States' } }, 'unused-profile.json', async fields => {
    assert.equal(fields[0].hints.includes('location'), true)
    return [{ index: 0, key: 'location' }]
  })
  assert.deepEqual(await page.evaluate(() => window.selected), ['Springfield, Illinois, United States'])
  assert.equal(pending.some(value => value.includes('dropdown')), false)
})

test('T1 Drive accepts a committed required location without treating it as an unknown field', { timeout: 30_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'location-drive-'))
  let submissions = 0
  const employer = createServer((request, response) => {
    if (request.method === 'POST') submissions++
    response.setHeader('Content-Type', 'text/html')
    response.end(html(['Springfield, Illinois, United States']))
  })
  employer.listen(0, '127.0.0.1'); await once(employer, 'listening')
  const profilePath = join(dir, 'profile.json')
  await writeFile(profilePath, JSON.stringify({ values: { location: 'Springfield, Illinois', country: 'United States' } }))
  await writeFile(join(dir, 'workstation-ops.json'), JSON.stringify({ schema: 1, events: [], hosts: {
    '127.0.0.1': { tier: 1, cleanStreak: 0, failureStreak: 0, strikes: 0, held: false, reason: null, lastEventAt: null }
  } }))
  const app = await createApp({ dataFile: join(dir, 'tasks.json'), profilePath, launch, fieldDelay: 0 })
  t.after(async () => { await app.close(); employer.closeAllConnections(); await new Promise(done => employer.close(done)); await rm(dir, { recursive: true, force: true }) })
  app.server.listen(0, '127.0.0.1'); await once(app.server, 'listening')
  const job = await app.funnel.create({ url: `http://127.0.0.1:${employer.address().port}/role` })
  await app.funnel.settled()
  assert.equal(job.stage, 'Ready')
  await app.funnel.queueDrive(job.id)
  const task = await app.funnel.armDrive(job.id, { tier: 'T1' })
  app.runner.startDrive(task.id); await app.runner.looping
  assert.equal(task.prepared, true, JSON.stringify({ pending: task.pending, attention: task.attention }))
  assert.equal(task.status, 'done')
  assert.equal(task.pending.some(value => value.includes('Location')), false)
  assert.deepEqual(await app.runner.taskPage(task.id).evaluate(() => window.selected), ['Springfield, Illinois, United States'])
  assert.equal(submissions, 0)
})
