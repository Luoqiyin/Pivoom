import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { operator } from '../group/state.mjs'
import type { MemberId, ProjectStuck, WorkItem } from '../shared/core.mts'
import { atomic, now, record } from './storage.mts'
import { line } from './questions.mjs'
import { append, checklist } from './checklist.mts'
import { pickHelper } from './work-policy.mjs'

type Kind = 'project.invalid' | 'project.step' | 'project.go_on' | 'project.check' | 'project.sum' | 'project.take_over' | 'project.changed' | 'project.recheck' | 'project.replan' | 'project.lay_out' | 'project.arranged' | 'project.ready' | 'project.resumed' | 'work.resumed'
/** Kept on the matter itself, so it is saved in the same change as whoever is called because of it. */
type Track = { call?: Kind; asked?: { mark: string; items: number; at: number } | null; quiet?: number; turns?: number; returns?: number; tried?: { result: string; who: MemberId[] }; unsure?: boolean; allowed?: boolean }
type Step = NonNullable<WorkItem['step']> & Track
type Plan = NonNullable<WorkItem['plan']> & Track & { summing?: boolean }
type Work = Omit<WorkItem, 'step' | 'plan'> & { sources: string[]; step?: Step; plan?: Plan; arranged?: boolean; nudged?: boolean; refused?: boolean }
type Member = { member_id: MemberId; display_name?: string; state: string; tier: string | null; binding_rev?: number; quota_guard?: { stopped?: boolean }; quota_left_percent: number | null }
type Ledger = { db: DatabaseSync; space(id: string): { state: string }; dispatch: { members(space: string): Member[]; get(space: string, member: MemberId): { released?(): void } | undefined; changed(space: unknown, reason: string): void } }
type Claims = {
  l: Ledger; db: DatabaseSync
  rows(space: string): Work[]; get(space: string, id: string): Work | null
  visible(w: Work, actor: string): boolean; ensureList(w: Work): NonNullable<WorkItem['checklist']>; candidates(w: Work): Member[]; reviewers(w: Work, tried?: string[]): Member[]
  save(w: Work, action: string, actor: string | null, attempt?: string): void
  clearReview(w: Work): void
  advanceReview(w: Work, held: string | null): void
  busy(w: Work): unknown
  held(w: Work): boolean
  notify(w: Work, body: Kind, who: MemberId, readers: MemberId[]): void
}

const MAX_STEPS = 20
/** Woken this often without a word of news, or this often without one more point done: the user is told instead. */
const QUIET_LIMIT = 3
const TURN_LIMIT = 8
const RETURN_LIMIT = 3
const GAP = 60_000
/** Somebody who just went, or was not back yet after a restart, is given this long before the user is told. */
const AWAY_GRACE = 60_000
// These pass by themselves: looked at again every time. The others wait for the user or for news from the member.
const passing = new Set<ProjectStuck>(['member_away', 'quota', 'no_checker'])

const over = (w: Work) => w.state === 'verified' || w.state === 'closed'
/** What comes after may start. Something delivered counts only once it was checked, unless it was marked as needing no check. */
export const passed = (w: Work) => over(w) || w.state === 'done' && !w.step?.check
const words = (value: unknown) => (Array.isArray(value) ? value : []).map((one) => line(one, 240)).filter((one): one is string => Boolean(one))

/** Steps that can never start, each waiting for the other. */
function circular(steps: { n: number; after: number[] }[]) {
  const done = new Set<number>()
  for (let last = -1; last !== done.size;) {
    last = done.size
    for (const step of steps) if (step.after.every((n) => done.has(n))) done.add(step.n)
  }
  return done.size !== steps.length
}

/**
 * A matter that takes several steps. Each step is an ordinary work item with its own owner, requirements and work
 * document; what is added here is the order, and that the next member is called without anybody having to say so.
 * A plan grants no permission. Nothing here judges the work: a step passes when a member who took no part checked it.
 */
export class Projects {
  claims: Claims
  /** Something a plan depends on was saved since the last look. */
  stirred = true
  #away = new Map<string, number>()
  constructor(claims: Claims) { this.claims = claims }

  steps(plan: Work) {
    return this.claims.rows(plan.space_id).filter((w) => w.step?.project_id === plan.work_id).sort((a, b) => a.step!.n - b.step!.n)
  }

  #member(space: string, value: unknown): MemberId | null {
    const name = typeof value === 'string' ? value.trim().replace(/^@/, '') : ''
    const here = this.claims.l.dispatch.members(space)
    return (here.find((m) => m.member_id === name) ?? here.find((m) => m.display_name === name))?.member_id ?? null
  }

  /** The owner lays out the steps, or adds more later. Numbers go on from the last one. False: they could not be used. */
  plan(w: Work, raw: unknown, actor: MemberId, attempt?: string) {
    if (w.step || !Array.isArray(raw) || !raw.length) return false
    const have = this.steps(w), first = (have.at(-1)?.step!.n ?? 0) + 1
    if (first - 1 + raw.length > MAX_STEPS) return false
    const fresh = raw.map((one, i) => {
      const title = line(one?.title, 100)
      const after = Array.isArray(one?.after) ? [...new Set<number>(one.after)] : []
      return title && after.every((n) => Number.isSafeInteger(n) && n > 0 && n < first + raw.length) ? {
        title, owner: this.#member(w.space_id, one.owner), done: words(one.done).slice(0, 16),
        step: { project_id: w.work_id, n: first + i, after, check: one.check !== false, checker: this.#member(w.space_id, one.check), files: words(one.files).slice(0, 16), ...(one.external === true || one.external === 'message' ? { external: one.external } : {}) },
      } : null
    })
    if (fresh.some((one) => !one) || circular([...have.map((s) => s.step!), ...fresh.map((one) => one!.step)])) return false
    const root = this.claims.db.prepare('SELECT 1 FROM messages WHERE space_id=? AND message_id=?').get(w.space_id, w.message_id)
    if (!root) return false
    for (const one of fresh) {
      const { title, owner, done, step } = one!
      const list = checklist(done[0] ?? title)
      for (const text of done.slice(1)) append(list, text, 'owner')
      this.claims.save({ space_id: w.space_id, message_id: w.message_id, part: w.part * 1000 + step.n, work_id: randomUUID(), title, checklist: list,
        owner_id: owner, generation: 0, state: 'planned', participants: [], sources: [w.message_id], created_at: now(), updated_at: now(), step }, 'planned', actor, attempt)
    }
    w.plan = { ...w.plan, state: w.plan?.state ?? 'active', asked: null, quiet: 0, turns: 0 }
    return true
  }

  /** What a member sees of the plan around the matter in front of it. */
  shown(w: Work, latest: (id: string) => { deliverables: { summary: string | null; result_message_id: string | null } } | null) {
    const row = (s: Work, full: boolean) => {
      const handed = full ? latest(s.work_id)?.deliverables : null
      return { n: s.step!.n, title: s.title, owner_id: s.owner_id, state: s.state, ...(s.step!.after.length ? { after: s.step!.after } : {}),
        ...(handed?.summary ? { result: handed.summary, result_message_id: handed.result_message_id } : {}) }
    }
    if (w.plan) return { plan: { state: w.plan.state, steps: this.steps(w).map((s) => row(s, true)) } }
    const parent = w.step && this.claims.get(w.space_id, w.step.project_id)
    if (!parent) return {}
    const all = this.steps(parent)
    return { step: { n: w.step!.n, of: all.length, project: parent.title, project_owner_id: parent.owner_id, before: all.filter((s) => w.step!.after.includes(s.step!.n)).map((s) => row(s, true)) } }
  }

  /** Whoever was called for this matter and has not ended: at it, or held up for a reason the user should know. */
  #hold(w: Work): 'busy' | ProjectStuck | null {
    const called = this.claims.db.prepare(`SELECT d.member_id,t.state,t.binding_rev,coalesce(r.auto_count,0) resumed
      FROM work_links k JOIN deliveries d USING(space_id,message_id) LEFT JOIN native_turns t USING(attempt_id)
      LEFT JOIN turn_resumptions r ON r.successor=t.attempt_id
      WHERE k.space_id=? AND k.work_id=? AND k.message_id<>? AND d.wake IS NOT NULL
        AND (d.state='queued' OR t.state IN ('running','submitted','unknown_outcome'))`)
      .all(w.space_id, w.work_id, w.message_id) as { member_id: MemberId; state: string | null; binding_rev: number | null; resumed: number }[]
    if (!called.length) return null
    const here = this.claims.l.dispatch.members(w.space_id)
    for (const one of called) {
      if (one.state === 'running' || one.state === 'submitted') return 'busy'
      const member = here.find((m) => m.member_id === one.member_id)
      if (one.state === 'unknown_outcome') {
        if (w.step?.external && w.state !== 'done') return 'unsure'
        if (one.resumed >= 2 || member?.binding_rev && member.binding_rev !== one.binding_rev) return 'interrupted'
      }
      if (member?.quota_guard?.stopped) return 'quota'
      if (!member || member.state === 'unavailable') return 'member_away'
    }
    return 'busy'
  }

  /** A turn that broke off while something may already have been sent or paid: only the user can say whether to go on. */
  unsure(attempt: string) {
    return Boolean(this.claims.db.prepare(`SELECT 1 FROM deliveries d JOIN work_links k USING(space_id,message_id) JOIN work_items w USING(work_id)
      WHERE d.attempt_id=? AND d.wake IS NOT NULL AND k.message_id<>w.message_id AND json_extract(w.doc,'$.step.external') IN (1,'message')
        AND json_extract(w.doc,'$.state') NOT IN ('done','verified','closed')`).get(attempt))
  }

  /** The turn that broke off is before the user already, with what can be done about it. */
  broken(w: Work) { return ['interrupted', 'unsure'].includes(this.#hold(w) ?? '') }

  /** Whether something went out is a fact about the step, not about the turn: it stays open until the user has dealt with
   *  it, whatever is asked of the step or whoever has it by then. */
  #open(w: Work) { return Boolean(w.step && (w.step.unsure || this.#hold(w) === 'unsure')) }

  /** What members were called for no longer holds: calls not taken up are withdrawn, a turn that broke off is not taken up again.
   *  Whoever is at it this moment ends first, and a report on the old version is not taken. What the user wrote is never dropped. */
  drop(w: Work) {
    const { db } = this.claims
    if (this.#open(w)) w.step!.unsure = true
    const calls = `SELECT k.message_id FROM work_links k JOIN messages m USING(space_id,message_id) WHERE k.space_id=? AND k.work_id=? AND k.message_id<>? AND m.author_id<>'${operator}'`
    db.prepare(`UPDATE deliveries SET state='withdrawn',due_ms=NULL,batch=NULL WHERE space_id=? AND state='queued' AND message_id IN (${calls})`)
      .run(w.space_id, w.space_id, w.work_id, w.message_id)
    const broken = db.prepare(`SELECT DISTINCT t.attempt_id,t.member_id FROM native_turns t JOIN deliveries d USING(attempt_id)
      WHERE t.state='unknown_outcome' AND t.space_id=? AND d.wake IS NOT NULL AND d.message_id IN (${calls})
        AND NOT EXISTS(SELECT 1 FROM deliveries o WHERE o.attempt_id=t.attempt_id AND o.wake IS NOT NULL AND o.message_id NOT IN (${calls}))`)
      .all(w.space_id, w.space_id, w.work_id, w.message_id, w.space_id, w.work_id, w.message_id) as { attempt_id: string; member_id: MemberId }[]
    for (const { attempt_id, member_id } of broken) {
      db.prepare("UPDATE native_turns SET state='settled',reason='superseded' WHERE attempt_id=?").run(attempt_id)
      record(db, w.space_id, 'turn.settled', attempt_id, { work_id: w.work_id, reason: 'superseded' })
      // Only once this change is saved.
      setImmediate(() => this.claims.l.dispatch.get(w.space_id, member_id)?.released?.())
    }
  }

  /** Somebody else has it from here, or the same member after a break: check first how far it got, then do only the rest. */
  handOver(w: Work) {
    const track = w.step ?? w.plan
    if (!track) return
    this.drop(w)
    Object.assign(track, { asked: null, quiet: 0, turns: 0, returns: 0, ...(['planned', 'done'].includes(w.state) ? {} : { call: 'project.take_over' }) })
  }

  #void(w: Work) {
    this.claims.clearReview(w)
    this.drop(w)
    w.generation += 1
    w.result_message_id = null
    w.offered_to = null
    delete w.delivery
    delete w.review
    if (!w.step?.unsure) delete w.stuck
    for (const item of w.checklist?.items ?? []) delete item.review
  }

  /** What was asked of a step changed: what it handed in no longer counts, and whatever was built on it is looked at again. */
  changed(w: Work, held?: Work) {
    const plan = held ?? this.claims.get(w.space_id, w.step!.project_id)
    if (!plan) return
    delete w.step!.allowed
    if (w.state !== 'planned') {
      this.#void(w)
      w.state = 'working'
      Object.assign(w.step!, { asked: null, quiet: 0, turns: 0, returns: 0, call: 'project.changed' })
    }
    const all = this.steps(plan), touched = new Set([w.step!.n])
    for (let last = 0; last !== touched.size;) {
      last = touched.size
      for (const one of all) if (one.step!.after.some((n) => touched.has(n))) touched.add(one.step!.n)
    }
    for (const one of all) {
      if (one.work_id === w.work_id || !touched.has(one.step!.n) || ['planned', 'closed'].includes(one.state)) continue
      this.#void(one)
      one.state = 'planned'
      Object.assign(one.step!, { asked: null, quiet: 0, turns: 0, returns: 0, call: 'project.recheck' })
      this.claims.save(one, 'reopened', null)
    }
    // Being summed up from what no longer holds counts as well: what comes back from it is on the old version.
    if (plan.state !== 'done' && plan.state !== 'partial' && !plan.plan!.summing) return
    delete plan.plan!.summing
    Object.assign(plan.plan!, { asked: null, quiet: 0, turns: 0 })
    this.#void(plan)
    plan.state = 'working'
    if (!held) this.claims.save(plan, 'reopened', null)
  }

  /** The user added something to the whole: its owner decides which steps that touches. */
  replan(plan: Work) {
    this.drop(plan)
    Object.assign(plan.plan!, { asked: null, quiet: 0, turns: 0, call: 'project.replan' })
  }

  /** The owner has steps done over, with something added or by somebody else. All of it can be used, or none is. */
  redo(plan: Work, raw: unknown, actor: MemberId, attempt: string) {
    if (!plan.plan || !Array.isArray(raw) || !raw.length || raw.length > MAX_STEPS) return false
    const all = this.steps(plan)
    const wanted = raw.map((one) => ({ step: all.find((s) => s.step!.n === one?.step && s.state !== 'closed'), text: line(one?.text, 240), owner: one?.owner == null ? null : this.#member(plan.space_id, one.owner), named: one?.owner != null }))
    if (wanted.some((one) => !one.step || one.named && !one.owner || !one.text && !one.owner)) return false
    for (const { step, text, owner } of wanted) {
      const w = this.claims.get(plan.space_id, step!.work_id)!
      if (owner && owner !== w.owner_id) {
        if (over(w) && !text) continue
        w.owner_id = owner
        w.offered_to = null
        delete w.stuck
        if (!over(w) && w.state !== 'planned') { w.generation += 1; w.state = 'working'; w.result_message_id = null }
        this.handOver(w)
      }
      if (text) {
        if (!append(this.claims.ensureList(w), text, 'owner')) continue
        const taken = w.step!.call === 'project.take_over'
        this.changed(w, plan)
        if (taken) w.step!.call = 'project.take_over'
      }
      this.claims.save(w, 'redo', actor, attempt)
    }
    return true
  }

  #stuck(w: Work, reason: ProjectStuck, at: number) {
    if (w.stuck === reason) return
    if (reason === 'member_away') {
      const since = this.#away.get(w.work_id) ?? at
      this.#away.set(w.work_id, since)
      if (at - since < AWAY_GRACE) return
    }
    w.stuck = reason
    this.claims.save(w, 'stuck', null)
  }

  #call(w: Work, kind: Kind, who: MemberId, action: string) {
    delete w.stuck
    this.#away.delete(w.work_id)
    delete (w.step ?? w.plan)!.call
    this.claims.notify(w, kind, who, this.claims.l.dispatch.members(w.space_id).filter((m) => m.tier && this.claims.visible(w, m.member_id)).map((m) => m.member_id))
    this.claims.save(w, action, null)
  }

  /** A member who can be called now, or why not. */
  #reach(w: Work, who: MemberId | null): { who: MemberId } | { why: ProjectStuck } | null {
    const free = this.claims.candidates(w)
    if (!who) {
      const pick = pickHelper(free)
      return pick ? { who: pick } : free.some((m) => ['busy', 'loading'].includes(m.state)) ? null : { why: 'member_away' }
    }
    const one = free.find((m) => m.member_id === who)
    if (one && one.state !== 'unavailable') return one.quota_left_percent === 0 ? { why: 'quota' } : { who }
    return { why: this.claims.l.dispatch.members(w.space_id).find((m) => m.member_id === who)?.quota_guard?.stopped ? 'quota' : 'member_away' }
  }

  /** The owner's turn ended and it is not done yet: the same member goes on, but not without end. */
  #goOn(w: Work, track: Track, kind: Kind, at: number, summing = false) {
    const mark = JSON.stringify([w.generation, w.checklist?.version, w.state, w.progress, w.next])
    const items = (w.checklist?.items ?? []).filter((item) => item.mark && item.review?.status !== 'issue').length
    const last = track.asked
    const same = last?.mark === mark
    if (same && at - last.at < GAP * ((track.quiet ?? 0) + 1)) return
    const quiet = same ? (track.quiet ?? 0) + 1 : 0
    const turns = last && items <= last.items ? (track.turns ?? 0) + 1 : 0
    if (quiet >= QUIET_LIMIT || turns >= TURN_LIMIT) return this.#stuck(w, 'no_progress', at)
    const reach = this.#reach(w, w.owner_id)
    if (!reach) return
    if ('why' in reach) return this.#stuck(w, reach.why, at)
    Object.assign(track, { quiet, turns, asked: { mark, items, at } })
    if (summing) w.plan!.summing = true
    this.#call(w, track.call ?? kind, reach.who, 'called')
  }

  #start(w: Work, plan: Work, all: Work[], at: number) {
    const active = all.filter((s) => s !== w && ['working', 'partial'].includes(s.state))
    if (active.some((s) => s.step!.files?.some((file) => w.step!.files?.includes(file)))) return
    // Nobody asked for this very matter just now, so what is paid, promised or published on the way waits for a word.
    if (plan.arranged && w.step!.external === true && !w.step!.allowed) return this.#stuck(w, 'needs_ok', at)
    const reach = this.#reach(w, w.owner_id)
    if (!reach) return
    if ('why' in reach) return this.#stuck(w, reach.why, at)
    // One step at a time for each member: its turn answers for one.
    if (active.some((s) => s.owner_id === reach.who)) return
    const before = all.filter((s) => w.step!.after.includes(s.step!.n)).map((s) => s.result_message_id).filter((id): id is string => Boolean(id))
    const ready = { ...w, sources: [...new Set([...w.sources, ...before])] }
    if (!this.claims.visible(ready, reach.who)) return this.#stuck(w, 'member_away', at)
    Object.assign(w, { sources: ready.sources, owner_id: reach.who, participants: [...new Set([...w.participants, reach.who])], state: 'working', generation: w.generation + 1 })
    Object.assign(w.step!, { quiet: 0, turns: 0, asked: { mark: JSON.stringify([w.generation, w.checklist?.version, w.state, w.progress, w.next]), items: 0, at } })
    this.#call(w, w.step!.call ?? 'project.step', reach.who, 'started')
  }

  #check(w: Work, at: number) {
    const step = w.step!, result = w.result_message_id
    if (!result) return
    if (step.tried?.result !== result) step.tried = { result, who: [] }
    const free = this.claims.reviewers(w, step.tried.who)
    const pick = free.some((m) => m.member_id === step.checker) ? step.checker! : pickHelper(free)
    if (!pick) return free.length ? undefined : this.#stuck(w, 'no_checker', at)
    step.tried.who.push(pick)
    this.#call(w, 'project.check', pick, 'called')
  }

  /** Called once what was asked for came back with something wrong. True: often enough, the user decides. */
  returned(w: Work) {
    if (!w.step) return false
    w.step.returns = (w.step.returns ?? 0) + 1
    if (w.step.returns < RETURN_LIMIT) return false
    w.stuck = 'returned'
    return true
  }

  /** The user says go on: what stood still gets a fresh start. What may have been sent or paid waits to be named itself. */
  again(plan: Work, paused = false, only?: Work) {
    for (const w of only ? [only] : [plan, ...this.steps(plan)]) {
      const track = w.step ?? w.plan
      // Said of that one alone, it means that what it waited for is done.
      const ready = w.state === 'waiting' && (only ? w === only : w === plan && !paused)
      if (!track || !w.stuck && !track.unsure && !ready || !only && (this.#open(w) || w.stuck === 'needs_ok')) continue
      if (w.stuck === 'needs_ok') track.allowed = true
      if (ready) { w.state = 'working'; track.call = 'project.ready' }
      if (track.unsure || w.stuck === 'interrupted' || w.stuck === 'unsure') { this.handOver(w); track.call = 'project.take_over' }
      // Told that nobody can check it, the user goes on without. It is kept that nobody did.
      if (w.stuck === 'no_checker' && w.step && !paused) { w.step.check = false; w.step.unchecked = true }
      delete track.unsure
      delete w.stuck
      Object.assign(track, { asked: null, quiet: 0, turns: 0, returns: 0 })
      delete track.tried
      if (w !== plan) this.claims.save(w, 'again', null)
    }
  }

  /** True: somebody is still called for this, or something keeps it from going on. */
  #held(w: Work, at: number) {
    const hold = this.#hold(w)
    if (w.step?.unsure && hold !== 'busy') { this.#stuck(w, 'unsure', at); return true }
    if (hold === 'busy') {
      this.#away.delete(w.work_id)
      if (w.stuck && w.stuck !== 'returned') { delete w.stuck; this.claims.save(w, 'again', null) }
      return true
    }
    // Whoever was to check it cannot: somebody else may.
    if ((hold === 'member_away' || hold === 'quota') && w.state === 'done') { this.drop(w); return false }
    if (hold) { this.#stuck(w, hold, at); return true }
    // The user has looked at the turn that broke off and let it go: on from where it stood.
    if (w.stuck === 'interrupted' || w.stuck === 'unsure') { this.handOver(w); delete w.stuck; return false }
    return Boolean(w.stuck && !passing.has(w.stuck))
  }

  #look(plan: Work, at: number) {
    if (plan.plan!.call && !this.#held(plan, at)) this.#goOn(plan, plan.plan!, 'project.replan', at)
    const all = this.steps(plan)
    if (!all.length) {
      // The user asked for a plan and its lead ended without one.
      if (plan.state !== 'waiting' && !this.claims.busy(plan) && !this.#held(plan, at)) this.#goOn(plan, plan.plan!, plan.arranged ? 'project.arranged' : 'project.lay_out', at)
      return
    }
    for (const w of all) {
      if (passed(w) || this.#held(w, at)) continue
      if (w.state === 'planned') { if (w.step!.after.every((n) => { const one = all.find((s) => s.step!.n === n); return !one || passed(one) })) this.#start(w, plan, all, at) }
      else if (w.state === 'done') this.#check(w, at)
      else if (w.state !== 'waiting') this.#goOn(w, w.step!, 'project.go_on', at)
    }
    if (!all.every(passed) || plan.plan!.call || plan.state === 'waiting' || this.#held(plan, at)) return
    plan.sources = [...new Set([...plan.sources, ...all.map((s) => s.result_message_id).filter((id): id is string => Boolean(id))])]
    this.#goOn(plan, plan.plan!, 'project.sum', at, true)
  }

  /** Looks at every plan that is under way. Who is called and why is saved in one change, so a restart calls nobody twice. */
  advance(at = Date.now(), force = false) {
    if (!this.stirred && !force) return false
    this.stirred = false
    const { db, l } = this.claims
    const open = db.prepare(`SELECT space_id,work_id FROM work_items WHERE
      (json_extract(doc,'$.plan.state')='active' AND json_extract(doc,'$.state') NOT IN ('done','verified','closed')
       AND json_extract(doc,'$.check_stuck') IS NULL)
      OR (json_extract(doc,'$.state')='done' AND json_extract(doc,'$.autoReview')=1
          AND coalesce(json_extract(doc,'$.plan.state'),'active')='active')`).all() as { space_id: string; work_id: string }[]
    const moved = new Set<string>()
    for (const { space_id, work_id } of open) {
      if (l.space(space_id).state !== 'active') continue
      atomic(db, () => {
        const before = (db.prepare('SELECT count(*) n FROM receipts').get() as { n: number }).n
        const w = this.claims.get(space_id, work_id)!
        if (this.claims.held(w)) return
        if (w.state === 'done') this.claims.advanceReview(w, this.#hold(w))
        else this.#look(w, at)
        if ((db.prepare('SELECT count(*) n FROM receipts').get() as { n: number }).n === before) return
        db.prepare('UPDATE spaces SET revision=revision+1 WHERE space_id=?').run(space_id)
        moved.add(space_id)
      })
    }
    for (const space of moved) l.dispatch.changed(l.space(space), 'native')
    // What was saved just now has been looked at; a step that passed for want of a checker lets the next one start.
    return moved.size > 0
  }

  /** Steps that could not be used are said to whoever laid them out, once: the user was just told there is a plan. */
  declined(w: Work, attempt: string, actor: MemberId) {
    record(this.claims.db, w.space_id, 'project.declined', w.work_id, { actor, attempt })
    if (w.refused) return
    w.refused = true
    this.claims.notify(w, 'project.invalid', actor, this.claims.l.dispatch.members(w.space_id).filter((m) => m.tier).map((m) => m.member_id))
  }
}
