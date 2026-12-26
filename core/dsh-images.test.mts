import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { registerCli, registerDesktop } from './platform-registry.mts'
import { DshDesktopTransport } from './dsh-desktop.mts'
import { apply } from '../dsh-plugins/pivoom-dsh-host/index.js'
import { openHost } from './host.mts'

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGMwChQBAAFQAJhMzygkAAAAAElFTkSuQmCC', 'base64')

test('lobby upload reaches the DSH controller through the desktop plugin, independent of CLI support', async t => {
  const root = mkdtempSync(join(tmpdir(), 'desktop-images-'))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = root
  let dispose = () => {}
  t.after(() => {
    dispose()
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    rmSync(root, { recursive: true, force: true, maxRetries: 4 })
  })
  const platform = 'test-images', member_id = randomUUID(), nativeId = randomUUID()
  const prompts: { requestId: string, sessionId: string, content: any[] }[] = []
  let current = { provider: 'test', model: 'live' }
  const agent = { model: {
    current: () => current, recordedSelection: () => current,
    select: (selection: typeof current) => { current = selection },
  } }
  apply({
    on() {}, effect(setup: () => () => void) { dispose = setup() },
    llm: {
      listProviders: () => [{ id: 'test' }],
      listModels: () => [{ id: 'live' },{ id: 'plain' },{ id: 'unknown' }],
      resolveModelInfo: async (provider: string, model: string) => {
        assert.equal(provider, 'test')
        return { inputModalities: model === 'live' ? ['text','image'] : model === 'plain' ? ['text'] : undefined }
      },
    },
    sessionController: {
      list: async () => ({ items: [{ sessionId: nativeId, cwd: root }] }),
      create: async () => ({ sessionId: nativeId }),
      rename: async () => ({}),
      resolveAgent: async (id: string) => id === nativeId ? { agent } : { error: 'wrong_session' },
      state: async () => ({ cursor: 0 }),
      prompt: async (request: typeof prompts[number]) => { prompts.push(request); return { accepted: true } },
      wait: async () => ({ reason: 'idle', output: { records: [
        { type: 'event', event: { type: 'assistant/message', seq: 1, data: 'seen' } },
      ] } }),
    },
  })
  const transport = new DshDesktopTransport({ dataDir: root, dshHome: root })
  const factory = () => ({ imageSupport: false, load: async () => {}, close: async () => {}, prompt: async () => assert.fail('unexpected CLI prompt') })
  registerCli(platform, { adapter: factory, list: async () => [], create: async () => assert.fail('unexpected CLI create') })
  registerDesktop(platform, () => transport)
  const bindings = [{ platform, member_id, display_name: platform, space_id: 'lobby', domain: 'cli', purpose: 'chat', exclusive: true, binding_rev: 1, policy_rev: 1,
    session_ref: randomUUID(), cwd: root, executable: process.execPath, verified: true, expires_at: new Date(Date.now() + 600000).toISOString() }]
  const host = await openHost({ data_dir: root, bindings }, { factory, waitDesktopLink: true, timing: { quiet: 10, limit: 500, firstLookMs: 50 }, surfaceTiming: { pollMs: 5 } })
  try {
    const { keys } = host
    const call = async (path: string, body?: unknown): Promise<any> => {
      const res = await fetch('http://127.0.0.1:' + keys.port + '/api/v2/' + (path.startsWith('desktop/') ? path : 'spaces/lobby/'+path), {
        method: body ? 'POST' : 'GET',
        headers: { authorization: 'Bearer ' + (body ? keys.write_token : keys.read_token), 'X-Pivoom-Instance': keys.instance_id,
          ...(Buffer.isBuffer(body) ? { 'content-type': 'image/png', 'x-attachment-name': 'sample.png' } : { 'content-type': 'application/json' }) },
        body: Buffer.isBuffer(body) ? new Uint8Array(body) : JSON.stringify(body),
      })
      assert.ok(res.ok, path + ' ' + res.status)
      return res.json()
    }
    await host.command({ type: 'desktop.link', platform, instance_id: keys.instance_id, enabled: true, revision: 0 })
    for (const end = Date.now()+5000; !transport.availability(); await delay(15)) assert.ok(Date.now()<end,'not connected')
    await call('members/' + member_id + '/session-pin-new', { surface: 'desktop', lock: true })
    const before = (await call('native')).members.find((m: {member_id: string}) => m.member_id === member_id)
    assert.equal(before.image_input_reason,'image_unknown','do not show the previous CLI limitation before first use')
    for (const [i, expected] of ['supported','image_model_unsupported','image_unknown'].entries()) {
      if (i > 0) {
        const prev = (await call('native')).members[0]
        assert.equal(prev.image_input, i === 1)
        await call('desktop/'+platform+'/models', { native_id: nativeId, provider: 'test', model: i === 1 ? 'plain' : 'unknown' })
        assert.equal((await call('native')).members[0].image_input_reason,'image_unknown','switching models invalidates the last probe')
      }
      const { attachment } = await call('attachments', png)
      await call('messages', { client_request_id: randomUUID(), body: 'image ' + i, mentioned_member_ids: [member_id], attachment_ids: [attachment.attachment_id] })
      for (const end = Date.now()+6000; (await call('snapshot')).messages.length < 2*(i+1); await delay(20)) assert.ok(Date.now()<end,'no reply for ' + expected)
      const req = prompts[i]!
      assert.equal(req.sessionId, nativeId)
      const [first,...images] = req.content
      assert.doesNotMatch(first.text,/iVBOR/)
      if (i === 0) {
        assert.match(first.text, /"image_index":1/)
        assert.deepEqual(images, [{ type: 'image', mediaType: 'image/png', data: png.toString('base64') }])
        assert.deepEqual(Buffer.from(images[0].data,'base64'), png)
        const retry = { nativeId, clientRequestId: req.requestId, text: first.text,
          memberOrigin: { attemptId: randomUUID(), messageId: randomUUID(), spaceId: 'lobby', memberId: member_id, bindingRev: 1, policyRev: 1 } }
        assert.equal((await transport.send({ ...retry, images: [{ mimeType: 'image/png', data: images[0].data }] })).state,'replied')
        assert.equal((await transport.send(retry)).state,'unknown')
        assert.equal(prompts.length,1)
        assert.ok(!readFileSync(join(root,'pivoom','dsh-host','receipts.json'),'utf8').includes(images[0].data))
      } else {
        assert.ok(first.text.includes(expected))
        assert.deepEqual(images, [])
      }
    }
  } finally { await host.close() }

  // Started again, before anyone has written: what the member uses is still read from its desktop conversation.
  current = { provider: 'test', model: 'changed-there' }
  const again = await openHost({ data_dir: root, bindings }, { factory, waitDesktopLink: true })
  try {
    for (const end = Date.now()+5000; !transport.availability(); await delay(15)) assert.ok(Date.now()<end,'not connected again')
    const res = await fetch('http://127.0.0.1:' + again.keys.port + '/api/v2/members/' + member_id + '/models?space_id=lobby',
      { headers: { authorization: 'Bearer ' + again.keys.read_token, 'X-Pivoom-Instance': again.keys.instance_id } })
    const view = await res.json() as any
    assert.deepEqual([view.session, view.actual?.provider, view.actual?.model], ['session','test','changed-there'])
  } finally { await again.close() }
})
