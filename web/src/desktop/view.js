// Plain-language wording for core states. Pure functions, no DOM, so Node can test them.
// Never claim more than the core reports: a request to stop is not "stopped".
import { stripMarkdown } from './markdown.js'
import { list, partsText, t, tag, tr } from '../i18n/index.ts'

const CORE = {
  connecting: t('view.core.connecting'),
  ready: t('view.core.ready'),
  stopped: t('view.core.stopped'),
}
const STOPPED = {
  already_running: t('view.core.already_running'),
  migration_failed: t('view.core.migration_failed'),
  memory_in_repository: t('view.core.in_repository'),
}

export function coreText({ status, error } = {}) {
  return (status === 'stopped' && STOPPED[error]) || CORE[status] || CORE.connecting
}

const MEMBER = { loading: t('view.member.loading'), ready: t('view.member.ready'), busy: t('view.busy'), paused: t('view.member.paused'), unknown: t('view.member.unknown'), unavailable: t('view.member.unavailable') }
const REASON = { expired: t('view.member.expired'), not_connected: t('view.member.not_connected'), platform_unavailable: t('view.member.no_platform'), conversation_away: t('view.member.conversation_away') }
// Closing it elsewhere is up to the user, so the short word says that too.
/**
 * A member as it is in the place on screen, on top of what the lobby knows of it. What only holds for the lobby stays there.
 * @template {{ member_id: string, binding?: unknown, native_permissions?: unknown, closed_here?: boolean, deferred?: boolean, working_in?: string }} M
 * @param {M | undefined} known @param {M} member @returns {M}
 */
export function memberHere(known, member) {
  const { closed_here: _, ...lobby } = known ?? {}
  // A session of its own for this space starts with the first message; until then only the one in the lobby exists.
  const borrowed = member.deferred && known ? { binding: known.binding, native_permissions: known.native_permissions } : {}
  return /** @type {M} */ ({ ...lobby, ...member, ...borrowed })
}

// It takes nothing new until its quota is back: used up, or at the line the user drew.
const outOfQuota = (member) => Boolean(member?.quota_guard?.stopped) && (member.state === 'ready' || member.state === 'unknown' && member.reason === 'usage_limit')
function quotaWait(member) {
  const guard = member.quota_guard, name = member.display_name
  const back = guard.resets_at ? t('view.wait.quota_back', { time: timeText(guard.resets_at) }) : ''
  return (guard.refused || (guard.limit ?? 100) >= 100 ? t('view.wait.quota', { name }) : t('view.wait.quota_line', { name, limit: guard.limit })) + (back && t('view.route.stop') + back)
}

/** place: the other space it is at work in.
 * @param {any} binding @param {{kind:string,title?:string}|null} [place] */
export const memberState = (binding, place = null) => (binding ? binding.closed_here ? t('view.member.closed_here') : (place && binding.state === 'ready' ? place.kind === 'direct' ? t('view.member.in_direct') : t('view.member.in_room', { room: place.kind === 'lobby' ? t('chat.app.lobby') : place.title }) : '') || (binding.session_wait === 'open_elsewhere' && binding.state !== 'unavailable' ? t('view.member.open_elsewhere') : '') || REASON[binding.reason] || (outOfQuota(binding) ? binding.quota_guard.refused || (binding.quota_guard.limit ?? 100) >= 100 ? t('view.member.quota') : t('view.member.quota_line') : '') || (binding.state === 'ready' && binding.background_work ? t('view.member.background') : '') || MEMBER[binding.state] || t('view.member.unclear') : t('view.member.not_connected'))

const UNAVAILABLE = {
  expired: (name) => t('view.gone.expired', { name }),
  invalid_binding: (name) => t('view.gone.invalid_binding', { name }),
  binding_conflict: (name) => t('view.gone.binding_conflict', { name }),
  load_failed: (name) => t('view.gone.load_failed', { name }),
  native_permission_mismatch: (name) => t('view.gone.permission_mismatch', { name }),
  not_connected: (name) => t('view.gone.not_connected', { name }),
  platform_unavailable: (name) => t('view.gone.no_platform', { name }),
  connection_lost: (name) => t('view.gone.connection_lost', { name }),
  conversation_away: (name) => t('view.gone.conversation_away', { name }),
}
const BROKEN = new Set(['load_failed', 'connection_lost'])
export const canReconnect = (member) => member?.state === 'unavailable' && BROKEN.has(member.reason)

const WITHHELD = {
  mixed: t('view.withheld.mixed'),
  invalid_answer: t('view.withheld.invalid_answer'),
  change_unconfirmed: t('view.withheld.change_unconfirmed'),
  no_outward_answer: t('view.withheld.no_answer'),
  answer_too_long: t('view.withheld.too_long'),
  completed_before_cancel: t('view.withheld.completed'),
}
const ENDED = { max_tokens: t('view.ended.max_tokens'), max_turn_requests: t('view.ended.max_steps'), refusal: t('view.ended.refusal'), platform_failed: t('view.ended.failed'), conversation_away: t('view.ended.conversation_away'), approval_incomplete: t('view.ended.approval') }

// Handed over in the person's own window, and what became of it is not known. It is never asked for twice by itself.
const UNRESOLVED = { conversation_quiet: 'view.turn.quiet', conversation_closed: 'view.turn.closed', conversation_unclear: 'view.turn.unclear' }

export const ACTIVE = new Set(['submitted', 'running'])

// { text, warn, actions } for one attempt, or null when the reply itself already says it all.
export function attemptView(attempt, name) {
  const { state, reason, control, amendment_state: amended, checkpoint } = attempt
  if (ACTIVE.has(state)) {
    let text = attempt.resumed_from ? t('view.turn.resuming', { name }) : state === 'running' ? t('view.turn.running', { name }) : t('view.turn.submitted', { name })
    if (amended === 'requested') text += t('view.turn.amend_sent')
    if (amended === 'unconfirmed') text += t('view.turn.amend_unconfirmed')
    if (control === 'stop_now') return { text: t('view.turn.stop_now', { name }), actions: [] }
    if (control === 'stop_checkpoint') return { text: t('view.turn.stop_checkpoint', { name }), actions: ['stop_now'] }
    return { text, warn: amended === 'unconfirmed', actions: ['amend', 'stop_checkpoint', 'stop_now'] }
  }
  const saved = checkpoint ? t('view.turn.saved', { progress: checkpoint.progress, next: checkpoint.next }) : ''
  // control is cleared when the user lets the member go on. That alone never redoes what was stopped, so ask for it.
  if (state === 'stopped' && control) return { text: t('view.turn.stopped', { saved }).trim(), actions: [] }
  if (state === 'stopped') return { text: checkpoint ? t('view.turn.stopped_here', { saved }) : t('view.turn.stopped_unfinished', { name }), next: checkpoint?.next, actions: ['go_on'] }
  if (state === 'legitimate_silence') return { text: t('view.turn.silent', { name }), actions: [] }
  if (state === 'withheld' && attempt.reply_message_id) return { text: t('view.turn.reply_unclear', { name }), actions: [] }
  if (state === 'withheld') return { text: t('view.turn.withheld', { name, why: WITHHELD[reason] || t('view.withheld.unknown') }), warn: true, actions: [] }
  if (state === 'ended_without_reply' && reason === 'approval_declined') return { text: t('view.turn.declined', { name }), actions: [] }
  if (state === 'ended_without_reply' && reason === 'claim_declined') return { text: t('view.turn.claimed_elsewhere', { name }), actions: [] }
  if (state === 'ended_without_reply') return { text: t('view.turn.no_reply', { name, why: ENDED[reason] || t('view.ended.unknown') }), warn: true, actions: [] }
  if (state === 'settled') return { text: t('view.turn.settled'), actions: [] }
  // The core goes on by itself, twice at most; after that a word from the user starts it again.
  if (state === 'unknown_outcome' && reason === 'usage_limit' && (attempt.auto_resume_count ?? 0) < 2) return { text: t('view.turn.quota_wait', { name }), actions: ['settle'] }
  if (state === 'unknown_outcome' && UNRESOLVED[reason]) return { text: t(UNRESOLVED[reason], { name }), warn: true, actions: ['go_on', 'settle'] }
  if (state === 'unknown_outcome' && (attempt.auto_resume_count ?? 0) < 2) return { text: t('view.turn.will_resume', { name }), actions: ['settle'] }
  if (state === 'unknown_outcome') return { text: t('view.turn.unknown', { name }), warn: true, actions: ['go_on', 'settle'] }
  if (reason === 'redacted') return { text: t('view.turn.redacted'), actions: [] }
  return null
}

// Why a member cannot take part right now; '' when it can, or is merely busy (messages queue for it).
export function memberProblem(member) {
  const name = member.display_name
  if (member.state === 'paused') return t('view.wait.paused', { name })
  if (outOfQuota(member)) return quotaWait(member)
  if (member.state === 'unknown') return t('view.wait.unknown', { name })
  if (member.state === 'unavailable') return (UNAVAILABLE[member.reason] || (() => t('view.wait.unavailable', { name })))(name)
  return ''
}

const names = (members) => list(members.map((member) => member.display_name))

// One line under the input: who will see this message. The core decides; the page only explains the approved rule.
/** @typedef {{ member_id: string, display_name: string, state?: string }} Named */
/**
 * @param {Partial<import('../../../shared/index.mts').Space> | null | undefined} space
 * @param {Named[]} members
 * @param {Named[]} mentioned
 * @param {{ away?: Named[], outside?: Named[], quoted?: Named | null | undefined | false | '', files?: { images: unknown } | null, privateOnly?: boolean }} [options]
 * @returns {string}
 */
export function routeText(space, members, mentioned, { away = [], outside = [], quoted = null, files = null, privateOnly = false } = {}) {
  // Asked for by name while out of quota, it reads this only later; not asked, the others are there for it.
  const asked = !space || space.state === 'archived' ? [] : space.kind === 'direct' ? members : mentioned.length ? mentioned : quoted ? [quoted] : []
  const route = [routeOf(space, members, mentioned, { away, outside, quoted, privateOnly }), ...asked.filter(outOfQuota).map(quotaWait)].filter(Boolean).join(t('view.route.stop'))
  if (!files || !members.length || space?.state === 'archived') return route
  // Only those who get the full text get what is attached.
  const readers = space.kind === 'direct' ? members : mentioned.length ? mentioned : quoted ? [quoted] : []
  if (!readers.length) return t('view.route.files_need_mention')
  if (!files.images) return route
  const warnings = []
  for (const [reason, key] of [['image_model_unsupported', 'view.route.no_images'], ['image_transport_unsupported', 'view.route.image_transport'], ['image_unknown', 'view.route.image_unknown']]) {
    const affected = readers.filter((member) => member.image_input_reason === reason)
    if (affected.length) warnings.push(t(key, { who: names(affected) }))
  }
  return warnings.join(' ') || route
}

function routeOf(space, members, mentioned, { away, outside, quoted, privateOnly }) {
  if (!space) return ''
  if (space.state === 'archived') return t('view.route.archived')
  if (space.kind === 'direct') return members.length ? (privateOnly ? t('view.route.private', { who: names(members) }) : t('view.route.direct', { who: names(members) })) : ''
  const missed = [away.length ? t('view.route.away', { who: names(away) }) : '', outside.length ? t('view.route.invited', { who: names(outside) }) : ''].filter(Boolean).join(t('view.route.stop'))
  if (!members.length) return missed || t('view.route.nobody')
  if (mentioned.length) return t('view.route.mentioned', { who: names(mentioned), others: mentioned.length < members.length ? t('view.route.others_summary') : '', missed: missed && t('view.route.stop') + missed })
  if (missed) return missed
  if (quoted) return t('view.route.quoted', { name: quoted.display_name })
  return members.length === 1 ? t('view.route.one', { who: names(members) }) : t('view.route.open')
}

// Asked of this member directly, so staying quiet deserves a word. Anyone else may simply not join in.
const ADDRESSED = new Set(['mention', 'owner', 'direct'])

// Why a member with something to do is not at it yet. It goes on by itself.
const WAIT = {
  busy: (name) => t('view.queue.session_busy', { name }),
  open_elsewhere: (name) => t('view.queue.session_open_elsewhere', { name }),
  session_unavailable: (name) => t('view.queue.session_unavailable', { name }),
  folder_unavailable: (name) => t('view.queue.folder', { name }),
  conversation_needed: (name) => t('view.queue.conversation', { name }),
  desktop_off: (name) => t('view.queue.desktop_off', { name }),
  quota_exhausted: (name) => t('view.queue.quota', { name }),
  quota_limit: (name) => t('view.queue.quota', { name }),
}

const HELD = {
  busy: (name) => t('view.queue.busy', { name }),
  paused: (name) => t('view.queue.paused', { name }),
  unknown: (name) => t('view.queue.unknown', { name }),
  unavailable: (name) => t('view.queue.unavailable', { name }),
}

const PUT = {
  sending: (name) => t('view.told.interject_sending', { name }),
  in: (name) => t('view.told.interject_in', { name }),
  unsure: (name) => t('view.told.interject_unsure', { name }),
}
const NOT_PUT = {
  unsupported: (name) => t('view.interject.unsupported', { name }),
  restart: (name) => t('view.interject.restart', { name }),
  elsewhere: (name) => t('view.interject.elsewhere', { name }),
  session_busy: (name) => t('view.interject.session_busy', { name }),
  not_at_work: (name) => t('view.interject.not_at_work', { name }),
  own_turn: (name) => t('view.interject.own_turn', { name }),
  away: (name) => t('view.interject.away', { name }),
}
/** What putting a message into the work under way came to, member by member. */
export const interjectText = (results, nameOf) => results.map(({ member_id, reason }) =>
  reason ? (NOT_PUT[reason] || NOT_PUT.not_at_work)(nameOf(member_id)) : PUT.sending(nameOf(member_id))).join(t('view.interject.join'))

const TOGETHER = (name) => t('view.told.together', { name })
const SEEN = (name) => t('view.told.seen', { name })
const PASSED = (name) => t('view.told.passed', { name })

// Rows shown under a message: only members this message woke (wake). Others just find it in their inbox,
// which stays in the detail page. messages and members are those of the same space.
/** One line under a message. A line with buttons belongs to one member's attempt (attempt_id, member_id, message_id). */
/** @typedef {{ text: string, actions: string[], warn?: boolean, attempt_id?: string, member_id?: string, message_id?: string, next?: string | null }} DeliveryRow */
/**
 * @param {import('../../../shared/index.mts').Message} message
 * @param {{ attempts: import('../../../shared/index.mts').Attempt[], messages: import('../../../shared/index.mts').Message[], members: { member_id: string, state?: string, session_wait?: string }[], nameOf: (id: string) => string, human: string, outside?: string[], offline?: boolean }} context
 * @returns {DeliveryRow[]}
 */
// What the user said shows what became of it for everyone. Words from a member or from Pivoom itself set members to work
// just as well: there only the work going on and what went wrong are shown, not who has read them.
export function deliveryRows(message, context) {
  if (message.status === 'posted') return rowsFor(message, context)
  if (!message.deliveries?.some((entry) => entry.wake && entry.attempt_id)) return []
  return rowsFor(message, context).filter((row) => row.attempt_id && (row.warn || ACTIVE.has(context.attempts.find((entry) => entry.attempt_id === row.attempt_id)?.state)))
}
function rowsFor(message, { attempts, messages, members, nameOf, human, outside = [], offline = false }) {
  const rows = []
  // Members in the same situation share one line, and whoever has read it still says so: a hint never just disappears.
  const lines = new Map()
  const join = (words, name) => {
    if (!lines.has(words)) { lines.set(words, []); rows.push({ words, actions: [] }) }
    lines.get(words).push(name)
  }
  for (const { member_id, wake, state, attempt_id, interject: put } of message.deliveries) {
    if (!wake) continue
    const name = nameOf(member_id)
    const attempt = attempt_id && attempts.find((item) => item.attempt_id === attempt_id)
    if (attempt) {
      // Put into work already going on: that work keeps its line and buttons where it began.
      if (put) {
        if (ACTIVE.has(attempt.state)) rows.push({ text: PUT[put](name), warn: put === 'unsure', actions: [] })
        else if (put === 'in' && ['replied', 'legitimate_silence'].includes(attempt.state)) join(SEEN, name)
        else rows.push({ text: put === 'in' ? t('view.told.interject_with', { name }) : PUT.unsure(name), warn: put !== 'in', actions: [] })
        continue
      }
      // Several messages can share one attempt; only the newest one carries its progress and buttons.
      const newest = messages.findLast((item) => item.deliveries?.some((entry) => entry.attempt_id === attempt_id && entry.wake && !entry.interject))
      if (newest === message && attempt.approval_reason === 'approval_incomplete') {
        rows.push({ text: t('view.told.approval_hidden', { name }), warn: true, actions: [] })
      }
      if (newest === message && attempt.approval_reason === 'permission_hook_waiting') {
        rows.push({ text: t('view.told.approval_elsewhere', { name }), warn: true, actions: [] })
      }
      if (newest !== message) {
        if (ACTIVE.has(attempt.state)) join(TOGETHER, name)
        else if (['replied', 'legitimate_silence'].includes(attempt.state)) join(SEEN, name)
        else rows.push({ text: t('view.told.merged', { name }), actions: [] })
      } else if (offline && ACTIVE.has(attempt.state)) {
        // Away from the core nobody knows whether this is still going on.
        rows.push({ text: t('view.told.core_down', { name }), actions: [] })
      } else if (attempt.state === 'legitimate_silence' && wake === 'talk') {
        // Nothing to add is how a talk comes to its end: no line for each.
      } else if (attempt.state === 'legitimate_silence' && !ADDRESSED.has(wake)) {
        join(PASSED, name)
      } else {
        const view = attemptView(attempt, name)
        const again = view?.actions.includes('go_on') && messages.some((item) => item.status === 'posted' && item.reply_to_message_id === message.message_id && item.deliveries?.some((entry) => entry.member_id === member_id && entry.wake))
        if (again) rows.push({ text: t('view.told.resumed', { name }), actions: [] })
        else if (view) rows.push({ ...view, attempt_id, member_id, message_id: message.message_id })
      }
    } else if (state === 'queued') {
      const who = members.find((item) => item.member_id === member_id)
      const held = WAIT[who?.session_wait] || HELD[who?.state]
      if (held) join(held, name)
    } else if (state === 'blocked' && message.author_id && human && message.author_id !== human) rows.push({ text: t('view.told.blocked_room', { name }), actions: [] })
    else if (state === 'blocked') rows.push({ text: t('view.told.blocked', { name }), warn: true, actions: [] })
  }
  rows.push(...missedFiles(message, nameOf))
  for (const row of rows) if (row.words) { row.text = row.words(list(lines.get(row.words))); delete row.words }
  for (const id of message.mentioned_member_ids) {
    if (!message.deliveries.some((entry) => entry.member_id === id)) rows.push(outside.includes(id) ? { text: t('view.told.invited', { name: nameOf(id) }), actions: [] } : { text: t('view.told.missed', { name: nameOf(id) }), warn: true, actions: [] })
  }
  if (!message.deliveries.length && !message.mentioned_member_ids.length) rows.push({ text: t('view.told.nobody'), actions: [] })
  return rows
}

const LEFT_OUT = { image_format: t('view.left.image_format'), image_transport_unsupported: t('view.left.image_transport_unsupported'), image_unsupported: t('view.left.image_unknown'), image_model_unsupported: t('view.left.image_unsupported'), image_unknown: t('view.left.image_unknown'), image_limit: t('view.left.image_limit'), text_limit: t('view.left.text_limit'), local_only: t('view.left.local_only'), attachment_missing: t('view.left.missing') }
// Who was not given what is attached, once the core has put the message together. That something was put in is no proof
// that the platform took it, so nothing is claimed then.
function missedFiles(message, nameOf) {
  const told = (message.deliveries || []).filter((entry) => entry.attachment_inputs?.length)
  const reasons = (entry) => [...new Set(entry.attachment_inputs.filter((input) => input.mode === 'omitted').map((input) => input.reason))]
  const rows = told.filter((entry) => entry.mode === 'full' && reasons(entry).length).map((entry) => ({ text: t('view.told.files_partial', { name: nameOf(entry.member_id), why: reasons(entry).map((reason) => LEFT_OUT[reason] || t('view.left.unknown')).join(t('view.left.join')) }), warn: true, actions: [] }))
  const others = told.filter((entry) => entry.mode !== 'full' && entry.wake)
  if (others.length && !told.some((entry) => entry.mode === 'full')) rows.push({ text: t('view.told.files_summary', { who: list(others.map((entry) => nameOf(entry.member_id))) }), actions: [] })
  return rows
}

const STEP = { submitted: t('view.step.submitted'), running: t('view.step.running'), replied: t('view.step.replied'), legitimate_silence: t('view.step.silent'), withheld: t('view.step.withheld'), ended_without_reply: t('view.step.ended'), stopped: t('view.step.stopped'), unknown_outcome: t('view.step.unknown'), resumed: t('view.step.resumed'), settled: t('view.step.settled'), included: t('view.step.included'), blocked: t('view.step.blocked') }
export function deliveryDetail({ mode, wake, state }) {
  const got = mode === 'full' ? t('view.got.full') : mode === 'duty' ? t('view.got.duty') : wake ? t('view.got.wake') : t('view.got.later')
  return { got, step: state === 'queued' ? (wake ? t('view.step.queued') : t('view.step.not_seen')) : STEP[state] || t('view.step.unclear') }
}

export const TIERS = [
  { id: 'observe', name: t('view.tier.observe'), short: t('view.tier.observe_short'), opens: t('view.tier.opens_read'), asks: '', blocks: t('view.tier.observe_blocks') },
  { id: 'limited', name: t('view.tier.limited'), short: t('view.tier.limited_short'), opens: t('view.tier.opens_read'), asks: t('view.tier.limited_asks'), blocks: '' },
  { id: 'trusted', name: t('view.tier.trusted'), short: t('view.tier.trusted_short'), opens: t('view.tier.trusted_opens'), asks: t('view.tier.trusted_asks'), blocks: '' },
  { id: 'full', name: t('view.tier.full'), short: t('view.tier.full_short'), opens: t('view.tier.full_opens'), asks: '', blocks: '' },
]
export const tierName = (id) => TIERS.find((tier) => tier.id === id)?.name || t('view.not_read')

const PLATFORM = { agy: 'Antigravity', codex: 'Codex', claude: 'Claude', dsh: 'DeepSeek Harness', workbuddy: 'WorkBuddy' }
export const platformName = (id) => PLATFORM[id] || id
/** The levels the user can pick now, the model a pick must name (null: the platform's own), and why there are none.
 * picked: the model chosen here, null when it is gone, undefined when none is chosen. */
export function effortChoice(view, { picked, everywhere, used }) {
  if (picked === null) return { levels: [], hold: null, why: 'panels.effort_model_first' }
  const own = view.models.find((one) => one.is_default)
  const base = picked ?? everywhere ?? own ?? used
  const levels = base ? base.efforts : [...new Set(view.models.flatMap((one) => one.efforts))]
  return { levels, hold: picked ?? everywhere ?? null, why: levels.length ? null : base ? 'panels.effort_none' : 'panels.models_unread' }
}

const count = (n) => Number(n).toLocaleString()

// How full a conversation is, as the platform last reported it; unknown is said, never guessed.
export function contextText(context) {
  if (!context) return null
  if (context.status !== 'reported' || !(context.used >= 0)) return t('session.context_unknown')
  if (context.size > 0) return t('session.context_of', { used: count(context.used), size: count(context.size), percent: Math.min(100, Math.round(context.used / context.size * 100)) })
  return t('session.context', { used: count(context.used) })
}

export const quotaLimitTitle = (item) => item.quota_guard?.refused ? t('quota.limit.spent', { platform: platformName(item.platform) }) : item.quota_guard?.unknown && !item.quota_guard?.stopped
  ? t('quota.limit.unknown', { platform: platformName(item.platform) })
  : t('quota.limit.title', { platform: platformName(item.platform), limit: item.quota_guard?.limit ?? 100 })

export function quotaLimitWhy(item) {
  const guard = item.quota_guard || {}
  const parts = [guard.refused ? t('quota.limit.spent_why', { batches: item.queued_batches ?? 0 }) : guard.unknown && guard.stopped ? t('quota.limit.unknown', { platform: platformName(item.platform) }) : t('quota.limit.why', { batches: item.queued_batches ?? 0 })]
  if (guard.resets_at) parts.push(t('quota.limit.resets', { time: timeText(guard.resets_at) }))
  return parts.join(' ')
}

// What one piece of work cost, per platform. Unknown is never shown as zero.
export function costText(costs) {
  if (!Array.isArray(costs) || !costs.length) return t('cost.none')
  return costs.map((c) => {
    const platform = platformName(c.platform)
    if (c.status === 'reported' && c.tokens !== null) return t('cost.reported', { platform, tokens: count(c.tokens) })
    if (c.status === 'partial' && c.tokens !== null) return t('cost.partial', { platform, tokens: count(c.tokens), unknown: c.unknown_calls })
    return t('cost.unknown', { platform })
  }).join(t('view.semicolon'))
}

// The sign-off under a delivered result: how many items done, skipped, not applicable, and what is still open.
export function deliveryText(delivery, checklist) {
  if (!delivery) return null
  const line = t('work.delivery', { done: delivery.done, skipped: delivery.skipped, na: delivery.na })
  if (!delivery.missing?.length) return line
  const items = delivery.missing.map((m) => {
    const item = checklist?.items?.find((i) => i.id === m.id)
    return `${item ? item.text : '#' + m.id}（${t('work.missing.' + m.reason)}）`
  }).join(t('view.told.join'))
  return line + t('view.route.stop') + t('work.delivery_missing', { count: delivery.missing.length, items })
}

// The desktop program's own conversations, as the core reports them. Never guessed from the switch alone.
const LINK_WHY = { no_supported_auth: t('view.link.no_auth'), app_not_running: t('view.link.app_closed'), unreachable: t('view.link.unreachable'), plugin_missing: t('view.link.plugin_missing'), needs_restart: t('view.link.needs_restart'), runs_as_admin: t('view.link.runs_as_admin'), settings_unreadable: t('view.link.settings_unreadable'), no_conversation: t('view.link.no_conversation') }
export function desktopLinkText(link) {
  if (!link?.enabled || link.status === 'off') return t('view.link.off')
  if (link.status === 'connected') return t('view.link.on')
  return t('view.link.unavailable') + (LINK_WHY[link.reason] || t('view.link.unknown'))
}

// Pivoom's own plugin in that platform. Once it is ready there is nothing the user needs to know.
const PLUGIN = { installing: 'view.plugin.installing', installed: 'view.plugin.installed', failed: 'view.plugin.failed' }
export const pluginText = (entry) => (PLUGIN[entry?.plugin] ? t(PLUGIN[entry.plugin], { name: entry.name }) : '')

const SANDBOX = { 'read-only': t('view.sandbox.read_only'), 'workspace-write': t('view.sandbox.workspace'), 'danger-full-access': t('view.sandbox.open'), 'external-sandbox': t('view.sandbox.external') }
// What the platform itself reports to be in force, next to the tier the user chose. Never fill gaps from the tier.
export function nativeText({ platform, native_permissions: native, tier_pending: pending, state }) {
  const name = platformName(platform) || t('view.native.other_platform')
  if (platform === 'workbuddy') return t('view.native.own_rules', { name })
  if (pending) return state === 'busy' ? t('view.native.pending_busy') : t('view.native.pending')
  if (platform === 'codex' || platform === 'dsh') {
    if (!native) return t('view.native.unread', { name })
    if (native.status !== 'verified') return t('view.native.mismatch', { name, actual: SANDBOX[native.sandbox] || t('view.not_read') })
    return native.applied_tier === 'full' ? t('view.native.full', { name })
      : platform === 'dsh' ? t(native.applied_tier === 'observe' ? 'view.native.files_refuse' : 'view.native.files_ask', { name })
      : t('view.native.checked', { name, rule: native.applied_tier === 'observe' ? t('view.native.rule_refuse') : t('view.native.rule_ask'), other: native.asks === 'other_tool' ? t('view.native.other_tool') : '' })
  }
  if (native?.asks === 'always') return t('view.native.always_asks', { name })
  if (native?.asks === 'outside_folder') return t('view.native.own_session', { name })
  const mode = native?.mode ? t('view.native.mode', { mode: native.mode }) : t('view.native.mode_unknown')
  return t('view.native.partial', { name, mode })
}

const WINDOW = { fiveHours: t('view.window.five_hours'), week: t('view.window.week'), month: t('view.window.month') }
// Claude reports its use with each turn it runs, so before the first one there is nothing yet.
const QUOTA_GAP = { not_observed: t('view.quota.not_observed'), not_supported: t('view.quota.not_supported') }
export function quotaText(entry) {
  const label = WINDOW[entry.window] || entry.window || t('view.quota.used_label')
  // Never a bar at 0% for what was not read: the reason in words instead.
  if (!Number.isFinite(entry.used_percent)) return { label, value: QUOTA_GAP[entry.reason] || t('view.not_read'), percent: null, at: '' }
  return { label, value: t('view.quota.used', { percent: Math.round(entry.used_percent) }), percent: Math.min(100, Math.max(0, entry.used_percent)), at: entry.observed_at ? t('view.quota.read_at', { time: timeText(entry.observed_at) }) : '' }
}

const USAGE_GAP = {
  no_reading: t('view.not_read'), not_observed: t('view.quota.not_observed'), credential_required: t('view.usage.needs_key'), credential_rejected: t('view.usage.key_refused'),
  subscription_required: t('view.usage.no_plan'), provider_shape_unknown: t('view.usage.unknown_answer'), provider_unavailable: t('view.usage.unreachable'),
  provider_identity_unverified: t('view.usage.who_unknown'), provider_unresolved: t('view.usage.who_unknown'), provider_group_unresolved: t('view.usage.who_unknown'),
}
// What is left of the account the member's present model runs on: windows, money, Pivoom's own count, or why it is not known.
/** @param {import('../../../shared/index.mts').MemberUsageView} usage */
export function usageText(usage) {
  const at = usage.observed_at ? t('view.quota.read_at', { time: timeText(usage.observed_at) }) : ''
  const plain = (label, value) => ({ label, value, percent: null, at })
  const money = ({ amount, currency }) => `${amount.toLocaleString(undefined, { maximumFractionDigits: 2 })} ${currency ?? ''}`.trim()
  const rows = usage.kind === 'windows' && usage.windows?.length ? usage.windows.map((entry) => quotaText({ ...entry, observed_at: usage.observed_at }))
    : usage.kind === 'balance' && usage.balances?.length ? usage.balances.map((entry) => plain(t('view.usage.balance'), money(entry)))
      : usage.kind === 'metered' && usage.metered ? [...(usage.missing ? [plain(t('view.quota.used_label'), USAGE_GAP[usage.missing] || t('view.usage.not_offered'))] : []),
        plain(t('view.usage.metered'), t('view.usage.metered_value', { tokens: usage.metered.tokens.toLocaleString(), calls: usage.metered.calls }))]
        : [plain(t('view.quota.used_label'), USAGE_GAP[usage.reason] || t('view.usage.not_offered'))]
  return { provider: usage.provider?.name || '', rows }
}

// The platform's own windows when they were read; otherwise what the account behind the model says, or why it says nothing.
/** @param {import('../../../shared/index.mts').QuotaRow[] | null | undefined} quota @param {import('../../../shared/index.mts').MemberUsageView | null} usage */
export const quotaRows = (quota, usage) => (usage && !quota?.some((entry) => Number.isFinite(entry.used_percent)) ? usageText(usage).rows : quota?.length ? quota.map(quotaText) : null)

const ASKS = { read: t('view.act.read'), search: t('view.act.search'), create: t('view.act.create'), edit: t('view.act.edit'), delete: t('view.act.delete'), move: t('view.act.move'), file_change: t('view.act.file_change'), write: t('view.act.write'), permissions: t('view.act.permissions'), execute: t('view.act.execute'), network: t('view.act.network'), fetch: t('view.act.fetch') }
// Some platforms put their own word in front of a file's name; the line above has already said what is to be done.
const WITH_FILES = new Set(['read', 'create', 'edit', 'delete', 'move', 'file_change', 'write'])
// A bare word like "Write" is the platform's name for the tool: what it would touch says more.
const bare = (text) => /^[A-Za-z_]+$/.test(text)
const leaf = (path) => path.split(/[\\/]+/).pop()
/** @returns {{ text: string, note: string, title: string, why: string }} */
const askWords = (ask, name) => ({ text: t('view.ask.title', { name, act: ASKS[ask.tool] || t('view.act.other') }), note: ask.note ? t('view.ask.note', { note: ask.note }) : '', title: partsText(ask.title_parts) || (WITH_FILES.has(ask.tool) ? tr(ask.title).replace(/^File (?=\S)/, '') : tr(ask.title)), why: t('view.ask.why') })
export function askText(ask, name) {
  const words = askWords(ask, name)
  const where = ask.impact && ask.impact !== 'approval.no_paths' ? tr(ask.impact) : ''
  // The core shows line breaks as \n inside a quoted command. Keep the mark and also break the line there.
  const layout = (text) => text.replace(/"(?:[^"\\]|\\.)*"/g, (quoted) => quoted.replace(/\\(.)/g, (mark, char) => (char === 'n' ? mark + '\n' : mark)))
  const title = where && bare(words.title) ? leaf(where) : layout(words.title)
  return { ...words, title, where: where && where !== title ? where : '', command: ask.command && ask.command !== title ? ask.command : '', here: partsText(ask.here_parts) }
}

// A matter left to the user. OWN: none of the options, the words alone.
export const OWN = -1
export const ASK = {
  choice: { name: t('view.choice.name'), hint: t('view.choice.hint'), send: () => t('view.choice.send'), title: (name) => t('view.choice.title', { name }) },
  question: { name: t('view.question.name'), hint: t('view.question.hint'), send: (name) => t('view.question.send', { name }), title: (name) => t('view.question.title', { name }) },
  review: { name: t('view.review.name'), hint: t('view.review.hint'), send: () => t('view.review.send'), title: (name) => t('view.review.title', { name }) },
}
// What the answer says, in full: the others in the room only see this. Empty while there is no answer yet.
export function answerText(ask, { pick, text }) {
  const words = text.trim()
  const option = ask.options[pick]
  if (option) return t('view.answer.option', { label: option.label, rest: words ? t('view.route.stop') + words : t('view.route.stop') }).trim()
  return words || (ask.kind === 'review' ? t('view.answer.fine') : '')
}
// Words written beside a decision about a request.
export const besideText = ({ refused, words }) => (refused ? t('view.answer.refused', { words }) : words)

// A member would like to work in a session the user opened in the platform.
export function sessionAskText(ask, name) {
  const platform = platformName(ask.platform)
  return {
    text: t('view.session.ask', { name, platform }),
    title: ask.title || t('view.session.untitled'),
    reason: ask.reason ? t('view.session.reason', { reason: ask.reason }) : '',
    why: ask.can_allow ? t('view.session.once') : t('view.session.unseen', { platform }),
  }
}

// One row of a member's list of sessions. What nobody wrote down is said to be unknown, never made up.
const SESSION = { idle: t('view.idle'), busy: t('view.busy'), unavailable: t('view.session.unavailable'), unknown: t('view.session.unclear') }
// Why a member works in this conversation: its own words, or one of Pivoom's reasons, which arrive by name.
export const choiceReason = (reason) => (/^session\.[a-z_]+$/.test(reason) ? t(reason) : reason)

// Why one cannot be used here, in a few words; the rest is in the tooltip.
const SESSION_WHY = {
  other_folder: [t('view.session.why_other_folder'), t('view.session.why_other_folder_tip')],
  occupied: [t('view.session.why_occupied'), t('view.session.why_occupied_tip')],
  approval_required: [t('view.session.why_approval_required'), t('view.session.why_approval_required_tip')],
  busy_check_unavailable: [t('view.session.why_busy_check_unavailable'), t('view.session.why_busy_check_unavailable_tip')],
  revoked: [t('view.session.why_revoked'), t('view.session.why_revoked_tip')],
  scope: [t('view.session.why_scope'), t('view.session.why_scope_tip')],
  unavailable: [t('view.session.why_unavailable'), t('view.session.why_unavailable_tip')],
}
export function sessionWhy(entry) {
  const why = entry.access === 'revoked' ? 'revoked' : entry.occupied || entry.writer_state === 'occupied' ? 'occupied' : entry.reason
  const [label, tip] = SESSION_WHY[why] || []
  return label ? { label, tip } : null
}
// How long ago, as one says it; from yesterday on the date itself.
export function agoText(iso, now = new Date()) {
  const minutes = Math.floor((now.getTime() - new Date(iso).getTime()) / 60_000)
  if (!(minutes >= 0) || minutes >= 720) return timeText(iso, now)
  return minutes < 1 ? t('view.ago.now') : minutes < 60 ? t('view.ago.minutes', { count: minutes }) : t('view.ago.hours', { count: Math.floor(minutes / 60) })
}
const codeText = (reason) => (/^[a-z_]+$/.test(reason || '') ? errorText(reason) : reason)
/** The line above an answer that came from another session than the one before it. */
export function moveText(move, name) {
  const title = tr(move.title) || t('view.session.untitled')
  if (move.kind === 'blocked') return { warn: true, text: t(move.wanted_title ? 'view.move.blocked' : 'view.move.blocked_plain', { name, title, wanted: tr(move.wanted_title) }), why: codeText(move.reason) }
  return { warn: false, text: t(move.kind === 'opened' ? 'view.move.opened' : 'view.move.switched', { name, title }), why: move.source === 'assigned_locked' || move.source === 'assigned' ? t('view.move.by_you') : move.reason ? choiceReason(move.reason) : '' }
}

export function sessionText(entry, { current, spaceName, platform, why = '' }) {
  const own = entry.origin === 'user'
  // One that Pivoom opened is called after the platform until someone names it, which says nothing.
  const name = entry.title === platformName(platform) ? null : entry.title
  const { used, size } = entry.usage || {}
  const whereList = list((entry.spaces || []).map(spaceName))
  const here = (space) => !entry.now_in || entry.now_in.includes(space.space_id)
  const nowList = list((entry.spaces || []).filter(here).map(spaceName))
  const onceList = list((entry.spaces || []).filter((space) => !here(space)).map(spaceName))
  const cleanProgress = typeof entry.progress === 'string' ? entry.progress.replace(/[。.；;]+$/u, '') : entry.progress
  const hasContext = entry.context?.status === 'reported' && entry.context.size > 0
  // i18n-ok: a member may write either word
  const at = [cleanProgress && t('view.session.progress', { progress: cleanProgress }), entry.next && !['无', 'none'].includes(entry.next) && t('view.session.next', { next: entry.next })].filter(Boolean).join(t('view.route.stop'))
  return {
    // The user knows their own conversation by its name; one Pivoom opened, by what it is for.
    title: own && name ? name : tr(entry.purpose) || name || (whereList ? t('view.session.untitled_in', { where: whereList }) : t('view.session.untitled')),
    // Another program holding the conversation is not the member being busy: it waits for that one to let go.
    state: entry.writer_state === 'occupied' ? t('view.session.occupied') : entry.key === current ? t('view.session.current') : entry.occupied ? t('view.session.elsewhere') : SESSION[entry.state] || t('view.member.unclear'),
    facts: [
      [t('view.fact.why'), entry.key === current && why],
      [t('view.fact.purpose'), entry.purpose ? (own && name && name !== tr(entry.purpose) ? tr(entry.purpose) : null) : t('view.fact.no_purpose')],
      [t('view.fact.name'), !own && entry.purpose && name !== tr(entry.purpose) ? name : null],
      [t('view.fact.progress'), at],
      [t('view.fact.spaces'), nowList],
      [t('view.fact.spaces_before'), onceList],
      [t('view.fact.last_used'), entry.last_used && timeText(entry.last_used)],
      [t('view.fact.folder'), entry.cwd],
      [t('view.fact.fill'), !hasContext && used >= 0 && size > 0 ? `${Math.min(100, Math.round(used / size * 100))}%` : null],
      [t('view.fact.context'), contextText(entry.context)],
      [t('view.fact.assigned'), entry.assigned ? t('view.fact.assigned_by_you') : null],
      [t('view.fact.opened_by'), own ? t('view.fact.you') + ({ granted: t('view.fact.granted'), revoked: t('view.fact.revoked'), ask: t('view.fact.ask') }[entry.access] || '') : null],
    ],
    revoke: own && entry.access === 'granted',
  }
}
// What the member works with comes first; the user's own sessions it never used are many and wait below, and those
// Pivoom has no way into come last.
export function sessionGroups({ sessions, current }) {
  const mine = (entry) => entry.origin === 'user' && entry.access !== 'granted' && !entry.spaces.length && entry.key !== current
  return { used: sessions.filter((entry) => !mine(entry)).sort((a, b) => (b.key === current) - (a.key === current)), own: sessions.filter((entry) => mine(entry) && entry.reason !== 'busy_check_unavailable'), closed: sessions.filter((entry) => mine(entry) && entry.reason === 'busy_check_unavailable') }
}

// Sessions in a platform's own desktop program and in its command line are kept apart, never merged by name.
export function surfaceOf(entry) { return (entry?.domain || entry?.surface) === 'desktop' ? 'desktop' : 'cli' }

// What the user set for this member in this room, and whether the member followed it, said in one line.
export function assignmentText(list, titleOf = (key) => key) {
  const { assignment, effectiveSelection: effective } = list || {}
  if (!assignment) return { set: false, line: t('view.assign.none'), why: null }
  const name = assignment.title || titleOf(assignment.session_key) || t('view.assign.a_session')
  if (assignment.locked) return { set: true, locked: true, line: t('view.assign.locked', { name }), why: null }
  if (assignment.overridden || effective?.source === 'self_override')
    return { set: true, locked: false, line: t('view.assign.changed', { name }), why: effective?.reason ? t('view.assign.why', { reason: effective.reason }) : null }
  return { set: true, locked: false, line: t('view.assign.recommended', { name }), why: null }
}
export const SURFACES = [
  { id: 'desktop', name: t('view.side.desktop'), icon: 'monitor', help: t('view.side.desktop_help') },
  { id: 'cli', name: t('view.side.cli'), icon: 'terminal', help: t('view.side.cli_help') },
]
const SURFACE_WHY = {
  switch_off: t('view.surface.switch_off'),
  not_connected: t('view.surface.not_connected'),
  not_installed: t('view.surface.not_installed'),
  app_not_running: t('view.link.app_closed'),
  unreachable: t('view.link.unreachable'),
  version_unsupported: t('view.surface.version'),
  unsupported_on_surface: t('view.surface.unsupported'),
  not_verified: t('view.surface.not_verified'),
  disabled: t('view.surface.disabled'),
  unknown: t('view.link.unknown'),
}
// A platform's desktop surface as a whole: usable, connecting, or why not.
export function surfaceText(contract) {
  const at = contract?.availability
  if (!at) return null
  if (at.state === 'available') return null
  if (at.state === 'connecting') return t('view.surface.connecting')
  return t('view.link.unavailable') + (SURFACE_WHY[at.reason?.code] || SURFACE_WHY.unknown)
}
// Only a capability declared supported, on a surface that is up now, may be clicked.
export function canUse(contract, pick) {
  if (contract?.availability?.state !== 'available') return false
  const capability = pick(contract.capabilities || {})
  return capability?.state === 'supported'
}

// A conversation's permission tier in the platform itself, next to what Pivoom set for it.
export function presetText(status) {
  if (!status || status.state === 'unavailable') return null
  const show = (label, value) => label || value || t('view.not_read')
  if (status.state === 'changed_by_user') return t('view.platform_permission.changed', { actual: status.actual ? t('view.platform_permission.now', { actual: show(status.actualLabel, status.actual) }) : t('view.platform_permission.now_unknown'), expected: show(status.expectedLabel, status.expected) })
  if (status.state === 'managed') return t('view.platform_permission.managed', { actual: show(status.actualLabel, status.actual) })
  return t('view.platform_permission.unknown')
}

// One thing a member remembers.
export const MEMORY_STATES = [
  { id: 'active', name: t('view.memory.active') },
  { id: 'disputed', name: t('view.memory.disputed') },
  { id: 'outdated', name: t('view.memory.outdated') },
  { id: 'private', name: t('view.memory.private'), own: true },
  { id: 'shared', name: t('view.memory.shared'), own: true },
]
const KNOWN = { witnessed: t('view.memory.witnessed'), heard: t('view.memory.heard'), inferred: t('view.memory.inferred'), generated: t('view.memory.generated') }
const SECRET = { said_private: t('view.memory.said_private'), withdrawn: t('view.memory.withdrawn'), member_kept: t('view.memory.member_kept') }
export function memoryText(item, { nameOf, place }) {
  const who = nameOf(item.member_id)
  // Picked by the user and noted by the system. Once the user has edited it, it is an edited one like any other.
  const chosen = item.chosen && item.revision === 1
  const said = chosen ? '' : item.authority === 'user' ? t('view.memory.by_user') : KNOWN[item.knowledge] || ''
  const where = item.from_direct ? t('view.memory.from_direct', { who }) : place ? t('view.memory.from_place', { place }) : ''
  const badges = []
  if (chosen) badges.push({ kind: 'user', text: t('view.memory.chosen') })
  else if (item.authority === 'user') badges.push({ kind: 'user', text: t('view.memory.by_user') })
  if (item.state === 'disputed') badges.push({ kind: 'warn', text: t('view.memory.badge_disputed') })
  else if (item.state === 'outdated') badges.push({ kind: 'muted', text: t('view.memory.badge_outdated') })
  else if (item.state === 'private') badges.push({ kind: 'muted', text: t('view.memory.badge_private') })
  else if (item.state === 'shared') badges.push({ kind: 'ok', text: t('view.memory.badge_shared') })
  if (item.scope === 'work' && item.from_direct) badges.push({ kind: 'direct', text: t('view.memory.badge_direct') })
  const note = item.state === 'disputed'
    ? t('view.memory.disputed_why')
    : SECRET[item.private_reason]
      || (item.state === 'outdated' ? t('view.memory.outdated_why') : '')
      || (item.state === 'shared' ? t('view.memory.shared_why') : '')
  return {
    from: [t(chosen ? 'view.memory.asked_by' : 'view.memory.noted_by', { who }), said, where].filter(Boolean).join(' · '),
    badges,
    note,
  }
}

export function directMemoryQuery(spaceId, limit = 100) {
  return /** @type {const} */ ({ scope: 'work', state: 'active', space_id: spaceId, limit })
}

export function indexDirectSharedMemories(items, spaceId) {
  const shared = new Map()
  if (!Array.isArray(items) || !spaceId) return shared
  for (const item of items) {
    if (item.source?.space_id !== spaceId || !item.source.message_id) continue
    const bucket = shared.get(item.source.message_id) || []
    bucket.push(item)
    shared.set(item.source.message_id, bucket)
  }
  return shared
}

export function isShareOverrideRequired(item) {
  return Boolean(item && (item.private_reason === 'said_private' || item.private_reason === 'withdrawn' || item.state === 'private'))
}

export function buildMemoryShareInput(item, text) {
  const override = isShareOverrideRequired(item)
  return {
    ipc: 'shareMemory',
    extra: { action: 'share', text, ...(override ? { override: true } : {}) },
  }
}

export function directMemorySyncText(items) {
  if (!Array.isArray(items) || !items.length) return ''
  if (items.length === 1) {
    const chars = Array.from(String(items[0].text || '').replace(/\s+/g, ' ').trim())
    const excerpt = chars.length > 24 ? chars.slice(0, 24).join('') + '…' : chars.join('')
    return excerpt ? t('view.memory.synced_one_text', { excerpt }) : t('view.memory.synced_one')
  }
  return t('view.memory.synced', { count: items.length })
}

export const INBOX = { session_access: t('view.inbox.session_access'), approval: t('view.inbox.approval'), native_wait: t('view.inbox.native_wait'), question: t('view.inbox.decide'), decision: t('view.inbox.decide'), problem: t('view.inbox.problem') }
// The core says what kind of matter it is; the words are the page's. One broken connection is one matter, however many
// spaces it shows in.
/**
 * @param {import('../../../shared/index.mts').InboxItem[]} items
 * @param {(id: string) => string} nameOf
 * @param {import('../../../shared/index.mts').WaitingRequest[]} [asks]
 * @returns {any[]}
 */
const SHARED_DESKTOPS = { claude: 'Claude', dsh: 'DSH' }
export function inboxItems(items, nameOf, asks = []) {
  const told = new Set()
  return items.flatMap((item) => {
    const name = nameOf(item.member_id)
    if (item.kind === 'approval') {
      // Say what it is about, unless it is unclear which request is meant.
      const own = asks.filter((ask) => ask.ref === item.item_id || (item.attempt_id && ask.attempt_id === item.attempt_id))
      const about = own.length === 1 && askText(own[0], name)
      // A desktop conversation of Claude or DSH shows the same request there too; whichever answer lands first counts.
      const desk = SHARED_DESKTOPS[item.platform]
      const why = about ? [about.note, about.why].filter(Boolean).join(t('view.route.stop')) : t('view.ask.why')
      return [{ ...item, title: about ? about.text : t('view.inbox.approval_title', { name }), subject: about ? about.title : '', why: desk ? t('view.inbox.also_desktop', { why, desk }) : why, actions: ['review'] }]
    }
    // Answered only in the platform's own window: Pivoom says where, and never answers for the user.
    if (item.kind === 'native_wait') {
      const where = platformName(item.platform)
      if (item.reason === 'open_elsewhere') {
        const title = item.session_title ? t('view.inbox.occupied', { name, session: item.session_title }) : t('view.inbox.occupied_untitled', { name })
        return [{ ...item, title, why: item.platform === 'codex' ? t('view.inbox.occupied_codex') : t('view.inbox.occupied_why', { where }), actions: ['open'] }]
      }
      if (item.reason === 'first_message') return [{ ...item, title: t('view.inbox.first_message', { name, where }), why: t('view.inbox.first_message_why', { where }), actions: ['open'] }]
      return [{ ...item, title: item.reason === 'question' ? t('view.inbox.native_question', { name, where }) : t('view.inbox.native_approval', { name, where }), why: t('view.inbox.native_why', { where }), actions: ['open'] }]
    }
    if (item.kind === 'session_access') {
      const { text, title, reason, why } = sessionAskText(item, name)
      return [{ ...item, ask: item, title: text, subject: title, why: [reason, why].filter(Boolean).join(t('view.route.stop')), actions: ['space'] }]
    }
    if (item.kind === 'question') return [{ ...item, title: (ASK[item.reason] || ASK.question).title(name), why: stripMarkdown(item.question), actions: ['open'] }]
    if (item.kind === 'decision') return [{ ...item, title: t('view.inbox.unclear', { name }), why: item.reason === 'resume_limit' ? t('view.inbox.unclear_why') : t('view.inbox.unclear_resumes'), actions: item.attempt_id ? ['open', 'settle'] : ['open'] }]
    if (item.reason === 'work_unclaimed') return [{ ...item, title: t('view.inbox.unclaimed'), why: t('view.inbox.unclaimed_why'), actions: ['open'] }]
    if (item.reason === 'project_stuck') return [{ ...item, title: t('view.inbox.stuck', { title: tr(item.title) }), why: t('work.stuck.' + item.stuck, { name: item.member_id ? name : t('bench.role.owner') }), actions: ['open'] }]
    if (item.reason === 'todo_asks') return [{ ...item, kind: 'decision', title: t('view.inbox.todo_asks', { title: item.title }), why: t('board.stand.ask'), actions: item.message_id ? ['allow', 'see'] : ['allow'] }]
    if (item.reason === 'check_stuck') return [{ ...item, title: t(item.stuck === 'rounds' ? 'view.inbox.check_rounds' : 'view.inbox.check_nobody', { title: tr(item.title) }), why: t(item.stuck === 'rounds' ? 'bench.stand.rounds' : 'bench.stand.no_checker'), actions: ['open'] }]
    if (item.reason === 'schedule_unheard') return [{ ...item, title: t('timer.unheard', { title: item.title, time: timeText(item.scheduled_for) }), why: t('timer.unheard_why'), actions: ['bench'] }]
    if (item.reason === 'schedule_unsure') return [{ ...item, title: t('timer.unsure', { title: item.title, time: timeText(item.scheduled_for) }), why: t('timer.unsure_why'), actions: ['bench'] }]
    if (item.reason === 'project_waiting') return [{ ...item, kind: 'decision', title: t('view.inbox.waiting', { name: item.member_id ? name : t('bench.role.owner'), title: tr(item.title) }), why: item.next, actions: ['ready', 'see'] }]
    if (item.reason === 'work_stalled') return [{ ...item, title: t('view.inbox.stalled', { name }), why: t('view.inbox.stalled_why', { name }), actions: ['open'] }]
    if (item.reason === 'no_live_member') return [{ ...item, title: t('view.inbox.nobody'), why: t('view.inbox.nobody_why'), actions: ['open'] }]
    if (item.reason === 'quota_exhausted') return [{ ...item, title: t('view.inbox.no_quota'), why: t('view.inbox.no_quota_why'), actions: ['open'] }]
    if (item.reason === 'teamwork_limit') return [{ ...item, title: t('view.inbox.teamwork'), why: t('view.inbox.teamwork_why', { name }), actions: ['open'] }]
    if (item.reason === 'quota_limit') return [{ ...item, space_id: null, title: quotaLimitTitle(item), why: quotaLimitWhy(item), actions: ['member'] }]
    if (item.reason === 'quota_unavailable') return []
    const key = item.member_id + ' ' + item.reason
    if (item.kind !== 'problem' || told.has(key)) return []
    told.add(key)
    return [{ ...item, item_id: 'problem ' + key, space_id: null, title: t('view.inbox.member_down', { name }), why: memberProblem({ display_name: name, state: 'unavailable', reason: item.reason }), actions: ['member'] }]
  })
}

const FOUND = { not_installed: t('view.found.not_installed'), discovery_failed: t('view.found.failed'), unsupported_platform: t('view.found.unsupported') }
export const platformState = (entry, options) => (entry.connected ? t('view.found.connected') : options?.hasMember && entry.problem !== 'unsupported_platform' ? t('view.found.disconnected') : FOUND[entry.problem] || (entry.installed ? t('view.found.installed') : t('view.found.not_installed')))

// Actionable next-step guidance for platforms that cannot be connected immediately.
export function platformHelp(entry) {
  if (!entry || entry.connected) return ''
  if (entry.problem === 'discovery_failed') return t('view.found.failed_help')
  if (entry.problem === 'unsupported_platform') return t('view.found.unsupported_help')
  if (entry.problem === 'not_installed' || !entry.installed) return t('view.found.missing_help')
  return ''
}

// Put ready-to-connect platforms first so first-time users immediately see what they can add.
export function sortPlatforms(list = []) {
  const rank = (entry) => {
    if (entry.installed && !entry.problem && !entry.connected) return 0
    if (entry.connected) return 1
    if (entry.installed && entry.problem && entry.problem !== 'unsupported_platform') return 2
    if (!entry.installed || entry.problem === 'not_installed') return 3
    return 4
  }
  return [...list].sort((a, b) => rank(a) - rank(b))
}

// Who opened a room, in words.
export const madeBy = (space, human, nameOf) => (space.created_by === human ? t('view.made_by_you') : t('view.made_by', { name: nameOf(space.created_by) }))

// Whom a member turned to, when its words do not name them already.
export function turnedTo(message, human, nameOf) {
  if (message.author_id === human) return ''
  const names = (message.mentioned_member_ids || []).map(nameOf).filter((name) => !String(message.body || '').includes('@' + name))
  return names.length ? t('view.said_to', { who: list(names) }) : ''
}

// A posted user message can be withdrawn only while every delivery is still queued and no member has started.
export function canWithdrawMessage(message, humanId) {
  if (!message || message.author_id !== humanId || message.status !== 'posted') return false
  if (!Array.isArray(message.deliveries) || !message.deliveries.length) return false
  return message.deliveries.every((entry) => entry.state === 'queued' && !entry.attempt_id)
}

const FOR_ONE = new Set([...ADDRESSED, 'quoted', 'talk'])
// A waiting message can be put into the work of a member that is busy; one that is free takes it by itself. What the
// user said to nobody in particular can go to whoever is at work here.
export function canInterject(message, members, attempts = [], human = '') {
  if (!message || message.status !== 'posted') return false
  const deliveries = message.deliveries || []
  const toAll = human && message.author_id === human && !message.mentioned_member_ids?.length && !deliveries.some((entry) => FOR_ONE.has(entry.wake))
  return deliveries.some((entry) => {
    if (entry.state !== 'queued' || entry.attempt_id) return false
    if (toAll && attempts.some((item) => item.member_id === entry.member_id && ACTIVE.has(item.state))) return true
    const who = entry.wake && members.find((item) => item.member_id === entry.member_id)
    return Boolean(who && (who.state === 'busy' || who.session_wait === 'busy'))
  })
}

const ERRORS = {
  invalid_model: t('view.error.model_unavailable'), model_unavailable: t('view.error.model_unavailable'), effort_unavailable: t('view.error.effort_unavailable'),
  model_apply_failed: t('view.error.model_apply_failed'), model_reset_requires_new_session: t('view.error.model_reset'),
  desktop_adopt_unsupported: t('view.error.desktop_adopt_unsupported'),
  core_unavailable: t('view.error.core_unavailable'),
  request_closed: t('view.error.request_closed'),
  not_active: t('view.error.not_active'),
  command_unconfirmed: t('view.error.command_unconfirmed'),
  invalid_input: t('view.error.invalid_input'),
  attachment_missing: t('view.error.attachment_missing'),
  invalid_attachment: t('view.error.invalid_attachment'),
  too_large: t('view.error.too_large'),
  staging_full: t('view.error.staging_full'),
  message_withdrawn: t('view.error.message_withdrawn'),
  not_reconnectable: t('view.error.not_reconnectable'),
  already_started: t('view.error.already_started'),
  space_archived: t('view.error.space_archived'),
  duplicate_name: t('view.error.duplicate_name'),
  revision_conflict: t('view.error.revision_conflict'),
  not_found: t('view.error.not_found'),
  platform_unavailable: t('view.error.platform_unavailable'),
  desktop_off: t('view.error.desktop_off'),
  desktop_unavailable: t('view.error.desktop_unavailable'),
  conversation_needed: t('view.error.conversation_needed'),
  not_waiting: t('view.error.not_waiting'),
  money_room: t('view.error.money_room'),
  unsupported_platform: t('view.error.unsupported_platform'),
  key_not_protected: t('view.error.key_not_protected'),
  not_a_key: t('view.error.not_a_key'),
  discovery_failed: t('view.error.discovery_failed'),
  invalid_ref: t('view.error.invalid_ref'),
  member_busy: t('view.error.member_busy'),
  room_busy: t('view.error.room_busy'),
  binding_conflict: t('view.error.binding_conflict'),
  session_conflict: t('view.error.session_conflict'),
  folder_missing: t('view.error.folder_missing'),
  folder_not_allowed: t('view.error.folder_not_allowed'),
  folder_hooks_taken: t('view.error.folder_hooks_taken'),
  other_folder: t('view.error.other_folder'),
  busy_check_unavailable: t('view.error.busy_check_unavailable'),
  connection_failed: t('view.error.connection_failed'),
  connection_lost: t('view.error.connection_lost'),
  connection_timeout: t('view.error.connection_timeout'),
  roundtrip_failed: t('view.error.roundtrip_failed'),
  native_permission_mismatch: t('view.error.permission_mismatch'),
  not_connected: t('view.error.not_connected'),
  handover_needed: t('view.error.handover_needed'),
  invalid_memory: t('view.error.invalid_memory'),
  trusted_only: t('view.error.trusted_only'),
  invalid_name: t('view.error.invalid_name'),
  work_conflict: t('view.error.work_conflict'),
  stale_generation: t('view.error.work_conflict'),
  schedule_run_not_retryable: t('view.error.work_conflict'),
  board_conflict: t('view.error.work_conflict'),
  board_full: t('board.error.full'),
  board_shelved: t('board.error.shelved'),
  already_there: t('board.error.twin'),
}
// Nothing came back, so the request may have landed. Retrying a message reuses its id and is safe.
export const UNSURE = new Set(['timeout', 'core_unreachable', 'core_restarted', 'bad_response'])
export function errorText(code) {
  if (UNSURE.has(code)) return t('view.error.unsure')
  return ERRORS[code] || t('view.error.other')
}

// The attempt a paused member should be resumed from.
export const pausedAttempt = (attempts) => attempts.find((item) => item.control) || null

export function dayText(iso) {
  const at = new Date(iso)
  return Number.isNaN(at.getTime()) ? '' : at.toLocaleDateString(tag(), { year: 'numeric', month: 'long', day: 'numeric' })
}

export function timeText(iso, now = new Date()) {
  const at = new Date(iso)
  if (Number.isNaN(at.getTime())) return ''
  const time = at.toLocaleTimeString(tag(), { hour: '2-digit', minute: '2-digit', hour12: false })
  return at.toDateString() === now.toDateString() ? time : `${at.toLocaleDateString(tag(), { month: 'short', day: 'numeric' })} ${time}`
}

const CONVERSATION_STATE = { idle: t('view.idle'), busy: t('view.conversation.replying'), waiting: t('view.conversation.waiting'), unknown: t('view.conversation.unknown') }

/**
 * One desktop conversation as the member panel shows it: whose it is now, and what state it is in.
 * @param {{ conversationRef: string, title: string | null, state: string, lastUsedAt?: string | null, memberId?: string | null }} conversation
 * @param {string} memberId the member whose panel this is
 * @param {(id: string) => string} nameOf
 */
export function conversationView(conversation, memberId, nameOf) {
  const state = CONVERSATION_STATE[conversation.state] || CONVERSATION_STATE.unknown
  const holder = conversation.memberId || null
  return {
    title: conversation.title?.trim() || t('view.conversation.untitled'),
    mine: holder === memberId,
    free: !holder,
    tag: holder === memberId ? t('view.session.current') : holder ? t('view.conversation.used_by', { name: nameOf(holder) }) : state,
    facts: [[t('view.fact.state'), holder ? state : ''], [t('view.fact.last_used'), conversation.lastUsedAt ? timeText(conversation.lastUsedAt) : '']],
  }
}

/** What happened after a member moved from its desktop conversation back to the command line. */
export function switchText(name, change) {
  if (change?.to !== 'cli') return ''
  return change.mode === 'resumed' ? t('view.session.resumed', { name }) : t('view.session.replaced', { name })
}

/**
 * Resolve the peer member object for a direct-chat space so avatars keep the member's chosen look.
 * Falls back to the space metadata when the peer is not yet present in the roster.
 * @param {import('../../../shared/index.mts').Space | null | undefined} space
 * @param {((id: string) => (import('../../../shared/index.mts').MemberEntry | undefined)) | undefined} memberOf
 */
export function directPeerMember(space, memberOf) {
  const peerId = space?.member_ids?.[0]
  const peer = peerId && typeof memberOf === 'function' ? memberOf(peerId) : undefined
  return peer || { member_id: peerId || space?.space_id || '', display_name: space?.title || '' }
}
