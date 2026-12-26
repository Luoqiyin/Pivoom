// Synthetic stand-in for core/entry.mts, written from the P0 interface notes. It proves the shell
// side only; it is not evidence about the real core. Works under child_process and utilityProcess.
// FAKE_CORE: crash | already_running | bad_challenge | mute | hang_drain
import http from 'node:http'
import { randomBytes } from 'node:crypto'

const mode = process.env.FAKE_CORE || ''
const port = process.parentPort
const send = (message) => (port ? port.postMessage(message) : process.send(message))
const listen = (fn) => (port ? port.on('message', (event) => fn(event.data)) : process.on('message', fn))
const token = () => randomBytes(24).toString('hex')

const challenge = token()
const instance_id = 'fake-' + randomBytes(4).toString('hex')
const read_token = token()
const write_token = token()
const messages = []
const streams = new Set()
let eventId = 0

const emit = (res, data) => res.write(`id: ${++eventId}\nevent: core\ndata: ${JSON.stringify({ instance_id, event_id: String(eventId), ...data })}\n\n`)

const server = http.createServer((req, res) => {
  const reply = (status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)) }
  if (req.headers.origin || req.headers.cookie) return reply(403, { error: 'forbidden' })
  if (req.headers['x-pivoom-instance'] !== instance_id) return reply(401, { error: 'wrong_instance' })
  const wanted = req.method === 'GET' ? read_token : write_token
  if (req.headers.authorization !== `Bearer ${wanted}`) return reply(403, { error: 'wrong_scope' })
  const path = req.url.replace('/api/v2', '')
  if (path === '/events') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    streams.add(res)
    res.on('close', () => streams.delete(res))
    res.write(': heartbeat\n\n')
    // Unknown fields and types must not reach the page.
    emit(res, { type: 'snapshot.reset', secret: 'must-not-pass' })
    emit(res, { type: 'debug.dump', secret: 'must-not-pass' })
    return
  }
  if (path === '/health') return reply(200, { instance_id, status: 'running', last_error: null, available_native_count: 0, unread_count: 0 })
  if (path === '/spaces' && req.method === 'GET') return reply(200, { spaces: [{ space_id: 'lobby', kind: 'lobby', title: '大厅', revision: 1 }], members: [] })
  if (path === '/spaces/lobby/snapshot') return reply(200, { space: { space_id: 'lobby' }, messages, tasks: [] })
  if (path === '/spaces/lobby/messages' && req.method === 'POST') {
    let raw = ''
    req.on('data', (chunk) => { raw += chunk })
    req.on('end', () => {
      const body = JSON.parse(raw)
      const message = { space_id: 'lobby', message_id: 'm' + messages.length, status: 'local_only', ...body }
      messages.push(message)
      reply(201, { message, deduplicated: false })
      for (const stream of streams) emit(stream, { type: 'space.changed', space_id: 'lobby', revision: messages.length + 1, reason: 'message' })
    })
    return
  }
  // Says back what it was asked, so the checks see what the shell really sends.
  if (path.startsWith('/spaces/lobby/snapshot?')) return reply(200, { asked: path })
  if (/^\/(search\?|storage|platforms|memories\?|workbench$|spaces\/room_1\/work$)/.test(path) || (['/settings', '/schedules'].includes(path) && req.method === 'GET')) return reply(200, { asked: path })
  if (path.startsWith('/desktop/members')) {
    let raw = ''
    req.on('data', (chunk) => { raw += chunk })
    req.on('end', () => reply(200, { asked: path, body: raw ? JSON.parse(raw) : null }))
    return
  }
  if (/^\/spaces\/[^/]+\/members\/[^/]+\/(?:session-assignment(?:\/cancel)?|session-pin-new)$/.test(path)) {
    if (req.method === 'GET') { reply(200, { asked: path }); return }
    let raw = ''
    req.on('data', (chunk) => { raw += chunk })
    req.on('end', () => reply(200, { asked: path, body: raw ? JSON.parse(raw) : null }))
    return
  }
  if (path.startsWith('/customization')) {
    if (req.method === 'GET') { reply(200, { asked: path }); return }
    let raw = ''
    req.on('data', (chunk) => { raw += chunk })
    req.on('end', () => reply(200, { asked: path, body: raw ? JSON.parse(raw) : null }))
    return
  }
  if (path === '/rooms' || path === '/settings' || path === '/schedules' || (path === '/board' && req.method === 'POST') || /^\/spaces\/room\/(\w+|messages\/m1\/withdraw)$/.test(path)) {
    let raw = ''
    req.on('data', (chunk) => { raw += chunk })
    req.on('end', () => reply(200, { asked: path, body: JSON.parse(raw) }))
    return
  }
  // A file comes as it is and goes back the same way.
  if (/^\/spaces\/lobby\/attachments/.test(path)) {
    if (req.method === 'GET') { res.writeHead(200, { 'Content-Type': 'image/png' }); return res.end(Buffer.from([0, 255, 10, 13])) }
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => reply(201, { asked: path, type: req.headers['content-type'], name: req.headers['x-attachment-name'], bytes: [...Buffer.concat(chunks)] }))
    return
  }
  if (path === '/spaces/elsewhere/snapshot') { res.writeHead(302, { Location: 'http://127.0.0.1:1/stolen' }); return res.end('{}') }
  return reply(404, { error: 'not_found' })
})

listen((message) => {
  if (message.type === 'init') {
    if (mode === 'already_running') { send({ type: 'error', code: 'already_running' }); return setTimeout(() => process.exit(1), 20) }
    if (message.challenge !== challenge) process.exit(1)
    server.listen(0, '127.0.0.1', () => {
      send({ type: 'ready', protocol: 1, challenge: mode === 'bad_challenge' ? 'x'.repeat(32) : challenge, instance_id, port: server.address().port, read_token, write_token })
      if (mode === 'crash') setTimeout(() => process.exit(3), 30)
    })
  }
  if (message.type === 'control') {
    if (message.action === 'resume') return // never answered
    const ok = message.action !== 'stop_checkpoint'
    send({ type: 'command.result', instance_id, command_id: message.command_id, ...(ok ? { ok, result: { state: 'stop_requested', secret: 'must-not-pass' } } : { ok, error: 'not_active' }) })
  if (message.action === 'amend') send({ type: 'permission.request', instance_id, challenge: 'c-1', attempt_id: message.attempt_id, member_id: 'mem_fake', space_id: 'lobby', binding_rev: 1, policy_rev: 1, tool: 'execute', title: message.text, impact: '-', command: 'printf synthetic', ...(message.text === 'more of the same' ? { can_allow_here: true, here_parts: [{ code: 'x', arg: 'printf' }] } : {}), secret: 'must-not-pass' })
  }
  if (message.type === 'permission.decide') send({ type: 'command.result', instance_id, command_id: message.command_id, ok: message.challenge === 'c-1' && message.attempt_id === 'a-1', result: { allow: message.allow, status: message.scope } })
  if (/^member\.|^folder\.|^room\.|^session\.|^customization\.|^memory\.|^work\.|^desktop\.|^usage\.|^place\.|^conversation\.|^(list|revoke)Allowed$/.test(message.type)) {
    const { type, instance_id: at, command_id, ...fields } = message
    send({ type: 'command.result', instance_id, command_id, ok: true, result: { state: type, member_id: 'mem_new', display_name: JSON.stringify(fields), sessions: [], session_ref: 'must-not-pass', ...(type === 'desktop.link' ? { enabled: fields.enabled, status: fields.enabled ? 'connected' : 'off', revision: fields.revision + 1 } : {}) } })
  }
  if (message.type === 'permission.mode') send({ type: 'command.result', instance_id, command_id: message.command_id, ok: true, result: { tier: message.tier } })
  if (message.type === 'ping' && mode !== 'mute') send({ type: 'pong', instance_id: message.instance_id })
  if (message.type === 'drain' && mode !== 'hang_drain') {
    for (const stream of streams) { emit(stream, { type: 'draining' }); stream.end() }
    send({ type: 'drained', instance_id })
    setTimeout(() => process.exit(0), 20)
  }
})
send({ type: 'hello', protocol: 1, challenge })
