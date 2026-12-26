import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { openHost } from './host.mts'

type Seen = { work_id: string; title: string; state: string; requirements?: { id: number }[]; progress?: string | null; step?: { n: number; of: number; before: { title: string; result?: string }[] }; plan?: { steps: { title: string; result?: string }[] } }
type Call = { member: string; text: string; input: { work?: Seen[]; messages: { message_id: string; author: string; text: string; wake: string | null }[] }; done: boolean; finish(reply?: string, extra?: object): void }
type Row = { verification?: { took_part?: boolean }; checking?: {member_id:string;round:number}; check_stuck?:string; check_error?:string; result_message_id?:string; work_id: string; title: string; generation: number; state: string; owner_id: string | null; blocker: { reason: string } | null; step?: { n: number; unchecked?: boolean }; plan?: { state: string }; space_id: string }

async function until<T>(check: () => T | Promise<T>, what: string) {
  for (let i = 0; i < 500; i += 1) { const value = await check(); if (value) return value; await sleep(15) }
  return assert.fail('never came: ' + what)
}

async function fixture(t: TestContext, ids = ['a', 'b', 'c'], resumeDelay = 30) {
  const root = mkdtempSync(join(tmpdir(), 'pivoom-projects-'))
  const calls: Call[] = []
  let ahead = 0
  const factory = (binding: { member_id: string }, cb: { update(value: unknown): void }) => ({
    async load() {}, cancel() {}, async close() {},
    prompt(text: string) {
      const attempt = JSON.parse(text.split('\n').find((line) => line.startsWith('{"attempt"'))!).attempt
      return new Promise((resolve) => calls.push({ member: binding.member_id, text, done: false, input: JSON.parse(text.split('\n').at(-1)!.replace(/^用户正文 /, '')),
        finish(reply = '', extra = {}) {
          this.done = true
          cb.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: JSON.stringify({ attempt, kind: reply ? 'reply' : 'silence', reply, ...extra }) } })
          resolve({ stopReason: 'end_turn' })
        } }))
    },
  })
  const bindings = ids.map((member_id) => ({ platform: 'agy', member_id, space_id: 'lobby', display_name: member_id.toUpperCase(), domain: 'cli', purpose: 'chat', exclusive: true, binding_rev: 1, policy_rev: 1,
    session_ref: 'fake-' + member_id, cwd: root, executable: join(root, 'not-used'), expires_at: new Date(Date.now() + 600_000).toISOString() }))
  const start = () => openHost({ data_dir: root, bindings } as unknown as Parameters<typeof openHost>[0], { factory, timing: { quiet: 20, limit: 60, workInterval: 40, resumeDelay, workClock: () => Date.now() + ahead } } as unknown as Parameters<typeof openHost>[1])
  let host = await start()
  t.after(async () => { await host.close(); rmSync(root, { recursive: true, force: true, maxRetries: 3 }) })
  type Keys = { port: number; read_token: string; write_token: string; instance_id: string }
  const keys = () => (host as unknown as { keys: Keys }).keys
  const req = async (path: string, body?: object) => {
    const response = await fetch(`http://127.0.0.1:${keys().port}/api/v2/${path}`, { method: body ? 'POST' : 'GET', ...(body ? { body: JSON.stringify(body) } : {}),
      headers: { authorization: 'Bearer ' + (body ? keys().write_token : keys().read_token), 'x-pivoom-instance': keys().instance_id, 'content-type': 'application/json' } })
    const value = await response.json()
    assert.ok(response.ok, JSON.stringify(value))
    return value as Record<string, never>
  }
  const works = async () => (await req('workbench')).works as unknown as Row[]
  const work = async (title: string) => (await works()).find((one) => one.title === title)
  const next = async (member: string) => { const call = await until(() => calls.find((one) => one.member === member && !one.done), 'a turn for ' + member); return call }
  const idle = async (ms = 250) => { await sleep(ms); return calls.filter((one) => !one.done).map((one) => one.member) }
  return { calls, req, works, work, next, idle, later: (ms: number) => { ahead += ms },
    send: (body: string, who: string[], more: object = {}) => req('spaces/lobby/messages', { body, mentioned_member_ids: who, client_request_id: randomUUID(), ...more }),
    control: (one: Row, action: string, more: object = {}) => (host as unknown as { command(msg: object): Promise<unknown> }).command({ type: 'work.control', instance_id: keys().instance_id, command_id: randomUUID(), space_id: one.space_id, work_id: one.work_id, generation: one.generation, action, ...more }),
    restart: async (offline?: (db: DatabaseSync) => void) => {
      await host.close()
      calls.length = 0
      if (offline) {
        const db = new DatabaseSync(join(root, 'core.sqlite'))
        try { offline(db) } finally { db.close() }
      }
      host = await start()
    } }
}
const about = (call: Call, title: string) => call.input.work!.find((one) => one.title === title)!
const did = (one: Seen, progress = '写好了') => ({ work: { work_id: one.work_id, action: 'done', progress, items: one.requirements!.map((r) => ({ id: r.id, mark: 'do', evidence: '见草稿.md 第一节' })) } })
const judged = (one: Seen, status = 'checked') => ({ work: { work_id: one.work_id, action: 'verify', reviews: one.requirements!.map((r) => ({ id: r.id, status, checks: '对照要求逐条看', evidence: '打开了草稿.md', findings: status === 'checked' ? '三条都在' : '第二条写错了日期' })) } })
const steps = [{ title: '写规则稿', owner: 'b', done: ['三条规则都写到'] }, { title: '画示意图', owner: 'c', after: [1], check: false }]

test('one sentence from the user, then every next member is called by itself, and one answer at the end', async (t) => {
  const f = await fixture(t)
  await f.send('做一份分工规则，带一张图', ['a'])
  const plan = await f.next('a')
  assert.match(plan.text, /project\.step/)
  plan.finish('我来牵头：@B 写稿，@C 画图', { work: { title: '分工规则', action: 'progress', progress: '列好了', steps } })

  const draft = await f.next('b')
  assert.deepEqual(await f.idle(), ['b'], 'named in the text, but it is not C\'s turn yet')
  assert.match(draft.input.messages.at(-1)!.text, /轮到你做这一步/)
  assert.deepEqual([about(draft, '写规则稿').step!.n, about(draft, '写规则稿').step!.of], [1, 2])
  assert.equal((await f.work('画示意图'))!.state, 'planned')
  draft.finish('规则稿写好了，@C 接着画', did(about(draft, '写规则稿')))

  // Handed in, and a member who took no part looks at it first.
  const first = await until(() => f.calls.find((one) => !one.done), 'a reviewer')
  assert.ok(['a', 'c'].includes(first.member))
  assert.match(first.input.messages.at(-1)!.text, /请你核对/)
  assert.equal((await f.work('画示意图'))!.state, 'planned')
  first.finish('有一处不对', judged(about(first, '写规则稿'), 'issue'))
  const again = await f.next('b')
  again.finish('日期改好了', did(about(again, '写规则稿')))
  const second = await until(() => f.calls.find((one) => !one.done), 'a second look')
  second.finish('这次对了', judged(about(second, '写规则稿')))

  const drawing = await f.next('c')
  assert.equal(about(drawing, '画示意图').step!.before[0]!.result, '日期改好了')
  drawing.finish('图画好了', did(about(drawing, '画示意图'), '画好了'))
  const sum = await f.next('a')
  assert.deepEqual(await f.idle(), ['a'], 'this step asked for no check')
  assert.match(sum.input.messages.at(-1)!.text, /请汇总/)
  assert.deepEqual(about(sum, '分工规则').plan!.steps.map((s) => s.result), ['日期改好了', '图画好了'])
  sum.finish('分工规则和图都好了', did(about(sum, '分工规则'), '交付'))
  // Each had a step of it, so the whole goes to one that did not lead it, and the record says so.
  const whole = await until(() => f.calls.find((one) => !one.done), 'the whole is looked at')
  assert.notEqual(whole.member, 'a')
  whole.finish('都对得上', judged(about(whole, '分工规则')))
  const end = await until(async () => { const row = await f.work('分工规则'); return row?.state === 'verified' ? row : null }, 'verified without the user')
  assert.equal(end.verification!.took_part, true)
  assert.deepEqual(await f.idle(400), [], 'and then it is quiet')
})

test('steps that do not wait for each other run together, but one member does one at a time', async (t) => {
  const f = await fixture(t)
  await f.send('查三样东西', ['a'])
  ;(await f.next('a')).finish('分头查', { work: { title: '查三样', action: 'progress', steps: [
    { title: '查价格', owner: 'b', check: false }, { title: '查路线', owner: 'c', check: false }, { title: '查天气', owner: 'b', check: false }, { title: '改总表', owner: 'a', files: ['总表.md'] }, { title: '核总表', owner: 'c', files: ['总表.md'] }] } })
  await until(async () => (await f.idle(0)).length === 3, 'three at once')
  assert.deepEqual((await f.idle()).sort(), ['a', 'b', 'c'])
  const b = f.calls.find((one) => one.member === 'b' && !one.done)!
  b.finish('价格查到了', did(about(b, '查价格')))
  assert.ok(about(await f.next('b'), '查天气').step)
  const c = f.calls.find((one) => one.member === 'c' && !one.done)!
  c.finish('路线查到了', did(about(c, '查路线')))
  assert.deepEqual((await f.idle()).sort(), ['a', 'b'], 'the same file is still being changed by A')
})

test('a step that is not done goes on by itself, and one that stands still is put to the user once', async (t) => {
  const f = await fixture(t)
  await f.send('写长文', ['a'])
  ;(await f.next('a')).finish('列好了', { work: { title: '长文', action: 'progress', steps: [{ title: '写初稿', owner: 'b' }] } })
  const one = await f.next('b')
  one.finish('写了一半', { work: { work_id: about(one, '写初稿').work_id, action: 'progress', progress: '写了一半' } })
  const two = await f.next('b')
  assert.match(two.input.messages.at(-1)!.text, /接着做/)
  two.finish('还在写')
  assert.deepEqual(await f.idle(), [], 'no news: not at once')
  for (let i = 0; i < 2; i += 1) { f.later(10 * 60_000); (await f.next('b')).finish('还在写' + i); await f.idle() }
  f.later(10 * 60_000)
  const stuck = await until(async () => { const row = await f.work('写初稿'); return row?.state === 'blocked' ? row : null }, 'stuck')
  assert.equal(stuck.blocker!.reason, 'work.stuck.no_progress')
  const inbox = (await f.req('attention')).items as unknown as { reason: string; title?: string }[]
  assert.deepEqual(inbox.filter((item) => item.reason === 'project_stuck').map((item) => item.title), ['写初稿'])
  f.later(60 * 60_000)
  assert.deepEqual(await f.idle(), [], 'nobody is woken without end')
  await f.control((await f.work('长文'))!, 'resume')
  await f.next('b')
})

test('paused: nobody further is called until the user goes on, also across a restart', async (t) => {
  const f = await fixture(t)
  await f.send('两步', ['a'])
  ;(await f.next('a')).finish('列好了', { work: { title: '两步的事', action: 'progress', steps: [{ title: '第一步', owner: 'b', check: false }, { title: '第二步', owner: 'c', after: [1], check: false }] } })
  const one = await f.next('b')
  await f.control((await f.work('两步的事'))!, 'pause')
  one.finish('好了', did(about(one, '第一步')))
  assert.deepEqual(await f.idle(400), [])
  assert.equal((await f.work('两步的事'))!.plan!.state, 'paused')
  await f.restart()
  assert.deepEqual(await f.idle(400), [])
  await f.control((await f.work('两步的事'))!, 'resume')
  await f.next('c')
  assert.equal(f.calls.length, 1, 'only what is left, once')
})

test('waiting for the user holds only what comes after it; closing the whole ends every step', async (t) => {
  const f = await fixture(t)
  await f.send('订场地', ['a'])
  ;(await f.next('a')).finish('列好了', { work: { title: '订场地', action: 'progress', steps: [{ title: '问日期', owner: 'b' }, { title: '看场地', owner: 'c' }, { title: '下定', owner: 'b', after: [1, 2] }] } })
  const asks = await f.next('b')
  asks.finish('要哪一天？', { work: { work_id: about(asks, '问日期').work_id, action: 'wait', next: '等用户给日期' } })
  await f.next('c')
  f.later(60 * 60_000)
  assert.deepEqual(await f.idle(), ['c'])
  await f.control((await f.work('订场地'))!, 'close')
  assert.deepEqual(await f.works(), [])
})

test('a step waiting for the user goes on once the user has answered, without the member having to say so', async (t) => {
  const f = await fixture(t, ['a', 'b'])
  await f.send('订场地', ['a'])
  ;(await f.next('a')).finish('列好了', { work: { title: '订场地', action: 'progress', steps: [{ title: '问日期', owner: 'b' }, { title: '下定', owner: 'a', after: [1] }] } })
  const asks = await f.next('b')
  asks.finish('要哪一天？', { work: { work_id: about(asks, '问日期').work_id, action: 'wait', next: '等用户给日期' } })
  await until(async () => (await f.work('问日期'))?.state === 'blocked', 'waiting')
  await f.send('就周六', ['b'])
  ;(await f.next('b')).finish('好，周六')
  await until(async () => (await f.work('问日期'))?.state === 'active', 'working again')
})

test('steps that wait for each other are refused, and with nobody here to check it, it stops until the user goes on', async (t) => {
  const f = await fixture(t, ['a', 'b'])
  await f.send('绕圈', ['a'])
  ;(await f.next('a')).finish('列好了', { work: { title: '绕圈', action: 'progress', steps: [{ title: '甲步', owner: 'b', after: [2] }, { title: '乙步', owner: 'b', after: [1] }] } })
  const told = await f.next('a')
  assert.match(told.input.messages.at(-1)!.text, /步骤没收下/)
  told.finish('那就不分步了')
  assert.deepEqual(await f.idle(), [], 'said once')
  assert.deepEqual((await f.works()).map((one) => [one.title, Boolean(one.plan)]), [['绕圈', false]])

  const g = await fixture(t, ['a'])
  await g.send('一个人的两步', ['a'])
  ;(await g.next('a')).finish('列好了', { work: { title: '一个人的事', action: 'progress', steps: [{ title: '先写', owner: 'a' }, { title: '再改', owner: 'a', after: [1] }] } })
  const one = await g.next('a')
  one.finish('写好了', did(about(one, '先写')))
  const held = await until(async () => { const row = await g.work('先写'); return row?.blocker ? row : null }, 'held')
  assert.equal(held.blocker!.reason, 'work.stuck.no_checker')
  assert.deepEqual(((await g.req('attention')).items as unknown as { reason: string; title?: string }[]).map((item) => item.title), ['先写'])
  assert.deepEqual(await g.idle(400), [])
  // Going on after a pause is not saying that it needs no check.
  await g.control((await g.work('一个人的事'))!, 'pause')
  await g.control((await g.work('一个人的事'))!, 'resume')
  assert.deepEqual(await g.idle(400), [])
  await g.control((await g.work('一个人的事'))!, 'resume')
  const two = await g.next('a')
  assert.ok(about(two, '再改').step)
  assert.equal((await g.work('先写'))!.step!.unchecked, true)
})

test('the user starts a project: its lead has it at once, is asked again when no steps came, and may simply do it', async (t) => {
  const f = await fixture(t)
  await f.send('办一次读书会\n定日期\n写通知', ['a'], { plan: {} })
  const lead = await f.next('a')
  const it = about(lead, '办一次读书会')
  assert.deepEqual([it.plan!.steps, it.requirements!.length], [[], 3])
  assert.deepEqual(await f.idle(400), ['a'], 'not called a second time while it is at it')
  // Many a member says first that it takes it on, as with any other matter.
  lead.finish('', { kind: 'claim', work: { message_id: lead.input.messages.at(-1)!.message_id, title: '读书会' } })
  const on = await f.next('a')
  assert.doesNotMatch(on.text, /没有认领/)
  on.finish('我来牵头')
  const again = await f.next('a')
  assert.match(last(again), /还没有步骤/)
  again.finish('列好了', { work: { work_id: it.work_id, action: 'progress', steps: two() } })
  const one = await f.next('b')
  assert.equal(about(one, '第一步').step!.of, 2)

  const g = await fixture(t, ['a'])
  await g.send('写一句欢迎词', ['a'], { plan: {} })
  const alone = await g.next('a')
  assert.match(alone.text, /这里只有你一位/)
  alone.finish('欢迎大家', did(about(alone, '写一句欢迎词')))
  assert.deepEqual(await g.idle(400), [])
  assert.equal((await g.work('写一句欢迎词'))!.state, 'claimed')
})

test('the user lays the steps out: they start by themselves, and what does not fit together is refused whole', async (t) => {
  const f = await fixture(t)
  await assert.rejects(f.send('绕圈', ['a'], { plan: { steps: [{ title: '甲', after: [2] }, { title: '乙', after: [1] }] } }), /invalid_input/)
  await assert.rejects(f.send('没人牵头', [], { plan: {} }), /invalid_input/)
  assert.deepEqual([await f.works(), await f.idle()], [[], []], 'nothing is left of it, not even the message')
  await f.send('两步的事', ['a'], { plan: { steps: two({ external: true }) } })
  const lead = await f.next('a')
  assert.equal(about(lead, '两步的事').plan!.steps.length, 2)
  const one = await f.next('b')
  assert.equal((await f.work('第二步'))!.state, 'planned')
  one.finish('好了', did(about(one, '第一步')))
  await f.next('c')
  lead.finish('收到，按这个来')
  assert.deepEqual(await f.idle(400), ['c'])
})

const last = (call: Call) => call.input.messages.at(-1)!.text
const two = (more: object = {}) => [{ title: '第一步', owner: 'b', check: false, ...more }, { title: '第二步', owner: 'c', after: [1], check: false }]
async function under(f: Awaited<ReturnType<typeof fixture>>, laid: object[] = two()) {
  await f.send('做一件事', ['a'])
  ;(await f.next('a')).finish('列好了', { work: { title: '整件事', action: 'progress', progress: '列好了', steps: laid } })
}

test('Pivoom ends at any moment: the same step goes on, what passed is not done again, nobody is called twice', async (t) => {
  const f = await fixture(t)
  await under(f)
  await f.next('b')
  await f.restart()
  const again = await f.next('b')
  assert.match(again.text, /上一轮被打断/)
  assert.deepEqual(await f.idle(), ['b'])
  again.finish('好了', did(about(again, '第一步')))
  await sleep(5)
  await f.restart()
  const next = await f.next('c')
  assert.deepEqual([await f.idle(400), f.calls.length], [['c'], 1])
  next.finish('也好了', did(about(next, '第二步')))
  await f.next('a')
  await f.restart()
  assert.match((await f.next('a')).text, /请汇总/)
  assert.deepEqual(await f.idle(400), ['a'])
})

test('somebody else takes a step over: told how far it got, and the one before neither goes on nor counts', async (t) => {
  // Time enough to hand it over before the one who had it is taken up again.
  const f = await fixture(t, undefined, 1500)
  await under(f)
  const first = await f.next('b')
  first.finish('写了一半', { work: { work_id: about(first, '第一步').work_id, action: 'progress', progress: '写了一半，在草稿.md' } })
  await f.next('b')
  await f.restart()
  await f.control((await f.work('第一步'))!, 'assign', { owner_id: 'c' })
  const over = await f.next('c')
  assert.match(last(over), /核实做到哪了/)
  assert.equal(about(over, '第一步').progress, '写了一半，在草稿.md')
  assert.deepEqual(await f.idle(2000), ['c'], 'B is not taken up again')

  // The one before is still at it: it ends first, and its report on the old version is not taken.
  const g = await fixture(t)
  await under(g)
  const slow = await g.next('b')
  await g.control((await g.work('第一步'))!, 'assign', { owner_id: 'c' })
  assert.deepEqual(await g.idle(), ['b'], 'two are never at one step')
  slow.finish('我做完了', did(about(slow, '第一步')))
  const takes = await g.next('c')
  assert.match(last(takes), /核实做到哪了/)
  assert.equal((await g.work('第一步'))!.state, 'active')
})

test('a change to a step voids what it handed in, and only what was built on it is looked at again', async (t) => {
  const f = await fixture(t)
  await under(f, [...two(), { title: '不相干', owner: 'a', check: false }])
  const one = await f.next('b'), side = await f.next('a')
  one.finish('第一版', did(about(one, '第一步')))
  side.finish('旁边的好了', did(about(side, '不相干')))
  const second = await f.next('c')
  second.finish('照第一版做的', did(about(second, '第二步')))
  const sum = await f.next('a')
  sum.finish('都好了', did(about(sum, '整件事')))
  await until(async () => (await f.work('整件事'))!.state === 'claimed', 'handed in')
  const late = await f.next('b')

  await f.control((await f.work('第一步'))!, 'add_item', { text: '日期改到周五' })
  late.finish('核过了', judged(about(late, '整件事')))
  const redo = await f.next('b')
  assert.match(last(redo), /要求改了/)
  assert.deepEqual([(await f.work('整件事'))!.state, (await f.work('第二步'))!.state, (await f.work('不相干'))!.state], ['active', 'planned', 'claimed'])
  redo.finish('第二版', did(about(redo, '第一步')))
  const look = await f.next('c')
  assert.match(last(look), /前面的步骤改过了/)
  assert.equal(about(look, '第二步').step!.before[0]!.result, '第二版')
  look.finish('跟着改了', did(about(look, '第二步')))
  assert.match(last(await f.next('a')), /请汇总/)
})

test('the user adds to the whole: its owner has the right step done over, or hands it to somebody else', async (t) => {
  const f = await fixture(t)
  await under(f)
  const one = await f.next('b')
  one.finish('第一版', did(about(one, '第一步')))
  await f.next('c')
  await f.control((await f.work('整件事'))!, 'add_item', { text: '标题要短' })
  const asked = await f.next('a')
  assert.match(last(asked), /用户给整件事加了要求/)
  asked.finish('让第一步改标题，换我来', { work: { work_id: about(asked, '整件事').work_id, action: 'progress', redo: [{ step: 1, text: '标题不超过十个字', owner: 'a' }] } })
  const mine = await f.next('a')
  assert.match(last(mine), /核实做到哪了/)
  assert.equal(about(mine, '第一步').requirements!.length, 2)
  assert.equal((await f.work('第二步'))!.state, 'planned')
  assert.deepEqual((await f.idle()).sort(), ['a', 'c'], 'C ends its turn first; what it says then is on the old version')
})

test('a step that sends or pays is not taken up again by itself: the user decides', async (t) => {
  const f = await fixture(t)
  await under(f, two({ external: true }))
  await f.next('b')
  await f.restart()
  const stuck = await until(async () => { const row = await f.work('第一步'); return row?.state === 'blocked' ? row : null }, 'held')
  assert.equal(stuck.blocker!.reason, 'work.stuck.unsure')
  assert.deepEqual(await f.idle(400), [])
  const inbox = (await f.req('attention')).items as unknown as { kind: string; reason: string }[]
  assert.deepEqual(inbox.map((item) => item.kind), ['decision'], 'said once, where the user can act on it')
  // Going on with the whole, held or not, says nothing about that one step.
  await f.control((await f.work('整件事'))!, 'pause')
  for (let n = 0; n < 2; n += 1) {
    await f.control((await f.work('整件事'))!, 'resume')
    assert.deepEqual(await f.idle(400), [])
    assert.equal((await f.work('第一步'))!.blocker!.reason, 'work.stuck.unsure')
  }
  await f.control((await f.work('第一步'))!, 'resume')
  assert.match(last(await f.next('b')), /先用 wait 问用户/)
})

test('what may have gone out stays before the user, whatever is asked of the step or whoever has it by then', async (t) => {
  for (const change of [['add_item', { text: '改到周五' }], ['assign', { owner_id: 'c' }]] as [string, object][]) {
    const f = await fixture(t)
    await under(f, two({ external: true }))
    await f.next('b')
    await f.restart()
    const held = () => until(async () => { const row = await f.work('第一步'); return row?.blocker?.reason === 'work.stuck.unsure' ? row : null }, 'held after ' + change[0])
    await f.control(await held(), change[0], change[1])
    await held()
    assert.deepEqual(await f.idle(400), [], change[0])
    await f.restart()
    await held()
    assert.deepEqual(await f.idle(400), [], 'nor after another restart')
    await f.control((await f.work('第一步'))!, 'resume')
    assert.match(last(await f.next(change[0] === 'assign' ? 'c' : 'b')), /先用 wait 问用户/)
  }
})

test('a step is changed while the whole is being summed up: what comes back from that is not taken', async (t) => {
  const f = await fixture(t)
  await under(f)
  const one = await f.next('b')
  one.finish('第一版', did(about(one, '第一步')))
  const second = await f.next('c')
  second.finish('照第一版做的', did(about(second, '第二步')))
  const old = await f.next('a')
  await f.control((await f.work('第一步'))!, 'add_item', { text: '日期改到周五' })
  const redo = await f.next('b')
  redo.finish('第二版', did(about(redo, '第一步')))
  const look = await f.next('c')
  look.finish('跟着改了', did(about(look, '第二步')))
  assert.deepEqual(await f.idle(), ['a'])
  old.finish('照第一版汇总的', did(about(old, '整件事')))
  const sum = await until(() => f.calls.find((call) => call !== old && call.member === 'a' && !call.done), 'summed up again')
  assert.match(last(sum), /请汇总/)
  assert.deepEqual(about(sum, '整件事').plan!.steps.map((s) => s.result), ['第二版', '跟着改了'])
  assert.equal((await f.work('整件事'))!.state, 'active')
  sum.finish('照第二版汇总的', did(about(sum, '整件事')))
  await until(async () => (await f.work('整件事'))!.state === 'claimed', 'handed in')
})

test('broken off again and again: it stops, says so, and goes on when the user says so', async (t) => {
  const f = await fixture(t)
  await under(f)
  await f.next('b')
  for (let i = 0; i < 2; i += 1) { await f.restart(); await f.next('b') }
  await f.restart()
  const stuck = await until(async () => { const row = await f.work('第一步'); return row?.state === 'blocked' ? row : null }, 'stopped')
  assert.equal(stuck.blocker!.reason, 'work.stuck.interrupted')
  assert.deepEqual(await f.idle(), [])
  await f.control((await f.work('整件事'))!, 'resume')
  assert.match(last(await f.next('b')), /核实做到哪了/)
})

test('a step that waits for the user is put before the user, who can say it is done', async (t) => {
  const f = await fixture(t)
  await under(f)
  const listed = async () => ((await f.req('attention')).items as unknown as { reason: string; kind: string; item_id: string; title?: string; next?: string; generation?: number }[]).filter((item) => ['project_waiting', 'question'].includes(item.kind === 'question' ? 'question' : item.reason))
  assert.deepEqual(await listed(), [])
  const one = await f.next('b')
  one.finish('要先重启一次', { work: { work_id: about(one, '第一步').work_id, action: 'wait', next: '等用户重启电脑' } })
  assert.deepEqual(await f.idle(), [])
  const row = (await f.work('第一步'))!
  assert.deepEqual((await listed()).map((item) => [item.item_id, item.title, item.next, item.generation]), [[row.work_id, '第一步', '等用户重启电脑', row.generation]])
  await f.control(row, 'resume')
  const again = await f.next('b')
  assert.match(last(again), /用户说办好了/)
  assert.deepEqual(await listed(), [], 'nothing is asked of the user any more')

  // A question that came with it already stands there, and there it can be answered.
  again.finish('还差一句话', { ask: { kind: 'question', question: '重启后看到什么？' }, work: { work_id: about(again, '第一步').work_id, action: 'wait', next: '等用户说看到什么' } })
  assert.deepEqual(await f.idle(), [])
  assert.deepEqual((await listed()).map((item) => item.kind), ['question'])
})

test('the user answers what a step waited for, and it goes on even if the member says nothing about it', async (t) => {
  const f = await fixture(t)
  await under(f)
  const one = await f.next('b')
  one.finish('要哪天？', { work: { work_id: about(one, '第一步').work_id, action: 'wait', next: '等用户给日期' } })
  assert.deepEqual(await f.idle(), [])
  await f.send('周五', ['b'])
  ;(await f.next('b')).finish('好，周五')
  assert.match(last(await f.next('b')), /接着做/)
})

test('final review: ordinary delivery, malformed receipt, return, correction and verification', async t=>{
  const f=await fixture(t,['a','b'])
  await f.send('生成一份周报',['a'])
  const first=await f.next('a')
  first.finish('第一版',{work:{title:'每周汇总',action:'done',items:[{id:1,mark:'do',evidence:'周报第一版'}]}})
  const check=await f.next('b')
  const one=about(check,'每周汇总')
  assert.equal((await f.work('每周汇总'))?.checking?.round,1)
  check.finish('格式错了',{work:[judged(one).work]})
  const retry=await f.next('b')
  assert.equal((await f.work('每周汇总'))?.check_error,'multiple')
  retry.finish('日期错了',judged(about(retry,'每周汇总'),'issue'))
  const redo=await f.next('a')
  redo.finish('修正日期',did(about(redo,'每周汇总')))
  const second=await f.next('b')
  assert.equal((await f.work('每周汇总'))?.checking?.round,2)
  second.finish('逐条核完',judged(about(second,'每周汇总')))
  await until(async()=> (await f.work('每周汇总'))?.state==='verified','verified')
  assert.deepEqual(await f.idle(),[])
})

test('final review: when all are down as helpers somebody other than the owner checks, by itself',async t=>{
  const f=await fixture(t,['a','b','c'])
  await f.send('整理报表',['a'])
  ;(await f.next('a')).finish('先问一句，表头用哪版？',{mentioned_member_ids:['b','c'],work:{title:'月报整理',action:'progress',progress:'在做'}})
  for(const who of ['b','c']){
    const call=await f.next(who)
    call.finish('用新版',{work:{work_id:about(call,'月报整理').work_id,action:'help'}})
  }
  await f.send('接着做',['a'])
  const go=await f.next('a')
  const item=(await f.work('月报整理'))!
  go.finish('完成',{work:{work_id:item.work_id,action:'done',items:[{id:1,mark:'do',evidence:'月报第一行'}]}})
  const check=await until(()=>f.calls.find(one=>!one.done),'a checker')
  assert.notEqual(check.member,'a')
  assert.equal((await f.work('月报整理'))?.check_stuck,undefined)
  check.finish('核完了',judged(about(check,'月报整理')))
  const end=await until(async()=>{const r=await f.work('月报整理');return r?.state==='verified'?r:null},'verified')
  assert.equal(end.verification!.took_part,true)
  assert.deepEqual(await f.idle(),[])
})

test('final review: the project lead and producers cannot review the summary',async t=>{
  const f=await fixture(t,['a','b','c'])
  await under(f,[{title:'生成表格',owner:'b',check:false}])
  const draft=await f.next('b')
  draft.finish('表格',did(about(draft,'生成表格')))
  const sum=await f.next('a')
  sum.finish('整件交付',did(about(sum,'整件事')))
  const check=await f.next('c')
  assert.deepEqual(await f.idle(),['c'])
  check.finish('核过',judged(about(check,'整件事')))
  const end=await until(async()=>{const r=await f.work('整件事');return r?.state==='verified'?r:null},'summary verified')
  assert.equal(end.verification!.took_part,false)
})

test('final review: manual retry binds the delivery, rejects a stale card and cannot double dispatch',async t=>{
  const f=await fixture(t,['a','b'])
  await f.send('整理报表',['a'])
  const first=await f.next('a')
  first.finish('完成',{work:{title:'月报整理',action:'done',items:[{id:1,mark:'do',evidence:'月报原件第一行'}]}})
  const check=await f.next('b')
  check.finish('不能判断',judged(about(check,'月报整理'),'unable'))
  const row=await until(async()=>{
    const r=await f.work('月报整理')
    return r?.check_stuck==='no_checker'?r:null
  },'no checker')
  const request={member_id:'b',result_message_id:row.result_message_id}
  await assert.rejects(f.control(row,'check',{...request,result_message_id:'obsolete'}))
  await assert.rejects(f.control(row,'check',{...request,member_id:'a'}))
  await f.control(row,'check',request)
  await assert.rejects(f.control(row,'check',request))
  const retry=await f.next('b')
  retry.finish('核完了',judged(about(retry,'月报整理')))
  await until(async()=> (await f.work('月报整理'))?.state==='verified','verified')
  assert.deepEqual(await f.idle(),[])
})

test('final review: no independent member never counts as approval and the operator can close it',async t=>{
  const f=await fixture(t,['a'])
  await f.send('清点文档',['a'])
  const first=await f.next('a')
  first.finish('已清点',{work:{title:'清点文档',action:'done',items:[{id:1,mark:'do',evidence:'文件清单第一版'}]}})
  const row=await until(async()=>f.work('清点文档'),'solo delivery')
  assert.equal(row.check_stuck,'no_checker')
  assert.equal(row.state,'claimed')
  const asks=async()=>((await f.req('attention')).items as unknown as {reason:string;title?:string;stuck?:string}[]).filter(item=>item.reason==='check_stuck').map(item=>[item.title,item.stuck])
  await until(async()=>(await asks()).length===1,'put before the user')
  assert.deepEqual(await asks(),[['清点文档','no_checker']])
  await f.control(row,'close')
  assert.deepEqual(await asks(),[])
  assert.deepEqual(await f.idle(),[])
})

test('final review: two substantive returns stop, no third automatic correction',async t=>{
  const f=await fixture(t,['a','b'])
  await f.send('周报核对',['a'])
  const first=await f.next('a')
  first.finish('交稿',{work:{title:'周报核对',action:'done',items:[{id:1,mark:'do',evidence:'文件清单第一版'}]}})
  for(let i=0;i<2;i++){
    const check=await f.next('b')
    check.finish('日期错了',judged(about(check,'周报核对'),'issue'))
    if(!i){
      const redo=await f.next('a')
      redo.finish('改过',did(about(redo,'周报核对')))
    }
  }
  await until(async()=> (await f.work('周报核对'))?.check_stuck==='rounds','round limit')
  assert.ok(((await f.req('attention')).items as unknown as {reason:string;stuck?:string}[]).some(item=>item.reason==='check_stuck'&&item.stuck==='rounds'),'the user is told')
  await f.send('「周报核对」请接着做',['a'])
  const again=await f.next('a')
  again.finish('按意见重写',did(about(again,'周报核对')))
  const last=await f.next('b')
  assert.equal((await f.work('周报核对'))?.check_stuck,undefined)
  last.finish('这次对了',judged(about(last,'周报核对')))
  await until(async()=>(await f.work('周报核对'))?.state==='verified','checked after the user stepped in')
  assert.deepEqual(await f.idle(),[])
})

test('final review: whoever only talked about it in a discussion can still check it',async t=>{
  const f=await fixture(t,['a','b'])
  await f.send('这处怎么改，讨论一下',['a','b'])
  const [one,two]=[await f.next('a'),await f.next('b')]
  one.finish('',{kind:'claim',work:{title:'改这一处'}})
  const taken=await f.next('a')
  taken.finish('我来改',{discuss:true,work:{work_id:(taken.input as unknown as {claimed:{work_id:string}}).claimed.work_id,action:'progress',progress:'开始改'}})
  two.finish('先看原因',{discuss:true})
  const heard=await f.next('b')
  assert.ok(about(heard,'改这一处'),'it was told of the matter')
  heard.finish('我同意这样改')
  const mine=await f.next('a')
  mine.finish('改好了',did(about(mine,'改这一处')))
  await until(async()=>(await f.work('改这一处'))?.state==='claimed','handed in')
  assert.ok(!((await f.work('改这一处')) as unknown as {participants:{member_id:string}[]}).participants.some(p=>p.member_id==='b'),'talking is not taking part')
  await until(async()=>(await f.work('改这一处'))?.checking?.member_id==='b','b is asked to check it')
})

async function pendingReport(t: TestContext) {
  const f = await fixture(t, ['a', 'b'])
  await f.send('写一份日报', ['a'])
  const owner = await f.next('a')
  owner.finish('第一版', { work: { title: '日报', action: 'done', items: [{ id: 1, mark: 'do', evidence: '第一版正文' }] } })
  const check = await f.next('b')
  const row = (await f.work('日报'))!
  assert.ok(row.result_message_id)
  return { f, check, row }
}

test('final review: restart resumes only the checker once, verified delivery stays quiet', async t => {
  const { f, row } = await pendingReport(t)
  await f.restart()
  const resumed = await f.next('b')
  assert.deepEqual(await f.idle(), ['b'])
  assert.equal(f.calls.length, 1)
  assert.equal((await f.work('日报'))?.result_message_id, row.result_message_id)
  resumed.finish('核过', judged(about(resumed, '日报')))
  await until(async () => (await f.work('日报'))?.state === 'verified', 'resumed review')
  await f.restart()
  assert.deepEqual(await f.idle(), [])
  assert.equal((await f.work('日报'))?.state, 'verified')
})

test('final review: adding a requirement invalidates a running check and its old card', async t => {
  const { f, check, row } = await pendingReport(t)
  await f.control(row, 'add_item', { text: '注明日期' })
  assert.deepEqual(await f.idle(), ['b'])
  const changed = (await f.work('日报'))!
  assert.equal(changed.state, 'active')
  assert.ok(!changed.result_message_id && !changed.checking)
  await f.send('请重新交付日报', ['a'])
  const owner = await f.next('a')
  owner.finish('第二版', did(about(owner, '日报')))
  await until(async () => {
    const submitted = await f.work('日报')
    return submitted?.state === 'claimed' && submitted.result_message_id !== row.result_message_id
  }, 'second delivery before the first review returns')
  check.finish('旧版核过', judged(about(check, '日报')))
  const current = await f.next('b')
  assert.equal((await f.work('日报'))?.state, 'claimed')
  assert.equal(about(current, '日报').requirements?.length, 2)
  const revised = (await f.work('日报'))!
  assert.notEqual(revised.result_message_id, row.result_message_id)
  await assert.rejects(f.control(row, 'check', { member_id: 'b', result_message_id: row.result_message_id }))
  current.finish('新版核过', judged(about(current, '日报')))
  await until(async () => (await f.work('日报'))?.state === 'verified', 'new version')
})

test('final review: legacy delivery with only chat evidence stays unverified across restarts', async t => {
  const { f, check, row } = await pendingReport(t)
  check.finish('核对通过', judged(about(check, '日报'), 'unable'))
  await until(async () => (await f.work('日报'))?.check_stuck === 'no_checker', 'review stopped')
  await f.restart(db => {
    const result = db.prepare("UPDATE work_items SET doc=json_remove(doc,'$.reviewTrack','$.autoReview','$.check_stuck','$.check_error','$.review','$.checklist.items[0].review') WHERE work_id=?").run(row.work_id)
    assert.equal(result.changes, 1)
  })
  for (let i = 0; i < 2; i++) {
    if (i) await f.restart()
    assert.deepEqual(await f.idle(), [])
    const old = (await f.work('日报'))!
    assert.equal(old.state, 'claimed')
    assert.equal(old.result_message_id, row.result_message_id)
    assert.ok(!old.checking)
  }
})
