import { readFile } from 'node:fs/promises'

const BOARD = /^[a-z0-9_-]{1,80}$/i
const MAX_RESULTS = 200
const MAX_RESPONSE_BYTES = 5 * 1024 * 1024

function strings(value, name, maxItems, maxLength) {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > maxItems ||
      value.some((item) => typeof item !== 'string' || !item.trim() || item.length > maxLength)) {
    throw new Error(`${name} must be an array of up to ${maxItems} nonempty strings.`)
  }
  return [...new Set(value.map((item) => item.trim()))]
}

export function searchPreferences(value = {}) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('jobSearch must be an object.')
  const boards = strings(value.boards, 'boards', 10, 80)
  if (boards.some((board) => !BOARD.test(board))) throw new Error('Board names may contain only letters, numbers, underscores, and hyphens.')
  if (value.remoteOnly !== undefined && typeof value.remoteOnly !== 'boolean') throw new Error('remoteOnly must be true or false.')
  return {
    boards,
    titles: strings(value.titles, 'titles', 20, 100),
    locations: strings(value.locations, 'locations', 20, 100),
    remoteOnly: value.remoteOnly ?? false
  }
}

export async function readSearchPreferences(profilePath) {
  let profile
  try {
    profile = JSON.parse(await readFile(profilePath, 'utf8'))
  } catch (error) {
    throw new Error(`Could not read the profile: ${error.message}`)
  }
  return searchPreferences(profile.jobSearch)
}

async function boardJobs(board, fetchImpl) {
  const response = await fetchImpl(`https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(board)}/jobs`, {
    signal: AbortSignal.timeout(10_000),
    headers: { Accept: 'application/json' }
  })
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  const length = Number(response.headers.get('content-length'))
  if (length > MAX_RESPONSE_BYTES) throw new Error('Response is too large.')
  if (!response.body) throw new Error('Response has no body.')
  const reader = response.body.getReader()
  const chunks = []
  let size = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > MAX_RESPONSE_BYTES) throw new Error('Response is too large.')
      chunks.push(value)
    }
  } finally {
    await reader.cancel()
  }
  const data = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  if (!Array.isArray(data.jobs)) throw new Error('Board returned an invalid jobs list.')
  return data.jobs
}

export async function searchGreenhouse(input, { fetchImpl = fetch } = {}) {
  const preferences = searchPreferences(input)
  if (!preferences.boards.length) throw new Error('Enter at least one Greenhouse board name.')
  const results = []
  const errors = []
  const titles = preferences.titles.map((value) => value.toLowerCase())
  const locations = preferences.locations.map((value) => value.toLowerCase())
  const responses = await Promise.all(preferences.boards.map(async (board) => {
    try {
      return { board, jobs: await boardJobs(board, fetchImpl) }
    } catch (error) {
      return { board, error: error.message }
    }
  }))
  const seen = new Set()
  for (const response of responses) {
    const { board, jobs, error } = response
    if (error) { errors.push({ board, error }); continue }
    for (const job of jobs) {
      if (!job || typeof job !== 'object' ||
          !Number.isSafeInteger(job.id) || job.id <= 0 ||
          typeof job.title !== 'string' || !job.title.trim() ||
          typeof job.location?.name !== 'string') continue
      const title = job.title.trim().slice(0, 200)
      const location = job.location.name.trim().slice(0, 200)
      const titleLower = title.toLowerCase()
      const locationLower = location.toLowerCase()
      const score = titles.filter((term) => titleLower.includes(term)).length
      if ((titles.length && !score) ||
          (locations.length && !locations.some((term) => locationLower.includes(term))) ||
          (preferences.remoteOnly && !/\bremote\b/i.test(location))) continue
      const key = `${board.toLowerCase()}/${job.id}`
      if (seen.has(key)) continue
      seen.add(key)
      results.push({
        board, title, location, score,
        url: `https://job-boards.greenhouse.io/${encodeURIComponent(board)}/jobs/${job.id}`
      })
    }
  }
  results.sort((a, b) => b.score - a.score || a.title.localeCompare(b.title))
  return { jobs: results.slice(0, MAX_RESULTS), total: results.length, errors }
}
