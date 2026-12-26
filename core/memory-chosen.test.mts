import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Ledger } from './ledger.mjs'
import { Memory } from './memory.mjs'
import { openStorage } from './storage.mts'
import { operator } from '../group/state.mjs'
import type { SpaceId } from '../shared/index.mts'

type Item = { id: string; text: string; revision: number; state: string; chosen?: true; authority: string; member_id: string; source?: { message_id: string } }

// The core alone, no platform: members' questions are put in as their replies would put them.
function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'pivoom-chosen-'))
  const storage = openStorage(dir)
  const ledger = new Ledger(storage.db) as any
  ledger.dispatch = { deliveries: () => [], route: () => {}, get: () => null, members: () => [] }
  new Memory(ledger, dir)
  t.after(() => { storage.close(); rmSync(dir, { recursive: true, force: true, maxRetries: 3 }) })
  const names = { a: '小甲', b: '小乙' }
  for (const [id, name] of Object.entries(names)) {
    ledger.db.prepare('INSERT INTO members VALUES(?,?)').run(id, name)
    ledger.db.prepare('INSERT INTO grants VALUES(?,?,1,1,1)').run('lobby', id)
  }
  const ask = (question: string, options: unknown[] = ['海边', { label: '爬山', note: '近一点' }], { space = 'lobby', member = 'a' as 'a' | 'b', kind = 'choice' } = {}) => {
    const key = randomUUID()
    ledger.db.prepare(`INSERT INTO messages(space_id,message_id,author_id,author_name,body,created_at,mentions,status,posted)
      VALUES(?,?,?,?,?,?,'[]','local_only',1)`).run(space, key, member, names[member], '有件事要你定', new Date().toISOString())
    for (const reader of [operator, member]) ledger.db.prepare('INSERT INTO readers VALUES(?,?,?)').run(space, key, reader)
    ledger.questions.take(space, member, key, { ask: { kind, question, options } })
    return key
  }
  const answer = (quote: string, body: string, extra: object = {}, space = 'lobby') => ledger.submit(space, 'message',
    { client_request_id: randomUUID(), body, reply_to_message_id: quote, ...extra }).message.message_id as string
  const cards = (actor = operator, state = 'active') => ledger.memory.find({ scope: 'work', state }, actor).items as Item[]
  const change = (item: Item, action: string, text?: string) => ledger.memory.change(item.id, { client_request_id: randomUUID(), revision: item.revision, action, text }, true)
  return { ledger, ask, answer, cards, change }
}

test('an option the user picks is kept for everyone, in the user\'s own words and with where it was said', t => {
  const { ask, answer, cards } = fixture(t)
  const said = answer(ask('周六去哪？'), '@小甲 就按「爬山」来。不过下雨就改天', { pick: 1 })
  const [card] = cards()
  assert.equal(cards().length, 1)
  assert.equal(card.text, '周六去哪？ 用户选定：就按「爬山」来。不过下雨就改天 (爬山: 近一点)')
  assert.deepEqual([card.authority, card.chosen, card.member_id, card.source?.message_id], ['user', true, 'a', said])
  assert.deepEqual(cards('b').map(c => c.text), [card.text], 'the other member knows too')
})

test('only a real pick counts: own words, other kinds of question, a mismatch or a second answer leave nothing', t => {
  const { ledger, ask, answer, cards } = fixture(t)
  answer(ask('一？'), '都不要，再想想')
  answer(ask('二？'), '就按「爬山」来', { pick: 0 })
  answer(ask('三？'), '就按「海边」来', { pick: 5 })
  answer(ask('四？', [], { kind: 'question' }), '「海边」', { pick: 0 })
  assert.deepEqual(cards(), [])
  const once = ask('五？')
  answer(once, '就按「海边」来', { pick: 0 })
  answer(once, '就按「爬山」来', { pick: 1 })
  assert.deepEqual(cards().map(c => c.text), ['五？ 用户选定：就按「海边」来'], 'the question was closed by the first answer')
  for (const pick of [-1, 6, 1.5, '0']) assert.throws(() => answer(ask('六' + pick), '就按「海边」来', { pick }), /invalid_input/)
  assert.throws(() => ledger.submit('lobby', 'message', { client_request_id: randomUUID(), body: '海边', pick: 0 }), /invalid_input/)
})

test('decided anew, the earlier decision is out of date, whoever asked', t => {
  const { ask, answer, cards } = fixture(t)
  answer(ask('周六去哪？'), '就按「海边」来', { pick: 0 })
  answer(ask('几点走？', ['八点', '九点']), '就按「八点」来', { pick: 0 })
  answer(ask('周六去哪？', undefined, { member: 'b' }), '就按「爬山」来', { pick: 1 })
  assert.deepEqual(cards().map(c => c.text).sort(), ['几点走？ 用户选定：就按「八点」来', '周六去哪？ 用户选定：就按「爬山」来 (爬山: 近一点)'].sort())
  assert.deepEqual(cards(operator, 'outdated').map(c => c.text), ['周六去哪？ 用户选定：就按「海边」来'])
})

test('taken back before anyone read it, the pick is gone and can be made again in the same words', t => {
  const { ledger, ask, answer, cards } = fixture(t)
  const question = ask('周六去哪？')
  ledger.withdraw('lobby', answer(question, '就按「海边」来', { pick: 0 }))
  assert.deepEqual(cards(), [])
  assert.equal(ledger.db.prepare('SELECT count(*) AS n FROM work.versions').get().n, 0)
  answer(question, '就按「海边」来', { pick: 0 })
  assert.equal(cards().length, 1)
})

test('what is private, a secret or forgotten stays out', t => {
  const { ask, answer, cards, change } = fixture(t)
  answer(ask('一？'), '就按「海边」来，别外传', { pick: 0 })
  answer(ask('二？'), '就按「海边」来', { pick: 0, private_memory: true })
  answer(ask('三？'), '就按「海边」来，密码: abc12345', { pick: 0 })
  assert.deepEqual(cards(), [])
  answer(ask('四？'), '就按「海边」来', { pick: 0 })
  change(cards()[0], 'forget')
  answer(ask('四？'), '就按「海边」来', { pick: 0 })
  assert.deepEqual(cards(), [])
})

test('a direct chat is never copied; a members-only room keeps it to those inside; deleting the room takes it along', t => {
  const { ledger, ask, answer, cards } = fixture(t)
  const direct = ledger.direct({ peer_id: 'a' }).space.space_id as string
  answer(ask('私下去哪？', undefined, { space: direct }), '就按「海边」来', { pick: 0 }, direct)
  assert.deepEqual(cards(), [])
  const { space } = ledger.createRoom({ client_request_id: randomUUID(), title: '小屋', visibility: 'members', member_ids: ['a'] })
  const room = space.space_id as SpaceId
  ledger.db.prepare("UPDATE room_people SET role='joined' WHERE space_id=? AND member_id='a'").run(room)
  ledger.db.prepare('INSERT OR REPLACE INTO grants VALUES(?,?,1,1,1)').run(room, 'a')
  const said = answer(ask('房里去哪？', undefined, { space: room }), '就按「海边」来', { pick: 0 }, room)
  assert.ok(said)
  assert.equal(cards().length, 1)
  assert.equal(cards('b').length, 0, 'someone outside sees nothing')
  ledger.db.prepare("UPDATE room_info SET visibility='all' WHERE space_id=?").run(room)
  assert.equal(cards('b').length, 1)
  assert.equal(ledger.memory.countOf(room), 1)
  ledger.memory.forgetSpace(room)
  assert.deepEqual(cards(), [])
})

test('long words are cut and say so', t => {
  const { ask, answer, cards } = fixture(t)
  answer(ask('周六去哪？'), '就按「海边」来。' + '带上伞和水。'.repeat(200), { pick: 0 })
  assert.ok(cards()[0].text.length <= 500)
  assert.match(cards()[0].text, /（后面还有，见原话）$/)
})
