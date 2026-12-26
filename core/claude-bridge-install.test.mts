import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { findClaude } from './claude-cli.mts'
import { BRIDGE, bundledBridge, installClaudeBridge, uninstallClaudeBridge } from './claude-bridge-install.mts'

// Claude Code reads the module's source before it runs it and refuses forms plain JavaScript allows. A refused
// module takes the whole link down, and nothing that only imports it would notice.
const claude = findClaude()
test('Claude Code itself accepts the plugin this app ships', { skip:claude ? false : 'Claude Code is not installed here' }, () => {
  const plugin = join(dirname(fileURLToPath(import.meta.url)), '..', 'claude-plugins', 'pivoom-desktop-bridge')
  const done = spawnSync(claude!, ['plugin', 'validate', plugin], { encoding:'utf8', timeout:60000, windowsHide:true })
  assert.equal(done.status, 0, done.stdout + done.stderr)
})

test('Claude bridge install backs up settings first and uses Claude Code\'s own plugin commands', async t => {
  const home = mkdtempSync(join(tmpdir(), 'pivoom-bridge-'))
  t.after(() => rmSync(home, { recursive:true, force:true }))
  mkdirSync(join(home, '.claude', 'plugins'), { recursive:true })
  writeFileSync(join(home, '.claude', 'settings.json'), '{"enabledPlugins":{}}')
  const calls:string[][] = []
  const result = await installClaudeBridge({ claude:'claude-test', home, run:async (_f, args) => { calls.push(args); return { code:0, stdout:'' } } })
  assert.equal(result.ok, true)
  const backup = (result as any).backup as string
  const manifest = JSON.parse(readFileSync(join(backup, 'manifest.json'), 'utf8'))
  assert.equal(manifest.files[0].sha256, createHash('sha256').update('{"enabledPlugins":{}}').digest('hex'))
  assert.equal(readFileSync(join(backup, 'settings.json'), 'utf8'), '{"enabledPlugins":{}}')
  const copy = join(home, '.pivoom', 'claude-plugin', BRIDGE)
  assert.ok(existsSync(join(copy, 'hooks', 'register.js')))
  assert.deepEqual(calls, [['plugin', 'marketplace', 'add', copy, '--scope', 'user'], ['plugin', 'install', BRIDGE + '@pivoom', '--scope', 'user']])

  const failed = await installClaudeBridge({ claude:'claude-test', home, run:async (_f, args) => ({ code:args[1] === 'install' ? 1 : 0, stdout:'' }) })
  assert.deepEqual(failed, { ok:false, reason:'install_failed', step:'install' })
  assert.deepEqual(await installClaudeBridge({ claude:'x', home, source:join(home, 'missing') }), { ok:false, reason:'source_missing' })

  calls.length = 0
  assert.equal((await uninstallClaudeBridge({ claude:'claude-test', home, run:async (_f, args) => { calls.push(args); return { code:0, stdout:'' } } })).ok, true)
  assert.deepEqual(calls, [['plugin', 'uninstall', BRIDGE + '@pivoom', '--scope', 'user'], ['plugin', 'marketplace', 'remove', 'pivoom']])
  assert.equal(existsSync(copy), false)
  assert.ok(existsSync(join(bundledBridge(), '.claude-plugin', 'plugin.json')))
})

test('in the installed app the plugin is read from beside the archive', async () => {
  const { unpacked } = await import('./claude-bridge-install.mts')
  assert.equal(unpacked('C:\\P\\resources\\app.asar\\claude-plugins\\x'), 'C:\\P\\resources\\app.asar.unpacked\\claude-plugins\\x')
  assert.equal(unpacked('/repo/claude-plugins/x'), '/repo/claude-plugins/x')
})

test('the app knows which plugin version it ships', async () => {
  const { bundledBridgeVersion } = await import('./claude-bridge-install.mts')
  assert.match(bundledBridgeVersion() ?? '', /^\d+\.\d+\.\d+$/)
})
