import puppeteer from 'puppeteer'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'

export const CHROME_ENDPOINT = 'http://localhost:9222'
export const CHROME_PROFILE_URL = 'chrome://settings/people'
export const LOGIN_EXTENSION_ID = 'acaklmobaoimhochabglgbnehnneofpg'
const run = promisify(execFile)

/** One tab per record, using the browser's shared default profile. */
export class ChromeTabs {
  #tabs = new Map()
  #browser = null

  get(id) { return this.#tabs.get(id)?.ready }

  forget(id) { this.#tabs.delete(id) }

  page(id) {
    const page = this.#tabs.get(id)?.page
    return page && !page.isClosed() ? page : null
  }

  #useBrowser(browser) {
    if (this.#browser !== browser) {
      this.#tabs.clear()
      this.#browser = browser
      browser.once('disconnected', () => {
        if (this.#browser === browser) this.#tabs.clear()
      })
    }
  }

  adopt(id, browser, page) {
    this.#useBrowser(browser)
    if (page.isClosed()) return Promise.reject(new Error('The application tab is closed.'))
    const entry = { page, ready: Promise.resolve(page) }
    this.#tabs.set(id, entry)
    page.once('close', () => { if (this.#tabs.get(id) === entry) this.#tabs.delete(id) })
    return entry.ready
  }

  open(id, browser, { restore, initialize } = {}) {
    this.#useBrowser(browser)
    const existing = this.get(id)
    if (existing) return existing
    const entry = {}
    const forget = () => { if (this.#tabs.get(id) === entry) this.#tabs.delete(id) }
    entry.ready = Promise.resolve().then(async () => {
      const restored = await restore?.()
      const page = restored ?? await browser.newPage({ background: true })
      entry.page = page
      page.once('close', forget)
      if (!restored) await initialize?.(page)
      return page
    }).catch((error) => {
      if (this.#tabs.get(id) === entry) {
        if (entry.page && !entry.page.isClosed()) entry.ready = Promise.resolve(entry.page)
        else forget()
      }
      throw error
    })
    this.#tabs.set(id, entry)
    return entry.ready
  }
}

export async function chromeTargetId(page) {
  const session = await page.createCDPSession()
  try {
    const { targetInfo } = await session.send('Target.getTargetInfo')
    return targetInfo.targetId
  } finally {
    await session.detach().catch(() => {})
  }
}

export async function findChromePage(browser, targetId) {
  if (!targetId) return null
  for (const page of await browser.pages()) {
    if (await chromeTargetId(page).catch(() => null) === targetId) return page
  }
  return null
}

export async function connectChrome(endpoint = CHROME_ENDPOINT) {
  try {
    return await puppeteer.connect({
      browserURL: endpoint,
      defaultViewport: null,
      protocolTimeout: 30_000
    })
  } catch (cause) {
    throw new Error(`Chrome is unreachable at ${endpoint}. Run npm run chrome, keep that Chrome window open, then retry.`, { cause })
  }
}

/** Recover the persistent workstation browser after an explicit browser action. */
export async function openWorkstationChrome() {
  const browser = await connectChrome().catch(async (cause) => {
    if (process.platform !== 'win32') throw cause
    const launcher = fileURLToPath(new URL('./launch-chrome.ps1', import.meta.url))
    try {
      await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', launcher],
        { windowsHide: true, timeout: 20_000 })
    } catch (error) {
      throw new Error('The workstation Chrome profile could not be opened. Run npm run chrome to check the launcher.', { cause: error })
    }
    return connectChrome()
  })
  try {
    if (!(await browser.extensions()).get(LOGIN_EXTENSION_ID)?.enabled) {
      await browser.installExtension(fileURLToPath(new URL('./login-extension', import.meta.url)))
    }
  } catch { /* If remote extension loading is unavailable, Chrome can still open and use its own password manager. */ }
  return browser
}

export async function releaseChrome(browser, launched = false) {
  if (launched) await browser.close()
  else await browser.disconnect()
}
