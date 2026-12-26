import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { openHost } from './host.mts'
import { WorkBuddyHost, answerIn } from './workbuddy-host.mts'
import { workBuddyHost } from './workbuddy.mts'

type Any = Record<string, any>
const BASH = ['C:\\Program Files\\Git\\bin\\bash.exe', 'D:\\Git\\bin\\bash.exe', '/bin/bash'].find(existsSync)
const skip = BASH ? false : 'no bash here'

async function until<T>(check: () => T | Promise<T>, what: string, ms = 12_000) {
  for (const end = Date.now() + ms; Date.now() < end;) { const value = await check(); if (value) return value; await sleep(25) }
  return assert.fail('never came: ' + what)
}

/** Stands in for the program: a conversation that ends its turn, runs the hook in the real shell and goes on with what that says. */
class FakeWorkBuddy {
  heard: string[] = []
  model = 'model-one'
  silent = false
  reply = (_text: string): string => 'ok'
  readonly transcript: string
  child: ChildProcess | null = null
  command: () => string
  cwd: string
  session: string
  constructor(dir: string, command: () => string, cwd: string, session: string = randomUUID()) {
    this.command = command; this.cwd = cwd; this.session = session
    this.transcript = join(dir, session + '.jsonl')
    writeFileSync(this.transcript, '')
  }
  #write(row: Any) { appendFileSync(this.transcript, JSON.stringify({ type: 'message', sessionId: this.session, ...row }) + '\n') }
  user(text: string) { this.#write({ role: 'user', content: [{ type: 'input_text', text }] }) }
  assistant(text: string) { this.#write({ role: 'assistant', content: [{ type: 'output_text', text }], providerData: { model: this.model, usage: { inputTokens: 100, outputTokens: 5, totalTokens: 105 } } }) }
  end(again = false) {
    const child = this.child = spawn(BASH!, ['-c', this.command()], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
    let out = '', err = ''
    child.stdout!.on('data', (part) => { out += part })
    child.stderr!.on('data', (part) => { err += part })
    child.stdin!.end(JSON.stringify({ session_id: this.session, cwd: this.cwd, transcript_path: this.transcript, hook_event_name: 'Stop', stop_hook_active: again }))
    child.on('close', () => {
      assert.equal(err, '')
      if (this.child !== child) return
      this.child = null
      if (!out) return
      const said = JSON.parse(out) as { decision: string; reason: string }
      assert.equal(said.decision, 'block')
      this.heard.push(said.reason)
      this.user('Stop hook feedback:\n[hook]: ' + said.reason)
      if (this.silent) return
      setTimeout(() => { this.assistant(this.reply(said.reason)); this.end(true) }, 30)
    })
  }
  close() { this.child?.stdin?.destroy(); this.child?.kill(); this.child = null }
}

function box(t: TestContext, settings: Any | null = { theme: 'dark', hooks: { Stop: [{ hooks: [{ type: 'command', command: 'theirs' }] }] } }, limits = {}) {
  const dir = mkdtempSync(join(tmpdir(), "pivoom wb'-"))
  mkdirSync(join(dir, 'app'))
  const file = join(dir, 'app', 'settings.json')
  if (settings) writeFileSync(file, JSON.stringify(settings))
  const make = () => new WorkBuddyHost({ root: join(dir, 'box'), folder: join(dir, 'work'), settings: file, chain: async (pid) => ({ shells: [pid], app: [process.pid] }), every: 30, limits: { start: 1500, ...limits } })
  const host = make(), all: FakeWorkBuddy[] = []
  const closing: (() => Promise<void>)[] = []
  t.after(async () => { for (const close of closing) await close(); host.stop(true); for (const one of all) one.close(); await sleep(700); rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }) })
  return { dir, file, host, make, closing, talk: (cwd = host.folder, h = host) => { const one = new FakeWorkBuddy(dir, () => h.command, cwd); all.push(one); return one } }
}

test('the entry in the settings comes and goes alone, and settings nobody can read stay as they are', (t) => {
  const { host, file } = box(t), before = readFileSync(file)
  assert.equal(host.install(), 'installed')
  assert.equal(host.install(), 'ready')
  const now = JSON.parse(readFileSync(file, 'utf8'))
  assert.equal(now.hooks.Stop.length, 2)
  assert.equal(now.hooks.Stop[0].hooks[0].command, 'theirs')
  assert.equal(host.uninstall(), true)
  assert.deepEqual(readFileSync(file), before, 'untouched since: the very bytes return')
  host.install()
  const changed = JSON.parse(readFileSync(file, 'utf8')); changed.theme = 'light'
  writeFileSync(file, JSON.stringify(changed))
  host.uninstall()
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { theme: 'light', hooks: { Stop: [{ hooks: [{ type: 'command', command: 'theirs' }] }] } })
  for (const text of ['{ broken', '[]', '{"hooks":{"Stop":{}}}']) {
    writeFileSync(file, text)
    assert.equal(host.install(), 'unreadable')
    assert.equal(readFileSync(file, 'utf8'), text)
  }
  rmSync(join(file, '..'), { recursive: true })
  assert.equal(host.install(), 'absent')
})

test('a waiting conversation gets each message once, in order, and its answer comes back', { skip }, async (t) => {
  const { host, talk } = box(t)
  host.install(); host.start()
  const other = talk(join(host.folder, '..')), one = talk()
  other.end(); one.assistant('hello'); one.end()
  await until(() => host.waiting().length, 'waits')
  await until(() => !other.child, 'a conversation in another folder is let go at once')
  assert.deepEqual(host.waiting(), [one.session])
  one.reply = (text) => 'heard ' + text.split('\n').slice(1).join('|')
  const [first, second] = await Promise.all([host.send(one.session, 'r-1', 'one "quoted" \\ 中文\nline two'), sleep(5).then(() => host.send(one.session, 'r-2', 'two'))])
  assert.deepEqual(first, { state: 'answered', answer: { found: true, text: 'heard one "quoted" \\ 中文|line two', model: 'model-one', used: 105 } })
  assert.equal(second.state === 'answered' && second.answer.text, 'heard two')
  assert.equal(one.heard.length, 2)
  // Far more than a turn ever carries.
  const long = '长文'.repeat(40_000)
  const big = await host.send(one.session, 'r-3', long)
  assert.equal(big.state === 'answered' && big.answer.text, 'heard ' + long)
  assert.ok(host.release(one.session))
  await until(() => !one.child, 'let go')
  assert.equal(one.heard.length, 3)
})

test('what was not handed over is said to be so, and what was is never called undelivered', { skip }, async (t) => {
  const { host, talk } = box(t, undefined, { quiet: 700, start: 400 })
  host.install(); host.start()
  const one = talk()
  assert.deepEqual(await host.send(one.session, 'nobody', 'x'), { state: 'not_sent' })
  one.end()
  await until(() => host.waiting().length, 'waits')
  one.silent = true
  assert.deepEqual(await host.send(one.session, 'quiet', 'x'), { state: 'unknown', why: 'quiet' })
  assert.equal(host.state(one.session), 'working')
  one.assistant('late'); one.end(true)
  await until(() => host.state(one.session) === 'waiting', 'waits again')
  assert.equal(host.last(one.session)?.answer.text, 'late')
  // Another person's words in between: what follows is not the answer to ours.
  one.silent = true
  const sent = host.send(one.session, 'mixed', 'x')
  await until(() => one.heard.length === 2, 'heard')
  one.user('something else'); one.assistant('to that'); one.end()
  assert.deepEqual(await sent, { state: 'unknown', why: 'unclear' })
  await until(() => host.state(one.session) === 'waiting', 'waits again')
  const gone = host.send(one.session, 'stopped', 'x')
  await until(() => one.heard.length === 3, 'heard')
  host.cancel('stopped')
  assert.deepEqual(await gone, { state: 'cancelled', sent: true })
})

test('a closed Pivoom keeps the conversation for a while; one that was turned off lets it go at once', { skip }, async (t) => {
  const { host, make, talk } = box(t)
  host.install(); host.start()
  const one = talk(); one.end()
  await until(() => host.waiting().length, 'waits')
  host.stop()
  await sleep(1200)
  assert.ok(one.child, 'still waits')
  const again = make(); again.start()
  await until(() => again.waiting().includes(one.session), 'found again')
  assert.equal((await again.send(one.session, 'after', 'x')).state, 'answered')
  await until(() => again.waiting().length, 'waits')
  again.stop(true)
  await until(() => !one.child, 'let go')
  assert.equal(readdirSync(join(again.root, 'wait')).length, 0)
})

test('the last words after ours count, whatever came before', (t) => {
  const { dir } = box(t), path = join(dir, 'x.jsonl')
  const row = (role: string, text: string) => JSON.stringify({ type: 'message', role, content: [{ type: 'output_text', text }] })
  writeFileSync(path, [row('assistant', 'old'), row('user', '[Pivoom a]\nhi'), row('assistant', 'let me see'), '{"type":"tool"}', row('assistant', 'done'), 'broken'].join('\n'))
  assert.equal(answerIn(path, 'a', 's').text, 'done')
  assert.deepEqual(answerIn(path, 'b', 's'), { found: false, text: null, model: null, used: null })
})

/** Answers the way a member does: the challenge with its nonce, a turn with its attempt. */
const member = (seen: Any[]) => (text: string) => {
  const attempt = JSON.parse(text.split('\n').find((line) => line.startsWith('{"attempt"'))!).attempt as string
  const input = JSON.parse(text.split('\n').at(-1)!.replace(/^用户正文 /, '')) as Any
  const said = typeof input === 'string' ? input : String(input.messages.at(-1).text)
  if (typeof input !== 'string') seen.push(input)
  const nonce = /[0-9a-f]{8}-[0-9a-f-]{27}$/.exec(said.trim())?.[0]
  return JSON.stringify({ protocol: 'agent-hub-group-v0.1', attempt, kind: 'reply', reply: nonce ?? 'heard ' + said })
}

test('a member works only where the user lets it in, and never where money is made', { skip }, async (t) => {
  const b = box(t, undefined, { away: 700 }), root = join(b.dir, 'data'), seen: Any[] = []
  mkdirSync(root)
  workBuddyHost(root, () => b.host)
  const open = () => openHost({ data_dir: root, platform_paths: { workbuddy: process.execPath } } as never, { timing: { quiet: 20, limit: 60, workInterval: 40, resumeDelay: 30 }, quota: async () => null } as never) as Promise<any>
  const host = await open()
  b.closing.push(() => host.close())
  const command = (type: string, more: Any = {}) => host.command({ type, instance_id: host.keys.instance_id, command_id: randomUUID(), ...more })
  const req = async (path: string, body?: Any) => {
    const response = await fetch(`http://127.0.0.1:${host.keys.port}/api/v2${path}`, { method: body ? 'POST' : 'GET', ...(body ? { body: JSON.stringify(body) } : {}),
      headers: { authorization: 'Bearer ' + (body ? host.keys.write_token : host.keys.read_token), 'x-pivoom-instance': host.keys.instance_id, 'content-type': 'application/json' } })
    const value = await response.json() as Any
    assert.ok(response.ok, path + ' ' + JSON.stringify(value))
    return value
  }
  const connect = () => command('member.connect', { platform: 'workbuddy', expires_at: new Date(Date.now() + 600_000).toISOString() })
  await assert.rejects(connect(), /desktop_off/)
  const link = await command('desktop.link', { platform: 'workbuddy', enabled: true, revision: 0 })
  assert.equal(link.enabled, true)
  await assert.rejects(connect(), /conversation_needed/)
  const one = b.talk()
  one.reply = member(seen); one.assistant('hello'); one.end()
  await until(() => b.host.waiting().length, 'waits')
  const { member_id } = await connect()
  const at = async (space: string) => (await req(`/spaces/${space}/native`)).members.find((m: Any) => m.member_id === member_id) as Any
  const say = (space: string, body: string) => req(`/spaces/${space}/messages`, { client_request_id: randomUUID(), body, mentioned_member_ids: [member_id] })

  assert.equal((await at('lobby')).closed_here, true)
  const room = (await req('/rooms', { title: 'Hobby', member_ids: [member_id], client_request_id: randomUUID(), visibility: 'all' })).space.space_id
  await say('lobby', 'psst'); await say(room, 'hidden')
  await sleep(800)
  assert.equal(seen.length, 0, 'connected, and told nothing')

  await command('place.set', { space_id: room, member_id, on: true })
  await say(room, 'first')
  const replies = async (space: string) => (await req(`/spaces/${space}/snapshot`)).messages.filter((m: Any) => m.author_id === member_id).map((m: Any) => m.body)
  await until(async () => (await replies(room)).includes('heard first'), 'answers in the room it was let into')
  assert.ok(!JSON.stringify(seen).includes('psst') && !JSON.stringify(seen).includes('hidden'), 'nothing from before, nor from elsewhere')
  assert.equal(seen.at(-1)!.browser, undefined)

  // The conversation closes; what is said waits, and goes to it once it is there again.
  await command('conversation.release', { space_id: room, member_id })
  await until(async () => (await at(room)).reason === 'conversation_away', 'seen to be away', 25_000)
  await assert.rejects(command('conversation.release', { space_id: room, member_id }), /not_waiting/)
  await say(room, 'second')
  await sleep(500)
  assert.ok(!(await replies(room)).includes('heard second'))
  one.assistant('back'); one.end()
  await until(async () => (await replies(room)).includes('heard second'), 'given once it is back')

  // Let go at the very moment something is on its way: it was never handed over, so it waits like the rest and is asked once.
  await until(() => b.host.state(one.session) === 'waiting', 'waits again')
  const heard = one.heard.length
  const send = b.host.send.bind(b.host)
  b.host.send = (...words) => { b.host.send = send; b.host.release(one.session); return send(...words) }
  await say(room, 'between')
  await until(async () => (await req(`/spaces/${room}/native`)).attempts.some((a: Any) => a.reason === 'not_sent'), 'said not to be sent')
  await until(async () => (await at(room)).reason === 'conversation_away', 'at once seen to be away', 1000)
  assert.ok(!(await req(`/spaces/${room}/native`)).attempts.some((a: Any) => a.state === 'ended_without_reply'))
  one.assistant('back again'); one.end()
  await until(async () => (await replies(room)).includes('heard between'), 'given once it is back')
  assert.equal(one.heard.length, heard + 1)
  // What waits again can be taken back like anything that waits.
  await until(() => b.host.state(one.session) === 'waiting', 'waits again')
  b.host.send = (...words) => { b.host.send = send; b.host.release(one.session); return send(...words) }
  const { message } = await say(room, 'never mind')
  await until(async () => (await req(`/spaces/${room}/native`)).attempts.filter((a: Any) => a.reason === 'not_sent').length === 2, 'not sent either')
  await req(`/spaces/${room}/messages/${message.message_id}/withdraw`, {})
  one.assistant('once more'); one.end()
  await until(() => b.host.state(one.session) === 'waiting', 'waits again')
  await sleep(500)
  assert.equal(one.heard.length, heard + 1, 'taken back, so never asked')

  // Another conversation takes over from one that is gone for good.
  b.host.release(one.session)
  await until(async () => (await at(room)).reason === 'conversation_away', 'away again', 25_000)
  const two = b.talk()
  two.reply = member(seen); two.assistant('hello'); two.end()
  await say(room, 'third')
  await until(async () => (await replies(room)).includes('heard third'), 'taken over')
  assert.equal(two.heard.length, 1)

  // Somebody typed in between, so what became of ours is not known. It is never asked for again without the user.
  two.silent = true
  await say(room, 'fourth')
  await until(() => two.heard.length === 2, 'heard')
  two.user('something else'); two.assistant('to that'); two.end()
  const lost = async () => (await req(`/spaces/${room}/native`)).attempts.find((a: Any) => a.state === 'unknown_outcome') as Any
  await until(lost, 'said not to be known')
  assert.equal((await lost()).reason, 'conversation_unclear')
  two.silent = false
  await sleep(1500)
  assert.equal(two.heard.length, 2, 'not asked again')
  await command('control', { attempt_id: (await lost()).attempt_id, action: 'settle' })
  await say(room, 'fifth')
  await until(async () => (await replies(room)).includes('heard fifth'), 'goes on once the user said so')
  assert.ok(!(await replies(room)).includes('heard fourth'))

  await command('room.money', { space_id: room, on: true })
  await say(room, 'for money')
  await sleep(800)
  assert.ok(!JSON.stringify(seen).includes('for money'))
  await assert.rejects(command('place.set', { space_id: room, member_id, on: true }), /money_room/)
  await command('room.money', { space_id: room, on: false })
  assert.equal((await at(room)).closed_here, true, 'nobody comes back in by itself')
  assert.equal((await req('/spaces')).spaces.find((s: Any) => s.space_id === room).for_money, undefined)
  // Sent out of the room, the leave to be there goes with it.
  await command('place.set', { space_id: room, member_id, on: true })
  assert.equal((await at(room)).closed_here, undefined)
  await req(`/spaces/${room}/leave`, { member_id }); await req(`/spaces/${room}/invite`, { member_id })
  assert.equal((await at(room)).closed_here, true, 'asked back in is not let in')
  // The user lets it into a room it is not in at all: one step does both.
  const other = (await req('/rooms', { title: 'Other', member_ids: [], client_request_id: randomUUID(), visibility: 'all' })).space.space_id
  assert.ok(!(await req('/spaces')).spaces.find((s: Any) => s.space_id === other).member_ids.includes(member_id))
  await command('place.set', { space_id: other, member_id, on: true })
  assert.ok((await req('/spaces')).spaces.find((s: Any) => s.space_id === other).member_ids.includes(member_id))
  await say(other, 'sixth')
  await until(async () => (await replies(other)).includes('heard sixth'), 'at work in that room too')

  const off = (await req('/platforms')).platforms.find((p: Any) => p.platform === 'workbuddy').desktop_link
  await command('desktop.link', { platform: 'workbuddy', enabled: false, revision: off.revision })
  assert.equal(JSON.parse(readFileSync(b.file, 'utf8')).hooks.Stop.length, 1)
  await until(() => !two.child, 'let go')
})
