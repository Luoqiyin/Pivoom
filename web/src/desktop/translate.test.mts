import test from 'node:test'
import assert from 'node:assert/strict'

// As much of a page as the process view draws on.
class Bit {
  tag: string; dataset: Record<string, string> = {}; attributes: Record<string, string> = {}; children: (Bit | string)[] = []; heard: Record<string, () => void> = {}
  className = ''; title = ''; type = ''; onclick = null; innerHTML = ''; scrollTop = 0
  constructor(tag: string) { this.tag = tag }
  get classList() { return { add: (name: string) => { this.className += ' ' + name } } }
  get content() { return { firstChild: new Bit('svg') } }
  addEventListener(name: string, fn: () => void) { this.heard[name] = fn }
  setAttribute(name: string, value: string) { this.attributes[name] = value }
  append(...more: (Bit | string)[]) { this.children.push(...more) }
  cloneNode() { return new Bit(this.tag) }
  get textContent(): string { return this.children.map((one) => typeof one === 'string' ? one : one.textContent).join('') }
  all(): Bit[] { return [this, ...this.children.flatMap((one) => typeof one === 'string' ? [] : one.all())] }
}
Object.assign(globalThis, { matchMedia: () => ({ matches: false, addEventListener() {} }), document: { addEventListener() {}, createElement: (tag: string) => new Bit(tag), createDocumentFragment: () => new Bit('#') } })
const { processBody, processWhole } = await import('./process.ts')

const one = (type: string, event_id: string, text: string) => ({ type, event_id, space_id: 's', attempt_id: 'a', member_id: 'm', source_message_id: 'q', seq: 1, text, detailed: true, created_at: '' })
const turn = (attempt_id: string, ...entries: unknown[]) => ({ space_id: 's', attempt_id, member_id: 'm', state: 'completed', entries, translator: { ready: true, bytes: 1, got: null } })
const page = (view: unknown, translateProcess: (input: { event_id: string }) => Promise<unknown>) => {
  const told: string[] = []
  const core = { readProcessStep: async () => ({ ok: true, data: { detail: {} } }), translateProcess }
  const tools = { core: core as never, say: (text: string) => told.push(text), errorText: String, onRedraw: () => {} }
  // The button of the turn stands on the line that opens it, above what is said.
  const draw = () => { const all = new Bit('div'); all.append(...[processWhole(view as never, tools), processBody(view as never, { ...tools, all: false, showAll: () => {} })].filter(Boolean) as unknown as Bit[]); return all }
  return { told, draw, words: () => draw().textContent, find: (key: string) => draw().all().filter((bit) => bit.dataset.key === key),
    press: async (key: string) => { draw().all().find((bit) => bit.dataset.key === key)!.heard.click!(); draw(); await new Promise((resolve) => setTimeout(resolve)) } }
}
const mine = '先看测试，再决定。', theirs = 'Let me check the tests first and then decide.'

const globes = (bit: Bit) => bit.all().filter((one) => one.className.includes('desk-step__translate')).map((one) => one.dataset.key)

test('a whole turn is put into the user\'s language and back, however its parts are opened or closed', async () => {
  const asked: string[] = []
  const { draw, words, find, press, told } = page(turn('a', one('thought', 'th', theirs), one('speech', 'sp', theirs)), async ({ event_id }) => { asked.push(event_id); return { ok: true, data: { text: mine } } })
  const count = (text: string) => words().split(text).length - 1
  assert.deepEqual([globes(draw()), asked], [['tr-all:a'], []], 'nothing before it is asked for, and none beside what is closed')
  await press('tr-all:a')
  assert.deepEqual([count(mine), count(theirs), asked.sort()], [2, 0, ['sp', 'th']], 'the closed line of the thought and the words')
  await press('st:th')
  assert.deepEqual([globes(draw()), count(mine)], [['tr-all:a', 'tr:th'], 2])
  await press('st:th')
  assert.deepEqual([find('st:th')[0]!.attributes['aria-expanded'], draw().all().filter((bit) => bit.className.includes('desk-step__thought')).length], ['false', 0], 'closed, nothing of it stays')
  await press('st:th')
  await press('tr-all:a')
  assert.deepEqual([count(mine), count(theirs)], [0, 2], 'back to their own words, opened or not')
  await press('tr-all:a')
  assert.deepEqual([count(mine), asked.length, told], [2, 2, []], 'not asked for twice')
})

test('one thought is put over and back on its own, and is gone when it is closed', async () => {
  const { draw, words, press } = page(turn('b', one('thought', 'b1', theirs), one('speech', 'b2', theirs)), async () => ({ ok: true, data: { text: mine } }))
  const count = (text: string) => words().split(text).length - 1
  await press('st:b1')
  assert.deepEqual(globes(draw()), ['tr-all:b', 'tr:b1'])
  await press('tr:b1')
  assert.deepEqual([count(mine), count(theirs)], [1, 1], 'only this one')
  await press('st:b1')
  assert.equal(draw().all().filter((bit) => bit.className.includes('desk-step__thought')).length, 0)
  await press('st:b1')
  await press('tr:b1')
  assert.deepEqual([count(mine), count(theirs)], [0, 2])
  await press('tr-all:b')
  assert.deepEqual([count(mine), count(theirs)], [2, 0], 'the whole counts for this one as well')
  await press('tr:b1')
  assert.deepEqual([count(mine), count(theirs)], [1, 1], 'and it can be put back alone')
  await press('tr-all:b')
  assert.deepEqual([count(mine), count(theirs)], [0, 2])
})

test('what cannot be translated stays as it is and is told once, and tried again when it is asked for again', async () => {
  let asked = 0
  const { words, press, told } = page(turn('c', one('speech', 'x1', theirs), one('speech', 'x2', theirs)), async () => { asked += 1; return { ok: false, error: 'translate_failed' } })
  await press('tr-all:c')
  assert.deepEqual([asked, told, words().split(theirs).length - 1], [2, ['translate_failed'], 2])
  await press('tr-all:c')
  await press('tr-all:c')
  assert.deepEqual([asked, told.length], [4, 2])
})

test('before the translator is here the first press says what it takes, on the spot', async () => {
  const { words, press } = page({ ...turn('d', one('speech', 'd1', theirs)), translator: { ready: false, bytes: 1e9, got: null } }, async () => { throw new Error('not asked') })
  const { translatorIs } = await import('./translate.ts')
  translatorIs({ ready: false, bytes: 1e9, got: null })
  assert.doesNotMatch(words(), /1\.0 GB/)
  await press('tr-all:d')
  assert.match(words(), /1\.0 GB/)
})
