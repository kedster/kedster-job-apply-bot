# Job Apply Bot

Open a job application in Chrome, fill it from your local profile, and review and submit it yourself in Chrome. The built-in Greenhouse preset handles common contact and résumé fields. A job configuration can add fields for other single-page forms or enable OpenAI drafts for specific questions.

## Setup in VS Code

1. Open this folder and use Node.js 22.12 or newer.
2. Run `npm ci` and use your installed Google Chrome.
3. Copy `profile.example.json` to `profile.json`. Enter your details and point `resume` to your résumé. Relative paths are resolved from the profile's folder.
4. To draft answers, copy `.env.example` to `.env` and set `OPENAI_API_KEY`. Put only the facts you want sent to OpenAI in `draftingFacts`. Draft requests include the configured question, job context, and drafting facts. Contact values and the résumé stay in the local fill flow unless you include them in the drafting facts.

`OPENAI_MODEL` is the fallback model for both drafting and AI-assisted field checks. Optionally set `OPENAI_CHECK_MODEL` for the lightweight checks and `OPENAI_DRAFT_MODEL` for drafting; each falls back to `OPENAI_MODEL` when unset. Model access and pricing depend on your API account. These settings do not create an AI browser orchestrator.

The example files contain fictional data. Keep customized profiles at `profile.json`, application configurations under `jobs/`, and local attachments under `private/`. Git ignores those paths and `.env`.

Open **Job Funnel → Manage résumés** to upload your own file, set a default, or edit, download, archive, and restore résumé entries. Uploads support PDF, DOC, DOCX, RTF, and TXT up to 12 MiB. Upload UTF-8 `.md` or `.markdown` résumés up to 512 KiB to create a Letter-size PDF attachment and keep the original source. Structured role exports use their professional sections for the attachment. Download the PDF from the library or the job’s **Details** to review it. Replacing a file creates a new version. Newly queued funnel jobs pin the selected file version. Archiving keeps the file available to jobs already using it and clears the default if the archived résumé was the default.

In a job’s **Details**, choose a résumé and save. A single job-title keyword match appears as a suggestion. A missing required attachment blocks readiness and queuing. You can also configure entries in `profile.json` using the `resumes` array in `profile.example.json`. Relative paths start at the profile’s folder. Selection and uploaded files stay local.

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

Open the address printed by `npm start` to enter the redesigned Funnel. The default is http://127.0.0.1:3000. Set `PORT=3002` in `.env` if another app uses port 3000. Queue a job and choose **Drive** for its live browser session. **Tools** in the Funnel rail opens the original task controls at `/workstation`.

In the Funnel, **Import jobs** opens CSV, Kedster, and **Auto-import**. Auto-import can run a saved Kedster, Greenhouse, or job-board source once or on a schedule while the workstation and its search session are running. **Settings → Data & API** shows the local API and data paths and configures the Kedster endpoint and job-client token. The workstation design and Funnel integration requirements are in [WORKSTATION-SPEC.md](WORKSTATION-SPEC.md).

On Windows, opening an application task or review tab starts the installed Chrome with the existing dedicated profile at `data/chrome-cdp` if the browser is closed. Choose **Chrome profile** to open **You and Google** in that window. To use passwords saved to your Google Account, sign in to Chrome there with the same account. The workstation, discovery, and collector attach over CDP at `http://localhost:9222`. Closing the workstation disconnects it and leaves Chrome open.

The queue prepares one application at a time. After preparation, the Chrome tab stays open and the queue advances. Use **Open prepared form** in the task list to return to that tab. Submit on the employer page. The workstation records a visible confirmation when it recognizes it, and the funnel supports manual confirmation if the employer uses a different message.

### Application traces

#### Record and reuse a working login on Windows

Install the [Workstation Login Recorder](login-extension/) once in the workstation’s Chrome profile. Open `chrome://extensions`, enable **Developer mode**, choose **Load unpacked**, and select the `login-extension` folder. The extension connects to the loopback workstation. Use its port field if your workstation runs outside port 3002.

1. Start a search session. Choose **Record login in Chrome** in the task’s **Browser login** section, or **Open manual login** on a funnel job waiting for sign-in. Open the extension on that task tab.
2. Open the employer’s login form yourself. Use **Pick username or email** and **Pick password** to save each field when it becomes visible. The picker highlights the field and stays active after a click. Use **Esc** or **Stop picker** to interact with the website again. **Copy both mappings** copies the selectors and page coordinates. **Record step** saves a step label.
3. Sign up or sign in manually. Enter the working username and password into the extension and confirm that the login works. Windows DPAPI encrypts the credentials for the current Windows user. The task keeps a reference, site, field mappings, and step labels. Credential entry in the extension stays separate from mappings, clipboard output, and traces.
4. When the recorded login appears again, Puppeteer can fill the blank mapped controls on the same site and path. You click the employer’s sign-in button and handle verification. Use **Fill saved login in Chrome** if login exposes the username and password in separate steps.

If login fails, choose a failure reason on the task or in the extension. This clears the saved login and displays the reason on the task. **Delete job** removes the local task, its linked funnel job, and its saved login.

The workstation records new application runs through Chrome CDP under `traces/<host>/<trace-id>/`. It records field events, navigation, manual submission, and intervention or failure markers. Values are redacted, and the workspace ignores the trace folder in Git. HTML snapshots preserve the form structure and omit scripts, inline styles, active URLs, control values, and selected file names. Authentication and confirmation snapshots retain structure only.

Open **Trace review** in the task panel to map a drifted field against a live control of the same type. The workstation saves that mapping as tier 1. Choose **Request template promotion** while the live form and its mappings can still be verified. The trace becomes reusable only after submission is confirmed. A promoted template has field mappings and descriptors. The application still uses the current profile and requires manual submission.

### Basic app store contract

Run `npm run test:contract` to verify the app-side tools and the native Chrome extension claim gateway. The existing funnel owns canonical URL dedupe and records the prior posting when the same URL returns after 180 days. The runner claims its Chrome tab before filling and writes claim and notification records to `data/workstation-contract.json`. Leases last 90 seconds and the runner renews every 30 seconds. Expired claims enter operator review rather than automatic retry. It records attached file versions, with copies in `data/contract-files/`. Flag reads use `flags.json` at runtime and log the resolved value. Extension claims are disabled by default.

On startup the workstation upgrades older funnel records, tasks, actions, saved corrections, and feedback to schema 1. Page captures, pacing history, and local contract history upgrade when first accessed. The migrations preserve IDs, submission history, saved answers, and active limits and claims. Unknown capture sources remain unset. An unsupported schema stops access to that store before it is written.

### Shared extension claim gateway — G1 integration

`POST /api/extension-claims` accepts only `claim.acquire`, `claim.renew`, and `claim.release`. It calls the same store instance as Drive. Enable it only for a migrated client by setting `WORKSTATION_CLAIM_EXTENSION_ID` to its Chrome extension ID and `WORKSTATION_CLAIM_TOKEN` to a separate random credential of at least 32 characters, then restart this app. The credential is separate from the Kedster import token. Leave both unset for the existing Kedster client.

The [extension adapter](extension-claims.mjs) exports `createExtensionClaimClient({endpoint, token, chromeApi?})`. Import it from an extension page or service worker; set `endpoint` to `http://127.0.0.1:3002/api/extension-claims` (or this workstation's port). The extension needs the `debugger` permission and a loopback host permission. The adapter uses `chrome.debugger.getTargets()` to map a numeric Chrome tab ID to the CDP target ID; it never attaches a debugger. Only the configured extension origin and bearer credential can call the gateway. Redirects and remote credential destinations are rejected.

Call `acquire(jobId, chromeTabId)` only for a job already Queued in the Funnel and its live posting/application tab. It returns a lease bound to that job, target, extension, and Chrome tab. Use `renew(lease)` and `release(lease)` with the returned lease; a different binding or stale token is rejected. These are claim primitives, not a field writer: a consuming writer must renew every 30 seconds, enforce the absolute `expiresAt` deadline at each write, and stop for operator review if renewal fails. Release remains available after the search session ends.

`node --test claim-gateway.test.mjs` installs an extension in temporary Chrome and proves exclusion in both directions, renewal/release ownership, competing acquisitions, and untouched form fields. **G1 remains open:** the separately deployed Kedster extension still calls its own two-minute tab-claim store. It must switch to this gateway and add its renewal/expiry lifecycle before end-to-end shared ownership can be accepted. The temporary fixture does not change the installed extension or its service.

### Import browser bookmarks from Kedster

Set `JOB_APPLY_MCP_URL` in `.env` to the KedsterMCP endpoint, usually `http://127.0.0.1:3001/mcp`. Set `JOB_APPLY_MCP_TOKEN` to a job-client token. The read-only advanced token works for imports when configured in KedsterMCP. Restart the workstation, bookmark a posting in the Kedster Job Apply popup, then choose **Import from Kedster** in the Job Funnel.

Kedster supplies up to 100 recent jobs. The workstation adds captured jobs to **Imported** for review, preserving their Kedster IDs so repeated imports skip them. Run validation before preparing a form. Workstation preparation and submission tracking still use the local task store.

To rerun the native Chrome handoff check, set `KEDSTER_MCP_CHECKOUT` to a KedsterMCP checkout with its dependencies installed and run `npm run test:integration:kedster`. It loads the popup modules in a temporary Chrome extension and uses temporary MCP and workstation stores.

For an approved HTTP or HTTPS proxy, start the dedicated Chrome with `npm run chrome -- -ProxyServer http://proxy.example:8080` or set `JOB_APPLY_CHROME_PROXY` in the launching PowerShell session. The proxy applies to the entire dedicated Chrome session. Restart that Chrome window to change the setting.

If a CAPTCHA, login, or verification screen appears during preparation, its tab stays open for you while the queue advances. Mouse movement in the active application tab also hands that tab back to you. Use **Continue** on that task when you're ready to resume. A verification email still waiting after `EMAIL_VERIFICATION_WAIT_MS` (default 90000) prompts you to check spam, the address, or the resend option. The workstation prepares at most `APPLICATIONS_PER_HOUR` applications per rolling hour (default 5), including retries. Resuming a handoff uses the original slot. `FIELD_DELAY_MS` controls the interval between fills (default 250). Restart the workstation after changing these settings.

Actions are `open`, `fill`, `click`, `type`, `wait`, `screenshot`, `manual`, and `submit`. A `click` action asks you to perform the action in Chrome. The `submit` action validates the form, leaves the tab open, and sets up confirmation tracking. Task and pacing data are stored under `data/` by default.

- **Pause task** hands a running application back to you in Chrome. In **Task actions**, **Remember manual step** saves a completed correction as a prompt for future reruns of that task. The prompt pauses for you to act. **Task handoff history** lists saved interruptions.

- **Page screenshots** at the bottom of the workstation show completed application pages for the selected task. Screenshots update after answers and before a configured navigation handoff or submission. Open a thumbnail to inspect the full page. When advancing through a page manually, use **Capture current page** before clicking Next. Images are stored locally with the task history.
- **Settings → Pause before submission** holds each task for review. Choose **Continue** after reviewing the screenshots, then submit in Chrome. Turning the setting off skips the additional hold.
- **Start search session** is available when `JOB_SEARCH_MANUAL_SESSION=1`. Imported jobs stay queued until you start a session. **End search session** stops new discovery and preparation work, and requests already in flight may finish. Each workstation restart starts a closed session. This controls workstation requests. Chrome and VPN network routing are managed separately.
- Automatic filling skips hidden fields and fields marked for bots or human verification. Visible CAPTCHA and sign-in screens pause the task for you in Chrome. AI-assisted filling maps supported profile fields against the form’s labels.

For limited AI-assisted filling on sites without a preset, set `AI_ASSIST=1` and `OPENAI_API_KEY` in `.env`, then restart the workstation. If no supported fields are found, it can open one unambiguous same-origin Apply link. Before writing to the form, the planner receives the saved page inventory as JSON alongside the recognized field hints. The inventory includes visible page text, field labels, and options, and omits current control values and attachments. Matching contact, location, and résumé fields are filled locally. The runner scans again after filling and lists invalid fields and required fields it cannot verify. Native browser dialogs are dismissed, not accepted. This does not navigate multi-step forms, bypass challenges, or automatically submit.

Location dropdowns use the saved applicant or per-job answer. A native select requires a unique enabled match by label or value. An autocomplete requires a unique matching suggestion in the field’s own list and confirmation that the choice stayed selected. For a saved city, the runner checks the full profile location first when it starts with that city. Ambiguous, unavailable, and unsupported choices appear in the task for manual review.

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
- **Discovery**: the workstation processes imported and manually added jobs in the backend, one job at a time, even while the funnel is closed. Keep the workstation server and its Chrome window running. Pending work resumes after restart. The funnel reports completeness separately from application readiness. Discovery is complete when it has the title, employer, full posting description, and application fields. Optional details stay unknown when the posting omits them. Temporary failures and incomplete captures get up to three attempts. Sign-in, verification, and access blocks need review. HTTP 429 cooldowns honor `Retry-After` and survive restart.
- **Chrome tabs**: click a task to open or focus its own application tab. **Open Chrome review tab** opens the job’s separate discovery tab. Discovery and collection open tabs in the background. All tabs use the same workstation Chrome profile, so sign-in cookies can carry between tabs on the same employer site. Visible text and field labels from discovery are copied onto the task under **Saved page copy**.
- **Discovery connections**: the workstation reads the public posting first, using the public Greenhouse Job Board API for recognized Greenhouse links. It then uses Chrome to check the live application form. Configure up to three approved HTTP(S) routes in `JOB_DISCOVERY_PROXIES` as a comma-separated list. Proxy failover applies to public HTTPS connection failures. Sign-in, access denials, and rate limits stay in review or cooldown. Proxy routing requires Node.js 22.21+ or 24.5+ on the respective release line. [Greenhouse Job Board API](https://docs.greenhouse.io/job-board.html), [Node.js proxy support](https://nodejs.org/api/http.html#built-in-proxy-support)
- **Alternate posting lookup**: after discovery runs out of routes, the workstation can use the existing `OPENAI_API_KEY` for one public web search, cached per posting for 24 hours. Set `JOB_DISCOVERY_LOOKUP=0` to disable it. The lookup sends the public posting reference, employer, and job title. **Details → Connection report (JSON)** lists routes and search candidates. Only an alternate with the same ATS posting identity is eligible for an automatic live check. [OpenAI web search](https://developers.openai.com/api/docs/guides/tools-web-search)
- **Manual discovery correction**: in a job’s **Details**, use **Pause discovery**, open its Chrome review tab, and save a correction note or the public employer posting URL. **Resume discovery** queues another check and uses the saved posting URL on later runs for that job. **Discovery history** shows pauses, findings, corrections, and retries.
- **Employer accounts**: when Workday or another employer asks you to sign in, open the job’s Chrome review tab. Choose **Apply Manually** if offered, then use the employer’s sign-in or **Create Account** option and complete any email verification. Return to the application in the same tab, then choose **Continue in review tab** in the funnel. Later checks for that posting reuse the tab once the application fields have been captured. For a paused application task, choose **Continue** on the task.
- **Generation context**: open a funnel job’s **Details** and choose **View generation context**. Discovery saves the employer description and any published qualifications, dates, employment type, and compensation it can read. An imported Kedster bookmark also loads its saved description during discovery. If the application requires sign-in, any description already captured stays available. Rerun discovery to collect these details for older jobs.
- **ProspectAI company context**: in a job’s **Details**, choose a JSON file or paste one `CompanyData.to_dict()` record with `name`, `domain`, `product_url`, `description`, and `launch_date`. Only `name` and at least one of `domain`, `product_url`, or `description` are required. The workstation stores these company fields on the selected job and adds them to the generation preview. [ProspectAI company record](https://github.com/kedster/ProspectAI/blob/5f5ca98efda676e2f141edab51cc4712930d058f/models/data_models.py)
- **Location and file-type filters**: filter the funnel by location, including Remote, and filter the résumé library by extension. These controls adapt the filters in RealResume’s recruiter page to the workstation’s own local records. [RealResume filter code](https://github.com/kedster/realresume-app/blob/c2a3c03f6463b0a0da801b8f95bfd693e393751c/frontend/app/recruiters/page.tsx)
- **Draft answer**: draft an eligible missing free-text answer using the same context preview. The request includes shared drafting facts, the selected or default résumé’s drafting facts, and professional text extracted from its Markdown source. For structured role exports, private preferences and notes stay local. Profile contact values, the actual attachment files, and saved answers also stay local. Career answers saved for reuse stay scoped to the résumé profile. Review and save drafts using the existing answer form.
  Discovery also recognizes job-specific links or embeds on Greenhouse, Lever, Ashby, Workday, SmartRecruiters, and Workable. It follows one clear destination and checks that a redirect stays on the identified job. The funnel keeps the employer posting URL and uses the verified application URL for Chrome filling. Sign-in and unsupported controls remain operator handoffs.
- **Missing information**: the funnel checks `profile.json`, the selected résumé, saved answers, and structured facts from `private/profiles/*.md`. It uses authorized work countries and sponsorship preferences for matching eligibility questions, and current country for matching country-wide remote roles. Answers for controls that need manual entry appear under **Select these answers in Chrome**. Use **Recheck readiness** after editing a profile. Past employment answers can be reused for the same employer. Privacy acknowledgments and data-retention consent are recorded per application.
- **Queue**: select Ready jobs and queue up to 1,000 per run (the backend rejects more). Ready means the discovered questions have answers. Jobs are prepared one at a time. Finished forms and handoffs stay open in Chrome while the queue advances. Progress persists in `data/funnel.json`.
- **Submitted** is set only when a confirmation is detected (a configured `successSelector` or a confirmation message). Prepared jobs stay in Needs Review until a confirmation is recorded; mark it submitted, or confirm it was not submitted before retrying. Failed jobs can be retried individually.

- **Auto collect**: `npm run collect -- <job-board-url> [max]` (or `POST /api/funnel/collect {url, maxJobs}`) opens the board in the Chrome session started with `npm run chrome`. It gathers the job links, opens each one to find the real application link (Greenhouse, Lever, Ashby, etc.), and imports them into the funnel with the usual link check and duplicate detection. The CLI prints a CSV you can import instead.

API: `GET /api/funnel`, `POST /api/funnel/preview|import|collect|jobs|review|run|retry|delete`, and `GET|PATCH|DELETE /api/funnel/jobs/:id` with `/review`, `/recheck`, `/stop`, `/answers` and `/resolve`. `GET /api` documents them.

## Verification and upstream

`npm test` also covers the task store, workstation API and job funnel (`funnel.test.mjs` uses a local fixture server and never contacts an employer, including 1,000 jobs queued and 1,001 rejected). In sandboxes without Chrome user namespaces run `CI_NO_SANDBOX=1 npm test`. It runs a local browser fixture covering profile fields, a résumé attachment, a stubbed draft, a sensitive question left for manual review, and submission confirmation. It uses no OpenAI key and sends no employer application.

The Greenhouse URL parser and sensitive-question classifier come from [Career Ops](https://github.com/career-ops-hq/career-ops). See [upstream sources and license](upstream/SOURCE.md).
