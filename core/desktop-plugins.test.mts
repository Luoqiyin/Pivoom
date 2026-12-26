import test from 'node:test'
import assert from 'node:assert/strict'
import { DesktopPlugins, oneAtATime, type PluginOutcome } from './desktop-plugins.mts'

test('connecting puts the plugin in place, says so until the program restarts, and never throws', async () => {
  let next: PluginOutcome | Error = 'installed', changes = 0
  const plugins = new DesktopPlugins(new Map([['dsh', async () => { if (next instanceof Error) throw next; return next }]]), () => { changes++ })
  const first = plugins.ensure('dsh')
  assert.equal(plugins.state('dsh'), 'installing')
  await first
  assert.equal(plugins.state('dsh'), 'installed')
  assert.equal(changes, 2)
  next = 'ready'
  await plugins.ensure('dsh')
  assert.equal(plugins.state('dsh'), 'installed', 'the running program still has not loaded it')
  next = Error('no')
  await plugins.ensure('dsh')
  assert.equal(plugins.state('dsh'), 'failed')
  next = 'absent'
  await plugins.ensure('dsh')
  assert.equal(plugins.state('dsh'), undefined, 'no desktop program, nothing to say')
  await plugins.ensure('codex')
  assert.equal(plugins.state('codex'), undefined)
  const seen = changes
  plugins.close()
  await plugins.ensure('dsh')
  assert.equal(changes, seen)
})

test('two askers share one installation, and a later one starts afresh', async () => {
  let runs = 0
  const install = oneAtATime(async () => { runs++; await new Promise(r => setTimeout(r, 5)); return 'installed' })
  assert.deepEqual(await Promise.all([install(), install()]), ['installed', 'installed'])
  assert.equal(runs, 1)
  await install()
  assert.equal(runs, 2)
})
