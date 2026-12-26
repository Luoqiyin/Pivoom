import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Ledger } from './ledger.mjs'
import { Memory } from './memory.mjs'
import { openStorage, record } from './storage.mts'
import { operator } from '../group/state.mjs'

type Card = { id: string; text: string; state: string; authority: string; user_said?: true; revision: number; source?: { message_id: string } }

// The core alone: turns are put in as the platforms would leave them.
function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'pivoom-tidy-'))
  const storage = openStorage(dir)
  const ledger = new Ledger(storage.db) as any
  ledger.dispatch = { deliveries: () => [], route: () => {}, get: () => ({}), members: () => [] }
  const memory = new Memory(ledger, dir) as any
  ledger.db.exec('CREATE TABLE IF NOT EXISTS work_items(space_id TEXT,message_id TEXT,part INTEGER,work_id TEXT UNIQUE,doc TEXT)')
  t.after(() => { storage.close(); rmSync(dir, { recursive: true, force: true, maxRetries: 3 }) })
  for (const id of ['a', 'b']) {
    ledger.db.prepare('INSERT INTO members VALUES(?,?)').run(id, '成员' + id)
    ledger.db.prepare('INSERT INTO grants VALUES(?,?,1,1,1)').run('lobby', id)
  }
  let clock = Date.parse('2026-12-20T00:00:00.000Z')
  const say = (body: string, space = 'lobby', author = operator, readers = ['a', 'b']) => {
    const id = randomUUID()
    ledger.db.prepare(`INSERT INTO messages(space_id,message_id,author_id,author_name,body,created_at,mentions,status,posted)
      VALUES(?,?,?,?,?,?,'[]','local_only',1)`).run(space, id, author, '谁', body, new Date(clock += 1000).toISOString())
    for (const reader of [operator, ...readers]) ledger.db.prepare('INSERT INTO readers VALUES(?,?,?)').run(space, id, reader)
    return id
  }
  /** The place falls quiet; what was said becomes a window. */
  const quiet = () => memory.organizer.tick(clock += 11 * 60_000)
  const turn = (member = 'a', space = 'lobby') => {
    const id = randomUUID()
    ledger.db.prepare(`INSERT INTO native_bindings(space_id,member_id,binding_rev,policy_rev,session_hash,purpose,display_name,expires_at,runtime_hash,platform)
      VALUES(?,?,1,1,?,'chat','x','2099-01-01','h','codex') ON CONFLICT DO NOTHING`).run(space, member, space + member)
    const focus = say('', space, member, [member])
    ledger.db.prepare(`INSERT INTO native_turns(attempt_id,action_id,client_request_id,space_id,member_id,binding_rev,message_id,created_at,state,prompt_hash)
      VALUES(?,?,?,?,?,1,?,?,'running','h')`).run(id, id, id, space, member, focus, new Date().toISOString())
    memory.mount(member)
    const b = { space_id: space, member_id: member }
    const tidy = memory.tidy.project(b, id, []) as { id: string; said: string; again?: true; cut?: true }[]
    const cards = memory.project(b, id, [], tidy.map(item => item.said)).memory.cards as { id: string; text: string; user_said?: true }[]
    const over = (state: string) => ledger.db.prepare('UPDATE native_turns SET state=? WHERE attempt_id=?').run(state, id)
    return { tidy, cards, over, end: (tidied?: unknown) => { memory.mount(member); memory.tidy.take(b, { attempt_id: id }, tidied); over('replied') } }
  }
  const cards = (actor = operator, state = 'active', more = {}) => memory.find({ state, ...more }, actor).items as Card[]
  const jobs = () => (ledger.db.prepare('SELECT state,reason FROM memory_org_jobs ORDER BY rowid').all() as any[]).map(row => row.state + ':' + (row.reason ?? ''))
  const items = () => (ledger.db.prepare('SELECT i.state,i.reason FROM memory_org_items i JOIN messages m USING(space_id,message_id) ORDER BY m.rowid').all() as any[]).map(row => row.state + ':' + (row.reason ?? ''))
  return { ledger, memory, say, quiet, turn, cards, jobs, items }
}

test('what the user said goes along with an answer once, and the point is kept with where it was said', t => {
  const f = fixture(t)
  const said = f.say('@成员a 周报以后都先写结论，另外字别太小')
  f.say('知道了，我现在就去改', 'lobby', 'a')
  assert.deepEqual(f.turn().tidy, [], 'not before the place has fallen quiet')
  f.quiet()
  const turn = f.turn()
  assert.deepEqual(turn.tidy.map(item => [item.id, item.said]), [['t1', '@成员a 周报以后都先写结论，另外字别太小']])
  assert.deepEqual(f.turn('b').tidy, [], 'nobody else is given it meanwhile')
  turn.end([{ id: 't1', text: '周报先写结论', said: '以后都先写结论' }, { id: 't1', text: '周报的字不能太小', said: '字别太小' }])
  const [card] = f.cards()
  assert.deepEqual(f.cards().map(c => c.text).sort(), ['周报先写结论', '周报的字不能太小'].sort())
  assert.deepEqual([card.source?.message_id, card.user_said, card.authority], [said, true, 'member'])
  assert.deepEqual([f.jobs(), f.items()], [['settled:'], ['kept:noted']])
  assert.deepEqual(f.turn('b').tidy, [], 'done with, not offered again')
  assert.deepEqual(f.turn('b').cards.map(c => c.user_said), [true, true], 'the others know it, and that the user said so')
})

test('words nobody here can read are put aside instead of waiting for ever; those another member can read wait for it', t => {
  const f = fixture(t)
  f.say('以前的人才听到过的一句话', 'lobby', operator, [])
  f.say('只有乙听得到的一句要求', 'lobby', operator, ['b'])
  f.quiet()
  f.ledger.dispatch.members = () => [{ member_id: 'a' }, { member_id: 'b' }]
  assert.deepEqual(f.turn().tidy, [])
  assert.deepEqual(f.items(), ['held:nobody_here_can_read', 'queued:'])
  assert.deepEqual(f.turn('b').tidy.map(item => item.said), ['只有乙听得到的一句要求'])
})

test('left out or made up, it is offered again and put aside after three answers; a turn that broke off does not count', t => {
  const f = fixture(t)
  f.say('以后发给客户的图都要先压缩')
  f.quiet()
  for (const state of ['ended_without_reply', 'withheld', 'settled', 'stopped']) { const turn = f.turn(); assert.equal(turn.tidy.length, 1); assert.equal(turn.tidy[0].again, undefined); turn.over(state) }
  const lost = f.turn()
  lost.over('unknown_outcome')
  assert.deepEqual(f.turn('b').tidy, [], 'a turn that may still be taken up keeps it')
  lost.over('resumed')
  f.turn().end([{ id: 't1', text: '客户只要红色的图', said: '只要红色' }])
  assert.deepEqual([f.cards(), f.items()], [[], ['queued:not_in_the_message']])
  const second = f.turn('b')
  assert.equal(second.tidy[0].again, true)
  second.end()
  f.turn().end([{ id: 't7', skip: true }])
  assert.deepEqual([f.items(), f.jobs()], [['held:not_answered'], ['held:see_items']], 'the reason stays')
  assert.deepEqual(f.turn().tidy, [])
})

test('a few at a time, oldest first; a long one is cut, small talk is not even shown', t => {
  const f = fixture(t)
  f.say('@成员a 好的')
  for (let i = 1; i <= 8; i++) f.say(`第${i}条要求：每次交付都附清单`)
  f.say('很长的一段话。'.repeat(200))
  f.quiet()
  const first = f.turn()
  assert.equal(first.tidy.length, 6)
  assert.match(first.tidy[0].said, /^第1条/)
  first.end(first.tidy.map(item => ({ id: item.id, skip: true })))
  const second = f.turn()
  assert.deepEqual(second.tidy.map(item => [item.said.length <= 900, item.cut]), [[true, undefined], [true, undefined], [true, true]])
  second.end(second.tidy.map(item => ({ id: item.id, skip: true })))
  assert.deepEqual(f.jobs(), ['settled:'])
})

test('later words put an older note right; older words never undo a newer one, and what the user corrected stays', t => {
  const f = fixture(t)
  const note = (text: string, quote: string, replaces?: string) => {
    f.quiet()
    const turn = f.turn()
    turn.end([{ id: 't1', text, said: quote, ...(replaces ? { replaces: turn.cards.find(card => card.text === replaces)?.id ?? 'm99' } : {}) }])
  }
  f.say('客户报告的交付日期定在每周五')
  note('客户报告每周五交付', '定在每周五')
  f.say('客户报告的交付日期改到每周三吧')
  note('客户报告每周三交付', '改到每周三', '客户报告每周五交付')
  assert.deepEqual(f.cards().map(c => c.text), ['客户报告每周三交付'])
  assert.deepEqual(f.cards(operator, 'outdated').map(c => c.text), ['客户报告每周五交付'])
  const [card] = f.cards()
  f.memory.change(card.id, { client_request_id: randomUUID(), revision: card.revision, action: 'correct', text: '客户报告每周三中午前交付' }, true)
  f.say('客户报告的交付日期还是每周四')
  note('客户报告每周四交付', '还是每周四', '客户报告每周三中午前交付')
  assert.deepEqual([f.cards().map(c => c.text), f.cards(operator, 'disputed').map(c => c.text)], [['客户报告每周三中午前交付'], ['客户报告每周四交付']])
  // The older words are gone through last here.
  f.say('客户报告的封面用蓝色的那张')
  f.quiet()
  const early = f.turn()
  f.say('客户报告的封面换成绿色的那张')
  note('客户报告封面用绿色', '换成绿色')
  early.over('stopped')
  note('客户报告封面用蓝色', '用蓝色', '客户报告封面用绿色')
  assert.ok(f.cards().some(c => c.text === '客户报告封面用绿色'))
  assert.ok(!f.cards(operator, 'all').some(c => c.text === '客户报告封面用蓝色'))
  assert.ok(f.items().includes('kept:said_anew_since'))
})

test('what the user picked needs nobody to write it down, and gives way to what the user says later', t => {
  const f = fixture(t)
  const question = f.say('有件事要你定', 'lobby', 'a')
  f.ledger.questions.take('lobby', 'a', question, { ask: { kind: 'choice', question: '展会的样品寄哪一款？', options: ['蓝色款', '红色款'] } })
  const pick = f.ledger.submit('lobby', 'message', { client_request_id: randomUUID(), body: '就按「蓝色款」来。', reply_to_message_id: question, pick: 0 }).message.message_id
  f.ledger.db.prepare('UPDATE messages SET created_at=? WHERE message_id=?').run('2026-12-20T00:00:01.000Z', pick)
  f.quiet()
  assert.deepEqual([f.turn().tidy, f.items()], [[], ['kept:picked_by_the_user']])
  f.say('展会的样品改寄红色款吧')
  f.quiet()
  const turn = f.turn()
  turn.end([{ id: 't1', text: '展会样品寄红色款', said: '改寄红色款', replaces: turn.cards[0].id }])
  assert.deepEqual(f.cards().map(c => c.text), ['展会样品寄红色款'])
})

test('private words, secrets and what was taken back are never handed out; a direct chat stays with its member, a closed room inside', t => {
  const f = fixture(t)
  const hidden = f.say('这个客户的事别外传，只跟你说')
  f.memory.observe('lobby', hidden, '这个客户的事别外传，只跟你说')
  f.say('后台登录密码: abc12345678')
  const back = f.say('以后每天都给我发一份日报')
  f.quiet()
  record(f.ledger.db, 'lobby', 'message.withdrawn', back, {})
  assert.deepEqual(f.turn().tidy, [])
  assert.deepEqual(f.items(), ['held:said_private', 'held:looks_like_a_secret_or_too_long'])
  const direct = f.ledger.direct({ peer_id: 'a' }).space.space_id as string
  f.say('叫我的时候别用敬称，太生分了', direct, operator, ['a'])
  f.quiet()
  f.turn('a', direct).end([{ id: 't1', text: '用户不喜欢被用敬称', said: '别用敬称', scope: 'work' }])
  assert.deepEqual([f.cards('b'), f.cards('a').map(c => c.text)], [[], ['用户不喜欢被用敬称']])
  const { space } = f.ledger.createRoom({ client_request_id: randomUUID(), title: '小屋', visibility: 'members', member_ids: ['a'] })
  f.ledger.db.prepare("UPDATE room_people SET role='joined' WHERE space_id=? AND member_id='a'").run(space.space_id)
  f.ledger.db.prepare('INSERT OR REPLACE INTO grants VALUES(?,?,1,1,1)').run(space.space_id, 'a')
  f.say('这一批货的底价定在三百', space.space_id, operator, ['a'])
  f.quiet()
  f.turn('a', space.space_id).end([{ id: 't1', text: '这批货底价三百', said: '底价定在三百' }])
  assert.deepEqual(f.cards('b'), [], 'who is not in the room is told nothing')
  assert.ok(f.cards('a').some(c => c.text === '这批货底价三百'))
  assert.equal(f.memory.countOf(space.space_id), 1)
})

test('a backlog from before: deliveries stay in the record of the work, windows without a beginning find their own', t => {
  const f = fixture(t)
  f.ledger.db.prepare("INSERT INTO work_items VALUES('lobby','m',1,'w1','{}')").run()
  for (const work of ['w1', 'w2']) f.memory.organizer.delivery({ space_id: 'lobby', work_id: work, generation: 1, result_message_id: 'r', owner_id: 'a' }, 'done', '2026-12-20T00:00:00.000Z')
  f.say('以后图标都放在左边那一栏')
  f.quiet()
  f.say('以后标题统一用十六号字')
  f.quiet()
  f.ledger.db.prepare("UPDATE memory_org_jobs SET subject_id=NULL WHERE trigger='quiet'").run()
  const turn = f.turn()
  assert.deepEqual(turn.tidy.map(item => item.said), ['以后图标都放在左边那一栏', '以后标题统一用十六号字'])
  turn.end(turn.tidy.map(item => ({ id: item.id, skip: true })))
  assert.deepEqual(f.jobs(), ['settled:kept_in_work_doc', 'held:work_is_gone', 'settled:', 'settled:'])
})
