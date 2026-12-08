import { createExtensionClaimClient } from './extension-claims.mjs'

// Chrome runs this in the extension's isolated world, never the page's world.
function writeWriterPermit(permit) {
  const previous = globalThis.__workstationWriterPermit
  if (previous?.token !== permit.token && previous?.active && Date.now() < previous.expiresAt) return false
  if (!permit.active && previous && previous.token !== permit.token) return false
  if (permit.active && (permit.expiresAt <= Date.now() || previous?.token === permit.token && !previous.active)) return false
  globalThis.__workstationWriterPermit = permit
  return true
}

/** Shared ownership for the installed Kedster client's existing fill callbacks. */
export async function withSharedTabClaim(mcp, tab, job, action, { chromeApi = globalThis.chrome } = {}) {
  const saved = await chromeApi.storage.local.get('workstationClaimConnection')
  const connection = saved.workstationClaimConnection
  if (!connection?.endpoint || !connection?.token) throw new Error('Connect this extension to the Workstation shared claim store before filling.')
  const client = createExtensionClaimClient({ ...connection, chromeApi })
  const tabId = tab.chromeId ?? Number(String(tab.id).split(':').at(-1))
  let lease = await client.acquireForUrl(tab.url, tabId)
  let renewal = Promise.resolve()
  let failure, result, deadline, finished = false
  const interrupt = new AbortController()
  const writePermit = async active => {
    const [execution] = await chromeApi.scripting.executeScript({ target: { tabId }, world: 'ISOLATED',
      func: writeWriterPermit, args: [{ token: lease.token, expiresAt: lease.expiresAt, active }] })
    return execution?.result === true
  }
  const stop = error => {
    failure ??= error
    interrupt.abort(error)
  }
  const scheduleDeadline = () => {
    clearTimeout(deadline)
    deadline = setTimeout(() => stop(new Error('Writer claim expired. Review the original application tab.')), Math.max(0, lease.expiresAt - Date.now()))
  }
  const timer = setInterval(() => {
    renewal = renewal.then(async () => {
      if (finished || failure) return
      try {
        const renewed = await client.renew(lease)
        if (finished || failure) return
        if (Date.now() >= lease.expiresAt) throw new Error('Writer claim expired before renewal completed.')
        lease = renewed
        if (!await writePermit(true)) throw new Error('The original writer permit could not be renewed.')
        if (!failure) scheduleDeadline()
      } catch (error) { stop(new Error('Writer claim renewal failed. Review the original application tab.', { cause: error })) }
    })
  }, 30_000)
  scheduleDeadline()
  let onAbort
  const aborted = new Promise((resolve, reject) => {
    onAbort = () => reject(interrupt.signal.reason)
    interrupt.signal.addEventListener('abort', onAbort, { once: true })
  })
  // Attach the race immediately so a deadline during setup cannot reject unobserved.
  const work = (async () => {
    if (!await writePermit(true)) throw new Error('The original Chrome writer permit could not be established.')
    const latest = await mcp.call('job.get', { job_id: job.id })
    interrupt.signal.throwIfAborted()
    if (latest.state !== job.state) throw new Error('Job state changed before autofill.')
    return action({ schema: 1, id: lease.token, token: lease.token, tab_id: tab.id,
      expires_at: new Date(lease.expiresAt).toISOString() })
  })()
  try { result = await Promise.race([work, aborted]) }
  catch (error) { stop(error) }
  finally {
    finished = true
    clearInterval(timer)
    await renewal
    clearTimeout(deadline)
    interrupt.signal.removeEventListener('abort', onAbort)
    // Never admit a replacement writer if cancellation could not be verified.
    const cancelled = await writePermit(false).catch(() => false)
    if (cancelled) {
      await client.release(lease, { review: failure ? 'interrupted' : 'prepared' }).catch(error => {
        failure ??= new Error('The writer handoff could not be recorded. Review the original tab; its claim will expire.', { cause: error })
      })
    } else failure ??= new Error('Writer cancellation could not be verified. The claim stays held until expiry.')
  }
  if (failure) throw failure
  return result
}
