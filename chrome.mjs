import puppeteer from 'puppeteer'

export const CHROME_ENDPOINT = 'http://localhost:9222'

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

export async function releaseChrome(browser, launched = false) {
  if (launched) await browser.close()
  else await browser.disconnect()
}
