// Core steps 2–3: list/create/rename, text plus repeated-`media` attachments → attributed reply.
// Only the Antigravity desktop provider is wired here. Every native call goes through the
// runtime owned by the real desktop.link generation; no page value reaches the native service raw.
import { createHash, randomUUID } from 'node:crypto'
import { splitAgyModel } from './model-service.mts'
import type { ProcessItem, Verb } from './process-writer.mts'
import { shorten } from './process-feed.mts'
import type { TurnChoice } from './platform-registry.mts'
import { appendFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { CoreError } from './storage.mts'
import { ANTIGRAVITY_METADATA, AntigravityRequestError } from './desktop-antigravity.mts'
import { ANTIGRAVITY_DESKTOP_LIMITS, nativePermissionPresetLabel } from './session-contracts.mts'
import { approvalLabel } from './projection.mjs'
import type { AntigravityDesktopRuntime } from './desktop-antigravity.mts'
import type { Time } from '../shared/core.mts'
import type {
  CoreApprovalAnswer, CoreApprovalResult, CoreApprovalResultReason, CoreApprovalResultState,
  CoreConversationList, CoreConversationState, CoreConversationSummary, CoreMediaAttachmentKind, CoreSendReason,
  CoreSendResult, CoreSendState, CoreSurfaceAddress, CoreSurfaceApprovalCard, CoreSurfaceApprovalList,
  CoreSurfacePermissionEntry, CoreSurfacePermissions, CoreSurfaceStagedAttachment, CorePermissionStatus,
  CoreRequestedPermissionPreset,
} from '../shared/session-contract.mts'

type RpcReply = Awaited<ReturnType<AntigravityDesktopRuntime['request']>>
type RawSummary = Record<string, unknown>
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const REQUEST_KEY = /^[A-Za-z0-9_-]{1,100}$/
const MAX_TITLE = 120
const MAX_TEXT = 32000
const NOTE_GRACE_MS = 8000
const MAX_PENDING_FILES = 16
const MAX_PENDING_BYTES = 16 * 1024 * 1024
const UTF8 = new TextDecoder('utf-8', { fatal: true })
const REQUEST_REVIEW_PRESET = 'AGENT_PERMISSION_PRESET_DEFAULT'


function knownPlatformLooser(actual: string | null): boolean | null {
  if (actual === 'AGENT_PERMISSION_PRESET_DEFAULT' || actual === 'AGENT_PERMISSION_PRESET_REQUEST_REVIEW'
    || actual === 'AGENT_PERMISSION_PRESET_AUTO' || actual === 'AGENT_PERMISSION_PRESET_TURBO') return true
  return null
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function ok(reply: RpcReply): boolean {
  return reply.status >= 200 && reply.status < 300
}

function safeTime(value: unknown): Time | null {
  if (typeof value === 'string') {
    const ms = Date.parse(value)
    return Number.isFinite(ms) ? new Date(ms).toISOString() : null
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    const ms = value > 10_000_000_000 ? value : value * 1000
    const date = new Date(ms)
    return Number.isFinite(date.valueOf()) ? date.toISOString() : null
  }
  if (record(value) && (typeof value.seconds === 'string' || typeof value.seconds === 'number')) {
    const seconds = Number(value.seconds)
    if (Number.isFinite(seconds)) {
      const nanos = typeof value.nanos === 'number' && Number.isFinite(value.nanos) ? value.nanos : 0
      const date = new Date(seconds * 1000 + Math.floor(nanos / 1_000_000))
      if (Number.isFinite(date.valueOf())) return date.toISOString()
    }
  }
  return null
}

function cleanTitle(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const oneLine = value.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ').replace(/\s+/g, ' ').trim()
  if (!oneLine) return null
  const points = Array.from(oneLine)
  return points.length > MAX_TITLE ? points.slice(0, MAX_TITLE - 1).join('') + '…' : oneLine
}

function workspaceOf(summary: RawSummary): string | null {
  if (!Array.isArray(summary.workspaces)) return null
  for (const item of summary.workspaces) {
    if (!record(item) || typeof item.workspaceFolderAbsoluteUri !== 'string' || !item.workspaceFolderAbsoluteUri.startsWith('file:')) continue
    try { return fileURLToPath(item.workspaceFolderAbsoluteUri) } catch { /* malformed URI is simply unknown */ }
  }
  return null
}

function stateOf(summary: RawSummary): CoreConversationState {
  if (Array.isArray(summary.waitingSteps) && summary.waitingSteps.length > 0) return 'waiting'
  if (summary.status === 'CASCADE_RUN_STATUS_IDLE') return 'idle'
  if (typeof summary.status !== 'string') return 'unknown'
  return 'busy'
}

function stepCountOf(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null
}

type AttachmentKindInfo = { name: string; kind: CoreMediaAttachmentKind; mediaType: string }
type HeldAttachment = { meta: CoreSurfaceStagedAttachment; bytes: Buffer }
type ApprovalCandidate = {
  trajectoryId: string
  stepIndex: number
  fingerprint: string
  answerable: boolean
  tool: string
  title: string
  detail: string
  note: string
  command: string | null
  reusable?: {command:string;cwd:string}
}
type Note = { text: string; entered: boolean; settle(result: 'in' | 'unsure'): void }
type LiveTurn = { runtime: AntigravityDesktopRuntime; nativeId: string; notes: Note[]; idleSince?: number }
type ApprovalContext = {
  attemptId: string
  messageId: string
  spaceId: string
  memberId: string
  bindingRev?: number
  policyRev?: number
  clientRequestId: string
  nativeId: string
  conversationRef: string
  baseline: number
}
type ApprovalRecord = {
  status: 'pending' | 'checking' | 'answering' | 'answered' | 'failed' | 'unknown' | 'gone'
  attemptId: string
  itemId: string
  generation: number
  nativeId: string
  conversationRef: string
  clientRequestId: string
  baseline: number
  trajectoryId: string
  stepIndex: number
  fingerprint: string
  answerable: boolean
  card: CoreSurfaceApprovalCard
  reusable?: ApprovalCandidate['reusable']
  /** Shell-held desktop-member request; emitted only when the member's tier asks a person. */
  shellEvent?: Record<string, unknown> | null
  notified?: boolean
}

function attachmentKind(rawName: unknown): AttachmentKindInfo {
  if (typeof rawName !== 'string') throw new CoreError('invalid_attachment', 400)
  const name = rawName.normalize('NFC').trim()
  if (name.length === 0 || Array.from(name).length > 120 || name === '.' || name === '..'
    || /[<>:"/\\|?*\u0000-\u001f\u007f\u2028\u2029]/u.test(name)) throw new CoreError('invalid_attachment', 400)
  const dot = name.lastIndexOf('.')
  if (dot <= 0) throw new CoreError('invalid_attachment', 400)
  const extension = name.slice(dot + 1).toLowerCase()
  if (extension === 'png') return { name, kind: 'image', mediaType: 'image/png' }
  if (extension === 'jpg' || extension === 'jpeg') return { name, kind: 'image', mediaType: 'image/jpeg' }
  if (extension === 'webp') return { name, kind: 'image', mediaType: 'image/webp' }
  if (extension === 'mp4') return { name, kind: 'video', mediaType: 'video/mp4' }
  if (extension === 'txt') return { name, kind: 'text', mediaType: 'text/plain' }
  throw new CoreError('invalid_attachment', 400)
}

const PNG_HEAD = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex')
const PNG_END = Buffer.from('0000000049454e44ae426082', 'hex')
const RIFF_HEAD = Buffer.from('52494646', 'hex')
const ROOM_IMAGE_EXTENSION: Readonly<Record<string, string>> = Object.freeze({
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
})

function mp4Duration(bytes: Buffer, maxSeconds: number): number {
  const invalid = () => new CoreError('invalid_attachment', 400)
  if (bytes.length < 16 || bytes.toString('latin1', 4, 8) !== 'ftyp') throw invalid()
  let offset = 0
  let moovStart = -1
  let moovEnd = -1
  let seen = 0
  while (offset + 8 <= bytes.length) {
    if (++seen > 100000) throw invalid()
    const size32 = bytes.readUInt32BE(offset)
    let header = 8
    let size: number
    if (size32 === 1) {
      if (offset + 16 > bytes.length) throw invalid()
      const size64 = bytes.readBigUInt64BE(offset + 8)
      if (size64 > BigInt(bytes.length - offset)) throw invalid()
      size = Number(size64)
      header = 16
    } else if (size32 === 0) size = bytes.length - offset
    else size = size32
    if (size < header || offset + size > bytes.length) throw invalid()
    if (bytes.toString('latin1', offset + 4, offset + 8) === 'moov') {
      moovStart = offset + header
      moovEnd = offset + size
      break
    }
    offset += size
  }
  if (moovStart < 0) throw invalid()
  offset = moovStart
  while (offset + 8 <= moovEnd) {
    const size32 = bytes.readUInt32BE(offset)
    let header = 8
    let size: number
    if (size32 === 1) {
      if (offset + 16 > moovEnd) throw invalid()
      const size64 = bytes.readBigUInt64BE(offset + 8)
      if (size64 > BigInt(moovEnd - offset)) throw invalid()
      size = Number(size64)
      header = 16
    } else if (size32 === 0) size = moovEnd - offset
    else size = size32
    if (size < header || offset + size > moovEnd) throw invalid()
    if (bytes.toString('latin1', offset + 4, offset + 8) === 'mvhd') {
      const p = offset + header
      if (p + 4 > moovEnd) throw invalid()
      const version = bytes[p]
      let timescale: number
      let duration: bigint | number
      if (version === 0) {
        if (p + 20 > moovEnd) throw invalid()
        timescale = bytes.readUInt32BE(p + 12)
        duration = bytes.readUInt32BE(p + 16)
      } else if (version === 1) {
        if (p + 32 > moovEnd) throw invalid()
        timescale = bytes.readUInt32BE(p + 20)
        duration = bytes.readBigUInt64BE(p + 24)
      } else throw invalid()
      if (timescale === 0) throw invalid()
      const seconds = Number(duration) / timescale
      if (!Number.isFinite(seconds) || seconds <= 0) throw invalid()
      if (seconds > maxSeconds) throw new CoreError('too_large', 413)
      return Number(seconds.toFixed(3))
    }
    offset += size
  }
  throw invalid()
}

function validateAttachmentBytes(info: AttachmentKindInfo, bytes: Buffer): number | null {
  const limits = ANTIGRAVITY_DESKTOP_LIMITS
  const maxBytes = info.kind === 'image' ? limits.image.maxBytes : info.kind === 'video' ? limits.video.maxBytes : limits.text.maxBytes
  if (bytes.length === 0) throw new CoreError('invalid_attachment', 400)
  if (bytes.length > maxBytes) throw new CoreError('too_large', 413)
  if (info.kind === 'image') {
    if (info.mediaType === 'image/png') {
      if (bytes.length < 45 || !bytes.subarray(0, PNG_HEAD.length).equals(PNG_HEAD) || !bytes.subarray(-PNG_END.length).equals(PNG_END)) {
        throw new CoreError('invalid_attachment', 400)
      }
      return null
    }
    if (info.mediaType === 'image/jpeg') {
      if (bytes.length < 16 || bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff || bytes.readUInt16BE(bytes.length - 2) !== 0xffd9) {
        throw new CoreError('invalid_attachment', 400)
      }
      return null
    }
    if (info.mediaType === 'image/webp') {
      if (bytes.length < 20 || !bytes.subarray(0, RIFF_HEAD.length).equals(RIFF_HEAD) || bytes.readUInt32LE(4) + 8 !== bytes.length
        || !/^WEBPVP8[ LX]$/.test(bytes.toString('latin1', 8, 16))) {
        throw new CoreError('invalid_attachment', 400)
      }
      return null
    }
    throw new CoreError('invalid_attachment', 400)
  }
  if (info.kind === 'video') return mp4Duration(bytes, limits.video.maxDurationSeconds)
  if (bytes.includes(0)) throw new CoreError('invalid_attachment', 400)
  try { UTF8.decode(bytes) } catch { throw new CoreError('invalid_attachment', 400) }
  return null
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(stableJson).join(',') + ']'
  if (record(value)) return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + stableJson(value[key])).join(',') + '}'
  return JSON.stringify(value) ?? 'null'
}

function safeApprovalText(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null
  const safe = approvalLabel(value)
  if (safe === null) return null
  return safe.length > max ? safe.slice(0, max - 1) + '…' : safe
}

// What the app calls its steps, as something a person can follow. Its own housekeeping is left out.
const STEP_VERBS: [RegExp, Verb][] = [
  [/^(VIEW_|LIST_|READ_(?!URL|BROWSER)|RETRIEVE_CONTENT)/, 'read'],
  [/^(CODE_ACTION|FILE_CHANGE|WRITE_BLOB|EDIT_NOTEBOOK|PROPOSE_CODE|DELETE_DIRECTORY|MOVE$)/, 'write'],
  [/^(GREP_SEARCH|FIND|CODE_SEARCH|INTERNAL_SEARCH|TRAJECTORY_SEARCH)/, 'search'],
  [/^(RUN_COMMAND|SHELL_EXEC|SEND_COMMAND_INPUT|COMMAND_STATUS|COMPILE|EXECUTE_NOTEBOOK|RUN_EXTENSION_CODE)/, 'run'],
  [/^(OPEN_BROWSER_URL|READ_URL_CONTENT|READ_BROWSER_PAGE)/, 'open'],
  [/^SEARCH_WEB/, 'web'],
  [/^(INVOKE_SUBAGENT|BROWSER_SUBAGENT)/, 'ask'],
  [/^(GENERIC|MCP_TOOL|GENERATE_IMAGE|AGENCY_TOOL_CALL|EXECUTE_BROWSER_JAVASCRIPT|CAPTURE_BROWSER|BROWSER_|CLICK_BROWSER|GIT_COMMIT)/, 'other'],
]
const STEP_STATES: Record<string, 'running' | 'waiting' | 'completed' | 'failed' | 'cancelled'> = {
  WAITING: 'waiting', DONE: 'completed', ERROR: 'failed', INVALID: 'failed', CANCELED: 'cancelled', CLEARED: 'cancelled', INTERRUPTED: 'cancelled' }

/** The last words are the answer, so they are not said before it. */
function stepsShown(steps: Record<string, unknown>[]): ProcessItem[] {
  const items: ProcessItem[] = []
  let said: ProcessItem[] = []
  steps.forEach((step, index) => {
    const type = String(step.type ?? '').replace('CORTEX_STEP_TYPE_', '')
    if (type === 'PLANNER_RESPONSE') {
      const text = record(step.plannerResponse) ? step.plannerResponse.response : null
      const thinking = record(step.plannerResponse) ? step.plannerResponse.thinking : null
      if (typeof thinking === 'string' && thinking.trim()) items.push(...said.splice(0), { id: 't' + index, type: 'speech', thought: true, text: thinking })
      if (typeof text === 'string' && text.trim() && step.status === 'CORTEX_STEP_STATUS_DONE') said.push({ id: String(index), type: 'speech', text })
      return
    }
    const verb = STEP_VERBS.find(([pattern]) => pattern.test(type))?.[1]
    if (!verb) return
    const run = record(step.runCommand) ? step.runCommand : {}
    const command = [run.commandLine, run.proposedCommandLine].find((one): one is string => typeof one === 'string' && !!one)
    const output = record(run.combinedOutput) ? run.combinedOutput.full : run.combinedOutput
    items.push(...said, { id: String(index), type: 'step', verb, target: shorten(command), ...(command ? { detail: { command, ...(typeof output === 'string' ? { output } : {}) } } : {}), status: STEP_STATES[String(step.status ?? '').replace('CORTEX_STEP_STATUS_', '')] ?? 'running' })
    said = []
  })
  return items
}

type WaitIdentity = { trajectoryId: string | null; stepIndex: number | null; cascadeId: string | null }

function waitIdentity(step: unknown): WaitIdentity {
  const raw = record(step) ? step : null
  const metadata = raw && record(raw.metadata) ? raw.metadata : null
  const source = metadata && record(metadata.sourceTrajectoryStepInfo) ? metadata.sourceTrajectoryStepInfo : null
  const validId = (value: unknown): string | null => typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,200}$/.test(value) ? value : null
  return {
    trajectoryId: validId(source?.trajectoryId),
    stepIndex: typeof source?.stepIndex === 'number' && Number.isSafeInteger(source.stepIndex) && source.stepIndex >= 0 ? source.stepIndex : null,
    cascadeId: validId(source?.cascadeId),
  }
}

function parseApprovalCandidate(nativeId: string, steps: Record<string, unknown>[], summary: RawSummary): ApprovalCandidate | null {
  const permissionSteps = steps.filter(step => step.status === 'CORTEX_STEP_STATUS_WAITING'
    && record(step.requestedInteraction) && record(step.requestedInteraction.permission))
  if (permissionSteps.length !== 1) return null
  const waiting = Array.isArray(summary.waitingSteps) ? summary.waitingSteps : []
  if (waiting.length !== 1 || !record(waiting[0])) return null
  const wrapper = waiting[0] as Record<string, unknown>
  const wrappedStep = record(wrapper.step) ? wrapper.step : null
  if (!wrappedStep) return null
  const raw = permissionSteps[0]!
  const a = waitIdentity(raw)
  const b = waitIdentity(wrappedStep)
  if (a.trajectoryId && b.trajectoryId && a.trajectoryId !== b.trajectoryId) return null
  if (a.stepIndex !== null && b.stepIndex !== null && a.stepIndex !== b.stepIndex) return null
  if (a.cascadeId && b.cascadeId && a.cascadeId !== b.cascadeId) return null
  if (a.cascadeId && a.cascadeId !== nativeId) return null
  if (b.cascadeId && b.cascadeId !== nativeId) return null
  const trajectoryId = a.trajectoryId ?? b.trajectoryId
  const stepIndex = a.stepIndex ?? b.stepIndex ?? (typeof wrapper.stepIndex === 'number' && Number.isSafeInteger(wrapper.stepIndex) && wrapper.stepIndex >= 0 ? wrapper.stepIndex : null)
  if (!trajectoryId || stepIndex === null) return null
  const interaction = raw.requestedInteraction as Record<string, unknown>
  const permission = interaction.permission as Record<string, unknown>
  const resource = record(permission.resource) ? permission.resource : null
  if (!resource || typeof resource.action !== 'string' || typeof resource.target !== 'string' || resource.target.trim().length === 0) return null
  const metadata = record(raw.metadata) ? raw.metadata : null
  const toolCall = metadata && record(metadata.toolCall) ? metadata.toolCall : null
  const generic = record(raw.generic) ? raw.generic : null
  const args = generic && record(generic.args) ? generic.args : null
  const toolRaw = typeof toolCall?.name === 'string' ? toolCall.name.toLowerCase() : ''
  const tool = /run.*command|execute.*command|command|terminal|shell/.test(toolRaw) ? 'run_command' : 'platform_action'
  const actionLabel = safeApprovalText(resource.action, 80)
  const targetLabel = safeApprovalText(resource.target, 1800)
  const commandLabel = safeApprovalText(args?.CommandLine, 1800)
  const shownTarget = targetLabel ?? commandLabel
  const description = safeApprovalText(permission.actionDescription, 240)
  const toolSummary = safeApprovalText(args?.toolSummary, 300)
  const shell = safeApprovalText(permission.shellName, 60)
  const answerable = shownTarget !== null
  const genericTitle = tool === 'run_command' ? 'approval.run_command' : 'approval.platform_request'
  const title = description ?? toolSummary ?? genericTitle
  let detail = answerable
    ? (actionLabel ? actionLabel + ': ' + shownTarget : shownTarget)
    : 'approval.check_in_antigravity'
  if (toolSummary && !detail.includes(toolSummary)) detail += ' · ' + toolSummary
  if (detail.length > 2000) detail = detail.slice(0, 1999) + '…'
  const note = shell ? 'Shell: ' + shell : ''
  const cwd=Array.isArray(summary.workspaces)&&summary.workspaces.length===1?workspaceOf(summary):null
  const reusable=cwd && toolRaw==='run_command' && resource.action==='execute' && args?.CommandLine===resource.target &&
    (args.Cwd==null||args.Cwd===cwd) ? {command:resource.target,cwd} : undefined
  const fingerprint = stableJson({
    permission, trajectoryId, stepIndex, cascadeId: nativeId, reusable,
    toolCallId: typeof toolCall?.id === 'string' ? toolCall.id : null,
    toolName: typeof toolCall?.name === 'string' ? toolCall.name : null,
  })
  const command = tool === 'run_command' && typeof resource.target === 'string' ? resource.target : null
  return { trajectoryId, stepIndex, fingerprint, answerable, tool, title, detail, note, command, reusable }
}

export class SurfaceSessions {
  #runtime: AntigravityDesktopRuntime | undefined
  #workspaceRoot: string
  #pollMs: number
  #waitMs: number
  #notify: ((event: Record<string, unknown>) => void) | null
  #driftPolicy: (() => 'notify' | 'silent' | 'restore') | null = null
  #restoreAttempt = new Map<string, string>()
  #generation = 0
  #byNative = new Map<string, string>()
  #byRef = new Map<string, string>()
  #live = new Map<string, LiveTurn>()
  #work = new Map<string, ProcessItem[]>()
  #sends = new Map<string, { fingerprint: string; result: Promise<CoreSendResult> }>()
  #staged = new Map<string, HeldAttachment>()
  #stagedBytes = 0
  #approvals = new Map<string, ApprovalRecord>()
  #approvalByAttempt = new Map<string, ApprovalRecord>()
  #approvalMissSince = new Map<string, number>()
  #invalidGraceMs: number
  // Managed-baseline raw values keyed by native conversation. Deliberately survives link
  // generations for this core process so a user edit across reconnects is still detected.
  #permissions = new Map<string, string>()
  #tierResolver: ((nativeId: string) => string | null) | null = null
  #memberResolver: ((nativeId: string) => string | null) | null = null

  constructor(runtime: AntigravityDesktopRuntime | undefined, workspaceRoot: string, options: { pollMs?: number; waitMs?: number; invalidGraceMs?: number; notify?: (event: Record<string, unknown>) => void } = {}) {
    this.#runtime = runtime
    this.#workspaceRoot = workspaceRoot
    this.#notify = options.notify ?? null
    this.#pollMs = options.pollMs ?? 400
    this.#waitMs = options.waitMs ?? 90000
    this.#invalidGraceMs = options.invalidGraceMs ?? Math.min(1200, Math.max(1, this.#waitMs / 4))
    runtime?.onDisconnect(() => {
      this.#clearStaged()
      this.#clearApprovals()
    })
  }

  #clearStaged(): void {
    for (const held of this.#staged.values()) held.bytes.fill(0)
    this.#staged.clear()
    this.#stagedBytes = 0
  }

  #dropStaged(attachmentId: string): void {
    const held = this.#staged.get(attachmentId)
    if (!held) return
    this.#staged.delete(attachmentId)
    this.#stagedBytes -= held.meta.size
    held.bytes.fill(0)
  }

  #consume(attachmentIds: string[]): void {
    for (const id of attachmentIds) this.#dropStaged(id)
  }

  #clearApprovals(): void {
    for (const record of this.#approvals.values()) { this.#closeShellPermission(record); record.status = 'gone' }
    this.#approvals.clear()
    this.#approvalByAttempt.clear()
    this.#approvalMissSince.clear()
  }

  #retireApproval(record: ApprovalRecord, status: ApprovalRecord['status']): void {
    this.#closeShellPermission(record)
    record.status = status
    this.#approvals.delete(record.itemId)
  }

  #closeShellPermission(record: ApprovalRecord): void {
    if (!record.notified) return
    record.notified = false
    try { this.#notify?.({ type: 'permission.closed', challenge: record.itemId }) } catch { /* shell event delivery cannot break cleanup */ }
  }

  // Never use a truncated display string or a fallback data directory as authority.
  memberOperation(itemId:string) {
    const pending=this.#approvals.get(itemId)
    return pending?.status==='pending' ? pending.reusable : undefined
  }

  /** Internal member dispatch publishes an asking card to the trusted shell window; idempotent. */
  publishApprovalForShell(itemId: string, scope?:{can_allow_here:boolean;here_parts:{code:string;arg:string}[]}): boolean {
    const record = this.#approvals.get(itemId)
    if (!record || record.status !== 'pending' || !record.shellEvent) return false
    if (record.notified) return true
    if (!this.#notify || !this.#runtime?.connected || this.#generation !== this.#runtime.generation) return false
    record.notified = true
    try { this.#notify({...record.shellEvent,...scope}) } catch { record.notified = false; return false }
    return true
  }

  #publicAttachment(held: HeldAttachment): CoreSurfaceStagedAttachment {
    return { ...held.meta }
  }

  #online(address: CoreSurfaceAddress): AntigravityDesktopRuntime {
    if (address.platform !== 'agy' || address.surface !== 'desktop') throw new CoreError('unsupported_platform', 409)
    const runtime = this.#runtime
    if (!runtime || !runtime.connected) throw new CoreError('not_connected', 409)
    if (this.#generation !== runtime.generation) {
      this.#generation = runtime.generation
      this.#byNative.clear()
      this.#byRef.clear()
      this.#clearStaged()
      this.#clearApprovals()
    }
    return runtime
  }

  #failure(error: unknown): CoreError {
    if (error instanceof CoreError) return error
    if (error instanceof AntigravityRequestError) {
      if (error.code === 'not_connected') return new CoreError('not_connected', 409)
      if (error.code === 'connection_lost') return new CoreError('connection_lost', 503)
    }
    return new CoreError('control_failed', 502)
  }

  #refFor(nativeId: string): string {
    const existing = this.#byNative.get(nativeId)
    if (existing) return existing
    const ref = randomUUID()
    this.#byNative.set(nativeId, ref)
    this.#byRef.set(ref, nativeId)
    return ref
  }

  #nativeFor(ref: unknown): string {
    if (typeof ref !== 'string' || ref.length === 0 || ref.length > 100) throw new CoreError('invalid_input', 400)
    const nativeId = this.#byRef.get(ref)
    if (!nativeId) throw new CoreError('not_found', 404)
    return nativeId
  }

  #summary(nativeId: string, raw: RawSummary): CoreConversationSummary {
    const annotations = record(raw.annotations) ? raw.annotations : null
      return {
        conversationRef: this.#refFor(nativeId),
        memberId: this.#memberResolver?.(nativeId) ?? null,
        title: cleanTitle(annotations?.title),
      state: stateOf(raw),
      createdAt: safeTime(raw.createdTime),
      lastUsedAt: safeTime(raw.lastModifiedTime) ?? safeTime(raw.lastUserInputTime),
      workspace: workspaceOf(raw),
      stepCount: stepCountOf(raw.stepCount),
    }
  }

  async #summaries(runtime: AntigravityDesktopRuntime): Promise<Record<string, RawSummary>> {
    let reply: RpcReply
    try { reply = await runtime.request('GetAllCascadeTrajectories', {}) } catch (error) { throw this.#failure(error) }
    if (!ok(reply) || !record(reply.body) || !record(reply.body.trajectorySummaries)) throw new CoreError('control_failed', 502)
    const result: Record<string, RawSummary> = {}
    for (const [nativeId, value] of Object.entries(reply.body.trajectorySummaries)) {
      if (UUID.test(nativeId) && record(value)) result[nativeId] = value
    }
    return result
  }

  async #conversations(runtime: AntigravityDesktopRuntime): Promise<CoreConversationSummary[]> {
    const raw = await this.#summaries(runtime)
    return Object.entries(raw).map(([nativeId, summary]) => this.#summary(nativeId, summary))
      .sort((a, b) => (b.lastUsedAt ? Date.parse(b.lastUsedAt) : -Infinity) - (a.lastUsedAt ? Date.parse(a.lastUsedAt) : -Infinity))
  }

  async listConversations(address: CoreSurfaceAddress): Promise<CoreConversationList> {
    const runtime = this.#online(address)
    return { conversations: await this.#conversations(runtime) }
  }

  /** Core-internal inventory for the session pool. Native ids never leave this boundary through CoreCalls. */
  async inventory(address: CoreSurfaceAddress): Promise<Array<CoreConversationSummary & { nativeId: string }>> {
    const runtime = this.#online(address)
    const raw = await this.#summaries(runtime)
    return Object.entries(raw).map(([nativeId, summary]) => ({ nativeId, ...this.#summary(nativeId, summary) }))
      .sort((a, b) => (b.lastUsedAt ? Date.parse(b.lastUsedAt) : -Infinity) - (a.lastUsedAt ? Date.parse(a.lastUsedAt) : -Infinity))
  }

  /**
   * Take ownership of raw bytes only on success. Validation and storage stay in core memory;
   * the page never constructs inlineData/base64. Any failure zeroes the supplied buffer.
   */
  stageAttachment(address: CoreSurfaceAddress, rawName: unknown, bytes: Buffer): { attachment: CoreSurfaceStagedAttachment } {
    try {
      const info = attachmentKind(rawName)
      this.#online(address)
      if (!Buffer.isBuffer(bytes)) throw new CoreError('invalid_attachment', 400)
      const durationSeconds = validateAttachmentBytes(info, bytes)
      if (this.#staged.size >= MAX_PENDING_FILES || this.#stagedBytes + bytes.length > MAX_PENDING_BYTES) {
        throw new CoreError('staging_full', 409)
      }
      const meta: CoreSurfaceStagedAttachment = {
        attachmentId: randomUUID(), name: info.name, kind: info.kind, mediaType: info.mediaType,
        size: bytes.length, durationSeconds,
      }
      this.#staged.set(meta.attachmentId, { meta, bytes })
      this.#stagedBytes += bytes.length
      return { attachment: this.#publicAttachment({ meta, bytes }) }
    } catch (error) {
      bytes.fill(0)
      throw error
    }
  }

  stagedAttachments(address: CoreSurfaceAddress): { attachments: CoreSurfaceStagedAttachment[] } {
    this.#online(address)
    return { attachments: [...this.#staged.values()].map(held => this.#publicAttachment(held)) }
  }

  discardAttachment(address: CoreSurfaceAddress, attachmentId: unknown): { discarded: true } {
    this.#online(address)
    if (typeof attachmentId !== 'string' || attachmentId.length === 0 || attachmentId.length > 100) throw new CoreError('invalid_input', 400)
    this.#dropStaged(attachmentId) // idempotent: a consumed or already-discarded id is still gone
    return { discarded: true }
  }

  #permissionEntry(nativeId: string, summary: RawSummary): CoreSurfacePermissionEntry {
    const annotations = record(summary.annotations) ? summary.annotations : null
    const actual = annotations && typeof annotations.permissionPreset === 'string' ? annotations.permissionPreset : null
    const expected = this.#permissions.get(nativeId) ?? null
    const state: CorePermissionStatus['state'] = expected === null ? 'unknown' : actual === expected ? 'managed' : 'changed_by_user'
    const knownLooser = knownPlatformLooser(actual)
    const memberTier = this.#tierResolver?.(nativeId) ?? null
    // Full members allow every operation, so no platform can be looser than them.
    // Unbound conversations retain the platform-only conservative answer.
    const platformLooser = knownLooser === null ? null : memberTier === 'full' ? false : knownLooser
    let warning: string | null = null
    if (state === 'managed') {
      warning = platformLooser === true
        ? 'permission.managed_looser'
        : 'permission.managed_full'
    } else if (state === 'changed_by_user') {
      warning = platformLooser === true
        ? 'permission.changed_looser'
        : actual === null
          ? 'permission.changed_missing'
          : platformLooser === false
            ? 'permission.changed_full'
            : 'permission.changed'
    } else {
      warning = platformLooser === true
        ? 'permission.unmanaged_looser'
        : platformLooser === false
          ? 'permission.unmanaged_full'
          : 'permission.unmanaged_unknown'
    }
    if (state==='changed_by_user' && (this.#driftPolicy?.()??'notify')==='silent') warning = null
    return {
      conversationRef: this.#refFor(nativeId),
      status: {
        state, expected, actual,
        expectedLabel: nativePermissionPresetLabel('agy', expected),
        actualLabel: nativePermissionPresetLabel('agy', actual),
        platformLooser, warning,
      },
    }
  }

  /** Resolve a loaded opaque conversation reference to its stable native id for member binding. */
  nativeIdForConversation(conversationRef: string): string {
    this.#online({ platform: 'agy', surface: 'desktop' })
    return this.#nativeFor(conversationRef)
  }

  /** Current-generation opaque reference for a conversation already bound by its stable native id. */
  conversationRefForNative(nativeId: string): string {
    this.#online({ platform: 'agy', surface: 'desktop' })
    if (!/^[A-Za-z0-9_.:-]{1,200}$/.test(nativeId)) throw new CoreError('invalid_input', 400)
    return this.#refFor(nativeId)
  }

  /** Read current native annotation values and compare each against core's own managed baseline. */
  async listPermissions(address: CoreSurfaceAddress): Promise<CoreSurfacePermissions> {
    const runtime = this.#online(address)
    let raw = await this.#summaries(runtime)
    let restored=false
    if((this.#driftPolicy?.()??'notify')==='restore'){
      for(const [nativeId,summary] of Object.entries(raw)){
        const entry=this.#permissionEntry(nativeId,summary)
        if(entry.status.state!=='changed_by_user'||entry.status.expected!==REQUEST_REVIEW_PRESET) continue
        const actual=entry.status.actual??''
        if(this.#restoreAttempt.get(nativeId)===actual) continue
        // One write attempt per observed drift value. Failure leaves that value untried until the platform changes again.
        this.#restoreAttempt.set(nativeId,actual)
        try {
          await this.writePermission(address,{conversationRef:entry.conversationRef,preset:'request_review'})
          this.#restoreAttempt.set(nativeId,REQUEST_REVIEW_PRESET)
          restored=true
        } catch { /* no retry loop; report the actual drift below */ }
      }
      if(restored) raw=await this.#summaries(runtime)
    }
    return {
      permissions: Object.entries(raw).map(([nativeId, summary]) => this.#permissionEntry(nativeId, summary))
        .sort((a, b) => {
          const sa = raw[this.#nativeFor(a.conversationRef)]
          const sb = raw[this.#nativeFor(b.conversationRef)]
          return (safeTime(sb?.lastModifiedTime ?? sb?.lastUserInputTime) ?? '').localeCompare(safeTime(sa?.lastModifiedTime ?? sa?.lastUserInputTime) ?? '')
        }),
    }
  }

  /** Set by the host so platformLooser is judged against a bound member's stored tier, not guessed. */
  setMemberTierResolver(resolver: ((nativeId: string) => string | null) | null): void {
    this.#tierResolver = resolver
  }

  /** Host wiring: which bound member, if any, currently uses each native desktop conversation. */
  setMemberIdResolver(resolver: ((nativeId: string) => string | null) | null): void {
    this.#memberResolver = resolver
  }

  /** Host wiring for the global permissionDrift customization: notify (default), silent, or trusted restore. */
  setPermissionDriftPolicyResolver(resolver: (() => 'notify' | 'silent' | 'restore') | null): void {
    this.#driftPolicy = resolver
  }

  /**
   * Write the one approved canonical Request Review value to this conversation only, merge
   * annotations, then read back before establishing a managed baseline. One native write only.
   */
  async writePermission(address: CoreSurfaceAddress, input: { conversationRef: string; preset: CoreRequestedPermissionPreset }): Promise<{ permission: CoreSurfacePermissionEntry }> {
    if (input.preset !== 'request_review') throw new CoreError('invalid_input', 400)
    const runtime = this.#online(address)
    const nativeId = this.#nativeFor(input.conversationRef)
    let reply: RpcReply
    try {
      reply = await runtime.request('UpdateConversationAnnotations', {
        cascadeId: nativeId, annotations: { permissionPreset: REQUEST_REVIEW_PRESET }, mergeAnnotations: true,
      })
    } catch (error) { throw this.#failure(error) }
    if (!ok(reply)) throw new CoreError('control_failed', 502)
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt > 0) await new Promise<void>(resolve => setTimeout(resolve, 100))
      let summaries: Record<string, RawSummary>
      try { summaries = await this.#summaries(runtime) } catch (error) { throw this.#failure(error) }
      const own = summaries[nativeId]
      const annotations = own && record(own.annotations) ? own.annotations : null
      if (own && annotations && annotations.permissionPreset === REQUEST_REVIEW_PRESET) {
        this.#permissions.set(nativeId, REQUEST_REVIEW_PRESET)
        return { permission: this.#permissionEntry(nativeId, own) }
      }
    }
    // A 2xx write that cannot be confirmed must not establish a managed baseline. Any older
    // baseline (if present) remains, so a later status read truthfully reports changed_by_user.
    throw new CoreError('control_failed', 502)
  }

  #cloneCard(card: CoreSurfaceApprovalCard): CoreSurfaceApprovalCard {
    return { ...card, actions: { ...card.actions } }
  }

  /** Opt-in sanitized send-loop trace for diagnosing native attribution; never logs text or ids. */
  #trace(event: Record<string, unknown>): void {
    const path = process.env.PIVOOM_ANTIGRAVITY_SEND_TRACE?.trim()
    if (!path) return
    try { appendFileSync(path, JSON.stringify({ at: new Date().toISOString(), ...event }) + '\n', 'utf8') } catch { /* diagnostics never affect sending */ }
  }

  /** Pending native permissions from accepted surface sends only; never from arbitrary loaded chats. */
  listApprovals(address: CoreSurfaceAddress): CoreSurfaceApprovalList {
    this.#online(address)
    return {
      approvals: [...this.#approvals.values()].filter(record => record.status === 'pending').map(record => this.#cloneCard(record.card)),
    }
  }

  #observeApproval(runtime: AntigravityDesktopRuntime, context: ApprovalContext, steps: Record<string, unknown>[], summary: RawSummary): 'waiting' | 'invalid' {
    const existing = this.#approvalByAttempt.get(context.attemptId)
    const candidate = parseApprovalCandidate(context.nativeId, steps, summary)
    if (!candidate) {
      const now = Date.now()
      let since = this.#approvalMissSince.get(context.attemptId)
      if (since === undefined) { since = now; this.#approvalMissSince.set(context.attemptId, since) }
      // The WAITING step and summary waitingSteps come from two endpoints and can become
      // visible one poll apart. Retry briefly before declaring an incomplete shape invalid.
      if (now - since < this.#invalidGraceMs) return 'waiting'
      if (existing) {
        if (existing.status === 'pending' || existing.status === 'checking') {
          this.#retireApproval(existing, 'gone')
          return 'invalid'
        }
        // A wait we already surfaced/answered may be mid-transition (or the answer check just
        // found it cleared); keep waiting for the terminal turn instead of misreporting it.
        return 'waiting'
      }
      return 'invalid'
    }
    this.#approvalMissSince.delete(context.attemptId)
    if (existing && existing.fingerprint === candidate.fingerprint && existing.trajectoryId === candidate.trajectoryId
      && existing.stepIndex === candidate.stepIndex && existing.generation === runtime.generation) {
      // Once this exact observed request had a card, never mint a second card for it after an
      // answer/retirement/transient disappearance. Only a genuinely changed request gets a new id.
      return 'waiting'
    }
    if (existing) {
      if (existing.status === 'checking' || existing.status === 'answering') return 'waiting'
      if (existing.status === 'pending') this.#retireApproval(existing, 'gone')
      else this.#approvals.delete(existing.itemId)
    }
    const itemId = randomUUID()
    const asksPerson = candidate.tool === 'run_command'
    const shellEvent = context.bindingRev !== undefined && context.policyRev !== undefined ? {
      type: 'permission.request', challenge: itemId, attempt_id: context.attemptId,
      member_id: context.memberId, space_id: context.spaceId,
      binding_rev: context.bindingRev, policy_rev: context.policyRev,
      can_allow_here:false, here_parts:[],
      tool: asksPerson ? 'execute' : 'unknown',
      title: asksPerson ? 'approval.terminal' : 'approval.platform_action',
      impact: asksPerson
        ? 'approval.terminal_risk'
        : 'approval.scope_unknown',
      ...(candidate.command !== null ? { command: candidate.command } : {}),
    } : null
    const record: ApprovalRecord = {
      status: 'pending', attemptId: context.attemptId, itemId, generation: runtime.generation, nativeId: context.nativeId,
      conversationRef: context.conversationRef, clientRequestId: context.clientRequestId, baseline: context.baseline,
      trajectoryId: candidate.trajectoryId, stepIndex: candidate.stepIndex, fingerprint: candidate.fingerprint,
      answerable: candidate.answerable, reusable:candidate.reusable, shellEvent, notified: false,
      card: {
        item_id: itemId, kind: 'approval', reason: 'permission_requested',
        space_id: context.spaceId, member_id: context.memberId, attempt_id: context.attemptId, message_id: context.messageId,
        created_at: new Date().toISOString(), platform: 'agy', surface: 'desktop',
        tool: candidate.tool, title: candidate.title, detail: candidate.detail, note: candidate.note,
        actions: { allow: candidate.answerable, deny: candidate.answerable }, scope: 'once',
        conversationRef: context.conversationRef, clientRequestId: context.clientRequestId,
      },
    }
    this.#approvals.set(itemId, record)
    this.#approvalByAttempt.set(context.attemptId, record)
    return 'waiting'
  }

  #noteNotWaiting(attemptId: string): void {
    const record = this.#approvalByAttempt.get(attemptId)
    if (record?.status === 'pending') this.#retireApproval(record, 'gone')
  }

  #finishAttempt(attemptId: string): void {
    const record = this.#approvalByAttempt.get(attemptId)
    if (record) this.#closeShellPermission(record)
    if (record && this.#approvals.has(record.itemId)) this.#approvals.delete(record.itemId)
    this.#approvalByAttempt.delete(attemptId)
    this.#approvalMissSince.delete(attemptId)
  }

  #approvalResult(record: ApprovalRecord | undefined, itemId: string, answer: CoreApprovalAnswer, state: CoreApprovalResultState, reason: CoreApprovalResultReason | null): CoreApprovalResult {
    if (record) this.#closeShellPermission(record)
    if (record) record.status = state === 'answered' ? 'answered' : state === 'failed' ? 'failed' : state === 'unknown_outcome' ? 'unknown' : 'gone'
    if (record) this.#approvals.delete(itemId)
    return { itemId, answer, state, reason }
  }

  /**
   * Re-read the native turn, require the exact observed waiting permission to still be there,
   * then call HandleCascadeUserInteraction at most once with ONCE scope. Never retries.
   */
  async answerApproval(address: CoreSurfaceAddress, input: { itemId: string; answer: CoreApprovalAnswer }): Promise<{ approval: CoreApprovalResult }> {
    if (typeof input.itemId !== 'string' || input.itemId.length === 0 || input.itemId.length > 100) throw new CoreError('invalid_input', 400)
    if (input.answer !== 'allow' && input.answer !== 'deny') throw new CoreError('invalid_input', 400)
    const runtime = this.#online(address)
    const pending = this.#approvals.get(input.itemId)
    if (!pending || pending.status !== 'pending' || pending.generation !== runtime.generation) {
      return { approval: { itemId: input.itemId, answer: input.answer, state: 'not_pending', reason: 'resolved_elsewhere' } }
    }
    if (!pending.answerable) return { approval: this.#approvalResult(pending, input.itemId, input.answer, 'not_pending', 'not_answerable') }
    pending.status = 'checking'

    let stepsReply: RpcReply
    let summaries: Record<string, RawSummary>
    try {
      stepsReply = await runtime.request('GetCascadeTrajectorySteps', { cascadeId: pending.nativeId, stepOffset: pending.baseline })
      summaries = await this.#summaries(runtime)
    } catch (error) {
      const lost = error instanceof AntigravityRequestError && (error.code === 'connection_lost' || error.code === 'not_connected')
      return { approval: this.#approvalResult(pending, input.itemId, input.answer, 'not_pending', lost ? 'connection_lost' : 'platform_error') }
    }
    if (!ok(stepsReply) || !record(stepsReply.body)) return { approval: this.#approvalResult(pending, input.itemId, input.answer, 'not_pending', 'platform_error') }
    const rawSteps = stepsReply.body.steps
    const steps = Array.isArray(rawSteps) ? rawSteps.filter(record) : []
    const own = summaries[pending.nativeId]
    const candidate = own ? parseApprovalCandidate(pending.nativeId, steps, own) : null
    if (!candidate) return { approval: this.#approvalResult(pending, input.itemId, input.answer, 'not_pending', 'resolved_elsewhere') }
    if (candidate.fingerprint !== pending.fingerprint || candidate.trajectoryId !== pending.trajectoryId || candidate.stepIndex !== pending.stepIndex) {
      return { approval: this.#approvalResult(pending, input.itemId, input.answer, 'not_pending', 'changed') }
    }

    pending.status = 'answering'
    let reply: RpcReply
    try {
      reply = await runtime.request('HandleCascadeUserInteraction', {
        cascadeId: pending.nativeId,
        interaction: {
          trajectoryId: pending.trajectoryId,
          stepIndex: pending.stepIndex,
          permission: { allow: input.answer === 'allow', scope: 'PERMISSION_SCOPE_ONCE' },
        },
      })
    } catch (error) {
      if (error instanceof AntigravityRequestError && error.code === 'not_connected') {
        return { approval: this.#approvalResult(pending, input.itemId, input.answer, 'not_pending', 'connection_lost') }
      }
      const lost = error instanceof AntigravityRequestError && error.code === 'connection_lost'
      return { approval: this.#approvalResult(pending, input.itemId, input.answer, 'unknown_outcome', lost ? 'connection_lost' : 'platform_error') }
    }
    if (!ok(reply)) return { approval: this.#approvalResult(pending, input.itemId, input.answer, 'failed', 'native_rejected') }
    return { approval: this.#approvalResult(pending, input.itemId, input.answer, 'answered', null) }
  }

  async createConversation(address: CoreSurfaceAddress): Promise<{ conversation: CoreConversationSummary }> {
    const runtime = this.#online(address)
    let cwd: string
    try {
      cwd = join(this.#workspaceRoot, randomUUID())
      mkdirSync(cwd, { recursive: true })
    } catch { throw new CoreError('control_failed', 502) }
    let reply: RpcReply
    try {
      reply = await runtime.request('StartCascade', {
        metadata: ANTIGRAVITY_METADATA, source: 'CORTEX_TRAJECTORY_SOURCE_INTERACTIVE_CASCADE', workspaceUris: [pathToFileURL(cwd).href],
      })
    } catch (error) { throw this.#failure(error) }
    if (!ok(reply) || !record(reply.body) || typeof reply.body.cascadeId !== 'string' || !UUID.test(reply.body.cascadeId)) {
      throw new CoreError('control_failed', 502)
    }
    const nativeId = reply.body.cascadeId
    const ref = this.#refFor(nativeId)
    try {
      const raw = (await this.#summaries(runtime))[nativeId]
      if (raw) return { conversation: this.#summary(nativeId, raw) }
    } catch { /* creation itself succeeded; report an unknown state rather than inviting a duplicate create */ }
    return {
      conversation: {
        conversationRef: ref, memberId: this.#memberResolver?.(nativeId) ?? null, title: null, state: 'unknown', createdAt: null, lastUsedAt: null, workspace: cwd, stepCount: null,
      },
    }
  }

  async renameConversation(address: CoreSurfaceAddress, input: { conversationRef: string; title: string }): Promise<{ conversation: CoreConversationSummary }> {
    if (typeof input.title !== 'string' || /[\u0000-\u001f\u007f\u2028\u2029]/.test(input.title)) throw new CoreError('invalid_input', 400)
    const title = input.title.trim()
    if (title.length === 0 || Array.from(title).length > MAX_TITLE) throw new CoreError('invalid_input', 400)
    const runtime = this.#online(address)
    const nativeId = this.#nativeFor(input.conversationRef)
    let reply: RpcReply
    try {
      reply = await runtime.request('UpdateConversationAnnotations', {
        cascadeId: nativeId, annotations: { title }, mergeAnnotations: true,
      })
    } catch (error) { throw this.#failure(error) }
    if (!ok(reply)) throw new CoreError('control_failed', 502)
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt > 0) await new Promise<void>(resolve => setTimeout(resolve, 100))
      const raw = (await this.#summaries(runtime))[nativeId]
      if (raw && record(raw.annotations) && raw.annotations.title === title) return { conversation: this.#summary(nativeId, raw) }
    }
    throw new CoreError('control_failed', 502)
  }

  /** Snapshot the staged originals as the proven repeated-media objects before any await. */
  #prepareMedia(attachmentIds: string[], images: import('./local-rpc.mts').Image[]): Record<string, unknown>[] {
    const limits = ANTIGRAVITY_DESKTOP_LIMITS
    if (attachmentIds.length + images.length > limits.maxFilesPerMessage) throw new CoreError('too_large', 413)
    let total = 0
    const media: Record<string, unknown>[] = []
    for (const id of attachmentIds) {
      const held = this.#staged.get(id)
      if (!held) throw new CoreError('attachment_missing', 404)
      total += held.meta.size
      if (total > limits.maxMessageBytes) throw new CoreError('too_large', 413)
      const item: Record<string, unknown> = {
        mimeType: held.meta.mediaType,
        inlineData: held.bytes.toString('base64'),
        displayName: held.meta.name,
        description: held.meta.kind + ' attachment',
      }
      if (held.meta.kind === 'video') item.durationSeconds = held.meta.durationSeconds
      media.push(item)
    }
    // Room images are already scoped to this turn. Never stage them in the shared picker.
    for (const [index, image] of images.entries()) {
      const ext = typeof image.mimeType === 'string' && Object.prototype.hasOwnProperty.call(ROOM_IMAGE_EXTENSION, image.mimeType)
        ? ROOM_IMAGE_EXTENSION[image.mimeType]!
        : null
      if (!ext || typeof image.data !== 'string') throw new CoreError('invalid_attachment', 400)
      const info = attachmentKind('image-' + (index + 1) + '.' + ext)
      const bytes = Buffer.from(image.data, 'base64')
      validateAttachmentBytes(info, bytes)
      total += bytes.length
      if (total > limits.maxMessageBytes) throw new CoreError('too_large', 413)
      media.push({ mimeType: info.mediaType, inlineData: bytes.toString('base64'), displayName: info.name, description: 'image attachment' })
    }
    return media
  }

  #result(clientRequestId: string, conversationRef: string, started: number, state: CoreSendState, reason: CoreSendReason | null, replyText: string | null = null): CoreSendResult {
    return { clientRequestId, conversationRef, state, replyText, reason, elapsedMs: Date.now() - started }
  }

  /** Which model a step ran on, by the id the desktop app lists it under. */
  #modelOf(runtime: AntigravityDesktopRuntime, steps: Record<string, unknown>[]) {
    for (const step of [...steps].reverse()) {
      const ref = record(step.metadata) ? step.metadata.generatorModel : null
      const found = typeof ref === 'string' && runtime.models.find(m => m.ref === ref || (record(m.ref) && m.ref.model === ref))
      if (found) return found
    }
    return null
  }

  /** What to ask for. A level alone goes with the model the conversation is on. null: leave it to the conversation. */
  async #requested(runtime: AntigravityDesktopRuntime, nativeId: string, baseline: number, choice: TurnChoice): Promise<unknown> {
    let model = choice.model
    if (!model) {
      let steps: Record<string, unknown>[] = []
      if (baseline > 0) try {
        const reply = await runtime.request('GetCascadeTrajectorySteps', { cascadeId: nativeId, stepOffset: Math.max(0, baseline - 20) })
        if (ok(reply) && record(reply.body) && Array.isArray(reply.body.steps)) steps = reply.body.steps.filter(record)
      } catch { /* the app's own default is asked for instead */ }
      model = splitAgyModel((this.#modelOf(runtime, steps) ?? runtime.models.find(m => m.isDefault))?.id ?? null).model
    }
    const id = choice.effort ? `${model}-${choice.effort}` : model
    return runtime.models.find(m => m.id === id)?.ref ?? null
  }

  async #sendOnce(runtime: AntigravityDesktopRuntime, nativeId: string, conversationRef: string, clientRequestId: string, text: string, attachmentIds: string[], images: import('./local-rpc.mts').Image[], origin?: { attemptId: string; messageId: string; spaceId: string; memberId: string; bindingRev: number; policyRev: number }, choice?: TurnChoice): Promise<CoreSendResult> {
    const started = Date.now()
    const unknown = (reason: CoreSendReason): CoreSendResult => this.#result(clientRequestId, conversationRef, started, 'unknown_outcome', reason)
    const media = this.#prepareMedia(attachmentIds, images)
    let metadata: RpcReply
    try { metadata = await runtime.request('GetConversationMetadata', { conversationId: nativeId }) } catch (error) { throw this.#failure(error) }
    if (!ok(metadata) || !record(metadata.body)) throw new CoreError('control_failed', 502)
    const rawNumber = metadata.body.numSteps
    const metaBaseline = typeof rawNumber === 'number' && Number.isSafeInteger(rawNumber) && rawNumber >= 0 ? rawNumber : null
    if (metaBaseline === null && rawNumber !== undefined) throw new CoreError('control_failed', 502)
    let baseline = metaBaseline ?? 0

    const before = await this.#summaries(runtime)
    if (!before[nativeId]) throw new CoreError('not_found', 404)
    const preCount = stepCountOf(before[nativeId].stepCount)
    let baselineAdjusted = false
    if (preCount !== null && preCount !== baseline) {
      // Metadata is normally authoritative, but a lagging/missing counter must not push the
      // watermark past the new turn. Keep the earlier proven count so positions n0.. stay visible.
      const adjusted = metaBaseline === null ? preCount : Math.min(preCount, baseline)
      baselineAdjusted = adjusted !== baseline
      baseline = adjusted
    }
    this.#trace({
      event: 'send_start', clientRequestId, conversationRef, metaBaseline, preCount, baseline, baselineAdjusted,
      preState: stateOf(before[nativeId]),
    })
    const state = stateOf(before[nativeId])
    if (state !== 'idle') throw new CoreError(state === 'busy' || state === 'waiting' ? 'member_busy' : 'not_ready', 409)

    const payload: Record<string, unknown> = {
      metadata: ANTIGRAVITY_METADATA, cascadeId: nativeId, items: [{ text }], deliveryStrategy: 'MESSAGE_DELIVERY_STRATEGY_WHEN_IDLE',
    }
    if (baseline === 0) {
      const config = runtime.defaultCascadeConfig
      if (!config) throw new CoreError('not_ready', 409)
      payload.cascadeConfig = config
    }
    // A choice the app no longer offers never costs the message: it goes on with what the conversation has.
    const requested = choice ? await this.#requested(runtime, nativeId, baseline, choice) : null
    if (requested !== null) payload.cascadeConfig = { plannerConfig: { requestedModel: requested } }
    if (media.length > 0) payload.media = media

    let sent: RpcReply
    const sentAt = Date.now()
    try { sent = await runtime.request('SendUserCascadeMessage', payload) } catch (error) {
      delete payload.media
      media.length = 0
      if (error instanceof AntigravityRequestError && error.code === 'not_connected') throw new CoreError('not_connected', 409)
      this.#consume(attachmentIds)
      return unknown(error instanceof AntigravityRequestError && error.code === 'connection_lost' ? 'connection_lost' : 'platform_error')
    }
    delete payload.media
    media.length = 0
    if (!ok(sent)) throw new CoreError('control_failed', 502)
    this.#consume(attachmentIds)
    this.#trace({ event: 'send_accepted', clientRequestId, baseline, httpStatus: sent.status, sentAt })

    // Words put into this turn while it runs, see noteText. They are Pivoom's own and make it nobody else's.
    const live: LiveTurn = { runtime, nativeId, notes: [] }
    this.#live.set(clientRequestId, live)
    const itemsOf = (step: Record<string, unknown>) => record(step.userInput) && Array.isArray(step.userInput.items) ? step.userInput.items : []
    const noteOf = (step: Record<string, unknown>) => step.type === 'CORTEX_STEP_TYPE_USER_INPUT'
      ? live.notes.find(note => itemsOf(step).some(item => record(item) && item.text === note.text)) : undefined
    const inputsOf = (steps: Record<string, unknown>[]) => steps.filter(step => step.type === 'CORTEX_STEP_TYPE_USER_INPUT' && !noteOf(step))

    // From here on the native service accepted one send. Never send again: only classify what can be attributed.
    // Long work is still work: only the time the conversation stands idle without an answer counts.
    let lastAtWork = sentAt
    // The steps are read before the state: only steps read after it was seen idle are sure to hold the final answer.
    let seenIdle = false
    const approvalContext: ApprovalContext = {
      attemptId: origin?.attemptId ?? randomUUID(), messageId: origin?.messageId ?? randomUUID(),
      spaceId: origin?.spaceId ?? 'desktop-surface', memberId: origin?.memberId ?? 'desktop-surface',
      ...(origin ? { bindingRev: origin.bindingRev, policyRev: origin.policyRev } : {}),
      clientRequestId, nativeId, conversationRef, baseline,
    }
    try {
      while (true) {
      let stepsReply: RpcReply
      try {
        stepsReply = await runtime.request('GetCascadeTrajectorySteps', { cascadeId: nativeId, stepOffset: baseline })
      } catch (error) {
        const lost = error instanceof AntigravityRequestError && (error.code === 'connection_lost' || error.code === 'not_connected')
        this.#trace({ event: 'steps_transport_error', clientRequestId, elapsedMs: Date.now() - sentAt, lost })
        return unknown(lost ? 'connection_lost' : 'platform_error')
      }
      if (!ok(stepsReply) || !record(stepsReply.body)) return unknown('platform_error')
      // At the end of the loaded steps (including a fresh zero-step conversation) the native
      // service answers 200 without a `steps` array. That means "no new steps yet", not a
      // broken reply: after an accepted send the new turn may not be visible on the first read.
      const rawSteps = stepsReply.body.steps
      if (rawSteps !== undefined && rawSteps !== null && !Array.isArray(rawSteps)) return unknown('platform_error')
      let steps = Array.isArray(rawSteps) ? rawSteps.filter(record) : []
      const inputs = inputsOf(steps)
      for (const step of steps) noteOf(step)?.settle('in')
      if (inputs.length > 1) return this.#result(clientRequestId, conversationRef, started, 'withheld', 'mixed_user_input')
      let ours = false
      if (inputs.length === 1) {
        const rawInput = record(inputs[0]!.userInput) && Array.isArray(inputs[0]!.userInput.items) ? inputs[0]!.userInput.items : []
        ours = rawInput.some(item => record(item) && item.text === text)
        if (!ours) return this.#result(clientRequestId, conversationRef, started, 'withheld', 'mixed_user_input')
      }

      let summaries: Record<string, RawSummary>
      try { summaries = await this.#summaries(runtime) } catch (error) {
        const failure = this.#failure(error)
        this.#trace({ event: 'summary_transport_error', clientRequestId, elapsedMs: Date.now() - sentAt, error: failure.message })
        return unknown(failure.message === 'connection_lost' || failure.message === 'not_connected' ? 'connection_lost' : 'platform_error')
      }
      const own = summaries[nativeId]
      if (!own) return unknown('platform_error')
      let waiting = (Array.isArray(own.waitingSteps) && own.waitingSteps.length > 0)
        || steps.some(step => step.status === 'CORTEX_STEP_STATUS_WAITING')
      let fallback: { offset: number; returned: number; sliced: number; inputs: number; ours: boolean } | null = null
      if (waiting && !ours && inputs.length === 0 && baseline > 0) {
        // A live turn may surface the WAITING step while an exact-offset read is still missing
        // the USER_INPUT at the boundary. Re-read one bounded window behind the watermark and
        // attribute only positions >= baseline; never infer attribution from summary alone.
        const wideOffset = Math.max(0, baseline - 16)
        if (wideOffset < baseline) {
          try {
            const wide = await runtime.request('GetCascadeTrajectorySteps', { cascadeId: nativeId, stepOffset: wideOffset })
            if (ok(wide) && record(wide.body) && Array.isArray(wide.body.steps)) {
              const all = wide.body.steps.filter(record)
              const sliced = all.filter((_, index) => wideOffset + index >= baseline)
              const wideInputs = inputsOf(sliced)
              let wideOurs = false
              fallback = { offset: wideOffset, returned: all.length, sliced: sliced.length, inputs: wideInputs.length, ours: false }
              if (wideInputs.length > 1) return this.#result(clientRequestId, conversationRef, started, 'withheld', 'mixed_user_input')
              if (wideInputs.length === 1) {
                const items = record(wideInputs[0]!.userInput) && Array.isArray(wideInputs[0]!.userInput.items) ? wideInputs[0]!.userInput.items : []
                wideOurs = items.some(item => record(item) && item.text === text)
                fallback.ours = wideOurs
                if (!wideOurs) return this.#result(clientRequestId, conversationRef, started, 'withheld', 'mixed_user_input')
                steps = sliced
                ours = true
                waiting = true
              }
            }
          } catch { /* fallback is diagnostic/extra; the next regular poll retries read-only */ }
        }
      }
      let observed: 'waiting' | 'invalid' | null = null
        if (waiting) {
          if (ours) {
            observed = this.#observeApproval(runtime, approvalContext, steps, own)
          }
        } else this.#noteNotWaiting(approvalContext.attemptId)
      this.#trace({
        event: 'poll', clientRequestId, elapsedMs: Date.now() - sentAt, baseline, stepsStatus: stepsReply.status,
        rawStepsArray: Array.isArray(rawSteps), rawStepCount: Array.isArray(rawSteps) ? rawSteps.length : 0,
        stepsCount: steps.length, rawStepTrailing: steps.slice(-4).map(step => ({
          type: typeof step.type === 'string' ? step.type : null,
          status: typeof step.status === 'string' ? step.status : null,
          sourceStepIndex: waitIdentity(step).stepIndex,
        })),
        inputCount: inputs.length, inputLengths: inputs.flatMap(step => record(step.userInput) && Array.isArray(step.userInput.items)
          ? step.userInput.items.flatMap(item => record(item) && typeof item.text === 'string' ? [item.text.length] : []) : []),
        ours, summaryWaiting: Array.isArray(own.waitingSteps) ? own.waitingSteps.length : -1,
        summaryStatus: typeof own.status === 'string' ? own.status : null, waiting, fallback, observed,
        pendingCards: [...this.#approvals.values()].filter(entry => entry.status === 'pending').length,
      })
      if (observed === 'invalid') return unknown('waiting_permission')

      const settled = own.status === 'CASCADE_RUN_STATUS_IDLE' && !waiting
      if (ours && approvalContext.memberId !== 'desktop-surface') this.#work.set(clientRequestId, stepsShown(steps))
      if (ours && settled && !seenIdle) { seenIdle = true; continue }
      seenIdle = settled
      const replies: string[] = []
      let errored = false
      // The answer to words put in on the way comes after them.
      let answered = 0
      for (const step of steps) {
        if (noteOf(step)) answered = replies.length
        if (step.type === 'CORTEX_STEP_TYPE_ERROR_MESSAGE') errored = true
        if (step.type !== 'CORTEX_STEP_TYPE_PLANNER_RESPONSE' || step.status !== 'CORTEX_STEP_STATUS_DONE' || !record(step.plannerResponse)) continue
        const response = step.plannerResponse.response
        if (typeof response === 'string' && response.trim().length > 0) replies.push(response.trim())
      }
      if (ours && errored && settled) {
        return this.#result(clientRequestId, conversationRef, started, 'failed', 'error_step')
      }
      // Accepted words that have not shown yet, or are not answered yet, are given a moment before the turn counts as over.
      if (settled) live.idleSince ??= Date.now()
      else live.idleSince = undefined
      const open = live.notes.some(note => !note.entered) || live.notes.length > 0 && replies.length === answered
      if (ours && settled && replies.length > 0 && !(open && Date.now() - live.idleSince! < NOTE_GRACE_MS)) {
        // A few plain words after a note do not replace the answer given before it.
        const envelope = (reply: string) => /^(?:\{|```)/.test(reply)
        if (live.notes.length && !envelope(replies.at(-1)!) && replies.some(envelope)) replies.push(replies.findLast(envelope)!)
        const used = this.#modelOf(runtime, steps)
        return { ...this.#result(clientRequestId, conversationRef, started, 'replied', null, replies[replies.length - 1]!),
          ...(used ? { used: { model: used.id, effort: null, provider: 'antigravity' } } : {}) }
      }
      if (!settled) lastAtWork = Date.now()
      else if (Date.now() - lastAtWork >= this.#waitMs) return unknown('timeout')
      await new Promise<void>(resolve => setTimeout(resolve, this.#pollMs))
      }
    } finally {
      this.#live.delete(clientRequestId)
      for (const note of live.notes) note.settle('unsure')
      this.#finishAttempt(approvalContext.attemptId)
    }
  }

  /** What a member's turn said and did so far, as of the last look at it. */
  workOf(clientRequestId: string, last = false): ProcessItem[] | null {
    const items = this.#work.get(clientRequestId)
    if (!items) return null
    if (last) this.#work.delete(clientRequestId)
    return last ? items.map(item => item.type === 'step' && (item.status === 'running' || item.status === 'waiting') ? { ...item, status: 'cancelled' } : item) : items
  }

  /** Words for a turn Pivoom started here and that is still at work. The app takes them in at its next model call. */
  async noteText(clientRequestId: string, text: string, images: import('./local-rpc.mts').Image[] = []): Promise<'in' | 'returned' | 'unsure'> {
    const live = this.#live.get(clientRequestId)
    text = text.trim()
    if (!live || live.idleSince || !text || text.length > MAX_TEXT) return 'returned'
    const taken = Promise.withResolvers<'in' | 'unsure'>()
    const note: Note = { text, entered: false, settle(result) { note.entered ||= result === 'in'; taken.resolve(result) } }
    live.notes.push(note)
    try {
      const sent = await live.runtime.request('SendUserCascadeMessage', { metadata: ANTIGRAVITY_METADATA, cascadeId: live.nativeId,
        items: [{ text }], deliveryStrategy: 'MESSAGE_DELIVERY_STRATEGY_NEXT_INVOCATION', ...(images.length ? { media: this.#prepareMedia([], images) } : {}) })
      if (!ok(sent)) { live.notes.splice(live.notes.indexOf(note), 1); return 'returned' }
    } catch (error) {
      if (!(error instanceof AntigravityRequestError && error.code === 'not_connected')) return 'unsure'
      live.notes.splice(live.notes.indexOf(note), 1)
      return 'returned'
    }
    return taken.promise
  }

  async sendText(address: CoreSurfaceAddress, input: {
    conversationRef: string; clientRequestId: string; text: string; attachmentIds?: string[]
    /** Internal-only: dispatch supplies the real room/member/message/attempt shown on approval cards. */
    images?: import('./local-rpc.mts').Image[]
    choice?: TurnChoice
    memberOrigin?: { attemptId: string; messageId: string; spaceId: string; memberId: string; bindingRev: number; policyRev: number }
  }): Promise<CoreSendResult> {
    if (typeof input.clientRequestId !== 'string' || !REQUEST_KEY.test(input.clientRequestId)) throw new CoreError('invalid_input', 400)
    if (typeof input.text !== 'string' || input.text.includes('\u0000')) throw new CoreError('invalid_input', 400)
    const text = input.text.trim()
    if (text.length === 0 || text.length > MAX_TEXT) throw new CoreError('invalid_input', 400)
    if (typeof input.conversationRef !== 'string' || input.conversationRef.length === 0 || input.conversationRef.length > 100) throw new CoreError('invalid_input', 400)
    let attachmentIds: string[] = []
    if (input.attachmentIds !== undefined) {
      if (!Array.isArray(input.attachmentIds) || input.attachmentIds.length > MAX_PENDING_FILES) throw new CoreError('invalid_input', 400)
      for (const id of input.attachmentIds) {
        if (typeof id !== 'string' || id.length === 0 || id.length > 100) throw new CoreError('invalid_input', 400)
      }
      attachmentIds = [...input.attachmentIds]
      if (attachmentIds.length > ANTIGRAVITY_DESKTOP_LIMITS.maxFilesPerMessage) throw new CoreError('too_large', 413)
    }
    const memberOrigin = input.memberOrigin
    const safeOriginId = (value: unknown) => typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,200}$/.test(value)
    if (memberOrigin !== undefined && (!memberOrigin || typeof memberOrigin !== 'object'
      || !safeOriginId(memberOrigin.attemptId) || !safeOriginId(memberOrigin.messageId)
      || !safeOriginId(memberOrigin.spaceId) || !safeOriginId(memberOrigin.memberId)
      || !Number.isSafeInteger(memberOrigin.bindingRev) || memberOrigin.bindingRev < 1
      || !Number.isSafeInteger(memberOrigin.policyRev) || memberOrigin.policyRev < 1)) throw new CoreError('invalid_input', 400)
    const images = input.images ?? []
    if (images.length && (!memberOrigin || attachmentIds.length)) throw new CoreError('invalid_input', 400)
    const imageKeys = images.map(({ mimeType, data }) => [mimeType, createHash('sha256').update(data).digest('hex')])
    const fingerprint = JSON.stringify([address.platform, address.surface, input.conversationRef, text, attachmentIds, imageKeys])
    const prior = this.#sends.get(input.clientRequestId)
    if (prior) {
      if (prior.fingerprint !== fingerprint) throw new CoreError('request_conflict', 409)
      return prior.result
    }
    const runtime = this.#online(address)
    const nativeId = this.#nativeFor(input.conversationRef)
    const result = this.#sendOnce(runtime, nativeId, input.conversationRef, input.clientRequestId, text, attachmentIds, images, memberOrigin, input.choice)
    this.#sends.set(input.clientRequestId, { fingerprint, result })
    return result
  }
}
