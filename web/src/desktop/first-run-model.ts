// Pure helpers for first-run gating, starter card selection, and incremental per-platform invites.
// Kept DOM-free so unit tests can lock down all six first-run decisions directly.

export interface FirstRunState {
  loaded: boolean
  rosterCount: number
  spaceCount: number
  messageCount: number
  inboxCount: number
  workCount: number
  savedCount: number
  view: string
  spaceId: string
}

export type PlatformInvitePhase = 'ready' | 'needs_login' | 'joining' | 'joined' | 'failed'

export interface PlatformStatusInput {
  platform: string
  installed: boolean
  problem?: string | null
  joinedPlatforms: ReadonlySet<string>
  joiningPlatforms: ReadonlySet<string>
  failedPlatforms: ReadonlyMap<string, string>
}

export interface JoinOutcome {
  platform: string
  ok: boolean
  error?: string
}

export interface InviteEntry {
  platform: string
  name: string
}

export interface InviteBatchState {
  joining: Set<string>
  names: Map<string, string>
  joined: Set<string>
  failed: Map<string, string>
  toastedFailures: Set<string>
}

export interface StaggeredInviteDriver {
  onJoined?: (fn: (outcome: JoinOutcome) => void) => () => void
  connectMembers: (input: { platforms: string[] }) => Promise<
    { ok: true; data: { results: JoinOutcome[] } } | { ok: false; error: string }
  >
  errorText: (code?: string) => string
  hasLobbyMember: () => boolean
  onLoad: () => Promise<unknown> | void
  onRender: () => void
  onFailureToast: (platformName: string, reason: string) => void
  onBatchError: (reason: string) => void
}

export function createInviteBatchState(): InviteBatchState {
  return {
    joining: new Set<string>(),
    names: new Map<string, string>(),
    joined: new Set<string>(),
    failed: new Map<string, string>(),
    toastedFailures: new Set<string>(),
  }
}

/**
 * True only for a brand-new user with zero members and zero existing history, rooms, works, or saved items.
 * Returning users whose members are temporarily offline or disconnected keep full navigation
 * so they can always inspect existing work and memories.
 */
export function isFreshFirstRun(state: FirstRunState): boolean {
  if (!state.loaded) return false
  return (
    state.rosterCount === 0 &&
    state.spaceCount <= 1 &&
    state.messageCount === 0 &&
    state.inboxCount === 0 &&
    state.workCount === 0 &&
    state.savedCount === 0
  )
}

/** Hide the Lobby composer until at least one member is present (or existing history exists). */
export function shouldHideComposer(state: FirstRunState): boolean {
  return isFreshFirstRun(state) && state.view === 'space' && state.spaceId === 'lobby'
}

/** Starter cards adapt to how many members are actually in the Lobby: 1 gets solo tasks, 2+ gets collaboration first. */
export function starterCardIds(memberCount: number): readonly ('check' | 'split' | 'ideas' | 'plan' | 'know')[] {
  return memberCount > 1 ? ['check', 'split', 'ideas'] : ['plan', 'know']
}

/** Read-only demo preview is only offered on the zero-installed-AI cold start. */
export function canShowDemoPreview(installedCount: number): boolean {
  return installedCount === 0
}

/** Compute per-platform status so each AI reports independently and whoever connects first shows joined at once. */
export function platformInvitePhase(input: PlatformStatusInput): PlatformInvitePhase {
  if (input.joinedPlatforms.has(input.platform)) return 'joined'
  if (input.joiningPlatforms.has(input.platform)) return 'joining'
  if (input.failedPlatforms.has(input.platform)) return 'failed'
  if (input.installed && input.problem) return 'needs_login'
  return 'ready'
}

/** Remaining platform display names still being verified after at least one member already joined. */
export function remainingJoiningNames(batch: InviteBatchState, rosterPlatforms: ReadonlySet<string>): string[] {
  return [...batch.joining]
    .filter((platform) => !rosterPlatforms.has(platform) && !batch.joined.has(platform))
    .map((platform) => batch.names.get(platform) || platform)
}

/**
 * Invites selected platforms concurrently and processes each platform's result as soon as `onJoined` fires,
 * so the fastest platform enters the Lobby immediately without waiting for slower ones.
 */
export async function runStaggeredInvite(
  batch: InviteBatchState,
  entries: InviteEntry[],
  driver: StaggeredInviteDriver,
): Promise<void> {
  if (batch.joining.size || !entries.length) return
  batch.failed.clear()
  batch.joined.clear()
  batch.toastedFailures.clear()
  const knownNames = new Map<string, string>()
  for (const entry of entries) {
    batch.joining.add(entry.platform)
    batch.names.set(entry.platform, entry.name)
    knownNames.set(entry.platform, entry.name)
  }
  driver.onRender()

  const applyOutcome = (outcome: JoinOutcome) => {
    if (!knownNames.has(outcome.platform)) return
    batch.joining.delete(outcome.platform)
    if (outcome.ok) {
      batch.failed.delete(outcome.platform)
      batch.joined.add(outcome.platform)
      // Refresh roster immediately so the first platform through unlocks the Lobby and composer right away.
      void driver.onLoad()
      // Any earlier failures that waited on the welcome card should now surface as toasts once the Lobby opens.
      for (const [platform, reason] of batch.failed) {
        if (!batch.toastedFailures.has(platform)) {
          batch.toastedFailures.add(platform)
          driver.onFailureToast(knownNames.get(platform) ?? platform, reason)
        }
      }
    } else {
      const reason = driver.errorText(outcome.error)
      batch.failed.set(outcome.platform, reason)
      if ((batch.joined.size > 0 || driver.hasLobbyMember()) && !batch.toastedFailures.has(outcome.platform)) {
        batch.toastedFailures.add(outcome.platform)
        driver.onFailureToast(knownNames.get(outcome.platform) ?? outcome.platform, reason)
      }
    }
    driver.onRender()
  }

  const stop = driver.onJoined?.(applyOutcome)
  try {
    const result = await driver.connectMembers({ platforms: entries.map((entry) => entry.platform) })
    batch.joining.clear()
    batch.names.clear()
    if (result.ok) {
      for (const one of result.data.results) {
        if (one.ok && !batch.joined.has(one.platform)) applyOutcome(one)
        else if (!one.ok && !batch.failed.has(one.platform)) applyOutcome(one)
      }
      // If a later platform succeeded, make sure any earlier failed platform was surfaced once.
      if (result.data.results.some((one) => one.ok)) {
        for (const [platform, reason] of batch.failed) {
          if (!batch.toastedFailures.has(platform)) {
            batch.toastedFailures.add(platform)
            driver.onFailureToast(knownNames.get(platform) ?? platform, reason)
          }
        }
      }
    } else if (result.error !== 'cancelled') {
      driver.onBatchError(driver.errorText(result.error))
    }
    await driver.onLoad()
    driver.onRender()
  } finally {
    stop?.()
  }
}
