// Owns the local core process: handshake, liveness, bounded restarts, drain, and a fixed set of
// proxied calls. Runs in the main process and has no Electron import, so plain Node can test it.
// Tokens stay in private fields: never log this object, a raw message or a raw error.
'use strict'

const { EventEmitter } = require('node:events')
const http = require('node:http')

const PROTOCOL = 1
const PREFIX = '/api/v2'
const MAX_BODY = 16 * 1024 * 1024
const DEFAULTS = {
  startTimeout: 30000,
  pingEvery: 10000,
  pongTimeout: 35000,
  drainTimeout: 10000,
  requestTimeout: 15000,
  eventRetry: 1000,
  eventIdle: 90000,
  restartWindow: 60000,
  restartDelays: [500, 2000, 5000],
}
// Restarting cannot fix these.
const FATAL = new Set(['already_running', 'bad_handshake', 'migration_failed', 'entry_missing'])
const CODE = /^[a-z][a-z0-9_]{0,63}$/
const ID = /^[A-Za-z0-9_-]{1,100}$/
// Space and member ids are opaque to the shell; they only have to be safe as one path segment.
const OPAQUE = /^[A-Za-z0-9_.:@-]{1,200}$/

class BadInput extends Error {}

function check(ok, field) {
  if (!ok) throw new BadInput(field)
}

function opaque(value, field) {
  check(typeof value === 'string' && OPAQUE.test(value) && value !== '.' && value !== '..', field)
  return value
}

function text(value, max, field) {
  check(typeof value === 'string', field)
  const trimmed = value.trim()
  check(trimmed.length > 0 && trimmed.length <= max, field)
  return trimmed
}

function requestId(value) {
  check(typeof value === 'string' && ID.test(value), 'client_request_id')
  return value
}

// The whole surface the page can reach. Each builder copies known fields only.
const CALLS = {
  health: () => ({ method: 'GET', path: '/health' }),
  listSpaces: () => ({ method: 'GET', path: '/spaces' }),
  snapshot: (input) => ({ method: 'GET', path: `/spaces/${encodeURIComponent(opaque(input.space_id, 'space_id'))}/snapshot` }),
  openDirect: (input) => ({ method: 'POST', path: '/spaces', body: { peer_id: opaque(input.peer_id, 'peer_id') } }),
  // Saves on this computer only. The core dispatches nothing for it, and the UI must say so.
  saveLocalMessage: (input) => {
    const body = { client_request_id: requestId(input.client_request_id), body: text(input.body, 4000, 'body'), local_only: true }
    if (input.reply_to_message_id != null) body.reply_to_message_id = opaque(input.reply_to_message_id, 'reply_to_message_id')
    if (input.mentioned_member_ids != null) {
      check(Array.isArray(input.mentioned_member_ids) && input.mentioned_member_ids.length <= 100, 'mentioned_member_ids')
      body.mentioned_member_ids = input.mentioned_member_ids.map((id) => opaque(id, 'mentioned_member_ids'))
    }
    return { method: 'POST', path: `/spaces/${encodeURIComponent(opaque(input.space_id, 'space_id'))}/messages`, body }
  },
  registerTask: (input) => ({
    method: 'POST',
    path: `/spaces/${encodeURIComponent(opaque(input.space_id, 'space_id'))}/tasks`,
    body: { client_request_id: requestId(input.client_request_id), title: text(input.title, 200, 'title') },
  }),
}

const pick = (source, keys) => Object.fromEntries(keys.filter((key) => source[key] !== undefined).map((key) => [key, source[key]]))

// Events are trimmed to known types and fields before they reach the page.
function trimEvent(data) {
  const base = pick(data, ['type', 'instance_id', 'event_id'])
  if (data.type === 'snapshot.reset' || data.type === 'draining') return base
  if (data.type === 'space.changed') return { ...base, ...pick(data, ['space_id', 'revision', 'reason']) }
  if (data.type === 'health.changed' && data.health && typeof data.health === 'object') {
    return { ...base, health: pick(data.health, ['instance_id', 'status', 'last_error', 'available_native_count', 'unread_count']) }
  }
  return null
}

// spawn() returns { send(message), onMessage(fn), onExit(fn), kill() } for a child this host owns.
class CoreHost extends EventEmitter {
  #session = null
  #generation = 0
  #restarts = []
  #state = { status: 'connecting', error: null }
  #draining = null
  #options

  constructor({ spawn, dataDir, legacyPath, ...options }) {
    super()
    this.#options = { ...DEFAULTS, ...options, spawn, dataDir, legacyPath }
  }

  get state() {
    return { ...this.#state }
  }

  #setState(status, error = null) {
    this.#state = { status, error }
    this.emit('state', this.state)
  }

  start() {
    if (this.#session || this.#draining) return
    const o = this.#options
    const session = { generation: ++this.#generation, child: null, ready: false, error: null, timers: new Set(), events: null }
    this.#session = session
    this.#setState('connecting')
    try {
      session.child = o.spawn()
    } catch (error) {
      this.#ended(session, CODE.test(error && error.code) ? error.code : 'startup_failed')
      return
    }
    session.startTimer = setTimeout(() => this.#abort(session, 'start_timeout'), o.startTimeout)
    session.child.onMessage((message) => this.#message(session, message))
    session.child.onExit(() => this.#ended(session, session.error || 'core_exited'))
  }

  // Ends only the child this host created; the exit event then decides whether to restart.
  #abort(session, code) {
    session.error ||= code
    session.child.kill()
  }

  #message(session, message) {
    if (session !== this.#session || !message || typeof message !== 'object') return
    const o = this.#options
    if (message.type === 'error') {
      session.error = CODE.test(message.code) ? message.code : 'startup_failed'
    } else if (message.type === 'hello' && !session.challenge) {
      if (message.protocol !== PROTOCOL || typeof message.challenge !== 'string' || message.challenge.length < 16) return this.#abort(session, 'bad_handshake')
      session.challenge = message.challenge
      const init = { type: 'init', protocol: PROTOCOL, challenge: message.challenge, data_dir: o.dataDir }
      if (o.legacyPath) init.legacy_path = o.legacyPath
      session.child.send(init)
    } else if (message.type === 'ready' && !session.ready) {
      const valid = message.protocol === PROTOCOL && session.challenge && message.challenge === session.challenge &&
        typeof message.instance_id === 'string' && message.instance_id &&
        Number.isInteger(message.port) && message.port > 0 && message.port < 65536 &&
        [message.read_token, message.write_token].every((token) => typeof token === 'string' && token.length >= 16)
      if (!valid) return this.#abort(session, 'bad_handshake')
      clearTimeout(session.startTimer)
      Object.assign(session, { ready: true, instance: message.instance_id, port: message.port, read: message.read_token, write: message.write_token })
      this.#keepAlive(session)
      this.#setState('ready')
      this.#subscribe(session)
    } else if (message.type === 'pong' && message.instance_id === session.instance) {
      session.lastPong = Date.now()
    }
  }

  #keepAlive(session) {
    const o = this.#options
    const ping = () => session.child.send({ type: 'ping', instance_id: session.instance })
    session.lastPong = Date.now()
    let lastTick = Date.now()
    ping()
    session.pingTimer = setInterval(() => {
      const now = Date.now()
      // The computer slept: neither side could run, so give the core a fresh chance to answer.
      if (now - lastTick > o.pingEvery * 2.5) session.lastPong = now
      lastTick = now
      if (now - session.lastPong > o.pongTimeout) return this.#abort(session, 'core_unresponsive')
      ping()
    }, o.pingEvery)
  }

  #ended(session, code) {
    if (session !== this.#session) return
    clearTimeout(session.startTimer)
    clearInterval(session.pingTimer)
    clearTimeout(session.eventTimer)
    if (session.events) session.events.destroy()
    session.read = session.write = null
    this.#session = null
    if (this.#draining) return this.#setState('stopped')
    const o = this.#options
    const now = Date.now()
    this.#restarts = this.#restarts.filter((at) => now - at < o.restartWindow)
    if (FATAL.has(code) || this.#restarts.length >= o.restartDelays.length) return this.#setState('stopped', code)
    const delay = o.restartDelays[this.#restarts.length]
    this.#restarts.push(now)
    this.#setState('connecting', code)
    this.restartTimer = setTimeout(() => this.start(), delay)
  }

  // Manual retry from the stopped state (tray or settings); clears the restart budget.
  retry() {
    if (this.#state.status !== 'stopped' || this.#draining) return
    this.#restarts = []
    this.start()
  }

  // Clean exit: ask the core to finish, wait for its exit, and only then end our own child.
  drain() {
    this.#draining ||= new Promise((resolve) => {
      clearTimeout(this.restartTimer)
      const session = this.#session
      if (!session) return resolve({ clean: true })
      let clean = true
      const timer = setTimeout(() => { clean = false; session.child.kill() }, this.#options.drainTimeout)
      session.child.onExit(() => { clearTimeout(timer); resolve({ clean }) })
      if (session.ready) session.child.send({ type: 'drain', instance_id: session.instance })
      else session.child.kill()
    })
    return this.#draining
  }

  #headers(session, token) {
    return { Authorization: `Bearer ${token}`, 'X-Pivoom-Instance': session.instance }
  }

  // Resolves to { ok, status, data } or { ok: false, status, error }; never rejects.
  async call(name, input = {}) {
    if (!Object.hasOwn(CALLS, name)) return { ok: false, status: 0, error: 'unknown_call' }
    let spec
    try {
      check(input && typeof input === 'object' && !Array.isArray(input), 'input')
      spec = CALLS[name](input)
    } catch (error) {
      if (error instanceof BadInput) return { ok: false, status: 400, error: 'invalid_input', field: error.message }
      throw error
    }
    const session = this.#session
    if (!session || !session.ready || this.#draining) return { ok: false, status: 0, error: 'core_unavailable' }
    const result = await this.#request(session, spec)
    // An answer from a previous core instance must not overwrite newer state.
    return session === this.#session ? result : { ok: false, status: 0, error: 'core_restarted' }
  }

  #request(session, { method, path, body }) {
    return new Promise((resolve) => {
      const fail = (error, status = 0) => resolve({ ok: false, status, error })
      const payload = body ? Buffer.from(JSON.stringify(body)) : null
      const headers = this.#headers(session, method === 'GET' ? session.read : session.write)
      if (payload) Object.assign(headers, { 'Content-Type': 'application/json', 'Content-Length': payload.length })
      const req = http.request({ host: '127.0.0.1', port: session.port, method, path: PREFIX + path, headers, agent: false }, (res) => {
        const chunks = []
        let size = 0
        res.on('data', (chunk) => {
          size += chunk.length
          if (size > MAX_BODY) { fail('response_too_large'); req.destroy() } else chunks.push(chunk)
        })
        res.on('error', () => fail('core_unreachable'))
        res.on('end', () => {
          let data
          try { data = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { return fail('bad_response', res.statusCode) }
          if (res.statusCode >= 200 && res.statusCode < 300) return resolve({ ok: true, status: res.statusCode, data })
          fail(data && CODE.test(data.error) ? data.error : 'core_error', res.statusCode)
        })
      })
      req.setTimeout(this.#options.requestTimeout, () => { fail('timeout'); req.destroy() })
      req.on('error', () => fail('core_unreachable'))
      req.end(payload || undefined)
    })
  }

  // The core replays nothing; every connection starts with snapshot.reset and the page reloads.
  #subscribe(session) {
    const o = this.#options
    let done = false
    const again = () => {
      if (done || session !== this.#session || this.#draining) return
      done = true
      session.eventTimer = setTimeout(() => this.#subscribe(session), o.eventRetry)
    }
    const req = http.request({ host: '127.0.0.1', port: session.port, path: `${PREFIX}/events`, headers: { ...this.#headers(session, session.read), Accept: 'text/event-stream' }, agent: false }, (res) => {
      if (res.statusCode !== 200) { res.resume(); return again() }
      res.setEncoding('utf8')
      let buffer = ''
      res.on('data', (chunk) => {
        buffer += chunk.replace(/\r/g, '')
        if (buffer.length > MAX_BODY) return req.destroy()
        let end
        while ((end = buffer.indexOf('\n\n')) >= 0) {
          const frame = buffer.slice(0, end)
          buffer = buffer.slice(end + 2)
          this.#frame(session, frame)
        }
      })
      res.on('error', again)
      res.on('close', again)
    })
    req.setTimeout(o.eventIdle, () => req.destroy())
    req.on('error', again)
    req.end()
    session.events = req
  }

  #frame(session, frame) {
    if (session !== this.#session) return
    const data = frame.split('\n').filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trimStart()).join('\n')
    if (!data) return
    let parsed
    try { parsed = JSON.parse(data) } catch { return }
    if (!parsed || parsed.instance_id !== session.instance) return
    const event = trimEvent(parsed)
    if (event) this.emit('event', event)
  }
}

module.exports = { CoreHost, CALL_NAMES: Object.keys(CALLS) }
