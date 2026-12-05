import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const exec = promisify(execFile)
const stages = new Set(['startup', 'open', 'fill', 'click', 'type', 'wait', 'screenshot', 'submit'])

export function createFailureReporter(repo, run = exec) {
  if (!repo) return null
  if (!/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/.test(repo)) {
    throw new Error('GITHUB_ERROR_REPORT_REPO must be an owner/repository name.')
  }
  return async (stage) => {
    if (!stages.has(stage)) throw new Error('Invalid failure report stage.')
    await run('gh', [
      'issue', 'create', '--repo', repo,
      '--title', `Job Apply Bot: ${stage} failed`,
      '--body', `The workstation encountered a failure during ${stage}. No error text, application data, or profile information is included. Check the local activity log for details.`
    ], { timeout: 15_000, env: { ...process.env, GH_PROMPT_DISABLED: '1' } })
  }
}
