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

## Verification and upstream

`npm test` also covers the task store and workstation API. It runs a local browser fixture covering profile fields, a résumé attachment, a stubbed draft, a sensitive question left for manual review, and submission confirmation. It uses no OpenAI key and sends no employer application.

The Greenhouse URL parser and sensitive-question classifier come from [Career Ops](https://github.com/career-ops-hq/career-ops). See [upstream sources and license](upstream/SOURCE.md).
