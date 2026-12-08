import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { isIP } from 'node:net'
import { dirname } from 'node:path'
import { versionRecord } from './record-schema.mjs'

const RETENTION_MS = 90 * 24 * 60 * 60 * 1000
const OUTCOMES = new Set(['observed', 'submitted', 'healed', 'escalated', 'parked', 'blocked', 'failed'])
const FAILURES = new Set(['escalated', 'failed'])
const COMPLETIONS = new Set(['observed', 'submitted'])
const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/

function hostname(value) {
  if (typeof value !== 'string') return null
  const name = value.trim().toLowerCase().replace(/\.$/, '')
  if (name.startsWith('[') && name.endsWith(']') && isIP(name.slice(1, -1)) === 6) return name
  return name.length <= 253 && name.split('.').every((label) => LABEL.test(label)) ? name : null
}

function invalid(field) {
  return Object.assign(new Error(`Invalid ${field}.`), { status: 400 })
}

function validId(value) {
  return typeof value === 'string' && Boolean(value.trim()) && value.length <= 200
}

function initialHost() {
  return { tier: 0, cleanStreak: 0, failureStreak: 0, strikes: 0, held: false, reason: null, lastEventAt: null }
}

function summary(state = initialHost()) {
  const { tier, strikes, held, reason } = state
  return { tier, clean: 0, heals: 0, escalations: 0, strikes, held, lastHealTier: null, reason }
}

function summarizeEvent(host, event, today) {
  if (event.clean) host.clean++
  if (event.outcome === 'healed' && event.verified) {
    if (event.at >= today) host.heals++
    host.lastHealTier = event.tier
  }
  if (event.outcome === 'escalated' && event.at >= today) host.escalations++
}

function beginningOfDay(time) {
  const date = new Date(time)
  date.setHours(0, 0, 0, 0)
  return date.toISOString()
}

function recentEvents(events, now) {
  const cutoff = new Date(now - RETENTION_MS).toISOString()
  return events.filter((event) => event.at >= cutoff)
}

function clearStrikes(state) {
  state.strikes = 0
  state.reason = null
}

function applyEvent(state, event, earlierInRun) {
  if (FAILURES.has(event.outcome)) {
    if (earlierInRun.some(({ outcome }) => FAILURES.has(outcome))) return
    state.cleanStreak = 0
    state.failureStreak++
    if (state.failureStreak >= 2) {
      state.tier = Math.max(0, state.tier - 1)
      state.failureStreak = 0
    }
    if (!state.held) {
      state.strikes = event.reason && state.reason === event.reason ? state.strikes + 1 : 1
      state.reason = event.reason
      state.held = state.strikes >= 3
    }
    return
  }
  if (event.outcome === 'healed' || earlierInRun.some(({ clean }) => clean)) return

  state.failureStreak = 0
  if (!state.held) clearStrikes(state)
  event.clean = event.verified && COMPLETIONS.has(event.outcome) && earlierInRun.length === 0
  if (!event.clean || event.tier !== state.tier || state.held) {
    state.cleanStreak = 0
    return
  }
  state.cleanStreak++
  if (state.cleanStreak >= 3) {
    state.tier = Math.min(3, state.tier + 1)
    state.cleanStreak = 0
  }
}

export class WorkstationOps {
  #data
  #file
  #now
  #pending = Promise.resolve()

  constructor(file, now, data) {
    this.#file = file
    this.#now = now
    this.#data = data
  }

  static async open({ file, now = Date.now } = {}) {
    const defaults = { hosts: {}, events: [] }
    let saved = {}
    if (file) {
      try {
        saved = JSON.parse(await readFile(file, 'utf8'))
      } catch (error) {
        if (error.code !== 'ENOENT') throw error
      }
    }
    const data = versionRecord(saved, 'Workstation operations store', defaults)
    if (!data.hosts || typeof data.hosts !== 'object' || Array.isArray(data.hosts) ||
        Object.keys(data.hosts).some((host) => hostname(host) !== host) || !Array.isArray(data.events)) {
      throw new Error('Invalid Workstation operations data.')
    }
    return new WorkstationOps(file, now, { ...data, events: recentEvents(data.events, now()) })
  }

  status() {
    const now = this.#now()
    const today = beginningOfDay(now)
    const hosts = Object.fromEntries(Object.entries(this.#data.hosts).map(([host, state]) => [host, summary(state)]))
    const events = recentEvents(this.#data.events, now).map((event) => {
      const { jobId, host, outcome, at, tier, reason } = event
      if (Object.hasOwn(hosts, host)) summarizeEvent(hosts[host], event, today)
      return { jobId, host, outcome, at, tier, reason }
    })
    return { hosts, events }
  }

  host(name) {
    const host = hostname(name)
    if (!host || !Object.hasOwn(this.#data.hosts, host)) return summary()
    const result = summary(this.#data.hosts[host])
    const now = this.#now()
    const today = beginningOfDay(now)
    for (const event of recentEvents(this.#data.events, now)) {
      if (event.host === host) summarizeEvent(result, event, today)
    }
    return result
  }

  async record({ host: name, jobId, runId, outcome, reason = null, verified = false, tier } = {}) {
    const host = hostname(name)
    if (!host) throw invalid('host')
    if (!validId(jobId)) throw invalid('job ID')
    if (!validId(runId)) throw invalid('run ID')
    if (!OUTCOMES.has(outcome)) throw invalid('outcome')
    if (reason !== null && (typeof reason !== 'string' || reason.length > 1000)) throw invalid('reason')
    if (tier !== undefined && (!Number.isInteger(tier) || tier < 0 || tier > 3)) throw invalid('tier')

    return this.#change(host, (data, now) => {
      const earlierInRun = data.events.filter((event) => event.host === host && event.runId === runId)
      if (earlierInRun.some((event) => event.outcome === outcome)) return false

      const state = Object.hasOwn(data.hosts, host) ? data.hosts[host] : initialHost()
      if (state.lastEventAt && Date.parse(state.lastEventAt) < now - RETENTION_MS) {
        state.cleanStreak = 0
        state.failureStreak = 0
        if (!state.held) clearStrikes(state)
      }
      const at = new Date(now).toISOString()
      const event = { jobId, runId, host, outcome, at, tier: tier ?? state.tier,
        reason: reason?.trim() || null, verified: verified === true, clean: false }

      applyEvent(state, event, earlierInRun)
      state.lastEventAt = at
      data.hosts[host] = state
      data.events.push(event)
      return true
    })
  }

  async resume(name) {
    const host = hostname(name)
    if (!host) throw invalid('host')
    return this.#change(host, (data) => {
      if (!Object.hasOwn(data.hosts, host)) return false
      const state = data.hosts[host]
      state.held = false
      state.cleanStreak = 0
      state.failureStreak = 0
      clearStrikes(state)
      return true
    })
  }

  #change(host, change) {
    const operation = this.#pending.then(async () => {
      const now = this.#now()
      const data = { ...this.#data, hosts: structuredClone(this.#data.hosts), events: recentEvents(this.#data.events, now) }
      if (change(data, now)) {
        await this.#save(data)
        this.#data = data
      }
      return this.host(host)
    })
    this.#pending = operation.catch(() => {})
    return operation
  }

  async #save(data) {
    if (!this.#file) return
    await mkdir(dirname(this.#file), { recursive: true })
    const temp = `${this.#file}.${randomUUID()}.tmp`
    try {
      await writeFile(temp, JSON.stringify(data), { flag: 'wx', flush: true })
      await rename(temp, this.#file)
    } catch (error) {
      await unlink(temp).catch(() => {})
      throw error
    }
  }
}
