import type { DatabaseSync } from 'node:sqlite'
import { operator } from '../group/state.mjs'
import type { ProcessEntry, ProcessSummary, ProcessView, StepDetail } from '../shared/process.mts'
import { CoreError } from './storage.mts'

// What the user sees of a member at work. Read only, and only for the user: nothing here ever goes to a member.
type Row = { attempt_id: string; space_id: string; member_id: string; message_id: string | null; state: string; created_at: string; reply_message_id: string | null; replied_at: string | null }
type Entry = { attempt_id: string; seq: number; event_id: string; type: 'speech' | 'activity'; item_id: string; created_at: string; text: string; status: string; kind: string | null; started_at: string | null; ended_at: string | null; thought: number; detailed: number; added: number | null; removed: number | null; path: string | null; pictures: number }
type Count = { attempt_id: string; speeches: number; steps: number; failed: number; last: string }

const NEWEST = 500
// What a step was given and brought back is read one at a time: a long turn would carry megabytes with every look.
const COLUMNS = 'attempt_id,seq,event_id,type,item_id,created_at,text,status,kind,started_at,ended_at,thought,detail IS NOT NULL detailed,' +
  "json_extract(detail,'$.added') added,json_extract(detail,'$.removed') removed,CASE kind WHEN 'write' THEN json_extract(detail,'$.path') END path," +
  '(SELECT count(*) FROM process_pictures p WHERE p.event_id=process_entries.event_id) pictures'
const ACTIVE = new Set(['submitted', 'running'])
const ENDED: Record<string, ProcessView['state']> = { replied: 'completed', legitimate_silence: 'completed', stopped: 'cancelled', settled: 'cancelled', withheld: 'failed', completed: 'completed', failed: 'failed', cancelled: 'cancelled', ended_without_reply: 'failed' }

const TURN = `SELECT t.attempt_id,t.space_id,t.member_id,t.message_id,t.state,t.created_at,t.reply_message_id,
  (SELECT m.created_at FROM messages m WHERE m.space_id=t.space_id AND m.message_id=t.reply_message_id) replied_at
  FROM native_turns t WHERE t.space_id=$space AND EXISTS(SELECT 1 FROM readers r
    WHERE r.space_id=t.space_id AND r.message_id=t.message_id AND r.member_id=$operator)`

// What a member did in its own window stands in the room that conversation belongs to.
const OWN = `SELECT turn_id attempt_id,space_id,member_id,NULL message_id,state,started_at created_at,NULL reply_message_id,ended_at replied_at
  FROM own_turns WHERE space_id=$space AND EXISTS(SELECT 1 FROM grants g WHERE g.space_id=own_turns.space_id AND g.member_id=$operator AND g.can_read=1)`
const turnOf = (db: DatabaseSync, space: string, id: string) => {
  const at = { $space: space, $operator: operator, $id: id }
  return (db.prepare(`${TURN} AND t.attempt_id=$id`).get(at) ?? db.prepare(`${OWN} AND turn_id=$id`).get(at)) as Row | undefined
}

function entryOf(row: Entry, turn: Row, active: boolean): ProcessEntry {
  const base = { space_id: turn.space_id, member_id: turn.member_id, attempt_id: row.attempt_id, source_message_id: turn.message_id, event_id: row.event_id, seq: row.seq, created_at: row.created_at }
  if (row.thought) return { ...base, type: 'thought', text: row.text, detailed: Boolean(row.detailed) }
  if (row.type === 'speech') return { ...base, type: 'speech', message_id: row.item_id, phase: active && row.status === 'streaming' ? 'streaming' : 'complete', text: row.text }
  const open = row.status === 'running' || row.status === 'waiting'
  return { ...base, type: 'activity', step_id: row.item_id, kind: row.kind as 'other', summary: row.text, started_at: row.started_at!, ended_at: row.ended_at, ...(row.detailed || row.pictures ? { detailed: true } : {}), ...(row.path ? { path: row.path } : {}), ...(row.added || row.removed ? { added: row.added ?? 0, removed: row.removed ?? 0 } : {}), ...(row.pictures ? { pictures: row.pictures } : {}),
    // The turn is over and nobody ever said how this step went: it is not still running.
    status: open && !active ? 'cancelled' : row.status as 'running' }
}

// Work that was cut off and taken up again is one piece of work: the earlier turns come first.
function chainOf(db: DatabaseSync, id: string) {
  const before = db.prepare('SELECT previous FROM turn_resumptions WHERE successor=?')
  const ids = [id]
  for (let at = before.get(id) as { previous: string } | undefined; at && !ids.includes(at.previous); at = before.get(at.previous) as { previous: string } | undefined) ids.unshift(at.previous)
  return ids
}

const stateOf = (turn: Row, latest?: ProcessEntry | null): ProcessView['state'] => ACTIVE.has(turn.state)
  ? latest?.type === 'activity' && latest.status === 'waiting' ? 'waiting' : 'running' : ENDED[turn.state] ?? 'unknown'

/** One line per turn: those at work now and, unless live is set, the newest finished ones that left something to see. */
export function processSummaries(db: DatabaseSync, space: string, live = false): ProcessSummary[] {
  const turns = db.prepare(`${TURN} AND (t.state IN ('submitted','running')
    ${live ? '' : "OR (t.state<>'resumed' AND (EXISTS(SELECT 1 FROM process_entries p WHERE p.attempt_id=t.attempt_id) OR EXISTS(SELECT 1 FROM turn_resumptions s WHERE s.successor=t.attempt_id)))"})
    ORDER BY t.rowid DESC LIMIT ${NEWEST}`).all({ $space: space, $operator: operator }) as Row[]
  turns.push(...db.prepare(`${OWN} ${live ? "AND state='running'" : ''} ORDER BY started_at DESC LIMIT ${NEWEST}`).all({ $space: space, $operator: operator }) as Row[])
  const count = db.prepare(`SELECT attempt_id,sum(type='speech' AND thought=0) speeches,sum(type='activity') steps,sum(type='activity' AND status='failed') failed,
    max(max(created_at,coalesce(ended_at,''))) last FROM process_entries WHERE attempt_id=? GROUP BY attempt_id`)
  const latest = db.prepare('SELECT ' + COLUMNS + ' FROM process_entries WHERE attempt_id=? ORDER BY seq DESC LIMIT 1')
  // Steps run side by side: one still open says more about now than one that just ended.
  const open = db.prepare('SELECT ' + COLUMNS + " FROM process_entries WHERE attempt_id=? AND type='activity' AND ended_at IS NULL ORDER BY status='waiting' DESC,seq DESC LIMIT 1")
  return turns.flatMap((turn) => {
    const active = ACTIVE.has(turn.state)
    const chain = chainOf(db, turn.attempt_id)
    const counts = chain.map((id) => count.get(id) as Count | undefined).filter((one) => one !== undefined)
    const sum = (key: 'speeches' | 'steps' | 'failed') => counts.reduce((all, one) => all + one[key], 0)
    if (!active && !counts.length) return []
    const newest = active ? latest.get(turn.attempt_id) as Entry | undefined : undefined
    const going = active ? open.get(turn.attempt_id) as Entry | undefined : undefined
    const shown = newest?.type === 'speech' && (!going || newest.seq > going.seq) ? newest : going ?? newest
    const now = shown ? entryOf(shown, turn, active) : null
    const last = counts.at(-1)?.last ?? null
    return [{ space_id: turn.space_id, member_id: turn.member_id, attempt_id: turn.attempt_id, source_message_id: turn.message_id,
      state: stateOf(turn, going ? entryOf(going, turn, active) : null), started_at: turn.created_at, last_activity_at: last, ended_at: active ? null : turn.replied_at ?? last,
      resumed: chain.length > 1, speeches: sum('speeches'), steps: sum('steps'), failed: sum('failed'), now, reply_message_id: turn.reply_message_id }]
  })
}

/** Everything one turn left to see, the turns it took up again included. */
export function processView(db: DatabaseSync, space: string, id: string): ProcessView {
  const turn = turnOf(db, space, id)
  if (!turn) throw new CoreError('not_found', 404)
  const active = ACTIVE.has(turn.state)
  const read = db.prepare('SELECT ' + COLUMNS + ' FROM process_entries WHERE attempt_id=? ORDER BY seq')
  const entries = chainOf(db, id).flatMap((one) => (read.all(one) as Entry[]).map((row) => entryOf(row, turn, active && one === id)))
  const waiting = entries.find((entry) => entry.type === 'activity' && entry.status === 'waiting')
  const reply = turn.reply_message_id && db.prepare('SELECT message_id,created_at,body FROM messages WHERE space_id=? AND message_id=?').get(space, turn.reply_message_id) as { message_id: string; created_at: string; body: string } | undefined
  const origin = { space_id: space, member_id: turn.member_id, attempt_id: id, source_message_id: turn.message_id }
  return { ...origin, state: stateOf(turn, waiting), entries,
    last_activity_at: entries.reduce<string | null>((last, entry) => { const at = entry.type === 'activity' && entry.ended_at || entry.created_at; return last && last > at ? last : at }, null),
    reply: reply ? { ...origin, type: 'reply', message_id: reply.message_id, created_at: reply.created_at, text: reply.body } : null }
}

/** One entry of a turn, or of the turns it took up again, with all there is to see of it. */
export function processStep(db: DatabaseSync, space: string, id: string, event: string): { text: string; detail: StepDetail | null } {
  const turn = turnOf(db, space, id)
  const row = db.prepare('SELECT attempt_id,text,detail FROM process_entries WHERE event_id=?').get(event) as { attempt_id: string; text: string; detail: string | null } | undefined
  if (!turn || !row || !chainOf(db, id).includes(row.attempt_id)) throw new CoreError('not_found', 404)
  const pictures = (db.prepare('SELECT media,data FROM process_pictures WHERE event_id=? ORDER BY place').all(event) as { media: string; data: Uint8Array }[]).map(({ media, data }) => ({ media, data: Buffer.from(data).toString('base64') }))
  const detail = row.detail ? JSON.parse(row.detail) as StepDetail : pictures.length ? {} : null
  return { text: row.text, detail: detail && pictures.length ? { ...detail, pictures } : detail }
}

/** How much is kept, for the page that says what is stored. */
export function processSize(db: DatabaseSync) {
  const { turns, bytes } = db.prepare('SELECT count(DISTINCT attempt_id) turns,coalesce(sum(length(CAST(text AS BLOB))+coalesce(length(CAST(detail AS BLOB)),0)),0) bytes FROM process_entries').get() as { turns: number; bytes: number }
  const { size } = db.prepare('SELECT coalesce(sum(length(data)),0) size FROM process_pictures').get() as { size: number }
  return { turns, bytes: bytes + size }
}
