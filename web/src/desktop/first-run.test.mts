import assert from 'node:assert/strict'
import fs from 'node:fs'
import test from 'node:test'
import {
  canShowDemoPreview,
  createInviteBatchState,
  isFreshFirstRun,
  platformInvitePhase,
  remainingJoiningNames,
  runStaggeredInvite,
  shouldHideComposer,
  starterCardIds,
  type FirstRunState,
  type JoinOutcome,
} from './first-run-model.ts'

const base: FirstRunState = {
  loaded: true,
  rosterCount: 0,
  spaceCount: 1,
  messageCount: 0,
  inboxCount: 0,
  workCount: 0,
  savedCount: 0,
  view: 'space',
  spaceId: 'lobby',
}

test('fresh first-run hides composer and trims nav only for brand-new zero-member users', () => {
  assert.equal(isFreshFirstRun(base), true)
  assert.equal(shouldHideComposer(base), true)
  // Before core loads, do not misclassify as fresh first-run.
  assert.equal(isFreshFirstRun({ ...base, loaded: false }), false)
  // As soon as the first member joins, full navigation and composer return immediately.
  assert.equal(isFreshFirstRun({ ...base, rosterCount: 1 }), false)
  assert.equal(shouldHideComposer({ ...base, rosterCount: 1 }), false)
})

test('returning users with existing history, rooms, works, or saved items keep full navigation even with 0 active members', () => {
  assert.equal(isFreshFirstRun({ ...base, messageCount: 1 }), false)
  assert.equal(isFreshFirstRun({ ...base, spaceCount: 2 }), false)
  assert.equal(isFreshFirstRun({ ...base, workCount: 1 }), false)
  assert.equal(isFreshFirstRun({ ...base, inboxCount: 1 }), false)
  assert.equal(isFreshFirstRun({ ...base, savedCount: 1 }), false)
  assert.equal(shouldHideComposer({ ...base, messageCount: 1 }), false)
})

test('starter cards adapt to member count: 1 gets solo starters, 2+ leads with write-and-review collaboration', () => {
  assert.deepEqual(starterCardIds(1), ['plan', 'know'])
  assert.deepEqual(starterCardIds(2), ['check', 'split', 'ideas'])
  assert.deepEqual(starterCardIds(4), ['check', 'split', 'ideas'])
})

test('read-only demo preview is only shown when zero installed AIs are detected', () => {
  assert.equal(canShowDemoPreview(0), true)
  assert.equal(canShowDemoPreview(1), false)
  assert.equal(canShowDemoPreview(3), false)
})

test('per-platform invite phases report independently so fast platforms show joined while others keep verifying', () => {
  const joined = new Set(['agy'])
  const joining = new Set(['agy', 'claude'])
  const failed = new Map([['codex', '未登录']])
  assert.equal(platformInvitePhase({ platform: 'agy', installed: true, joinedPlatforms: joined, joiningPlatforms: joining, failedPlatforms: failed }), 'joined')
  assert.equal(platformInvitePhase({ platform: 'claude', installed: true, joinedPlatforms: joined, joiningPlatforms: joining, failedPlatforms: failed }), 'joining')
  assert.equal(platformInvitePhase({ platform: 'codex', installed: true, joinedPlatforms: joined, joiningPlatforms: joining, failedPlatforms: failed }), 'failed')
  assert.equal(platformInvitePhase({ platform: 'dsh', installed: true, problem: 'not_signed_in', joinedPlatforms: joined, joiningPlatforms: joining, failedPlatforms: failed }), 'needs_login')
  assert.equal(platformInvitePhase({ platform: 'dsh', installed: true, joinedPlatforms: new Set(), joiningPlatforms: new Set(), failedPlatforms: new Map() }), 'ready')
})

test('staggered invite lets the fastest platform open the Lobby while a slower platform is still pending', async () => {
  const batch = createInviteBatchState()
  const hook: { emit: ((outcome: JoinOutcome) => void) | null } = { emit: null }
  let resolveSlow!: (value: { ok: true; data: { results: JoinOutcome[] } }) => void
  const slowPromise = new Promise<{ ok: true; data: { results: JoinOutcome[] } }>((resolve) => { resolveSlow = resolve })

  const roster = new Set<string>()
  const toasts: Array<{ name: string; reason: string }> = []
  let loadCalls = 0
  let renders = 0

  const invitePromise = runStaggeredInvite(
    batch,
    [
      { platform: 'agy', name: 'Antigravity' },
      { platform: 'codex', name: 'Codex' },
      { platform: 'claude', name: 'Claude Code' },
    ],
    {
      onJoined: (fn) => { hook.emit = fn; return () => { hook.emit = null } },
      connectMembers: () => slowPromise,
      errorText: (code) => `err:${code ?? 'unknown'}`,
      hasLobbyMember: () => roster.size > 0,
      onLoad: () => {
        loadCalls += 1
        for (const p of batch.joined) roster.add(p)
      },
      onRender: () => { renders += 1 },
      onFailureToast: (name, reason) => { toasts.push({ name, reason }) },
      onBatchError: () => { throw new Error('unexpected batch error') },
    },
  )

  // All three start in joining state while connectMembers is still pending.
  assert.equal(batch.joining.size, 3)
  assert.ok(hook.emit)

  // Fast platform succeeds first — BEFORE slowPromise resolves!
  hook.emit({ platform: 'agy', ok: true })
  assert.equal(loadCalls, 1)
  assert.equal(roster.has('agy'), true)
  const midState: FirstRunState = { ...base, rosterCount: roster.size }
  assert.equal(isFreshFirstRun(midState), false, 'first platform through immediately leaves fresh first-run')
  assert.equal(shouldHideComposer(midState), false, 'composer unlocks while slower platforms are still verifying')
  assert.deepEqual(remainingJoiningNames(batch, roster), ['Codex', 'Claude Code'])
  assert.equal(platformInvitePhase({ platform: 'agy', installed: true, joinedPlatforms: roster, joiningPlatforms: batch.joining, failedPlatforms: batch.failed }), 'joined')
  assert.equal(platformInvitePhase({ platform: 'claude', installed: true, joinedPlatforms: roster, joiningPlatforms: batch.joining, failedPlatforms: batch.failed }), 'joining')

  // Second platform fails while third is still pending — reports immediately, does not block Lobby.
  hook.emit({ platform: 'codex', ok: false, error: 'not_signed_in' })
  assert.equal(toasts.length, 1)
  assert.deepEqual(toasts[0], { name: 'Codex', reason: 'err:not_signed_in' })
  assert.deepEqual(remainingJoiningNames(batch, roster), ['Claude Code'])
  assert.equal(platformInvitePhase({ platform: 'codex', installed: true, joinedPlatforms: roster, joiningPlatforms: batch.joining, failedPlatforms: batch.failed }), 'failed')

  // Slow platform finally resolves.
  hook.emit({ platform: 'claude', ok: true })
  resolveSlow({
    ok: true,
    data: {
      results: [
        { platform: 'agy', ok: true },
        { platform: 'codex', ok: false, error: 'not_signed_in' },
        { platform: 'claude', ok: true },
      ],
    },
  })
  await invitePromise

  assert.equal(batch.joining.size, 0)
  assert.equal(roster.has('claude'), true)
  assert.equal(toasts.length, 1, 'failure toast is never duplicated when the final batch resolves')
  assert.ok(renders >= 4)
})

test('staggered invite handles user cancellation silently without error toasts', async () => {
  const batch = createInviteBatchState()
  const batchErrors: string[] = []
  await runStaggeredInvite(
    batch,
    [{ platform: 'agy', name: 'Antigravity' }],
    {
      onJoined: () => () => {},
      connectMembers: async () => ({ ok: false, error: 'cancelled' }),
      errorText: (code) => String(code),
      hasLobbyMember: () => false,
      onLoad: () => {},
      onRender: () => {},
      onFailureToast: () => { throw new Error('no failure toast on cancel') },
      onBatchError: (reason) => { batchErrors.push(reason) },
    },
  )
  assert.equal(batch.joining.size, 0)
  assert.deepEqual(batchErrors, [])
})

test('start language packs state data flow & permissions honestly and omit static free-tier pricing claims', () => {
  const zh = JSON.parse(fs.readFileSync(new URL('../../../design/i18n/zh/start.json', import.meta.url), 'utf8')) as Record<string, string>
  const en = JSON.parse(fs.readFileSync(new URL('../../../design/i18n/en/start.json', import.meta.url), 'utf8')) as Record<string, string>
  assert.match(zh['start.sub']!, /账号和额度/)
  assert.match(zh['start.sub']!, /AI 平台/)
  assert.match(zh['start.sub']!, /查看和修改/)
  assert.doesNotMatch(zh['start.sub']!, /动手前先问你/)
  assert.match(en['start.sub']!, /accounts and quotas/i)
  assert.match(en['start.sub']!, /AI platforms/i)
  assert.doesNotMatch(en['start.sub']!, /ask before they act/i)
  for (const key of ['start.need.claude', 'start.need.codex', 'start.need.agy', 'start.need.dsh']) {
    assert.doesNotMatch(zh[key]!, /免费|付费/, `zh ${key} must not hardcode free/paid pricing`)
    assert.doesNotMatch(en[key]!, /\bfree\b|\bpaid\b/i, `en ${key} must not hardcode free/paid pricing`)
  }
})
