/** Owner view only. Never feed process rows into member prompts or dispatch. */
export type ProcessOrigin = {
  space_id: string
  member_id: string
  /** A turn of its own has this id for itself. */
  attempt_id: string
  /** null: a turn of the member's own, begun in its platform's window and not by a message here. */
  source_message_id: string | null
}
type Entry = ProcessOrigin & { event_id: string; seq: number; created_at: string }
export type ProcessSpeech = Entry & {
  type: 'speech'
  message_id: string
  phase: 'streaming' | 'complete'
  text: string
}
/** What a member thought on the way, where its platform tells. text is only the beginning of it. */
export type ProcessThought = Entry & { type: 'thought'; text: string; detailed: boolean }
/** What one step was given and what came of it, or a thought in full. Read only once the user opens it. */
export type StepDetail = {
  command?: string
  path?: string
  /** What was searched for, opened or asked. */
  query?: string
  changes?: StepChange[]
  output?: string
  text?: string
  /** Lines put in and taken out, counted before anything was shortened. */
  added?: number
  removed?: number
  /** One line for each thing done in a browser or on the screen. */
  acts?: string[]
  pictures?: StepPicture[]
}
export type StepPicture = { media: string; data: string }
/** Members' platforms tell of a change as old and new; it is kept as a diff. */
export type StepChange = { path?: string; old?: string; new?: string; diff?: string }
export type ProcessActivity = Entry & {
  type: 'activity'
  step_id: string
  kind: 'read' | 'write' | 'search' | 'run' | 'other'
  status: 'running' | 'waiting' | 'completed' | 'failed' | 'cancelled'
  summary: string
  started_at: string
  ended_at: string | null
  /** There is more to see of it: see StepDetail. */
  detailed?: boolean
  /** Of a step that changes a file. */
  path?: string
  added?: number
  removed?: number
  /** How many pictures it brought back. */
  pictures?: number
}
/** Reference the existing chat row. Never persist a second copy of the answer. */
export type ProcessReply = ProcessOrigin & {
  type: 'reply'
  message_id: string
  created_at: string
  text: string
}
export type ProcessEntry = ProcessSpeech | ProcessThought | ProcessActivity
export type ProcessView = ProcessOrigin & {
  state: 'running' | 'waiting' | 'completed' | 'failed' | 'cancelled' | 'unknown'
  last_activity_at: string | null
  entries: ProcessEntry[]
  reply: ProcessReply | null
}
/** The translator on this computer: here already, or how much of it has been fetched. */
export type TranslatorState = { ready: boolean; bytes: number; got: number | null; failed?: true }
/** One turn as a single line. now is the newest thing said or done, only while the member is at work. */
export type ProcessSummary = ProcessOrigin & {
  state: ProcessView['state']
  started_at: string
  last_activity_at: string | null
  ended_at: string | null
  /** Cut off and taken up again: the time between says nothing about the work. */
  resumed: boolean
  speeches: number
  steps: number
  failed: number
  now: ProcessEntry | null
  reply_message_id: string | null
}
