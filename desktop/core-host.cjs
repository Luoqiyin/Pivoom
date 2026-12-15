// Owns the local core process: handshake, liveness, bounded restarts, drain, and a fixed set of
// proxied calls. Runs in the main process and has no Electron import, so plain Node can test it.
// Tokens stay in private fields: never log this object, a raw message or a raw error.
'use strict'

const { randomUUID } = require('node:crypto')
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
  commandTimeout: 15000,
  connectTimeout: 120000,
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

function names(value, field, max = 100) {
  check(Array.isArray(value) && value.length <= max, field)
  return value.map((id) => opaque(id, field))
}

function memoryFields(input, action) {
  check(Number.isInteger(input.revision), 'revision')
  return {
    client_request_id: requestId(input.client_request_id), revision: input.revision, action,
    ...(input.member_id == null ? {} : { member_id: opaque(input.member_id, 'member_id') }),
    ...(['correct', 'share'].includes(action) ? { text: text(input.text, 500, 'text') } : {}),
  }
}

const inSpace = (input, tail) => `/spaces/${encodeURIComponent(opaque(input.space_id, 'space_id'))}/${tail}`
// Platforms are looked up one program at a time, each with its own limit in the core.
const SLOW = 45000
// The core's own limits for one message.
const MAX_FILE = 8 * 1024 * 1024
const MAX_FILES = 8
const PLATFORM = /^[a-z][a-z0-9_-]{0,30}$/
const MOVES = new Set(['invite', 'join', 'leave', 'pause', 'resume', 'archive', 'reopen'])

// The whole surface the page can reach. Each builder copies known fields only.
const CALLS = {
  health: () => ({ method: 'GET', path: '/health' }),
  listSpaces: () => ({ method: 'GET', path: '/spaces' }),
  // The newest messages, or the ones before a given message.
  snapshot: (input) => ({ method: 'GET', path: inSpace(input, 'snapshot') + (input.before == null ? '' : '?before=' + encodeURIComponent(opaque(input.before, 'before'))) }),
  markRead: (input) => ({ method: 'POST', path: inSpace(input, 'read'), body: { message_id: opaque(input.message_id, 'message_id') } }),
  createRoom: (input) => {
    check(['all', 'members'].includes(input.visibility), 'visibility')
    const body = {
      client_request_id: requestId(input.client_request_id),
      title: text(input.title, 100, 'title'),
      summary: input.summary ? text(input.summary, 1000, 'summary') : '',
      visibility: input.visibility,
      member_ids: names(input.member_ids, 'member_ids'),
    }
    if (input.source != null) body.source = { space_id: opaque(input.source.space_id, 'source'), message_id: opaque(input.source.message_id, 'source') }
    return { method: 'POST', path: '/rooms', body }
  },
  // Either one of the named moves, or new values for a room's own fields.
  updateSpace: (input) => {
    if (input.action !== undefined) {
      check(MOVES.has(input.action), 'action')
      return { method: 'POST', path: inSpace(input, input.action), body: input.member_id == null ? {} : { member_id: opaque(input.member_id, 'member_id') } }
    }
    check(Number.isInteger(input.revision), 'revision')
    const body = { revision: input.revision }
    if (input.title !== undefined) body.title = text(input.title, 100, 'title')
    // An empty one takes the summary away.
    if (input.summary !== undefined) body.summary = input.summary === '' ? '' : text(input.summary, 1000, 'summary')
    for (const key of ['pinned', 'quiet']) {
      if (input[key] === undefined) continue
      check(typeof input[key] === 'boolean', key)
      body[key] = input[key]
    }
    return { method: 'POST', path: inSpace(input, 'edit'), body }
  },
  readMessage: (input) => ({ method: 'GET', path: inSpace(input, 'messages') + '/' + encodeURIComponent(opaque(input.message_id, 'message_id')) }),
  getWorkbench: () => ({ method: 'GET', path: '/workbench' }),
  listWork: (input) => ({ method: 'GET', path: inSpace(input, 'work') }),
  listInbox: () => ({ method: 'GET', path: '/attention' }),
  listPlatforms: () => ({ method: 'GET', path: '/platforms', wait: SLOW }),
  search: (input) => ({ method: 'GET', path: `/search?limit=30&q=${encodeURIComponent(text(input.q, 200, 'q'))}` }),
  dataInfo: () => ({ method: 'GET', path: '/storage' }),
  getSettings: () => ({ method: 'GET', path: '/settings' }),
  // Only what is changed. null goes back to the default.
  updateSettings: (input) => {
    const body = {}
    const put = (group, key, value) => { (body[group] ??= {})[key] = value }
    if (input.names) {
      if (input.names.human !== undefined) put('names', 'human', input.names.human === null ? null : text(input.names.human, 100, 'human'))
      if (input.names.members != null) put('names', 'members', Object.fromEntries(Object.entries(input.names.members).map(([id, name]) => [opaque(id, 'member_id'), name === null ? null : text(name, 100, 'name')])))
    }
    for (const key of ['desktop', 'rooms', 'member_rooms']) {
      const value = input.notify ? input.notify[key] : undefined
      if (value === undefined) continue
      check(value === null || typeof value === (key === 'rooms' ? 'string' : 'boolean'), key)
      put('notify', key, value)
    }
    check(Object.keys(body).length > 0, 'settings')
    return { method: 'POST', path: '/settings', body }
  },
  openDirect: (input) => ({ method: 'POST', path: '/spaces', body: { peer_id: opaque(input.peer_id, 'peer_id') } }),
  // Posts to the space. Who is woken is the core's decision, from the mentions and its own rules.
  postMessage: (input) => {
    const files = input.attachment_ids == null ? [] : names(input.attachment_ids, 'attachment_ids', MAX_FILES)
    const body = { client_request_id: requestId(input.client_request_id), body: files.length && !String(input.body ?? '').trim() ? '' : text(input.body, 4000, 'body'), mentioned_member_ids: [] }
    if (files.length) body.attachment_ids = files
    if (input.private_memory === true) body.private_memory = true
    if (input.reply_to_message_id != null) body.reply_to_message_id = opaque(input.reply_to_message_id, 'reply_to_message_id')
    if (input.mentioned_member_ids != null) body.mentioned_member_ids = names(input.mentioned_member_ids, 'mentioned_member_ids')
    return { method: 'POST', path: inSpace(input, 'messages'), body }
  },
  // Only as long as no member has begun with it; the core decides.
  withdrawMessage: (input) => ({ method: 'POST', path: inSpace(input, `messages/${encodeURIComponent(opaque(input.message_id, 'message_id'))}/withdraw`), body: {} }),
  // Files go as they are, one by one, before the message that names them. The core goes by the name's ending.
  addAttachment: (input) => {
    check(input.bytes instanceof Uint8Array && input.bytes.length > 0, 'bytes')
    check(input.bytes.length <= MAX_FILE, 'size')
    return { method: 'POST', path: inSpace(input, 'attachments'), raw: Buffer.from(input.bytes.buffer, input.bytes.byteOffset, input.bytes.length), headers: { 'X-Attachment-Name': encodeURIComponent(text(input.name, 180, 'name')) } }
  },
  readAttachment: (input) => ({ method: 'GET', path: inSpace(input, 'attachments/' + encodeURIComponent(opaque(input.attachment_id, 'attachment_id'))), binary: true }),
  // Handed over but not sent yet, e.g. before the app was closed.
  stagedAttachments: (input) => ({ method: 'GET', path: inSpace(input, 'attachments') }),
  discardAttachment: (input) => ({ method: 'POST', path: inSpace(input, `attachments/${encodeURIComponent(opaque(input.attachment_id, 'attachment_id'))}/discard`), body: {} }),
  // Closes a member's question without an answer.
  dismissQuestion: (input) => ({ method: 'POST', path: inSpace(input, `messages/${encodeURIComponent(opaque(input.message_id, 'message_id'))}/dismiss`), body: {} }),
  registerTask: (input) => ({
    method: 'POST',
    path: inSpace(input, 'tasks'),
    body: { client_request_id: requestId(input.client_request_id), title: text(input.title, 200, 'title') },
  }),
  native: (input) => ({ method: 'GET', path: inSpace(input, 'native') }),
  // What a member's sessions are for. refresh asks the platform again, which takes longer.
  memberSessions: (input) => ({ method: 'GET', path: `/members/${encodeURIComponent(opaque(input.member_id, 'member_id'))}/sessions?space_id=${encodeURIComponent(opaque(input.space_id, 'space_id'))}${input.refresh === true ? '&refresh=1' : ''}`, wait: SLOW }),
  // What the members remember. The page may put right, mark as past and take back; sharing more widely and forgetting
  // for good are the shell's, see changeMemory().
  listMemories: (input) => {
    const query = new URLSearchParams({ limit: '100' })
    if (input.q) query.set('q', text(input.q, 200, 'q'))
    for (const key of ['member_id', 'scope', 'state', 'space_id']) if (input[key] != null) query.set(key, opaque(input[key], key))
    return { method: 'GET', path: '/memories?' + query }
  },
  readMemory: (input) => ({ method: 'GET', path: `/memories/${encodeURIComponent(opaque(input.id, 'id'))}${input.member_id == null ? '' : '?member_id=' + encodeURIComponent(opaque(input.member_id, 'member_id'))}` }),
  changeMemory: (input) => {
    check(['correct', 'outdated', 'withdraw'].includes(input.action), 'action')
    return { method: 'POST', path: `/memories/${encodeURIComponent(opaque(input.id, 'id'))}/change`, body: memoryFields(input, input.action) }
  },
  memorySettings: () => ({ method: 'GET', path: '/memory-settings' }),
  // A member may not use this session of the user's own. Allowing it is not a call of the page: see allowSession().
  denySession: (input) => ({ method: 'POST', path: `/session-access/${encodeURIComponent(opaque(input.request_id, 'request_id'))}/deny`, body: {} }),
}

// Immediate controls the page may ask for. Approvals are deliberately absent: they go through
// decide() and setTier(), which only the main process calls for its own trusted windows.
// So are connecting, renewing and disconnecting a member: connect(), renew() and disconnect().
const ACTIONS = new Set(['stop_now', 'stop_checkpoint', 'amend', 'resume', 'settle'])

function controlFields(input) {
  check(input && typeof input === 'object' && !Array.isArray(input), 'input')
  const fields = { type: 'control', attempt_id: opaque(input.attempt_id, 'attempt_id'), action: input.action }
  check(ACTIONS.has(input.action), 'action')
  if (input.action === 'amend') fields.text = text(input.text, 4000, 'text')
  return fields
}

// Per member, from strictest to loosest.
const TIERS = ['observe', 'limited', 'trusted', 'full']

const PERMISSION = ['challenge', 'attempt_id', 'member_id', 'space_id', 'binding_rev', 'policy_rev', 'tool', 'title', 'impact']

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
  #commands = new Map()
  #permissions = new Map()

  // bindings() returns sessions named in a file, for checks only. platformPaths() says where the platforms are now.
  constructor({ spawn, dataDir, legacyPath, bindings, platformPaths, ...options }) {
    super()
    this.#options = { ...DEFAULTS, ...options, spawn, dataDir, legacyPath, bindings, platformPaths }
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
      if (o.bindings) init.bindings = o.bindings()
      if (o.platformPaths) init.platform_paths = o.platformPaths()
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
    } else if (session.ready && message.instance_id === session.instance) {
      this.#platform(message)
    }
  }

  #platform(message) {
    if (message.type === 'command.result') {
      const settle = this.#commands.get(message.command_id)
      if (!settle) return
      if (message.ok === true) settle({ ok: true, data: pick(Object(message.result), ['state', 'reason', 'earliest', 'allow', 'tier', 'member_id', 'display_name']) })
      else settle({ ok: false, error: CODE.test(message.error) ? message.error : 'control_failed' })
    } else if (message.type === 'permission.request') {
      const request = pick(message, PERMISSION)
      if (typeof request.challenge !== 'string' || !ID.test(request.challenge) || typeof request.attempt_id !== 'string') return
      this.#permissions.set(request.challenge, request)
      this.emit('permissions', this.permissions)
    } else if (message.type === 'permission.closed' && this.#permissions.delete(message.challenge)) {
      this.emit('permissions', this.permissions)
    }
  }

  // Waiting requests, oldest first. Text in them comes from a platform: show it as plain text.
  // The requests themselves, for the main process; the same object as long as a request is open.
  get requests() { return [...this.#permissions.values()] }

  get permissions() {
    return [...this.#permissions.values()].map((request) => ({ ...request }))
  }

  #command(fields, wait = this.#options.commandTimeout) {
    const session = this.#session
    if (!session || !session.ready || this.#draining) return Promise.resolve({ ok: false, error: 'core_unavailable' })
    const command_id = randomUUID()
    return new Promise((resolve) => {
      const settle = (result) => {
        clearTimeout(timer)
        this.#commands.delete(command_id)
        resolve(result)
      }
      // No answer is not a refusal: the caller must re-read the state instead of assuming either way.
      const timer = setTimeout(() => settle({ ok: false, error: 'command_unconfirmed' }), wait)
      this.#commands.set(command_id, settle)
      session.child.send({ ...fields, instance_id: session.instance, command_id })
    })
  }

  async control(input) {
    let fields
    try { fields = controlFields(input) } catch (error) {
      if (error instanceof BadInput) return { ok: false, error: 'invalid_input', field: error.message }
      throw error
    }
    return this.#command(fields)
  }

  // Main process only. The answer is bound to the exact request the user was shown.
  async decide(challenge, allow) {
    const request = this.#permissions.get(challenge)
    if (!request || typeof allow !== 'boolean') return { ok: false, error: 'request_closed' }
    const result = await this.#command({ type: 'permission.decide', challenge, attempt_id: request.attempt_id, allow })
    if (this.#permissions.delete(challenge)) this.emit('permissions', this.permissions)
    return result
  }

  // Main process only, after the user confirms in a native dialog.
  setTier({ space_id, member_id, binding_rev, policy_rev }, tier) {
    if (!TIERS.includes(tier)) return Promise.resolve({ ok: false, error: 'invalid_input' })
    return this.#command({ type: 'permission.mode', space_id, member_id, binding_rev, policy_rev, tier })
  }

  // Main process only, after the user said yes in a native dialog: one session of the user's own, for one member.
  allowSession({ request_id, member_id, revision }) {
    return this.#command({ type: 'session.allow', request_id, member_id, revision })
  }

  // Main process only, after the user confirmed what is shared with whom, or that something is to be forgotten.
  async changeMemory(input, action) {
    let fields
    try { fields = { id: opaque(input.id, 'id'), ...memoryFields(input, action) } } catch (error) {
      if (error instanceof BadInput) return { ok: false, error: 'invalid_input', field: error.message }
      throw error
    }
    // The user may share what was once said in private: it is the user's own to tell.
    return this.#command({ type: 'memory.change', ...fields, ...(action === 'share' ? { override: true } : {}) })
  }

  // Main process only, after the user confirmed who takes a matter over, or that it is over. Nothing else changes
  // who is responsible: members settle that among themselves.
  controlWork(input) {
    let fields
    try {
      check(['assign', 'close'].includes(input && input.action), 'action')
      check(Number.isSafeInteger(input.generation) && input.generation >= 0, 'generation')
      fields = { space_id: opaque(input.space_id, 'space_id'), work_id: opaque(input.work_id, 'work_id'), generation: input.generation, action: input.action }
      if (input.action === 'assign') fields.owner_id = opaque(input.owner_id, 'owner_id')
    } catch (error) {
      if (error instanceof BadInput) return { ok: false, error: 'invalid_input', field: error.message }
      throw error
    }
    return this.#command({ type: 'work.control', ...fields })
  }

  setMemorySharing(share_direct, revision) {
    return this.#command({ type: 'memory.settings', share_direct: share_direct === true, revision })
  }

  // Taking it back needs no question. It stays here all the same, so that nothing but the shell changes who may use what.
  revokeSession({ key, member_id, revision }) {
    return this.#command({ type: 'session.revoke', key, member_id, revision })
  }

  // Main process only, after the user confirmed in the shell's own window. The core starts the platform, says one
  // sentence and waits for the answer. Never repeated by itself: a lost answer may still have connected.
  // Only the platform is named. Which session the member then works in is the member's own choice.
  connect({ platform, expires_at, member_id, binding_rev }) {
    if (!PLATFORM.test(platform)) return Promise.resolve({ ok: false, error: 'invalid_input' })
    return this.#command({ type: 'member.connect', platform, expires_at, purpose: 'chat', ...(member_id ? { member_id, binding_rev } : {}) }, this.#options.connectTimeout)
  }

  renew({ member_id, binding_rev, expires_at }) {
    return this.#command({ type: 'member.renew', member_id, binding_rev, expires_at }, this.#options.connectTimeout)
  }

  // The same session and the same permissions again, after the connection broke. Nothing is sent twice.
  reconnect({ space_id, member_id, binding_rev }) {
    return this.#command({ type: 'control', action: 'reconnect', space_id, member_id, binding_rev }, this.#options.connectTimeout)
  }

  disconnect({ member_id, binding_rev }) {
    return this.#command({ type: 'member.disconnect', member_id, binding_rev })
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
      if (now - lastTick > o.pingEvery * 2.5) this.#woke(session)
      lastTick = now
      if (now - session.lastPong > o.pongTimeout) return this.#abort(session, 'core_unresponsive')
      ping()
    }, o.pingEvery)
  }

  // After a sleep neither the last answer nor the open event stream says anything: ask at once, and read afresh.
  #woke(session) {
    session.lastPong = Date.now()
    if (session.events) session.events.destroy()
  }

  wake() {
    const session = this.#session
    if (!session || !session.ready) return
    this.#woke(session)
    session.child.send({ type: 'ping', instance_id: session.instance })
  }

  #ended(session, code) {
    if (session !== this.#session) return
    clearTimeout(session.startTimer)
    clearInterval(session.pingTimer)
    clearTimeout(session.eventTimer)
    if (session.events) session.events.destroy()
    session.read = session.write = null
    this.#session = null
    for (const settle of [...this.#commands.values()]) settle({ ok: false, error: 'core_restarted' })
    if (this.#permissions.size) {
      this.#permissions.clear()
      this.emit('permissions', [])
    }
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

  #request(session, { method, path, body, raw, binary, headers: extra, wait }) {
    return new Promise((resolve) => {
      const fail = (error, status = 0) => resolve({ ok: false, status, error })
      const payload = raw || (body ? Buffer.from(JSON.stringify(body)) : null)
      const headers = this.#headers(session, method === 'GET' ? session.read : session.write)
      if (payload) Object.assign(headers, extra, { 'Content-Type': raw ? 'application/octet-stream' : 'application/json', 'Content-Length': payload.length })
      const req = http.request({ host: '127.0.0.1', port: session.port, method, path: PREFIX + path, headers, agent: false }, (res) => {
        const chunks = []
        let size = 0
        res.on('data', (chunk) => {
          size += chunk.length
          if (size > MAX_BODY) { fail('response_too_large'); req.destroy() } else chunks.push(chunk)
        })
        res.on('error', () => fail('core_unreachable'))
        res.on('end', () => {
          if (binary && res.statusCode === 200) return resolve({ ok: true, status: 200, data: { bytes: new Uint8Array(Buffer.concat(chunks)), media_type: String(res.headers['content-type'] || '') } })
          let data
          try { data = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { return fail('bad_response', res.statusCode) }
          if (res.statusCode >= 200 && res.statusCode < 300) return resolve({ ok: true, status: res.statusCode, data })
          fail(data && CODE.test(data.error) ? data.error : 'core_error', res.statusCode)
        })
      })
      req.setTimeout(wait || this.#options.requestTimeout, () => { fail('timeout'); req.destroy() })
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

module.exports = { CoreHost, TIERS, CALL_NAMES: Object.keys(CALLS) }
