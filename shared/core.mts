// What the core hands out over its local HTTP interface, as the page sees it through the shell.
// Types only: nothing here runs, and nothing may import a platform (DOM, Electron, Node, the database).
//
// Written from the core's own code, checked against answers of a real core run with stand-in members, and
// reviewed by the core's owner (see shared/README.md). Value sets are closed to what the core writes today;
// a value the core starts writing is added here in the same commit.

/** Ids are opaque strings to the page: never parse them. */
export type SpaceId = string
export type MemberId = string
export type MessageId = string
export type AttemptId = string
export type WorkId = string
export type AttachmentId = string
/** ISO 8601 time, as the core writes it. */
export type Time = string

// ---- spaces ----

export type SpaceKind = 'lobby' | 'room' | 'direct'
export type SpaceState = 'active' | 'paused' | 'archived'

/** What every space carries, also a direct chat just opened. */
export interface SpaceHead {
  space_id: SpaceId
  kind: SpaceKind
  title: string
  revision: number
  stream_revision: number
  state: SpaceState
  paused_by: MemberId | null
}

/** What deleting a room takes away. busy: a member is answering there, so it cannot go yet. */
export interface RoomRemoval {
  space_id: SpaceId
  title: string
  revision: number
  busy: boolean
  messages: number
  files: number
  works: number
  memories: number
  /** Ideas, to-dos and goals that go with it. */
  board: number
}

/** A space as listed or read: the head, the room's own fields and the reader's place in it. */
export interface Space extends SpaceHead {
  summary: string
  visibility: 'all' | 'members'
  pinned: boolean
  quiet: boolean
  created_by: MemberId
  /** The message a room was opened from, if the reader may see it. */
  source: { space_id: SpaceId; message_id: MessageId } | null
  member_ids: MemberId[]
  joined: boolean
  /** Members whose platform forbids commercial use cannot be let in. */
  for_money?: boolean
  /** The user's own folder members work in here, if one was chosen. Show it, never send it anywhere. */
  folder?: string | null
  invited_member_ids: MemberId[]
  read_message_id: MessageId | null
  first_unread_message_id: MessageId | null
  /** Rooms count no unread messages; they show activity instead. */
  unread: number
  activity: boolean
}

/** One reading of a platform's quota. `antigravity`, not the platform id `agy`. */
export interface QuotaRow {
  platform: 'codex' | 'antigravity' | 'claude' | 'dsh'
  window: 'fiveHours' | 'week' | 'month' | null
  used_percent: number | null
  observed_at: Time | null
  resets_at: Time | null
  reason: 'no_reading' | 'not_installed' | 'timeout' | 'group_missing' | 'not_supported' | 'record_fallback' | 'group_measured' | 'turn_reported' | 'not_observed' | null
}

/** A member's picture, chosen by the user and kept with the member's id. Absent: the first letter of the name on a colour from the id. */
export type Look =
  | { kind: 'text'; text: string; hue: number }
  | { kind: 'image'; src: string }
  | { kind: 'preset'; id: string; hue?: number }

export interface QuotaGuard {
  platform: string
  limit: number
  /** The platform itself said it has no quota left, though no window reads full. */
  refused: boolean
  stopped: boolean
  unknown: boolean
  override_until: Time | null
  windows: QuotaRow[]
  resets_at: Time | null
  since: Time
}

export interface MemberEntry {
  /** Operator-supplied responsibility, independent of self-description and permissions. */
  role?: string
  quota_guard?: QuotaGuard
  member_id: MemberId
  display_name: string
  default_name: string
  /** Set only in the user's own list of members. */
  look?: Look | null
  /** What the member says of itself; only a reference. */
  about: string | null
  quota: QuotaRow[] | null
}

export interface SpaceList {
  spaces: Space[]
  members: MemberEntry[]
}

// ---- messages and attempts ----

/** How far one member's turn on a message came. */
export type AttemptState =
  | 'submitted' | 'running' | 'replied' | 'legitimate_silence' | 'stopped' | 'withheld'
  | 'ended_without_reply' | 'unknown_outcome' | 'settled' | 'selected' | 'resumed'

/** A delivery shows its attempt's state once there is one. `selected` never shows: the delivery is queued again.
 * `claimed` is a stored state the joined view normally covers; kept for old rows. */
export type DeliveryState = 'queued' | 'blocked' | 'withdrawn' | 'included' | 'claimed' | Exclude<AttemptState, 'selected'>

export type DeliveryMode = 'full' | 'summary' | 'duty'
export type Wake = 'direct' | 'mention' | 'owner' | 'quoted' | 'participant' | 'conversation' | 'subscription' | 'duty' | 'talk'

/** What of one attachment reached a member. Never paths, text, bytes or image positions. */
export type AttachmentInput =
  | { attachment_id: AttachmentId; mode: 'image' | 'text' | 'file' }
  | {
      attachment_id: AttachmentId; mode: 'omitted'
      reason: 'summary_only' | 'local_only' | 'image_unsupported' | 'image_model_unsupported' | 'image_transport_unsupported' | 'image_unknown' | 'image_format' | 'image_limit' | 'text_limit' | 'attachment_missing'
    }

/** Why a message could not go into the turn a member is at. It stays in line and goes out as ever. */
export type InterjectReason = 'unsupported' | 'restart' | 'elsewhere' | 'session_busy' | 'not_at_work' | 'own_turn' | 'away'
export interface InterjectResult { member_id: MemberId; state: 'sending' | 'queued'; reason?: InterjectReason }

export interface Delivery {
  member_id: MemberId
  mode: DeliveryMode
  /** Why the member was woken; null when it only reads along. */
  wake: Wake | null
  attempt_id: AttemptId | null
  state: DeliveryState
  /** Put into a turn already at work: on its way, taken in, or sent without the platform saying so. */
  interject?: 'sending' | 'in' | 'unsure'
  attachment_inputs?: AttachmentInput[]
}

export interface AttachmentMeta {
  attachment_id: AttachmentId
  name: string
  media_type: string
  size: number
}

export interface StagedAttachment extends AttachmentMeta {
  created_at: Time
}

/** What a member leaves to the user. An answer is an ordinary message, never a permission. */
export type Ask =
  | { kind: 'choice'; question: string; options: { label: string; note: string }[]; recommended: number | null }
  | { kind: 'question' | 'review'; question: string; options: []; recommended: null }

/** settled: the member said itself the matter is done (ask_done). */
export type AskState = 'open' | 'answered' | 'dismissed' | 'settled'

export type MessageStatus = 'posted' | 'submitted' | 'native_reply' | 'local_only' | 'imported'

export interface SessionMove {
  kind: 'opened' | 'switched' | 'blocked'
  title: string | null
  domain: 'cli' | 'desktop'
  /** Why this one, in the member's words or one of Pivoom's; when blocked, why not the other. */
  reason: string | null
  source?: string
  wanted_title?: string | null
}

export interface Message {
  system_event?: 'work.takeover' | 'work.update' | 'work.unclaimed' | 'session.arrived' | 'talk.close'
    | 'project.step' | 'project.go_on' | 'project.check' | 'project.sum' | 'project.invalid'
    | 'project.take_over' | 'project.changed' | 'project.recheck' | 'project.replan' | 'project.lay_out' | 'project.arranged' | 'project.ready' | 'project.resumed'
    | 'work.resumed' | 'board.arranged' | 'board.lead'
  /** The one conclusion members wrote after talking something over. */
  conclusion?: true
  /** Only on an answer from another session than the last one here, or one that stayed although another was asked for. */
  session_move?: SessionMove
  space_id: SpaceId
  message_id: MessageId
  body: string
  created_at: Time
  author_id: MemberId
  author_name: string
  status: MessageStatus
  attachments?: AttachmentMeta[]
  /** Only for the user's own requests; null on the others. */
  client_request_id: string | null
  mentioned_member_ids: MemberId[]
  reply_to_message_id: MessageId | null
  private_memory?: true
  /** Posted by a scheduled task of the user's, not typed just now. */
  scheduled?: { kind: 'scheduled'; schedule_id: string; title: string; due_at: Time; sent_at: Time; late: boolean; catch_up: boolean
    /** The member who made the task, and the one whose words these are. Null: the user. */
    made_by: MemberId | null; written_by: MemberId | null }
  /** Rooms opened from this message that the reader may see. */
  room_ids?: SpaceId[]
  /** A matter the member left to the user, and whether it is still open. */
  ask?: Ask & { state: AskState; answer_message_id: MessageId | null }
  deliveries: Delivery[]
}

export interface Task {
  space_id: SpaceId
  task_id: string
  client_request_id: string
  title: string
  status: 'registered'
  created_at: Time
}

/** Members talking something over: each answers alone, then they answer each other, then one writes the conclusion. */
export interface Discussion {
  /** The question of the user's it is about. */
  message_id: MessageId
  phase: 'talking' | 'closing'
  round: number
  members: MemberId[]
  /** Those who are speaking or about to. */
  waiting: MemberId[]
  closer: MemberId | null
}

export interface Snapshot {
  space: Space
  messages: Message[]
  tasks: Task[]
  /** What members are talking over here at the moment. */
  discussion?: Discussion | null
  next_before: MessageId | null
  next_after: MessageId | null
}

// ---- work ----

export type WorkState = 'open' | 'planned' | 'working' | 'waiting' | 'partial' | 'done' | 'verified' | 'closed'

/** What a member who took no part found when checking a result. */
export interface WorkReview {
  reviewer: MemberId
  checks: string
  evidence: string
  findings: string
}

/** A matter as the core keeps it. */
export interface ChecklistItem {
  id: number
  source: 'original' | 'owner' | 'user'
  text: string
  mark: 'do' | 'skip' | 'na' | null
  reason?: string | null
  evidence?: string | null
  review?: WorkReview & {status:'checked'|'issue'|'unable'}
}

export interface WorkItem {
  checking?: {member_id:MemberId; round:number}
  check_stuck?: 'no_checker'|'rounds'
  check_error?: string
  check_candidates?: MemberId[]
  checklist?: {version:number; items:ChecklistItem[]}
  delivery?: {message_id:MessageId; version:number; done:number; skipped:number; na:number
    missing:{id:number;reason:'unmarked'|'evidence_required'|'review_issue'}[]}
  costs?: {platform:string; tokens:number|null; reported_calls:number; unknown_calls:number
    status:'reported'|'partial'|'unknown'}[]
  space_id: SpaceId
  message_id: MessageId
  part: number
  work_id: WorkId
  title: string
  owner_id: MemberId | null
  generation: number
  state: WorkState
  participants: MemberId[]
  created_at: Time
  updated_at: Time
  result_message_id?: MessageId | null
  review?: WorkReview
  next?: string | null
  progress?: string | null
  takeover?: boolean
  offered_to?: MemberId | null
  /** One step of a bigger matter: what it waits for, and who checks it. `check: false` passes as soon as it is handed in. */
  step?: { project_id: WorkId; n: number; after: number[]; check: boolean; checker?: MemberId | null; files?: string[]; unchecked?: boolean; external?: boolean | 'message' }
  /** A matter laid out in steps. Paused: nobody further is called. */
  plan?: { state: 'active' | 'paused' }
  /** Why nobody is called any further for it. */
  stuck?: ProjectStuck
  /** The goal it hangs on, and the to-do it was started from. */
  goal_id?: string | null
  todo_id?: string | null
  /** Pivoom put its owner to it, for a goal the user switched that on for. */
  arranged?: boolean
  /** Set aside by itself. `held`: nobody is called for it, be it for that or for a goal above that was set aside. */
  shelved?: Shelved
  /** Let go on by name, whatever is above it. */
  released?: boolean
  held?: boolean
}

export interface Shelved { at: Time; by: MemberId | null; reason?: string }

/** `by: null` is the user. message_id: the words it was taken from. */
interface BoardEntry {
  item_id: string
  space_id: SpaceId
  message_id: MessageId | null
  text: string
  by: MemberId | null
  created_at: Time
  updated_at: Time
  /** Goes up with every change: a move on an older one is refused. */
  generation: number
  /** Why it was dropped. */
  reason?: string
}
/** Something that came to mind. It is kept and never acted on. taken: it became a to-do. */
export interface BoardIdea extends BoardEntry {
  kind: 'idea'
  state: 'new' | 'talking' | 'taken' | 'dropped'
  /** The same thing said again, or something added to it. */
  notes: { by: MemberId | null; text: string; at: Time; message_id: MessageId | null }[]
  talks: { space_id: SpaceId; message_id: MessageId; at: Time }[]
  todo_id: string | null
}
/** Settled, and nobody has begun. proposed: a member put it up and the user has not agreed yet. started: work_id speaks for it from there. */
export interface BoardTodo extends BoardEntry {
  kind: 'todo'
  state: 'proposed' | 'waiting' | 'started' | 'dropped'
  done: string[]
  goal_id: string | null
  /** Whom the user wants to do it; null leaves it open. */
  owner_id: MemberId | null
  /** Something goes out to others or is paid along the way. */
  external: boolean
  /** The user said that one like this may go ahead. */
  allowed?: boolean
  folder?: string
  folder_spare?: boolean
  /** Only under a goal members are put to by themselves: what becomes of it now. */
  stand?: TodoStand
  /** Lower comes first. */
  rank: number
  idea_id: string | null
  work_id: WorkId | null
  shelved?: Shelved
  released?: boolean
  held: boolean
}
/** next: begun in a moment. after: something else of that goal is under way. ask: it sends or pays something and waits for the user's word.
 *  busy: whoever could do it has their hands full. nobody: nobody who could is here with quota left. stopped: too much of that goal waits already. */
export interface TodoStand { why: 'next' | 'after' | 'ask' | 'busy' | 'nobody' | 'stopped'; who?: MemberId }
export interface GoalProgress { total: number; done: number; doing: number; waiting: number; blocked: number; shelved: number }
export interface BoardGoal extends BoardEntry {
  kind: 'goal'
  state: 'proposed' | 'active' | 'reached' | 'dropped'
  /** What is true once it is reached. */
  done: string[]
  lead_id: MemberId | null
  parent_id: string | null
  /** The user lets members be put to the to-dos under it without being asked each time. */
  auto: boolean
  /** Switched on here or by a goal above. */
  arranged: boolean
  folder?: string
  folder_spare?: boolean
  shelved?: Shelved
  released?: boolean
  held: boolean
  progress: GoalProgress
}
export type BoardItem = BoardIdea | BoardTodo | BoardGoal
/** archive_warnings: what of the readable copies could not be written; the records themselves are fine. */
export interface BoardView { goals: BoardGoal[]; todos: BoardTodo[]; ideas: BoardIdea[]; archive_warnings?: string[] }

/** One step as the user or a member lays it out; `after` counts from 1. */
export interface PlanStep { title: string; owner?: MemberId | null; after?: number[]; check?: MemberId | false; external?: boolean }

export type ProjectStuck = 'member_away' | 'quota' | 'no_checker' | 'no_progress' | 'returned' | 'interrupted' | 'unsure' | 'needs_ok'

/**
 * A task document is a durable projection of the work item, its checklist,
 * deliveries and reviews. The work record remains authoritative; this shape is
 * what a member starting or taking over a task can read without replaying the
 * whole conversation. Changes are appended as numbered revisions.
 */
export type WorkDocumentRequirementState =
  'pending' | 'done' | 'skipped' | 'not_applicable' | 'changes_requested'

export interface WorkDocumentRequirement {
  id: number
  source: 'original' | 'owner' | 'user'
  text: string
  state: WorkDocumentRequirementState
  mark: 'do' | 'skip' | 'na' | null
  reason: string | null
  evidence: string | null
  review: (WorkReview & { status: 'checked' | 'issue' | 'unable' }) | null
  updated_at: Time
}

export interface WorkDocumentEvent {
  revision: number
  at: Time
  action: string
  actor: MemberId | null
  state: WorkState
  progress: string | null
  next: string | null
  summary: string
}

export interface WorkDocumentOpenItem {
  kind: 'unmarked' | 'evidence_required' | 'review_issue' | 'blocked' | 'handoff'
  requirement_id: number | null
  detail: string | null
}

export interface WorkDocumentMaterial {
  message_id: MessageId
  /** First readable line of the user's message, or a file-list label when it had no words. */
  label: string
  attachments: { attachment_id: string; name: string; media_type: string; size: number }[]
}

/** A user requirement change or a conclusion reached in a recorded discussion. */
export interface WorkDocumentDecision {
  id: string
  kind: 'user_requirement' | 'discussion_conclusion'
  at: Time
  /** What was added or concluded. For a user requirement this is their exact recorded text. */
  text: string
  /** For a user requirement: all requirements already present when it was added, verbatim. */
  previous: string | null
  previous_requirement_ids: number[]
  requirement_id: number | null
  /** Present for a discussion conclusion. */
  message_id: MessageId | null
  source_message_id: MessageId | null
  by: string
}

export interface WorkDocument {
  schema_version: 1
  revision: number
  work_id: WorkId
  space_id: SpaceId
  title: string
  state: WorkState
  owner_id: MemberId | null
  participants: MemberId[]
  created_at: Time
  updated_at: Time
  /** User-authored source messages and the names (never bytes) of their attachments. */
  materials: WorkDocumentMaterial[]
  /** Ordered by when they were recorded; verbatim user additions and recorded conclusions only. */
  decisions: WorkDocumentDecision[]
  requirements: WorkDocumentRequirement[]
  /** The active, verified or incomplete result; a superseded result is history, not a current deliverable. */
  deliverables: {
    status: 'not_submitted' | 'incomplete' | 'submitted'
    result_message_id: MessageId | null
    /** A bounded excerpt of what was actually delivered, not merely a status. */
    summary: string | null
    /** Files attached to the delivered result; content remains behind the original message grant. */
    artifacts: { attachment_id: string; name: string; media_type: string; size: number }[]
    checklist_version: number | null
    done: number
    skipped: number
    na: number
    missing: { id: number; reason: 'unmarked' | 'evidence_required' | 'review_issue' }[]
  }
  verification: {
    status: 'not_submitted' | 'claimed' | 'incomplete' | 'changes_requested' | 'verified' | 'closed'
    by_member_id: MemberId | null
    checks: string | null
    evidence: string | null
    findings: string | null
  }
  progress: string | null
  next_step: string | null
  offered_to: MemberId | null
  open_items: WorkDocumentOpenItem[]
  source_message_ids: MessageId[]
  /** The newest bounded slice; the complete, immutable snapshots live in revisions. */
  history: WorkDocumentEvent[]
  history_truncated: boolean
}

export interface WorkDocumentRevision {
  revision: number
  created_at: Time
  action: string
  changes: string[]
  document: WorkDocument
}

/** The single work shape put in a member's turn: full for relevant work, a one-line index otherwise. */
export type WorkMemberProjection = {
  work_id: WorkId
  title: string
  owner_id: MemberId | null
  state: WorkState
} & Partial<Pick<WorkDocument, 'revision' | 'updated_at' | 'progress' | 'offered_to' | 'requirements' |
  'materials' | 'deliverables' | 'open_items' | 'next_step'>> & {
  decisions?: Partial<WorkDocumentDecision>[]
  takeover?: boolean
  progress?: string | null
  next?: string | null
  history?: {
    revision: number
    at: Time
    action: string
    actor: MemberId | null
    state: WorkState
    summary: string
  }[]
  history_truncated?: boolean
}

export interface WorkbenchEntry extends Omit<WorkItem, 'state' | 'participants'> {
  /** Where its readable copy and the files made for it are kept; a step has the one of its project. */
  folder?: string
  /** It is over and nothing inside is under way: the user may put the folder away. */
  folder_spare?: boolean
  origin: { space_id: SpaceId; message_id: MessageId }
  source: { space_id: SpaceId; message_id: MessageId }
  state: 'planned' | 'active' | 'blocked' | 'partial' | 'claimed' | 'verified' | 'closed'
  /** Members at it this very moment; empty while it rests, whoever has taken it on. */
  live: { attempt_id: AttemptId; member_id: MemberId }[]
  /** What was handed in, as its work document records it; null before that. */
  result: Pick<WorkDocument['deliverables'], 'summary' | 'artifacts'> & { message_id: MessageId } | null
  participants: { member_id: MemberId; role: 'assist' | 'reviewer'; note?: string }[]
  version: string
  next_step: string | null
  /** reason is left out when there is nothing to say. */
  blocker: { reason?: string | null } | null
  verification: { state: 'pending' | 'claimed' | 'verified'; by_member_id: MemberId | null; summary: string | null }
}

/** A member at something nobody has taken on as work. title is null for a message without words. */
/** Words posted in a room at a set time, and the members called then. The user makes one, or a member when asked to. */
export interface ScheduledTask {
  schedule_id: string
  /** Goes up with every change: a move on an older one is refused. */
  generation: number
  title: string
  body: string
  space_id: SpaceId
  member_ids: MemberId[]
  timezone: string
  local_time: string | null
  mode: 'daily' | 'once'
  /** Monday is 1, Sunday 7. Absent or null: every day. */
  days?: number[] | null
  at: Time | null
  enabled: boolean
  completed: boolean
  next_run_at: Time | null
  last_run_at: Time | null
  last_result: 'delivering' | 'delivered' | 'missed' | 'failed' | 'unsure' | null
  last_error: string | null
  last_message_id: MessageId | null
  /** The member who made it, and the one who last wrote its name or words. Null: the user. */
  made_by: MemberId | null
  written_by: MemberId | null
  /** Off because the user turned it off. No member turns it on again by itself. */
  stopped_by_user: boolean
  /** The last one that is over. `unsure`: nobody can tell whether it went out, so it is not sent again by itself.
   *  `unheard`: it is in the room, but nobody was called. */
  last: { state: 'sent' | 'unheard' | 'missed' | 'failed' | 'unsure'; due_at: Time; sent_at: Time | null; late: boolean; message_id: MessageId | null; reason: string | null; settled: boolean } | null
}

interface ScheduleWords { title: string; body: string; space_id: SpaceId; member_ids: MemberId[]; timezone: string }
/** On certain days at a time of day, or once at a moment. */
export type ScheduleFields = ScheduleWords & ({ local_time: string; days?: number[] | null; at?: undefined } | { at: Time; local_time?: undefined; days?: undefined })

/** Something that happened, from recorded events. `window` is the narrowest span it falls in. */
export interface DigestEntry {
  event_id: string
  kind: 'started' | 'claimed' | 'partial' | 'blocked' | 'verified' | 'room_opened' | 'no_reply'
  title: string | null
  detail: string | null
  member_id: MemberId | null
  space_id: SpaceId
  message_id: MessageId | null
  created_at: Time
  window: 'overnight' | 'day' | 'older'
}

export interface RunningTurn {
  attempt_id: AttemptId
  space_id: SpaceId
  member_id: MemberId
  message_id: MessageId
  created_at: Time
  title: string | null
}

// ---- what waits for the user ----

interface InboxBase {
  item_id: string
  space_id: SpaceId
  created_at: Time
}

/** Why a member cannot take part: on its own inbox row, and on its member row. */
export type MemberProblem =
  | 'expired' | 'invalid_binding' | 'binding_conflict' | 'native_permission_mismatch'
  | 'platform_unavailable' | 'load_failed' | 'connection_lost' | 'conversation_away'

export type InboxProblem =
  /** A member cannot be reached, or its platform's quota cannot be read. */
  | (InboxBase & { kind: 'problem'; reason: 'quota_unavailable' | 'quota_limit' | MemberProblem;
      platform?:string; quota_guard?:QuotaGuard; queued_batches?:number; member_id: MemberId; attempt_id: null; message_id: null })
  /** The last message reached no one. */
  | (InboxBase & { kind: 'problem'; reason: 'no_live_member' | 'quota_exhausted'; message_id: MessageId })
  | (InboxBase & { kind: 'problem'; reason: 'project_stuck'; message_id: MessageId; member_id: MemberId | null; title: string; stuck: ProjectStuck })
  /** Handed in, and no member can check it; or sent back twice and still not right. */
  | (InboxBase & { kind: 'problem'; reason: 'check_stuck'; message_id: MessageId; member_id: MemberId | null; title: string; stuck: 'no_checker' | 'rounds' })
  /** A step, or the whole, waits for something only the user can do; next says what. */
  | (InboxBase & { kind: 'problem'; reason: 'project_waiting'; message_id: MessageId; member_id: MemberId | null; title: string; next: string | null; generation: number })
  /** A to-do whose turn it is would send or pay something: it is not begun until the user says so. */
  | (InboxBase & { kind: 'problem'; reason: 'todo_asks'; message_id: MessageId | null; title: string; generation: number })
  | (InboxBase & { kind: 'problem'; reason: 'work_stalled' | 'work_unclaimed'; message_id: MessageId; member_id: MemberId | null })
  | (InboxBase & { kind: 'problem'; reason: 'teamwork_limit'; message_id: MessageId; member_id: MemberId; attempt_id: null })
  | (InboxBase & { kind: 'problem'; reason: 'schedule_unsure' | 'schedule_unheard'; title: string; message_id: null; scheduled_for: Time; detail: string | null })
  | (InboxBase & { kind: 'problem'; reason: 'work_check_failed' })

export type InboxItem =
  /** Read-only notice. Only the originating platform can resolve this wait. */
  | (InboxBase & { kind:'native_wait'; platform:string; reason:'approval'|'question'|'first_message'; member_id:MemberId; attempt_id:AttemptId; message_id:MessageId })
  /** Another program keeps the session the member needs. It goes by itself once the session is free. */
  | (InboxBase & { kind:'native_wait'; platform:string; reason:'open_elsewhere'; session_title:string|null; member_id:MemberId; attempt_id:null; message_id:MessageId })
  | InboxProblem
  /** The page learns that a member waits; what allows it stays with the shell. */
  | (InboxBase & { kind: 'approval'; reason: 'permission_requested'; platform?: string; member_id: MemberId; attempt_id: AttemptId; message_id: MessageId })
  /** A turn whose outcome is not known: the user settles it. */
  | (InboxBase & { kind: 'decision'; reason: string | null; member_id: MemberId; attempt_id: AttemptId; message_id: MessageId })
  | (InboxBase & { kind: 'question'; reason: Ask['kind']; question: string; member_id: MemberId; attempt_id: null; message_id: MessageId })
  /** A member asks to use a session the user opened in the platform. */
  | (InboxBase & {
      kind: 'session_access'; request_id: string; member_id: MemberId; message_id: MessageId | null; reason: string
      key: string; platform: string; title: string | null; cwd: string; revision: number
      limits: ['platform_requests_only'] | ['busy_check_unavailable', 'folder_writes_may_bypass_approval']; can_allow: boolean
    })

// ---- members' sessions and platforms ----

export interface Usage {
  used?: number
  size?: number
}

/** One session a member may work in. cwd is a folder on the user's computer: show it, never send it anywhere. */
export interface SessionEntry {
  context?: {status:'reported'|'unknown';used:number|null;size:number|null;at:Time|null}
  /** Exclusive CLI writer at the last check. A listed thread can still be held by another client. */
  writer_state?: 'unchecked' | 'owned' | 'occupied'
  key: string
  revision: number
  domain: 'cli' | 'desktop'
  title: string | null
  cwd: string
  origin: 'hub' | 'user' | 'legacy'
  created_at: Time | null
  last_used: Time | null
  purpose: string | null
  progress: string | null
  next: string | null
  usage: Usage | null
  usage_at: Time | null
  spaces: { space_id: SpaceId; title: string }[]
  state: 'idle' | 'busy' | 'unavailable'
  reason: 'scope' | 'occupied' | 'busy_check_unavailable' | 'unavailable' | 'busy' | 'approval_required' | 'other_folder' | null
  access: 'ask' | 'granted' | 'revoked'
  occupied: boolean
  assigned: boolean
}

export interface SessionAssignmentView {
  session_key: string
  title: string | null
  domain: 'cli' | 'desktop'
  locked: boolean
  assignment_rev: number
  set_by: string
  created_at: Time
  updated_at: Time
  /** True when an unlocked directive was explicitly replaced by the member's newer self-choice. */
  overridden: boolean
}

export interface SessionAssignmentState {
  assignment: SessionAssignmentView | null
  effective: { key: string | null; source: 'assigned' | 'assigned_locked' | 'self' | 'self_override' | 'binding' | 'none'; reason: string | null }
}

export interface SessionPinNewResult {
  /** The newly created hub-owned pool session, in the same shape as a memberSessions item. */
  session: SessionEntry
  assignment: SessionAssignmentState
}

export type CustomizationKey = 'memberNew' | 'sessionKinds' | 'userSessionAsk' | 'newSessionTitleTemplate' | 'newDesktopPermission' | 'permissionDrift'
export type CustomizationLayer = 'global' | 'platform' | 'member' | 'room'
export interface SessionCustomizationValues {
  memberNew: 'allow' | 'forbid'
  sessionKinds: 'both' | 'cli' | 'desktop'
  userSessionAsk: 'first' | 'always' | 'never'
  newSessionTitleTemplate: string
  newDesktopPermission: 'set' | 'leave'
  permissionDrift: 'notify' | 'silent' | 'restore'
}
export interface CustomizationOverride {
  key: CustomizationKey
  layer: CustomizationLayer
  platform: string | null
  member_id: MemberId | null
  space_id: SpaceId | null
  value: string
  revision: number
  updated_at: Time
}
export interface CustomizationDefinition {
  key: CustomizationKey
  defaultValue: string
  options?: string[]
  layers: CustomizationLayer[]
  risky: string[]
  summary: string
}
export interface SessionCustomizationView {
  context: { platform: string | null; member_id: MemberId | null; space_id: SpaceId | null }
  effective: SessionCustomizationValues
  /** For each effective value: the layer (or 'default') it actually came from and that override's revision. */
  sources: Record<CustomizationKey, CustomizationEffectiveItem>
  overrides: CustomizationOverride[]
  definitions: CustomizationDefinition[]
}
export interface CustomizationEffectiveItem {
  key: CustomizationKey
  value: string
  defaultValue: string
  layer: CustomizationLayer | 'default'
  revision: number | null
  updated_at: Time | null
  overridden: boolean
  context: { platform: string | null; member_id: MemberId | null; space_id: SpaceId | null }
}
export interface CustomizationOverrideList {
  overrides: CustomizationOverride[]
  total: number
}

export interface DesktopCapabilities { canCreate:boolean; canRename:boolean; canAdopt?:boolean }

export interface SessionList {
  desktopCapabilities?: DesktopCapabilities
  /** Key of the session in use. */
  current: string | null
  reason: string | null
  /** Key of a session asked for; null also when a new one was asked for. */
  requested: string | null
  total: number
  page: number
  limit: number
  next_page: number | null
  assignment: SessionAssignmentView | null
  effectiveSelection: { key: string | null; source: string; reason: string | null }
  sessions: SessionEntry[]
}

export interface PlatformEntry {
  platform: string
  name: string
  installed: boolean
  problem: 'unsupported_platform' | 'not_installed' | 'discovery_failed' | null
  /** ref is a short-lived pointer, not the platform's own session id. */
  sessions: { ref: string; title: string; last_used: Time | null }[]
  former_member_ids: MemberId[]
  connected: boolean
  can_chat: boolean
  can_act: boolean
  /** Only for a platform whose desktop program the user may let 枢间 talk to. Off unless the user turned it on. */
  surfaces?: {
    cli: {supported:boolean,available:boolean}
    desktop: {supported:boolean,available:boolean} & DesktopCapabilities
  }
  desktop_link?: DesktopLink
  /** Pivoom's own plugin in the platform. installed: put there during this run, loaded when the platform next starts. */
  plugin?: 'installing' | 'installed' | 'ready' | 'failed'
  /** Its terms do not allow everything: its members take part only where the user lets them in. */
  opt_in?: true
  /** Conversations for Pivoom are opened by the user, in this folder. */
  open_in?: string
}

/** The desktop program's own conversations, reached through the running program. The user takes the risk; off by default. */
export interface DesktopLink {
  enabled: boolean
  status: 'off' | 'unavailable' | 'connected'
  /** Only while unavailable. */
  reason: 'no_supported_auth' | 'app_not_running' | 'unreachable' | 'plugin_missing' | 'needs_restart' | 'runs_as_admin' | 'settings_unreadable' | 'no_conversation' | null
  revision: number
}

/** Per member, from strictest to loosest. */
export type Tier = 'observe' | 'limited' | 'trusted' | 'full'

/** What the platform says of its own permissions, for display only. Never the platform's raw answer. */
export type NativePermissions =
  | {
      status: 'verified' | 'mismatch'; applied_tier: Tier | null
      sandbox: 'read-only' | 'danger-full-access' | 'workspace-write' | 'external-sandbox' | null
      network_access: boolean | null
      approval_policy: 'on-request' | 'on-failure' | 'untrusted' | 'never' | null
      approvals_reviewer: 'user' | 'auto_review' | 'guardian_subagent' | null
      /** Codex: which requests still come to the user. Missing until the hooks have been read. */
      asks?: 'always' | 'other_tool' | null
    }
  /** Antigravity and other ACP platforms: asks is whether every request comes, or only those outside the folder. */
  | { status: 'reported' | 'unknown'; mode: string | null; applied_tier: null; asks: 'always' | 'outside_folder' | null }

/** A member as it lives in one space. A member with no conversation there yet gets a row too, without purpose. */
export interface NativeMember extends MemberEntry {
  desktopCapabilities?: DesktopCapabilities
  space_id: SpaceId
  platform: string | null
  purpose?: string
  binding_rev: number | null
  policy_rev: number | null
  state: 'loading' | 'ready' | 'busy' | 'paused' | 'unavailable' | 'unknown'
  reason: MemberProblem | 'not_connected' | (string & {}) | null
  tier: Tier | null
  tier_pending: boolean
  permission_scope: 'platform_requests_only'
  native_permissions: NativePermissions | null
  steer: 'DOCUMENTED' | 'UNKNOWN'
  cancel: 'DOCUMENTED' | 'UNKNOWN' | 'DETECTED'
  tools: null
  image_input: boolean | null
  image_input_reason?: 'image_model_unsupported' | 'image_transport_unsupported' | 'image_unknown'
  /** Set on a row that is shown before its conversation exists. */
  deferred?: boolean
  /** Work it left running in the background after its answer. Shown as busy; what waits for it still goes out. */
  background_work?: number
  /** Another place it is at work in right now. */
  working_in?: SpaceId
  session_wait?: 'busy' | 'open_elsewhere' | 'quota_exhausted' | 'quota_limit' | 'session_unavailable' | 'folder_unavailable' | 'conversation_needed' | 'desktop_off'
  /** Its platform's terms do not allow everything, so the user lets it in room by room. */
  limited?: boolean
  /** Not let in here: it sees nothing of this place. */
  closed_here?: boolean
  binding: { title: string; purpose: string; exclusive: boolean; expires_at: Time; binding_rev: number; verified: boolean } | null
}

export interface Attempt {
  resumed_from?: AttemptId | null
  resumed_by?: AttemptId | null
  auto_resume_count?: number
  attempt_id: AttemptId
  message_id: MessageId
  member_id: MemberId
  space_id: SpaceId
  state: AttemptState
  reason: string | null
  control: string | null
  reply_message_id: MessageId | null
  checkpoint: { progress: string; next: string } | null
  binding_rev: number
  created_at: Time
  amendment_state: 'requested' | 'unconfirmed' | 'acknowledged' | null
  usage: Usage | null
  approval_reason: string | null
}

export interface AttachmentLimits {
  max_files: number
  file_bytes: number
  message_bytes: number
  staged_bytes: number
  image_bytes: number
  turn_image_bytes: number
  turn_images: number
  turn_text_bytes: number
  /** File ending → media type the core accepts. */
  types: Record<string, string>
  full_only: boolean
  platform_max_bytes: number | null
}

export interface AllowedItem {
  allowed_id: string
  member_id: MemberId
  space_id: SpaceId
  folder: string
  parts: { code:string; arg:string | null }[]
  created_at: Time
}

export interface NativeView {
  members: NativeMember[]
  attempts: Attempt[]
  attachment_limits: AttachmentLimits
  /** The only member, when there is exactly one. */
  binding: NativeMember | null
}

// ---- memory ----

export type MemoryScope = 'work' | 'social'
export type MemoryState = 'active' | 'outdated' | 'private' | 'shared' | 'disputed'
export type Authority = 'user' | 'member' | 'inference'

export interface MemoryCard {
  id: string
  member_id: MemberId
  scope: MemoryScope
  text: string
  revision: number
  state: MemoryState
  knowledge: 'witnessed' | 'heard' | 'inferred' | 'generated'
  authority: Authority
  created_at: Time
  updated_at: Time
  private_reason?: 'said_private' | 'withdrawn' | 'member_kept'
  from_direct?: true
  /** Noted by the system when the user picked one of the options a member offered. */
  chosen?: true
  /** The user's view leaves out cards without a source they may see. */
  source?: { space_id: SpaceId; message_id: MessageId }
}

/** An earlier version. Note `updated`, where the card has `updated_at`. */
export interface MemoryVersion {
  revision: number
  text: string
  state: MemoryState
  authority: Authority
  updated: Time
  replaced_by?: string
}

export interface MemoryDetail {
  memory: MemoryCard
  versions: MemoryVersion[]
}

export interface MemorySettings {
  share_direct: boolean
  revision: number
}

// ---- settings, health, storage ----

export interface SettingsValues {
  quota_limits?: Record<string,number>
  quota_override?: Record<string,Time>
  names: { human: string; members: Record<MemberId, string> }
  notify: { desktop: boolean; rooms: 'dot' | 'none'; member_rooms: boolean }
  roles: { members: Record<MemberId, string> }
  looks: { members: Record<MemberId, Look> }
}

export interface Settings {
  settings: SettingsValues
  defaults: SettingsValues
  revision: number
}

export interface Health {
  instance_id: string
  status: 'running' | 'draining'
  last_error: string | null
  available_native_count: number
  unread_count: number
}

export interface StorageInfo {
  /** A folder on the user's computer: shown to the user only, never sent anywhere. */
  location: string
  bytes: number
  /** The part that is members' process, which goes by itself after 30 days. */
  process?: { turns: number; bytes: number }
}

// ---- models and account usage (Pivoom-owned choices, never platform global settings) ----

/** One entry exactly as the platform's public catalog advertises it. Ids and effort levels are opaque. */
export interface SelectableModel {
  id: string
  model: string
  display_name: string
  provider_id: string
  provider_name: string
  efforts: string[]
  default_effort: string | null
  /** Extra modes, such as a fast service tier; not reasoning effort levels. */
  modes: string[]
  supports_fast: boolean
  is_default: boolean
}

/** Effective Pivoom-only choice. model null means follow the platform's own default. */
export interface ModelChoice {
  platform: string
  model: string | null
  effort: string | null
  provider: string | null
  source: 'room' | 'member' | 'platform'
}

export interface MemberModelsView {
  member_id: MemberId
  space_id: SpaceId | null
  platform: string
  models: SelectableModel[]
  effective: ModelChoice
  member_default: ModelChoice | null
  room_override: ModelChoice | null
  /** The conversation in use is a desktop one: a choice holds for Pivoom's turns alone, changes that conversation, or cannot reach it. */
  session?: 'turn' | 'session' | 'fixed' | null
  /** Last model the platform itself reported for this member in this room; evidence, not a preference. */
  actual: { platform: string; model: string | null; provider: string | null; effort: string | null; observed_at: Time } | null
  /** Why the catalog is empty or incomplete; models may still be empty while chat works normally. */
  catalog_reason: string | null
  observed_at: Time | null
  cached: boolean
}

export interface UsageWindow {
  window: 'fiveHours' | 'week' | 'month' | (string & {})
  used_percent: number
  resets_at: Time | null
}

export interface MoneyAmount { amount: number; currency: string }

/**
 * Usage is read for the currently effective model's provider and account.
 * - windows: subscription/account usage limits
 * - balance: remaining provider balance (one row per currency)
 * - metered: locally metered usage only, never a provider quota
 * - unknown: reason is set, no numeric value is implied to be zero
 */
export interface MemberUsageView {
  member_id: MemberId
  space_id: SpaceId | null
  platform: string
  model: string | null
  effort: string | null
  choice_source: 'room' | 'member' | 'platform'
  provider: { id: string; name: string }
  account: { display_name: string | null }
  kind: 'windows' | 'balance' | 'metered' | 'unknown'
  windows?: UsageWindow[]
  balances?: MoneyAmount[]
  /** Tokens Pivoom itself accumulated from completed turns that reported a total. Not a provider invoice or currency estimate. */
  metered?: { tokens: number; calls: number; source: 'pivoom_local'; first_day: string; last_day: string; by_model: Record<string, number>; by_day: Record<string, number> }
  observed_at: Time | null
  /** Who produced the number: platform subscription, provider API, or Pivoom's own meter. */
  source: 'platform_subscription' | 'provider_api' | 'pivoom_local' | null
  reason: string | null
  /** With Pivoom's own count only: why the provider's figure is not there. */
  missing?: string | null
  /** For a provider that is read with a key of the user's own: whether one is there. Never the key. */
  key?: 'missing' | 'set'
  cached: boolean
  /** Present only for a balance-backed account with a user-configured threshold. */
  stop: { limited: boolean; threshold: number; currency: string } | null
}

/** Desktop sessions use their own session-scoped selector; never a Pivoom member default. */
export interface DesktopModelView {
  platform: string
  native_id: string
  groups: {
    id: string
    name: string
    models: { id: string; name: string; reasoning?: { efforts: { id: string; name: string }[]; defaultEffort?: string } }[]
  }[]
  selection: { provider: string; model: string; reasoningEffort?: string } | null
}

// ---- errors ----

/** Codes the core itself produces today, in HTTP answers, at start and to commands. Not every call can return
 * every one. The shell passes on any well-formed code, so callers still meet unknown ones (see ErrorCode). */
export type KnownCoreCode =
  | 'already_running' | 'already_started' | 'attachment_missing' | 'bad_handshake' | 'binding_conflict'
  | 'quota_limit' | 'busy_check_unavailable' | 'claim_conflict' | 'draining' | 'expired' | 'forbidden' | 'internal_error'
  | 'invalid_attachment' | 'invalid_binding' | 'invalid_capability' | 'invalid_input' | 'invalid_memory'
  | 'invalid_memory_path' | 'invalid_runtime' | 'invalid_settings' | 'member_busy' | 'memory_in_repository'
  | 'migration_failed' | 'no_live_member' | 'not_active' | 'not_found' | 'not_ready' | 'not_reconnectable'
  | 'pending_choice' | 'platform_unavailable' | 'request_conflict' | 'revision_conflict' | 'session_conflict'
  | 'room_busy' | 'space_archived' | 'staging_full' | 'stale_binding' | 'startup_failed' | 'too_large' | 'trusted_only'
  | 'board_conflict' | 'board_full' | 'board_shelved' | 'already_there'
  | 'unauthorized' | 'work_conflict' | 'stale_generation' | 'schedule_completed' | 'schedule_run_not_retryable' | 'schedule_run_exists' | 'message_withdrawn' | 'invalid_name' | 'invalid_setting' | 'duplicate_name'
  | 'scope' | 'occupied' | 'unavailable' | 'duplicate_command' | 'unsupported_platform' | 'invalid_ref'
  | 'not_connected' | 'connection_lost' | 'connection_timeout' | 'native_permission_mismatch' | 'connection_failed'
  | 'translate_failed' | 'translator_missing'
  | 'roundtrip_failed' | 'not_installed' | 'discovery_failed' | 'control_failed'
  | 'folder_missing' | 'folder_not_allowed' | 'folder_hooks_taken' | 'other_folder'
  | 'desktop_off' | 'conversation_needed' | 'not_waiting' | 'money_room'
  | 'invalid_model' | 'model_unavailable' | 'effort_unavailable' | 'model_apply_failed' | 'model_reset_requires_new_session'

// ---- what the core pushes ----

/** Events carry invalidations, never message content. A fresh stream always starts with snapshot.reset.
 * The shell trims them to these types and fields before the page gets them. */
export type CoreEvent = { instance_id: string; event_id: string } & (
  | { type: 'snapshot.reset' }
  | { type: 'draining' }
  | { type: 'health.changed'; health: Health }
  | { type: 'space.changed'; space_id: SpaceId; revision: number; reason: string }
)
