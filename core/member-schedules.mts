// What a member may do with scheduled tasks. It asks for one operation before its final answer and is told what really
// happened, so it never announces a task that was not made. The scheduler keeps the rules of the tasks themselves.
import { operator } from '../group/state.mjs'
import { safeMemory } from './memory.mjs'
import { digest, record, validId } from './storage.mts'

type Row = Record<string, any>
type Binding = { member_id: string; space_id: string; platform?: string }
type Turn = { attempt_id: string }

const LIMIT = 20
const FIELDS = ['title', 'body', 'space_id', 'member_ids', 'timezone', 'local_time', 'mode', 'at', 'days']
const ACTIONS = ['create', 'update', 'pause', 'resume', 'remove', 'list']

/** The time zone of the user's own computer, for a user who named none. */
const homeZone = () => new Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'

function clockIn(zone: string, at: string | null) {
  if (!at) return null
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    .formatToParts(new Date(at)).map((part) => [part.type, part.value]))
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}`
}

/** Whether the user is speaking to this member in this very turn. Words a scheduled task posted are not that. */
const userSpeaks = (db: any, turn: Turn) => Boolean(db.prepare(`SELECT 1 FROM deliveries d JOIN messages m USING(space_id,message_id)
  WHERE d.attempt_id=? AND d.wake IS NOT NULL AND m.author_id=?
  AND NOT EXISTS (SELECT 1 FROM scheduled_message_sources s WHERE s.message_id=m.message_id)`).get(turn.attempt_id, operator))

function shown(task: Row, full = false) {
  const home = homeZone()
  return {
    schedule_id: task.schedule_id, title: task.title, space_id: task.space_id, member_ids: task.member_ids,
    ...(task.mode === 'once' ? { at: task.at } : { local_time: task.local_time, days: task.days ?? 'every_day' }), timezone: task.timezone,
    on: task.enabled, made_by: task.made_by ?? 'user', ...(task.stopped_by_user ? { stopped_by: 'user' } : {}),
    next_time: clockIn(task.timezone, task.next_run_at),
    next_time_on_this_computer: clockIn(home, task.next_run_at), computer_timezone: home,
    ...(task.last ? { last: { state: task.last.state, at: task.last.sent_at ?? task.last.due_at } } : {}),
    ...(full ? { body: task.body } : {}),
  }
}

/** One operation. Never throws for something the member can put right: it gets the reason instead. */
export function memberSchedule(ledger: any, binding: Binding, turn: Turn, asked: unknown): Row {
  const no = (reason: string, more: Row = {}) => ({ ok: false, reason, ...more })
  const tasks = ledger.schedules
  if (!tasks) return no('unavailable')
  if (!asked || typeof asked !== 'object' || Array.isArray(asked)) return no('invalid')
  const { action, schedule_id, ...fields } = asked as Row
  if (!ACTIONS.includes(action)) return no('invalid', { field: 'action' })
  const { member_id: me, space_id: here } = binding
  // From a room or a private chat only that place is in reach, as with rooms themselves. The lobby reaches every room joined.
  const reach = (space: string) => {
    if (here !== 'lobby' && space !== here) return false
    if (space === 'lobby') return ledger.allowed(space, me)
    const kind = ledger.db.prepare('SELECT kind FROM spaces WHERE space_id=?').get(space)?.kind
    return kind === 'direct' ? space === here && ledger.allowed(space, me)
      : ledger.joined(space, me) && ledger.allowed(space, me)
  }
  const mine = () => tasks.list().filter((task: Row) => reach(task.space_id))
  if (action === 'list') {
    const items = mine().filter((task: Row) => schedule_id === undefined || task.schedule_id === schedule_id)
    return { ok: true, action, tasks: items.map((task: Row) => shown(task, schedule_id !== undefined)) }
  }
  if (!Object.keys(fields).every((key) => FIELDS.includes(key))) return no('invalid', { field: Object.keys(fields).find((key) => !FIELDS.includes(key)) })
  const target = action === 'create' ? fields.space_id ?? here : fields.space_id
  if (target !== undefined && (!validId(target) || !reach(target))) return no('not_in_that_room')
  // Anything a key or password hides in would be posted again and again.
  if ([fields.title, fields.body].some((text) => typeof text === 'string' && text.trim() && text.length <= 3800 && !safeMemory(text, 4000))) return no('looks_like_a_secret')
  // A moment without its offset would be read in whatever zone this computer is in.
  if (fields.at !== undefined && !(typeof fields.at === 'string' && /(?:Z|[+-]\d\d:\d\d)$/i.test(fields.at))) return no('invalid', { field: 'at' })
  const done = (task: Row | null, more: Row = {}) => {
    record(ledger.db, here, 'schedule.' + action, turn.attempt_id, { schedule_id: task?.schedule_id ?? schedule_id, member_id: me })
    return { ok: true, action, ...(task ? { task: shown(task) } : {}), ...more }
  }
  try {
    if (action === 'create') {
      const all = tasks.list()
      const wanted = { ...fields, space_id: target, timezone: fields.timezone ?? homeZone() } as Row
      if (!Array.isArray(wanted.member_ids) || !wanted.member_ids.length) return no('invalid', { field: 'member_ids' })
      const title = typeof wanted.title === 'string' ? wanted.title.trim().toLowerCase() : ''
      const same = all.find((task: Row) => task.space_id === target && !task.completed && task.title.trim().toLowerCase() === title)
      if (same) return no('already_there', { task: shown(same) })
      if (all.filter((task: Row) => task.made_by && task.enabled).length >= LIMIT) return no('too_many', { most: LIMIT })
      return done(tasks.create({ ...wanted, client_request_id: digest(JSON.stringify([turn.attempt_id, title, target])) }, me).schedule)
    }
    const task = validId(schedule_id) && mine().find((one: Row) => one.schedule_id === schedule_id)
    if (!task) return no('not_found')
    // Its own tasks a member looks after itself. The rest, and one the user has stopped, only while the user is speaking.
    const speaks = userSpeaks(ledger.db, turn)
    if (!speaks && task.made_by !== me) return no('not_yours')
    // Not taken away or renamed either: another of the same name could then stand in its place.
    if (task.stopped_by_user && !speaks) return no('stopped_by_user')
    if (action !== 'update' && Object.keys(fields).length) return no('invalid', { field: Object.keys(fields)[0] })
    const result = tasks.control(action, { schedule_id, generation: task.generation, ...fields }, me)
    return done(result.schedule ?? null, result.removed ? { removed: task.title } : {})
  } catch (error: any) {
    if (!(typeof error?.status === 'number' && error.status < 500)) throw error
    return no('invalid', error.field ? { field: error.field } : { detail: error.message })
  }
}
