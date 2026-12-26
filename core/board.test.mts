import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { sameIdea } from './board.mts'
import { openHost } from './host.mts'

type Any = Record<string, any>
type Call = { member: string; space: string; text: string; input: Any; done: boolean; finish(reply?: string, extra?: object): void; ask(board: unknown): Promise<Any> }

async function until<T>(check: () => T | Promise<T>, what: string) {
  for (let i = 0; i < 500; i += 1) { const value = await check(); if (value) return value; await sleep(15) }
  return assert.fail('never came: ' + what)
}

async function fixture(t: TestContext, ids = ['a', 'b', 'c'], withArchive = false) {
  const root = mkdtempSync(join(tmpdir(), 'pivoom-board-'))
  const archiveDir = withArchive ? join(root, '档案') : undefined
  const calls: Call[] = []
  let ahead = 0
  const read = (text: string) => ({ attempt: JSON.parse(text.split('\n').find((row) => row.startsWith('{"attempt"'))!).attempt as string, body: JSON.parse(text.split('\n').at(-1)!.replace(/^用户正文 /, '')) as Any })
  const factory = (binding: Any, cb: { update(value: unknown): void }) => {
    let asked: ((value: Any) => void) | null = null
    return {
      async load() {}, cancel() {}, async close() {},
      prompt(text: string) {
        const { attempt, body } = read(text)
        return new Promise((resolve) => {
          const say = (value: object) => { cb.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: JSON.stringify({ attempt, ...value }) } }); resolve({ stopReason: 'end_turn' }) }
          const call: Call = { member: binding.member_id, space: binding.space_id, text, input: body, done: false,
            finish(reply = '', extra = {}) { call.done = true; say({ kind: reply ? 'reply' : 'silence', reply, ...extra }) },
            ask(board) { const got = new Promise<Any>((done) => { asked = done }); call.done = true; say({ kind: 'recall', reply: '', lookup: { board } }); return got } }
          calls.push(call)
          if (asked) { const done = asked; asked = null; done(call) }
        })
      },
    }
  }
  const bindings = ids.map((member_id) => ({ platform: 'agy', member_id, space_id: 'lobby', display_name: member_id.toUpperCase(), domain: 'cli', purpose: 'chat', exclusive: true, binding_rev: 1, policy_rev: 1,
    session_ref: 'fake-' + member_id, cwd: root, executable: join(root, 'not-used'), expires_at: new Date(Date.now() + 600_000).toISOString() }))
  const start = () => openHost({ data_dir: root, bindings } as never, { factory, timing: { quiet: 20, limit: 60, workInterval: 40, resumeDelay: 30, workClock: () => Date.now() + ahead }, ...(archiveDir ? { archive_dir: archiveDir } : {}) } as never)
  let host = await start()
  t.after(async () => { await host.close(); rmSync(root, { recursive: true, force: true, maxRetries: 3 }) })
  const keys = () => (host as unknown as { keys: Any }).keys
  const raw = async (path: string, body?: object) => {
    const response = await fetch(`http://127.0.0.1:${keys().port}/api/v2/${path}`, { method: body ? 'POST' : 'GET', ...(body ? { body: JSON.stringify(body) } : {}),
      headers: { authorization: 'Bearer ' + (body ? keys().write_token : keys().read_token), 'x-pivoom-instance': keys().instance_id, 'content-type': 'application/json' } })
    return { status: response.status, value: await response.json() as Any }
  }
  const req = async (path: string, body?: object) => { const { status, value } = await raw(path, body); assert.ok(status < 300, JSON.stringify(value)); return value }
  const command = (type: string, more: object) => (host as unknown as { command(msg: object): Promise<Any> }).command({ type, instance_id: keys().instance_id, command_id: randomUUID(), ...more })
  const board = async () => await req('board')
  const works = async () => (await req('workbench')).works as Any[]
  return { calls, req, raw, board, works, command, archiveDir, later: (ms: number) => { ahead += ms },
    put: (action: string, more: object) => req('board', { action, client_request_id: randomUUID(), ...more }),
    move: (action: string, item: Any, more: object = {}) => req('board', { action, generation: item.generation, ...(item.work_id && !item.item_id ? { work_id: item.work_id, space_id: item.space_id } : { item_id: item.item_id }), ...more }),
    work: async (title: string) => (await works()).find((one) => one.title === title)!,
    next: (member: string) => until(() => calls.find((one) => one.member === member && !one.done), 'a turn for ' + member),
    idle: async (ms = 250) => { await sleep(ms); return calls.filter((one) => !one.done).map((one) => one.member) },
    send: (body: string, who: string[], more: object = {}) => req('spaces/lobby/messages', { body, mentioned_member_ids: who, client_request_id: randomUUID(), ...more }),
    restart: async (offline?: (db: DatabaseSync) => void) => {
      await host.close(); calls.length = 0
      if (offline) { const db = new DatabaseSync(join(root, 'core.sqlite')); try { offline(db) } finally { db.close() } }
      host = await start()
    } }
}
const about = (call: Call, title: string) => call.input.work.find((one: Any) => one.title === title)
const did = (one: Any) => ({ work: { work_id: one.work_id, action: 'done', progress: '写好了', items: one.requirements.map((r: Any) => ({ id: r.id, mark: 'do', evidence: '见草稿.md 第一节' })) } })
const judged = (one: Any) => ({ work: { work_id: one.work_id, action: 'verify', reviews: one.requirements.map((r: Any) => ({ id: r.id, status: 'checked', checks: '对照要求逐条看', evidence: '打开了草稿.md', findings: '三条都写到了' })) } })
const steps = [{ title: '写规则稿', owner: 'b', check: false }, { title: '画示意图', owner: 'c', after: [1], check: false }]

test('archive folders follow the real start, progress, delivery and check without being maintained by the member', async (t) => {
  const f = await fixture(t, ['a', 'b', 'c'], true)
  const goal = (await f.put('goal', { text: '办好读书会', done: ['连续办满一个季度'], lead_id: 'a' })).item
  const todo = (await f.put('todo', { text: '写方案', done: ['方案能照着做'], goal_id: goal.item_id, owner_id: 'b' })).item
  await f.move('start', todo, { client_request_id: 'archive-start' })
  const first = await f.next('b'), mine = about(first, '写方案')
  assert.ok(mine.folder, 'the member is given the folder location in turn material')
  assert.equal(mine.folder.startsWith(f.archiveDir!), true)
  assert.equal(existsSync(join(mine.folder, '说明.md')), true)
  assert.match(readFileSync(join(mine.folder, '分工.md'), 'utf8'), /写方案/)
  const card = (await f.board()).todos.find((one: Any) => one.text === '写方案')
  assert.equal(card.folder, mine.folder, 'the workbench card can open the same folder')
  first.finish('先报进度。', { work: { work_id: mine.work_id, action: 'progress', progress: '初稿写好了', next: '补上成本表' } })
  await until(() => readFileSync(join(mine.folder, '进度.md'), 'utf8').includes('初稿写好了'), 'progress file')
  assert.match(readFileSync(join(mine.folder, '进度.md'), 'utf8'), /补上成本表/)
  await f.send('请交付吧', ['b'])
  const second = await f.next('b'), again = about(second, '写方案')
  second.finish('方案交了。', did(again))
  await until(() => readFileSync(join(mine.folder, '进度.md'), 'utf8').includes('已交付，待核对'), 'delivery update')
  const check = await until(() => f.calls.find((one) => !one.done && one.member !== 'b'), 'checker call')
  check.finish('核过了。', judged(about(check, '写方案')))
  await until(() => readFileSync(join(mine.folder, '进度.md'), 'utf8').includes('已核对完成'), 'verified update')
  const doneText = readFileSync(join(mine.folder, '进度.md'), 'utf8')
  assert.doesNotMatch(doneText, /working|claimed|verified|\d{4}-\d\d-\d\dT/)
  assert.equal(existsSync(join(mine.folder, '文档')), true)
  assert.equal(existsSync(join(mine.folder, '产出')), true)
})

test('a file blocking the archive cannot block member progress or delivery; the warning is exposed', async (t) => {
  const f = await fixture(t, ['a', 'b', 'c'], true)
  const todo = (await f.put('todo', { text: '写报告', done: ['报告能看'], owner_id: 'b' })).item
  await f.move('start', todo, { client_request_id: 'archive-broken-start' })
  const first = await f.next('b'), mine = about(first, '写报告'), progressFile = join(mine.folder, '进度.md')
  rmSync(progressFile); mkdirSync(progressFile)
  first.finish('照样推进。', { work: { work_id: mine.work_id, action: 'progress', progress: '内容完成了', next: '提交' } })
  await until(async () => (await f.work('写报告')).progress?.includes('内容完成了'), 'progress survives archive failure')
  await until(async () => (await f.board()).archive_warnings?.some((one: string) => one.includes('进度.md')), 'visible archive warning')
  assert.equal((await f.work('写报告')).state, 'active')
  assert.equal((await f.board()).todos.some((one: Any) => one.text === '写报告' && one.folder === mine.folder), true)
  await f.send('照样交付吧', ['b'])
  const second = await f.next('b'), again = about(second, '写报告')
  second.finish('交了。', did(again))
  await until(async () => (await f.work('写报告')).state === 'claimed', 'delivery still succeeds while the archive is blocked')
  assert.equal((await f.board()).archive_warnings.some((one: string) => one.includes('进度.md')), true)
})

test('a members-only room has a folder for its service, but lobby material never carries its path or matter', async (t) => {
  const f = await fixture(t, ['a', 'b', 'c'], true)
  const { space } = await f.req('rooms', { client_request_id: randomUUID(), title: '小屋', visibility: 'members', member_ids: ['a'] })
  const goal = (await f.put('goal', { text: '房内目标', space_id: space.space_id })).item
  await f.put('todo', { text: '房内待办', space_id: space.space_id, goal_id: goal.item_id })
  const folder = await until(async () => (f as Any).archiveDir && (await f.board()).todos.find((one: Any) => one.text === '房内待办')?.folder, 'room folder')
  assert.equal(folder.startsWith(f.archiveDir!), true)
  assert.equal(readFileSync(join(folder, '说明.md'), 'utf8').includes('房内待办'), true)
  await f.send('外面的人问一句', ['b'])
  const outside = await f.next('b')
  assert.equal(JSON.stringify(outside.input).includes(folder), false, 'outsider material contains neither path nor the room matter')
  assert.equal(outside.input.work, undefined)
  outside.finish('不了解。')
})

test('the same idea in other punctuation or a few other words is one; short or different ones are not', () => {
  assert.ok(sameIdea('成员可以带自己的子代理，并行做事', '成员可以带自己的子代理 并行做事。'))
  assert.ok(sameIdea('额度充足之后让成员带自己的子代理并行做事', '以后额度充足之后让成员带自己的子代理并行做事'))
  assert.ok(!sameIdea('加夜间模式', '加省电模式'))
  assert.ok(!sameIdea('手机也能连上来用', '每天早上自动写一份简报'))
})

test('an idea is kept, talked over, turned into a to-do and given back, and never wakes anybody by itself', async (t) => {
  const f = await fixture(t)
  const { item } = await f.put('idea', { text: '成员可以带自己的子代理并行做事' })
  assert.deepEqual([item.state, item.by, item.space_id], ['new', null, 'lobby'])
  const again = await f.put('idea', { text: '成员可以带自己的子代理，并行做事！' })
  assert.equal(again.merged, true)
  assert.equal(again.item.item_id, item.item_id)
  assert.equal((await f.board()).ideas.length, 1)
  assert.deepEqual(await f.idle(), [])

  // Members put them down along the way; saying it twice is one idea with a note.
  await f.send('以后怎么分工更省事？大家随便说说', ['a'])
  const call = await f.next('a')
  assert.equal(call.input.board, undefined, 'an idea this talk is not about is not laid before the member')
  const from = call.input.messages.at(-1).message_id
  call.finish('可以先看谁空着。', { ideas: [{ text: '按谁空着自动挑人来做', message_id: from }, { text: '成员可以带自己的子代理并行做事，额度多时再开', message_id: from }, { text: 'password: hunter2hunter2' }, { text: '第四条不收' }] })
  const ideas = await until(async () => { const got = (await f.board()).ideas; return got.length === 2 && got }, 'the idea of a member')
  assert.deepEqual(ideas.map((one: Any) => [one.text, one.by, one.notes.length]), [['按谁空着自动挑人来做', 'a', 0], ['成员可以带自己的子代理并行做事', null, 1]])
  assert.equal(ideas[0].message_id, from)
  assert.deepEqual(await f.idle(), [], 'writing one down calls nobody')

  const mine = ideas[1]
  const talk = await f.move('talk', mine, { client_request_id: 'talk-1', body: '你们看值不值得做', mentioned_member_ids: ['b'] })
  assert.equal(talk.item.state, 'talking')
  assert.match(talk.message.body, /^你们看值不值得做\n\n成员可以带/)
  assert.equal((await f.move('talk', mine, { client_request_id: 'talk-1', body: '你们看值不值得做', mentioned_member_ids: ['b'] })).deduplicated, true)
  const heard = await f.next('b')
  assert.deepEqual(heard.input.board.ideas.map((one: Any) => one.item_id), [mine.item_id])
  heard.finish('值得，先从只读的活开始。')

  const todo = (await f.put('todo', { from: mine.item_id, text: '让成员带子代理', done: ['只读的活能并行'] })).item
  assert.deepEqual([todo.state, todo.idea_id], ['waiting', mine.item_id])
  assert.equal((await f.raw('board', { action: 'todo', client_request_id: randomUUID(), from: mine.item_id })).value.error, 'board_conflict')
  assert.deepEqual((await f.board()).ideas.find((one: Any) => one.item_id === mine.item_id).state, 'taken')
  await f.move('drop', todo, { reason: '先不做' })
  const back = (await f.board()).ideas.find((one: Any) => one.item_id === mine.item_id)
  assert.deepEqual([back.state, back.todo_id], ['talking', null])
  assert.equal((await f.raw('board', { action: 'drop', item_id: mine.item_id, generation: mine.generation })).value.error, 'board_conflict', 'a move on an older one is refused')
  assert.equal((await f.raw('board', { action: 'idea', client_request_id: randomUUID(), text: '好', sneaky: 1 })).status, 400)
  assert.deepEqual(await f.idle(), [])
})

test('a to-do under a goal: nobody is called until it is started, and the goal counts what hangs under it', async (t) => {
  const f = await fixture(t)
  const goal = (await f.put('goal', { text: '枢间', done: ['第一版能发'], lead_id: 'a' })).item
  const small = (await f.put('goal', { text: '工作台改版', parent_id: goal.item_id })).item
  assert.equal(small.lead_id, 'a')
  const first = (await f.put('todo', { text: '写说明书', done: ['新手看得懂'], goal_id: small.item_id, owner_id: 'b' })).item
  const second = (await f.put('todo', { text: '录演示', goal_id: goal.item_id })).item
  const moved = (await f.move('edit', second, { before: first.item_id })).item
  assert.deepEqual((await f.board()).todos.map((one: Any) => one.text), ['录演示', '写说明书'])
  assert.deepEqual(await f.idle(), [])
  assert.equal((await f.raw('board', { action: 'start', client_request_id: randomUUID(), item_id: moved.item_id, generation: moved.generation })).status, 400, 'somebody has to be named')
  assert.equal((await f.raw('board', { action: 'edit', item_id: goal.item_id, generation: goal.generation, parent_id: small.item_id })).status, 400, 'a goal cannot hang on its own')

  await f.move('start', first, { client_request_id: 'go-1' })
  const call = await f.next('b')
  const mine = about(call, '写说明书')
  assert.deepEqual(mine.requirements.map((r: Any) => [r.text, r.source]), [['写说明书', undefined], ['新手看得懂', 'user']])
  assert.deepEqual(call.input.board.goals.map((one: Any) => one.text), ['枢间', '工作台改版'])
  assert.deepEqual(call.input.board.todos.map((one: Any) => one.text), ['录演示'])
  let view = await f.board()
  assert.deepEqual(view.goals[0].progress, { total: 2, done: 0, doing: 1, waiting: 1, blocked: 0, shelved: 0 })
  assert.equal(view.todos.find((one: Any) => one.text === '写说明书').state, 'started')
  call.finish('写好了。', did(mine))
  const check = await until(() => f.calls.find((one) => !one.done && one.member !== 'b'), 'somebody to check it')
  check.finish('核过了。', judged(about(check, '写说明书')))
  await until(async () => (await f.board()).goals[1].progress.done === 1, 'the goal to count it')
  view = await f.board()
  assert.deepEqual(view.goals[0].progress, { total: 2, done: 1, doing: 0, waiting: 1, blocked: 0, shelved: 0 })
  assert.equal((await f.work('写说明书')).goal_id, small.item_id)
})

test('set aside: who is at it finishes and it counts, nobody else is called, also after a restart, and it goes on from there', async (t) => {
  const f = await fixture(t)
  const goal = (await f.put('goal', { text: '枢间' })).item
  await f.send('做一份规则和示意图', ['a'], { plan: { steps } })
  const first = await f.next('b')
  f.calls.filter((one) => one.member === 'a').forEach((one) => one.finish('好。'))
  const whole = await f.work('做一份规则和示意图')
  await f.move('attach', whole, { goal_id: goal.item_id })
  const aside = (await f.move('shelve', goal, { reason: '先做别的' })).item
  assert.deepEqual([aside.held, aside.shelved.reason], [true, '先做别的'])
  assert.equal((await f.work('做一份规则和示意图')).held, true)
  first.finish('规则写好了。', did(about(first, '写规则稿')))
  await until(async () => (await f.work('写规则稿')).state === 'claimed', 'the step to be handed in')
  assert.deepEqual(await f.idle(400), [], 'the next step is not called')
  f.later(3_600_000)
  assert.deepEqual(await f.idle(), [])
  assert.deepEqual((await f.req('attention')).items.filter((one: Any) => String(one.reason).startsWith('project')), [])
  assert.deepEqual((await f.board()).goals[0].progress, { total: 1, done: 0, doing: 0, waiting: 0, blocked: 0, shelved: 1 })
  await f.restart()
  assert.deepEqual(await f.idle(400), [], 'nor after a restart')

  await f.move('resume', (await f.board()).goals[0])
  const next = await f.next('c')
  assert.match(next.input.messages.at(-1).text, /轮到你做这一步/)
  assert.deepEqual(await f.idle(), ['c'], 'what was done is not done again')
})

test('a call nobody had taken up is withdrawn and made again on going on; ordinary work is not nagged about either', async (t) => {
  const f = await fixture(t)
  await f.send('你先忙这个', ['b'])
  const busy = await f.next('b')
  await f.send('做一份规则和示意图', ['a'], { plan: { steps } })
  ;(await f.next('a')).finish('好。')
  await until(async () => (await f.work('写规则稿'))?.state === 'active', 'the first step')
  let whole = await f.work('做一份规则和示意图')
  await f.move('shelve', whole)
  busy.finish('忙完了。')
  assert.deepEqual(await f.idle(400), [], 'the call that waited for b is gone')
  whole = await f.work('做一份规则和示意图')
  await f.move('resume', whole)
  const call = await f.next('b')
  assert.match(call.input.messages.at(-1).text, /之前搁置了/)
  call.finish('规则写好了。', did(about(call, '写规则稿')))
  ;(await f.next('c')).finish('画好了。')

  await f.send('整理一下照片', ['a'])
  const plain = await until(() => f.calls.find((one) => one.member === 'a' && !one.done && one.input.messages.some((m: Any) => m.text === '整理一下照片')), 'plain work')
  plain.finish('先分了三类。', { work: { action: 'progress', title: '整理照片', message_id: plain.input.messages.at(-1).message_id, progress: '分了三类' } })
  const photos = await until(() => f.work('整理照片'), 'the matter')
  await f.move('shelve', photos)
  f.later(3_600_000)
  await sleep(300)
  assert.ok(!f.calls.some((one) => !one.done && one.input.work?.some((w: Any) => w.title === '整理照片' && !w.shelved)))
  assert.ok(!f.calls.some((one) => !one.done && one.member === 'a'), 'not reminded')
  await f.move('resume', await f.work('整理照片'))
  assert.match((await f.next('a')).input.messages.at(-1).text, /这件事之前搁置了/)
})

test('a turn cut off after its matter was set aside is not taken up by itself, and is when it goes on', async (t) => {
  const f = await fixture(t)
  await f.send('做一份规则和示意图', ['a'], { plan: { steps } })
  await f.next('b')
  ;(await f.next('a')).finish('好。')
  await f.move('shelve', await f.work('做一份规则和示意图'))
  await f.restart()
  assert.deepEqual(await f.idle(600), [], 'left alone while it is set aside')
  await f.move('resume', await f.work('做一份规则和示意图'))
  assert.ok(about(await f.next('b'), '写规则稿'))
  assert.deepEqual(await f.idle(400), ['b'], 'once, not twice')
})

test('a goal set aside takes all under it along, except what is let go on by name, until it is set aside anew', async (t) => {
  const f = await fixture(t)
  const goal = (await f.put('goal', { text: '枢间' })).item
  const small = (await f.put('goal', { text: '工作台改版', parent_id: goal.item_id })).item
  const todo = (await f.put('todo', { text: '写说明书', goal_id: small.item_id, owner_id: 'b' })).item
  const top = (await f.move('shelve', goal)).item
  const now = async () => { const v = await f.board(); return [...v.goals, ...v.todos].map((one: Any) => one.held) }
  assert.deepEqual(await now(), [true, true, true])
  assert.equal((await f.raw('board', { action: 'start', client_request_id: randomUUID(), item_id: todo.item_id, generation: todo.generation })).value.error, 'board_shelved')
  await f.move('release', small)
  assert.deepEqual(await now(), [true, false, false])
  await f.move('start', todo, { client_request_id: 'go' })
  assert.equal((await f.next('b')).input.messages.at(-1).text, '写说明书')
  await f.move('shelve', top)
  assert.deepEqual((await now()).slice(0, 2), [true, true])
  assert.equal((await f.work('写说明书')).held, true)
})

test('members: proposals wait for the user, and only the user\'s own words in this turn set aside or agree', async (t) => {
  const f = await fixture(t)
  await f.send('把枢间定成一个目标', ['a'])
  let call = await (await f.next('a')).ask([{ action: 'goal', text: '枢间', done: ['第一版能发'], asked: true }, { action: 'goal', text: '工作台改版' }, { action: 'todo', text: '写说明书', owner_id: 'nobody' }])
  const [agreed, proposed, wrong] = call.input.board.results
  assert.deepEqual([agreed.ok, agreed.item.state, agreed.waits_for_the_user], [true, undefined, undefined])
  assert.deepEqual([proposed.ok, proposed.item.state, proposed.waits_for_the_user], [true, 'proposed', true])
  assert.deepEqual([wrong.ok, wrong.reason, wrong.field], [false, 'invalid', 'owner_id'])
  call = await call.ask([{ action: 'goal', text: '枢间', asked: true }, { action: 'goal', text: '枢间。' }])
  assert.equal(call.input.board.results[0].item.item_id, agreed.item.item_id, 'sent twice in one turn it is one')
  assert.equal(call.input.board.results[1].reason, 'already_there')
  call.finish('定好了。', { mentioned_member_ids: ['b'] })
  const other = await (await f.next('b')).ask([{ action: 'shelve', item_id: agreed.item.item_id }, { action: 'agree', item_id: proposed.item.item_id }, { action: 'todo', text: '录演示', asked: true }, { action: 'list', kind: 'goal' }])
  const got = other.input.board.results
  assert.deepEqual(got.slice(0, 2).map((one: Any) => one.reason), ['needs_the_user', 'needs_the_user'])
  assert.equal(got[2].waits_for_the_user, true, 'a member saying the user asked does not make it so')
  assert.deepEqual(got[3].items.map((one: Any) => one.text), ['枢间', '工作台改版'])
  other.finish('看过了。')
  assert.equal((await f.board()).todos[0].state, 'proposed')

  await f.send('枢间先搁置', ['a'])
  const set = await (await f.next('a')).ask({ action: 'shelve', item_id: agreed.item.item_id, reason: '先挣钱' })
  assert.equal(set.input.board.results[0].ok, true)
  set.finish('搁置了。')
  assert.equal((await f.board()).goals[0].shelved.by, 'a')
})

test('many ideas at once: each is kept, said again it is one, and nobody is called for any of them', async (t) => {
  const f = await fixture(t)
  await f.send('把以前聊过的点子都补上', ['a'])
  const texts = ['成员离开时给一份白话小结', '一次能问好几个问题', '给浏览器加书签', '记忆变动时在对话里提一句', '房间里能单独改设置', '把聊天整套导出', '复杂的答复做成一张图', '桌面小浮条看进度']
  let call = await (await f.next('a')).ask(texts.map((text) => ({ action: 'idea', text })))
  const kept = call.input.board.results
  assert.ok(kept.every((one: Any) => one.ok && !one.merged), JSON.stringify(kept))
  call = await call.ask([{ action: 'idea', text: '给浏览器加书签！' }, { action: 'idea', text: '书签可以分组', item_id: kept[2].item.item_id }, { action: 'idea', text: '' }, { action: 'idea', text: '换个说法', message_id: 'not-in-this-turn' }, { action: 'idea', text: '补一句', item_id: 'nowhere' }])
  const [again, more, empty, elsewhere, nowhere] = call.input.board.results
  assert.deepEqual([again.merged, again.item.item_id, more.item.notes.at(-1).text], [true, kept[2].item.item_id, '书签可以分组'])
  assert.deepEqual([empty, elsewhere, nowhere].map((one: Any) => [one.ok, one.field]), [[false, 'text'], [false, 'message_id'], [false, 'item_id']])
  call.finish('都记下了。')
  const { ideas } = await f.board()
  assert.equal(ideas.length, texts.length)
  assert.ok(ideas.every((one: Any) => one.by === 'a' && one.state === 'new'))
  await sleep(150)
  assert.equal(f.calls.filter((one) => !one.done).length, 0, 'an idea calls nobody')
})

test('a member takes on a to-do and ties it to the work', async (t) => {
  const f = await fixture(t)
  const goal = (await f.put('goal', { text: '枢间' })).item
  const todo = (await f.put('todo', { text: '写说明书', goal_id: goal.item_id })).item
  await f.send('把写说明书那件做了', ['a'])
  const call = await f.next('a')
  assert.equal(call.input.board.todos[0].item_id, todo.item_id)
  call.finish('开始写了。', { work: { action: 'progress', title: '写说明书', message_id: call.input.messages.at(-1).message_id, progress: '在写' } })
  const work = await until(() => f.work('写说明书'), 'the matter')
  await f.send('对上那条待办', ['a'])
  const tie = await (await f.next('a')).ask({ action: 'begin', item_id: todo.item_id, work_id: work.work_id })
  assert.equal(tie.input.board.results[0].ok, true)
  tie.finish('对上了。')
  assert.equal((await f.work('写说明书')).goal_id, goal.item_id)
  assert.equal((await f.board()).todos[0].work_id, work.work_id)
})

test('what belongs to a closed room stays there, and goes with it', async (t) => {
  const f = await fixture(t)
  const { space } = await f.req('rooms', { client_request_id: randomUUID(), title: '小屋', summary: '', visibility: 'members', member_ids: ['a'] })
  await f.put('goal', { text: '小屋的目标', space_id: space.space_id })
  await f.put('idea', { text: '小屋里说的那个点子要保密', space_id: space.space_id })
  await f.put('idea', { text: '小屋里说的那个点子要保密' })
  assert.equal((await f.board()).ideas.length, 2, 'said in another place it is not folded into the closed one')
  await f.send('小屋里说的那个点子要保密，小屋的目标是什么', ['a', 'b'])
  for (const who of ['a', 'b']) {
    const call = await f.next(who)
    assert.equal(call.input.board.goals, undefined)
    assert.equal(call.input.board.ideas.length, 1)
    if (who === 'b') {
      const more = await call.ask([{ action: 'list', kind: 'goal' }, { action: 'list', kind: 'idea' }])
      assert.deepEqual(more.input.board.results.map((one: Any) => one.items.length), [0, 1])
      more.finish('不知道。')
    } else call.finish('在这里不说。')
  }
  await until(async () => !(await f.idle(50)).length, 'both to end')
  const { removal } = await f.req('spaces/' + space.space_id + '/removal')
  assert.equal(removal.board, 2)
  await f.command('room.delete', { space_id: space.space_id, revision: removal.revision })
  const left = await f.board()
  assert.deepEqual([left.goals.length, left.ideas.length], [0, 1])
})

test('records of an earlier version open as they are', async (t) => {
  const f = await fixture(t)
  await f.send('做一份规则和示意图', ['a'], { plan: { steps } })
  await f.next('b')
  await f.restart((db) => db.exec('DROP TABLE board_links; DROP TABLE board_items'))
  assert.deepEqual(await f.board(), { goals: [], todos: [], ideas: [] })
  assert.equal((await f.work('做一份规则和示意图')).held, undefined)
  await f.put('idea', { text: '新的点子' })
  assert.equal((await f.board()).ideas.length, 1)
})
