import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import nodeTest from 'node:test'
import { ImapFlow } from 'imapflow'
import { Mailbox } from './mailbox.mjs'
import { startImapFixture, verificationMessage } from './integration/fixtures/imap-server.mjs'

const test = (name, run) => nodeTest(name, { skip: process.platform !== 'win32' }, run)
const configuration = { signup: { enabled: true, hosts: ['jobs.employer.test'] },
  mail: { enabled: true, host: 'imap.example.test', port: 993, username: 'fictional@example.test', password: 'SYNTHETIC_APP_PASSWORD', folder: 'INBOX', rules: { 'jobs.employer.test': ['confirm@employer.test'] } } }

async function fixture(t, messages, serverOptions = {}) {
  const root = await mkdtemp(join(tmpdir(), 'mailbox-'))
  const server = await startImapFixture({ messages: [], ...serverOptions })
  t.after(async () => { await server.close(); await rm(root, { recursive: true, force: true }) })
  const file = join(root, 'account-settings.json')
  const clientFactory = options => {
    assert.equal(options.secure, true)
    assert.equal(options.tls.rejectUnauthorized, true)
    assert.equal(options.logger, false)
    return new ImapFlow({ ...options, host: '127.0.0.1', port: server.port, secure: false, doSTARTTLS: false, auth: { ...options.auth, loginMethod: 'LOGIN' } })
  }
  const mailbox = new Mailbox({ file, clientFactory })
  await mailbox.load(); await mailbox.update(configuration)
  const lookup = { host: 'jobs.employer.test', recipient: 'fictional@example.test' }
  lookup.cursor = serverOptions.rejectLogin ? { schema: 1, ...lookup, uidNext: 1, uidValidity: '987', revision: mailbox.revision, at: Date.now() } : await mailbox.beginChallenge(lookup)
  lookup.since = lookup.cursor.at
  server.messages.push(...messages.map(message => ({ ...message, receivedAt: Date.now() - new Date(message.receivedAt).getTime() < 60_000 ? new Date() : message.receivedAt })))
  server.commands.length = 0
  return { mailbox, file, server, clientFactory, lookup }
}

test('mail settings encrypt credentials, stay write-only and bind them to the configured account', async t => {
  const { mailbox, file } = await fixture(t, [])
  assert.equal(JSON.stringify(mailbox.status()).includes('SYNTHETIC_APP_PASSWORD'), false)
  assert.equal(mailbox.status().mail.credentialSet, true)
  assert.equal((await readFile(file, 'utf8')).includes('SYNTHETIC_APP_PASSWORD'), false)
  const reopened = new Mailbox({ file }); await reopened.load()
  assert.equal(reopened.status().mail.credentialSet, true)
  await assert.rejects(mailbox.update({ mail: { username: 'changed@example.test' } }), /credential|password/i)
  await assert.rejects(mailbox.update({ mail: { secure: false } }), /TLS|setting|field/i)
  assert.equal(mailbox.status().mail.username, 'fictional@example.test')
})

test('real IMAP code lookup is read-only, MIME-aware and consumed messages cannot be reused', async t => {
  const { mailbox, server, lookup, file, clientFactory } = await fixture(t, [verificationMessage({ base64: true })])
  const candidate = await mailbox.findCode(lookup)
  assert.equal(candidate.code, '482619')
  await mailbox.consume(candidate, { taskId: 'fixture-task', origin: 'https://jobs.employer.test' })
  assert.equal(await mailbox.findCode(lookup), null)
  const reopened = new Mailbox({ file, clientFactory }); await reopened.load()
  assert.equal(await reopened.findCode(lookup), null)
  assert.equal(server.commands.includes('EXAMINE'), true)
  assert.equal(server.commands.some(command => ['SELECT', 'STORE', 'APPEND', 'EXPUNGE', 'UID STORE'].includes(command)), false)
  const stored = await readFile(file, 'utf8')
  assert.equal(stored.includes('482619'), false)
  assert.equal(stored.includes('Your verification code'), false)
})

test('sender, recipient, host, age and ambiguous-code boundaries reject unrelated mail', async t => {
  const messages = [
    verificationMessage({ uid: 1, sender: 'attacker@employer.test.evil.test' }),
    verificationMessage({ uid: 2, recipient: 'someone-else@example.test' }),
    verificationMessage({ uid: 3, receivedAt: new Date(Date.now() - 30 * 60_000) }),
    verificationMessage({ uid: 4, body: 'Verification code: 123456. Security code: 654321.' })
  ]
  const { mailbox, server, lookup } = await fixture(t, messages)
  await assert.rejects(mailbox.findCode(lookup), /ambiguous|multiple/i)
  await assert.rejects(mailbox.findCode({ ...lookup, host: 'other.employer.test' }), /sender rule|host/i)
  server.messages.splice(0, server.messages.length, verificationMessage({ uid: 5 }), verificationMessage({ uid: 6, code: '129486' }))
  await assert.rejects(mailbox.findCode(lookup), /ambiguous|multiple/i)
})

test('IMAP authentication failures are generic and cancellation closes a waiting connection', async t => {
  const failed = await fixture(t, [], { rejectLogin: true })
  await assert.rejects(failed.mailbox.findCode(failed.lookup), error => {
    assert.match(error.message, /mailbox|IMAP/i)
    assert.equal(error.message.includes('SYNTHETIC_APP_PASSWORD'), false)
    return true
  })
  const stalled = await fixture(t, [], { stallSearch: true })
  const controller = new AbortController()
  const pending = stalled.mailbox.findCode({ ...stalled.lookup, signal: controller.signal })
  setTimeout(() => controller.abort(), 200)
  await assert.rejects(pending, { name: 'AbortError' })
})

test('code receipts become stale when configuration changes and malformed patches never replace settings', async t => {
  const { mailbox, lookup } = await fixture(t, [verificationMessage()])
  const candidate = await mailbox.findCode(lookup)
  await mailbox.update({ mail: { rules: { 'jobs.employer.test': ['different@employer.test'] } } })
  await assert.rejects(mailbox.consume(candidate, { taskId: 'fixture-task', origin: 'https://jobs.employer.test' }), /changed|stale/i)
  await assert.rejects(mailbox.update({ signup: { enabled: true, hosts: ['https://untrusted.test/path'] } }), /host/i)
  assert.deepEqual(mailbox.status().signup.hosts, ['jobs.employer.test'])
})

test('persisted malformed settings cannot authorize substring hosts or expose plaintext credential fields', async t => {
  const { file } = await fixture(t, [])
  const original = JSON.parse(await readFile(file, 'utf8'))
  for (const mutate of [data => { data.signup.hosts = 'jobs.employer.test' }, data => { data.mail.password = 'NEVER_ECHO_THIS_SECRET' }]) {
    const changed = structuredClone(original); mutate(changed)
    await writeFile(file, JSON.stringify(changed))
    const mailbox = new Mailbox({ file })
    await assert.rejects(mailbox.load(), /settings|schema|field|host/i)
    assert.equal(JSON.stringify(mailbox.status()).includes('NEVER_ECHO_THIS_SECRET'), false)
  }
})

test('mailbox revocation during credential decryption prevents authentication', async t => {
  const { mailbox, lookup, server } = await fixture(t, [verificationMessage()])
  const pending = mailbox.findCode(lookup)
  const rejected = assert.rejects(pending, /changed|stale|revoked/i)
  await mailbox.update({ mail: { enabled: false, clearCredential: true } })
  await rejected
  assert.equal(server.commands.includes('LOGIN'), false)
})

test('overflow or an eligible ambiguous message prevents selecting a different singleton code', async t => {
  const { mailbox, lookup, server } = await fixture(t, [verificationMessage(), verificationMessage({ uid: 2, body: 'Verification code: 123456. Security code: 654321.' })])
  await assert.rejects(mailbox.findCode(lookup), /ambiguous|multiple/i)
  server.messages.splice(0, server.messages.length, ...Array.from({ length: 21 }, (_, index) => verificationMessage({ uid: index + 1 })))
  await assert.rejects(mailbox.findCode(lookup), /many|limit|incomplete|overflow/i)
})

test('a request checkpoint excludes preexisting recent codes and rejects a replaced mailbox generation', async t => {
  const { mailbox, lookup, server } = await fixture(t, [verificationMessage({ uid: 1 })])
  const cursor = await mailbox.beginChallenge(lookup)
  server.messages.push(verificationMessage({ uid: 2, code: '654321' }))
  const candidate = await mailbox.findCode({ ...lookup, cursor })
  assert.equal(candidate.code, '654321')
  await assert.rejects(mailbox.findCode({ ...lookup, cursor: { ...cursor, uidValidity: 'different-generation' } }), /mailbox|generation|challenge/i)
})

test('serialized origin-bound OTP headers match the application origin', async t => {
  const { mailbox, lookup } = await fixture(t, [verificationMessage({ otpOrigin: 'https://jobs.employer.test', body: 'Use the code supplied in the OTP header.' })])
  const candidate = await mailbox.findCode({ ...lookup, origin: 'https://jobs.employer.test' })
  assert.equal(candidate?.code, '482619')
})
