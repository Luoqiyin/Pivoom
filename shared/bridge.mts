// What the shell's preloads put on the page: window.desktop for the main UI, window.approval and
// window.connecting for the shell's own two trusted windows. Types only.
//
// Tokens, the core's address, program paths and anything that allows a request never cross this line.

import type {
  AllowedItem, AttachmentId, AttachmentMeta, CoreEvent, Health, InboxItem, KnownCoreCode, Look, MemberId, MemoryCard, MemoryDetail, MemoryScope, MemoryState,
  MemorySettings, Message, MessageId, NativeView, PlatformEntry, SessionAssignmentState, SessionPinNewResult, SessionList, Settings, Snapshot, Space, SpaceHead,
  CustomizationKey, CustomizationLayer, CustomizationOverride, CustomizationEffectiveItem, CustomizationOverrideList, SessionCustomizationView,
  BoardItem, BoardView, SpaceId, SpaceList, StagedAttachment, StorageInfo, Task, Tier, DigestEntry, RunningTurn, ScheduledTask, ScheduleFields, RoomRemoval, WorkbenchEntry, WorkId, WorkItem, PlanStep, InterjectResult, MemberModelsView, MemberUsageView, DesktopModelView,
} from './core.mts'
import type {
  CoreConversationList, CoreConversationSummary,
  CoreRequestedPermissionPreset, CoreSurfaceContracts, CoreSurfaceKind,
  CoreSurfacePermissions, CoreSurfacePermissionUpdate,
} from './session-contract.mts'
import type { ProcessSummary, ProcessView, StepDetail, TranslatorState } from './process.mts'

export type NamedFileAsk = { space_id: SpaceId; name: string; message_id?: string; attempt_id?: string; event_id?: string }
export type NamedFile = { path: string; name: string; size: number; modified: string; kind: 'text' | 'image' | 'folder' | 'other'; text?: string; truncated?: boolean; image?: string; media?: string }

// ---- results ----

/** Codes the shell itself gives, before or instead of the core's own. */
export type ShellError =
  | 'unknown_call' | 'invalid_input' | 'core_unavailable' | 'core_restarted' | 'core_unreachable'
  | 'response_too_large' | 'bad_response' | 'timeout' | 'core_error' | 'forbidden'

/** The shell passes on any well-formed code from the core, so a caller may still meet one not listed yet. */
export type ErrorCode = ShellError | KnownCoreCode | (string & {})

/** A core call never rejects: it resolves to one of these. status is the HTTP status, 0 when none came. */
export type CallResult<T> =
  | { ok: true; status: number; data: T }
  | { ok: false; status: number; error: ErrorCode; field?: string }

/** A command to the core or a step through the shell's own dialogs. */
export type CommandResult<T = CommandData> =
  | { ok: true; data: T }
  | { ok: false; error: ErrorCode | 'cancelled' | 'command_unconfirmed' | 'request_closed'; field?: string }

export type ConnectSeveralResult =
  | { ok: true; data: { results: { platform: string; ok: boolean; error?: string }[] } }
  | { ok: false; error: string }

/** What the core says back to a command: only these fields pass the shell. */
export interface CommandData {
  state?: string
  reason?: string | null
  earliest?: string
  allow?: boolean
  tier?: Tier
  member_id?: MemberId
  display_name?: string
  /** A desktop link as it now stands, after desktop.link. */
  enabled?: boolean
  status?: string
  revision?: number
  /** Trusted session.assign result: the user directive after a native confirmation. */
  assignment?: SessionAssignmentState['assignment']
  effective?: SessionAssignmentState['effective']
  /** What the user allowed for good, after listAllowed. */
  items?: AllowedItem[]
}

/** What the user does on the board. Text is one line; `done` says what has to be true at the end. */
export type BoardChange =
  | { action: 'idea'; client_request_id: string; text: string; space_id?: SpaceId; message_id?: MessageId | null }
  | { action: 'todo'; client_request_id: string; text?: string; space_id?: SpaceId; message_id?: MessageId | null; from?: string | null; done?: string[]; goal_id?: string | null; owner_id?: MemberId | null; external?: boolean }
  | { action: 'goal'; client_request_id: string; text: string; space_id?: SpaceId; message_id?: MessageId | null; done?: string[]; lead_id?: MemberId | null; parent_id?: string | null }
  /** Takes an idea to a room, as the user's own message. */
  | { action: 'talk'; client_request_id: string; item_id: string; generation: number; space_id?: SpaceId; body?: string; mentioned_member_ids?: MemberId[] }
  /** Gives a to-do to a member, who leads it from there. */
  | { action: 'start'; client_request_id: string; item_id: string; generation: number; owner_id?: MemberId }
  | { action: 'edit'; item_id: string; generation: number; text?: string; done?: string[]; goal_id?: string | null; owner_id?: MemberId | null; external?: boolean; lead_id?: MemberId | null; parent_id?: string | null; auto?: boolean; before?: string | null }
  /** `allow`: a to-do that sends or pays something may be begun by itself. */
  | { action: 'agree' | 'allow' | 'reopen' | 'reached' | 'resume' | 'release'; item_id: string; generation: number }
  /** Agrees to all that was put up under a goal, and has members put to it unless `auto` is false. */
  | { action: 'agree_all'; item_id: string; generation: number; auto?: boolean }
  | { action: 'drop' | 'shelve'; item_id: string; generation: number; reason?: string }
  /** The same for a matter already under way. */
  | { action: 'shelve' | 'resume' | 'release'; work_id: WorkId; space_id: SpaceId; generation: number; reason?: string }
  | { action: 'attach'; work_id: WorkId; space_id: SpaceId; generation: number; goal_id: string | null }

/** Deduplicated is true when the same client_request_id came before: the earlier result is returned. */
type Once<T> = T & { deduplicated: boolean }

// ---- the calls: name → [input, data] ----

export interface CoreCalls extends ModelCoreCalls {
  health: [{}, Health]
  listSpaces: [{}, SpaceList]
  /** The newest messages, or the ones before a given message. */
  snapshot: [{ space_id: SpaceId; before?: MessageId | null }, Snapshot]
  readMessage: [{ space_id: SpaceId; message_id: MessageId }, { message: Message }]
  markRead: [{ space_id: SpaceId; message_id: MessageId }, { space: Space }]
  /** `ended`: those the user closed after something was handed in, newest first. */
  getWorkbench: [{}, { works: WorkbenchEntry[]; ended: WorkbenchEntry[]; running: RunningTurn[]; digest: DigestEntry[] }]
  /** Goals, settled to-dos nobody has begun, and ideas. */
  getBoard: [{}, BoardView]
  controlBoard: [BoardChange, { item?: BoardItem; work?: WorkItem; message?: Message; deduplicated?: boolean; merged?: boolean }]
  listSchedules: [{}, { items: ScheduledTask[] }]
  /** The user's own changes. What a member asks for goes through its answer, not through here. */
  controlSchedule: [
    | ({ action: 'create'; client_request_id: string } & ScheduleFields)
    | ({ action: 'update'; schedule_id: string; generation: number } & ScheduleFields)
    | { action: 'pause' | 'resume' | 'remove' | 'run_now'; schedule_id: string; generation: number }
    | { action: 'retry' | 'settle'; schedule_id: string; generation: number; scheduled_for: number },
    { schedule?: ScheduledTask; removed?: boolean },
  ]
  listWork: [{ space_id: SpaceId }, { items: WorkItem[] }]
  createRoom: [{
    client_request_id: string; title: string; summary?: string; visibility: 'all' | 'members'
    member_ids: MemberId[]; source?: { space_id: SpaceId; message_id: MessageId } | null
  }, Once<{ space: Space }>]
  /** Either one of the named moves, or new values for a room's own fields. */
  updateSpace: [
    | { space_id: SpaceId; action: 'invite' | 'join' | 'leave' | 'pause' | 'resume' | 'archive' | 'reopen'; member_id?: MemberId | null }
    | { space_id: SpaceId; action?: undefined; revision: number; title?: string; summary?: string; pinned?: boolean; quiet?: boolean },
    { space: Space },
  ]
  listInbox: [{}, { items: InboxItem[] }]
  /** look: search the machine again first, for programs installed while Pivoom runs. */
  listPlatforms: [{ look?: boolean }, { platforms: PlatformEntry[] }]
  /** Capability-driven (platform, surface) table; read-only and safe to poll/refetch after link changes. */
  sessionContracts: [{}, CoreSurfaceContracts]
  /** Read-only desktop conversations. conversationRef is opaque and only valid while its surface/core generation lives. */
  surfaceConversations: [{ platform: string; surface: CoreSurfaceKind }, CoreConversationList]
  /** User renames their own desktop conversation. Sending/creating/attachments belong to member carriers, not the page. */
  surfaceRenameConversation: [{ platform: string; surface: CoreSurfaceKind; conversationRef: string; title: string }, { conversation: CoreConversationSummary }]
  /** Current per-conversation native preset status, using core's own managed baseline when one exists. */
  surfacePermissions: [{ platform: string; surface: CoreSurfaceKind }, CoreSurfacePermissions]
  /** Write the one approved canonical Request Review preset and read it back; never touches global settings. */
  surfaceWritePermission: [{ platform: string; surface: CoreSurfaceKind; conversationRef: string; preset: CoreRequestedPermissionPreset }, CoreSurfacePermissionUpdate]
  /** User-defined session directive for one member in one room. Absent means ordinary member self-choice. */
  readSessionAssignment: [{ space_id: SpaceId; member_id: MemberId }, SessionAssignmentState]
  setSessionAssignment: [{ space_id: SpaceId; member_id: MemberId; session_key: string; locked: boolean; expected_revision: number }, SessionAssignmentState]
  cancelSessionAssignment: [{ space_id: SpaceId; member_id: MemberId; expected_revision: number }, SessionAssignmentState]
  /** One user custom action: core creates/names/registers a hub session of the chosen surface and assigns it (optionally locked). */
  sessionPinNew: [{ member_id: MemberId; space_id: SpaceId; surface: 'cli' | 'desktop'; lock?: boolean; purpose?: string; expected_revision?: number }, SessionPinNewResult]
  /** Layered customization (global → platform → member → member×room). Risky values are refused here; main process uses writeSessionCustomizationTrusted. */
  readSessionCustomization: [{ member_id?: MemberId; space_id?: SpaceId; platform?: string }, SessionCustomizationView]
  /** One setting's effective value and the exact layer/default that supplied it. */
  readSessionCustomizationItem: [{ key: CustomizationKey; member_id?: MemberId; space_id?: SpaceId; platform?: string }, CustomizationEffectiveItem]
  /** All separately customized places (optionally one key), for "另有 N 处单独改过". */
  listSessionCustomizationOverrides: [{ key?: CustomizationKey }, CustomizationOverrideList]
  writeSessionCustomization: [{ key: CustomizationKey; value: string; layer: CustomizationLayer; platform?: string; member_id?: MemberId; space_id?: SpaceId; expected_revision?: number }, { override: CustomizationOverride }]
  clearSessionCustomization: [{ key: CustomizationKey; layer: CustomizationLayer; platform?: string; member_id?: MemberId; space_id?: SpaceId; expected_revision?: number }, { cleared: boolean; key: CustomizationKey; layer: CustomizationLayer; revision: number }]
  search: [{ q: string }, { messages: Message[] }]
  dataInfo: [{}, StorageInfo]
  getSettings: [{}, Settings]
  /** Only what is changed. null goes back to the default. */
  updateSettings: [{
    quota_limits?: Record<string,number|null>
    quota_override?: Record<string,string|null>
    names?: { human?: string | null; members?: Record<MemberId, string | null> | null }
    notify?: { desktop?: boolean | null; rooms?: 'dot' | 'none' | null; member_rooms?: boolean | null }
    roles?: { members?: Record<MemberId, string | null> }
    looks?: { members?: Record<MemberId, Look | null> }
  }, Settings]
  openDirect: [{ peer_id: MemberId }, { space: SpaceHead }]
  /** Who is woken is the core's decision, from the mentions and its own rules. */
  postMessage: [{
    space_id: SpaceId; client_request_id: string; body?: string; attachment_ids?: AttachmentId[] | null
    private_memory?: boolean; reply_to_message_id?: MessageId | null; mentioned_member_ids?: MemberId[] | null
    /** Which option of the quoted question the user picked, counted from 0. */
    pick?: number
    /** Starts it as a project: the one member mentioned leads it, and lays out the steps unless they are given here. */
    plan?: { steps?: PlanStep[] }
  }, Once<{ message: Message }>]
  /** Puts a waiting message into the turn each member it waits for is at, instead of after it. */
  interjectMessage: [{ space_id: SpaceId; message_id: MessageId; member_id?: MemberId }, { results: InterjectResult[] }]
  withdrawMessage: [{ space_id: SpaceId; message_id: MessageId }, Once<{ withdrawn: true }>]
  addAttachment: [{ space_id: SpaceId; name: string; bytes: Uint8Array }, { attachment: AttachmentMeta }]
  readAttachment: [{ space_id: SpaceId; attachment_id: AttachmentId }, { bytes: Uint8Array; media_type: string }]
  stagedAttachments: [{ space_id: SpaceId }, { attachments: StagedAttachment[] }]
  discardAttachment: [{ space_id: SpaceId; attachment_id: AttachmentId }, { discarded: true }]
  dismissQuestion: [{ space_id: SpaceId; message_id: MessageId }, { message: Message }]
  registerTask: [{ space_id: SpaceId; client_request_id: string; title: string }, Once<{ task: Task }>]
  native: [{ space_id: SpaceId }, NativeView]
  /** What members said and did while at work, one line per turn. live: only the turns going on now. For the user's eyes only. */
  listProcess: [{ space_id: SpaceId; live?: boolean }, { items: ProcessSummary[] }]
  readProcess: [{ space_id: SpaceId; attempt_id: string }, { process: ProcessView; translator: TranslatorState | null }]
  readProcessStep: [{ space_id: SpaceId; attempt_id: string; event_id: string }, { detail: StepDetail | null }]
  /** A file named in a message, or in a step of a turn, found and read for the user. */
  readNamedFile: [NamedFileAsk, { file: NamedFile }]
  /** Puts what a member said or thought into the user's language, on this computer. */
  translateProcess: [{ space_id: SpaceId; attempt_id: string; event_id: string }, { text: string }]
  /** Takes away all of it, on this computer; what was said in the chat stays. */
  /** Members talking something over: whoever is speaking finishes, nobody else is woken. */
  roomRemoval: [{ space_id: SpaceId }, { removal: RoomRemoval }]
  stopDiscussion: [{ space_id: SpaceId }, { stopped: boolean }]
  clearProcess: [{}, { cleared: number }]
  /** What puts words into the user's language. Fetched when the user asks for it, once; null where there is none to fetch. */
  translator: [{}, { translator: TranslatorState | null }]
  installTranslator: [{}, { translator: TranslatorState | null }]
  removeTranslator: [{}, { translator: TranslatorState | null }]
  /** refresh asks the platform again, which takes longer. q looks through names, folders and notes; key gives that one alone. */
  memberSessions: [{ member_id: MemberId; space_id: SpaceId; refresh?: boolean; q?: string; key?: string; limit?: number }, SessionList]
  /** Opens a command-line session in the platform's desktop app, where desktopCapabilities.canAdopt says it can. */
  openSessionInDesktop: [{ member_id: MemberId; key: string }, { opened: true }]
  listMemories: [{ q?: string; member_id?: MemberId; scope?: MemoryScope; state?: MemoryState | 'all'; space_id?: SpaceId }, { items: MemoryCard[] }]
  readMemory: [{ id: string; member_id?: MemberId | null }, MemoryDetail]
  /** Putting right (with text), marking as past and taking back. Sharing and forgetting go through the shell's dialogs.
   * The receipt names the card changed; taking back may leave a new private card with another id. */
  changeMemory: [
    | { id: string; action: 'correct'; text: string; client_request_id: string; revision: number; member_id?: MemberId | null }
    | { id: string; action: 'outdated' | 'withdraw'; client_request_id: string; revision: number; member_id?: MemberId | null },
    Once<{ action: 'correct' | 'outdated' | 'withdraw'; id: string; revision: number }>,
  ]
  memorySettings: [{}, MemorySettings]
  denySession: [{ request_id: string }, { member_id: MemberId; key: string; action: 'deny' }]
}

/**
 * Core HTTP routes for model selection and provider-aware usage:
 * GET/POST /api/v2/members/:member_id/models, GET /api/v2/members/:member_id/usage.
 */
export interface ModelCoreCalls {
  /** Models a member can use, plus the Pivoom-only member default and optional room override. refresh asks the platform again; failures leave chat unaffected. */
  getMemberModels: [{ member_id: MemberId; space_id?: SpaceId | null; refresh?: boolean }, MemberModelsView]
  /** Set a member default (omit space_id / null) or a room-only choice. model null clears that layer and follows the layer below/platform. */
  setMemberModel: [{ member_id: MemberId; space_id?: SpaceId | null; platform?: string; model: string | null; effort?: string | null; provider?: string | null; refresh?: boolean }, MemberModelsView]
  /** Usage for the member's currently effective model/provider/account, never a fixed platform subscription. refresh bypasses the short usage cache. */
  getMemberUsage: [{ member_id: MemberId; space_id?: SpaceId | null; platform?: string; refresh?: boolean }, MemberUsageView]
  /** Persisted optional remaining-balance thresholds, keyed by provider id (openrouter, deepseek). */
  getUsageLimits: [{}, { balance_limits: Record<string, { amount: number; currency: string }> }]
  /** Set one provider balance threshold; amount:null removes it (no automatic balance stop). */
  setUsageLimit: [{ provider: string; amount: number | null; currency?: string }, { balance_limits: Record<string, { amount: number; currency: string }> }]
}

/** A desktop conversation's own model. Core routes only, not offered on the page yet. */
export interface DesktopModelCalls {
  /** Read this desktop conversation's own provider/model catalog and current reported selection. */
  getDesktopModels: [{ platform: string; native_id: string }, DesktopModelView]
  /** User actively changes only this desktop conversation. Read back from the platform; members cannot call it. */
  setDesktopModel: [{ platform: string; native_id: string; provider: string; model: string; reasoningEffort?: string }, DesktopModelView]
}

export type CallName = keyof CoreCalls
export type CallInput<N extends CallName> = CoreCalls[N][0]
export type CallData<N extends CallName> = CoreCalls[N][1]

/** One function per call. */
/** A call whose input has nothing required may be made without one. */
export type CoreCallFunctions = {
  [N in CallName]: (...input: {} extends CallInput<N> ? [input?: CallInput<N>] : [input: CallInput<N>]) => Promise<CallResult<CallData<N>>>
}

// ---- what the page may ask the shell for ----

export type ControlAction = 'stop_now' | 'stop_checkpoint' | 'amend' | 'resume' | 'settle'

export type ControlInput =
  | { attempt_id: string; action: Exclude<ControlAction, 'amend'> }
  | { attempt_id: string; action: 'amend'; text: string }

/** A permission request as the page sees it. The page answers by ref; the core's own challenge stays with the shell. */
export interface WaitingRequest {
  ref: string
  attempt_id: string
  member_id: MemberId
  space_id: SpaceId
  tool: string
  /** The platform's own words on what the command does, if it gave any. */
  note: string
  title: string
  /** Codex titles as {code, arg} parts, for the page to say in the user's language; the argument is kept whole. */
  title_parts?: { code: string; arg: string | null }[]
  /** Whole, since the answer is given beside it. */
  command?: string
  impact?: string
  platform?: string
  /** False while the user lets themes run scripts: those could press the button, so allowing needs the shell's own window. */
  in_page: boolean
  /** The core can keep a yes for more of the same by this member, here; here_parts says what that covers. */
  can_allow_here?: boolean
  here_parts?: { code: string; arg: string | null }[]
}

/** scheme: what the native dialogs follow. colors: only used where they stay readable; see desktop/appearance.cts. */
export interface Appearance {
  scheme: 'light' | 'dark' | 'system'
  colors?: Record<string, string>
}

/** What the user wrote beside a decision, for the page to post like any other message. */
export interface DecisionWords {
  space_id: SpaceId
  member_id: MemberId
  refused: boolean
  delivered: boolean
  words: string
}

export interface ShellState {
  status: 'connecting' | 'ready' | 'stopped'
  error: string | null
}

type Unsubscribe = () => void
type Subscribe<T> = (listener: (payload: T) => void) => Unsubscribe

export interface DesktopCore extends CoreCallFunctions {
  getState(): Promise<ShellState>
  onState: Subscribe<ShellState>
  onEvent: Subscribe<CoreEvent>
  control(input: ControlInput): Promise<CommandResult>
  /** Turns a request down, with a word on what to do instead. */
  refuse(ref: string, words?: string): Promise<CommandResult>
  /** The user's yes, given on the card. here: also for more of the same, where the request says it can. */
  allow?(ref: string, answer?: { words?: string; here?: boolean }): Promise<CommandResult>
  /** A notice or the tray was clicked: show the place this request came from. */
  onShowRequest?: Subscribe<{ ref: string; space_id: SpaceId }>
  onWords: Subscribe<DecisionWords>
  /** A request the platform stopped asking before Pivoom answered: answered in the platform's own dialog. */
  onElsewhere: Subscribe<{ space_id: SpaceId; member_id: MemberId; platform?: string }>
  /** Opens the approval window. */
  reviewPermissions(): Promise<void>
  /** Tightening takes effect at once; loosening asks in a shell dialog first. */
  askTier(input: { space_id: SpaceId; member_id: MemberId; tier: Tier }): Promise<CommandResult>
  // These open a window or a dialog of the shell; nothing happens until the user confirms there.
  connectMember(input: { platform: string; member_id?: MemberId }): Promise<CommandResult>
  /** Several platforms, a new member each, in one window. One that fails does not undo the others. */
  connectMembers(input: { platforms: string[] }): Promise<ConnectSeveralResult>
  /** How each platform asked for in connectMembers came out, as soon as it is known. The promise above waits for the last one. */
  onJoined?: Subscribe<{ platform: string; ok: boolean; error?: string }>
  renewMember(input: { member_id: MemberId }): Promise<CommandResult>
  disconnectMember(input: { member_id: MemberId }): Promise<CommandResult>
  reconnectMember(input: { space_id: SpaceId; member_id: MemberId }): Promise<CommandResult>
  allowSession(input: { request_id: string }): Promise<CommandResult>
  /** Give a member one of the user's own sessions for a room; the shell asks first, in its own window. */
  /** A risky session choice (never ask, restore permissions); the shell asks first, in its own window. */
  setRiskySessionCustom(input: { key: CustomizationKey; value: string; layer: 'global' | 'member'; member_id?: MemberId }): Promise<CommandResult>
  assignOwnSession(input: { space_id: SpaceId; member_id: MemberId; session_key: string; locked: boolean }): Promise<CommandResult>
  /** Where members work at one place. The shell opens the system's folder dialog and asks; `clear` takes it back. */
  setProjectFolder(input: { space_id: SpaceId; clear: boolean }): Promise<CommandResult>
  /** Closing a room to its members takes effect at once; opening it to all asks in a shell dialog first. */
  setRoomVisibility(input: { space_id: SpaceId; visibility: 'all' | 'members' }): Promise<CommandResult>
  /** The shell says what goes and asks. `room_busy`: a member is answering there. `cancelled`: the user said no. */
  deleteRoom(input: { space_id: SpaceId }): Promise<CommandResult>
  /** Lets a member whose platform forbids commercial use into one place, after a question in the shell; off at once. */
  setMemberPlace(input: { space_id: SpaceId; member_id: MemberId; on: boolean }): Promise<CommandResult>
  /** Such members leave at once and cannot be let in while it is on. */
  setRoomMoney(input: { space_id: SpaceId; on: boolean }): Promise<CommandResult>
  /** The user wants to write in the conversation that waits for Pivoom. `not_waiting`: it does not wait now. */
  releaseConversation(input: { space_id: SpaceId; member_id: MemberId }): Promise<CommandResult>
  shareMemory(input: { id: string; member_id?: MemberId | null; revision: number; client_request_id: string; text: string }): Promise<CommandResult>
  forgetMemory(input: { id: string; member_id?: MemberId | null; revision: number; client_request_id: string }): Promise<CommandResult>
  /** Who takes a matter over, or that it is over. */
  controlWork(input: { space_id: SpaceId; work_id: WorkId; generation: number } & ({ action: 'check'; member_id: MemberId; result_message_id: string } | { action: 'assign'; owner_id: MemberId } | { action:'add_item';text:string } | { action: 'close' | 'pause' | 'resume' })): Promise<CommandResult>
  setMemorySharing(on: boolean): Promise<CommandResult>
  revokeSession(input: { member_id: MemberId; key: string }): Promise<CommandResult>
  /** What this member may do without asking again, place by place; and taking one back, at once. */
  listAllowed(input: { member_id: MemberId }): Promise<CommandResult>
  revokeAllowed(input: { allowed_id: string }): Promise<CommandResult>
  /** Turning it on asks in a shell dialog first, saying the risk; turning it off takes effect at once. */
  /** Puts in or takes back the key a provider's remaining quota is read with. The shell asks for it in a window of its own; the page never has it. */
  setUsageKey(input: { provider: UsageKeyProvider; on: boolean; name?: string }): Promise<CommandResult>
  setDesktopLink(input: { platform: string; on: boolean; revision: number }): Promise<CommandResult>
  getWaiting(): Promise<WaitingRequest[]>
  onWaiting: Subscribe<WaitingRequest[]>
}

/** Stored community avatar pack item returned by the desktop shell. */
export interface StoredAvatarPackItem {
  presetId: string
  id: string
  label: string
  source: string
  license: string
  img: string
}

/** Stored community avatar pack metadata returned by the desktop shell. */
export interface StoredAvatarPack {
  id: string
  name: string
  version: string
  author: string
  license: string
  notice: string
  importedAt: string
  items: StoredAvatarPackItem[]
}

/** Validated and resized avatar pack payload sent from UI to main process for saving into userData. */
export interface SaveAvatarPackPayload {
  id: string
  name: string
  version: string
  author: string
  license: string
  notice: string
  importedAt: string
  items: Array<{
    presetId: string
    id: string
    label: string
    source: string
    license: string
    dataUrl: string
  }>
}

/** One tab of Pivoom's own browser. */
export interface BrowserTab {
  id: string
  url: string
  title: string
  /** The site's small picture, as a data address. */
  icon: string | null
  loading: boolean
  /** The user's own, a member's, or a page of messages watched for a member. */
  kind: 'page' | 'member' | 'messages'
  member: { member_id: MemberId; name: string } | null
  /** Its member is on it now. */
  busy: boolean
  /** Only the user can go on from here. */
  stop: 'login' | 'human_check' | null
  /** Why its messages cannot be watched. */
  trouble: string | null
  news: number
}
/** Pivoom's own browser, as its toolbar needs it. What is not about a tab is about the one that shows. */
export interface BrowserState {
  tabs: BrowserTab[]
  shown: string | null
  url: string
  /** The page did not open, and why, as the browser names it. */
  failed: string | null
  can_back: boolean
  can_forward: boolean
  can_reopen: boolean
  /** The user lets members use the site that is open. */
  open_to_members: boolean
  zoom: number
  found: { at: number; of: number } | null
}
export type BrowserAct = 'back' | 'forward' | 'reload' | 'stop' | 'zoom_in' | 'zoom_out' | 'zoom_none' | 'members_on' | 'members_off' | 'open_outside' | 'clear'
  | 'tab_new' | 'tab_show' | 'tab_close' | 'tab_again' | 'tab_after' | 'tab_before'

/** Where the data is kept, and the move that waits for the next start. */
/** Where the readable folders of goals, projects and tasks are kept. left: the old folder that could not be put into the recycle bin. */
export interface ArchiveState { dir: string; usual: boolean; there: boolean; left: string | null }
export interface DataPlace {
  root: string
  /** It is the place Pivoom takes by itself. */
  usual: boolean
  pending: string | null
  /** Why the last move did not happen; the old place is still in use. */
  failed: string | null
  /** The old folder that could not be cleared yet; every start tries again. */
  left: string | null
}

/** window.desktop on the main UI. */
export interface DesktopBridge {
  shell: 'electron'
  /** Only when the shell runs in developer mode; the UI hides engineering switches otherwise. */
  devMode: boolean
  /** Read-only Pivoom desktop app version from package metadata. */
  appVersion?: string
  /** Opens the local core data folder in the OS file manager; path is fixed by the main process. */
  openDataFolder?(): Promise<{ ok: true } | { ok: false; error: string }>
  /** Moving the data elsewhere: the shell picks the folder and asks, and moves it at the next start. */
  dataPlace?: {
    state(): Promise<DataPlace | null>
    move(usual?: boolean): Promise<{ ok: true } | { ok: false; error: string }>
    /** Takes back a move that waits, or puts away what is said about the last one. */
    drop(): Promise<{ ok: boolean }>
    restart(): Promise<{ ok: boolean }>
  }
  /** Shows the file named there in the system's own file manager. The shell asks the core where it is; the page's word is not enough. */
  showNamedFile?(ask: NamedFileAsk): Promise<{ ok: true } | { ok: false; error: string }>
  /** The shell opens only folders inside the archive and puts away only those the core says are over. */
  archive?: {
    state(): Promise<ArchiveState | null>
    open(folder?: string): Promise<{ ok: true } | { ok: false; error: string }>
    trash(folder: string): Promise<{ ok: true } | { ok: false; error: string }>
    move(usual?: boolean): Promise<{ ok: true; left?: string } | { ok: false; error: string }>
  }
  /** The core can keep one message between the user and the member it was said to. */
  privateMemory: boolean
  /** Where a file the user dropped lies; '' for anything else. */
  pathOf(file: unknown): string
  /** Optional opt-in switch for custom theme scripts (relaxed UI-only CSP on next app restart). */
  themeScripts?: {
    active: boolean
    set(on: boolean): Promise<{ ok: boolean; active: boolean; desired: boolean; needsRestart: boolean }>
  }
  /** Keeps the chosen language for the shell's own dialogs and windows; null follows the system. */
  setLanguage?(language: string | null): Promise<{ ok: boolean }>
  /** The theme's look, for the shell's own windows and dialogs to match. */
  setAppearance?(look: Appearance): Promise<{ ok: boolean }>
  /** Community avatar packs persisted under userData/avatar-packs/. */
  avatarPacks?: {
    list(): Promise<{ ok: true; packs: StoredAvatarPack[] } | { ok: false; error: string }>
    save(pack: SaveAvatarPackPayload): Promise<{ ok: true; packs: StoredAvatarPack[] } | { ok: false; error: string }>
    remove(packId: string): Promise<{ ok: true; packs: StoredAvatarPack[] } | { ok: false; error: string }>
  }
  /** The browser inside the window. The page itself is laid over the place the UI names. */
  browser?: {
    state(): Promise<BrowserState | null>
    onState(listener: (state: BrowserState) => void): () => void
    /** Where the web page goes, in the UI's own pixels; null while something else is there. */
    place(rect: { x: number; y: number; width: number; height: number } | null): void
    /** fresh: in a tab of its own, unless the one that shows is empty. */
    go(typed: string, fresh?: boolean): Promise<boolean>
    act(name: BrowserAct, tab?: string): Promise<boolean>
    find(text: string, back?: boolean): void
    /** A key pressed in the web page asks for the address line or for looking up a word. */
    onWant(listener: (what: 'address' | 'find') => void): () => void
  }
  core: DesktopCore
}

// ---- the shell's own two windows ----

/** Only the approval window sees these; challenge is what an answer is bound to. The page gets WaitingRequest. */
export interface PermissionRequest {
  challenge: string
  attempt_id: string
  member_id: MemberId
  space_id: SpaceId
  binding_rev?: number
  policy_rev?: number
  tool?: string
  title?: string
  /** Codex approval labels. Each argument is already display escaped. */
  title_parts?: {code:string;arg:string|null}[]
  /** What the request would touch, paths included: shown in the approval window only. */
  impact?: string
  /** Original command line, kept separate from the human-readable title/impact in the approval window. */
  command?: string
  can_allow_here?: boolean
  here_parts?: {code:string;arg:string|null}[]
  /** The platform the request came from; for Claude and DSH desktop it can be answered in either place. */
  platform?: string
  member_name?: string
}

/** window.approval in the approval window. */
export interface ApprovalBridge {
  list(): Promise<PermissionRequest[]>
  decide(challenge: string, allow: boolean, words?: string): Promise<CommandResult>
  onList(listener: (list: PermissionRequest[]) => void): void
  onElsewhere(listener: (request: { platform?: string }) => void): void
}

/** What a question of the shell is about: connecting platforms, or a message with a yes and a no. */
/** The providers whose remaining quota can only be read with a key of the user's own. */
/** Its usual id, or the one a person gave an account of their own, such as custom-opencode1: each has its own key. */
export type UsageKeyProvider = string

export type SheetAbout =
  | { names: string[]; /** Those that get a plugin of Pivoom's own with it. */ plugins: string[]; member: string | null; until: string }
  | { message: string; detail: string; yes: string; no: string; grave: boolean; /** Asks for one secret line as well. */ field?: string }

/** window.connecting in the shell's own question windows. */
export interface ConnectingBridge {
  about(): Promise<SheetAbout | null>
  /** How tall the page is; the window takes that height and shows itself. */
  size(height: number): Promise<void>
  answer(yes: boolean, text?: string): Promise<void>
}
