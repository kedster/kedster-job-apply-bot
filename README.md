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

## Work station

`npm start` serves a local dashboard at http://127.0.0.1:3000 (set `PORT` to change it). Task navigation sits on the right and the live Puppeteer view is on the left. Paste job URLs as tasks, choose the actions (`open`, `fill`, `screenshot`, `submit`), reorder them, then run one task or the whole queue in order. `fill` needs a Greenhouse URL or a `jobFile` from `jobs/`, plus `profile.json` (override with `PROFILE_PATH`). A `submit` action always pauses until you click Submit in the dashboard. Tasks persist in `data/tasks.json`.

The browser is headless and streamed as screenshots; set `HEADLESS=false` to also see a Chrome window. Set `BOT_NO_SANDBOX=1` only in containers where Chrome cannot start its sandbox. The server listens on localhost only and rejects foreign hosts and origins.

Scripts and AI agents can use the same JSON API: `GET /api` lists the endpoints, `GET /api/state` returns the queue, and `GET /api/events` streams updates. The dashboard elements carry `data-testid` attributes.

## Verification and upstream

`npm test` runs a local browser fixture covering profile fields, a résumé attachment, a stubbed draft, a sensitive question left for manual review, and submission confirmation. It uses no OpenAI key and sends no employer application.

The Greenhouse URL parser and sensitive-question classifier come from [Career Ops](https://github.com/career-ops-hq/career-ops). See [upstream sources and license](upstream/SOURCE.md).
