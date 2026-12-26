import test from 'node:test'
import assert from 'node:assert/strict'
import type {
  CoreApprovalCard, CoreApprovalAnswer, CoreCapability, CoreCapabilityReason, CorePermissionStatus,
  CoreSurfaceContract, CoreSurfaceKind,
} from '../shared/session-contract.mts'
import type { InboxItem, Tier } from '../shared/core.mts'

// These are fake-data fixtures for step 0, not answers from a running core. The test's value is
// compile-time: every required field is present and closed states reject invalid shapes.
const supported: CoreCapability = { state: 'supported', reason: null }
const cancel: CoreCapability = {
  state: 'unverified', reason: { code: 'not_verified', detail: '2.42 的中途取消尚未实测' },
}
const reason: CoreCapabilityReason = { code: 'switch_off', detail: null }
const surface: CoreSurfaceKind = 'desktop'
const antigravityDesktop: CoreSurfaceContract = {
  schemaVersion: 1, provider: 'antigravity.desktop', platform: 'agy', surface,
  availability: { state: 'available', reason: null },
  capabilities: {
    listLoaded: supported, create: supported, rename: supported, sendText: supported,
    attachments: { image: supported, video: supported, text: supported },
    approvals: { observe: supported, respond: supported },
    conversationPolicy: { readPreset: supported, writePreset: supported },
    cancel,
  },
  attachmentLimits: {
    transport: 'media', maxFilesPerMessage: 4, maxMessageBytes: 20 * 1024 * 1024,
    image: { mimeTypes: ['image/png', 'image/jpeg'], maxBytes: 8 * 1024 * 1024 },
    video: { mimeTypes: ['video/mp4'], maxBytes: 10 * 1024 * 1024, maxDurationSeconds: 30 },
    text: { mimeTypes: ['text/plain'], maxBytes: 256 * 1024 },
  },
}
const unavailableSwitchOff: CoreSurfaceContract = {
  ...antigravityDesktop, availability: { state: 'unavailable', reason },
  attachmentLimits: null,
}

const tier: Tier = 'limited'
const permissionStates: CorePermissionStatus[] = [
  { state: 'managed', expected: 'AGENT_PERMISSION_PRESET_DEFAULT', actual: 'AGENT_PERMISSION_PRESET_DEFAULT', expectedLabel: 'Request Review', actualLabel: 'Request Review', platformLooser: null, warning: null },
  { state: 'changed_by_user', expected: 'AGENT_PERMISSION_PRESET_DEFAULT', actual: 'AGENT_PERMISSION_PRESET_TURBO', expectedLabel: 'Request Review', actualLabel: 'Turbo', platformLooser: true, warning: '这个对话的权限档位已被修改。平台的设置比枢间松，枢间管不住' },
  { state: 'unknown', expected: null, actual: null, expectedLabel: null, actualLabel: null, platformLooser: null, warning: '枢间还没接管这个对话的档位，无法确认平台是否更松' },
  { state: 'unavailable', expected: 'AGENT_PERMISSION_PRESET_DEFAULT', actual: null, expectedLabel: 'Request Review', actualLabel: null, platformLooser: null, warning: null },
]
const card: CoreApprovalCard = {
  item_id: 'opaque-item-id', kind: 'approval', reason: 'permission_requested',
  space_id: 'space-id', member_id: 'member-id', attempt_id: 'attempt-id', message_id: 'message-id',
  created_at: '2026-12-19T00:00:00.000Z', platform: 'agy', surface: 'desktop', tool: 'run_command',
  title: '在临时目录运行一条命令', detail: 'curl 访问本机回环地址并写入临时文件', note: '',
  actions: { allow: true, deny: true }, scope: 'once',
}
const inboxItem: InboxItem = card
const answer: CoreApprovalAnswer = 'allow'

// @ts-expect-error supported must say reason:null rather than carry a reason
const badSupported: CoreCapability = { state: 'supported', reason }
// @ts-expect-error the permission status is exactly the five named fields
const badPermission: CorePermissionStatus = { state: 'managed', expected: null, actual: null, platformLooser: false }
// @ts-expect-error permission answers have no always-allow variant
const badAnswer: CoreApprovalAnswer = 'always'

test('step 0 fixtures cover the draft core ↔ UI contract without runtime behavior claims', () => {
  assert.equal(antigravityDesktop.provider, 'antigravity.desktop')
  assert.equal(antigravityDesktop.capabilities.cancel.state, 'unverified')
  assert.equal(unavailableSwitchOff.availability.reason?.code, 'switch_off')
  assert.equal(tier, 'limited')
  assert.deepEqual(permissionStates.map(row => row.state), ['managed', 'changed_by_user', 'unknown', 'unavailable'])
  assert.match(permissionStates[1]!.warning!, /平台的设置比枢间松，枢间管不住/)
  assert.deepEqual(
    ['state', 'expected', 'actual', 'expectedLabel', 'actualLabel', 'platformLooser', 'warning'],
    Object.keys(permissionStates[0]!),
  )
  assert.equal(inboxItem.kind, 'approval')
  assert.deepEqual(card.actions, { allow: true, deny: true })
  assert.equal(card.scope, 'once')
  assert.equal(answer, 'allow')
  assert.equal(Object.hasOwn(card, 'trajectoryId'), false)
  assert.equal(badSupported.state, 'supported')
  assert.equal(Object.keys(badPermission).length, 4)
  assert.equal(badAnswer, 'always')
})
