import assert from 'node:assert/strict'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { appFiles } from './app-files.mjs'

// The pages load bundles: build them, as pack.mjs does.
createRequire(import.meta.url)('./build-ui.cts').buildSync()

const files = appFiles(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..'))

test('the installed app holds what it starts with', () => {
  for (const file of ['dsh-plugins/permission.yml', 'dsh-plugins/pivoom-permission.js', 'desktop/main.cts', 'desktop/core-host.cts', 'desktop/connect/dist/connect.js', 'desktop/approval/dist/approval.js', 'desktop/approval/approval.css', 'web/dist/desktop.js', 'web/styles/tokens.css', 'core/entry.mts', 'core/schema.sql', 'core/install.sql', 'core/codex.mts', 'desktop/assets/png/app-icon-256.png', 'claude-plugins/pivoom-desktop-bridge/.claude-plugin/plugin.json', 'claude-plugins/pivoom-desktop-bridge/hooks/register.js', 'dsh-plugins/pivoom-dsh-host/index.js', 'dsh-plugins/pivoom-dsh-host/package.json']) {
    assert.ok(files.includes(file), file)
  }
})

test('and nothing made for tests, demos or development', () => {
  // The pages' sources and the build script are bundled or left behind, never shipped.
  assert.deepEqual(files.filter((file) => /^web\/src\/|^desktop\/(?:approval|connect)\/[\w-]+\.[jt]s$|build-ui/.test(file)), [])
  assert.deepEqual(files.filter((file) => /test|fake|demo|mock|smoke|verify|core-check|web\/index|README|evidence/.test(file)), [])
  // All the first phase still lends to the core: reading its old data.
  assert.deepEqual(files.filter((file) => /^(?:group\/|hub|native|worker)/.test(file)), ['group/state.mjs', 'hub.mjs'])
})
