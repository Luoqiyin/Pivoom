// Core side of the capability-driven session contract.
//
// Step 5 keeps the generic (platform, surface) registry and live desktop-link availability.
// Antigravity desktop's list/create/rename/text, repeated-media attachments, direct-surface
// approval observe/respond and per-conversation permission read/write are wired; only cancel
// stays disabled pending measurement. Existing CLI adapters keep their old calls and are not
// put in this table yet.
import type { DesktopLink } from '../shared/core.mts'
import type {
  CoreAttachmentLimits, CoreCapability, CoreCapabilityReason, CoreCapabilitySet,
  CoreSurfaceAvailability, CoreSurfaceContract, CoreSurfaceKind,
} from '../shared/session-contract.mts'

export type SessionSurfaceState = {
  desktopLink: DesktopLink
  desktopConnecting: boolean
}

export interface SessionSurfaceDefinition {
  platform: string
  surface: CoreSurfaceKind
  provider: string
  capabilities: CoreCapabilitySet
  attachmentLimits: CoreAttachmentLimits | null
  availability(state: SessionSurfaceState): CoreSurfaceAvailability
}

function reason(reason: CoreCapabilityReason | null): CoreCapabilityReason | null {
  return reason === null ? null : { code: reason.code, detail: reason.detail }
}

function capability(entry: CoreCapability): CoreCapability {
  return entry.state === 'supported'
    ? { state: 'supported', reason: null }
    : { state: entry.state, reason: reason(entry.reason)! }
}

function capabilitySet(set: CoreCapabilitySet): CoreCapabilitySet {
  return {
    listLoaded: capability(set.listLoaded),
    create: capability(set.create),
    rename: capability(set.rename),
    sendText: capability(set.sendText),
    attachments: {
      image: capability(set.attachments.image),
      video: capability(set.attachments.video),
      text: capability(set.attachments.text),
    },
    approvals: { observe: capability(set.approvals.observe), respond: capability(set.approvals.respond) },
    conversationPolicy: {
      readPreset: capability(set.conversationPolicy.readPreset),
      writePreset: capability(set.conversationPolicy.writePreset),
    },
    cancel: capability(set.cancel),
  }
}

function limits(entry: CoreAttachmentLimits | null): CoreAttachmentLimits | null {
  if (entry === null) return null
  return {
    transport: entry.transport,
    maxFilesPerMessage: entry.maxFilesPerMessage,
    maxMessageBytes: entry.maxMessageBytes,
    image: { mimeTypes: [...entry.image.mimeTypes], maxBytes: entry.image.maxBytes },
    video: {
      mimeTypes: [...entry.video.mimeTypes], maxBytes: entry.video.maxBytes,
      maxDurationSeconds: entry.video.maxDurationSeconds,
    },
    text: { mimeTypes: [...entry.text.mimeTypes], maxBytes: entry.text.maxBytes },
  }
}

/** Translate only the live DesktopLinks view into the contract availability. */
export function antigravityDesktopAvailability(link: DesktopLink, connecting: boolean): CoreSurfaceAvailability {
  if (!link.enabled) return { state: 'unavailable', reason: { code: 'switch_off', detail: null } }
  if (link.status === 'connected') return { state: 'available', reason: null }
  if (connecting) return { state: 'connecting', reason: null }
  const code = link.reason === 'app_not_running' ? 'app_not_running'
    : link.reason === 'unreachable' ? 'unreachable'
      : link.reason === 'no_supported_auth' ? 'not_connected' : 'unknown'
  return { state: 'unavailable', reason: { code, detail: null } }
}

/**
 * Human-readable native permission-preset names. Unknown/internal values return
 * null so the UI shows the raw native value rather than an invented label.
 * Request Review is stored as DEFAULT by the 2.42 UI; both enum spellings name
 * that same displayed preset, independent of the still-pending behavior check.
 */
const ANTIGRAVITY_PRESET_LABELS: Readonly<Record<string, string>> = Object.freeze({
  AGENT_PERMISSION_PRESET_DEFAULT: 'Request Review',
  AGENT_PERMISSION_PRESET_REQUEST_REVIEW: 'Request Review',
  AGENT_PERMISSION_PRESET_AUTO: 'Auto',
  AGENT_PERMISSION_PRESET_TURBO: 'Turbo',
})

export function nativePermissionPresetLabel(platform: string, value: string | null | undefined): string | null {
  if (platform !== 'agy' || typeof value !== 'string') return null
  return Object.prototype.hasOwnProperty.call(ANTIGRAVITY_PRESET_LABELS, value) ? ANTIGRAVITY_PRESET_LABELS[value]! : null
}

const deferred = (detail: string): CoreCapability => ({ state: 'disabled', reason: { code: 'disabled', detail } })
const textCapability = (): CoreCapability => ({ state: 'supported', reason: null })

/**
 * Core's own conservative limits for the only evidenced outbound shape: repeated `media`.
 * Image formats align with room image uploads (PNG, JPEG, WebP); these ceilings are product
 * limits, not measured platform maxima.
 */
export const ANTIGRAVITY_DESKTOP_LIMITS: CoreAttachmentLimits = {
  transport: 'media',
  maxFilesPerMessage: 4,
  maxMessageBytes: 8 * 1024 * 1024,
  image: { mimeTypes: ['image/png', 'image/jpeg', 'image/webp'], maxBytes: 2 * 1024 * 1024 },
  video: { mimeTypes: ['video/mp4'], maxBytes: 4 * 1024 * 1024, maxDurationSeconds: 15 },
  text: { mimeTypes: ['text/plain'], maxBytes: 64 * 1024 },
}

const antigravityDesktopDefinition: SessionSurfaceDefinition = {
  platform: 'agy',
  surface: 'desktop',
  provider: 'antigravity.desktop',
  capabilities: {
    listLoaded: textCapability(), create: textCapability(), rename: textCapability(), sendText: textCapability(),
    attachments: { image: textCapability(), video: textCapability(), text: textCapability() },
    approvals: { observe: textCapability(), respond: textCapability() },
    conversationPolicy: { readPreset: textCapability(), writePreset: textCapability() },
    cancel: deferred('agy.cancel_unverified'),
  },
  attachmentLimits: ANTIGRAVITY_DESKTOP_LIMITS,
  availability: ({ desktopLink, desktopConnecting }) => antigravityDesktopAvailability(desktopLink, desktopConnecting),
}

/**
 * Generic registry keyed by (platform, surface). Registration is code-owned, never
 * an IPC input. `list` returns fresh plain data so a caller cannot mutate a provider.
 */
export class SessionSurfaceRegistry {
  #definitions = new Map<string, SessionSurfaceDefinition>()

  register(definition: SessionSurfaceDefinition): this {
    if (!definition.platform || !definition.provider) throw new TypeError('surface definition needs platform and provider')
    const key = definition.platform + '\u0000' + definition.surface
    if (this.#definitions.has(key)) throw new TypeError('duplicate session surface: ' + definition.platform + '/' + definition.surface)
    this.#definitions.set(key, definition)
    return this
  }

  list(state: SessionSurfaceState): CoreSurfaceContract[] {
    return [...this.#definitions.values()].map(definition => ({
      schemaVersion: 1, provider: definition.provider, platform: definition.platform, surface: definition.surface,
      availability: { ...definition.availability(state) },
      capabilities: capabilitySet(definition.capabilities),
      attachmentLimits: limits(definition.attachmentLimits),
    }))
  }
}

export function createSessionSurfaceRegistry(): SessionSurfaceRegistry {
  return new SessionSurfaceRegistry().register(antigravityDesktopDefinition)
}
