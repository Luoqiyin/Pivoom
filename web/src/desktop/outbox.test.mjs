import test from 'node:test'
import assert from 'node:assert/strict'
import { Outbox } from './outbox.ts'

const memory = () => { const map = new Map(); return { getItem: (key) => map.get(key) ?? null, setItem: (key, value) => map.set(key, value) } }
const unsure = (code) => code === 'timeout'

test('waiting messages survive a restart, go out in order and keep their request id', async () => {
  const storage = memory()
  const first = new Outbox(storage)
  first.add({ client_request_id: 'r1', body: 'a' })
  first.add({ client_request_id: 'r2', body: 'b' })
  const seen = []
  assert.equal(await first.flush(async (item) => { seen.push(item.client_request_id); return { ok: false, error: 'timeout' } }, unsure), false)
  assert.deepEqual(seen, ['r1'], 'a later message never overtakes an unclear one')
  const again = new Outbox(storage)
  await again.flush(async (item) => { seen.push(item.client_request_id); return { ok: true } }, unsure)
  assert.deepEqual(seen, ['r1', 'r1', 'r2'])
  assert.deepEqual(new Outbox(storage).items, [])
})

test('a refused message stays with its reason and does not block the next', async () => {
  const box = new Outbox(memory())
  box.add({ client_request_id: 'r1' })
  box.add({ client_request_id: 'r2' })
  assert.equal(await box.flush(async (item) => (item.client_request_id === 'r1' ? { ok: false, error: 'space_archived' } : { ok: true }), unsure), true)
  assert.deepEqual(box.items.map((item) => [item.client_request_id, item.error]), [['r1', 'space_archived']])
})

test('a message with files goes out after a restart with the ids the core gave them', async () => {
  const storage = memory()
  new Outbox(storage).add({ client_request_id: 'r1', body: '', attachment_ids: ['att1'], attachments: [{ attachment_id: 'att1', name: '图.png' }] })
  const again = new Outbox(storage)
  assert.equal(again.items[0].attachments[0].name, '图.png')
  let sent
  await again.flush(async (item) => { sent = item; return { ok: true } }, unsure)
  assert.deepEqual(sent, { client_request_id: 'r1', body: '', attachment_ids: ['att1'] })
})
