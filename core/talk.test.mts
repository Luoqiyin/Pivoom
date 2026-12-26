import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import type { Snapshot } from '../shared/core.mts'
import { openHost } from './host.mts'

type Call = { member: string; text: string; input: { discussion?: { phase: string; question?: string }; messages: { author: string; text: string; wake: string | null; mode: string }[] }; done: boolean; finish(reply?: string, mentions?: string[], extra?: object): void }
type Factory = (binding: { member_id: string }, cb: { update(value: unknown): void }) => unknown

async function until<T>(check: () => T | Promise<T>, what: string) {
  for (let i = 0; i < 600; i += 1) { const value = await check(); if (value) return value; await sleep(15) }
  return assert.fail('never came: ' + what)
}

async function fixture(t: TestContext, ids = ['a', 'b', 'c']) {
  const root = mkdtempSync(join(tmpdir(), 'pivoom-talk-'))
  const calls: Call[] = []
  const factory: Factory = (binding, cb) => ({
    async load() {}, cancel() {}, async close() {},
    prompt(text: string) {
      const attempt = JSON.parse(text.split('\n').find((line) => line.startsWith('{"attempt"'))!).attempt
      return new Promise((resolve) => calls.push({ member: binding.member_id, text, done: false, input: JSON.parse(text.split('\n').at(-1)!.replace(/^用户正文 /, '')),
        finish(reply = '', mentions = [], extra = {}) {
          this.done = true
          cb.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: JSON.stringify({ attempt, kind: reply ? 'reply' : 'silence', reply, mentioned_member_ids: mentions, ...extra }) } })
          resolve({ stopReason: 'end_turn' })
        } }))
    },
  })
  const bindings = ids.map((member_id) => ({ platform: 'agy', member_id, space_id: 'lobby', display_name: member_id.toUpperCase(), domain: 'cli', purpose: 'chat', exclusive: true, binding_rev: 1, policy_rev: 1,
    session_ref: 'fake-' + member_id, cwd: root, executable: join(root, 'not-used'), expires_at: new Date(Date.now() + 600_000).toISOString() }))
  const host = await openHost({ data_dir: root, bindings } as unknown as Parameters<typeof openHost>[0], { factory, timing: { quiet: 40, limit: 100 } } as unknown as Parameters<typeof openHost>[1])
  t.after(async () => { await host.close(); rmSync(root, { recursive: true, force: true, maxRetries: 3 }) })
  const req = async (path: string, body?: object) => {
    const { keys } = host as unknown as { keys: { port: number; read_token: string; write_token: string; instance_id: string } }
    const response = await fetch(`http://127.0.0.1:${keys.port}/api/v2/spaces/lobby/${path}`, { method: body ? 'POST' : 'GET', ...(body ? { body: JSON.stringify(body) } : {}),
      headers: { authorization: 'Bearer ' + (body ? keys.write_token : keys.read_token), 'x-pivoom-instance': keys.instance_id, 'content-type': 'application/json' } })
    const value = await response.json() as Record<string, unknown>
    assert.ok(response.ok, JSON.stringify(value))
    return value
  }
  const snapshot = async () => await req('snapshot') as unknown as Snapshot
  const said = async (body: string) => (await snapshot()).messages.find((one) => one.body === body)
  /** The turns still open, by member, once there are as many as expected. */
  const open = async (...who: string[]) => {
    await until(() => who.every((id) => calls.some((call) => call.member === id && !call.done)), 'turns for ' + who)
    await sleep(150)
    const now = calls.filter((call) => !call.done)
    assert.deepEqual(now.map((call) => call.member).sort(), who)
    return Object.fromEntries(now.map((call) => [call.member, call])) as Record<string, Call>
  }
  return { calls, req, snapshot, said, open, send: (body: string, mentioned_member_ids: string[] = []) => req('messages', { body, mentioned_member_ids, client_request_id: randomUUID() }) }
}

test('members answer alone, then each other, then only those named, and one writes the conclusion', async (t) => {
  const f = await fixture(t)
  await f.send('选哪个好，讨论一下', ['a', 'b', 'c'])
  const one = await f.open('a', 'b', 'c')
  assert.equal(one.a!.input.discussion?.phase, 'ask')
  assert.match(one.a!.text, /"discuss":true/)
  const long = '我选甲。' + '理由很长，'.repeat(60) + '说完了'
  one.a!.finish(long, ['b'], { discuss: true })
  await until(() => f.said(long), 'first answer')
  one.b!.finish('我选乙，因为更便宜')
  await until(() => f.said('我选乙，因为更便宜'), 'second answer')
  await sleep(200)
  assert.equal(f.calls.length, 3, 'nobody is woken before everyone has spoken, not even by name')
  assert.deepEqual((await f.snapshot()).discussion, { message_id: (await f.said('选哪个好，讨论一下'))!.message_id, phase: 'talking', round: 1, members: ['a', 'b', 'c'], waiting: ['c'], closer: null })
  one.c!.finish('都行')

  const two = await f.open('a', 'b', 'c')
  assert.equal(two.b!.input.discussion?.phase, 'respond')
  assert.equal(two.b!.input.discussion?.question, '选哪个好，讨论一下')
  assert.ok(two.b!.input.messages.some((message) => message.text === long), 'read in full, not as one line')
  assert.deepEqual(two.b!.input.messages.map((message) => message.author).sort(), ['A', 'C'], 'not its own words again')
  two.b!.finish('我不同意A，因为甲要贵一倍', ['a'])
  two.a!.finish(); two.c!.finish()

  const three = await f.open('a')
  assert.deepEqual(three.a!.input.messages.filter((message) => message.wake).map((message) => message.text), ['我不同意A，因为甲要贵一倍'])
  three.a!.finish('有道理，我改选乙')

  const [closer] = Object.values(await until(async () => f.calls.filter((call) => !call.done).length === 1 && f.calls.filter((call) => !call.done), 'closer'))
  assert.equal(closer!.input.discussion?.phase, 'close')
  assert.match(closer!.text, /唯一的结论/)
  assert.equal((await f.snapshot()).discussion?.phase, 'closing')
  closer!.finish('结论：选乙，@A @B 都同意')
  await until(async () => (await f.said('结论：选乙，@A @B 都同意'))?.conclusion, 'conclusion')
  await sleep(250)
  const end = await f.snapshot()
  assert.equal(end.discussion, null)
  assert.equal(end.messages.filter((message) => message.conclusion).length, 1)
  assert.equal(f.calls.filter((call) => !call.done).length, 0, 'names in the text of a conclusion wake nobody')
})

test('several asked at once, none of whom calls it a discussion, answer once and that is all', async (t) => {
  const f = await fixture(t)
  await f.send('都在吗', ['a', 'b', 'c'])
  const one = await f.open('a', 'b', 'c')
  for (const id of ['a', 'b', 'c']) one[id]!.finish('在 ' + id)
  await until(() => f.said('在 c'), 'answers')
  await sleep(300)
  assert.equal(f.calls.length, 3)
  assert.equal((await f.snapshot()).discussion, null)
  await f.send('你来', ['a'])
  assert.equal((await f.open('a')).a!.input.discussion, undefined, 'one alone is never asked to discuss')
})

test('nobody with anything new to add: straight to the conclusion, asked of another when the first says nothing', async (t) => {
  const f = await fixture(t, ['a', 'b'])
  await f.send('讨论一下', ['a', 'b'])
  const one = await f.open('a', 'b')
  one.a!.finish('同意', [], { discuss: true }); one.b!.finish('也同意', [], { discuss: true })
  const two = await f.open('a', 'b')
  two.a!.finish(); two.b!.finish()
  const first = await until(() => f.calls.find((call) => !call.done), 'closer')
  first.finish()
  const second = await until(() => f.calls.find((call) => !call.done), 'another closer')
  assert.notEqual(second.member, first.member)
  second.finish('结论：都同意')
  await until(async () => (await f.said('结论：都同意'))?.conclusion, 'conclusion')
})

test('what the user says meanwhile reaches everyone in the next round, and stopping wakes nobody else', async (t) => {
  const f = await fixture(t)
  await f.send('讨论一下', ['a', 'b', 'c'])
  const one = await f.open('a', 'b', 'c')
  one.a!.finish('一', [], { discuss: true })
  await until(() => f.said('一'), 'first answer')
  await f.send('预算只有一半')
  await sleep(250)
  assert.equal(f.calls.length, 3, 'it waits for the round to end')
  one.b!.finish('二'); one.c!.finish('三')
  const two = await f.open('a', 'b', 'c')
  for (const id of ['a', 'b', 'c']) assert.ok(two[id]!.input.messages.some((message) => message.text === '预算只有一半' && message.wake === 'talk'))
  two.a!.finish('按一半算，还是一', ['b'])
  await until(() => f.said('按一半算，还是一'), 'second round')
  assert.deepEqual(await f.req('discussion/stop', {}), { stopped: true })
  two.b!.finish('好', ['a']); two.c!.finish()
  await until(() => f.said('好'), 'the last one finishes')
  await sleep(300)
  assert.equal((await f.snapshot()).discussion, null)
  assert.equal((await f.snapshot()).messages.filter((message) => message.conclusion).length, 0)
  assert.deepEqual(await f.req('discussion/stop', {}), { stopped: false })
})

test('one who starts late does not read the others first, and nobody asked by name can still end in a talk', async (t) => {
  const f = await fixture(t)
  await f.send('先忙着', ['b'])
  const busy = await f.open('b')
  await f.send('讨论一下', ['a', 'b'])
  const one = await f.open('a', 'b')
  one.a!.finish('我选一', [], { discuss: true })
  await until(() => f.said('我选一'), 'first answer')
  busy.b!.finish('忙完了')
  const late = await f.open('b')
  assert.equal(late.b!.input.messages.some((message) => message.text === '我选一'), false)
  late.b!.finish('我选二')
  const two = await f.open('a', 'b')
  assert.ok(two.b!.input.messages.some((message) => message.text === '我选一' && message.wake === 'talk'), 'it is there in the next round')
  two.a!.finish(); two.b!.finish()
  ;(await until(() => f.calls.find((call) => !call.done), 'closer')).finish('结论：一')
  await until(async () => (await f.said('结论：一'))?.conclusion, 'conclusion')

  await f.send('没点名，也讨论一下')
  const first = await until(() => f.calls.find((call) => !call.done), 'first look')
  assert.equal(first.input.discussion?.phase, 'ask')
  first.finish('我先说', [], { discuss: true })
  // The others are let in then; one whose draft another answer overtook is asked once more before it goes out.
  await until(() => {
    for (const call of f.calls) if (!call.done && call.input.discussion?.phase !== 'respond') call.finish(call.member + ' 接着说')
    return f.calls.filter((call) => !call.done).length === 3
  }, 'everyone hears everyone')
})

test('what was settled gets started: whoever the conclusion names is called, and so is whoever a late answer names', async (t) => {
  const f = await fixture(t)
  await f.send('怎么分工', ['a', 'b', 'c'])
  const one = await f.open('a', 'b', 'c')
  one.a!.finish('先查再写', [], { discuss: true })
  one.b!.finish('我来写')
  one.c!.finish('我来查')
  const two = await f.open('a', 'b', 'c')
  for (const id of ['a', 'b', 'c']) two[id]!.finish()
  const closer = await until(() => f.calls.find((call) => !call.done && call.input.discussion?.phase === 'close'), 'the conclusion')
  const [next, other] = ['a', 'b', 'c'].filter((id) => id !== closer.member)
  closer.finish('先查再写，@' + other!.toUpperCase() + ' 也在场', [next!])
  const started = await f.open(next!)
  assert.equal(started[next!]!.input.messages.at(-1)!.wake, 'mention')
  assert.equal(started[next!]!.input.discussion, undefined)
  await until(async () => !(await f.snapshot()).discussion, 'over')
})
