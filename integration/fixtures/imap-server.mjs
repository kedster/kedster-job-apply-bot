import { createServer } from 'node:net'
import { once } from 'node:events'

export function verificationMessage({ uid = 1, code = '482619', recipient = 'fictional@example.test', sender = 'confirm@employer.test', receivedAt = new Date(), body, subject = 'Your verification code', base64 = false, otpOrigin } = {}) {
  const text = body ?? `Your verification code is ${code}.`
  const source = Buffer.from(`From: ${sender}\r\nTo: ${recipient}\r\nSubject: ${subject}\r\n${otpOrigin ? `OTP-Token: "${code}"; origin="${otpOrigin}"\r\n` : ''}MIME-Version: 1.0\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: ${base64 ? 'base64' : '8bit'}\r\n\r\n${base64 ? Buffer.from(text).toString('base64') : text}\r\n`)
  return { uid, source, receivedAt }
}

export async function startImapFixture({ messages = [], stallSearch = false, rejectLogin = false, expectedUser = 'fictional@example.test', expectedPassword = 'SYNTHETIC_APP_PASSWORD', expectedAccessToken } = {}) {
  const commands = [], sockets = new Set()
  const server = createServer(socket => {
    sockets.add(socket); socket.on('close', () => sockets.delete(socket)); socket.on('error', () => {})
    const capabilities = 'IMAP4rev1' + (expectedAccessToken ? ' AUTH=XOAUTH2 SASL-IR' : '')
    socket.write(`* OK [CAPABILITY ${capabilities}] Fictional IMAP ready\r\n`)
    let buffer = ''
    socket.on('data', chunk => {
      buffer += chunk.toString('utf8')
      while (buffer.includes('\r\n')) {
        const end = buffer.indexOf('\r\n'), line = buffer.slice(0, end)
        buffer = buffer.slice(end + 2)
        const match = line.match(/^(\S+)\s+(\S+)\s*(.*)$/)
        if (!match) continue
        const [, tag, verb, rest] = match
        const command = verb.toUpperCase()
        commands.push(command === 'UID' ? 'UID ' + rest.split(' ')[0].toUpperCase() : command)
        const done = text => socket.write(`${tag} OK ${text}\r\n`)
        if (command === 'CAPABILITY') { socket.write(`* CAPABILITY ${capabilities}\r\n`); done('capability') }
        else if (command === 'AUTHENTICATE' && expectedAccessToken) {
          const [mechanism, encoded] = rest.split(' ')
          const value = Buffer.from(encoded ?? '', 'base64').toString('utf8')
          if (rejectLogin || mechanism !== 'XOAUTH2' || value !== `user=${expectedUser}\x01auth=Bearer ${expectedAccessToken}\x01\x01`) socket.write(`${tag} NO [AUTHENTICATIONFAILED] rejected\r\n`)
          else done('authenticated')
        }
        else if (command === 'LOGIN') {
          const parts = [...rest.matchAll(/"((?:\\.|[^"])*)"|([^\s]+)/g)].map(match => match[1] === undefined ? match[2] : match[1].replace(/\\(.)/g, '$1'))
          if (rejectLogin || parts[0] !== expectedUser || parts[1] !== expectedPassword) socket.write(`${tag} NO [AUTHENTICATIONFAILED] rejected\r\n`)
          else done('authenticated')
        }
        else if (command === 'LIST' || command === 'LSUB') { socket.write('* LIST (\\HasNoChildren) "/" "INBOX"\r\n'); done('listed') }
        else if (command === 'EXAMINE' || command === 'SELECT') {
          socket.write(`* FLAGS (\\Seen)\r\n* ${messages.length} EXISTS\r\n* OK [UIDVALIDITY 987] stable fixture mailbox\r\n* OK [UIDNEXT ${Math.max(0, ...messages.map(message => message.uid)) + 1}] next\r\n`)
          done('[READ-ONLY] opened')
        } else if (command === 'UID' && rest.toUpperCase().startsWith('SEARCH')) {
          if (!stallSearch) { socket.write('* SEARCH' + (messages.length ? ' ' + messages.map(message => message.uid).join(' ') : '') + '\r\n'); done('searched') }
        } else if (command === 'UID' && rest.toUpperCase().startsWith('FETCH')) {
          const range = rest.split(' ')[1]
          for (const [index, message] of messages.entries()) {
            if (!range.split(',').some(part => {
              if (!part.includes(':')) return Number(part) === message.uid
              const [low, high] = part.split(':').map(value => value === '*' ? Infinity : Number(value))
              return message.uid >= low && message.uid <= high
            })) continue
            const date = new Date(message.receivedAt).toUTCString().replace(/^[^,]+, /, '').replace(/ (\w+) /, '-$1-').replace(' GMT', ' +0000')
            socket.write(`* ${index + 1} FETCH (UID ${message.uid} INTERNALDATE "${date}" RFC822.SIZE ${message.source.length} BODY[] {${message.source.length}}\r\n`)
            socket.write(message.source); socket.write(')\r\n')
          }
          done('fetched')
        } else if (command === 'LOGOUT') { socket.write('* BYE logging out\r\n'); done('logout'); socket.end() }
        else if (command === 'NOOP' || command === 'CLOSE' || command === 'UNSELECT') done('ok')
        else socket.write(`${tag} BAD Unsupported fixture command\r\n`)
      }
    })
  })
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  return { port: server.address().port, messages, commands,
    close: async () => { for (const socket of sockets) socket.destroy(); await new Promise(done => server.close(done)) } }
}
