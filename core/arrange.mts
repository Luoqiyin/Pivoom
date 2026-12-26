import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { operator } from '../group/state.mjs'
import type { MemberId, TodoStand, WorkItem } from '../shared/core.mts'
import type { Board } from './board.mts'
import { append, checklist } from './checklist.mts'
import { line } from './questions.mjs'
import { atomic, now, record } from './storage.mts'
import { pickHelper } from './work-policy.mjs'

type Row = Record<string, any>
type Work = WorkItem & { sources: string[]; step?: Row; plan?: Row }
type Now = { goals: Map<string, { going: boolean; stopped: number }>; full: Set<string>; free(space: string, m: Row): boolean }
type Todo = NonNullable<ReturnType<Board['get']>>

/** This many matters of one goal waiting or stopped at once: nothing new is begun there until the user has looked. */
const STOPS = 2
const over = (w: Work) => ['verified', 'closed'].includes(w.state)

/**
 * Puts members to the settled to-dos under a goal the user switched this on for. Only what the user agreed to is taken;
 * an idea or a proposal never is. One matter at a time for each goal and each member, the next one after the last was
 * checked. What it begins is an ordinary matter with a plan, so going on, checking and asking work as they do everywhere.
 */
export class Arranger {
  l: any
  db: DatabaseSync
  /** Something it depends on was saved since the last look. */
  stirred = true
  constructor(ledger: any) {
    this.l = ledger
    this.db = ledger.db
    ledger.arranger = this
  }

  /** The goal or one above it is switched on, and all of them are still aimed at. */
  on(goalId: string | null | undefined): boolean {
    let found = false
    for (let id = goalId, i = 0; id && i < 8; i += 1) {
      const goal = this.l.board.get(id)
      if (!goal || goal.state !== 'active') return false
      found ||= goal.auto === true
      id = goal.parent_id
    }
    return found
  }

  #works(): Work[] {
    return (this.db.prepare("SELECT doc FROM work_items WHERE json_extract(doc,'$.state') NOT IN ('verified','closed')").all() as { doc: string }[])
      .map((row) => JSON.parse(row.doc) as Work).filter((w) => !this.l.claims.held(w))
  }

  /** How things stand right now: whose hands are full, and which goal has something going on or has come to a stop. */
  #now(): Now {
    const works = this.#works(), full = new Set<string>(), goals = new Map<string, { going: boolean; stopped: number }>()
    const halted = (w: Row) => Boolean(w.state === 'waiting' || w.stuck || w.takeover || w.check_stuck)
    for (const w of works) {
      const steps = w.plan ? works.filter((s) => s.step?.project_id === w.work_id) : []
      // Whoever leads a plan is free while others are at its steps.
      if (w.owner_id && !steps.length && ['working', 'partial'].includes(w.state) && !halted(w)) full.add(w.owner_id)
      if (w.step || !w.goal_id || w.state === 'done' && !(w as Row).autoReview && !w.check_stuck) continue
      const at = goals.get(w.goal_id) ?? { going: false, stopped: 0 }
      const stopped = halted(w) || steps.some(halted) && !steps.some((s) => ['working', 'partial', 'done'].includes(s.state) && !halted(s))
      if (stopped) at.stopped += 1
      else at.going = true
      goals.set(w.goal_id, at)
    }
    for (const { member_id } of this.db.prepare("SELECT DISTINCT member_id FROM native_turns WHERE state IN ('submitted','running')").all() as { member_id: string }[]) full.add(member_id)
    const called = new Set((this.db.prepare("SELECT DISTINCT space_id||' '||member_id k FROM deliveries WHERE state='queued' AND wake IS NOT NULL").all() as { k: string }[]).map((one) => one.k))
    return { goals, full, free: (space: string, m: Row) => m.state === 'ready' && !full.has(m.member_id) && !called.has(space + ' ' + m.member_id) }
  }
  /** Who may see it and has quota left above the line the user set. */
  #able(space: string, message: string | null): Row[] {
    return this.l.claims.candidates({ space_id: space, sources: message ? [message] : [] }).filter((m: Row) => m.state !== 'unavailable' && m.quota_left_percent !== 0)
  }

  /** Every to-do this may begin, and what becomes of it now. Nothing is changed. */
  look(): Map<string, TodoStand> {
    const stands = new Map<string, TodoStand>()
    const todos = (this.l.board.list('todo') as Todo[]).filter((todo) => todo.state === 'waiting' && this.on(todo.goal_id) && !this.l.board.held(todo)).sort((a, b) => a.rank - b.rank)
    if (!todos.length) return stands
    const at = this.#now()
    for (const todo of todos) {
      const goal = at.goals.get(todo.goal_id!) ?? { going: false, stopped: 0 }
      at.goals.set(todo.goal_id!, goal)
      const stand = (): TodoStand => {
        if (this.l.space(todo.space_id).state !== 'active') return { why: 'nobody' }
        if (goal.stopped >= STOPS) return { why: 'stopped' }
        if (todo.external && !todo.allowed) return { why: 'ask' }
        if (goal.going) return { why: 'after' }
        const able = this.#able(todo.space_id, todo.message_id).filter((m) => !todo.owner_id || m.member_id === todo.owner_id)
        if (!able.length) return { why: 'nobody' }
        const who = pickHelper(able.filter((m) => at.free(todo.space_id, m)) as never) as MemberId | null
        if (!who) return { why: 'busy' }
        goal.going = true
        at.full.add(who)
        return { why: 'next', who }
      }
      stands.set(todo.item_id, stand())
    }
    return stands
  }

  /** What only the user can let go ahead, said once it stands in line. */
  attention() {
    return [...this.look()].filter(([, stand]) => stand.why === 'ask').map(([id]) => this.l.board.get(id) as Todo).filter((todo) => this.l.board.visible(todo, operator))
      .map((todo) => ({ item_id: todo.item_id, kind: 'problem', reason: 'todo_asks', space_id: todo.space_id, message_id: todo.message_id, title: todo.text, generation: todo.generation, created_at: todo.updated_at }))
  }

  /** The matter, who has it and why are saved in one change, so a restart begins nothing twice. The plan's own look calls the member. */
  #begin(todo: Todo, who: MemberId) {
    const { l } = this, space = todo.space_id, id = randomUUID(), at = now()
    l.dispatch.say(space, id, 'board.arranged', who, todo.message_id)
    if (todo.message_id) this.db.prepare('INSERT INTO sources VALUES(?,?,?)').run(space, id, todo.message_id)
    this.#readers(space, id, todo.message_id)
    const list = checklist(todo.text)
    // The user agreed to these words, so nobody else can wave them away.
    for (const text of todo.done as string[]) append(list, text, 'user')
    const w = { space_id: space, message_id: id, part: 1, work_id: randomUUID(), title: line(todo.text, 100), checklist: list, owner_id: who, generation: 1, state: 'working',
      participants: [who], sources: [id, ...(todo.message_id ? [todo.message_id] : [])], created_at: at, updated_at: at, plan: { state: 'active' }, arranged: true }
    l.claims.link(w, id)
    l.board.begun(todo, w, null)
    this.db.prepare('UPDATE spaces SET revision=revision+1 WHERE space_id=?').run(space)
  }
  #readers(space: string, id: string, message: string | null) {
    for (const actor of [operator, ...this.#able(space, message).map((m) => m.member_id)]) this.db.prepare('INSERT OR IGNORE INTO readers VALUES(?,?,?)').run(space, id, actor)
  }

  /** Nothing left to do under a goal: whoever leads it is asked, once, whether it is reached or what should come next. */
  #lead(goal: Todo, at: Now): boolean {
    if (goal.state !== 'active' || !goal.lead_id || !this.on(goal.item_id) || this.l.board.held(goal) || this.l.space(goal.space_id).state !== 'active') return false
    const { l, db } = this
    const under = (l.board.list() as Todo[]).filter((one) => one.goal_id === goal.item_id || one.parent_id === goal.item_id)
    if (under.some((one) => ['proposed', 'waiting', 'active'].includes(one.state))) return false
    const works = (db.prepare("SELECT doc FROM work_items WHERE json_extract(doc,'$.goal_id')=?").all(goal.item_id) as { doc: string }[]).map((row) => JSON.parse(row.doc) as Work)
    if (works.some((w) => !over(w))) return false
    // What the user turned down does not count, or it would be asked again at once.
    const mark = works.filter((w) => w.state === 'verified' || w.result_message_id).length + under.filter((one) => one.state === 'reached').length
    if (goal.lead_mark === mark) return false
    const lead = this.#able(goal.space_id, goal.message_id).find((m) => m.member_id === goal.lead_id)
    if (!lead || !at.free(goal.space_id, lead)) return false
    const id = randomUUID()
    l.dispatch.say(goal.space_id, id, 'board.lead', goal.lead_id, goal.message_id)
    if (goal.message_id) db.prepare('INSERT INTO sources VALUES(?,?,?)').run(goal.space_id, id, goal.message_id)
    this.#readers(goal.space_id, id, goal.message_id)
    l.board.asked(goal, id, mark)
    l.dispatch.route(goal.space_id, id, [goal.lead_id], [goal.lead_id])
    db.prepare('UPDATE spaces SET revision=revision+1 WHERE space_id=?').run(goal.space_id)
    at.full.add(goal.lead_id)
    return true
  }

  advance(force = false): boolean {
    if (!this.stirred && !force) return false
    this.stirred = false
    const goals = (this.l.board.list('goal') as Todo[]).filter((goal) => this.on(goal.item_id))
    if (!goals.length) return false
    const moved = new Set<string>()
    for (const [id, { why, who }] of this.look()) {
      if (why !== 'next') continue
      const todo = this.l.board.get(id) as Todo
      atomic(this.db, () => this.#begin(todo, who!))
      moved.add(todo.space_id)
    }
    const at = this.#now()
    for (const goal of goals) if (atomic(this.db, () => this.#lead(this.l.board.get(goal.item_id), at))) moved.add(goal.space_id)
    for (const space of moved) this.l.dispatch.changed(this.l.space(space), 'native')
    return moved.size > 0
  }
}
