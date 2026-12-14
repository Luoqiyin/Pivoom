import assert from 'node:assert/strict'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { appFiles } from './app-files.mjs'

const files = appFiles(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..'))

test('the installed app holds what it starts with', () => {
  for (const file of ['desktop/main.cjs', 'desktop/core-host.cjs', 'desktop/connect/connect.js', 'desktop/approval/approval.css', 'web/src/desktop/app.js', 'web/styles/tokens.css', 'core/entry.mjs', 'core/schema.sql', 'core/install.sql', 'core/codex.mjs', 'desktop/assets/png/app-icon-256.png']) {
    assert.ok(files.includes(file), file)
  }
})

test('and nothing made for tests, demos or development', () => {
  assert.deepEqual(files.filter((file) => /test|fake|demo|mock|smoke|verify|core-check|web\/index|README|evidence/.test(file)), [])
  // All the first phase still lends to the core: reading its old data.
  assert.deepEqual(files.filter((file) => /^(?:group\/|hub|native|worker)/.test(file)), ['group/state.mjs', 'hub.mjs'])
})
