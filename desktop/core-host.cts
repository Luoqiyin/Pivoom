// Owns the local core process: handshake, liveness, bounded restarts, drain, and a fixed set of
// proxied calls. Runs in the main process and has no Electron import, so plain Node can test it.
// Tokens stay in private fields: never log this object, a raw message or a raw error.
'use strict'

import type { BoardChange, CallData, CallName, CallResult, CommandData, CommandResult, NativeMember, PermissionRequest } from '../shared/index.mts'
import type { ClientRequest } from 'node:http'

const { randomUUID } = require('node:crypto') as typeof import('node:crypto')
const { EventEmitter } = require('node:events') as typeof import('node:events')
const http = require('node:http') as typeof import('node:http')

/** What came from the page or the core: nothing about it is known until it has been checked. */
type Input = Record<string, unknown>
type Timer = ReturnType<typeof setTimeout>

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
const FATAL = new Set<unknown>(['already_running', 'bad_handshake', 'migration_failed', 'entry_missing'])
const CODE = /^[a-z][a-z0-9_]{0,63}$/
const ID = /^[A-Za-z0-9_-]{1,100}$/
// Space and member ids are opaque to the shell; they only have to be safe as one path segment.
const OPAQUE = /^[A-Za-z0-9_.:@-]{1,200}$/
// An error code passes only when it is one; anything else, a missing one included, becomes the fallback.
const code = (value: unknown, fallback: string) => (typeof value === 'string' && CODE.test(value) ? value : fallback)

class BadInput extends Error {}

function check(ok: unknown, field: string): asserts ok {
  if (!ok) throw new BadInput(field)
}

function opaque(value: unknown, field: string) {
  check(typeof value === 'string' && OPAQUE.test(value) && value !== '.' && value !== '..', field)
  return value
}

function pageSize(value: unknown) {
  check(Number.isInteger(value) && (value as number) >= 1 && (value as number) <= 50, 'limit')
  return value
}

function text(value: unknown, max: number, field: string) {
  check(typeof value === 'string', field)
  const trimmed = value.trim()
  check(trimmed.length > 0 && trimmed.length <= max, field)
  return trimmed
}

function requestId(value: unknown) {
  check(typeof value === 'string' && ID.test(value), 'client_request_id')
  return value
}

function names(value: unknown, field: string, max = 100) {
  check(Array.isArray(value) && value.length <= max, field)
  return value.map((id: unknown) => opaque(id, field))
}

// The steps a person lays out in the window. Whether they fit together is for the core to say.
function planOf(value: unknown) {
  const { steps } = (value ?? {}) as Input
  if (steps == null) return {}
  check(Array.isArray(steps) && steps.length > 0 && steps.length <= 20, 'plan')
  return { steps: (steps as Input[]).map((one) => {
    check(one != null && typeof one === 'object' && Array.isArray(one.after ?? []) && ((one.after ?? []) as unknown[]).every((n) => Number.isSafeInteger(n)), 'plan')
    return { title: text(one.title, 100, 'plan'), after: one.after ?? [], ...(one.owner != null ? { owner: opaque(one.owner, 'plan') } : {}),
      ...(one.check === false ? { check: false } : one.check != null ? { check: opaque(one.check, 'plan') } : {}), ...(one.external === true ? { external: true } : {}) }
  }) }
}

const oneOf = (list: readonly unknown[], value: unknown) => list.includes(value)

function memoryFields(input: Input, action: string) {
  check(Number.isInteger(input.revision), 'revision')
  return {
    client_request_id: requestId(input.client_request_id), revision: input.revision, action,
    ...(input.member_id == null ? {} : { member_id: opaque(input.member_id, 'member_id') }),
    ...(['correct', 'share'].includes(action) ? { text: text(input.text, 500, 'text') } : {}),
  }
}

function scheduleFields(input: Input): Input {
  const fields: Input = {
    title: text(input.title, 120, 'title'), body: text(input.body, 3800, 'body'), space_id: opaque(input.space_id, 'space_id'),
    member_ids: names(input.member_ids, 'member_ids'), timezone: text(input.timezone, 80, 'timezone'),
  }
  if (input.at !== undefined) {
    check(typeof input.at === 'string' && Number.isFinite(Date.parse(input.at)) && input.local_time === undefined && input.days == null, 'at')
    fields.at = new Date(input.at as string).toISOString()
    return fields
  }
  check(typeof input.local_time === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(input.local_time), 'local_time')
  fields.local_time = input.local_time
  if (input.days != null) {
    check(Array.isArray(input.days) && input.days.length > 0 && input.days.every((day: unknown) => oneOf([1, 2, 3, 4, 5, 6, 7], day)), 'days')
    fields.days = input.days
  }
  return fields
}

const inSpace = (input: Input, tail: string) => `/spaces/${encodeURIComponent(opaque(input.space_id, 'space_id'))}/${tail}`
// Platforms are looked up one program at a time, each with its own limit in the core.
const SLOW = 45000
// The core's own limits for one message.
const MAX_FILE = 8 * 1024 * 1024
const MAX_FILES = 8
const PLATFORM = /^[a-z][a-z0-9_-]{0,30}$/
/** Every move the page may ask for on the board, by type: one that is added there and forgotten here does not compile. */
const BOARD: Record<BoardChange['action'], true> = {
  idea: true, todo: true, goal: true, talk: true, start: true, edit: true, agree: true, agree_all: true, allow: true, drop: true,
  reopen: true, reached: true, shelve: true, resume: true, release: true, attach: true,
}
const MOVES = new Set<unknown>(['invite', 'join', 'leave', 'pause', 'resume', 'archive', 'reopen'])

/** One request to the core's HTTP interface. */
interface Spec {
  method: 'GET' | 'POST'
  path: string
  body?: Input
  raw?: Buffer
  binary?: boolean
  headers?: Record<string, string>
  wait?: number
}

function ofMember(input: Input, tail: string): string {
  const query = new URLSearchParams({ ...(input.space_id == null ? {} : { space_id: opaque(input.space_id, 'space_id') }), ...(input.refresh === true ? { refresh: '1' } : {}) }).toString()
  return `/members/${encodeURIComponent(opaque(input.member_id, 'member_id'))}/${tail}` + (query && '?' + query)
}

function surfaceBasePath(input: Input): string {
  check(typeof input.platform === 'string' && PLATFORM.test(input.platform), 'platform')
  check(oneOf(['cli', 'desktop'], input.surface), 'surface')
  return `/surfaces/${input.platform}/${input.surface}`
}

function surfaceConversationsPath(input: Input): string {
  return surfaceBasePath(input) + '/conversations'
}

// The whole surface the page can reach. Each builder copies known fields only. The names are exactly the shared
// call list: the type check fails when one is missing on either side.
const CALLS = {
  health: () => ({ method: 'GET', path: '/health' }),
  listSpaces: () => ({ method: 'GET', path: '/spaces' }),
  // The newest messages, or the ones before a given message.
  snapshot: (input) => ({ method: 'GET', path: inSpace(input, 'snapshot') + (input.before == null ? '' : '?before=' + encodeURIComponent(opaque(input.before, 'before'))) }),
  markRead: (input) => ({ method: 'POST', path: inSpace(input, 'read'), body: { message_id: opaque(input.message_id, 'message_id') } }),
  createRoom: (input) => {
    check(oneOf(['all', 'members'], input.visibility), 'visibility')
    const body: Input = {
      client_request_id: requestId(input.client_request_id),
      title: text(input.title, 100, 'title'),
      summary: input.summary ? text(input.summary, 1000, 'summary') : '',
      visibility: input.visibility,
      member_ids: names(input.member_ids, 'member_ids'),
    }
    const source = input.source as Input | null | undefined
    if (source != null) body.source = { space_id: opaque(source.space_id, 'source'), message_id: opaque(source.message_id, 'source') }
    return { method: 'POST', path: '/rooms', body }
  },
  // Either one of the named moves, or new values for a room's own fields.
  updateSpace: (input) => {
    if (input.action !== undefined) {
      check(MOVES.has(input.action), 'action')
      return { method: 'POST', path: inSpace(input, input.action as string), body: input.member_id == null ? {} : { member_id: opaque(input.member_id, 'member_id') } }
    }
    check(Number.isInteger(input.revision), 'revision')
    const body: Input = { revision: input.revision }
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
  getBoard: () => ({ method: 'GET', path: '/board' }),
  // The core knows which fields go with which move, and refuses the rest.
  controlBoard: (input) => {
    check(oneOf(Object.keys(BOARD), input.action), 'action')
    const body: Input = { action: input.action }
    const fresh = oneOf(['idea', 'todo', 'goal', 'talk', 'start'], input.action)
    if (fresh) body.client_request_id = requestId(input.client_request_id)
    if (!oneOf(['idea', 'todo', 'goal'], input.action)) {
      check(Number.isSafeInteger(input.generation), 'generation')
      body.generation = input.generation
    }
    for (const key of ['item_id', 'work_id', 'space_id']) if (input[key] !== undefined) body[key] = opaque(input[key], key)
    for (const key of ['message_id', 'from', 'goal_id', 'owner_id', 'lead_id', 'parent_id', 'before']) if (input[key] !== undefined) body[key] = input[key] === null ? null : opaque(input[key], key)
    if (input.text !== undefined) body.text = text(input.text, 500, 'text')
    if (input.reason !== undefined) body.reason = text(input.reason, 240, 'reason')
    if (input.body !== undefined) body.body = text(input.body, 3000, 'body')
    for (const key of ['external', 'auto']) if (input[key] !== undefined) { check(typeof input[key] === 'boolean', key); body[key] = input[key] }
    if (input.done !== undefined) {
      check(Array.isArray(input.done) && input.done.length <= 16, 'done')
      body.done = (input.done as unknown[]).map((one) => text(one, 240, 'done'))
    }
    if (input.mentioned_member_ids !== undefined) {
      check(Array.isArray(input.mentioned_member_ids) && input.mentioned_member_ids.length <= 100, 'mentioned_member_ids')
      body.mentioned_member_ids = (input.mentioned_member_ids as unknown[]).map((one) => opaque(one, 'mentioned_member_ids'))
    }
    return { method: 'POST', path: '/board', body }
  },
  listSchedules: () => ({ method: 'GET', path: '/schedules' }),
  controlSchedule: (input) => {
    check(oneOf(['create', 'update', 'pause', 'resume', 'remove', 'run_now', 'retry', 'settle'], input.action), 'action')
    const body: Input = { action: input.action }
    if (input.action === 'create') body.client_request_id = requestId(input.client_request_id)
    else {
      body.schedule_id = opaque(input.schedule_id, 'schedule_id')
      check(Number.isSafeInteger(input.generation), 'generation')
      body.generation = input.generation
    }
    if (oneOf(['retry', 'settle'], input.action)) {
      check(Number.isSafeInteger(input.scheduled_for), 'scheduled_for')
      body.scheduled_for = input.scheduled_for
    }
    if (oneOf(['create', 'update'], input.action)) Object.assign(body, scheduleFields(input))
    // Every day again, after chosen ones.
    if (input.action === 'update' && input.days === null) body.days = null
    return { method: 'POST', path: '/schedules', body }
  },
  listWork: (input) => ({ method: 'GET', path: inSpace(input, 'work') }),
  listInbox: () => ({ method: 'GET', path: '/attention' }),
  listPlatforms: () => ({ method: 'GET', path: '/platforms', wait: SLOW }),
  // Which of its platform's models a member uses: everywhere, or in one place only. Asking the platform takes its time.
  getMemberModels: (input) => ({ method: 'GET', path: ofMember(input, 'models'), wait: SLOW }),
  getMemberUsage: (input) => ({ method: 'GET', path: ofMember(input, 'usage'), wait: SLOW }),
  setMemberModel: (input) => ({
    method: 'POST', path: `/members/${encodeURIComponent(opaque(input.member_id, 'member_id'))}/models`, wait: SLOW,
    body: {
      ...(input.space_id == null ? {} : { space_id: opaque(input.space_id, 'space_id') }),
      model: input.model === null ? null : text(input.model, 200, 'model'),
      ...(input.provider == null ? {} : { provider: text(input.provider, 200, 'provider') }),
      ...(input.effort == null ? {} : { effort: text(input.effort, 60, 'effort') }),
    },
  }),
  getUsageLimits: () => ({ method: 'GET', path: '/usage/limits' }),
  setUsageLimit: (input) => {
    check(oneOf(['openrouter', 'deepseek'], input.provider), 'provider')
    check(input.amount === null || (typeof input.amount === 'number' && Number.isFinite(input.amount) && input.amount >= 0), 'amount')
    return { method: 'POST', path: '/usage/limits', body: { provider: input.provider, amount: input.amount, ...(input.currency == null ? {} : { currency: text(input.currency, 10, 'currency') }) } }
  },
  // Read-only capability table; cheap enough to refresh after a desktop.link change.
  sessionContracts: () => ({ method: 'GET', path: '/session-contracts' }),
  surfaceConversations: (input) => ({ method: 'GET', path: surfaceConversationsPath(input), wait: SLOW }),
  surfacePermissions: (input) => ({ method: 'GET', path: surfaceBasePath(input) + '/permissions', wait: SLOW }),
  surfaceWritePermission: (input) => {
    check(input.preset === 'request_review', 'preset')
    return {
      method: 'POST',
      path: surfaceConversationsPath(input) + `/${encodeURIComponent(opaque(input.conversationRef, 'conversationRef'))}/permission`,
      body: { preset: 'request_review' }, wait: SLOW,
    }
  },
  readSessionAssignment: (input) => ({
    method: 'GET', path: `/spaces/${encodeURIComponent(opaque(input.space_id, 'space_id'))}/members/${encodeURIComponent(opaque(input.member_id, 'member_id'))}/session-assignment`,
  }),
  setSessionAssignment: (input) => {
    check(typeof input.locked === 'boolean', 'locked')
    check(typeof input.expected_revision === 'number' && Number.isSafeInteger(input.expected_revision) && input.expected_revision >= 0, 'expected_revision')
    return {
      method: 'POST', path: `/spaces/${encodeURIComponent(opaque(input.space_id, 'space_id'))}/members/${encodeURIComponent(opaque(input.member_id, 'member_id'))}/session-assignment`,
      body: { session_key: opaque(input.session_key, 'session_key'), locked: input.locked, expected_revision: input.expected_revision as number },
    }
  },
  cancelSessionAssignment: (input) => {
    check(typeof input.expected_revision === 'number' && Number.isSafeInteger(input.expected_revision) && input.expected_revision >= 0, 'expected_revision')
    return {
      method: 'POST', path: `/spaces/${encodeURIComponent(opaque(input.space_id, 'space_id'))}/members/${encodeURIComponent(opaque(input.member_id, 'member_id'))}/session-assignment/cancel`,
      body: { expected_revision: input.expected_revision as number },
    }
  },
  sessionPinNew: (input) => {
    check(oneOf(['cli', 'desktop'], input.surface), 'surface')
    if (input.lock !== undefined) check(typeof input.lock === 'boolean', 'lock')
    if (input.expected_revision !== undefined) check(typeof input.expected_revision === 'number' && Number.isSafeInteger(input.expected_revision) && input.expected_revision >= 0, 'expected_revision')
    return {
      method: 'POST', path: `/spaces/${encodeURIComponent(opaque(input.space_id, 'space_id'))}/members/${encodeURIComponent(opaque(input.member_id, 'member_id'))}/session-pin-new`,
      body: {
        surface: input.surface,
        ...(input.lock === undefined ? {} : { lock: input.lock }),
        ...(input.purpose === undefined ? {} : { purpose: text(input.purpose, 80, 'purpose') }),
        ...(input.expected_revision === undefined ? {} : { expected_revision: input.expected_revision as number }),
      }, wait: 120000,
    }
  },
  readSessionCustomization: (input) => {
    const query: string[] = []
    for (const name of ['platform', 'member_id', 'space_id'] as const) {
      if (input[name] !== undefined) query.push(`${name}=${encodeURIComponent(opaque(input[name], name))}`)
    }
    return { method: 'GET', path: '/customization' + (query.length ? '?' + query.join('&') : '') }
  },
  readSessionCustomizationItem: (input) => {
    check(oneOf(['memberNew','sessionKinds','userSessionAsk','newSessionTitleTemplate','newDesktopPermission','permissionDrift'], input.key), 'key')
    const query = [`key=${encodeURIComponent(input.key as string)}`]
    for (const name of ['platform', 'member_id', 'space_id'] as const) {
      if (input[name] !== undefined) query.push(`${name}=${encodeURIComponent(opaque(input[name], name))}`)
    }
    return { method: 'GET', path: '/customization/item?' + query.join('&') }
  },
  listSessionCustomizationOverrides: (input) => {
    let query = ''
    if (input.key !== undefined) {
      check(oneOf(['memberNew','sessionKinds','userSessionAsk','newSessionTitleTemplate','newDesktopPermission','permissionDrift'], input.key), 'key')
      query = '?key=' + encodeURIComponent(input.key as string)
    }
    return { method: 'GET', path: '/customization/overrides' + query }
  },
  writeSessionCustomization: (input) => {
    check(oneOf(['memberNew','sessionKinds','userSessionAsk','newSessionTitleTemplate','newDesktopPermission','permissionDrift'], input.key), 'key')
    check(oneOf(['global','platform','member','room'], input.layer), 'layer')
    const body: Input = { key: input.key, layer: input.layer, value: text(input.value, 120, 'value') }
    if (input.layer === 'platform') body.platform = opaque(input.platform, 'platform')
    if (input.layer === 'member' || input.layer === 'room') body.member_id = opaque(input.member_id, 'member_id')
    if (input.layer === 'room') body.space_id = opaque(input.space_id, 'space_id')
    if (input.expected_revision !== undefined) {
      check(typeof input.expected_revision === 'number' && Number.isSafeInteger(input.expected_revision) && input.expected_revision >= 0, 'expected_revision')
      body.expected_revision = input.expected_revision
    }
    return { method: 'POST', path: '/customization', body }
  },
  clearSessionCustomization: (input) => {
    check(oneOf(['memberNew','sessionKinds','userSessionAsk','newSessionTitleTemplate','newDesktopPermission','permissionDrift'], input.key), 'key')
    check(oneOf(['global','platform','member','room'], input.layer), 'layer')
    const body: Input = { key: input.key, layer: input.layer }
    if (input.layer === 'platform') body.platform = opaque(input.platform, 'platform')
    if (input.layer === 'member' || input.layer === 'room') body.member_id = opaque(input.member_id, 'member_id')
    if (input.layer === 'room') body.space_id = opaque(input.space_id, 'space_id')
    if (input.expected_revision !== undefined) {
      check(typeof input.expected_revision === 'number' && Number.isSafeInteger(input.expected_revision) && input.expected_revision >= 0, 'expected_revision')
      body.expected_revision = input.expected_revision
    }
    return { method: 'POST', path: '/customization/clear', body }
  },
  surfaceRenameConversation: (input) => ({
    method: 'POST',
    path: surfaceConversationsPath(input) + `/${encodeURIComponent(opaque(input.conversationRef, 'conversationRef'))}/rename`,
    body: { title: text(input.title, 120, 'title') }, wait: SLOW,
  }),
  search: (input) => ({ method: 'GET', path: `/search?limit=30&q=${encodeURIComponent(text(input.q, 200, 'q'))}` }),
  dataInfo: () => ({ method: 'GET', path: '/storage' }),
  getSettings: () => ({ method: 'GET', path: '/settings' }),
  // Only what is changed. null goes back to the default.
  updateSettings: (input) => {
    const body: Record<string, Input> = {}
    const put = (group: string, key: string, value: unknown) => { (body[group] ??= {})[key] = value }
    for (const group of ['quota_limits','quota_override']) {
      const values=input[group]
      if (values===undefined) continue
      check(values!==null && typeof values==='object' && !Array.isArray(values),group)
      for (const [platform,value] of Object.entries(values as Input)) {
        check(oneOf(['codex','agy','claude','dsh'],platform),group)
        check(value===null || (group==='quota_limits'?Number.isInteger(value):typeof value==='string' && value.length<=40),group)
        put(group,platform,value)
      }
    }
    const given = input.names as Input | null | undefined
    if (given) {
      if (given.human !== undefined) put('names', 'human', given.human === null ? null : text(given.human, 100, 'human'))
      if (given.members != null) put('names', 'members', Object.fromEntries(Object.entries(given.members as Input).map(([id, name]) => [opaque(id, 'member_id'), name === null ? null : text(name, 100, 'name')])))
    }
    // A member's picture: only the fields of its kind go on; the core checks each value.
    const looks = input.looks as Input | null | undefined
    if (looks?.members != null) {
      check(typeof looks.members === 'object' && !Array.isArray(looks.members), 'looks')
      put('looks', 'members', Object.fromEntries(Object.entries(looks.members as Input).map(([id, look]) => {
        if (look === null) return [opaque(id, 'member_id'), null]
        check(look !== null && typeof look === 'object' && !Array.isArray(look), 'look')
        const { kind, text: letters, hue, src, id: preset } = look as Input
        const kept = kind === 'text' ? { kind, text: text(letters, 64, 'look'), hue } : kind === 'image' ? { kind, src: text(src, 48 * 1024, 'look') } : kind === 'preset' ? { kind, id: text(preset, 40, 'look'), ...(hue === undefined ? {} : { hue }) } : null
        check(kept !== null, 'look')
        return [opaque(id, 'member_id'), kept]
      })))
    }
    // What the user says a member is responsible for. The core checks the words; null takes them away.
    const roles = input.roles as Input | null | undefined
    if (roles?.members != null) {
      check(typeof roles.members === 'object' && !Array.isArray(roles.members), 'roles')
      put('roles', 'members', Object.fromEntries(Object.entries(roles.members as Input).map(([id, role]) => [opaque(id, 'member_id'), role === null ? null : text(role, 400, 'role')])))
    }
    for (const key of ['desktop', 'rooms', 'member_rooms']) {
      const value = input.notify ? (input.notify as Input)[key] : undefined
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
    const body: Input = { client_request_id: requestId(input.client_request_id), body: files.length && !String(input.body ?? '').trim() ? '' : text(input.body, 4000, 'body'), mentioned_member_ids: [] }
    if (files.length) body.attachment_ids = files
    if (input.private_memory === true) body.private_memory = true
    if (input.pick != null) body.pick = input.pick
    if (input.plan != null) body.plan = planOf(input.plan)
    if (input.reply_to_message_id != null) body.reply_to_message_id = opaque(input.reply_to_message_id, 'reply_to_message_id')
    if (input.mentioned_member_ids != null) body.mentioned_member_ids = names(input.mentioned_member_ids, 'mentioned_member_ids')
    return { method: 'POST', path: inSpace(input, 'messages'), body }
  },
  // Only as long as no member has begun with it; the core decides.
  withdrawMessage: (input) => ({ method: 'POST', path: inSpace(input, `messages/${encodeURIComponent(opaque(input.message_id, 'message_id'))}/withdraw`), body: {} }),
  interjectMessage: (input) => ({ method: 'POST', path: inSpace(input, `messages/${encodeURIComponent(opaque(input.message_id, 'message_id'))}/interject`),
    body: input.member_id === undefined ? {} : { member_id: opaque(input.member_id, 'member_id') } }),
  // Files go as they are, one by one, before the message that names them. The core goes by the name's ending.
  addAttachment: (input) => {
    const { bytes } = input
    check(bytes instanceof Uint8Array && bytes.length > 0, 'bytes')
    check(bytes.length <= MAX_FILE, 'size')
    return { method: 'POST', path: inSpace(input, 'attachments'), raw: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length), headers: { 'X-Attachment-Name': encodeURIComponent(text(input.name, 180, 'name')) } }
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
  listProcess: (input) => ({ method: 'GET', path: inSpace(input, 'process') + (input.live === true ? '?live=1' : '') }),
  readProcess: (input) => ({ method: 'GET', path: inSpace(input, 'process/' + encodeURIComponent(opaque(input.attempt_id, 'attempt_id'))) }),
  readProcessStep: (input) => ({ method: 'GET', path: inSpace(input, 'process/' + encodeURIComponent(opaque(input.attempt_id, 'attempt_id')) + '/' + encodeURIComponent(opaque(input.event_id, 'event_id'))) }),
  translateProcess: (input) => ({ method: 'POST', path: inSpace(input, 'process/' + encodeURIComponent(opaque(input.attempt_id, 'attempt_id')) + '/' + encodeURIComponent(opaque(input.event_id, 'event_id')) + '/translate'), wait: 600000, body: {} }),
  readNamedFile: (input) => {
    const query = new URLSearchParams({ name: text(input.name, 1000, 'name') })
    for (const key of ['message_id', 'attempt_id', 'event_id'] as const) if (input[key] != null) query.set(key, opaque(input[key], key))
    return { method: 'GET', path: inSpace(input, 'file?' + query), wait: SLOW }
  },
  roomRemoval: (input) => ({ method: 'GET', path: inSpace(input, 'removal') }),
  stopDiscussion: (input) => ({ method: 'POST', path: inSpace(input, 'discussion/stop'), body: {} }),
  clearProcess: () => ({ method: 'POST', path: '/process/clear', body: {} }),
  translator: () => ({ method: 'GET', path: '/translator' }),
  installTranslator: () => ({ method: 'POST', path: '/translator/install', body: {} }),
  removeTranslator: () => ({ method: 'POST', path: '/translator/remove', body: {}, wait: SLOW }),
  // What a member's sessions are for. refresh asks the platform again, which takes longer.
  openSessionInDesktop: (input) => ({ method: 'POST', path: `/members/${encodeURIComponent(opaque(input.member_id, 'member_id'))}/sessions/${encodeURIComponent(opaque(input.key, 'key'))}/desktop`, body: {}, wait: SLOW }),
  memberSessions: (input) => ({ method: 'GET', path: `/members/${encodeURIComponent(opaque(input.member_id, 'member_id'))}/sessions?space_id=${encodeURIComponent(opaque(input.space_id, 'space_id'))}${input.refresh === true ? '&refresh=1' : ''}${input.q ? '&q=' + encodeURIComponent(text(input.q, 120, 'q')) : ''}${input.key ? '&key=' + encodeURIComponent(opaque(input.key, 'key')) : ''}${input.limit === undefined ? '' : '&limit=' + pageSize(input.limit)}`, wait: SLOW }),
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
    check(oneOf(['correct', 'outdated', 'withdraw'], input.action), 'action')
    return { method: 'POST', path: `/memories/${encodeURIComponent(opaque(input.id, 'id'))}/change`, body: memoryFields(input, input.action as string) }
  },
  memorySettings: () => ({ method: 'GET', path: '/memory-settings' }),
  // A member may not use this session of the user's own. Allowing it is not a call of the page: see allowSession().
  denySession: (input) => ({ method: 'POST', path: `/session-access/${encodeURIComponent(opaque(input.request_id, 'request_id'))}/deny`, body: {} }),
} satisfies Record<CallName, (input: Input) => Spec>

// Immediate controls the page may ask for. Approvals are deliberately absent: they go through
// decide() and setTier(), which only the main process calls for its own trusted windows.
// So are connecting, renewing and disconnecting a member: connect(), renew() and disconnect().
const ACTIONS = new Set<unknown>(['stop_now', 'stop_checkpoint', 'amend', 'resume', 'settle'])

function controlFields(raw: unknown) {
  check(raw && typeof raw === 'object' && !Array.isArray(raw), 'input')
  const input = raw as Input
  const fields: Input = { type: 'control', attempt_id: opaque(input.attempt_id, 'attempt_id'), action: input.action }
  check(ACTIONS.has(input.action), 'action')
  if (input.action === 'amend') fields.text = text(input.text, 4000, 'text')
  return fields
}

// Per member, from strictest to loosest.
const TIERS: readonly string[] = ['observe', 'limited', 'trusted', 'full']

const PERMISSION = ['challenge', 'platform', 'attempt_id', 'member_id', 'space_id', 'binding_rev', 'policy_rev', 'tool', 'title', 'title_parts', 'impact', 'command', 'can_allow_here', 'here_parts']

const pick = (source: Input, keys: readonly string[]): Input => Object.fromEntries(keys.filter((key) => source[key] !== undefined).map((key) => [key, source[key]]))

// Events are trimmed to known types and fields before they reach the page.
function trimEvent(data: Input) {
  const base = pick(data, ['type', 'instance_id', 'event_id'])
  if (data.type === 'snapshot.reset' || data.type === 'draining') return base
  if (data.type === 'space.changed') return { ...base, ...pick(data, ['space_id', 'revision', 'reason']) }
  if (data.type === 'health.changed' && data.health && typeof data.health === 'object') {
    return { ...base, health: pick(data.health as Input, ['instance_id', 'status', 'last_error', 'available_native_count', 'unread_count']) }
  }
  return null
}

/** The core process as this host sees it: what spawn() returns for a child this host owns. */
export interface CoreChild {
  send(message: Input): void
  onMessage(fn: (message: unknown) => void): void
  onExit(fn: () => void): void
  kill(): void
}

/** A permission request as the core sent it, its fields copied and checked. Only the main process sees these. */
export type HeldRequest = Omit<PermissionRequest, 'member_name'>

export type HostOptions = Partial<typeof DEFAULTS> & {
  spawn: () => CoreChild
  dataDir: string
  legacyPath?: string
  /** Sessions named in a file, for checks only. */
  bindings?: () => unknown
  /** Where the platforms are now. */
  platformPaths?: () => unknown
  /** Whether connecting a platform may put Pivoom's own plugin into it. */
  installPlugins?: boolean
  /** The shell has a browser members may use. */
  browser?: boolean
  /** Read at every start: the user may have chosen another place meanwhile. */
  archiveDir?: () => string
  pageScripts?: boolean
  /** The language the core writes in: what members are told, new session titles. Asked again at every start. */
  language?: () => string
}

interface Session {
  generation: number
  child: CoreChild | null
  ready: boolean
  error: string | null
  timers: Set<Timer>
  events: ClientRequest | null
  startTimer?: Timer
  pingTimer?: ReturnType<typeof setInterval>
  eventTimer?: Timer
  challenge?: string
  instance?: string
  port?: number
  read?: string | null
  write?: string | null
  lastPong?: number
}

export type HostState = { status: 'connecting' | 'ready' | 'stopped'; error: string | null }
type Settle = (result: CommandResult) => void

class CoreHost extends EventEmitter {
  #session: Session | null = null
  #generation = 0
  #restarts: number[] = []
  #state: HostState = { status: 'connecting', error: null }
  #draining: Promise<{ clean: boolean }> | null = null
  #options: typeof DEFAULTS & HostOptions
  #commands = new Map<string, Settle>()
  #permissions = new Map<string, HeldRequest>()
  restartTimer?: Timer

  constructor({ spawn, dataDir, legacyPath, bindings, platformPaths, language, ...options }: HostOptions) {
    super()
    this.#options = { ...DEFAULTS, ...options, spawn, dataDir, legacyPath, bindings, platformPaths, language } as typeof DEFAULTS & HostOptions
  }

  get state(): HostState {
    return { ...this.#state }
  }

  #setState(status: HostState['status'], error: string | null = null) {
    this.#state = { status, error }
    this.emit('state', this.state)
  }

  start() {
    if (this.#session || this.#draining) return
    const o = this.#options
    const session: Session = { generation: ++this.#generation, child: null, ready: false, error: null, timers: new Set(), events: null }
    this.#session = session
    this.#setState('connecting')
    let child: CoreChild
    try {
      child = session.child = o.spawn()
    } catch (error) {
      this.#ended(session, code((error as { code?: unknown } | null)?.code, 'startup_failed'))
      return
    }
    session.startTimer = setTimeout(() => this.#abort(session, 'start_timeout'), o.startTimeout)
    child.onMessage((message) => this.#message(session, message))
    child.onExit(() => this.#ended(session, session.error || 'core_exited'))
  }

  // Ends only the child this host created; the exit event then decides whether to restart.
  #abort(session: Session, reason: string) {
    session.error ||= reason
    session.child?.kill()
  }

  #message(session: Session, raw: unknown) {
    if (session !== this.#session || !raw || typeof raw !== 'object') return
    const message = raw as Input
    const o = this.#options
    if (message.type === 'error') {
      session.error = code(message.code, 'startup_failed')
    } else if (message.type === 'hello' && !session.challenge) {
      if (message.protocol !== PROTOCOL || typeof message.challenge !== 'string' || message.challenge.length < 16) return this.#abort(session, 'bad_handshake')
      session.challenge = message.challenge
      const init: Input = { type: 'init', protocol: PROTOCOL, challenge: message.challenge, data_dir: o.dataDir }
      if (o.legacyPath) init.legacy_path = o.legacyPath
      if (o.bindings) init.bindings = o.bindings()
      if (o.platformPaths) init.platform_paths = o.platformPaths()
      if (o.installPlugins) init.install_plugins = true
      if (o.pageScripts) init.page_scripts = true
      if (o.browser) init.browser = true
      if (o.archiveDir) init.archive_dir = o.archiveDir()
      if (o.language) init.language = o.language()
      session.child?.send(init)
    } else if (message.type === 'ready' && !session.ready) {
      const valid = message.protocol === PROTOCOL && session.challenge && message.challenge === session.challenge &&
        typeof message.instance_id === 'string' && message.instance_id &&
        Number.isInteger(message.port) && (message.port as number) > 0 && (message.port as number) < 65536 &&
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

  #platform(message: Input) {
    if (message.type === 'command.result') {
      const settle = this.#commands.get(message.command_id as string)
      if (!settle) return
      if (message.ok === true) settle({ ok: true, data: pick(Object(message.result), ['state', 'reason', 'earliest', 'allow', 'tier', 'member_id', 'display_name', 'enabled', 'status', 'revision', 'assignment', 'effective', 'items']) as CommandData })
      else settle({ ok: false, error: code(message.error, 'control_failed') })
    } else if (message.type === 'permission.request') {
      const request = pick(message, PERMISSION)
      if (typeof request.challenge !== 'string' || !ID.test(request.challenge) || typeof request.attempt_id !== 'string') return
      this.#permissions.set(request.challenge, request as HeldRequest)
      this.emit('permissions', this.permissions)
    } else if (message.type === 'permission.closed' && this.#permissions.has(message.challenge as string)) {
      const held = this.#permissions.get(message.challenge as string)!
      this.#permissions.delete(message.challenge as string)
      if (message.elsewhere === true) this.emit('elsewhere', { ...held })
      this.emit('permissions', this.permissions)
    } else if (message.type === 'platform.missing' && typeof message.platform === 'string') {
      this.emit('missing', message.platform)
    } else if (message.type === 'browser.ask' && typeof message.id === 'string' && Array.isArray(message.commands)) {
      const by = pick((message.by ?? {}) as Input, ['member_id', 'name', 'space_id'])
      this.emit('browser', { id: message.id, commands: message.commands.map(String), by: { member_id: String(by.member_id), name: String(by.name), space_id: String(by.space_id) } })
    }
  }

  // Waiting requests, oldest first. Text in them comes from a platform: show it as plain text.
  // The requests themselves, for the main process; the same object as long as a request is open.
  get requests(): HeldRequest[] { return [...this.#permissions.values()] }

  get permissions(): HeldRequest[] {
    return [...this.#permissions.values()].map((request) => ({ ...request }))
  }

  #command(fields: Input, wait = this.#options.commandTimeout): Promise<CommandResult> {
    const session = this.#session
    if (!session || !session.ready || this.#draining) return Promise.resolve({ ok: false, error: 'core_unavailable' })
    const command_id = randomUUID()
    return new Promise((resolve) => {
      const settle: Settle = (result) => {
        clearTimeout(timer)
        this.#commands.delete(command_id)
        resolve(result)
      }
      // No answer is not a refusal: the caller must re-read the state instead of assuming either way.
      const timer = setTimeout(() => settle({ ok: false, error: 'command_unconfirmed' }), wait)
      this.#commands.set(command_id, settle)
      session.child?.send({ ...fields, instance_id: session.instance, command_id })
    })
  }

  async control(input: unknown): Promise<CommandResult> {
    let fields
    try { fields = controlFields(input) } catch (error) {
      if (error instanceof BadInput) return { ok: false, error: 'invalid_input', field: error.message }
      throw error
    }
    return this.#command(fields)
  }

  // Main process only. The answer is bound to the exact request the user was shown.
  async decide(challenge: string, allow: unknown, here = false): Promise<CommandResult> {
    const request = this.#permissions.get(challenge)
    if (!request || typeof allow !== 'boolean') return { ok: false, error: 'request_closed' }
    const result = await this.#command({ type: 'permission.decide', challenge, attempt_id: request.attempt_id, allow, ...(allow && here && request.can_allow_here === true ? { scope: 'here' } : {}) })
    if (this.#permissions.delete(challenge)) this.emit('permissions', this.permissions)
    return result
  }

  // Main process only: where the platforms' programs are now, found by looking at the machine again.
  setPlatformPaths(paths: Record<string, string>): Promise<CommandResult> {
    return this.#command({ type: 'platform.paths', paths })
  }

  // Main process only: what came of something a member asked the browser for.
  browserResult(id: string, result: object): Promise<CommandResult> {
    return this.#command({ type: 'browser.result', id, result })
  }

  // Main process only: new messages on a watched page. Refused while the member cannot be reached.
  browserNews(space_id: string, member_id: string, items: { name: string | null; text: string }[]): Promise<CommandResult> {
    return this.#command({ type: 'browser.news', space_id, member_id, items })
  }

  // Main process only: the folders were copied to another place; the core writes there from now on.
  moveArchive(dir: string): Promise<CommandResult> {
    return this.#command({ type: 'archive.place', dir })
  }

  // Main process only: the user chose another language. A core that is down gets it when it starts.
  setLanguage(language: string): Promise<CommandResult> {
    return this.#command({ type: 'language.set', language })
  }

  // Main process only, after the user confirms in a native dialog.
  setTier({ space_id, member_id, binding_rev, policy_rev }: Pick<NativeMember, 'space_id' | 'member_id' | 'binding_rev' | 'policy_rev'>, tier: string): Promise<CommandResult> {
    if (!TIERS.includes(tier)) return Promise.resolve({ ok: false, error: 'invalid_input' })
    return this.#command({ type: 'permission.mode', space_id, member_id, binding_rev, policy_rev, tier })
  }

  // Main process only, after the user said yes in a native dialog: one session of the user's own, for one member.
    allowSession({ request_id, member_id, revision }: { request_id: string; member_id: string; revision: number }) {
      return this.#command({ type: 'session.allow', request_id, member_id, revision })
    }

    // Main process only, after the user confirms in a native dialog that a member may be
    // assigned the user's own session. The page's setSessionAssignment is refused for a
    // new user-owned target; it may only change lock/cancel an already authorized directive.
    async assignSession(input: { space_id: unknown; member_id: unknown; session_key: unknown; locked: unknown; expected_revision: unknown }): Promise<CommandResult> {
      try {
        const space_id = opaque(input?.space_id, 'space_id')
        const member_id = opaque(input?.member_id, 'member_id')
        const session_key = opaque(input?.session_key, 'session_key')
        check(typeof input?.locked === 'boolean', 'locked')
        check(typeof input?.expected_revision === 'number' && Number.isSafeInteger(input.expected_revision) && input.expected_revision >= 0, 'expected_revision')
        return await this.#command({ type: 'session.assign', space_id, member_id, session_key, locked: input.locked, expected_revision: input.expected_revision })
      } catch (error) {
        if (error instanceof BadInput) return { ok: false, error: 'invalid_input' }
        throw error
      }
    }

    // Main process only, after the user picked the folder in the system's own dialog and confirmed it, or took it back.
    async setFolder(input: { space_id: unknown; folder: string | null; expected: string | null }): Promise<CommandResult> {
      try {
        return await this.#command({ type: 'folder.set', space_id: opaque(input?.space_id, 'space_id'), folder: input.folder, expected: input.expected })
      } catch (error) {
        if (error instanceof BadInput) return { ok: false, error: 'invalid_input' }
        throw error
      }
    }

    // Main process only, after its native confirmation of a risky customization value
    // (userSessionAsk:'never' or permissionDrift:'restore'). Ordinary page writes cannot send this.
    async writeSessionCustomizationTrusted(input: Input): Promise<CommandResult> {
      try {
        const spec = CALLS.writeSessionCustomization(input)
        return await this.#command({ type: 'customization.write', ...(spec.body as Input) })
      } catch (error) {
        if (error instanceof BadInput) return { ok: false, error: 'invalid_input' }
        throw error
      }
    }

  // Main process only, after the user confirmed what is shared with whom, or that something is to be forgotten.
  async changeMemory(input: Input, action: string): Promise<CommandResult> {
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
  controlWork(raw: unknown): CommandResult | Promise<CommandResult> {
    const input = (raw ?? {}) as Input
    let fields: Input
    try {
      check(oneOf(['assign', 'close', 'add_item', 'pause', 'resume', 'check'], raw && input.action), 'action')
      check(Number.isSafeInteger(input.generation) && (input.generation as number) >= 0, 'generation')
      fields = { space_id: opaque(input.space_id, 'space_id'), work_id: opaque(input.work_id, 'work_id'), generation: input.generation, action: input.action }
      if (input.action === 'add_item') fields.text = text(input.text,240,'text')
      if (input.action === 'check') {
        fields.member_id = opaque(input.member_id, 'member_id')
        fields.result_message_id = opaque(input.result_message_id, 'result_message_id')
      }
      if (input.action === 'assign') fields.owner_id = opaque(input.owner_id, 'owner_id')
    } catch (error) {
      if (error instanceof BadInput) return { ok: false, error: 'invalid_input', field: error.message }
      throw error
    }
    return this.#command({ type: 'work.control', ...fields })
  }

  // Main process only: opening a room to all members and deleting one come after the user said yes in a native dialog.
  setRoomVisibility(input: { space_id: unknown; visibility: unknown; revision: unknown }): CommandResult | Promise<CommandResult> {
    if (input.visibility !== 'all' && input.visibility !== 'members') return { ok: false, error: 'invalid_input' }
    return this.#onRoom('room.visibility', input, { visibility: input.visibility })
  }
  deleteRoom(input: { space_id: unknown; revision: unknown }): CommandResult | Promise<CommandResult> { return this.#onRoom('room.delete', input) }
  #onRoom(type: string, input: { space_id: unknown; revision: unknown }, more: Input = {}): CommandResult | Promise<CommandResult> {
    if (!Number.isSafeInteger(input.revision)) return { ok: false, error: 'invalid_input' }
    try {
      return this.#command({ type, space_id: opaque(input.space_id, 'space_id'), revision: input.revision, ...more })
    } catch (error) {
      if (error instanceof BadInput) return { ok: false, error: 'invalid_input' }
      throw error
    }
  }

  // Main process only: letting in a member whose platform allows non-commercial use alone comes after the user's yes.
  setMemberPlace(input: { space_id: unknown; member_id: unknown; on: boolean }): CommandResult | Promise<CommandResult> { return this.#about('place.set', input, ['space_id', 'member_id'], { on: input.on }) }
  setRoomMoney(input: { space_id: unknown; on: boolean }): CommandResult | Promise<CommandResult> { return this.#about('room.money', input, ['space_id'], { on: input.on }) }
  releaseConversation(input: { space_id: unknown; member_id: unknown }): CommandResult | Promise<CommandResult> { return this.#about('conversation.release', input, ['space_id', 'member_id']) }
  #about(type: string, input: Input, ids: string[], more: Input = {}): CommandResult | Promise<CommandResult> {
    try { return this.#command({ type, ...Object.fromEntries(ids.map((name) => [name, opaque(input[name], name)])), ...more }) } catch (error) {
      if (error instanceof BadInput) return { ok: false, error: 'invalid_input' }
      throw error
    }
  }

  // Main process only. Turning on comes after the user said yes to the risk in a native dialog; off needs no question.
  setDesktopLink({ platform, enabled, revision }: { platform: unknown; enabled: unknown; revision: unknown }): CommandResult | Promise<CommandResult> {
    if (typeof platform !== 'string' || !/^[a-z0-9-]{1,32}$/.test(platform) || typeof enabled !== 'boolean' || !Number.isSafeInteger(revision)) return { ok: false, error: 'invalid_input' }
    // Turning on waits for the core's first check of the desktop program, which may take up to 90 s; off answers at once.
    return this.#command({ type: 'desktop.link', platform, enabled, revision }, enabled ? this.#options.connectTimeout : this.#options.commandTimeout)
  }

  // Main process only: the page never has a key. It goes to the core over the process channel, not over HTTP.
  setUsageKey(provider: string, key: string | null): CommandResult | Promise<CommandResult> {
    if (!/^[a-z][a-z0-9_-]{0,31}$/.test(provider) || (key !== null && (typeof key !== 'string' || !key))) return { ok: false, error: 'invalid_input' }
    return this.#command({ type: 'usage.key', provider, key })
  }

  setMemorySharing(share_direct: unknown, revision: number) {
    return this.#command({ type: 'memory.settings', share_direct: share_direct === true, revision })
  }

  // Main process only, like every answer about what a member may do.
  listAllowed(member_id: unknown): Promise<CommandResult> {
    return typeof member_id === 'string' && ID.test(member_id) ? this.#command({ type: 'listAllowed', member_id }) : Promise.resolve({ ok: false, error: 'invalid_input' })
  }

  revokeAllowed(allowed_id: unknown): Promise<CommandResult> {
    return typeof allowed_id === 'string' && ID.test(allowed_id) ? this.#command({ type: 'revokeAllowed', allowed_id }) : Promise.resolve({ ok: false, error: 'invalid_input' })
  }

  // Taking it back needs no question. It stays here all the same, so that nothing but the shell changes who may use what.
  revokeSession({ key, member_id, revision }: { key: string; member_id: unknown; revision: number }) {
    return this.#command({ type: 'session.revoke', key, member_id, revision })
  }

  // Main process only, after the user confirmed in the shell's own window. The core starts the platform, says one
  // sentence and waits for the answer. Never repeated by itself: a lost answer may still have connected.
  // Only the platform is named. Which session the member then works in is the member's own choice.
  connect({ platform, expires_at, member_id, binding_rev }: { platform: string; expires_at: string; member_id?: string; binding_rev?: number | null }): Promise<CommandResult> {
    if (!PLATFORM.test(platform)) return Promise.resolve({ ok: false, error: 'invalid_input' })
    return this.#command({ type: 'member.connect', platform, expires_at, purpose: 'chat', ...(member_id ? { member_id, binding_rev } : {}) }, this.#options.connectTimeout)
  }

  renew({ member_id, binding_rev, expires_at }: { member_id: string; binding_rev: number | null; expires_at: string }) {
    return this.#command({ type: 'member.renew', member_id, binding_rev, expires_at }, this.#options.connectTimeout)
  }

  // The same session and the same permissions again, after the connection broke. Nothing is sent twice.
  reconnect({ space_id, member_id, binding_rev }: { space_id: unknown; member_id: string; binding_rev: number | null }) {
    return this.#command({ type: 'control', action: 'reconnect', space_id, member_id, binding_rev }, this.#options.connectTimeout)
  }

  disconnect({ member_id, binding_rev }: { member_id: string; binding_rev: number | null }) {
    return this.#command({ type: 'member.disconnect', member_id, binding_rev })
  }

  #keepAlive(session: Session) {
    const o = this.#options
    const ping = () => session.child?.send({ type: 'ping', instance_id: session.instance })
    session.lastPong = Date.now()
    let lastTick = Date.now()
    ping()
    session.pingTimer = setInterval(() => {
      const now = Date.now()
      // The computer slept: neither side could run, so give the core a fresh chance to answer.
      if (now - lastTick > o.pingEvery * 2.5) this.#woke(session)
      lastTick = now
      if (now - (session.lastPong ?? 0) > o.pongTimeout) return this.#abort(session, 'core_unresponsive')
      ping()
    }, o.pingEvery)
  }

  // After a sleep neither the last answer nor the open event stream says anything: ask at once, and read afresh.
  #woke(session: Session) {
    session.lastPong = Date.now()
    if (session.events) session.events.destroy()
  }

  wake() {
    const session = this.#session
    if (!session || !session.ready) return
    this.#woke(session)
    session.child?.send({ type: 'ping', instance_id: session.instance })
  }

  #ended(session: Session, reason: string) {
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
    if (FATAL.has(reason) || this.#restarts.length >= o.restartDelays.length) return this.#setState('stopped', reason)
    const delay = o.restartDelays[this.#restarts.length]
    this.#restarts.push(now)
    this.#setState('connecting', reason)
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
      const child = session?.child
      if (!session || !child) return resolve({ clean: true })
      let clean = true
      const timer = setTimeout(() => { clean = false; child.kill() }, this.#options.drainTimeout)
      child.onExit(() => { clearTimeout(timer); resolve({ clean }) })
      if (session.ready) child.send({ type: 'drain', instance_id: session.instance })
      else child.kill()
    })
    return this.#draining
  }

  #headers(session: Session, token: string | null | undefined): Record<string, string | number> {
    return { Authorization: `Bearer ${token}`, 'X-Pivoom-Instance': session.instance ?? '' }
  }

  // Resolves to { ok, status, data } or { ok: false, status, error }; never rejects.
  async call<N extends CallName>(name: N, input: unknown = {}): Promise<CallResult<CallData<N>>> {
    if (!Object.hasOwn(CALLS, name)) return { ok: false, status: 0, error: 'unknown_call' }
    let spec: Spec
    try {
      check(input && typeof input === 'object' && !Array.isArray(input), 'input')
      spec = (CALLS[name] as (input: Input) => Spec)(input as Input)
    } catch (error) {
      if (error instanceof BadInput) return { ok: false, status: 400, error: 'invalid_input', field: error.message }
      throw error
    }
    const session = this.#session
    if (!session || !session.ready || this.#draining) return { ok: false, status: 0, error: 'core_unavailable' }
    const result = await this.#request(session, spec)
    // An answer from a previous core instance must not overwrite newer state.
    return session === this.#session ? result as CallResult<CallData<N>> : { ok: false, status: 0, error: 'core_restarted' }
  }

  #request(session: Session, { method, path, body, raw, binary, headers: extra, wait }: Spec): Promise<CallResult<unknown>> {
    return new Promise((resolve) => {
      const fail = (error: string, status = 0) => resolve({ ok: false, status, error })
      const payload = raw || (body ? Buffer.from(JSON.stringify(body)) : null)
      const headers = this.#headers(session, method === 'GET' ? session.read : session.write)
      if (payload) Object.assign(headers, extra, { 'Content-Type': raw ? 'application/octet-stream' : 'application/json', 'Content-Length': payload.length })
      const req = http.request({ host: '127.0.0.1', port: session.port, method, path: PREFIX + path, headers, agent: false }, (res) => {
        const chunks: Buffer[] = []
        let size = 0
        res.on('data', (chunk: Buffer) => {
          size += chunk.length
          if (size > MAX_BODY) { fail('response_too_large'); req.destroy() } else chunks.push(chunk)
        })
        res.on('error', () => fail('core_unreachable'))
        res.on('end', () => {
          const status = res.statusCode ?? 0
          if (binary && status === 200) return resolve({ ok: true, status: 200, data: { bytes: new Uint8Array(Buffer.concat(chunks)), media_type: String(res.headers['content-type'] || '') } })
          let data: unknown
          try { data = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { return fail('bad_response', status) }
          if (status >= 200 && status < 300) return resolve({ ok: true, status, data })
          fail(code((data as Input | null)?.error, 'core_error'), status)
        })
      })
      req.setTimeout(wait || this.#options.requestTimeout, () => { fail('timeout'); req.destroy() })
      req.on('error', () => fail('core_unreachable'))
      req.end(payload || undefined)
    })
  }

  // The core replays nothing; every connection starts with snapshot.reset and the page reloads.
  #subscribe(session: Session) {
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
      res.on('data', (chunk: string) => {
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

  #frame(session: Session, frame: string) {
    if (session !== this.#session) return
    const data = frame.split('\n').filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trimStart()).join('\n')
    if (!data) return
    let parsed: Input | null
    try { parsed = JSON.parse(data) } catch { return }
    if (!parsed || parsed.instance_id !== session.instance) return
    const event = trimEvent(parsed)
    if (event) this.emit('event', event)
  }
}

const api = { CoreHost, TIERS, CALL_NAMES: Object.keys(CALLS) }
/** What require('./core-host.cts') gives. */
export type CoreHostModule = typeof api
module.exports = api
