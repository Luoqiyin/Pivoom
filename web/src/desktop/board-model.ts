// What the goals, to-dos and ideas come to on the page, without drawing anything.
import type { BoardGoal, BoardTodo, MemberId, SpaceId, WorkbenchEntry, WorkId } from '../../../shared/index.mts'
import { stepPassed } from './project-model.ts'

export const BENCH_PAGES = ['goals', 'tasks', 'ideas', 'timers', 'events', 'members'] as const
export type BenchPage = (typeof BENCH_PAGES)[number]
const STORE = 'pivoom_desktop_bench_page_v1'
const known = (value: unknown): value is BenchPage => (BENCH_PAGES as readonly unknown[]).includes(value)

/** The page of the workbench last looked at; tasks to begin with. */
export function benchPage(): BenchPage {
  try { const value = globalThis.localStorage?.getItem(STORE); return known(value) ? value : 'tasks' } catch { return 'tasks' }
}
export function setBenchPage(page: BenchPage) {
  try { globalThis.localStorage?.setItem(STORE, page) } catch { /* it opens on tasks next time */ }
}

export interface GoalNode { goal: BoardGoal; under: GoalNode[] }
/** Goals with the smaller ones under them. One set aside with nothing going on above it stands in a row of its own. */
export function goalTree(goals: BoardGoal[]): { going: GoalNode[]; shelved: GoalNode[]; over: BoardGoal[] } {
  const open = goals.filter((goal) => goal.state === 'active' || goal.state === 'proposed')
  const node = (goal: BoardGoal): GoalNode => ({ goal, under: open.filter((one) => one.parent_id === goal.item_id).map(node) })
  const roots = open.filter((goal) => !open.some((one) => one.item_id === goal.parent_id)).map(node)
  // What asks for a word from the user comes first.
  const first = (n: GoalNode) => (n.goal.state === 'proposed' ? 0 : 1)
  return { going: roots.filter((n) => !n.goal.held).sort((a, b) => first(a) - first(b)), shelved: roots.filter((n) => n.goal.held), over: goals.filter((goal) => !open.includes(goal)) }
}

const idsOf = (node: GoalNode): string[] => [node.goal.item_id, ...node.under.flatMap(idsOf)]
/** How a goal stands: whose hands are on it, what is stuck, what comes next, and all that hangs under it. */
export function goalStand(node: GoalNode, works: WorkbenchEntry[], todos: BoardTodo[], stops: (item: WorkbenchEntry) => boolean) {
  const ids = new Set(idsOf(node))
  const mine = works.filter((item) => !item.step && item.goal_id && ids.has(item.goal_id))
  const projects = new Set<WorkId>(mine.filter((item) => item.plan).map((item) => item.work_id))
  const all = [...mine, ...works.filter((item) => item.step && projects.has(item.step.project_id))]
  const waiting = todos.filter((todo) => todo.goal_id && ids.has(todo.goal_id) && todo.state === 'waiting')
  const stuck = all.filter((item) => !item.held && stops(item))
  const step = all.filter((item) => item.step && !item.held && !stepPassed(item) && item.state === 'planned').sort((a, b) => a.step!.n - b.step!.n)[0]
  return {
    people: [...new Set<MemberId>(all.flatMap((item) => item.live.map((turn) => turn.member_id)))],
    // A step says what is wrong; its project would only repeat that something is.
    stuck: stuck.filter((item) => !item.plan || !stuck.some((one) => one.step?.project_id === item.work_id)),
    next: step?.title ?? waiting.find((todo) => !todo.held)?.text ?? '',
    works: mine,
    todos: waiting,
  }
}

/** Every place these belong to, each once, in the order they come. */
export const placesOf = (...lists: { space_id: SpaceId | null }[][]): SpaceId[] => [...new Set(lists.flat().flatMap((item) => item.space_id ?? []))]

/** Why something is set aside: by itself, or by the goal above it that was. */
export function heldBy(item: { shelved?: { reason?: string }; goal_id?: string | null; parent_id?: string | null }, goals: BoardGoal[]): { own: boolean; reason: string; goal: string } {
  if (item.shelved) return { own: true, reason: item.shelved.reason ?? '', goal: '' }
  for (let id = item.parent_id ?? item.goal_id, i = 0; id && i < 10; i += 1) {
    const goal = goals.find((one) => one.item_id === id)
    if (!goal) break
    if (goal.shelved || goal.state === 'dropped') return { own: false, reason: goal.shelved?.reason ?? '', goal: goal.text }
    id = goal.parent_id
  }
  return { own: false, reason: '', goal: '' }
}

/** Points written one per line. */
export const linesOf = (text: string) => text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).slice(0, 16)

/** Words of a message as an idea: one line, and no longer than an idea may be. The message itself stays one click away. */
export function asIdea(text: string, most = 500) {
  const line = text.replace(/\s+/gu, ' ').trim()
  const parts = [...line]
  while (parts.join('').length > most - 1) parts.splice(Math.min(parts.length - 1, most - 1))
  return parts.join('').length < line.length ? parts.join('').trimEnd() + '…' : line
}
