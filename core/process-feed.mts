import { existsSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import type { ProcessItem, ProcessWriter, Verb } from './process-writer.mts'
import { patchText } from './line-diff.mts'
import { rawActs } from './screen-acts.mts'
import type { ProcessActivity, StepChange, StepDetail, StepPicture } from '../shared/process.mts'

// Turns what a command line platform reports of its turn into what the user may follow: the words said before a step,
// and each step as a verb and a short name. A tool's title can be a whole command, so it is never shown as it is.
type Fields = Record<string, unknown>
const isObject = (value: unknown): value is Fields => typeof value === 'object' && value !== null && !Array.isArray(value)

const byName: Record<string, Verb> = { read: 'read', notebookread: 'read', ls: 'read', edit: 'write', multiedit: 'write', notebookedit: 'write', apply_patch: 'write',
  write: 'write', glob: 'search', grep: 'search', bash: 'run', pwsh: 'run', powershell: 'run', webfetch: 'open', web_fetch: 'open', websearch: 'web', web_search: 'web', agent: 'ask', task: 'ask', subagent: 'ask', read_image: 'read' }
const byKind: Record<string, Verb> = { read: 'read', edit: 'write', create: 'write', delete: 'write', move: 'write', search: 'search', execute: 'run', fetch: 'open' }
const own = (table: Record<string, Verb>, key: unknown) => typeof key === 'string' && Object.hasOwn(table, key) ? table[key] : undefined
// The platform's own housekeeping says nothing about the work.
const unseen = new Set(['toolsearch', 'todowrite', 'todo_write', 'taskcreate', 'taskupdate', 'tasklist', 'taskget', 'taskoutput'])
const lastPart = (path: string) => path.split(/[\\/]+/).filter(Boolean).pop() ?? ''

/** One short line, with any path in it cut down to its last part. */
export function shorten(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const text = value.slice(0, 2000).replace(/(?:\b[A-Za-z]:[\\/]|\\\\|(?:^|(?<=[\s"'=(]))~?\/)[^\s"'<>|*?]*/g, lastPart)
  return Array.from(text.replace(/\s+/g, ' ').trim()).slice(0, 120).join('') || null
}

/** What a step does and to what; null for housekeeping. */
export function describeStep(update: Fields): { verb: Verb; target: string | null } | null {
  // Only a bare word is a tool's name. Anything else in the title may be the command itself.
  const name = [update.name, update.title].find((one): one is string => typeof one === 'string' && /^[\w.:-]{1,120}$/.test(one)) ?? ''
  const plain = name.toLowerCase()
  if (unseen.has(plain) || update.kind === 'think') return null
  const input = isObject(update.rawInput) ? update.rawInput : {}
  const verb = own(byName, plain) ?? own(byKind, update.kind) ?? 'other'
  if (verb === 'read' || verb === 'write') {
    const place = Array.isArray(update.locations) ? update.locations.find(isObject)?.path : null
    const path = [input.file_path, input.notebook_path, input.path, place].find((one): one is string => typeof one === 'string' && !!one)
    // Asked before the step ran: a file that is not there yet is a new one. Never looked up on a network path.
    const adds = verb === 'write' && !['delete', 'move'].includes(String(update.kind)) && path && isAbsolute(path) && !/^[\\/]{2}/.test(path) && !existsSync(path)
    return { verb: adds ? 'create' : verb, target: path ? shorten(lastPart(path)) : null }
  }
  if (verb === 'search') return { verb, target: shorten(input.pattern ?? input.query) }
  if (verb === 'web') return { verb, target: shorten(input.query) }
  if (verb === 'open') return { verb, target: typeof input.url === 'string' ? shorten(/^[a-z]+:\/\/(?:[^/@?#]*@)?([^/:?#]+)/i.exec(input.url)?.[1]) : null }
  // Without a description the command itself says best what is run.
  if (verb === 'run' || verb === 'ask') return { verb, target: shorten(input.description) ?? shorten(commandOf(input.command)) }
  return { verb, target: plain === 'skill' ? shorten(input.skill) : shorten(name.split('__').pop()) }
}

const commandOf = (value: unknown) => typeof value === 'string' ? value : Array.isArray(value) ? value.filter((one) => typeof one === 'string').join(' ') : undefined
const textIn = (value: unknown): string | undefined => {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return value.map(textIn).filter(Boolean).join('\n') || undefined
  if (!isObject(value)) return undefined
  if (typeof value.text === 'string') return value.text
  return textIn(value.content) ?? ([value.stdout, value.stderr, value.output, value.error].filter((one) => typeof one === 'string' && one).join('\n') || undefined)
}
/** Pictures among what a tool brought back, however its platform wraps them. */
export function picturesIn(value: unknown): StepPicture[] {
  if (Array.isArray(value)) return value.flatMap(picturesIn)
  if (!isObject(value)) return []
  if (value.type !== 'image') return isObject(value.content) || Array.isArray(value.content) ? picturesIn(value.content) : []
  const source = isObject(value.source) ? value.source : value
  const media = source.media_type ?? source.mimeType
  return typeof media === 'string' && typeof source.data === 'string' ? [{ media, data: source.data }] : []
}
const str = (value: unknown) => typeof value === 'string' && value ? value : undefined

/** What the user finds on opening the step. The writer shortens it and masks secrets. */
export function detailOf(update: Fields, verb: Verb, before: StepDetail = {}): StepDetail {
  const input = isObject(update.rawInput) ? update.rawInput : {}, detail = { ...before }
  const set = (key: 'command' | 'path' | 'query' | 'output', value: string | undefined) => { if (value) detail[key] = value }
  const content = Array.isArray(update.content) ? update.content.filter(isObject) : []
  const place = Array.isArray(update.locations) ? update.locations.find(isObject)?.path : undefined
  set('path', str(input.file_path) ?? str(input.notebook_path) ?? str(input.path) ?? str(place))
  if (verb === 'run') set('command', commandOf(input.command))
  else if (verb === 'search') set('query', str(input.pattern) ?? str(input.query))
  else if (verb === 'web') set('query', str(input.query))
  else if (verb === 'open') set('query', str(input.url))
  else if (verb === 'ask') set('query', str(input.prompt) ?? str(input.description))
  else if (verb === 'other' && Object.keys(input).length) set('query', JSON.stringify(input, null, 1))
  if (verb === 'write' || verb === 'create') {
    const edits = Array.isArray(input.edits) ? input.edits.filter(isObject) : [input]
    const changes: StepChange[] = Array.isArray(input.changes)
      ? input.changes.filter(isObject).map((one) => ({ path: str(one.path), diff: str(one.diff) }))
      : edits.map((one) => ({ old: str(one.old_string) ?? str(one.old_str), new: str(one.new_string) ?? str(one.new_str) ?? str(one.content) ?? str(one.new_source) }))
    const shown = content.filter((one) => one.type === 'diff').map((one) => ({ path: str(one.path), old: str(one.oldText), new: str(one.newText) }))
    const known = (shown.length ? shown : changes).filter((one) => 'diff' in one && one.diff || 'new' in one && one.new || 'old' in one && one.old || 'path' in one && one.path)
    if (known.length) detail.changes = known
  }
  // Told once the change is made, line by line: better than what was asked for.
  const diff = patchText(update.patch)
  if (diff) detail.changes = [{ diff }]
  // What a file holds is in the file; an answer that says why it went wrong is worth keeping for any step.
  if (!['read', 'write', 'create'].includes(verb) || update.status === 'failed')
    set('output', textIn(update.rawOutput) ?? textIn(content.filter((one) => one.type !== 'diff').map((one) => one.content ?? one)))
  return detail
}

type Step = Extract<ProcessItem, { type: 'step' }>
const DONE: Record<string, ProcessActivity['status']> = { completed: 'completed', failed: 'failed', cancelled: 'cancelled' }

/** Keeps the newest word on each item, for a platform whose work is looked at from time to time. */
export function shownWork() {
  const items = new Map<string, ProcessItem>()
  const feed = new ProcessFeed({ write: (news) => { for (const item of news) items.set(item.id, { ...item }) }, close() {} })
  return { feed, items: () => [...items.values()] }
}

export class ProcessFeed {
  #writer: Pick<ProcessWriter, 'write' | 'close'>
  #said = ''
  #thought: { id: string; text: string; shown: number } | null = null
  #count = 0
  #steps = new Map<string, Step>()
  #waiting = new Set<string>()

  constructor(writer: Pick<ProcessWriter, 'write' | 'close'>) { this.#writer = writer }

  update(update: Fields) {
    const type = update.sessionUpdate
    if (type === 'process_speech' && typeof update.text === 'string') {
      this.#thinkDone()
      this.#writer.write([{ id: String(++this.#count), type: 'speech', text: update.text }])
    } else if (type === 'agent_thought_chunk' && update.aloud === true && isObject(update.content) && typeof update.content.text === 'string') {
      this.#thinkDone(); this.#say()
      this.#writer.write([{ id: String(++this.#count), type: 'speech', text: update.content.text }])
    } else if (type === 'agent_message_chunk') {
      const text = isObject(update.content) && update.content.type === 'text' ? update.content.text : null
      this.#thinkDone()
      if (typeof text === 'string' && this.#said.length < 100000) this.#said += text
    } else if (type === 'agent_thought_chunk' && isObject(update.content) && typeof update.content.text === 'string' && update.content.text) {
      // Words with thinking after them were not the last ones.
      this.#say()
      const thought = this.#thought ??= { id: String(++this.#count), text: '', shown: 0 }
      if (thought.text.length < 100000) thought.text += update.content.text
      // It grows piece by piece: written once a second at most.
      if (Date.now() - thought.shown >= 1000) { thought.shown = Date.now(); this.#think('streaming') }
    } else if (type === 'agent_thought_chunk' || type === 'user_message_chunk') {
      this.#thinkDone()
      if (this.#said.trim() && !this.#said.endsWith('\n\n')) this.#said += '\n\n'
    } else if (type === 'tool_call' || type === 'tool_call_update') this.#step(update, type === 'tool_call')
  }

  #think(phase: 'streaming' | 'complete') {
    if (this.#thought?.text.trim()) this.#writer.write([{ id: this.#thought.id, type: 'speech', thought: true, text: this.#thought.text, phase }])
  }
  #thinkDone() { this.#think('complete'); this.#thought = null }

  #step(update: Fields, begins: boolean) {
    this.#thinkDone()
    const id = typeof update.toolCallId === 'string' && update.toolCallId ? update.toolCallId : null
    const ended = typeof update.status === 'string' && Object.hasOwn(DONE, update.status) ? DONE[update.status]! : null
    let step = id ? this.#steps.get(id) : undefined
    // Whether words were said along the way shows once a step follows them. The last ones are the answer.
    if (begins && !step) this.#say()
    const what = begins || step ? describeStep(update) : null
    if (!step) {
      if (!begins || !what) return
      step = { id: String(++this.#count), type: 'step', ...what, status: 'running' }
      if (id) this.#steps.set(id, step)
    } else if (what && (what.target || what.verb !== 'other')) {
      // Some platforms name the file only once the step is under way.
      if (step.verb === 'other') step.verb = what.verb
      step.target = what.target ?? step.target
    }
    if (step.endedAt) return
    step.detail = detailOf(update, step.verb, step.detail)
    if (typeof update.title === 'string' && isObject(update.rawInput)) {
      const acts = rawActs(update.title, update.rawInput)
      if (acts.length) step.acts = acts
    }
    // The writer keeps them; here they would only take room.
    const pictures = picturesIn(update.rawOutput)
    if (ended) { step.status = ended; step.endedAt = new Date().toISOString() }
    else step.status = id && this.#waiting.has(id) ? 'waiting' : 'running'
    this.#writer.write([pictures.length ? { ...step, pictures } : step])
  }

  #say() {
    const text = this.#said.trim()
    this.#said = ''
    if (text) this.#writer.write([{ id: String(++this.#count), type: 'speech', text }])
  }

  /** A question about this step stands open for the user, or was answered. */
  waiting(id: unknown, open: boolean) {
    if (typeof id !== 'string') return
    if (open) this.#waiting.add(id); else this.#waiting.delete(id)
    const step = this.#steps.get(id)
    if (!step || step.endedAt) return
    step.status = open ? 'waiting' : 'running'
    this.#writer.write([step])
  }

  /** The turn is over, or goes on under a new request: a step nobody heard the end of is not running any more. */
  close() {
    this.#thinkDone()
    for (const step of this.#steps.values()) if (!step.endedAt) {
      step.status = 'cancelled'; step.endedAt = new Date().toISOString()
      this.#writer.write([step])
    }
    this.#writer.close()
  }
}
