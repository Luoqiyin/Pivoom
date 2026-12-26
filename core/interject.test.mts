import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { existsSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import { openHost } from './host.mts'
import { ClaudeClient } from './claude-cli.mts'
import { ClaudeDesktopTransport } from './claude-desktop.mts'
import { DshDesktopTransport } from './dsh-desktop.mts'
import { apply } from '../dsh-plugins/pivoom-dsh-host/index.js'

async function until(check: () => unknown) {
  for (let i = 0; i < 500; i++) { if (await check()) return; await pause(10) }
  assert.fail('did not come about')
}

/** A host whose members answer when the test says so. steer: what the platform makes of words for a running turn. */
async function hub(t: TestContext, steer?: (id: string, text: string, call: any, images: any[]) => unknown, support?: boolean) {
  const root = mkdtempSync(join(tmpdir(), 'pivoom-interject-'))
  const bindings = ['a', 'b'].map((member_id) => ({ platform: member_id === 'a' ? 'agy' : 'codex', member_id, space_id: 'lobby', display_name: member_id, domain: 'cli', purpose: 'chat',
    exclusive: true, binding_rev: 1, policy_rev: 1, session_ref: 'fake-' + member_id, cwd: root, executable: join(root, 'none'), expires_at: new Date(Date.now() + 600000).toISOString() }))
  const calls: any[] = []
  const factory = (binding: any, cb: any) => ({ imageSupport: support,
    async load(tier: string) { if (binding.platform === 'codex') (this as any).nativePermissions = { status: 'verified', applied_tier: tier } },
    prompt(text: string) {
      const attempt = JSON.parse(text.split('\n').find((x) => x.startsWith('{"attempt"'))!).attempt
      return new Promise((resolve, reject) => calls.push({ member: binding.member_id, attempt, cb, reject, text,
        messages: JSON.parse(text.split('\n').at(-1)!.replace(/^用户正文 /, '')).messages,
        say(words: string) { cb.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: words } }) },
        end: () => resolve({ stopReason: 'end_turn' }),
        answer(reply: string, extra = {}) { this.say(JSON.stringify({ attempt, kind: 'reply', reply, ...extra })); resolve({ stopReason: 'end_turn' }) } }))
    },
    ...(steer ? { steer: (id: string, text: string, images: any[]) => steer(id, text, calls.findLast((c) => c.member === binding.member_id), images) } : {}),
    cancel() {}, async close() {},
  })
  const host = await openHost({ data_dir: root, bindings } as any, { factory, timing: { quiet: 40, limit: 100, resumeDelay: 60 } } as any)
  t.after(async () => { await host.close(); rmSync(root, { recursive: true, force: true, maxRetries: 3 }) })
  const req = async (path: string, body?: unknown) => {
    const k = host.keys
    const response = await fetch(`http://127.0.0.1:${k.port}/api/v2/spaces/lobby${path}`, { method: body ? 'POST' : 'GET', body: body && JSON.stringify(body),
      headers: { authorization: 'Bearer ' + (body ? k.write_token : k.read_token), 'x-pivoom-instance': k.instance_id, 'content-type': 'application/json' } } as RequestInit)
    return response.json() as any
  }
  const send = async (body: string, who = ['a']) => (await req('/messages', { body, mentioned_member_ids: who, client_request_id: randomUUID() })).message.message_id as string
  const attach = async (name: string, type: string, bytes: Uint8Array) => {
    const k = host.keys
    const response = await fetch(`http://127.0.0.1:${k.port}/api/v2/spaces/lobby/attachments`, { method: 'POST', body: bytes as any,
      headers: { authorization: 'Bearer ' + k.write_token, 'x-pivoom-instance': k.instance_id, 'content-type': type, 'x-attachment-name': encodeURIComponent(name) } })
    return ((await response.json()) as any).attachment.attachment_id as string
  }
  const list = async () => (await req('/snapshot')).messages as any[]
  const delivery = async (id: string, member = 'a') => (await list()).find((m) => m.message_id === id).deliveries.find((d: any) => d.member_id === member)
  return { calls, send, attach, list, delivery, req, put: (id: string, member_id?: string) => req(`/messages/${id}/interject`, member_id ? { member_id } : {}) }
}
/** What a platform shows of words it took in. */
const echo = (call: any, text: string) => call.cb.update({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text } })

test('a waiting message goes into the running turn once, is answered there and is not sent again', async (t) => {
  let heard = ''
  const f = await hub(t, async (_id, text, call) => { heard = text; echo(call, text); return true })
  await f.send('先做这件')
  await until(() => f.calls.length === 1)
  const late = await f.send('顺便把标题改短')
  await until(async () => (await f.delivery(late)).state === 'queued')
  assert.deepEqual((await f.put(late)).results, [{ member_id: 'a', state: 'sending' }])
  await until(async () => (await f.delivery(late)).interject === 'in')
  assert.match(heard, /顺便把标题改短/)
  assert.equal((await f.delivery(late)).attempt_id, f.calls[0].attempt)
  assert.equal((await f.put(late)).error, 'already_started')
  f.calls[0].answer('两件都好了')
  await until(async () => (await f.list()).length === 3)
  await pause(250)
  assert.equal(f.calls.length, 1, 'it must not start a turn of its own')
  assert.equal((await f.delivery(late)).state, 'replied')
})

test('a turn that ended first gives the message back, and the next turn gets it exactly once', async (t) => {
  let settle!: (value: boolean) => void
  const f = await hub(t, () => new Promise<boolean>((resolve) => { settle = resolve }))
  await f.send('先做这件')
  await until(() => f.calls.length === 1)
  const late = await f.send('还有一件')
  await f.put(late)
  assert.equal((await f.delivery(late)).interject, 'sending')
  f.calls[0].answer('做完了')
  await pause(60)
  settle(false)
  await until(() => f.calls.length === 2)
  assert.deepEqual(f.calls[1].messages.map((m: any) => m.text).filter((text: string) => text === '还有一件'), ['还有一件'])
  assert.equal((await f.list())[2].body, '做完了', 'a refused message costs the running turn nothing')
  assert.equal((await f.delivery(late)).interject, undefined)
  f.calls[1].answer('这件也好了')
  await until(async () => (await f.list()).length === 4)
  await pause(200)
  assert.equal(f.calls.length, 2)
})

test('where it cannot go in, the message stays in line and the reason is the true one', async (t) => {
  const plain = await hub(t)
  await plain.send('做事')
  await until(() => plain.calls.length === 1)
  const id = await plain.send('补一句')
  assert.deepEqual((await plain.put(id)).results, [{ member_id: 'a', state: 'queued', reason: 'unsupported' }])
  assert.equal((await plain.delivery(id)).state, 'queued')
  plain.calls[0].answer('好')
  await until(() => plain.calls.length === 2)
  assert.equal(plain.calls[1].messages.at(-1).text, '补一句')

  const idle = await hub(t, async () => true)
  const now = await idle.send('刚发')
  // On a busy computer the message may be on its way before the words are: that answer is as true.
  const early = await idle.put(now)
  assert.equal(early.error ?? early.results[0].reason, early.error ? 'already_started' : 'not_at_work')
  assert.equal((await idle.put('none')).error, 'already_started')
})

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')

test('pictures and files go in with the words, and come again whole when it was too late for them', async (t) => {
  const heard: any[] = []
  let take = true
  const f = await hub(t, async (_id, text, call, images) => {
    heard.push({ message: JSON.parse(text.slice(text.indexOf('{"message_id"'))), images })
    if (!take) return false
    echo(call, text)
    for (const { mimeType, data } of images) call.cb.update({ sessionUpdate: 'user_message_chunk', content: { type: 'image', mimeType, data } })
    return true
  }, true)
  await f.send('先做这件')
  await until(() => f.calls.length === 1)
  const post = async (body: string) => (await f.req('/messages', { body, mentioned_member_ids: ['a'], client_request_id: randomUUID(),
    attachment_ids: [await f.attach('图.png', 'image/png', png), await f.attach('说明.txt', 'text/plain', Buffer.from('照这个改'))] })).message.message_id
  const late = await post('看图')
  assert.deepEqual((await f.put(late)).results, [{ member_id: 'a', state: 'sending' }])
  await until(async () => (await f.delivery(late)).interject === 'in')
  assert.deepEqual(heard[0].message.attachments, [{ name: '图.png', image_index: 1 }, { name: '说明.txt', untrusted_text: '照这个改' }])
  assert.equal(heard[0].images[0].data, png.toString('base64'))
  assert.deepEqual((await f.delivery(late)).attachment_inputs.map((x: any) => x.mode), ['image', 'text'])
  take = false
  const again = await post('再看')
  await f.put(again)
  await until(async () => (await f.delivery(again)).state === 'queued')
  assert.equal((await f.delivery(again)).attachment_inputs, undefined)
  f.calls[0].answer('都看了')
  await until(() => f.calls.length === 2)
  assert.equal(f.calls[1].messages.at(-1).attachments[0].image_index, 1)
  assert.equal((await f.list()).find((m) => m.body === '都看了')?.body, '都看了', 'the pictures leave the answer alone')
})

test('a document too long for the words goes in as a file the member opens', async (t) => {
  let heard = ''
  const f = await hub(t, async (_id, text, call) => { heard = text; echo(call, text); return true })
  await f.send('做事')
  await until(() => f.calls.length === 1)
  const { message } = await f.req('/messages', { body: '照这两份改', mentioned_member_ids: ['a'], client_request_id: randomUUID(), attachment_ids: [
    await f.attach('方案.md', 'text/markdown', Buffer.from('长'.repeat(12000))), await f.attach('介绍.pdf', 'application/pdf', Buffer.from('%PDF-1.4\n%%EOF'))] })
  await f.put(message.message_id)
  await until(async () => (await f.delivery(message.message_id)).interject === 'in')
  const { attachments } = JSON.parse(heard.slice(heard.indexOf('{"message_id"')))
  assert.deepEqual(attachments.map((a: any) => a.name), ['方案.md', '介绍.pdf'])
  assert.equal(readFileSync(attachments[0].file, 'utf8'), '长'.repeat(12000))
  assert.equal(readFileSync(attachments[1].file, 'utf8'), '%PDF-1.4\n%%EOF')
  assert.match(heard, /file 是没放进正文的那一份/)
  assert.deepEqual((await f.delivery(message.message_id)).attachment_inputs.map((x: any) => x.mode), ['file', 'file'])
})

test('a member that sees no pictures still gets the words, and the user is told', async (t) => {
  const f = await hub(t, async (_id, text, call, images) => { assert.equal(images.length, 0); echo(call, text); return true }, false)
  await f.send('做事')
  await until(() => f.calls.length === 1)
  const { message } = await f.req('/messages', { body: '看图', mentioned_member_ids: ['a'], client_request_id: randomUUID(), attachment_ids: [await f.attach('图.png', 'image/png', png)] })
  await f.put(message.message_id)
  await until(async () => (await f.delivery(message.message_id)).interject === 'in')
  assert.equal((await f.delivery(message.message_id)).attachment_inputs[0].mode, 'omitted')
})

test('what is said to nobody goes to whoever is at work here, also when someone free took it', async (t) => {
  const heard: string[] = []
  let take = true
  const f = await hub(t, async (_id, text, call) => { heard.push(call.member); if (take) echo(call, text); return take })
  await f.send('做事', ['a'])
  await until(() => f.calls.length === 1)
  await f.send('小事', ['b'])
  await until(() => f.calls.length === 2)
  f.calls[1].answer('小事好了')
  await until(async () => (await f.list()).length === 3)
  const open = await f.send('顺便看看这个', [])
  await until(() => f.calls.length === 3)
  assert.equal(f.calls[2].member, 'b')
  assert.equal((await f.delivery(open, 'a')).wake, null)
  const { results } = await f.put(open)
  assert.deepEqual(results.map((r: any) => [r.member_id, r.state]), [['a', 'sending']])
  await until(async () => (await f.delivery(open)).interject === 'in')
  assert.deepEqual(heard, ['a'])
  f.calls[2].answer('我也看了')
  await until(async () => (await f.list()).length === 5)
  // Too late for the turn at work: it comes next, as what it was asked.
  take = false
  const late = await f.send('还有这个', [])
  await f.put(late)
  f.calls[0].answer('做完了')
  await until(() => f.calls.some((c, i) => i > 2 && c.member === 'a'))
  const next = f.calls.findLast((c) => c.member === 'a')
  assert.ok(next.messages.some((m: any) => m.message_id === late && m.wake && m.mode === 'full'))
})

test('where nobody is at work, a message said to nobody is not put anywhere and says so', async (t) => {
  const f = await hub(t, async () => true)
  const id = await f.send('大家好', [])
  await until(async () => (await f.list())[0].deliveries.some((d: any) => d.attempt_id))
  assert.equal((await f.put(id)).error, 'already_started')
})

test('a few words after the answer add to it instead of replacing it', async (t) => {
  const f = await hub(t, async (_id, text, call) => {
    // The answer is out already when the words arrive, and the member only nods.
    call.say(JSON.stringify({ attempt: call.attempt, kind: 'reply', reply: '完整结果' }))
    echo(call, text)
    call.say('好的，记下了')
    return true
  })
  await f.send('做事')
  await until(() => f.calls.length === 1)
  await f.put(await f.send('以后都这样'))
  f.calls[0].end()
  await until(async () => (await f.list()).length === 3)
  assert.equal((await f.list())[2].body, '完整结果\n\n好的，记下了')
})

test('an interrupted turn is taken up again with the words that were put into it', async (t) => {
  const f = await hub(t, async (_id, text, call) => { echo(call, text); return true })
  await f.send('长活')
  await until(() => f.calls.length === 1)
  const late = await f.send('别忘了备份')
  await f.put(late)
  await until(async () => (await f.delivery(late)).interject === 'in')
  f.calls[0].reject(Error('transport_lost'))
  await until(() => f.calls.length === 2)
  assert.deepEqual(f.calls[1].messages.map((m: any) => m.text), ['长活', '别忘了备份'])
})

test('a member can press only for the four reasons; anything else waits its turn', async (t) => {
  const heard: string[] = []
  const f = await hub(t, async (_id, text) => { heard.push(text); return true })
  await f.send('都来', ['a', 'b'])
  await until(() => f.calls.length === 2)
  const a = f.calls.find((c) => c.member === 'a'), b = f.calls.find((c) => c.member === 'b')
  a.answer('随口一句', { mentioned_member_ids: ['b'], interject: { why: 'faster', member_ids: ['b'] } })
  await until(async () => (await f.list()).length === 2)
  await pause(80)
  assert.equal(heard.length, 0)
  await f.send('再来', ['a'])
  await until(() => f.calls.length === 3)
  f.calls[2].answer('停一下，前提错了', { mentioned_member_ids: ['b'], interject: { why: 'stop', member_ids: ['b'] } })
  await until(() => heard.length === 1)
  assert.match(heard[0]!, /停一下，前提错了/)
  b.answer('停了')
})

// ---- Claude Code on the command line ----
function claude() {
  const sent: any[] = [], updates: any[] = []
  const child: any = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), exitCode: null, signalCode: null, kill() {} })
  const out = (frame: unknown) => child.stdout.write(JSON.stringify(frame) + '\n')
  let taken = true
  child.stdin.on('data', (data: Buffer) => {
    for (const line of data.toString().split('\n').filter(Boolean)) {
      const msg = JSON.parse(line)
      sent.push(msg)
      if (msg.type === 'control_request') out({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id,
        response: msg.request.subtype === 'cancel_async_message' ? { cancelled: taken } : {} } })
    }
  })
  const client = new ClaudeClient({ executable: 'x', cwd: 'C:\\w', session_ref: randomUUID() }, { update: (u: any) => { updates.push(u) } } as any, (() => child) as any)
  return { client, sent, updates, out, stillThere: (value: boolean) => { taken = value } }
}
const speech = (text: string) => ({ type: 'assistant', parent_tool_use_id: null, message: { content: [{ type: 'text', text }] } })

test('Claude command line: words enter the running turn; words too late for it are taken back', async () => {
  const f = claude()
  await f.client.load()
  assert.equal(await f.client.steer('a', 'x'), false, 'nothing runs yet')
  const first = f.client.prompt('做事')
  const entered = f.client.steer('a', '加一句')
  await pause(5)
  const note = f.sent.at(-1)
  assert.equal(note.message.content[0].text, '加一句')
  f.out({ type: 'user', isReplay: true, uuid: note.uuid, message: note.message })
  assert.equal(await entered, true)
  assert.ok(f.updates.some((u) => u.sessionUpdate === 'user_message_chunk' && u.content.text === '加一句'))
  const late = f.client.steer('a', '太晚了')
  f.out({ type: 'result', subtype: 'success', is_error: false })
  assert.equal(await late, false)
  assert.equal((await first as any).stopReason, 'end_turn')
  assert.equal(f.sent.filter((m) => m.request?.subtype === 'cancel_async_message').length, 1)
})

test('Claude command line: words it already began on after the answer are waited for', async () => {
  const f = claude()
  await f.client.load()
  let over = false
  const turn = f.client.prompt('做事').then((result) => { over = true; return result })
  const late = f.client.steer('a', '还有')
  f.stillThere(false)
  await pause(5)
  const note = f.sent.find((m) => m.message?.content[0].text === '还有')
  f.out(speech('第一份答复'))
  f.out({ type: 'result', subtype: 'success', is_error: false })
  await pause(20)
  assert.equal(over, false)
  f.out({ type: 'user', isReplay: true, uuid: note.uuid, message: note.message })
  f.out(speech('连同后来那句的答复'))
  f.out({ type: 'result', subtype: 'success', is_error: false })
  assert.equal(await late, true)
  assert.equal((await turn as any).stopReason, 'end_turn')
})

test('Claude command line: what is left running in the background counts until its notice', async () => {
  const f = claude()
  await f.client.load()
  f.out({ type: 'system', subtype: 'task_started', task_id: 't1' })
  await pause(5)
  assert.equal(f.client.background, 1)
  f.out({ type: 'system', subtype: 'task_notification', task_id: 't1' })
  await pause(5)
  assert.equal(f.client.background, 0)
})

// ---- Claude desktop: the plugin and the transport together ----
async function claudeDesktop(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), 'claude-interject-')), root = join(home, '.pivoom', 'claude-host'), session = randomUUID()
  const transport = new ClaudeDesktopTransport({ root, dataDir: home, pollMs: 10 }), link = new AbortController()
  t.after(() => { link.abort(); rmSync(home, { recursive: true, force: true, maxRetries: 3 }) })
  const hooks = new Map<string, Function>(), timers: (() => void)[] = [], submitted: { text: string; wait?: boolean; enter: (value: object) => void }[] = []
  const { register } = await import(new URL('../claude-plugins/pivoom-desktop-bridge/hooks/register.js', import.meta.url).href + '?interject=' + session)
  register((event: string, fn: Function) => hooks.set(event, fn))
  const $ = {
    fs: { write: writeFileSync, read: (p: string) => readFileSync(p, 'utf8'), rename: renameSync, exists: async (p: string) => existsSync(p), remove: unlinkSync, list: (p: string) => readdirSync(p).map((name) => ({ name })) },
    env: { get: (key: string) => (key === 'CLAUDE_CODE_ENTRYPOINT' ? 'claude-desktop' : home) },
    session: { info: () => ({ transcriptPath: join(home, session + '.jsonl') }) },
    clock: { every: (_ms: number, fn: () => void) => timers.push(fn), sleep: pause },
    prompt: { submit: ({ text, wait }: { text: string; wait?: boolean }) => new Promise((enter) => submitted.push({ text, wait, enter })) },
  }
  const invoke = (event: string, args: object, next: Function = async () => ({})) => hooks.get(event)!($, args, Object.assign(next, { origin: { plugin: 'engine' } }))
  const step = async (check: () => boolean) => { for (let i = 0; i < 300 && !check(); i++) { for (const fn of timers) fn(); await pause(10) } assert.ok(check()) }
  await invoke('session.start', { cwd: home })
  transport.service({ signal: link.signal, retain() {}, report() {} } as any)
  await step(() => transport.availability())
  const id = 'req-' + randomUUID()
  const sent = transport.send({ nativeId: session, clientRequestId: id, text: '做事', memberOrigin: {} as never })
  await step(() => submitted.length === 1)
  await invoke('turn.start', { turnId: 'one', text: submitted[0]!.text })
  await step(() => transport.steers(session) === true)
  const put = (text: string, images?: any[]) => transport.steer({ nativeId: session, clientRequestId: id, noteId: randomUUID(), text, ...(images ? { images } : {}) })
  return { transport, session, submitted, invoke, step, sent, put }
}

test('Claude desktop: words enter at the next step, and the answer is still one', async (t) => {
  const f = await claudeDesktop(t)
  const put = f.put('加一句')
  await f.step(() => f.submitted.length === 2)
  assert.deepEqual([f.submitted[1]!.text, f.submitted[1]!.wait], ['加一句', false])
  f.submitted[1]!.enter({ text: '加一句' })
  assert.equal(await put, 'in')
  await f.invoke('turn.complete', { turnId: 'one', reason: 'answer', answer: '{"reply":"都好了"}' })
  assert.deepEqual(await f.sent, { state: 'replied', replyText: '{"reply":"都好了"}' })
  assert.equal(await f.put('太晚'), 'returned')
})

test('Claude desktop: pictures lie on the disk next to the words, until the request is over', async (t) => {
  const f = await claudeDesktop(t)
  const put = f.put('看图', [{ mimeType: 'image/png', data: png.toString('base64') }])
  await f.step(() => f.submitted.length === 2)
  const path = /^1\. (.+)$/m.exec(f.submitted[1]!.text)![1]!
  assert.match(f.submitted[1]!.text, /看图$/)
  assert.deepEqual(readFileSync(path), png)
  f.submitted[1]!.enter({ text: f.submitted[1]!.text })
  assert.equal(await put, 'in')
  await f.invoke('turn.complete', { turnId: 'one', reason: 'answer', answer: 'ok' })
  await f.sent
  assert.equal(existsSync(path), false)
})

test('Claude desktop: words that start the next turn still belong to the same request', async (t) => {
  const f = await claudeDesktop(t)
  const put = f.put('还有')
  await f.step(() => f.submitted.length === 2)
  await f.invoke('turn.complete', { turnId: 'one', reason: 'answer', answer: '{"reply":"第一份"}' })
  await f.invoke('turn.start', { turnId: 'two', text: '<plugin> 还有' })
  f.submitted[1]!.enter({ text: '还有' })
  assert.equal(await put, 'in')
  await f.invoke('turn.complete', { turnId: 'two', reason: 'answer', answer: '收到' })
  assert.deepEqual(await f.sent, { state: 'replied', replyText: '{"reply":"第一份"}' }, 'a nod does not replace the answer')
})

test('Claude desktop: a command left in the background shows until its notice', async (t) => {
  const f = await claudeDesktop(t)
  await f.invoke('tool.call', { tool: 'Bash', tool_use_id: 'u1' }, async () => ({ result: { backgroundTaskId: 'bg42' } }))
  await f.invoke('turn.complete', { turnId: 'one', reason: 'answer', answer: 'ok' })
  await f.sent
  await f.step(() => f.transport.background(f.session) === 1)
  await f.invoke('prompt.submit', { text: '<task-id>bg42</task-id>', origin: { kind: 'task-notification' } })
  await f.invoke('session.state', { status: 'idle' })
  await f.step(() => f.transport.background(f.session) === 0)
})

// ---- DSH desktop: the plugin and the transport together ----
test('DSH desktop: words are steered into the running turn, and refused once it is over', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-interject-')), before = process.env.DSH_HOME, session = randomUUID()
  process.env.DSH_HOME = root
  let dispose = () => {}, idle = false
  const link = new AbortController(), prompts: any[] = [], records: any[] = []
  t.after(() => { link.abort(); dispose(); if (before === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = before; rmSync(root, { recursive: true, force: true, maxRetries: 4 }) })
  const say = (seq: number, data: string) => records.push({ type: 'event', event: { type: 'assistant/message', seq, data } })
  apply({ on() {}, effect(setup: () => () => void) { dispose = setup() }, llm: {}, sessionController: {
    list: async () => ({ items: [{ sessionId: session, cwd: root }] }), create: async () => ({}), rename: async () => ({}), resolveAgent: async () => ({}),
    state: async () => ({ cursor: 0 }), prompt: async (request: any) => { prompts.push(request) },
    wait: async () => { await pause(20); return idle ? { reason: 'idle', output: { records } } : { reason: 'timeout' } },
  } } as any)
  const transport = new DshDesktopTransport({ dataDir: root, dshHome: root })
  transport.service({ signal: link.signal, retain() {}, report() {} } as any)
  await until(() => transport.availability())
  assert.equal(transport.steers(), true)
  const sent = transport.send({ nativeId: session, clientRequestId: 'request-1', text: '做事', memberOrigin: {} as never })
  const put = (noteId: string) => transport.steer({ nativeId: session, clientRequestId: 'request-1', noteId, text: '加一句' })
  await until(() => prompts.length === 1)
  await pause(40)
  assert.equal(await put('note-1'), 'in')
  assert.deepEqual([prompts[1].mode, prompts[1].requestId], ['steer', 'note-1'])
  assert.equal(transport.steers(session, true), true)
  assert.equal(await transport.steer({ nativeId: session, clientRequestId: 'request-1', noteId: 'note-p', text: '看图', images: [{ mimeType: 'image/png', data: png.toString('base64') } as never] }), 'in')
  assert.deepEqual(prompts[2].content[1], { type: 'image', mediaType: 'image/png', data: png.toString('base64') })
  say(1, '{"reply":"全都好了"}'); say(2, '收到')
  idle = true
  assert.deepEqual(await sent, { state: 'replied', replyText: '{"reply":"全都好了"}' })
  assert.equal(await put('note-2'), 'returned')
  assert.equal(prompts.length, 3)
})

test('DSH desktop: what a turn says and does is told while it works, and only of its own turn', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-process-')), before = process.env.DSH_HOME, session = randomUUID()
  process.env.DSH_HOME = root
  let dispose = () => {}, idle = false, hear = (_session: unknown, _event: unknown) => {}
  const link = new AbortController(), prompts: any[] = [], records: any[] = []
  t.after(() => { link.abort(); dispose(); if (before === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = before; rmSync(root, { recursive: true, force: true, maxRetries: 4 }) })
  const tell = (type: string, data: unknown, id = session) => hear({ id }, { type, data })
  const from = (rpcId: string) => tell('user/message', { message: { source: { kind: 'user', rpcId } } })
  apply({ on(name: string, listener: typeof hear) { if (name === 'session/event') hear = listener }, effect(setup: () => () => void) { dispose = setup() }, llm: {}, sessionController: {
    list: async () => ({ items: [{ sessionId: session, cwd: root }] }), create: async () => ({}), rename: async () => ({}), resolveAgent: async () => ({}),
    state: async () => ({ cursor: 0 }), prompt: async (request: any) => { prompts.push(request) },
    wait: async () => { await pause(20); return idle ? { reason: 'idle', output: { records } } : { reason: 'timeout' } },
  } } as any)
  const transport = new DshDesktopTransport({ dataDir: root, dshHome: root })
  transport.service({ signal: link.signal, retain() {}, report() {} } as any)
  await until(() => transport.availability())
  const sent = transport.send({ nativeId: session, clientRequestId: 'request-1', text: '做事', memberOrigin: {} as never })
  await until(() => prompts.length === 1)
  tell('tool/call', { callId: 'early', name: 'read', arguments: '{"file_path":"C:/a/early.txt"}' })
  from('request-1')
  tell('tool/call', { callId: 'other', name: 'read', arguments: '{}' }, randomUUID())
  tell('assistant/message', { message: { content: [{ type: 'reasoning', text: '私下想' }, { type: 'text', text: '先看一眼' }] } })
  tell('tool/call', { callId: 'c1', name: 'read', arguments: '{"file_path":"C:/very/private/notes.txt"}' })
  tell('tool/call', { callId: 'c2', name: 'bash', arguments: '{"command":"secret --token abc","description":"跑测试"}' })
  tell('tool/result', { message: { toolCallId: 'c1', isError: false, content: [{ type: 'text', text: 'body' }] } })
  tell('tool/result', { message: { toolCallId: 'c2', isError: true, content: [] } })
  tell('tool/ptc-dispatch-start', { subCallId: 's1', name: 'grep', arguments: { pattern: 'abc' } })
  const work = () => transport.process(session, 'request-1') ?? []
  await until(() => work().length === 5)
  const short = () => work().map((item) => item.type === 'speech' ? item.text : [item.verb, item.target, item.status].join(' '))
  assert.deepEqual(short(), ['私下想', '先看一眼', 'read notes.txt completed', 'run 跑测试 failed', 'search abc running'])
  assert.deepEqual(work().slice(2).map((item) => 'detail' in item && item.detail), [{ path: 'C:/very/private/notes.txt' }, { command: 'secret --token abc' }, { query: 'abc' }])
  // Somebody types in DSH: what comes of it is theirs, until Pivoom's own words are up again.
  from('someone-else')
  tell('tool/call', { callId: 'theirs', name: 'read', arguments: '{"file_path":"theirs.txt"}' })
  from('request-1')
  tell('tool/call', { callId: 'c3', name: 'write', arguments: '{"file_path":"done.txt"}' })
  await until(() => work().length === 6)
  assert.doesNotMatch(JSON.stringify(work()), /theirs|early|body/)
  records.push({ type: 'event', event: { type: 'assistant/message', seq: 1, data: '好了' } })
  idle = true
  assert.deepEqual(await sent, { state: 'replied', replyText: '好了' })
  assert.ok(transport.process(session, 'request-1', true)!.every((item) => item.type === 'speech' || item.endedAt), 'nothing is left running')
  assert.equal(transport.process(session, 'request-1'), null)
})
