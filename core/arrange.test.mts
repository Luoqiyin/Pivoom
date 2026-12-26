import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { openHost } from './host.mts'

type Any = Record<string, any>
type Call = { member: string; input: Any; done: boolean; finish(reply?: string, extra?: object): void; ask(board: unknown): Promise<Any> }

async function until<T>(check: () => T | Promise<T>, what: string) {
  for (let i = 0; i < 500; i += 1) { const value = await check(); if (value) return value; await sleep(15) }
  return assert.fail('never came: ' + what)
}
const settle = () => sleep(260)

async function fixture(t: TestContext, ids = ['a', 'b', 'c']) {
  const root = mkdtempSync(join(tmpdir(), 'pivoom-arrange-'))
  const calls: Call[] = []
  let ahead = 0
  const factory = (binding: Any, cb: { update(value: unknown): void }) => {
    let asked: ((value: Any) => void) | null = null
    return {
      async load() {}, cancel() {}, async close() {},
      prompt(text: string) {
        const attempt = JSON.parse(text.split('\n').find((row) => row.startsWith('{"attempt"'))!).attempt as string
        const input = JSON.parse(text.split('\n').at(-1)!.replace(/^用户正文 /, '')) as Any
        return new Promise((resolve) => {
          const say = (value: object) => { cb.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: JSON.stringify({ attempt, ...value }) } }); resolve({ stopReason: 'end_turn' }) }
          const call: Call = { member: binding.member_id, input, done: false,
            finish(reply = '', extra = {}) { call.done = true; say({ kind: reply ? 'reply' : 'silence', reply, ...extra }) },
            ask(board) { const got = new Promise<Any>((done) => { asked = done }); call.done = true; say({ kind: 'recall', reply: '', lookup: { board } }); return got } }
          calls.push(call)
          if (asked) { const done = asked; asked = null; done(input) }
        })
      },
    }
  }
  const bindings = ids.map((member_id) => ({ platform: 'agy', member_id, space_id: 'lobby', display_name: member_id.toUpperCase(), domain: 'cli', purpose: 'chat', exclusive: true, binding_rev: 1, policy_rev: 1,
    session_ref: 'fake-' + member_id, cwd: root, executable: join(root, 'not-used'), expires_at: new Date(Date.now() + 600_000).toISOString() }))
  const start = () => openHost({ data_dir: root, bindings } as never, { factory, timing: { quiet: 20, limit: 60, workInterval: 40, resumeDelay: 30, workClock: () => Date.now() + ahead } } as never)
  let host = await start()
  t.after(async () => { await host.close(); rmSync(root, { recursive: true, force: true, maxRetries: 3 }) })
  const keys = () => (host as unknown as { keys: Any }).keys
  const req = async (path: string, body?: object) => {
    const response = await fetch(`http://127.0.0.1:${keys().port}/api/v2/${path}`, { method: body ? 'POST' : 'GET', ...(body ? { body: JSON.stringify(body) } : {}),
      headers: { authorization: 'Bearer ' + (body ? keys().write_token : keys().read_token), 'x-pivoom-instance': keys().instance_id, 'content-type': 'application/json' } })
    const value = await response.json() as Any
    assert.ok(response.ok, JSON.stringify(value))
    return value
  }
  await until(async () => (await req('native/health')).members?.length === ids.length || (await req('health')).ok !== false, 'members').catch(() => {})
  const board = async () => await req('board')
  const works = async () => (await req('workbench')).works as Any[]
  const put = async (action: string, more: object) => (await req('board', { action, client_request_id: randomUUID(), ...more })).item as Any
  const goalNow = async (id: string) => (await board()).goals.find((one: Any) => one.item_id === id) as Any
  const move = async (action: string, id: string, more: object = {}) => {
    const all = await board()
    const item = [...all.goals, ...all.todos].find((one: Any) => one.item_id === id)
    return (await req('board', { action, item_id: id, generation: item.generation, ...more })).item as Any
  }
  const open = () => calls.filter((call) => !call.done)
  const next = (what: string, fits: (call: Call) => boolean = () => true) => until(() => open().find(fits), what)
  const about = (call: Call, title: string) => (call.input.work as Any[] | undefined)?.find((w) => w.title === title && w.requirements)
  /** Hands in what the call was for, and has it checked by whoever is asked. */
  const finish = async (title: string) => {
    const call = await next('call for ' + title, (one) => Boolean(about(one, title)) && !about(one, title)!.checking)
    const w = about(call, title)!
    call.finish('做好了：' + title, { work: { work_id: w.work_id, action: 'done', progress: '做好了', items: w.requirements.map((one: Any) => ({ id: one.id, mark: 'do', evidence: '文件 ' + title + '.md 已写好' })) } })
    const check = await next('check of ' + title, (one) => Boolean(about(one, title)?.checking))
    check.finish('核对过了', { work: { work_id: w.work_id, action: 'verify', reviews: about(check, title)!.requirements.map((one: Any) => ({ id: one.id, status: 'checked', checks: '打开文件逐条看', evidence: '文件 ' + title + '.md 第一节', findings: '和要求一致' })) } })
    return { by: call.member, checked: check.member, call }
  }
  const control = (one: Any, action: string) => (host as unknown as { command(msg: object): Promise<unknown> }).command({ type: 'work.control', instance_id: keys().instance_id, command_id: randomUUID(), space_id: one.space_id, work_id: one.work_id, generation: one.generation, action })
  return { calls, control, open, next, about, finish, req, board, works, put, move, goalNow, later: (ms: number) => { ahead += ms },
    restart: async () => { await host.close(); for (const call of calls) call.done = true; host = await start() } }
}

test('nothing is begun until the user switches a goal on; then one to-do at a time, each checked before the next', async (t) => {
  const f = await fixture(t)
  const goal = await f.put('goal', { text: '把阳台改成能看书的地方' })
  const one = await f.put('todo', { text: '量好阳台尺寸', done: ['长宽高都有'], goal_id: goal.item_id })
  const two = await f.put('todo', { text: '列出要买的东西', goal_id: goal.item_id })
  await f.put('todo', { text: '不属于目标的事' })
  await f.put('idea', { text: '阳台也许可以种花' })
  await settle()
  assert.equal(f.calls.length, 0)
  assert.equal((await f.board()).todos.some((todo: Any) => todo.stand), false)

  await f.move('edit', goal.item_id, { auto: true })
  const call = await f.next('first call')
  const w = f.about(call, '量好阳台尺寸')!
  assert.equal(w.arranged, true)
  assert.deepEqual(w.requirements.map((item: Any) => item.text), ['量好阳台尺寸', '长宽高都有'])
  assert.match(call.input.messages.at(-1).text, /枢间按目标把这件待办排给你/)
  await settle()
  assert.equal(f.calls.length, 1, 'one at a time')
  const now = await f.board()
  assert.equal(now.todos.find((todo: Any) => todo.item_id === one.item_id).state, 'started')
  assert.deepEqual(now.todos.find((todo: Any) => todo.item_id === two.item_id).stand, { why: 'after' })
  assert.equal(now.goals[0].arranged, true)

  const first = await f.finish('量好阳台尺寸')
  assert.notEqual(first.by, first.checked)
  const second = await f.next('second call', (one) => Boolean(f.about(one, '列出要买的东西')))
  assert.equal((await f.works()).filter((item) => item.arranged).length, 2)
  second.finish('还没做完', { work: { work_id: f.about(second, '列出要买的东西')!.work_id, action: 'wait', next: '等用户说要不要桌子' } })
  await settle()
  assert.equal((await f.board()).todos.find((todo: Any) => todo.text === '不属于目标的事').state, 'waiting')
})

test('two goals go side by side with different members; each member has one matter at a time', async (t) => {
  const f = await fixture(t, ['a', 'b'])
  const top = await f.put('goal', { text: '搬家' })
  const left = await f.put('goal', { text: '打包', parent_id: top.item_id })
  const right = await f.put('goal', { text: '办手续', parent_id: top.item_id })
  const third = await f.put('goal', { text: '告诉大家', parent_id: top.item_id })
  for (const [goal, text] of [[left, '打包书房'], [right, '改收件地址'], [third, '写一份通知']] as const) await f.put('todo', { text, goal_id: goal.item_id })
  await f.move('edit', top.item_id, { auto: true })
  await until(() => f.open().length === 2, 'two calls')
  await settle()
  assert.deepEqual(f.calls.map((call) => call.member).sort(), ['a', 'b'])
  assert.deepEqual((await f.board()).todos.find((todo: Any) => todo.text === '写一份通知').stand, { why: 'busy' })
})

test('what quotes, pays or publishes waits for the user, and goes once allowed; changed words ask again', async (t) => {
  const f = await fixture(t)
  const goal = await f.put('goal', { text: '办一次聚会' })
  const buy = await f.put('todo', { text: '订二十人的蛋糕', external: true, goal_id: goal.item_id })
  await f.move('edit', goal.item_id, { auto: true })
  await settle()
  assert.equal(f.calls.length, 0)
  assert.deepEqual((await f.board()).todos[0].stand, { why: 'ask' })
  const asks = (await f.req('attention')).items.filter((item: Any) => item.reason === 'todo_asks')
  assert.deepEqual(asks.map((item: Any) => [item.item_id, item.title]), [[buy.item_id, '订二十人的蛋糕']])
  await f.move('edit', goal.item_id, { auto: false })
  await f.move('allow', buy.item_id)
  await f.move('edit', buy.item_id, { text: '订三十人的蛋糕' })
  await f.move('edit', goal.item_id, { auto: true })
  assert.deepEqual((await f.board()).todos[0].stand, { why: 'ask' })
  await f.move('allow', buy.item_id)
  await f.next('call once allowed', (call) => Boolean(f.about(call, '订三十人的蛋糕')))
  assert.equal((await f.req('attention')).items.some((item: Any) => item.reason === 'todo_asks'), false)
})

test('a step that pays or publishes inside such a matter waits too; one that only sends a message does not', async (t) => {
  const f = await fixture(t, ['a', 'b', 'c'])
  const goal = await f.put('goal', { text: '办一次聚会' })
  await f.put('todo', { text: '请人来做菜', goal_id: goal.item_id, owner_id: 'a' })
  await f.move('edit', goal.item_id, { auto: true })
  const lead = await f.next('lead')
  const w = f.about(lead, '请人来做菜')!
  lead.finish('分成两步', { work: { work_id: w.work_id, action: 'progress', progress: '分好了', steps: [
    { title: '问三位厨师有没有空', owner: 'b', done: ['三位都问到'], check: false, external: 'message' },
    { title: '付定金', owner: 'c', done: ['有收据'], check: false, after: [1], external: true }] } })
  const ask = await f.next('the message step', (call) => Boolean(f.about(call, '问三位厨师有没有空')))
  assert.equal(f.about(ask, '问三位厨师有没有空')!.arranged, true)
  ask.finish('都有空', { work: { work_id: f.about(ask, '问三位厨师有没有空')!.work_id, action: 'done', progress: '问到了', items: [{ id: 1, mark: 'do', evidence: '三位的答复都记在文件里' }] } })
  const pay = await until(async () => (await f.works()).find((one) => one.title === '付定金' && one.stuck), 'the paying step to stop')
  assert.equal(pay.stuck, 'needs_ok')
  await settle()
  assert.equal(f.open().length, 0)
  assert.ok((await f.req('attention')).items.some((item: Any) => item.stuck === 'needs_ok'))
  // Saying go on to the whole does not name what is paid.
  await f.control((await f.works()).find((one) => one.title === '请人来做菜')!, 'resume')
  await settle()
  assert.equal(f.open().length, 0)
  await f.control((await f.works()).find((one) => one.title === '付定金')!, 'resume')
  assert.equal((await f.next('the paying step', (call) => Boolean(f.about(call, '付定金')))).member, 'c')
})

test('set aside or switched off, nothing further is begun; a restart begins nothing twice', async (t) => {
  const f = await fixture(t)
  const goal = await f.put('goal', { text: '学会做面包' })
  for (const text of ['找一份简单的配方', '列出要买的材料', '烤第一次']) await f.put('todo', { text, goal_id: goal.item_id })
  await f.move('edit', goal.item_id, { auto: true })
  await f.next('first')
  await f.restart()
  await settle()
  assert.equal((await f.works()).filter((item) => item.arranged).length, 1)
  await f.move('edit', goal.item_id, { auto: false })
  await f.finish('找一份简单的配方')
  await settle()
  assert.equal((await f.works()).filter((item) => item.arranged).length, 1, 'switched off')
  await f.move('shelve', goal.item_id)
  await f.move('edit', goal.item_id, { auto: true })
  await settle()
  assert.equal((await f.works()).filter((item) => item.arranged).length, 1, 'set aside')
  await f.move('resume', goal.item_id)
  await f.next('goes on', (call) => Boolean(f.about(call, '列出要买的材料')))
})

test('two matters of a goal that wait stop it: no third is begun until one moves on', async (t) => {
  const f = await fixture(t)
  const goal = await f.put('goal', { text: '修好自行车' })
  for (const text of ['看看哪里坏了', '问问换链条的价钱', '找一家店']) await f.put('todo', { text, goal_id: goal.item_id })
  await f.move('edit', goal.item_id, { auto: true })
  for (const text of ['看看哪里坏了', '问问换链条的价钱']) {
    const call = await f.next(text, (one) => Boolean(f.about(one, text)))
    call.finish('要问用户', { work: { work_id: f.about(call, text)!.work_id, action: 'wait', next: '等用户发一张照片' } })
  }
  await settle()
  assert.equal(f.open().length, 0)
  assert.deepEqual((await f.board()).todos.find((todo: Any) => todo.text === '找一家店').stand, { why: 'stopped' })
})

test('whoever leads a goal lays it out, once; nothing begins before the user agrees, and one word agrees to all of it', async (t) => {
  const f = await fixture(t)
  const goal = await f.put('goal', { text: '开一个小书摊', done: ['卖出第一本'], lead_id: 'b' })
  await settle()
  assert.equal(f.calls.length, 0)
  await f.move('edit', goal.item_id, { auto: true })
  const call = await f.next('the lead')
  assert.equal(call.member, 'b')
  const mine = call.input.board.goals[0]
  assert.deepEqual([mine.this_turn, mine.so_far, mine.done], [true, [], ['卖出第一本']])
  assert.match(call.input.messages.at(-1).text, /你牵头的目标/)
  const got = call.ask([{ action: 'goal', text: '备货', parent_id: goal.item_id }, { action: 'todo', text: '选好摆摊的地方', goal_id: goal.item_id }])
  assert.match(JSON.stringify(await got), /waits_for_the_user.*waits_for_the_user/)
  ;(await f.next('its last word')).finish('分成两件，请看')
  await settle()
  assert.equal(f.open().length, 0, 'proposed only')
  let now = await f.board()
  const sub = now.goals.find((one: Any) => one.text === '备货')
  assert.equal(sub.state, 'proposed')
  await f.move('agree_all', goal.item_id)
  now = await f.board()
  assert.equal(now.goals.find((one: Any) => one.text === '备货').state, 'active')
  const work = await f.next('begun after the nod', (one) => Boolean(f.about(one, '选好摆摊的地方')))
  assert.ok(work)
  // A smaller goal agreed to without anything under it is laid out in its turn, by whoever leads.
  const lead = (one: Call) => Boolean(one.input.messages?.at(-1)?.text.includes('你牵头的目标'))
  if (work.member === 'b') work.finish('选好了，等用户看', { work: { work_id: f.about(work, '选好摆摊的地方')!.work_id, action: 'wait', next: '等用户看一眼地方' } })
  const again = await f.next('the smaller goal', lead)
  assert.equal(again.input.board.goals.find((one: Any) => one.this_turn).text, '备货')
  again.finish('先看看手上有哪些书')
  // The user turns it down: nobody is asked about it again.
  await f.move('drop', sub.item_id)
  await settle()
  assert.equal(f.calls.filter(lead).length, 2)
})

test('words of Pivoom about a goal reach the page as an event, never as a bare key', async (t) => {
  const f = await fixture(t)
  const goal = await f.put('goal', { text: '整理照片' })
  await f.put('todo', { text: '把重复的挑出来', goal_id: goal.item_id })
  await f.move('edit', goal.item_id, { auto: true })
  await f.next('call')
  const { messages } = await f.req('spaces/lobby/snapshot')
  assert.deepEqual(messages.map((one: Any) => one.system_event), ['board.arranged', 'project.arranged'])
})
