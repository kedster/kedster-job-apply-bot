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

For the Windows deployment on port 3002, run `./deploy/start-workstation.ps1`; add `-Restart` for an update. It verifies the app identity, waits for runner work and live extension claims, and restarts only this app. `-PlanOnly` previews the action. Logs stay in `data/`. `GET /api/health` reports the process, non-secret readiness and committed runtime SHA; uncommitted runtime changes leave that SHA unset. Register this app to start at user logon with `./deploy/install-startup-task.ps1`. The task uses the current user's session and preserves that user's Chrome profile and DPAPI vault access.

In the Funnel, **Import jobs** opens CSV, Kedster, and **Auto-import**. Auto-import can run a saved Kedster, Greenhouse, or job-board source once or on a schedule while the workstation and its search session are running. **Settings → Data & API** shows the local API and data paths and configures the Kedster endpoint and job-client token. The workstation design and Funnel integration requirements are in [WORKSTATION-SPEC.md](WORKSTATION-SPEC.md).

On Windows, opening an application task or review tab starts the installed Chrome with the existing dedicated profile at `data/chrome-cdp` if the browser is closed. Choose **Workstation Chrome profile** to open **You and Google** in that window. To use passwords saved to your Google Account, sign in to Chrome there with the same account. The workstation, discovery, and collector attach over CDP at `http://localhost:9222`. Closing the workstation disconnects it and leaves Chrome open.

After manual sign-in, keep the application tab open and choose **Continue in signed-in tab** in the job record. Review and Drive reuse that task's exact tab, including after an app restart. A matching application popup can become the task tab; unrelated popups are ignored. If the saved tab is missing or shows another posting, return to the intended application before continuing. Changing a task URL explicitly leaves the previous tab open and starts a new binding.

Successful discovery saves an immutable posting-text artifact with its source URL, capture time and partial-content flag. Open **Saved posting text** in the job record to read it. Rechecking unchanged content reuses the latest artifact; changed text creates the next version. URL edits clear the current pointer and retain historical files in the contract store.

Generated question-answer drafts are saved separately in the job's `drafts` records with the provider-reported model, requested model alias, source, selected résumé and generation time. A provider that omits its model is recorded as unknown. Generation does not approve or apply an answer; review it before saving. A changed posting or résumé selection invalidates an in-flight draft. Model provenance for generated attachment files remains open.

The queue prepares one application at a time. After preparation, the Chrome tab stays open and the queue advances. Use **Open prepared form** in the task list to return to that tab. Submit on the employer page. The workstation records a visible confirmation when it recognizes it, and the funnel supports manual confirmation if the employer uses a different message.

For an unrecognized employer receipt, open the stopped job's record and choose **Mark submitted**. Enter the confirmation note and optional receipt URL, attest that you checked that employer outcome, and save. **Download confirmation record** exports its audit JSON for reuse. The acknowledgement updates local records and never submits the employer form again. Repeated acknowledgements preserve the first timestamp; retry and reversal remain blocked after Submitted. The [G3 acceptance template](docs/templates/G3-acceptance-record.md) separates live evidence from the [automated variation checks](docs/verification/2026-12-08-g3-readiness.md). Run those checks with `npm run test:g3`; they also run in `npm test`, whose browser workers and test waits are bounded.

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

Call `acquire(jobId, chromeTabId)` for a queued job and its live application tab. The existing client can use `acquireForUrl(url, chromeTabId)` to resolve an already queued Funnel record; this lookup never creates a job. It returns a lease bound to the stable job ID, CDP target, extension, and Chrome tab. Renewal and release require that original binding and token. `release(lease, {review:'prepared'|'interrupted'})` records an operator-review handoff; ordinary rechecks and edits preserve its outcome-resolution action. Release remains available after the search session ends.

`extension-runtime.mjs` supplies the installed client's lifecycle: 30-second renewal, an absolute deadline, and a writer permit in the extension's isolated world. Every migrated field write checks that permit. If cancellation cannot be verified, the lease remains held until expiry. Successful fills and interruptions return the linked job to operator review. The extension cannot submit an application.

Run `node deploy/migrate-extension.mjs --source <extension-folder>` for a dry run; add `--apply` to migrate the existing client. It backs up and hashes the five named affected files, syntax-checks staged modules, preserves unrelated edits and refuses unknown client layouts. It changes the claim function, the two field-writer guards and their popup arguments, adds the runtime/adapter, and enables the Chrome debugger permission for target-ID lookup. Re-run the migration after updating the client's upstream files.

For first-time installation in the dedicated Chrome, use `npm run chrome -- -DeployExtensions`. This one-time launch option enables extension deployment through CDP; normal launches omit it. Configure the pinned extension ID and separate credential in `.env`, restart the app, then run `node deploy/verify-shared-extension.mjs --source <extension-folder> --pair`. Verification uses temporary local records, checks both writer acquisition orders in the real dedicated Chrome, verifies production authentication without adding an employer job, and saves the connection in the extension's own storage. Keep application work in this Chrome profile so its tabs resolve against the workstation's CDP browser.

The deployed client at `D:/CoverLetterAI/extension` passed this verification on December 8, 2026; **G1 is closed for the dedicated workstation profile**. `npm run test:contract` covers the shared tools, native lifecycle and migration. `npm run test:integration:shared` uses `KEDSTER_MCP_CHECKOUT` and `COVERLETTER_EXTENSION_SOURCE` to verify the actual client and popup against temporary MCP/workstation stores, including renewal-loss cancellation and expired/foreign permits. G2 and G3 still require real operator login/verification/submission and outcome acceptance; local fixtures do not close those gates.

### Import browser bookmarks from Kedster

Set `JOB_APPLY_MCP_URL` in `.env` to the KedsterMCP endpoint, usually `http://127.0.0.1:3001/mcp`. Set `JOB_APPLY_MCP_TOKEN` to a job-client token. The read-only advanced token works for imports when configured in KedsterMCP. Restart the workstation, bookmark a posting in the Kedster Job Apply popup, then choose **Import from Kedster** in the Job Funnel.

Kedster supplies up to 100 recent jobs. The workstation adds captured jobs to **Imported** for review, preserving their Kedster IDs so repeated imports skip them. Run validation before preparing a form. Workstation preparation and submission tracking still use the local task store.

To rerun the native Chrome handoff check, set `KEDSTER_MCP_CHECKOUT` to a KedsterMCP checkout with its dependencies installed and run `npm run test:integration:kedster`. It loads the popup modules in a temporary Chrome extension and uses temporary MCP and workstation stores.

For an approved HTTP or HTTPS proxy, start the dedicated Chrome with `npm run chrome -- -ProxyServer http://proxy.example:8080` or set `JOB_APPLY_CHROME_PROXY` in the launching PowerShell session. The proxy applies to the entire dedicated Chrome session. Restart that Chrome window to change the setting.

Nikki (Garage Pi) has a Tinyproxy listener on the Pi's `127.0.0.1:8888`. Use an authenticated SSH local forward rather than addressing that loopback listener directly from Windows. The [Nikki proxy workflow](docs/templates/nikki-proxy-workflow.md) records the tunnel, verification and separate discovery/Chrome configuration.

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

### Local recovery snapshots

`./deploy/start-workstation.ps1 -Port 3002 -Restart` waits for runner work and extension claims, stops only this app, creates and verifies an encrypted snapshot, and starts the app again. A failed backup is reported after the app is restarted. The default destination is `data/backups`; retention keeps seven verified archives **per source checkout** and preserves unrelated or unreadable files.

Snapshots include the configured profile, its declared résumé/source files and sibling private applicant facts, app stores and attachment blobs, jobs, `.env`, and traces. Declared attachments must exist inside the project; unsupported external paths fail rather than silently producing an incomplete backup. Chrome's running `data/chrome-cdp` profile, integration/test/cache trees, older backups and logs are excluded. Chrome sign-in remains in the existing dedicated profile. Archive contents and their manifest are encrypted with AES-GCM; the key uses Windows CurrentUser DPAPI. Recovery requires the same Windows account's DPAPI keys. An optional destination on another disk protects the archive from a failure of the app's disk, provided those account keys are also recoverable.

Verify or restore without touching live stores:

```powershell
node deploy/backup-workstation.mjs verify --archive "C:\path\backup.funnelbak"
node deploy/backup-workstation.mjs restore --archive "C:\path\backup.funnelbak" --target "C:\path\new-recovery-directory"
```

The target's parent must exist; the target itself must not exist. Restore checks paths, authentication and every file hash before publishing the complete directory. It rejects junctions/symlinks and cleans staging after an ordinary error or cancellation. If Windows or the process is killed during restoration, an unpublished `.restore-*` staging directory may remain in that parent; the intended destination stays uncommitted and a fresh restore can be attempted. Restore contains data/configuration, not source code or dependencies. Keep the original installation paths, or review any absolute paths in the recovered profile and `.env` before starting a recovered installation.

For a custom archive destination, stop the app first and use `node --env-file-if-exists=.env deploy/backup-workstation.mjs create --project . --port 3002 --destination "D:\FunnelBackups" --keep 7`. The actual port is required (or supplied by `PORT`); the command refuses an active TCP listener and reserves the port during snapshotting. Only snapshots up to 256 MiB of source data and 50,000 files are supported. Errors name the unsupported condition and do not count as a successful backup. `node --test backup.test.mjs deployment.test.mjs` runs isolated recovery and restart checks; Windows-only cases skip elsewhere.

### Account handoff and generation history

Account gates carry `Needs Account` in the existing human-input group. Fix opens the same session; Resume calls the server's live gate check after account creation/verification, and Park keeps the tab while requiring outcome review. Interrupted or uncertain signup attempts require outcome review before another registration.

**Data & API** includes account automation and a TLS-only, read-only IMAP connection. Enable only the application hosts you approve, and configure sender rules for each host. Mailbox passwords and OAuth access tokens are write-only and encrypted with Windows DPAPI; the connection test uses saved settings. Temporary generated account passwords have an explicit copy action on the job record, a reset reminder after a possible attempt, and an attested reset action that removes the temporary credential. CAPTCHA, consent choices and unsupported forms remain manual. Employer application submission remains operator-controlled.

Follow the [signup, sign-in, email and browser workflow](docs/templates/signup-mail-acceptance.md) for configuration, same-tab recovery, variations and reusable acceptance notes. For Gmail, choose **Connect Gmail with Google** in Data & API, import a Google desktop client JSON file (including the desktop client used by PopCleanup) or enter its client ID/secret, then choose **Sign in with Google**. The same tab returns to Funnel after authorization and read-only mailbox verification. Refresh credentials are encrypted locally and renewed automatically. Sender rules, retrieval enablement and signup approval remain separate settings. App passwords and manually supplied access tokens are also supported; a manually supplied access token needs replacement when it expires. A Chrome sign-in or a connection in PopCleanup does not automatically authorize Funnel. No real mailbox connection or employer pilot is claimed by the isolated fixtures.

Generated question drafts now retain a downloadable text artifact with the provider-reported model, requested alias and generation time. Job records show these under **Saved answer drafts**. Uploaded files retain null generation metadata; reuse keeps the original provenance. Shared `job.get`, `job.list`, `job.update` and `job.state` expose `submitted_at` from the Funnel's immutable `submittedAt`, with no client timestamp writes.

`npm test` also covers the task store, workstation API and job funnel (`funnel.test.mjs` uses a local fixture server and never contacts an employer, including 1,000 jobs queued and 1,001 rejected). In sandboxes without Chrome user namespaces run `CI_NO_SANDBOX=1 npm test`. It runs a local browser fixture covering profile fields, a résumé attachment, a stubbed draft, a sensitive question left for manual review, and submission confirmation. It uses no OpenAI key and sends no employer application.

The Greenhouse URL parser and sensitive-question classifier come from [Career Ops](https://github.com/career-ops-hq/career-ops). See [upstream sources and license](upstream/SOURCE.md).

### Managed cover-letter extension

The Workstation owns the job-only browser package. Build it from an authorized
local CoverLetterAI extension so the older backend, history, social tools and
private settings are not imported or modified:

```text
node deploy/managed-coverletter.mjs stage data/coverletter-managed <local-extension-directory>
node deploy/managed-coverletter.mjs check data/coverletter-managed
```

Set `COVERLETTER_MANAGED_PATH` to the absolute managed directory in the local
Workstation deployment. The server then checks the bundle at startup and every
30 seconds, rebuilding missing bundled files from the approved local snapshot
only. Edited files and damaged baselines require review; no browser, account,
draft state or application is changed by recovery. The lease-owning browser
writer still fails closed when it cannot reach its claim gateway. Never expose
the managed directory or commit it to a public repository.

`GET /api/health` exposes a sanitized `coverLetter` state and timestamps for
the KedsterMCP app status display. This observes files, not Chrome loading,
pairing, or model availability. A newly loaded extension has its own Chrome
identity and local storage: use the dedicated test profile to measure the
new ID, configure the matching claim gateway and re-pair with locally managed
credentials before cutover. Do not enable a second writer on a live application.
Keep the old profile/state available for rollback and the original extension
available for non-job functions. Validate the test profile with:

```text
node integration/managed-coverletter.mjs
```

The smoke test reads `COVERLETTER_EXTENSION_SOURCE` and uses only a loopback
fixture. It never opens an employer site or submits an application.
