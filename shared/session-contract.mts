// v0.1 · core ↔ UI contract for desktop surfaces and unified session permissions.
// Step 6: CoreSurfaceContract / CoreSurfaceContracts, conversation/text operations,
// CoreSurfaceStagedAttachment, CoreSurfaceApprovalCard/CoreApprovalResult and
// CoreSurfacePermissionEntry/CorePermissionStatus are returned by real core calls
// (`sessionContracts`, surface conversations/send/attachments/approvals and
// `surfacePermissions`/`surfaceWritePermission`). Step 6 binds a desktop conversation
// as a room member via `desktopMemberBind`; dispatch then uses that member's stored
// four-tier permission (same native turns and approval cards). This file imports only types.
//
// Scope: capability declarations, their current availability/reasons, outbound attachment
// limits, a conversation's native-permission status, and the unified approval card.
// Opaque ids are never parsed. No native conversation id, trajectory id, step index, CSRF
// token, program path, raw permission callback or always-allow choice crosses this boundary.

import type { AttemptId, InboxItem, MemberId, MessageId, SpaceId, Time } from './core.mts'

// ---- capability table ----

/** CLI (ACP or a native CLI adapter) and a platform's own desktop surface are different providers. */
export type CoreSurfaceKind = 'cli' | 'desktop'

/** A provider is registered by (platform, surface), never by platform alone. */
export interface CoreSurfaceAddress {
  platform: string
  surface: CoreSurfaceKind
}

/**
 * Why a capability or surface is not usable right now. `detail` is a short, already-sanitised
 * display sentence (may be null); it never carries a raw platform error, account, token or path.
 */
export type CoreCapabilityReasonCode =
  | 'switch_off'              // desktop link is off
  | 'not_connected'           // not connected yet
  | 'not_installed'           // provider/application not found
  | 'app_not_running'         // desktop program is not running
  | 'unreachable'             // local service cannot be reached
  | 'version_unsupported'     // only an unverified/unsupported platform version was found
  | 'unsupported_on_surface'  // this capability does not exist on this (platform, surface)
  | 'not_verified'            // exists/claimed, but not proved for this provider/version
  | 'disabled'                // turned off or blocked by policy
  | 'unknown'                 // cause cannot be established safely

export interface CoreCapabilityReason {
  code: CoreCapabilityReasonCode
  detail: string | null
}

/**
 * `supported` is a declaration backed by evidence for this provider/version; it is not a
 * statement that the surface is connected now (see CoreSurfaceAvailability). Any other state
 * carries a non-null reason. Only `supported` may become clickable, and only while available.
 */
export type CoreCapability =
  | { state: 'supported'; reason: null }
  | { state: 'unavailable' | 'unverified' | 'disabled'; reason: CoreCapabilityReason }

/** Current state of this surface as a whole. Declared capabilities stay visible when it is down. */
export type CoreSurfaceAvailability =
  | { state: 'available'; reason: null }
  | { state: 'connecting'; reason: null }
  | { state: 'unavailable'; reason: CoreCapabilityReason }

/**
 * The complete first-version capability table. A provider publishes every key with its real
 * evidence state; the page does not assume a capability from a platform name.
 *
 * `listLoaded` means only conversations the desktop program has loaded this time, not all history.
 * `attachments` and `approvals` use evidence for each sub-capability independently.
 */
export interface CoreCapabilitySet {
  listLoaded: CoreCapability
  create: CoreCapability
  rename: CoreCapability
  sendText: CoreCapability
  attachments: {
    image: CoreCapability
    video: CoreCapability
    text: CoreCapability
  }
  approvals: {
    observe: CoreCapability
    respond: CoreCapability
  }
  conversationPolicy: {
    readPreset: CoreCapability
    writePreset: CoreCapability
  }
  cancel: CoreCapability
}

/** One row of the capability-driven UI: what this (platform, surface) can do and whether it is usable now. */
export interface CoreSurfaceContract extends CoreSurfaceAddress {
  schemaVersion: 1
  /** Stable provider id for diagnostics/debugging; never a path, executable or credential. */
  provider: string
  availability: CoreSurfaceAvailability
  capabilities: CoreCapabilitySet
  /** Null when this provider has no outbound media-attachment channel; limits are about original files. */
  attachmentLimits: CoreAttachmentLimits | null
}

/** Read reply for `sessionContracts`: the capability-driven surface rows in registry order. */
export interface CoreSurfaceContracts {
  surfaces: CoreSurfaceContract[]
}

// ---- surface conversation operations (core step 2: list loaded / create / rename / text) ----

/** State of a loaded native conversation as far as its summary proves. Only `idle` is safe for a new text send. */
export type CoreConversationState = 'idle' | 'busy' | 'waiting' | 'unknown'

/**
 * One conversation the native program has loaded right now. `conversationRef` is core's
 * opaque handle to the native conversation; UI passes it back to the surface calls below
 * and never sees or constructs the native conversation/trajectory id.
 * title is sanitised single-line text or null when the native summary has none.
 * workspace is a local folder for display only, null if absent/unparseable.
 */
export interface CoreConversationSummary {
  conversationRef: string
  /** Member currently bound to this desktop conversation, or null when unbound. */
  memberId: string | null
  title: string | null
  state: CoreConversationState
  createdAt: Time | null
  lastUsedAt: Time | null
  workspace: string | null
  stepCount: number | null
}

export interface CoreConversationList {
  conversations: CoreConversationSummary[]
}

/**
 * One original file staged in core memory for a surface send. The page uploads raw bytes
 * through `surfaceAddAttachment`; core (never the page) checks and base64-encodes the native
 * `media` array. `attachmentId` is an opaque handle for this connected generation only.
 * kind/mediaType/size/durationSeconds are validated against `attachmentLimits`.
 */
export interface CoreSurfaceStagedAttachment {
  attachmentId: string
  name: string
  kind: CoreMediaAttachmentKind
  mediaType: string
  /** Original decoded file byte count. */
  size: number
  /** Parsed MP4 presentation duration for video, otherwise null. */
  durationSeconds: number | null
}

export type CoreSendState = 'replied' | 'withheld' | 'failed' | 'unknown_outcome'

/**
 * - mixed_user_input: another new USER_INPUT appeared in this turn; any reply is not published.
 * - waiting_permission: turn stopped at a native approval wait; not answered by this text-only step.
 * - error_step: native turn ended with ERROR_MESSAGE.
 * - timeout / connection_lost / platform_error: no usable terminal reply could be established.
 */
export type CoreSendReason = 'mixed_user_input' | 'waiting_permission' | 'error_step' | 'timeout' | 'connection_lost' | 'platform_error'

/**
 * Result of one `surfaceSendText` attempt. Only state='replied' carries replyText (the last
 * non-empty completed planner response of the attributed turn); all other states have null.
 * `reason` is null exactly for replied. An unknown/withheld/failed result is never retried by core.
 * `clientRequestId` is the caller's idempotency key for the life of this core process:
 * same id + same input returns this result without a second native send; same id + different
 * input is a request_conflict error. Core does not persist this map across a process restart.
 */
export interface CoreSendResult {
  clientRequestId: string
  conversationRef: string
  state: CoreSendState
  replyText: string | null
  reason: CoreSendReason | null
  elapsedMs: number
}

// ---- outbound attachment limits (Antigravity media array) ----

export type CoreMediaAttachmentKind = 'image' | 'video' | 'text'

/** One accepted kind. Values are core's own conservative, enforced limits, not claims of the platform maximum. */
export interface CoreMediaAttachmentLimit {
  /** Exact MIME types accepted on the wire. Empty when this kind is unavailable. */
  mimeTypes: string[]
  /** Maximum original (decoded) file size in bytes; 0 when this kind is unavailable. */
  maxBytes: number
}

export interface CoreVideoAttachmentLimit extends CoreMediaAttachmentLimit {
  /** Maximum clip duration in whole seconds; 0 when video is unavailable. */
  maxDurationSeconds: number
}

/**
 * Limits for one outgoing message's native attachments. Core encodes the files in memory as the
 * repeated `media` array; the page only validates/previews and passes the selected local files.
 * Sizes count the original files, not their base64 text or HTTP framing.
 */
export interface CoreAttachmentLimits {
  transport: 'media'
  /** Maximum number of files across all three kinds in one message. */
  maxFilesPerMessage: number
  /** Maximum sum of original file bytes across all attachments in one message. */
  maxMessageBytes: number
  image: CoreMediaAttachmentLimit
  video: CoreVideoAttachmentLimit
  text: CoreMediaAttachmentLimit
}

// ---- conversation permission status ----

/**
 * - managed: core wrote this conversation's preset and the latest read-back equals the expected value.
 * - changed_by_user: a preset is observed and differs from the value core expects for this conversation.
 * - unknown: no baseline (never managed by core), or the native value is absent and may inherit global.
 * - unavailable: this provider cannot read/write the conversation's preset, or the read failed.
 */
export type CorePermissionState = 'managed' | 'changed_by_user' | 'unknown' | 'unavailable'

/**
 * The five-field permission projection for one pivot-managed native conversation.
 * Antigravity stores actual/expected as the native enum string (for example Request Review as
 * "AGENT_PERMISSION_PRESET_DEFAULT"); other providers use their own opaque native value.
 *
 * - expected: value core last wrote and read back as its baseline; null when there is no baseline.
 * - actual: last observed native value; null when absent/unreadable. UI displays it as data, never parses it.
 * - expectedLabel / actualLabel (optional): core's human-readable name for that native value, or null
 *   when core has no label. When absent or null the UI shows the raw expected/actual value instead.
 * - platformLooser: true when the platform can auto-allow something the member's pivot tier needs
 *   to decide or refuse; false only when known not looser; null when it cannot be determined.
 * - warning: complete user-facing text to show verbatim, or null. When platformLooser is true it
 *   MUST contain 「平台的设置比枢间松，枢间管不住」. changed_by_user also has its own warning.
 *   When both apply, warning contains both explanations.
 *
 * A changed baseline is never silently rewritten. The UI may ask the user explicitly to restore it.
 */
export interface CorePermissionStatus {
  state: CorePermissionState
  expected: string | null
  actual: string | null
  expectedLabel?: string | null
  actualLabel?: string | null
  platformLooser: boolean | null
  warning: string | null
}

// ---- unified approval card ----

/**
 * The approval variant already carried by InboxItem (item_id, space_id, member_id, attempt_id,
 * message_id, created_at) with the extra display/action fields needed by a desktop native
 * permission request. It lives in the existing 「待我处理」 list; there is no second approval switch.
 *
 * `item_id` is the opaque one-request handle the UI uses for allow/deny; no native trajectory id,
 * step index, cascade id, challenge, permission callback or always-allow option is exposed.
 * The UI shows actions only while this card is present and not locally sending; after an unknown
 * result it must not offer a retry. Core revalidates the still-waiting request before every answer.
 */
export type CoreApprovalCard = Extract<InboxItem, { kind: 'approval' }> & {
  /** Which provider asked. `cli` cards may offer only the existing review/refuse flow in the first version. */
  platform: string
  surface: CoreSurfaceKind
  /** Normalised display labels, never raw native tool names or paths with credentials. */
  tool: string
  title: string
  /** What exactly is requested, already summarised safely for display on the card. */
  detail: string
  /** Optional platform explanation ('' if none). Display only. */
  note: string
  /** Whether this card currently offers each in-place answer. For a desktop native request both are true. */
  actions: {
    allow: boolean
    deny: boolean
  }
  /** Answers apply to this one still-waiting request only; permanent approval is never offered. */
  scope: 'once'
}

/** The only two answers a user may give to one approval card; neither is an always-allow choice. */
export type CoreApprovalAnswer = 'allow' | 'deny'

/**
 * Direct surface approval card returned by `surfaceApprovals` while a `surfaceSendText` turn is
 * waiting. It has every CoreApprovalCard field plus the surface conversation/request association.
 * Until desktop sends are wired into member dispatch, the Inbox association fields are stable
 * surface-layer placeholders (`space_id`/`member_id` are 'desktop-surface', attempt/message IDs
 * are random opaque UUIDs), not existing room/member records; do not use them to navigate.
 */
export interface CoreSurfaceApprovalCard extends CoreApprovalCard {
  conversationRef: string
  clientRequestId: string
}

export interface CoreSurfaceApprovalList {
  approvals: CoreSurfaceApprovalCard[]
}

export type CoreApprovalResultState = 'answered' | 'not_pending' | 'failed' | 'unknown_outcome'
export type CoreApprovalResultReason =
  'resolved_elsewhere' | 'changed' | 'not_answerable' | 'connection_lost' | 'platform_error' | 'native_rejected'

/**
 * Result of one explicit allow/deny click. `answered` means the native Handle call returned 2xx
 * once; it is not a promise that the blocked operation ultimately succeeded. `not_pending` means
 * no native answer was sent. `failed` is an explicit native rejection; `unknown_outcome` is a
 * transport failure after invocation. Neither failed nor unknown is retryable with the same card.
 */
export interface CoreApprovalResult {
  itemId: string
  answer: CoreApprovalAnswer
  state: CoreApprovalResultState
  reason: CoreApprovalResultReason | null
}

/** Only preset the first version writes to an Antigravity conversation (its canonical Request Review value). */
export type CoreRequestedPermissionPreset = 'request_review'

export interface CoreSurfacePermissionEntry {
  conversationRef: string
  status: CorePermissionStatus
}

export interface CoreSurfacePermissions {
  permissions: CoreSurfacePermissionEntry[]
}

export interface CoreSurfacePermissionUpdate {
  permission: CoreSurfacePermissionEntry
}
