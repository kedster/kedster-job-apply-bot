const loopbackHosts = new Set(['localhost', '127.0.0.1', '[::1]'])
const fail = (status, message) => Object.assign(new Error(message), { status })

/** Import in an extension page or service worker with the debugger permission.
 * getTargets resolves IDs only; this client never attaches a debugger or fills fields.
 */
export function createExtensionClaimClient({ endpoint, token, chromeApi = globalThis.chrome }) {
  const url = new URL(endpoint)
  if (url.protocol !== 'http:' || !loopbackHosts.has(url.hostname) || url.pathname !== '/api/extension-claims' ||
      url.username || url.password || url.search || url.hash) {
    throw new Error('Use the local workstation extension-claims endpoint.')
  }
  if (typeof token !== 'string' || token.length < 32 || /[\r\n]/.test(token)) throw new Error('Configure the separate extension claim credential.')

  async function call(tool, input) {
    let response
    try {
      response = await fetch(url, { method: 'POST', redirect: 'error', credentials: 'omit', cache: 'no-store',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ v: 1, schema: 1, tool, input }), signal: AbortSignal.timeout(15_000) })
    } catch {
      throw fail(502, 'The workstation claim store is unavailable. Stop filling and review the original tab.')
    }
    const data = await response.json().catch(() => null)
    if (!response.ok) throw fail(response.status, data?.error ?? 'The workstation rejected this claim operation.')
    const result = data?.result
    if (data?.v !== 1 || data?.schema !== 1 || result?.schema !== 1 || typeof result.jobId !== 'string' || (input.jobId && result.jobId !== input.jobId) ||
        result.tabId !== input.targetId || result.clientTabId !== input.tabId || result.writer !== 'extension' ||
        typeof result.token !== 'string' || !Number.isFinite(result.expiresAt) ||
        (tool === 'claim.release' ? result.status !== (input.review ? 'review' : 'released') : result.status !== 'active' || result.expiresAt <= Date.now())) {
      throw fail(502, 'The workstation returned an invalid writer claim. Stop filling and review the original tab.')
    }
    return result
  }

  function binding(lease) {
    if (!lease || typeof lease.jobId !== 'string' || typeof lease.tabId !== 'string' ||
        typeof lease.clientTabId !== 'string' || !/^\d{1,12}$/.test(lease.clientTabId) || typeof lease.token !== 'string') {
      throw fail(400, 'Use the writer lease returned for this tab.')
    }
    return { jobId: lease.jobId, targetId: lease.tabId, tabId: lease.clientTabId, claimToken: lease.token }
  }

  async function acquire(identity, tabId) {
      if (!Number.isSafeInteger(tabId) || tabId < 0) throw fail(400, 'Choose an existing Chrome tab.')
      if (!chromeApi?.debugger?.getTargets) throw fail(409, 'The claim client needs the Chrome debugger permission to resolve tab IDs.')
      const targets = (await chromeApi.debugger.getTargets()).filter(target => target.tabId === tabId && target.type === 'page')
      if (targets.length !== 1 || !targets[0].id) throw fail(409, 'The original Chrome application tab is unavailable.')
      return call('claim.acquire', { ...identity, tabId: String(tabId), targetId: targets[0].id })
  }

  return {
    acquire(jobId, tabId) { return acquire({ jobId }, tabId) },
    acquireForUrl(jobUrl, tabId) { return acquire({ jobUrl }, tabId) },
    async renew(lease) {
      const input = binding(lease)
      if (!Number.isFinite(lease.expiresAt) || lease.expiresAt <= Date.now()) throw fail(409, 'The writer lease expired. Review the original tab before retrying.')
      return call('claim.renew', input)
    },
    release(lease, { review } = {}) { return call('claim.release', { ...binding(lease), ...(review && { review }) }) }
  }
}
