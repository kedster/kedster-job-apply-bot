import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'

const loopbackHosts = new Set(['localhost', '127.0.0.1', '[::1]'])

export function createKedsterReader({ endpoint, token }) {
  const url = new URL(endpoint)
  const localHttp = url.protocol === 'http:' && loopbackHosts.has(url.hostname)
  if ((!localHttp && url.protocol !== 'https:') || url.username || url.password || url.hash) {
    throw new Error('Use an HTTPS Kedster MCP URL or an HTTP loopback URL.')
  }
  if (typeof token !== 'string' || !token.trim() || /[\r\n]/.test(token)) {
    throw new Error('Set JOB_APPLY_MCP_TOKEN to a Kedster job-client token.')
  }

  async function readJob(args) {
    const client = new Client({ name: 'kedster-job-apply-workstation', version: '1.0.0' })
    const transport = new StreamableHTTPClientTransport(url, {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
      fetch: (input, init) => fetch(input, { ...init, redirect: 'error',
        signal: AbortSignal.any([AbortSignal.timeout(15_000), ...(init?.signal ? [init.signal] : [])]) })
    })
    try {
      await client.connect(transport, { timeout: 15_000 })
      const result = await client.callTool({ name: 'job.get', arguments: args }, undefined, { timeout: 15_000 })
      const data = result.structuredContent
      if (result.isError || data?.schema !== 1) throw new Error('Invalid Kedster result.')
      return data
    } catch {
      throw Object.assign(new Error('Unable to read jobs from Kedster MCP. Check its connection, job-client token, and contract version.'), { status: 502 })
    } finally {
      await client.close().catch(() => {})
    }
  }

  return {
    async readRecentJobs() {
      const data = await readJob({ recent: true })
      if (!Array.isArray(data.jobs)) throw Object.assign(new Error('Kedster MCP returned an invalid job list.'), { status: 502 })
      return data.jobs
    },
    async readPosting(id) {
      const data = await readJob({ job_id: id, include_context: true })
      if (data.id !== id || data.context?.schema !== 1 || typeof data.context.description !== 'string') {
        throw new Error('Kedster MCP returned an invalid posting capture.')
      }
      const description = data.context.description.trim()
      const method = ['structured', 'rendered', 'selected', 'pasted'].includes(data.context.method) ? data.context.method : null
      return description ? { description: description.slice(0, 14_000), method,
        truncated: description.length >= 14_000 } : null
    }
  }
}
