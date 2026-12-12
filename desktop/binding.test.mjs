import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'

const { readBinding } = createRequire(import.meta.url)('./binding.cjs')

test('a missing, broken or shared selection means no bound member', () => {
  const dir = mkdtempSync(join(tmpdir(), 'binding-'))
  const file = join(dir, 'b.json')
  const good = { executable: process.execPath, cwd: dir, session_ref: 's', member_id: 'm', display_name: 'n', space_id: 'lobby', purpose: 'chat', binding_rev: 1, policy_rev: 1, expires_at: new Date(Date.now() + 60000).toISOString(), exclusive: true, domain: 'cli' }
  const read = (value) => { writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value)); return readBinding(file) }
  assert.deepEqual(read({ ...good, args: ['--x'] }), good)
  assert.ok(read({ ...good, expires_at: '2020-01-01T00:00:00Z' }), 'the core explains an expired grant')
  assert.equal(readBinding(null), null)
  assert.equal(readBinding(join(dir, 'none.json')), null)
  for (const bad of ['{', { ...good, exclusive: false }, { ...good, expires_at: 'soon' }, { ...good, cwd: 'relative' }, { ...good, domain: undefined }]) assert.equal(read(bad), null)
})
