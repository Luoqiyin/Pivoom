import assert from 'node:assert/strict'
import test from 'node:test'
import type { BoardGoal, BoardTodo, WorkbenchEntry } from '../../../shared/index.mts'
import { asIdea, benchPage, goalStand, goalTree, heldBy, linesOf, placesOf } from './board-model.ts'

const goal = (item_id: string, fields: Partial<BoardGoal> = {}) => ({ item_id, kind: 'goal', state: 'active', text: item_id, parent_id: null, held: false, ...fields }) as BoardGoal
const work = (work_id: string, fields: object = {}) => ({ work_id, title: work_id, state: 'active', live: [], ...fields }) as unknown as WorkbenchEntry
const todo = (item_id: string, fields: object = {}) => ({ item_id, text: item_id, state: 'waiting', goal_id: null, held: false, ...fields }) as unknown as BoardTodo

test('the workbench opens on tasks until another page was looked at', () => assert.equal(benchPage(), 'tasks'))

test('goals stand under one another, and one set aside stands apart', () => {
  const tree = goalTree([goal('a'), goal('b', { parent_id: 'a' }), goal('c', { held: true, shelved: { at: '', by: null } }), goal('d', { parent_id: 'c', held: true }), goal('e', { state: 'reached' }), goal('p', { state: 'proposed' })])
  assert.deepEqual(tree.going.map((n) => [n.goal.item_id, n.under.map((u) => u.goal.item_id)]), [['p', []], ['a', ['b']]])
  assert.deepEqual(tree.shelved.map((n) => [n.goal.item_id, n.under.length]), [['c', 1]])
  assert.deepEqual(tree.over.map((g) => g.item_id), ['e'])
  assert.deepEqual(goalTree([goal('gone', { state: 'dropped' }), goal('left', { parent_id: 'gone', held: true })]).shelved.map((n) => n.goal.item_id), ['left'], 'what was under a dropped goal is still found')
})

test('a goal says who is at it, what is stuck and what comes next, down through its smaller goals', () => {
  const [node] = goalTree([goal('a'), goal('b', { parent_id: 'a' })]).going
  const works = [
    work('p', { goal_id: 'b', plan: { state: 'active' }, stuck: 'quota' }),
    work('s1', { step: { project_id: 'p', n: 1, after: [] }, state: 'verified' }),
    work('s2', { step: { project_id: 'p', n: 2, after: [1] }, stuck: 'quota', live: [{ attempt_id: 'x', member_id: 'm' }] }),
    work('s3', { step: { project_id: 'p', n: 3, after: [1] }, state: 'planned' }),
    work('other', { stuck: 'quota' }),
  ]
  const stand = goalStand(node!, works, [todo('t', { goal_id: 'a' }), todo('elsewhere')], (item) => Boolean(item.stuck))
  assert.deepEqual([stand.people, stand.stuck.map((w) => w.work_id), stand.next, stand.works.map((w) => w.work_id), stand.todos.map((t) => t.item_id)], [['m'], ['s2'], 's3', ['p'], ['t']])
  assert.equal(goalStand(node!, [], [todo('held', { goal_id: 'a', held: true }), todo('free', { goal_id: 'a' })], () => false).next, 'free')
})

test('something set aside says whether by itself or by what is above it', () => {
  const goals = [goal('a', { shelved: { at: '', by: null, reason: 'later' } }), goal('b', { parent_id: 'a' })]
  assert.deepEqual(heldBy({ goal_id: 'b' }, goals), { own: false, reason: 'later', goal: 'a' })
  assert.deepEqual(heldBy({ goal_id: 'b', shelved: { reason: 'x' } }, goals), { own: true, reason: 'x', goal: '' })
  assert.equal(heldBy(goals[1]!, goals).goal, 'a')
})

test('small things: places once, points per line, a long message kept short', () => {
  assert.deepEqual(placesOf([{ space_id: 'a' as never }, { space_id: null }], [{ space_id: 'a' as never }, { space_id: 'b' as never }]), ['a', 'b'])
  assert.deepEqual(linesOf(' one \n\n two'), ['one', 'two'])
  assert.equal(asIdea('a\n b'), 'a b')
  const long = asIdea('👍'.repeat(400))
  assert.ok(long.length <= 500 && long.endsWith('👍…'), 'never half a character')
})
