import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DesktopLinks } from './desktop-link.mts'
import { createSessionSurfaceRegistry, nativePermissionPresetLabel } from './session-contracts.mts'
import { openHost } from './host.mts'
import type { CoreCapability, CoreSurfaceContract } from '../shared/session-contract.mts'

const OFF = { enabled: false, status: 'off', reason: null, revision: 0 } as const
const noDesktop = { desktopLink: OFF, desktopConnecting: false }

test('step 5 registers Antigravity desktop: text, attachments, approvals and policy read/write supported; only cancel stays disabled', () => {
  const rows = createSessionSurfaceRegistry().list(noDesktop)
  assert.equal(rows.length, 1)
  const row = rows[0]!
  assert.deepEqual({ platform: row.platform, surface: row.surface, provider: row.provider }, {
    platform: 'agy', surface: 'desktop', provider: 'antigravity.desktop',
  })
  assert.deepEqual(row.availability, { state: 'unavailable', reason: { code: 'switch_off', detail: null } })
  assert.deepEqual(row.attachmentLimits, {
    transport: 'media', maxFilesPerMessage: 4, maxMessageBytes: 8 * 1024 * 1024,
    image: { mimeTypes: ['image/png', 'image/jpeg', 'image/webp'], maxBytes: 2 * 1024 * 1024 },
    video: { mimeTypes: ['video/mp4'], maxBytes: 4 * 1024 * 1024, maxDurationSeconds: 15 },
    text: { mimeTypes: ['text/plain'], maxBytes: 64 * 1024 },
  })
  const supported: CoreCapability[] = [
    row.capabilities.listLoaded, row.capabilities.create, row.capabilities.rename, row.capabilities.sendText,
    row.capabilities.attachments.image, row.capabilities.attachments.video, row.capabilities.attachments.text,
    row.capabilities.approvals.observe, row.capabilities.approvals.respond,
    row.capabilities.conversationPolicy.readPreset, row.capabilities.conversationPolicy.writePreset,
  ]
  for (const entry of supported) assert.deepEqual(entry, { state: 'supported', reason: null })
  const leaves: CoreCapability[] = [
    row.capabilities.cancel,
  ]
  for (const entry of leaves) {
    assert.equal(entry.state, 'disabled')
    assert.equal(entry.reason?.code, 'disabled')
    assert.match(entry.reason?.detail ?? '', /^agy\.cancel_unverified$/)
  }
  // The reply is fresh data, not live references into the registry.
  const again = createSessionSurfaceRegistry().list(noDesktop)[0]!
  row.capabilities.create = { state: 'unavailable', reason: { code: 'switch_off', detail: null } }
  assert.equal(again.capabilities.create.state, 'supported')
  row.attachmentLimits!.image.mimeTypes.push('image/gif')
  row.attachmentLimits!.maxFilesPerMessage = 99
  const fresh = createSessionSurfaceRegistry().list(noDesktop)[0]!
  assert.deepEqual(fresh.attachmentLimits!.image.mimeTypes, ['image/png', 'image/jpeg', 'image/webp'])
  assert.equal(fresh.attachmentLimits!.maxFilesPerMessage, 4)
  const registry = createSessionSurfaceRegistry()
  assert.throws(() => registry.register({
    platform: 'agy', surface: 'desktop', provider: 'second', capabilities: again.capabilities,
    attachmentLimits: null, availability: () => ({ state: 'available', reason: null }),
  }), /duplicate session surface/)
})

test('desktop availability follows off → connecting → connected → off from the real DesktopLinks view', () => {
  let report: ((outcome: 'connected' | 'app_not_running' | 'unreachable') => void) | undefined
  const links = new DesktopLinks(({ report: outcome }) => { report = outcome })
  const registry = createSessionSurfaceRegistry()
  const row = (): CoreSurfaceContract => registry.list({ desktopLink: links.view(), desktopConnecting: links.pending })[0]!
  try {
    assert.deepEqual(row().availability, { state: 'unavailable', reason: { code: 'switch_off', detail: null } })
    assert.equal(links.pending, false)
    const starting = links.change({ platform: 'agy', enabled: true, revision: 0 })
    assert.equal(starting.enabled, true)
    assert.equal(links.pending, true)
    assert.deepEqual(row().availability, { state: 'connecting', reason: null })
    report!('connected')
    assert.equal(links.pending, false)
    assert.deepEqual(row().availability, { state: 'available', reason: null })
    assert.equal(row().capabilities.create.state, 'supported')
    links.change({ platform: 'agy', enabled: false, revision: 1 })
    assert.deepEqual(row().availability, { state: 'unavailable', reason: { code: 'switch_off', detail: null } })
    assert.equal(links.pending, false)
  } finally { links.close() }

  let fail: ((outcome: 'connected' | 'app_not_running' | 'unreachable') => void) | undefined
  const failed = new DesktopLinks(({ report: outcome }) => { fail = outcome })
  failed.change({ platform: 'agy', enabled: true, revision: 0 })
  fail!('app_not_running')
  assert.deepEqual(
    createSessionSurfaceRegistry().list({ desktopLink: failed.view(), desktopConnecting: failed.pending })[0]!.availability,
    { state: 'unavailable', reason: { code: 'app_not_running', detail: null } },
  )
})

test('native preset labels are core-provided only for known names and absent otherwise', () => {
  assert.equal(nativePermissionPresetLabel('agy', 'AGENT_PERMISSION_PRESET_DEFAULT'), 'Request Review')
  assert.equal(nativePermissionPresetLabel('agy', 'AGENT_PERMISSION_PRESET_REQUEST_REVIEW'), 'Request Review')
  assert.equal(nativePermissionPresetLabel('agy', 'AGENT_PERMISSION_PRESET_TURBO'), 'Turbo')
  assert.equal(nativePermissionPresetLabel('agy', 'AGENT_PERMISSION_PRESET_AUTO'), 'Auto')
  assert.equal(nativePermissionPresetLabel('agy', 'AGENT_PERMISSION_PRESET_VETTED'), null)
  assert.equal(nativePermissionPresetLabel('agy', null), null)
  assert.equal(nativePermissionPresetLabel('codex', 'AGENT_PERMISSION_PRESET_DEFAULT'), null)
})

test('GET /api/v2/session-contracts exposes the real switch state without waiting for the service', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pivoom-contracts-'))
  let report: ((outcome: 'connected' | 'app_not_running' | 'unreachable') => void) | undefined
  const host = await openHost({ data_dir: root }, {
    desktopService: ({ report: outcome }) => { report = outcome }, waitDesktopLink: true,
  })
  const get = async (): Promise<{ status: number; body: { surfaces: CoreSurfaceContract[] } }> => {
    const res = await fetch(`http://127.0.0.1:${host.keys.port}/api/v2/session-contracts`, {
      headers: { authorization: 'Bearer ' + host.keys.read_token, 'X-Pivoom-Instance': host.keys.instance_id },
      signal: AbortSignal.timeout(5000),
    })
    return { status: res.status, body: await res.json() as { surfaces: CoreSurfaceContract[] } }
  }
  try {
    let reply = await get()
    assert.equal(reply.status, 200)
    assert.equal(reply.body.surfaces.length, 1)
    assert.deepEqual(reply.body.surfaces[0]!.availability, { state: 'unavailable', reason: { code: 'switch_off', detail: null } })

    const command = { type: 'desktop.link', instance_id: host.keys.instance_id, platform: 'agy', enabled: true, revision: 0 }
    const turningOn = host.command(command)
    assert.equal(typeof report, 'function')
    reply = await get()
    assert.deepEqual(reply.body.surfaces[0]!.availability, { state: 'connecting', reason: null })
    report!('connected')
    const on = await turningOn
    assert.equal(on.status, 'connected')
    reply = await get()
    assert.deepEqual(reply.body.surfaces[0]!.availability, { state: 'available', reason: null })

    const off = await host.command({ ...command, enabled: false, revision: 1 })
    assert.equal(off.status, 'off')
    reply = await get()
    assert.deepEqual(reply.body.surfaces[0]!.availability, { state: 'unavailable', reason: { code: 'switch_off', detail: null } })
  } finally {
    await host.close()
    rmSync(root, { recursive: true, force: true, maxRetries: 4 })
  }
})
