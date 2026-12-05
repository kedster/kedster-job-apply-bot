# Job Apply Bot

Open a job application in Chrome, fill it from your local profile, and review it before typing `SUBMIT` in the terminal. The built-in Greenhouse preset handles common contact and résumé fields. A job configuration can add fields for other single-page forms or enable OpenAI drafts for specific questions.

## Setup in VS Code

1. Open this folder and use Node.js 22.12 or newer.
2. Run `npm ci`. If Chrome was skipped during dependency installation, run `npx puppeteer browsers install chrome`.
3. Copy `profile.example.json` to `profile.json`. Enter your details and point `resume` to your résumé. Relative paths are resolved from the profile's folder.
4. To draft answers, copy `.env.example` to `.env` and set `OPENAI_API_KEY`. Put only the facts you want sent to OpenAI in `draftingFacts`. Draft requests include the configured question, job context, and drafting facts. Contact values and the résumé stay in the local fill flow unless you include them in the drafting facts.

`OPENAI_MODEL` is the fallback model for both drafting and AI-assisted field checks. Optionally set `OPENAI_CHECK_MODEL` for the lightweight checks and `OPENAI_DRAFT_MODEL` for drafting; each falls back to `OPENAI_MODEL` when unset. Model access and pricing depend on your API account. These settings do not create an AI browser orchestrator.

The example files contain fictional data. Keep customized profiles at `profile.json`, application configurations under `jobs/`, and local attachments under `private/`. Git ignores those paths and `.env`.

To use several résumés, add a `resumes` array to `profile.json` as shown in `profile.example.json`. Each entry has a unique `id`, a label, a local `path`, and optional job-title keywords. Paths are relative to the profile file unless absolute. In the Job Funnel, open a job's **Details**, choose a résumé, and save. A single keyword match is suggested but never selected automatically. A missing required attachment blocks readiness and queuing. The selection is local and is not sent to an AI service.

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

If the browser fails to start, the workstation logs an auto-healing notice and retries browser startup once. If that fails, the task fails and shows the error. This does not restart the workstation, repair its code, retry form actions, or resolve CAPTCHAs and other challenges.

For limited AI-assisted filling on sites without a preset, set `AI_ASSIST=1` and `OPENAI_API_KEY` in `.env`, then restart the workstation. If no supported fields are found, it can open one unambiguous same-origin Apply link. Only fixed field-type and recognized-label categories are sent to OpenAI, not page text, URLs, profile values, or attachments. Matching contact and résumé fields are filled locally; unsupported fields require manual review. Native browser dialogs are dismissed, not accepted. This does not navigate multi-step forms, bypass challenges, or automatically submit.

Select a task and open **Master helper** to gather its status, action types, review flags, and anonymous counts from the latest page inventory. For up to 50 numbered click targets, counts show required and currently missing fields in the same form; `null` means the association is unknown. **Ask master** sends only that limited context to OpenAI and returns a validated recommendation; it does not start, change, or submit tasks. No job text, URLs, selectors, profile values, screenshots, or errors are included. Set `OPENAI_MASTER_MODEL` to choose the model (default `gpt-6.2-sol`), and restart after changing `.env`. This helper cannot diagnose a specific error; use the activity log and task controls. The submission approval gate is unchanged.

The runner captures a numbered local page inventory after opening the page, before filling, and after other non-submit actions, including visible text, controls, DOM selectors, and required fields associated with each form button. In **Master helper**, use **Page inventory** to see captures, **Capture current page** to inspect the currently open task page, or **Validate current screen** to list unanswered, browser-invalid, and uncertain required fields. Before the approval prompt, browser-invalid and uncertain required fields are also added to the task's review list. The first and 19 most recent captures per task are saved under `data/page-inventories/`; the latest capture reports how many earlier captures were discarded. These files remain if the task is deleted. They are not sent to AI and may contain private visible page text; actual field values are not collected (only whether controls are filled). They cover only screens the bot actually opens and their visible light DOM, not iframes, shadow roots, future steps, or every custom control. Required-field lists are hints, not proof that a click is safe or a complete dependency map. Large captures report when truncated.

**Training mode** lets you correct a stopped task's current page: select the task, open Training mode, refresh its screen, and click a text field or dropdown in the image. Type or select a correction in the panel and choose **Apply correction**. The image click identifies a field; it never clicks the website. Passwords, file inputs, checkboxes and buttons are not supported. An application can itself react to field changes, so inspect its behavior; training does not click submit. Optionally select **Save for suggested reuse** to keep an answer in `data/training.json`. For matching field labels, types, and site origins, Training mode offers that answer for explicit reuse or removal; it is never filled automatically or sent to AI. Unlabelled or sensitive questions cannot be saved this way. The browser page must still be open and the task must not be queued, running, awaiting approval, or have attempted submission. Reject an approval first if you need to correct a waiting form.

After rejecting an application at review, select its task and open **Correct and rerun**. Choose **Find fields on the open page**, select a missed text field in page order, enter your answer, and choose **Save correction and rerun**. The answer is stored locally for this task, matched by its label and control type, and checked again before filling. The bot stops at the submission review again; inspect any autocomplete suggestions yourself. The flow requires the original page to remain open, an unambiguous supported text field, no unresolved feedback notes, no submission attempt, and a simple open/fill/review action row. It does not support dropdowns, custom controls, sensitive questions, or automatically learn the correction for other tasks.

Use **Feedback notes** to describe a missed field, wrong answer, navigation problem, or other issue without correcting the page yourself. Notes are saved locally in `data/feedback.json`; only the selected category is shared with the advisory AI, never the note text. Optionally enable a reminder on the same site (or the same Greenhouse board). Unresolved feedback stops fill, click, and type actions and blocks submission approval, including later tasks covered by a site reminder. After checking and addressing the problem, mark the note resolved or delete it. Notes do not automatically repair the application or train the AI; review remains necessary.

To opt in to minimal GitHub failure issues, set `GITHUB_ERROR_REPORT_REPO=owner/repository` in `.env` and authenticate the GitHub CLI. Each failed task may create an issue with only the failed action category; error text, job information, and profile data are not included. Reports do not change code or restart the app.

AI controllers can drive the same features over HTTP bound to localhost: `GET /api` describes the endpoints, `GET /api/state` returns tasks and logs, `GET /api/frame.jpg` returns the latest screenshot, `GET /api/events` streams events, and `POST /api/tasks`, `/api/tasks/:id/queue`, `/stop`, `/approve`, `/reject` and `/api/queue/start|pause` control work. Requests with a foreign Host or Origin header are rejected.

## Job Funnel (CSV import and batch queue)

Click **View Job Funnel** on the dashboard. The modal is searchable, filters by stage, and shows a count per stage: Imported, In Review, Needs Information, Ready, Queued, In Progress, Submitted, Failed, Needs Review.

- **Find jobs**: search up to 10 Greenhouse company board names, then filter locally by title, location, and remote status. Optional `jobSearch` settings in `profile.json` prefill the search (see `profile.example.json`); the form can be changed without modifying the profile. Board names are sent to Greenhouse, but filters and profile data are not. Results are simple keyword matches, not a qualification assessment. Add selected results to the funnel for review; searching never submits an application.
- **Import CSV**: only a `url` column is required; `company`, `title`, `location` and `notes` are optional (see `examples/jobs.sample.csv`). The preview lists each row number with its validation result, duplicates (inside the CSV and against existing jobs and tasks), and link status: valid, closed, broken, sign-in required, or unverified (may be temporary). Valid rows import even when other rows need fixing.
- **Discovery**: each reachable posting records company, title, location or remote policy, responsibilities, qualifications and application questions, with the source URL and time checked. Anything not available is shown as `unknown`.
- **Missing information**: required questions that the profile, résumé, saved answers and per-job answers cannot answer put the job in Needs Information. Answer them in the funnel; tick "Reuse this answer" to save it for other jobs. Readiness is rechecked afterwards.
- **Queue**: select Ready jobs and queue up to 1,000 per run (the backend rejects more). Ready means the discovered questions have answers; it does not verify all live or conditional fields. Jobs run one at a time on the existing runner, and every submit still waits for your approval. One blocked or failed job never stops the rest of the batch. Progress persists in `data/funnel.json`.
- **Submitted** is set only when a confirmation is detected (a configured `successSelector` or a confirmation message). If a submit was clicked but no confirmation appeared, or the run was interrupted after submit, the job is Needs Review and is never retried automatically; mark it submitted, or confirm it was not submitted before retrying. Failed jobs can be retried individually.

- **Auto collect**: `npm run collect -- <job-board-url> [max]` (or `POST /api/funnel/collect {url, maxJobs}`) opens the board in a persistent Chrome profile (`CHROME_PROFILE`, default `data/chrome-profile`; run once with `HEADFUL=1`/the CLI and sign in, the session is reused). It gathers the job links, opens each one to find the real application link (Greenhouse, Lever, Ashby, etc.), and imports them into the funnel with the usual link check and duplicate detection. The CLI prints a CSV you can import instead.

API: `GET /api/funnel`, `POST /api/funnel/preview|import|collect|jobs|review|run|retry|delete`, and `GET|PATCH|DELETE /api/funnel/jobs/:id` with `/review`, `/recheck`, `/stop`, `/answers` and `/resolve`. `GET /api` documents them.

## Verification and upstream

`npm test` also covers the task store, workstation API and job funnel (`funnel.test.mjs` uses a local fixture server and never contacts an employer, including 1,000 jobs queued and 1,001 rejected). In sandboxes without Chrome user namespaces run `CI_NO_SANDBOX=1 npm test`. It runs a local browser fixture covering profile fields, a résumé attachment, a stubbed draft, a sensitive question left for manual review, and submission confirmation. It uses no OpenAI key and sends no employer application.

The Greenhouse URL parser and sensitive-question classifier come from [Career Ops](https://github.com/career-ops-hq/career-ops). See [upstream sources and license](upstream/SOURCE.md).
