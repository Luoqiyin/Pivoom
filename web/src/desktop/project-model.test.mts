import test from 'node:test'
import assert from 'node:assert/strict'
import type { WorkbenchEntry } from '../../../shared/index.mts'
import { heldUpBy, planSteps, stepsByProject, withoutStep, type DraftStep } from './project-model.ts'

const step = (title: string, after = 'before', more: Partial<DraftStep> = {}): DraftStep => ({ title, owner: '', after, check: true, external: false, ...more })

test('steps as written become steps as the core takes them; an empty line passes its waiting on', () => {
  assert.deepEqual(planSteps([step('甲'), step('乙', 'none', { check: false }), step(' '), step('丙'), step('丁', 'all', { external: true })]), [
    { title: '甲', after: [] }, { title: '乙', after: [], check: false }, { title: '丙', after: [2] }, { title: '丁', after: [1, 2, 3], external: true }])
  assert.deepEqual(planSteps([step('只有我')], true), [{ title: '只有我', after: [], check: false }])
})

test('one step taken out: the others still wait for the same ones', () => {
  const left = withoutStep([step('甲'), step('乙'), step('丙', '1'), step('丁', '3')], 1)
  assert.deepEqual(planSteps(left).map((one) => one.after), [[], [1], [2]])
})

test('what a stopped step holds up is said however far down, and not what has passed', () => {
  const entry = (n: number, after: number[], state = 'planned') => ({ work_id: 's' + n, state, step: { project_id: 'p', n, after, check: true } }) as unknown as WorkbenchEntry
  const steps = stepsByProject([entry(4, [3]), entry(2, [1], 'blocked'), entry(1, [], 'verified'), entry(3, [2]), entry(5, [1])]).get('p' as never)!
  assert.deepEqual(steps.map((one) => one.step!.n), [1, 2, 3, 4, 5])
  assert.deepEqual(heldUpBy(steps[1]!, steps), [3, 4])
})
