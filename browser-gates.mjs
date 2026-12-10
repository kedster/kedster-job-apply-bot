export async function browserGate(page) {
  if (!page || page.isClosed()) return null
  return page.evaluate(() => {
    const text = document.body?.innerText ?? ''
    const heading = [...document.querySelectorAll('h1,h2,[role=heading]')].map((node) => node.innerText).join(' ')
    const visible = (selector) => [...document.querySelectorAll(selector)].some((node) => node.getClientRects().length && getComputedStyle(node).visibility !== 'hidden')
    if (/verify (?:that )?you(?: are|.re) human|complete (?:the )?(?:captcha|security check)|checking your browser/i.test(text) ||
      visible('iframe[src*="recaptcha"][src*="bframe"],iframe[src*="hcaptcha"],iframe[src*="challenges.cloudflare.com"],[data-sitekey]')) return 'captcha'
    if (/verify (?:your |the )?e-?mail|check your (?:e-?mail|inbox)|(?:sent|emailed) (?:you )?(?:a |the )?code|enter (?:the |your )?(?:verification|security|one.time) code|\bcode\s+\d{4,8}\s+(?:has\s+)?(?:expired|invalid|incorrect)\b/i.test(text) ||
      visible('input[autocomplete="one-time-code"]')) return 'email'
    const password = visible('input[type="password"]')
    if (password && (/\bcreate (?:(?:an?|your) )?(?:candidate |applicant )?account\b|\b(?:sign up|registration)\b/i.test(heading) ||
      /\/(?:register|signup|sign-up|create-account)(?:\/|$)/i.test(location.pathname) ||
      visible('input[autocomplete="new-password"]'))) return 'account'
    const applicationForm = [...document.querySelectorAll('button,input[type=submit]')].some(node =>
      node.getClientRects().length && /^submit application$/i.test((node.innerText || node.value || '').trim()) && node.form &&
      [...node.form.querySelectorAll('input,textarea,select')].some(field => field.getClientRects().length && field.required &&
        !field.matches('[type=password],[type=hidden],[autocomplete="one-time-code"]')))
    if (password || !applicationForm && /\/((?:sign|log)[- ]?in|sso|authenticate)(?:\/|$)/i.test(location.pathname)) return 'login'
    if (/verify your identity|additional verification|security verification/i.test(heading)) return 'verification'
    return null
  })
}

export const GATE_MESSAGES = {
  email: 'Email verification is waiting. Check your inbox and spam folder, enter the code in Chrome, then choose Continue.',
  captcha: 'CAPTCHA is waiting. Complete it in Chrome, then choose Continue.',
  login: 'Sign-in is waiting. Sign in or choose Create Account on the employer’s page in Chrome, then choose Continue.',
  account: 'Create your applicant account in this Chrome tab and complete any verification, then choose Continue.',
  verification: 'Verification is waiting. Complete it in Chrome, then choose Continue.'
}
