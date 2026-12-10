# Signup, sign-in, email and browser workflow

Use a new copy of the acceptance record below for each application host. Fixture evidence establishes supported behavior; G2/G3 require separate live employer acceptance.

## Configure once

1. Open Funnel's **Data & API** account settings. Approve the exact application hostname for signup automation. T0 hosts remain read-only.
2. For Gmail, use **Connect Gmail with Google**. Enter the mailbox address and import the Google **desktop** OAuth client JSON used for PopCleanup, or enter the client ID and client secret locally. Choose **Sign in with Google** and approve the requested authorization. This tab returns to Funnel after read-only IMAP verification; refresh authorization is encrypted and survives restart. Do not send the JSON contents, client secret or tokens in chat. A failed, declined, expired or replaced sign-in keeps the prior connection. If Google later revokes authorization, reconnect.
3. Alternatively, configure the IMAP hostname, TLS port, full mailbox username and folder, with a provider app password or manually supplied OAuth access token in the write-only field. Gmail uses `imap.gmail.com`, port `993`, usually folder `INBOX`. Manual access tokens expire and do not include automatic refresh. Google sign-in configures these Gmail values automatically.
4. Add a sender rule for each application hostname, such as `careers.example.test = verify@example.test`. Use the actual sender for that employer. Enable **Retrieve matching verification codes**, save, then choose **Test saved mailbox connection**. This test proves connection and folder access, not that a future verification email will match. Google authorization alone does not enable code retrieval or signup.
5. Configure the applicant profile email to match the intended account recipient. A generated account keeps its registered username even if the profile later changes.

PopCleanup reference: [walkthrough](https://github.com/kedster/PopCleanup#walkthrough), [OAuth implementation](https://github.com/kedster/PopCleanup/blob/main/oauth.py), [IMAP implementation](https://github.com/kedster/PopCleanup/blob/main/mail_sync.py). Its Google authorization requests the mail scope and authenticates IMAP using XOAUTH2. Its sessions and refresh tokens live in the PopCleanup process; there is no existing Funnel integration or token-sharing API. Logging into Google in Chrome is a separate step from authorizing IMAP. PopCleanup's current source handles archive/receive and cleanup operations; an outbound-mail integration is not established by that source.

## Run one application

1. Start the search session. In Funnel, queue a job and choose **Drive** from that queued job. The workstation acquires the job claim and uses the dedicated Chrome profile, not the normal personal Chrome window.
2. Finish an existing employer sign-in in that application's Chrome tab when requested. For a recognized, approved signup form, automation prepares an encrypted temporary credential and records the possible attempt before entering fields. It does not decide consent or solve CAPTCHA.
3. Before requesting a verification code, automation records the mailbox UID boundary. It accepts only a fresh, unconsumed message matching the configured sender, recipient and application challenge. The receipt is consumed before code entry, including widgets that submit on their last digit.
4. After recognized verification/sign-in, the same tab must positively show an application form before capture and preparation resume. Passwords, codes and private auth pages stay out of screenshots, training, page copies and traces during the handoff.
5. Review unresolved fields. Mapped required failures stop basic preparation; Drive stops on unresolved required controls. Correct fields in the existing tab and choose **Continue** or **Resume**. A prepared application still needs operator submission.
6. Record the actual result and any password reset due. Use the job record's reset-completed action only after actually changing that temporary password.

## Recovery and browser cleanup

- **Already signed in:** return to the application in the original dedicated Chrome tab, then Continue. Signing into the normal Chrome window does not move that page into the workstation profile.
- **Login popup:** same-job application popups can be adopted. Unrelated postings or a lost original tab do not silently replace a task's application.
- **Missing original tab:** inspect the existing Chrome windows before retrying. A closed tab cannot be recovered merely from the fact that Google login succeeded. Do not repeatedly create sessions to search for it.
- **Wrong/old/ambiguous code, expired mailbox token or unsupported form:** retain the private handoff and use manual verification. Configuration changes revoke pending automation. A different application origin retires the previous credential binding and challenge.
- **Uncertain registration:** review its actual outcome; do not automatically resubmit signup. A reset reminder is not proof that registration succeeded.
- **Stop/Park/Needs Account/Needs Human/prepared:** the application may still need its signed-in tab. Keep it open until that work is resolved. Navigating back to Funnel does not stop a run.
- **Finished testing:** fixture teardown closes its own headless browser, local servers and temporary files. Never close the personal Chrome profile as test cleanup. After a real outcome has been recorded and the tab is no longer needed, close that application tab; retain any other active application tabs. Automatic closing of the shared dedicated Chrome window after a real outcome is not implemented.

## Reusable acceptance record

Date / build SHA:

Application host / job ID / task ID (no credential-bearing URL):

Approved tier and claim holder:

Mailbox provider / folder / configured sender rule (no password or token):

Account mode: existing login / supported signup / manual fallback:

Original tab continuity confirmed:

Challenge boundary recorded before request; one matching message; receipt consumed once:

Variations exercised: existing account; consent; CAPTCHA; unknown fields; new login popup; expired code; duplicate mail; mailbox unavailable; revocation; restart; lost original tab:

Required-field assertion and manual correction result:

Actual employer outcome / confirmation evidence / G2 or G3 record:

Temporary-password reset actually completed / reminder still due:

Browser tabs closed after completion; remaining active tabs and reason:

Unresolved issues / next action:

## Isolated verification

```powershell
node --test account-automation.test.mjs mailbox.test.mjs
node --test google-mail-oauth.test.mjs
node --test --test-name-pattern="manual-login task|mapped required fields|account creation pauses" tasks.test.mjs
npm test
```

These commands use fictional local forms and a local IMAP protocol fixture. They do not prove a real mailbox is configured or that an employer accepts the workflow.
