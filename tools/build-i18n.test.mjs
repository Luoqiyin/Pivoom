import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { flat, load, problems, render } from './build-i18n.mjs'
import { owned, scan } from './check-i18n-ui.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

test('every language pack has the base keys and the same placeholders', () => {
  assert.deepEqual(problems(load()), [])
})

test('the generated messages match the language packs', () => {
  for (const [file, text] of Object.entries(render(load()))) {
    assert.equal(fs.readFileSync(path.join(root, file), 'utf8').replace(/\r\n/g, '\n'), text, file)
  }
})

test('a missing key or a changed placeholder is reported', () => {
  const found = problems({ zh: { core: { a: '用了 {n}', b: '好' }, chat: { 'chat.x': '一', y: '二' } }, en: { core: { a: 'used {count}' }, chat: { 'chat.x': 'one', y: 'two' } } })
  assert.ok(found.some((p) => p.includes('missing b')))
  assert.ok(found.some((p) => p.includes('a has placeholders')))
  assert.ok(found.some((p) => p.includes('y should start with chat.')))
})

test('no text is written into the page or the shell, and every key they use has words where it is used', () => {
  const { zh } = load()
  const page = flat(zh), shell = zh.shell
  for (const file of owned) {
    const source = fs.readFileSync(path.join(root, file), 'utf8')
    assert.deepEqual(scan(source, file), [], file)
    // The main process carries the shell area only.
    const has = file === 'desktop/main.cts' ? shell : page
    for (const [, key] of source.matchAll(/(?:\bt\(\s*|\bdata-t[\w-]*=)['"]([a-z][\w.]*\w)['"]/g)) assert.ok(Object.hasOwn(has, key), `${file}: ${key}`)
  }
})

// Every code the core emits for the user's screen has words in each language.
test('codes the core emits are in the language packs', () => {
  const zh = flat(load().zh)
  for (const code of ['work.takeover', 'work.update', 'work.unclaimed', 'work.untitled', 'work.confirm_needed', 'work.owner_unavailable',
    'approval.terminal', 'approval.terminal_risk', 'approval.scope_unknown', 'approval.platform_action', 'approval.denied', 'approval.member_policy',
    'session.new_desktop', 'session.continue_work', 'no_reading', 'permission.managed_looser', 'platform_reason', 'execute', 'cwd']) {
    assert.ok(code in zh, code)
  }
})
