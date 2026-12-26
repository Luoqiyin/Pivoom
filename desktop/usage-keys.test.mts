import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import type { UsageKeysModule } from './usage-keys.cts'
import { keyedAccount } from '../core/usage-service.mts'

const { UsageKeys, isKey, isProvider, providerName, shownName } = createRequire(import.meta.url)('./usage-keys.cts') as UsageKeysModule

// Stands for the system's encryption: enough to tell what is stored from what was typed.
const turn = (data: Buffer) => Buffer.from(data.map((byte) => byte ^ 0x5a))
const safe = (available = true) => ({ isEncryptionAvailable: () => available, encryptString: (text: string) => turn(Buffer.from(text)), decryptString: (data: Buffer) => { if (!data.length) throw new Error('bad'); return turn(data).toString() } })
function place(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pivoom-keys-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return path.join(dir, 'usage-keys.json')
}

test('a key is stored encrypted only, comes back after a restart, and nothing is left once it is taken back', (t) => {
  const file = place(t)
  const keys = new UsageKeys(() => file, safe())
  assert.deepEqual(keys.all(), [])
  assert.equal(fs.existsSync(file), false, 'off until something is put in')
  keys.set('opencode', 'made-up-key-1')
  keys.set('deepseek', 'made-up-key-2')
  assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /made-up/)
  assert.deepEqual(new UsageKeys(() => file, safe()).all(), [['opencode', 'made-up-key-1'], ['deepseek', 'made-up-key-2']])
  keys.remove('opencode')
  assert.deepEqual(keys.all(), [['deepseek', 'made-up-key-2']])
  keys.remove('deepseek')
  assert.equal(fs.existsSync(file), false)
})

test('without encryption nothing is kept, and what cannot be read is left out', (t) => {
  const file = place(t)
  assert.throws(() => new UsageKeys(() => file, safe(false)).set('opencode', 'made-up-key-1'), /encryption_unavailable/)
  assert.equal(fs.existsSync(file), false)
  fs.writeFileSync(file, JSON.stringify({ version: 1, keys: { opencode: '', deepseek: turn(Buffer.from('made-up-key-2')).toString('base64'), other: 'eA==', openrouter: 3 } }))
  assert.deepEqual(new UsageKeys(() => file, safe()).all(), [['deepseek', 'made-up-key-2']])
  fs.writeFileSync(file, 'not json')
  assert.deepEqual(new UsageKeys(() => file, safe()).all(), [])
})

test('only one line that can be a key, for a provider that is read with one', () => {
  assert.deepEqual(['made-up-key-1', 'short', 'two words here', 'line\nbreak-here', '密钥密钥密钥密钥', 7, ''].map(isKey), [true, false, false, false, false, false, false])
  assert.deepEqual(['opencode', 'openai', '__proto__', null].map(isProvider), [true, false, false, false])
})

test('two accounts a person added themselves keep a key each, under the names the core uses', (t) => {
  const file = place(t)
  const keys = new UsageKeys(() => file, safe())
  keys.set('custom-opencode1', 'made-up-key-1')
  keys.set('opencode2', 'made-up-key-2')
  assert.deepEqual(new UsageKeys(() => file, safe()).all(), [['custom-opencode1', 'made-up-key-1'], ['opencode2', 'made-up-key-2']])
  keys.remove('custom-opencode1')
  assert.deepEqual(keys.all(), [['opencode2', 'made-up-key-2']])
  for (const id of ['opencode', 'deepseek', 'openrouter', 'custom-opencode1', 'opencode2', 'custom-deepseek', 'opencode-go', 'deepseek-api', 'custom-opencode1-evil', 'my-opencode', 'openai', 'constructor', '']) {
    const account = keyedAccount(id)
    // The page only ever sends the id the core gave it.
    assert.equal(providerName(id), account?.id === id ? account.name : null, id)
    if (account) assert.equal(isProvider(account.id), true, id)
  }
  // The window that asks says the name the user gave the account, and nothing the page makes up.
  assert.equal(shownName('opencode2', 'OpenCode · opencode'), 'OpenCode · opencode')
  for (const odd of [undefined, 'DeepSeek · opencode', 'OpenCode · <b>x</b>', 'OpenCode · a\nb', 'OpenCode · ' + 'x'.repeat(33), 'Your password']) assert.equal(shownName('opencode2', odd), 'OpenCode · opencode2')
  assert.equal(shownName('opencode', 'OpenCode · other'), 'OpenCode')
})
