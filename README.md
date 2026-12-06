# Job Apply Bot

Open a job application in Chrome, fill it from your local profile, and review and submit it yourself in Chrome. The built-in Greenhouse preset handles common contact and résumé fields. A job configuration can add fields for other single-page forms or enable OpenAI drafts for specific questions.

## Setup in VS Code

1. Open this folder and use Node.js 22.12 or newer.
2. Run `npm ci` and use your installed Google Chrome.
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

Start the workstation first. The command adds an application to its queue using the workstation profile. Review the prepared tab and submit it directly in Chrome.

## Workstation (task queue and live browser)

```powershell
npm run chrome
npm start
```

Open the workstation at http://127.0.0.1:3000. The Windows launcher starts installed Chrome with port 9222 and the dedicated profile at `data/chrome-cdp`. Keep that Chrome window open. The workstation, discovery, and collector attach over CDP at `http://localhost:9222`. Closing the workstation disconnects it and leaves Chrome open.

The queue prepares one application at a time. After preparation, the Chrome tab stays open and the queue advances. Use **Open prepared form** in the task list to return to that tab. Submit on the employer page. The workstation records a visible confirmation when it recognizes it, and the funnel supports manual confirmation if the employer uses a different message.

### Application traces

The workstation records new application runs through Chrome CDP under `traces/<host>/<trace-id>/`. It records field events, navigation, manual submission, and intervention or failure markers. Values are redacted, and the workspace ignores the trace folder in Git. HTML snapshots preserve the form structure and omit scripts, inline styles, active URLs, control values, and selected file names. Authentication and confirmation snapshots retain structure only.

Open **Trace review** in the task panel to map a drifted field against a live control of the same type. The workstation saves that mapping as tier 1. Choose **Request template promotion** while the live form and its mappings can still be verified. The trace becomes reusable only after submission is confirmed. A promoted template has field mappings and descriptors. The application still uses the current profile and requires manual submission.

### Basic app store contract

Run `npm run test:contract` to verify the app-side tools in `workstation-contract.mjs`. The existing funnel owns canonical URL dedupe and records the prior posting when the same URL returns after 180 days. The runner claims its Chrome tab before filling and writes claim and notification records to `data/workstation-contract.json`. It records attached file versions, with copies in `data/contract-files/`. Flag reads use `flags.json` at runtime and log the resolved value. Extension claims remain disabled.

The fixtures currently exercise the store in-process. The Kedster MCP transport and a run of these fixtures against the extension are still required before the extension may claim a tab.

If a CAPTCHA, login, or verification screen appears during preparation, its tab stays open for you while the queue advances. Mouse movement in the active application tab also hands that tab back to you. Use **Continue** on that task when you're ready to resume. A verification email still waiting after `EMAIL_VERIFICATION_WAIT_MS` (default 90000) prompts you to check spam, the address, or the resend option. The workstation prepares at most `APPLICATIONS_PER_HOUR` applications per rolling hour (default 5), including retries. Resuming a handoff uses the original slot. `FIELD_DELAY_MS` controls the interval between fills (default 250). Restart the workstation after changing these settings.

Actions are `open`, `fill`, `click`, `type`, `wait`, `screenshot`, and `submit`. A `click` action asks you to perform the action in Chrome. The `submit` action validates the form, leaves the tab open, and sets up confirmation tracking. Task and pacing data are stored under `data/` by default.

For limited AI-assisted filling on sites without a preset, set `AI_ASSIST=1` and `OPENAI_API_KEY` in `.env`, then restart the workstation. If no supported fields are found, it can open one unambiguous same-origin Apply link. Before writing to the form, the planner receives the saved page inventory as JSON alongside the recognized field hints. The inventory includes visible page text, field labels, and options, and omits current control values and attachments. Matching contact and résumé fields are filled locally. The runner scans again after filling and lists invalid fields and required fields it cannot verify. Native browser dialogs are dismissed, not accepted. This does not navigate multi-step forms, bypass challenges, or automatically submit.

Select a task and open **Master helper**. **Gather context** shows the captured pages and applicable feedback notes. **Ask master** sends the note text and captured field labels and fill status to OpenAI, then displays a recommendation and any follow-up question. The helper cannot run a task or submit a form. It asks for a capture when none is available. Set `OPENAI_MASTER_MODEL` to choose the model.

The runner fills text fields with keyboard input and verifies the resulting value. The Activity log and server terminal show field lookup, typing, and verification outcomes. The runner captures a numbered local page inventory after opening the page, before filling, and after other non-submit actions, including visible text, controls, DOM selectors, and required fields associated with each form button. In **Master helper**, use **Page inventory** to see captures, **Capture current page** to inspect the currently open task page, or **Validate current screen** to list unanswered, browser-invalid, and uncertain required fields. Before finishing preparation, browser-invalid and uncertain required fields are also added to the task's review list. Captures are kept in order under `data/page-inventories/`, including the page after submission when available. **Gather context** returns the entire available history for the next agent. The fill planner receives the current capture and earlier captures. Captures may contain private visible page text and record whether controls are filled. These files remain if the task is deleted. Captures cover visible elements in the document and open shadow roots on screens the bot opens. The capture cannot traverse iframes, closed shadow roots, or future steps. Required-field lists are hints, not proof that a click is safe or a complete dependency map. Large captures report when truncated.

**Training mode** lets you correct a stopped task's current page: select the task, open Training mode, refresh its screen, and click a text field or dropdown in the image. Type or select a correction in the panel and choose **Apply correction**. The image click identifies a field; it never clicks the website. Passwords, file inputs, checkboxes and buttons are not supported. An application can itself react to field changes, so inspect its behavior; training does not click submit. Optionally select **Reuse on matching fields in future runs** to keep an answer in `data/training.json`. The runner reapplies the answer when it finds one matching field label and control type on the same site. Training mode also lets you remove the saved answer. Unlabelled or sensitive questions cannot be saved this way. The browser page must still be open and the task must not be queued, running, awaiting approval, or have attempted submission. Use Training once the active task has finished.

After reviewing a prepared application, select its task and open **Correct and rerun**. Choose **Find fields on the open page**, select a missed text field in page order, enter your answer, and choose **Save correction and rerun**. The answer is stored locally for this task, matched by its label and control type, and checked again before filling. The runner prepares another tab for you to review. Inspect autocomplete suggestions in Chrome. The flow requires the original page to remain open, an unambiguous supported text field, no unresolved feedback notes, no submission attempt, and a simple open/fill/review action row. It does not support dropdowns, custom controls, sensitive questions, or automatically learn the correction for other tasks.

Use **Feedback notes** to flag a missed field, wrong answer, or navigation problem. The workstation saves notes in `data/feedback.json` and puts applicable flags first in the master, AI fill, and drafting context. Unresolved flags interrupt filling so you can address them. Resolved flags stay in context and appear in the final review reminder. Enable the same-site reminder to carry a flag to other jobs on that site or Greenhouse board. Delete a note when it no longer applies.

To opt in to minimal GitHub failure issues, set `GITHUB_ERROR_REPORT_REPO=owner/repository` in `.env` and authenticate the GitHub CLI. Each failed task may create an issue with only the failed action category; error text, job information, and profile data are not included. Reports do not change code or restart the app.

AI controllers can drive the same features over HTTP bound to localhost: `GET /api` describes the endpoints, `GET /api/state` returns tasks and logs, `GET /api/frame.jpg` returns the latest screenshot, `GET /api/events` streams events, and `POST /api/tasks`, `/api/tasks/:id/queue`, `/stop`, `/approve`, `/reject` and `/api/queue/start|pause` control work. Requests with a foreign Host or Origin header are rejected.

## Job Funnel (CSV import and batch queue)

Click **View Job Funnel** on the dashboard. The modal is searchable, filters by stage, and shows a count per stage: Imported, In Review, Needs Information, Ready, Queued, In Progress, Submitted, Failed, Needs Review.

- **Find jobs**: paste a filtered search results URL and select **Import jobs from URL** to collect postings through Chrome. The collector preserves the URL filters and follows same-site Next links. The form also supports searching up to 10 Greenhouse company boards with local title, location, and remote filters. Optional `jobSearch` settings in `profile.json` prefill the search (see `profile.example.json`); the form can be changed without modifying the profile. Board names are sent to Greenhouse, but filters and profile data are not. Results are simple keyword matches, not a qualification assessment. Add selected results to the funnel for review; searching never submits an application.
- **Import CSV**: only a `url` column is required; `company`, `title`, `location` and `notes` are optional (see `examples/jobs.sample.csv`). The preview lists each row number with its validation result, duplicates (inside the CSV and against existing jobs and tasks), and link status: valid, closed, broken, sign-in required, or unverified (may be temporary). Valid rows import even when other rows need fixing.
- **Discovery**: each job gets a visible Chrome review tab. Puppeteer uses the rendered page to check access and discover fields, then follows an unambiguous same-site Apply link if needed. **Open Chrome review tab** focuses the tab, and the application runner reuses it when that job is queued. Review runs one job at a time. A site that returns HTTP 429 is deferred according to its retry window. Visible text and field labels are copied onto the task and shown under **Saved page copy**. The master and configured AI fill or drafting steps receive the copies.
  Discovery also recognizes job-specific links or embeds on Greenhouse, Lever, Ashby, Workday, SmartRecruiters, and Workable. It follows one clear destination and checks that a redirect stays on the identified job. The funnel keeps the employer posting URL and uses the verified application URL for Chrome filling. Sign-in and unsupported controls remain operator handoffs.
- **Missing information**: required questions that the profile, résumé, saved answers and per-job answers cannot answer put the job in Needs Information. Answer them in the funnel; tick "Reuse this answer" to save it for other jobs. Readiness is rechecked afterwards.
- **Queue**: select Ready jobs and queue up to 1,000 per run (the backend rejects more). Ready means the discovered questions have answers. Jobs are prepared one at a time. Finished forms and handoffs stay open in Chrome while the queue advances. Progress persists in `data/funnel.json`.
- **Submitted** is set only when a confirmation is detected (a configured `successSelector` or a confirmation message). Prepared jobs stay in Needs Review until a confirmation is recorded; mark it submitted, or confirm it was not submitted before retrying. Failed jobs can be retried individually.

- **Auto collect**: `npm run collect -- <job-board-url> [max]` (or `POST /api/funnel/collect {url, maxJobs}`) opens the board in the Chrome session started with `npm run chrome`. It gathers the job links, opens each one to find the real application link (Greenhouse, Lever, Ashby, etc.), and imports them into the funnel with the usual link check and duplicate detection. The CLI prints a CSV you can import instead.

API: `GET /api/funnel`, `POST /api/funnel/preview|import|collect|jobs|review|run|retry|delete`, and `GET|PATCH|DELETE /api/funnel/jobs/:id` with `/review`, `/recheck`, `/stop`, `/answers` and `/resolve`. `GET /api` documents them.

## Verification and upstream

`npm test` also covers the task store, workstation API and job funnel (`funnel.test.mjs` uses a local fixture server and never contacts an employer, including 1,000 jobs queued and 1,001 rejected). In sandboxes without Chrome user namespaces run `CI_NO_SANDBOX=1 npm test`. It runs a local browser fixture covering profile fields, a résumé attachment, a stubbed draft, a sensitive question left for manual review, and submission confirmation. It uses no OpenAI key and sends no employer application.

The Greenhouse URL parser and sensitive-question classifier come from [Career Ops](https://github.com/career-ops-hq/career-ops). See [upstream sources and license](upstream/SOURCE.md).
