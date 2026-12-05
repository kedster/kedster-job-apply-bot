# Job Apply Bot

Open a job application in Chrome, fill it from your local profile, and review it before typing `SUBMIT` in the terminal. The built-in Greenhouse preset handles common contact and résumé fields. A job configuration can add fields for other single-page forms or enable OpenAI drafts for specific questions.

## Setup in VS Code

1. Open this folder and use Node.js 22.12 or newer.
2. Run `npm ci`. If Chrome was skipped during dependency installation, run `npx puppeteer browsers install chrome`.
3. Copy `profile.example.json` to `profile.json`. Enter your details and point `resume` to your résumé. Relative paths are resolved from the profile's folder.
4. To draft answers, copy `.env.example` to `.env` and set `OPENAI_API_KEY`. Put only the facts you want sent to OpenAI in `draftingFacts`. Draft requests include the configured question, job context, and drafting facts. Contact values and the résumé stay in the local fill flow unless you include them in the drafting facts.

The example files contain fictional data. Keep customized profiles at `profile.json`, application configurations under `jobs/`, and local attachments under `private/`. Git ignores those paths and `.env`.

## Apply

Run with a direct Greenhouse job URL to use the built-in preset.

```sh
npm run apply -- "https://job-boards.greenhouse.io/COMPANY/jobs/JOB_ID"
```

For customized fields, copy `job.example.json` to `jobs/your-job.json`, set the actual URL, and update the selectors to match the form. Use `profileKey` for an exact profile value, or `question` to draft a free-text answer. Supported kinds are `text`, `select` (native single select using its option value), and `file`. You can specify `successSelector` for a visible confirmation element.

```sh
npm run apply -- jobs/your-job.json
```

Open the application form in Chrome and press Enter in the terminal to fill it. Review the result and finish any remaining questions in Chrome. Type `SUBMIT` to click the configured submit button. If the site uses a multi-step flow, embedded iframe, CAPTCHA, custom dropdown, or unsupported control, complete those steps in Chrome. Submit once and check the employer's confirmation before retrying.

## Workstation (task queue and live browser)

```sh
npm start        # http://127.0.0.1:3000 (set PORT, PROFILE, DATA_FILE, HEADFUL=1 or CHROME_ARGS=--no-sandbox if needed)
```

Paste job URLs into the task list on the left, then run them one after another from the queue. The center shows the Puppeteer browser live, and the navigation rail on the right switches between the activity log, a task's action row (editable JSON), and API notes. Each task is an ordered row of actions: `open`, `fill`, `click`, `type`, `wait`, `screenshot`, `submit`. `fill` uses `profile.json` and the Greenhouse preset (or its own `fields` array); `submit` always pauses for your approval in the workstation. Tasks persist in `data/tasks.json`, and interrupted tasks return to the queue after a restart.

AI controllers can drive the same features over HTTP bound to localhost: `GET /api` describes the endpoints, `GET /api/state` returns tasks and logs, `GET /api/frame.jpg` returns the latest screenshot, `GET /api/events` streams events, and `POST /api/tasks`, `/api/tasks/:id/queue`, `/stop`, `/approve`, `/reject` and `/api/queue/start|pause` control work. Requests with a foreign Host or Origin header are rejected.

## Job Funnel (CSV import and batch queue)

Click **View Job Funnel** on the dashboard. The modal is searchable, filters by stage, and shows a count per stage: Imported, In Review, Needs Information, Ready, Queued, In Progress, Submitted, Failed, Needs Review.

- **Import CSV**: only a `url` column is required; `company`, `title`, `location` and `notes` are optional (see `examples/jobs.sample.csv`). The preview lists each row number with its validation result, duplicates (inside the CSV and against existing jobs and tasks), and link status: valid, closed, broken, sign-in required, or unverified (may be temporary). Valid rows import even when other rows need fixing.
- **Discovery**: each reachable posting records company, title, location or remote policy, responsibilities, qualifications and application questions, with the source URL and time checked. Anything not available is shown as `unknown`.
- **Missing information**: required questions that the profile, résumé, saved answers and per-job answers cannot answer put the job in Needs Information. Answer them in the funnel; tick "Reuse this answer" to save it for other jobs. Readiness is rechecked afterwards.
- **Queue**: select Ready jobs and queue up to 1,000 per run (the backend rejects more). Jobs run one at a time on the existing runner, and every submit still waits for your approval. One blocked or failed job never stops the rest of the batch. Progress persists in `data/funnel.json`.
- **Submitted** is set only when a confirmation is detected (a configured `successSelector` or a confirmation message). If a submit was clicked but no confirmation appeared, or the run was interrupted after submit, the job is Needs Review and is never retried automatically; mark it submitted, or confirm it was not submitted before retrying. Failed jobs can be retried individually.

- **Auto collect**: `npm run collect -- <job-board-url> [max]` (or `POST /api/funnel/collect {url, maxJobs}`) opens the board in a persistent Chrome profile (`CHROME_PROFILE`, default `data/chrome-profile`; run once with `HEADFUL=1`/the CLI and sign in, the session is reused). It gathers the job links, opens each one to find the real application link (Greenhouse, Lever, Ashby, etc.), and imports them into the funnel with the usual link check and duplicate detection. The CLI prints a CSV you can import instead.

API: `GET /api/funnel`, `POST /api/funnel/preview|import|collect|jobs|review|run|retry|delete`, and `GET|PATCH|DELETE /api/funnel/jobs/:id` with `/review`, `/recheck`, `/stop`, `/answers` and `/resolve`. `GET /api` documents them.

## Verification and upstream

`npm test` also covers the task store, workstation API and job funnel (`funnel.test.mjs` uses a local fixture server and never contacts an employer, including 1,000 jobs queued and 1,001 rejected). In sandboxes without Chrome user namespaces run `CI_NO_SANDBOX=1 npm test`. It runs a local browser fixture covering profile fields, a résumé attachment, a stubbed draft, a sensitive question left for manual review, and submission confirmation. It uses no OpenAI key and sends no employer application.

The Greenhouse URL parser and sensitive-question classifier come from [Career Ops](https://github.com/career-ops-hq/career-ops). See [upstream sources and license](upstream/SOURCE.md).
