export async function browserGate(page) {
  if (!page || page.isClosed()) return null
  return page.evaluate(() => {
    const text = document.body?.innerText ?? ''
    const heading = [...document.querySelectorAll('h1,h2,[role=heading]')].map((node) => node.innerText).join(' ')
    const visible = (selector) => [...document.querySelectorAll(selector)].some((node) => node.getClientRects().length && getComputedStyle(node).visibility !== 'hidden')
    if (/verify (?:your |the )?e-?mail|check your (?:e-?mail|inbox)|(?:sent|emailed) (?:you )?(?:a |the )?code|enter (?:the |your )?(?:verification|security|one.time) code/i.test(text) ||
      visible('input[autocomplete="one-time-code"]')) return 'email'
    if (/verify (?:that )?you(?: are|.re) human|complete (?:the )?(?:captcha|security check)|checking your browser/i.test(text) ||
      visible('iframe[src*="recaptcha"][src*="bframe"],iframe[src*="hcaptcha"],iframe[src*="challenges.cloudflare.com"]')) return 'captcha'
    if (/\/((?:sign|log)[- ]?in|sso|authenticate)(?:\/|$)/i.test(location.pathname) ||
      (visible('input[type="password"]') && /sign in|log in|create account/i.test(heading))) return 'login'
    if (/verify your identity|additional verification|security verification/i.test(heading)) return 'verification'
    return null
  })
}

export const GATE_MESSAGES = {
  email: 'Email verification is waiting. Check your inbox and spam folder, enter the code in Chrome, then choose Continue.',
  captcha: 'CAPTCHA is waiting. Complete it in Chrome, then choose Continue.',
  login: 'Sign-in is waiting. Sign in to your account in Chrome, then choose Continue.',
  verification: 'Verification is waiting. Complete it in Chrome, then choose Continue.'
}
