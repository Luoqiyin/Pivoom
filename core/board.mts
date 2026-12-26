import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { operator } from '../group/state.mjs'
import type { BoardGoal, BoardIdea, BoardItem, BoardTodo, BoardView, GoalProgress, MemberId, Shelved, TodoStand, WorkItem } from '../shared/core.mts'
import { safeMemory } from './memory.mjs'
import { line } from './questions.mjs'
import { atomic, CoreError, digest, now, record, validId } from './storage.mts'

// What is wanted but not yet anybody's work: ideas, which only stand there; to-dos, settled and waiting for somebody;
// and goals, with smaller goals under them, that to-dos and matters hang on. Work itself stays in Claims.
// Nothing here ever wakes a member by itself; the arranger does, for a goal the user switched it on for.

type Row = Record<string, any>
type Work = WorkItem & { sources: string[]; plan?: Row; step?: Row }
type Turn = { attempt_id: string; space_id: string; member_id: MemberId }
type Binding = { member_id: MemberId; space_id: string }
type Doc = Row & { item_id: string; kind: BoardItem['kind']; space_id: string; text: string; state: string; generation: number; goal_id: string | null; message_id: string | null }

const TEXT = 500
const SHORT = 240
const MOST = 500
const DEEP = 4
const NOTES = 20
/** What a member sees without asking. */
const SEEN = { goals: 12, todos: 8, ideas: 5 }
const OPS = 8

const invalid = (field: string) => Object.assign(new CoreError('invalid_input', 400), { field })
const missing = () => new CoreError('not_found', 404)
const conflict = () => new CoreError('board_conflict', 409)

const pairs = (text: string) => {
  const flat = text.toLowerCase().replace(/[\s\p{P}\p{S}]/gu, '')
  return { flat, set: new Set(Array.from({ length: Math.max(0, flat.length - 1) }, (_, i) => flat.slice(i, i + 2))) }
}
/** The same thing said again, in much the same words. Close in meaning alone is for whoever reads them to say. */
export function sameIdea(a: string, b: string) {
  const one = pairs(a), two = pairs(b)
  if (one.flat === two.flat) return Boolean(one.flat)
  if (Math.min(one.set.size, two.set.size) < 5) return false
  let both = 0
  for (const pair of one.set) if (two.set.has(pair)) both += 1
  return both / (one.set.size + two.set.size - both) >= 0.7
}

/** Whether the user is speaking to this member in this very turn. Words a scheduled task posted are not that. */
export const userSpeaks = (db: DatabaseSync, attempt: string) => Boolean(db.prepare(`SELECT 1 FROM deliveries d JOIN messages m USING(space_id,message_id)
  WHERE d.attempt_id=? AND d.wake IS NOT NULL AND m.author_id=?
  AND NOT EXISTS (SELECT 1 FROM scheduled_message_sources s WHERE s.message_id=m.message_id)`).get(attempt, operator))

export class Board {
  l: any
  db: DatabaseSync

  constructor(ledger: any) {
    this.l = ledger
    this.db = ledger.db
    this.db.exec(`CREATE TABLE IF NOT EXISTS board_items(
      item_id TEXT PRIMARY KEY, space_id TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('idea','todo','goal')),
      request TEXT UNIQUE, doc TEXT NOT NULL, updated_at TEXT NOT NULL) STRICT;
      CREATE INDEX IF NOT EXISTS board_items_by_space ON board_items(space_id);
      CREATE TABLE IF NOT EXISTS board_links(space_id TEXT NOT NULL, message_id TEXT NOT NULL, item_id TEXT NOT NULL,
        PRIMARY KEY(message_id,item_id)) STRICT;`)
    ledger.board = this
  }

  // ---- reading ----

  get(id: unknown): Doc | null {
    if (!validId(id)) return null
    const row = this.db.prepare('SELECT doc FROM board_items WHERE item_id=?').get(id as string) as { doc: string } | undefined
    return row ? JSON.parse(row.doc) : null
  }
  #all(kind?: BoardItem['kind']): Doc[] {
    const rows = (kind ? this.db.prepare('SELECT doc FROM board_items WHERE kind=? ORDER BY rowid').all(kind)
      : this.db.prepare('SELECT doc FROM board_items ORDER BY rowid').all()) as { doc: string }[]
    return rows.map((row) => JSON.parse(row.doc))
  }
  list(kind?: BoardItem['kind']): Doc[] { return this.#all(kind) }
  /** Seen by whoever may see the place it came from, and the words it was taken from. */
  visible(item: Doc | null, actor: string): item is Doc {
    return Boolean(item && this.l.allowed(item.space_id, actor) && (!item.message_id || this.l.canRead(item.space_id, actor, item.message_id)))
  }
  /** Set aside, itself or by a goal above it. One let go on by name goes on whatever is above. */
  holds(goalId: string | null | undefined): boolean {
    for (let id = goalId, i = 0; id && i < DEEP * 2; i += 1) {
      const goal = this.get(id)
      if (!goal) return false
      if (goal.shelved || goal.state === 'dropped') return true
      if (goal.released) return false
      id = goal.parent_id
    }
    return false
  }
  held(item: Doc): boolean {
    if (item.shelved) return true
    if (item.released) return false
    return this.holds(item.kind === 'goal' ? item.parent_id : item.goal_id)
  }
  #under(goalId: string): Set<string> {
    const all = this.#all('goal'), found = new Set([goalId])
    for (let last = 0; last !== found.size;) {
      last = found.size
      for (const goal of all) if (goal.parent_id && found.has(goal.parent_id)) found.add(goal.item_id)
    }
    return found
  }
  #works(actor: string): Work[] {
    const rows = this.db.prepare("SELECT doc FROM work_items WHERE json_extract(doc,'$.goal_id') IS NOT NULL").all() as { doc: string }[]
    return rows.map((row) => JSON.parse(row.doc)).filter((w: Work) => this.l.claims.visible(w, actor))
  }
  /** Counted from what hangs under it, never from what somebody says about it. */
  #progress(goalId: string, todos: Doc[], works: Work[]): GoalProgress {
    const ids = this.#under(goalId)
    const count = { total: 0, done: 0, doing: 0, waiting: 0, blocked: 0, shelved: 0 }
    for (const w of works) {
      if (!ids.has((w as Row).goal_id) || w.state === 'closed' && !w.result_message_id) continue
      count.total += 1
      if (['verified', 'closed'].includes(w.state)) count.done += 1
      else if (this.l.claims.held(w)) count.shelved += 1
      else if (w.stuck || w.state === 'waiting' || w.takeover || w.check_stuck) count.blocked += 1
      else count.doing += 1
    }
    for (const todo of todos) {
      if (!todo.goal_id || !ids.has(todo.goal_id) || todo.state !== 'waiting') continue
      count.total += 1
      if (this.held(todo)) count.shelved += 1
      else count.waiting += 1
    }
    return count
  }
  #shown(item: Doc): Doc {
    const { request: _, lead_mark: __, ...rest } = item
    return item.kind === 'idea' ? rest as Doc : { ...rest, held: this.held(item) } as Doc
  }
  view(actor: string = operator): BoardView {
    const seen = this.#all().filter((item) => this.visible(item, actor))
    const todos = seen.filter((item) => item.kind === 'todo').sort((a, b) => a.rank - b.rank)
    const works = this.#works(actor)
    const stands = this.l.arranger?.look() as Map<string, TodoStand> | undefined
    const at = (item: Doc) => (item.kind === 'idea' ? {} : this.l.archive?.shown(item.item_id) ?? {}) as { folder?: string }
    return {
      goals: seen.filter((item) => item.kind === 'goal').map((goal) => ({ ...this.#shown(goal), ...at(goal), progress: this.#progress(goal.item_id, todos, works), arranged: Boolean(this.l.arranger?.on(goal.item_id)) })) as unknown as BoardGoal[],
      todos: todos.map((todo) => ({ ...this.#shown(todo), ...at(todo), ...(stands?.has(todo.item_id) ? { stand: stands.get(todo.item_id) } : {}) })) as unknown as BoardTodo[],
      ideas: seen.filter((item) => item.kind === 'idea').reverse().map((idea) => this.#shown(idea)) as unknown as BoardIdea[],
      ...(this.l.archive?.warnings?.length ? { archive_warnings: [...this.l.archive.warnings] } : {}),
    } as unknown as BoardView
  }

  // ---- writing, inside the caller's change ----

  #save(item: Doc, action: string, actor: string | null, attempt?: string) {
    const at = now()
    item.updated_at = at
    this.db.prepare(`INSERT INTO board_items VALUES(?,?,?,?,?,?)
      ON CONFLICT(item_id) DO UPDATE SET doc=excluded.doc,updated_at=excluded.updated_at`)
      .run(item.item_id, item.space_id, item.kind, item.request ?? null, JSON.stringify(item), at)
    if (item.message_id) this.#link(item.space_id, item.message_id, item.item_id)
    record(this.db, item.space_id, 'board.' + action, item.item_id, { actor, attempt })
    if (this.l.archive) this.l.archive.stirred = true
    if (this.l.arranger) this.l.arranger.stirred = true
  }
  #link(space: string, message: string, item: string) {
    this.db.prepare('INSERT OR IGNORE INTO board_links VALUES(?,?,?)').run(space, message, item)
  }
  #text(value: unknown, max: number, actor: string, field = 'text'): string {
    const text = line(value, max)
    if (!text || actor !== operator && !safeMemory(text, max)) throw invalid(field)
    return text
  }
  #words(value: unknown, actor: string): string[] {
    if (value == null) return []
    if (!Array.isArray(value) || value.length > 16) throw invalid('done')
    return value.map((one) => this.#text(one, SHORT, actor, 'done'))
  }
  #goal(value: unknown, actor: string, field = 'goal_id'): string | null {
    if (value == null) return null
    const goal = this.get(value)
    if (!this.visible(goal, actor) || goal.kind !== 'goal' || goal.state === 'dropped') throw invalid(field)
    return goal.item_id
  }
  #person(space: string, value: unknown, field: string): MemberId | null {
    if (value == null) return null
    const found = this.l.dispatch.members(space).find((m: Row) => m.member_id === value || m.display_name === value)
    if (!found || !this.l.allowed(space, found.member_id)) throw invalid(field)
    return found.member_id
  }
  #bool(value: unknown, field: string): boolean {
    if (value !== undefined && typeof value !== 'boolean') throw invalid(field)
    return value === true
  }
  #new(kind: BoardItem['kind'], space: string, text: string, state: string, actor: string, message: string | null, request: string | null, more: Row): Doc {
    if ((this.db.prepare('SELECT count(*) n FROM board_items WHERE kind=?').get(kind) as { n: number }).n >= MOST * (kind === 'idea' ? 4 : 1)) throw new CoreError('board_full', 409)
    return { item_id: randomUUID(), kind, space_id: space, text, state, by: actor === operator ? null : actor, generation: 1, created_at: now(), message_id: message,
      goal_id: null, ...(request ? { request } : {}), ...more } as Doc
  }
  #place(space: unknown, message: unknown, actor: string): { space: string; message: string | null } {
    const at = typeof space === 'string' ? space : 'lobby'
    if (!validId(at) || !this.l.allowed(at, actor)) throw invalid('space_id')
    if (message == null) return { space: at, message: null }
    if (!validId(message) || !this.l.canRead(at, actor, message) ||
      !this.db.prepare('SELECT 1 FROM messages WHERE space_id=? AND message_id=? AND posted=1').get(at, message as string)) throw invalid('message_id')
    return { space: at, message: message as string }
  }

  /** Kept, never acted on. What was said before in much the same words gets a note instead of a second line. */
  idea(input: Row, actor: string, attempt?: string): { item: Doc; merged: boolean } {
    const { space, message } = this.#place(input.space_id, input.message_id, actor)
    const text = this.#text(input.text, TEXT, actor)
    const near = input.item_id !== undefined ? this.get(input.item_id)
      // Only within one place: a line from a closed room must not show up through one everybody sees.
      : this.#all('idea').find((idea) => idea.space_id === space && this.visible(idea, actor) && sameIdea(idea.text, text)) ?? null
    if (input.item_id !== undefined && (!this.visible(near, actor) || near.kind !== 'idea' || near.space_id !== space)) throw invalid('item_id')
    if (near) {
      const again = near.message_id === message && sameIdea(near.text, text) || near.notes.some((note: Row) => note.message_id === message && sameIdea(note.text, text))
      if (!again || !message) {
        const by = actor === operator ? null : actor
        // Whoever typed the same words again has added nothing.
        if (!(near.by === by && pairs(near.text).flat === pairs(text).flat)) near.notes = [...near.notes, { by, text, at: now(), message_id: message }].slice(-NOTES)
        // The user brings it up again: it is no longer laid aside.
        if (actor === operator && near.state === 'dropped') { near.state = 'new'; delete near.reason }
        near.generation += 1
        if (message) this.#link(space, message, near.item_id)
        this.#save(near, 'idea_again', actor, attempt)
      }
      return { item: near, merged: true }
    }
    const item = this.#new('idea', space, text, 'new', actor, message, input.request ?? null, { notes: [], talks: [], todo_id: null })
    this.#save(item, 'idea', actor, attempt)
    return { item, merged: false }
  }

  todo(input: Row, actor: string, agreed: boolean, attempt?: string): Doc {
    const from = input.from == null ? null : this.get(input.from)
    if (input.from != null && (!this.visible(from, actor) || from.kind !== 'idea')) throw invalid('from')
    if (from?.todo_id && ['proposed', 'waiting', 'started'].includes(this.get(from.todo_id)?.state ?? '')) throw conflict()
    const { space, message } = this.#place(input.space_id ?? from?.space_id, input.message_id ?? (input.space_id === undefined || input.space_id === from?.space_id ? from?.message_id : null), actor)
    const last = (this.db.prepare("SELECT max(json_extract(doc,'$.rank')) n FROM board_items WHERE kind='todo'").get() as { n: number | null }).n ?? 0
    const item = this.#new('todo', space, this.#text(input.text ?? from?.text, TEXT, actor), agreed ? 'waiting' : 'proposed', actor, message, input.request ?? null, {
      goal_id: this.#goal(input.goal_id, actor), done: this.#words(input.done, actor), owner_id: this.#person(space, input.owner_id, 'owner_id'),
      external: this.#bool(input.external, 'external'), rank: last + 1, idea_id: from?.item_id ?? null, work_id: null })
    this.#save(item, 'todo', actor, attempt)
    if (from) { Object.assign(from, { state: 'taken', todo_id: item.item_id }); from.generation += 1; this.#save(from, 'taken', actor, attempt) }
    return item
  }

  goal(input: Row, actor: string, agreed: boolean, attempt?: string): Doc {
    const parent = this.#goal(input.parent_id, actor, 'parent_id')
    const above = parent ? this.get(parent)! : null
    const { space, message } = this.#place(input.space_id ?? above?.space_id, input.message_id, actor)
    if (parent && this.#depth(parent) >= DEEP) throw invalid('parent_id')
    const text = this.#text(input.text, SHORT, actor)
    const twin = this.#all('goal').find((one) => one.parent_id === parent && one.state !== 'dropped' && this.visible(one, actor) && pairs(one.text).flat === pairs(text).flat)
    if (twin) throw Object.assign(new CoreError('already_there', 409), { item: twin })
    const item = this.#new('goal', space, text, agreed ? 'active' : 'proposed', actor, message, input.request ?? null, {
      done: this.#words(input.done, actor), lead_id: this.#person(space, input.lead_id ?? above?.lead_id ?? null, 'lead_id'), parent_id: parent, auto: false })
    this.#save(item, 'goal', actor, attempt)
    return item
  }
  #depth(id: string) {
    let n = 0
    for (let at: string | null = id; at && n <= DEEP; n += 1) at = this.get(at)?.parent_id ?? null
    return n
  }

  /** What the user, or a member the user is speaking to, does with one that is there. */
  change(action: string, item: Doc, input: Row, actor: string, attempt?: string): Doc {
    const { kind } = item
    const put = (state: string) => { item.state = state }
    if (action === 'agree') {
      if (item.state !== 'proposed') throw conflict()
      put(kind === 'goal' ? 'active' : 'waiting')
    } else if (action === 'agree_all' && kind === 'goal') {
      // The whole of what was laid out, with one word. Members are put to it from here on, unless the user says otherwise.
      if (!['proposed', 'active'].includes(item.state)) throw conflict()
      put('active')
      item.auto = input.auto === undefined ? true : this.#bool(input.auto, 'auto')
      const ids = this.#under(item.item_id)
      for (const one of this.#all()) {
        const above = one.kind === 'goal' ? one.parent_id : one.goal_id
        if (one.item_id === item.item_id || one.state !== 'proposed' || !above || !ids.has(above) || !this.visible(one, actor)) continue
        one.state = one.kind === 'goal' ? 'active' : 'waiting'
        one.generation += 1
        this.#save(one, 'agree', actor, attempt)
      }
    } else if (action === 'allow' && kind === 'todo') {
      if (item.state !== 'waiting' || !item.external) throw conflict()
      item.allowed = true
    } else if (action === 'edit') {
      if (['started', 'dropped', 'taken'].includes(item.state)) throw conflict()
      const { text, done, goal_id, owner_id, external, lead_id, auto, parent_id, before } = input
      if (text !== undefined) item.text = this.#text(text, kind === 'goal' ? SHORT : TEXT, actor)
      if (kind === 'todo') {
        // The word it was given was for what it said then.
        if (text !== undefined || done !== undefined || external !== undefined) delete item.allowed
        if (done !== undefined) item.done = this.#words(done, actor)
        if (goal_id !== undefined) item.goal_id = this.#goal(goal_id, actor)
        if (owner_id !== undefined) item.owner_id = this.#person(item.space_id, owner_id, 'owner_id')
        if (external !== undefined) item.external = this.#bool(external, 'external')
        if (before !== undefined) item.rank = this.#rank(item, before)
      }
      if (kind === 'goal') {
        if (done !== undefined) item.done = this.#words(done, actor)
        if (lead_id !== undefined) item.lead_id = this.#person(item.space_id, lead_id, 'lead_id')
        if (auto !== undefined) item.auto = this.#bool(auto, 'auto')
        if (parent_id !== undefined) {
          const parent = this.#goal(parent_id, actor, 'parent_id')
          // Never under itself, nor under one of its own.
          if (parent && (this.#under(item.item_id).has(parent) || this.#depth(parent) >= DEEP)) throw invalid('parent_id')
          item.parent_id = parent
          this.#follow(item.item_id)
        }
      }
    } else if (action === 'drop') {
      if (['started', 'dropped', 'taken'].includes(item.state)) throw conflict()
      put('dropped')
      if (input.reason != null) item.reason = this.#text(input.reason, SHORT, actor, 'reason')
      delete item.shelved
      if (kind === 'goal') this.#follow(item.item_id)
      // The idea it came from can be taken up again.
      if (kind === 'todo') this.#giveBack(item, actor, attempt)
    } else if (action === 'reopen') {
      if (!['dropped', 'reached'].includes(item.state)) throw conflict()
      put(kind === 'idea' ? item.talks.length ? 'talking' : 'new' : kind === 'goal' ? 'active' : 'waiting')
      delete item.reason
      if (kind === 'goal') this.#follow(item.item_id)
    } else if (action === 'reached' && kind === 'goal') {
      if (item.state !== 'active') throw conflict()
      put('reached')
    } else if (['shelve', 'resume', 'release'].includes(action) && kind !== 'idea') {
      if (!['active', 'waiting'].includes(item.state)) throw conflict()
      this.#aside(action, item, input, actor)
      if (kind === 'goal') {
        if (action === 'shelve') this.#below(item.item_id)
        this.#follow(item.item_id)
      }
    } else throw invalid('action')
    item.generation += 1
    this.#save(item, action, actor, attempt)
    return item
  }
  #aside(action: string, item: Row, input: Row, actor: string) {
    if (action === 'shelve') {
      item.shelved = { at: now(), by: actor === operator ? null : actor, ...(input.reason != null ? { reason: this.#text(input.reason, SHORT, actor, 'reason') } : {}) } satisfies Shelved
      delete item.released
    } else {
      delete item.shelved
      if (action === 'release') item.released = true
    }
  }
  /** Set aside anew, it takes everything under it along, also what had been let go on before. */
  #below(goalId: string) {
    const ids = this.#under(goalId)
    for (const item of this.#all()) {
      const above = item.kind === 'goal' ? item.parent_id : item.goal_id
      if (item.released && above && ids.has(above)) { delete item.released; this.#save(item, 'covered', operator) }
    }
    for (const w of this.#hanging(ids)) if ((w as Row).released) { delete (w as Row).released; this.l.claims.save(w, 'covered', null) }
  }
  #hanging(ids: Set<string>): Work[] {
    return (this.db.prepare("SELECT doc FROM work_items WHERE json_extract(doc,'$.goal_id') IS NOT NULL").all() as { doc: string }[])
      .map((row) => JSON.parse(row.doc) as Work).filter((w) => ids.has((w as Row).goal_id))
  }
  /** Saved first, so that whether a matter is held is asked of what holds now. What stood still already is left alone. */
  #follow(goalId: string) { this.#later.push(() => { for (const w of this.#hanging(this.#under(goalId))) if (!['verified', 'closed'].includes(w.state)) this.#either(w) }) }
  #either(w: Work) { if (this.l.claims.held(w)) this.l.claims.quiet(w); else this.l.claims.wake(w) }
  #later: (() => void)[] = []
  #settle() { for (const run of this.#later.splice(0)) run() }

  #rank(item: Doc, before: unknown) {
    const line = this.#all('todo').filter((one) => one.item_id !== item.item_id && one.state === 'waiting').sort((a, b) => a.rank - b.rank)
    if (before === null) return (line.at(-1)?.rank ?? 0) + 1
    const at = line.findIndex((one) => one.item_id === before)
    if (at < 0) throw invalid('before')
    return at ? (line[at - 1]!.rank + line[at]!.rank) / 2 : line[0]!.rank - 1
  }
  #giveBack(todo: Doc, actor: string, attempt?: string) {
    const idea = this.get(todo.idea_id)
    if (!idea || idea.todo_id !== todo.item_id) return
    Object.assign(idea, { state: idea.talks.length ? 'talking' : 'new', todo_id: null })
    idea.generation += 1
    this.#save(idea, 'given_back', actor, attempt)
  }

  /** Somebody has it as work now. The matter carries the goal, and from here on speaks for the to-do. */
  begun(todo: Doc, w: Work, actor: string | null, attempt?: string) {
    if (todo.state !== 'waiting' && todo.state !== 'proposed') throw conflict()
    Object.assign(todo, { state: 'started', work_id: w.work_id })
    todo.generation += 1
    Object.assign(w, { todo_id: todo.item_id, ...(todo.goal_id ? { goal_id: todo.goal_id } : {}), ...(todo.released ? { released: true } : {}) })
    delete todo.shelved
    this.#save(todo, 'begun', actor, attempt)
    this.l.claims.save(w, 'begun', actor === operator ? operator : null)
  }

  /** Whoever leads it was asked what comes next, with this much of it done. */
  asked(goal: Doc, message: string, mark: number) {
    goal.lead_mark = mark
    this.#link(goal.space_id, message, goal.item_id)
    this.#save(goal, 'asked', null)
  }

  // ---- the user, through the page ----

  control(input: Row): Row {
    const { action, ...fields } = input
    if (typeof action !== 'string') throw invalid('action')
    if (['idea', 'todo', 'goal'].includes(action)) {
      this.#only(fields, ['client_request_id', 'space_id', 'message_id', 'text', 'done', 'goal_id', 'owner_id', 'external', 'from', 'lead_id', 'parent_id'])
      const request = fields.client_request_id
      if (!validId(request)) throw invalid('client_request_id')
      return this.#atomic(() => {
        const before = this.db.prepare('SELECT doc FROM board_items WHERE request=?').get(request) as { doc: string } | undefined
        if (before) return { item: this.#shown(JSON.parse(before.doc)), deduplicated: true }
        const data = { ...fields, request }
        if (action === 'idea') { const { item, merged } = this.idea(data, operator); return { item: this.#shown(item), deduplicated: false, ...(merged ? { merged } : {}) } }
        return { item: this.#shown(action === 'todo' ? this.todo(data, operator, true) : this.goal(data, operator, true)), deduplicated: false }
      })
    }
    if (action === 'talk' || action === 'start') return this.#send(action, fields)
    // Matters already under way are set aside, let go on and hung on a goal here as well.
    if (fields.work_id !== undefined) {
      this.#only(fields, ['work_id', 'space_id', 'generation', 'reason', 'goal_id'])
      return this.#atomic(() => {
        const w = this.l.claims.get(fields.space_id, fields.work_id)
        if (!w || !this.l.claims.visible(w, operator)) throw missing()
        if (w.generation !== fields.generation) throw conflict()
        return { work: this.work(action, w, fields, operator) }
      })
    }
    this.#only(fields, ['item_id', 'generation', 'text', 'done', 'goal_id', 'owner_id', 'external', 'lead_id', 'parent_id', 'auto', 'before', 'reason'])
    return this.#atomic(() => {
      const item = this.get(fields.item_id)
      if (!this.visible(item, operator)) throw missing()
      if (item.generation !== fields.generation) throw conflict()
      return { item: this.#shown(this.change(action, item, fields, operator)) }
    })
  }
  #only(fields: Row, names: string[]) {
    const other = Object.keys(fields).find((key) => !names.includes(key))
    if (other) throw invalid(other)
  }
  #atomic<T>(run: () => T): T {
    this.#later = []
    return atomic(this.db, () => { const result = run(); this.#settle(); return result })
  }

  /** Set aside, go on, let go on by itself, or hang on a goal. Whoever is at it this moment ends the turn, and it counts. */
  work(action: string, w: Work, input: Row, actor: string) {
    if (w.step || ['verified', 'closed'].includes(w.state) && action !== 'attach') throw conflict()
    if (action === 'attach') Object.assign(w, { goal_id: this.#goal(input.goal_id, actor) })
    else if (['shelve', 'resume', 'release'].includes(action)) this.#aside(action, w, input, actor)
    else throw invalid('action')
    this.l.claims.save(w, action, actor === operator ? operator : actor)
    this.#either(w)
    this.db.prepare('UPDATE spaces SET revision=revision+1 WHERE space_id=?').run(w.space_id)
    return this.l.claims.view(this.l.claims.get(w.space_id, w.work_id), true)
  }

  /** Taking an idea to a talk and starting a to-do both go out as the user's own message, in one change with what follows from it. */
  #send(action: string, fields: Row): Row {
    this.#only(fields, ['item_id', 'generation', 'client_request_id', 'space_id', 'body', 'mentioned_member_ids', 'owner_id'])
    if (!validId(fields.client_request_id)) throw invalid('client_request_id')
    const item = this.get(fields.item_id)
    if (!this.visible(item, operator)) throw missing()
    const again = this.db.prepare('SELECT space_id,result_id FROM requests WHERE client_request_id=?').get(fields.client_request_id) as { space_id: string; result_id: string } | undefined
    if (again) {
      if (!this.db.prepare('SELECT 1 FROM board_links WHERE message_id=? AND item_id=?').get(again.result_id, item.item_id)) throw new CoreError('request_conflict', 409)
      return { item: this.#shown(item), message: this.l.message(again.space_id, again.result_id), deduplicated: true }
    }
    if (item.generation !== fields.generation) throw conflict()
    this.#later = []
    const input: Row = { client_request_id: fields.client_request_id }
    let space = item.space_id
    if (action === 'talk') {
      if (item.kind !== 'idea' || item.state === 'taken') throw conflict()
      space = typeof fields.space_id === 'string' ? fields.space_id : space
      const said = typeof fields.body === 'string' ? fields.body.trim() : ''
      input.body = said ? said + '\n\n' + item.text : item.text
      input.mentioned_member_ids = fields.mentioned_member_ids ?? []
    } else {
      if (item.kind !== 'todo' || !['waiting', 'proposed'].includes(item.state)) throw conflict()
      if (this.held(item)) throw new CoreError('board_shelved', 409)
      const who = this.#person(space, fields.owner_id ?? item.owner_id, 'owner_id')
      if (!who) throw invalid('owner_id')
      // What has to be true at the end comes along as points of its own.
      input.body = item.text
      input.mentioned_member_ids = [who]
      input.plan = {}
    }
    const { message } = this.l.submit(space, 'message', input, (sent: Row) => {
      const held = this.get(item.item_id)
      if (held?.generation !== item.generation) throw conflict()
      this.#link(space, sent.message_id, item.item_id)
      if (action === 'talk') {
        Object.assign(item, { state: 'talking', talks: [...item.talks, { space_id: space, message_id: sent.message_id, at: now() }].slice(-NOTES) })
        delete item.reason
        item.generation += 1
        this.#save(item, 'talk', operator)
      } else {
        const row = this.db.prepare('SELECT doc FROM work_items WHERE space_id=? AND message_id=? AND part=1').get(space, sent.message_id) as { doc: string }
        const w = JSON.parse(row.doc)
        for (const text of item.done) this.l.claims.ask(w, text)
        this.begun(item, w, operator)
      }
      this.#settle()
    })
    return { item: this.#shown(this.get(item.item_id)!), message, deduplicated: false }
  }

  // ---- members ----

  /** For the turn at hand: what is aimed at, what waits, and only those ideas that this talk is about. */
  project(b: Binding, rows: { message_id: string; body?: string; wake?: string | null }[]) {
    const all = this.#all().filter((item) => this.visible(item, b.member_id))
    if (!all.length) return {}
    // Aims of a closed room are not laid before a talk in another place.
    const goals = all.filter((item) => item.kind === 'goal' && ['active', 'proposed'].includes(item.state) && (item.space_id === b.space_id || this.#open(item.space_id)))
    const todos = all.filter((item) => item.kind === 'todo' && ['waiting', 'proposed'].includes(item.state) && item.space_id === b.space_id && !this.held(item)).sort((x, y) => x.rank - y.rank)
    // What was only read along on the way here does not bring its ideas with it.
    const linked = new Set(rows.filter((row) => row.wake).flatMap((row) => (this.db.prepare('SELECT item_id FROM board_links WHERE message_id=?').all(row.message_id) as { item_id: string }[]).map((one) => one.item_id)))
    const said = pairs(rows.filter((row) => row.wake).map((row) => row.body ?? '').join(' ')).set
    const about = (text: string) => { const own = [...pairs(text).set]; return own.length > 3 && own.filter((pair) => said.has(pair)).length * 2 > own.length }
    const ideas = all.filter((item) => item.kind === 'idea' && ['new', 'talking'].includes(item.state) && item.space_id === b.space_id || linked.has(item.item_id))
      .filter((item) => item.kind === 'idea' && (linked.has(item.item_id) || about(item.text))).slice(-SEEN.ideas)
    // The goal this member is asked about right now, with what was done for it.
    const asked = (goal: Doc) => linked.has(goal.item_id)
    goals.sort((x, y) => Number(asked(y)) - Number(asked(x)))
    const sofar = (goal: Doc) => this.#works(b.member_id).filter((w) => (w as Row).goal_id === goal.item_id && w.space_id === b.space_id).slice(-20).map((w) => ({ work_id: w.work_id, title: w.title, state: w.state }))
    const board = {
      ...(goals.length ? { goals: goals.slice(0, SEEN.goals).map((goal) => ({ ...this.brief(goal), ...(this.l.archive?.pathFor(goal.item_id) ? { folder: this.l.archive.pathFor(goal.item_id) } : {}), ...(asked(goal) ? { this_turn: true, so_far: sofar(goal) } : {}) })) } : {}),
      ...(todos.length ? { todos: todos.slice(0, SEEN.todos).map((todo) => ({ ...this.brief(todo), ...(this.l.archive?.pathFor(todo.item_id) ? { folder: this.l.archive.pathFor(todo.item_id) } : {}) })), ...(todos.length > SEEN.todos ? { more_todos: todos.length - SEEN.todos } : {}) } : {}),
      ...(ideas.length ? { ideas: ideas.map((idea) => this.brief(idea.space_id === b.space_id ? idea : { ...idea, notes: [] })) } : {}),
    }
    return Object.keys(board).length ? { board } : {}
  }
  brief(item: Doc): Row {
    const common = { item_id: item.item_id, text: item.text, ...(['active', 'waiting', 'new'].includes(item.state) ? {} : { state: item.state }) }
    if (item.kind === 'idea') return { ...common, by: item.by ?? 'user', ...(item.notes.length ? { notes: item.notes.slice(-3).map((note: Row) => ({ by: note.by ?? 'user', text: note.text })) } : {}), ...(item.todo_id ? { todo_id: item.todo_id } : {}) }
    const shelved = item.shelved ? { shelved: item.shelved.reason ?? true } : this.held(item) ? { shelved: 'by_the_goal_above' } : {}
    const done = item.done.length ? { done: item.done } : {}
    if (item.kind === 'goal') return { ...common, ...done, ...(item.lead_id ? { lead_id: item.lead_id } : {}), ...(item.auto ? { auto: true } : {}), ...(item.parent_id ? { parent_id: item.parent_id } : {}), ...shelved }
    return { ...common, ...done, ...(item.goal_id ? { goal_id: item.goal_id } : {}), ...(item.owner_id ? { owner_id: item.owner_id } : {}), ...(item.external ? { external: true } : {}), ...shelved }
  }

  /** Ideas a member puts down along with its answer. One that does not fit is left out; it costs no answer. */
  take(turn: Turn, answer: Row, reply: string | null) {
    if (!Array.isArray(answer.ideas)) return
    const inputs = new Set<string>(JSON.parse((turn as Row).inputs ?? '[]'))
    for (const one of answer.ideas.slice(0, 3)) {
      try {
        if (!one || typeof one !== 'object') throw invalid('ideas')
        const from = inputs.has(one.message_id) ? one.message_id : reply ?? [...inputs][0] ?? null
        this.idea({ text: one.text, space_id: turn.space_id, message_id: from, ...(one.item_id !== undefined ? { item_id: one.item_id } : {}) }, turn.member_id, turn.attempt_id)
      } catch (error) {
        if (!(error instanceof CoreError)) throw error
        record(this.db, turn.space_id, 'board.declined', turn.attempt_id, { actor: turn.member_id, reason: error.message })
      }
    }
  }

  /** What a member asks for before its final answer. It is told what really came of each, so it never announces what was not done. */
  ask(b: Binding, turn: Turn, asked: unknown): Row {
    const list = Array.isArray(asked) ? asked : [asked]
    if (!list.length || list.length > OPS) return { ok: false, reason: 'invalid' }
    return { results: list.map((one) => this.#one(b, turn, one)) }
  }
  #one(b: Binding, turn: Turn, asked: any): Row {
    const no = (reason: string, more: Row = {}) => ({ ok: false, reason, ...more })
    if (!asked || typeof asked !== 'object' || Array.isArray(asked)) return no('invalid')
    const { action, ...fields } = asked as Row
    const me = b.member_id
    // From a room or a private chat only that place is in reach. The lobby reaches every place this member may see.
    const reach = (item: Doc | null): item is Doc => this.visible(item, me) && (b.space_id === 'lobby' ? this.#open(item.space_id) || this.l.joined(item.space_id, me) : item.space_id === b.space_id || this.#open(item.space_id))
    const speaks = userSpeaks(this.db, turn.attempt_id)
    try {
      if (action === 'list') {
        const kind = fields.kind
        if (!['idea', 'todo', 'goal'].includes(kind)) return no('invalid', { field: 'kind' })
        const items = this.#all(kind).filter((item) => reach(item) && (fields.all === true || !['dropped', 'taken', 'started', 'reached'].includes(item.state)))
        if (kind === 'todo') items.sort((x, y) => x.rank - y.rank)
        return { ok: true, action, items: items.slice(-40).map((item) => this.brief(item)), ...(items.length > 40 ? { more: items.length - 40 } : {}) }
      }
      if (action === 'idea') {
        // For putting a whole list in order. A few that come up on the way go along with the answer instead.
        this.#only(fields, ['text', 'item_id', 'message_id'])
        if (fields.message_id !== undefined && !(JSON.parse((turn as Row).inputs ?? '[]') as string[]).includes(fields.message_id)) return no('invalid', { field: 'message_id' })
        const { item, merged } = this.#atomic(() => this.idea({ ...fields, space_id: b.space_id }, me, turn.attempt_id))
        return { ok: true, action, item: this.brief(item), ...(merged ? { merged } : {}) }
      }
      if (action === 'todo' || action === 'goal') {
        const { asked: wanted, ...rest } = fields
        this.#only(rest, ['text', 'done', 'goal_id', 'owner_id', 'external', 'from', 'lead_id', 'parent_id', 'message_id'])
        if (rest.message_id !== undefined && !(JSON.parse((turn as Row).inputs ?? '[]') as string[]).includes(rest.message_id)) return no('invalid', { field: 'message_id' })
        for (const key of ['from', 'goal_id', 'parent_id']) if (rest[key] != null && !reach(this.get(rest[key]))) return no('invalid', { field: key })
        // Only what the user asked for with their own words in this turn stands at once. Everything else waits for a nod.
        const agreed = wanted === true && speaks
        // Asked for again after a break, it is there already.
        const request = digest(JSON.stringify([turn.attempt_id, action, line(rest.text, TEXT), rest.from ?? null]))
        const before = this.db.prepare('SELECT doc FROM board_items WHERE request=?').get(request) as { doc: string } | undefined
        if (before) return { ok: true, action, item: this.brief(JSON.parse(before.doc)) }
        const item = this.#atomic(() => {
          const input = { ...rest, space_id: b.space_id, request }
          return action === 'todo' ? this.todo(input, me, agreed, turn.attempt_id) : this.goal(input, me, agreed, turn.attempt_id)
        })
        return { ok: true, action, item: this.brief(item), ...(agreed ? {} : { waits_for_the_user: true }) }
      }
      if (fields.work_id !== undefined) {
        const w = this.l.claims.rows(b.space_id).find((one: Work) => one.work_id === fields.work_id)
        if (!w || !this.l.claims.visible(w, me)) return no('not_found')
        if (action === 'begin') {
          const todo = this.get(fields.item_id)
          if (!reach(todo) || todo.kind !== 'todo') return no('not_found')
          if (w.owner_id !== me || w.step) return no('not_yours')
          if (!speaks && todo.state !== 'waiting') return no('needs_the_user')
          if (!speaks && this.held(todo)) return no('shelved')
          this.#atomic(() => this.begun(todo, w, me, turn.attempt_id))
          return { ok: true, action, item: this.brief(todo), work_id: w.work_id }
        }
        if (!speaks && !(action === 'attach' && w.owner_id === me)) return no('needs_the_user')
        const { work_id: _, ...rest } = fields
        this.#only(rest, ['reason', 'goal_id'])
        if (rest.goal_id != null && !reach(this.get(rest.goal_id))) return no('invalid', { field: 'goal_id' })
        const view = this.#atomic(() => this.work(action, w, rest, me))
        return { ok: true, action, work_id: w.work_id, ...(view.held ? { still_shelved: true } : {}) }
      }
      const item = this.get(fields.item_id)
      if (!reach(item)) return no('not_found')
      const { item_id: _, ...rest } = fields
      this.#only(rest, ['text', 'done', 'goal_id', 'owner_id', 'external', 'lead_id', 'parent_id', 'auto', 'before', 'reason'])
      for (const key of ['goal_id', 'parent_id']) if (rest[key] != null && !reach(this.get(rest[key]))) return no('invalid', { field: key })
      // Its own words, not agreed to yet, a member may put right or take back. The rest is the user's to say, in this turn.
      const own = item.by === me && ['new', 'proposed'].includes(item.state) && ['edit', 'drop'].includes(action)
      if (!speaks && !own) return no('needs_the_user')
      const changed = this.#atomic(() => this.change(action, item, rest, me, turn.attempt_id))
      return { ok: true, action, item: this.brief(changed) }
    } catch (error: any) {
      if (!(error instanceof CoreError)) throw error
      const { field, item } = error as CoreError & { field?: string; item?: Doc }
      return no(error.message === 'invalid_input' ? 'invalid' : error.message === 'board_conflict' ? 'not_in_that_state' : error.message, { ...(field ? { field } : {}), ...(item ? { item: this.brief(item) } : {}) })
    }
  }
  #open(space: string) {
    return space === 'lobby' || Boolean(this.db.prepare("SELECT 1 FROM room_info WHERE space_id=? AND visibility='all'").get(space))
  }
}
