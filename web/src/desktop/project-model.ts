// What the steps of a project come to, without drawing anything.
import type { MemberId, PlanStep, WorkbenchEntry, WorkId } from '../../../shared/index.mts'

/** after: 'before' the step right above, 'all' above, 'none', or the number of one step. */
export interface DraftStep { title: string; owner: MemberId | ''; after: string; check: boolean; external: boolean }

/** The steps as the core takes them. Empty lines are left out, and what waited for one waits for what that one waited for. */
export function planSteps(steps: DraftStep[], alone = false): PlanStep[] {
  const kept = new Map<number, number>()
  steps.forEach((step, at) => { if (step.title.trim()) kept.set(at, kept.size + 1) })
  const waits = (at: number): number[] => {
    const { after } = steps[at]!
    const on = after === 'none' ? [] : after === 'all' ? Array.from({ length: at }, (_, i) => i) : after === 'before' ? at ? [at - 1] : [] : [Number(after) - 1]
    return [...new Set(on.flatMap((one) => (kept.has(one) ? [kept.get(one)!] : waits(one))))].sort((a, b) => a - b)
  }
  return [...kept.keys()].map((at) => {
    const { title, owner, check, external } = steps[at]!
    return { title: title.trim(), after: waits(at), ...(owner ? { owner } : {}), ...(check && !alone ? {} : { check: false as const }), ...(external ? { external } : {}) }
  })
}

/** One step taken out; the others still wait for the same ones. */
export function withoutStep(steps: DraftStep[], at: number): DraftStep[] {
  return steps.filter((_, i) => i !== at).map((step) => {
    const on = Number(step.after)
    return Number.isInteger(on) ? { ...step, after: on === at + 1 ? 'before' : String(on > at + 1 ? on - 1 : on) } : step
  })
}

export const stepPassed = (item: WorkbenchEntry) => ['verified', 'closed'].includes(item.state) || item.state === 'claimed' && item.step?.check === false

/** The steps of every project, by its id, in order. */
export function stepsByProject(items: WorkbenchEntry[]): Map<WorkId, WorkbenchEntry[]> {
  const all = new Map<WorkId, WorkbenchEntry[]>()
  for (const item of items) if (item.step) all.set(item.step.project_id, [...(all.get(item.step.project_id) ?? []), item])
  for (const steps of all.values()) steps.sort((a, b) => a.step!.n - b.step!.n)
  return all
}

/** The steps that cannot start because this one stands still, however far down. */
export function heldUpBy(item: WorkbenchEntry, steps: WorkbenchEntry[]): number[] {
  const held = new Set([item.step!.n])
  for (let last = 0; last !== held.size;) { last = held.size; for (const one of steps) if (!stepPassed(one) && one.step!.after.some((n) => held.has(n))) held.add(one.step!.n) }
  held.delete(item.step!.n)
  return [...held].sort((a, b) => a - b)
}
