/** Parse a Greenhouse job-board URL → {token, jobId}, else null. */
export function parseGreenhouse(url) {
  try {
    const u = new URL(url);
    if (!/(^|\.)greenhouse\.io$/i.test(u.hostname)) return null;
    // .../{token}/jobs/{id}  (job-boards.greenhouse.io or boards.greenhouse.io)
    const m = u.pathname.match(/\/([^/]+)\/jobs\/(\d+)/);
    if (m) return { token: m[1], jobId: m[2] };
    // embed form: boards.greenhouse.io/embed/job_app?for={token}&token={id}
    const forToken = u.searchParams.get("for");
    const jobId = u.searchParams.get("token");
    if (forToken && jobId) return { token: forToken, jobId };
    return null;
  } catch {
    return null;
  }
}

export const greenhouseFields = [
  { selector: '#first_name', profileKey: 'firstName' },
  { selector: '#last_name', profileKey: 'lastName' },
  { selector: '#email', profileKey: 'email' },
  { selector: '#phone', profileKey: 'phone' },
  { selector: 'input[type=file][id=resume]', profileKey: 'resume', kind: 'file' }
].map((field) => ({ ...field, optional: true }))
