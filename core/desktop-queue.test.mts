import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { registerCli, registerDesktop, type DesktopRow } from './platform-registry.mts'
import { openHost } from './host.mts'

test('two rooms waiting for the same desktop conversation are answered one after the other once it is free', async t => {
  const root = mkdtempSync(join(tmpdir(), 'desktop-queue-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const platform = 'test-queue', member_id = randomUUID()
  const rows: DesktopRow[] = [], sent: string[] = []
  let atWork = 0, most = 0, refuse = false
  let hold: Promise<void> | null = null
  const factory = () => ({ load: async () => {}, close: async () => {}, prompt: async () => assert.fail('unexpected CLI prompt') })
  registerCli(platform, { adapter: factory, list: async () => [], create: async () => assert.fail('unexpected CLI create') })
  registerDesktop(platform, () => ({
    nativeApprovalPolicy: 'notify_only', service: ({ report }) => report('connected'), availability: () => true, watch: () => () => {}, inventory: async () => rows,
    async create(title) { const row: DesktopRow = { nativeId: randomUUID(), title, state: 'idle' }; rows.push(row); return row },
    async rename() {}, cancel() {},
    async send(message: any) {
      const attempt = message.memberOrigin.attemptId
      sent.push(message.nativeId); most = Math.max(most, ++atWork)
      await delay(20); await hold; atWork--
      if (refuse) { refuse = false; return { state: 'failed', reason: 'usage_limit' } }
      return { state: 'replied', replyText: JSON.stringify({ attempt, kind: 'reply', reply: '答 ' + sent.length }) }
    },
  }))
  const bindings = [{ platform, member_id, display_name: platform, space_id: 'lobby', domain: 'cli', purpose: 'chat', exclusive: true, binding_rev: 1, policy_rev: 1,
    session_ref: randomUUID(), cwd: root, executable: process.execPath, verified: true, expires_at: new Date(Date.now() + 600000).toISOString() }]
  const host = await openHost({ data_dir: root, bindings }, { factory, waitDesktopLink: true, timing: { quiet: 10, limit: 500, firstLookMs: 50 }, surfaceTiming: { pollMs: 5 } })
  try {
    const { keys } = host
    const call = async (path: string, body?: unknown): Promise<any> => (await fetch('http://127.0.0.1:' + keys.port + '/api/v2' + path, { method: body ? 'POST' : 'GET',
      headers: { authorization: 'Bearer ' + (body ? keys.write_token : keys.read_token), 'X-Pivoom-Instance': keys.instance_id, 'content-type': 'application/json' }, body: JSON.stringify(body) })).json()
    await host.command({ type: 'desktop.link', platform, instance_id: keys.instance_id, enabled: true, revision: 0 })
    const say = (space: string, body: string) => call('/spaces/' + space + '/messages', { client_request_id: randomUUID(), body, mentioned_member_ids: [member_id] })
    const answers = async (space: string) => (await call('/spaces/' + space + '/snapshot')).messages.filter((m: any) => m.author_id === member_id).length
    const until = async (done: () => Promise<boolean> | boolean, why: string, ms = 5000) => { for (const end = Date.now() + ms; !await done(); await delay(10)) assert.ok(Date.now() < end, why) }
    const made = await call('/rooms', { visibility: 'members', client_request_id: randomUUID(), title: '另一间', member_ids: [member_id] })
    const room = made.space?.space_id
    assert.ok(room, JSON.stringify(made))
    await call('/spaces/lobby/members/' + member_id + '/session-pin-new', { surface: 'desktop', lock: false })
    await say('lobby', '你好')
    await until(async () => await answers('lobby') === 1, 'no first answer')
    const { sessions } = await call('/members/' + member_id + '/sessions?space_id=' + room)
    const key = sessions.find((s: any) => s.domain === 'desktop')?.key
    assert.ok(key, JSON.stringify(sessions))
    const pinned = await call('/spaces/' + room + '/members/' + member_id + '/session-assignment', { command_id: randomUUID(), session_key: key, locked: false, expected_revision: 0 })
    await say(room, '你好')
    await until(async () => await answers(room) === 1, 'no first answer in the room: ' + JSON.stringify(pinned))
    // The user talks to it there for a while. Both rooms ask in the meantime.
    rows[0]!.state = 'busy'
    await Promise.all([say('lobby', '接着做'), say(room, '接着做')])
    await delay(1800)
    assert.equal(sent.length, 2)
    rows[0]!.state = 'idle'
    await until(async () => await answers('lobby') === 2 && await answers(room) === 2, 'still waiting for each other', 9000)
    assert.equal(most, 1, 'one at a time')
    assert.equal(new Set(sent).size, 1)
    // While it is at work in one place, the other one says where it is, and no longer than that.
    const here = async (space: string) => (await call('/spaces/' + space + '/native')).members.find((m: any) => m.member_id === member_id)
    let go = () => {}
    hold = new Promise<void>((resolve) => { go = resolve })
    await say(room, '再看一下')
    await until(async () => (await here('lobby')).working_in === room, 'the lobby does not know')
    assert.deepEqual([(await here(room)).state, (await here(room)).working_in], ['busy', undefined])
    go(); hold = null
    await until(async () => await answers(room) === 3 && !(await here('lobby')).working_in, 'still said to be away')
    // In a room where it has a conversation of its own, it is not held up: it answers there meanwhile, and is not said to be away.
    const third = (await call('/rooms', { visibility: 'members', client_request_id: randomUUID(), title: '第三间', member_ids: [member_id] })).space.space_id
    await call('/spaces/' + third + '/members/' + member_id + '/session-pin-new', { surface: 'desktop', lock: false })
    await say(third, '你好')
    await until(async () => await answers(third) === 1, 'no first answer in the third room')
    assert.equal(new Set(sent).size, 2)
    hold = new Promise<void>((resolve) => { go = resolve })
    await say(room, '慢慢看')
    await until(async () => (await here('lobby')).working_in === room, 'the lobby does not know')
    assert.deepEqual([(await here(third)).state, (await here(third)).working_in], ['ready', undefined])
    hold = null
    await say(third, '这边呢')
    await until(async () => await answers(third) === 2, 'held up by a conversation it does not use')
    assert.equal(await answers(room), 3)
    go()
    await until(async () => await answers(room) === 4, 'no answer after all')
    // Refused for want of quota: the request is kept, not dropped as failed.
    refuse = true
    await say('lobby', '再来一条')
    const last = async () => (await call('/spaces/lobby/native')).attempts.find((a: any) => a.space_id === 'lobby')
    await until(async () => (await last())?.reason === 'usage_limit', 'the refusal was not kept as one')
    assert.equal((await last()).state, 'unknown_outcome')
    assert.equal((await call('/quota')).members[0].quota_guard.refused, true)
  } finally { await host.close() }
})
