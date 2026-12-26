import { spawn } from 'node:child_process'
import type { ChildProcessByStdio } from 'node:child_process'
import type { Readable, Writable } from 'node:stream'
import { randomUUID } from 'node:crypto'
import { closeSync, existsSync, openSync, readSync, readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, isAbsolute, join } from 'node:path'
import type { NativePermissions } from '../shared/core.mts'
import type { Callbacks, Image, Launch, RpcConfig } from './local-rpc.mts'
import { isObject } from './local-rpc.mts'
import type { CliContext, CliProvider, CliRow } from './platform-registry.mts'
import { registerCli } from './platform-registry.mts'

type Fields = Record<string, unknown>
type Child = ChildProcessByStdio<Writable, Readable, null>
type Turn = { resolve:(result:{stopReason?:string})=>void, reject:(error:unknown)=>void, cancelled:boolean }
type Window = { key:string, used_percent:number|null, resets_at:string|null }

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const file = (path:unknown) => typeof path === 'string' && isAbsolute(path) && !!statSync(path, { throwIfNoEntry:false })?.isFile()

// Claude Code reports its own limits on every turn. Nothing here reads credentials.
export const claudeQuota:{ at:number, windows:Window[] } = { at:0, windows:[] }

function observeLimits(info:unknown) {
  const windows = isObject(info) && isObject(info.unifiedWindows) ? info.unifiedWindows : null
  if (!windows) return
  const rows:Window[] = []
  for (const [key, alias] of [['five_hour', 'five_hour'], ['seven_day', 'week']]) {
    const w = windows[key]
    if (!isObject(w) || typeof w.utilization !== 'number' || !Number.isFinite(w.utilization)) continue
    const reset = typeof w.resetsAt === 'number' && w.resetsAt > 0 ? new Date(w.resetsAt * 1000).toISOString() : null
    rows.push({ key:alias, used_percent:Math.min(100, Math.max(0, Math.round(w.utilization * 1000) / 10)), resets_at:reset })
  }
  if (rows.length) Object.assign(claudeQuota, { at:Date.now(), windows:rows })
}

/** The same limits as a desktop conversation reported them. An older report never replaces a newer one. */
export function observeDesktopLimits(limits:unknown, at:number) {
  if (!Array.isArray(limits) || !Number.isFinite(at) || at <= claudeQuota.at || at > Date.now() + 60000) return
  const rows:Window[] = []
  for (const [kind, key] of [['five_hour', 'five_hour'], ['seven_day', 'week']]) {
    const w = limits.find(l => isObject(l) && l.kind === kind)
    if (!w || typeof w.percentUsed !== 'number' || !Number.isFinite(w.percentUsed)) continue
    const reset = typeof w.resetsAt === 'string' ? Date.parse(w.resetsAt) : NaN
    rows.push({ key:key!, used_percent:Math.min(100, Math.max(0, w.percentUsed)), resets_at:Number.isFinite(reset) ? new Date(reset).toISOString() : null })
  }
  if (rows.length) Object.assign(claudeQuota, { at, windows:rows })
}

export function claudeHome() {
  const configured = process.env.CLAUDE_CONFIG_DIR
  return configured && isAbsolute(configured) ? configured : join(homedir(), '.claude')
}

export function sessionFile(id:string, home = claudeHome()) {
  if (!uuid.test(id)) return null
  const projects = join(home, 'projects')
  let dirs:string[] = []
  try { dirs = readdirSync(projects) } catch { return null }
  for (const dir of dirs) {
    const path = join(projects, dir, id + '.jsonl')
    if (file(path)) return path
  }
  return null
}

const blocks = (text:string, images:Image[]) => [{ type:'text', text },
  ...images.map(({ mimeType, data }) => ({ type:'image', source:{ type:'base64', media_type:mimeType, data } }))]
// A line or two on what it is about to do may come as thinking. Claude's own app shows those like words, and so does this.
export const toldAloud = (text:string) => text.length <= 400
const kinds:Record<string, string> = {
  Read:'read', LS:'read', NotebookRead:'read', Glob:'search', Grep:'search', WebSearch:'search',
  Write:'create', Edit:'edit', MultiEdit:'edit', NotebookEdit:'edit', Bash:'execute', PowerShell:'execute', WebFetch:'fetch',
}

// Claude Code writes a whole file with the same tool whether or not it is there already. For the user those differ:
// one adds a file, the other replaces what they have. Only this computer's drives are looked at, never a network path.
export const writeKind = (path:unknown) =>
  typeof path === 'string' && isAbsolute(path) && !/^[\\/]{2}/.test(path) && existsSync(path) ? 'edit' : 'create'

// Only the fields the approval card shows. The input itself stays with Claude Code.
function toolCall(request:Fields) {
  const name = typeof request.tool_name === 'string' ? request.tool_name : ''
  const input = isObject(request.input) ? request.input : {}
  const path = [input.file_path, input.notebook_path, input.path].find(p => typeof p === 'string' && p)
  const title = typeof request.display_name === 'string' && request.display_name ? request.display_name : name
  return {
    toolCallId: typeof request.tool_use_id === 'string' ? request.tool_use_id : null,
    kind: name === 'Write' ? writeKind(path) : kinds[name] ?? 'other', title,
    ...(name==='Bash'||name==='PowerShell'?{command:input.command}:name==='WebFetch'?{url:input.url}:{}),
    locations: path ? [{ path }] : [],
  }
}

export class ClaudeClient {
  readonly config:RpcConfig & {initialTitle?:string}
  readonly callbacks:Callbacks
  nativePermissions:NativePermissions | null = null
  imageSupport = true
  #launch:Launch
  #child:Child | null = null
  #dead = false
  #turn:Turn | null = null
  #refused = false
  #seq = 0
  #context:{model:string;used:number}|null=null
  #appliedModel=''
  #appliedEffort=''
  #tasks = new Set<string>()
  #notes = new Map<string, { text:string, settle:(entered:boolean)=>void }>()
  #pending = new Map<string, { resolve:(value:unknown)=>void, reject:(error:unknown)=>void }>()

  constructor(config:RpcConfig & {initialTitle?:string}, callbacks:Callbacks, launch:Launch = spawn) {
    if (!uuid.test(config.session_ref)) throw Error('invalid_session')
    this.config = config
    this.callbacks = callbacks
    this.#launch = launch
  }

  get dead() { return this.#dead }
  get background() { return this.#dead ? 0 : this.#tasks.size }

  args(resume:boolean) {
    const choice=this.callbacks.modelChoice?.()
    this.#appliedModel=choice?.model??''
    this.#appliedEffort=choice?.effort??''
    // Echoed messages show when words written during a turn were taken into it.
    return ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--replay-user-messages',
      // Every request comes to the host; the user's saved default mode must not skip it.
      '--permission-mode', 'default', '--permission-prompts', 'host', '--permission-prompt-tool', 'stdio',
      ...(resume ? ['--resume', this.config.session_ref] : ['--session-id', this.config.session_ref, '-n', this.config.initialTitle??'枢间']),
      ...(choice?.model?['--model',choice.model]:[]),...(choice?.effort?['--effort',choice.effort]:[])]
  }

  async load() {
    const child = this.#child = this.#launch(this.config.executable, this.args(!!sessionFile(this.config.session_ref)), {
      cwd:this.config.cwd, windowsHide:true, shell:false, stdio:['pipe', 'pipe', 'ignore'], env:childEnv(),
    })
    const fail = () => this.#lost()
    child.once('close', fail)
    child.once('error', fail)
    child.stdin.on('error', fail)
    child.stdout.on('error', fail)
    child.stdout.setEncoding('utf8')
    let tail = ''
    child.stdout.on('data', (chunk:string) => {
      if (this.#dead) return
      const lines = (tail + chunk).split('\n')
      tail = lines.pop() ?? ''
      for (const line of lines) {
        if (this.#dead) return
        if (!line.trim()) continue
        let frame:unknown
        try { frame = JSON.parse(line) } catch { continue }
        if (isObject(frame)) this.receive(frame)
      }
    })
    const ready = await this.control({ subtype:'initialize' })
    const mode = isObject(ready) && typeof ready.current_permission_mode === 'string' ? ready.current_permission_mode : null
    this.nativePermissions = { status:mode ? 'reported' : 'unknown', mode, applied_tier:null, asks:null }
    this.callbacks.modeChanged?.()
  }

  send(fields:Fields) {
    if (this.#dead || !this.#child) throw Error('transport_lost')
    this.#child.stdin.write(JSON.stringify(fields) + '\n')
  }

  control(request:Fields) {
    const request_id = 'pivoom-' + (++this.#seq)
    return new Promise<unknown>((resolve, reject) => {
      this.#pending.set(request_id, { resolve, reject })
      try { this.send({ type:'control_request', request_id, request }) }
      catch (err) { this.#pending.delete(request_id); reject(err) }
    })
  }

  receive(m:Fields) {
    if (m.type === 'control_response' && isObject(m.response)) {
      const id = m.response.request_id
      const pending = typeof id === 'string' ? this.#pending.get(id) : undefined
      if (!pending || typeof id !== 'string') return
      this.#pending.delete(id)
      if (m.response.subtype === 'success') pending.resolve(m.response.response ?? null)
      else pending.reject(Error('control_failed'))
    } else if (m.type === 'control_request' && typeof m.request_id === 'string' && isObject(m.request)) {
      if (m.request.subtype === 'can_use_tool') this.#permission(m.request_id, m.request)
      else this.#answer(m.request_id, null)
    } else if (m.type === 'assistant' && isObject(m.message) && m.parent_tool_use_id == null && this.#turn) {
      if (typeof m.message.model === 'string') this.callbacks.modelObserved?.({model:m.message.model})
      // Use the last main response's actual input count, never the cumulative result as context.
      const input=m.message.usage
      if(isObject(input)){
        const parts=[input.input_tokens,input.cache_read_input_tokens??0,input.cache_creation_input_tokens??0]
        if(parts.every(n=>typeof n==='number' && Number.isSafeInteger(n) && n>=0)){
          const used=(parts as number[]).reduce((a,b)=>a+b,0)
          if(typeof m.message.model==='string')this.#context={model:m.message.model,used}
          this.callbacks.update({sessionUpdate:'usage_update',used})
        }
      }
      // Subagent messages carry a parent tool and are not this member's answer.
      const blocks = Array.isArray(m.message.content) ? m.message.content : []
      for (const block of blocks) {
        if (!isObject(block)) continue
        if (block.type === 'text' && typeof block.text === 'string') {
          this.callbacks.update({ sessionUpdate:'agent_message_chunk', content:{ type:'text', text:block.text } })
        } else if (block.type === 'thinking') {
          const thought = typeof block.thinking === 'string' ? block.thinking.trim() : ''
          this.callbacks.update({ sessionUpdate:'agent_thought_chunk', content:{ type:'text', text:thought }, ...(thought && toldAloud(thought) ? { aloud:true } : {}) })
        } else if (block.type === 'tool_use') {
          const name = typeof block.name === 'string' ? block.name : ''
          this.callbacks.update({ sessionUpdate:'tool_call', toolCallId:block.id, title:name, kind:kinds[name] ?? 'other',
            // For the user to see, never sent anywhere.
            ...(isObject(block.input) ? { rawInput:block.input } : {}) })
        }
      }
    } else if (m.type === 'user' && typeof m.uuid === 'string' && this.#notes.has(m.uuid)) {
      const note = this.#notes.get(m.uuid)!
      this.#notes.delete(m.uuid)
      this.callbacks.update({ sessionUpdate:'user_message_chunk', content:{ type:'text', text:note.text } })
      note.settle(true)
    } else if (m.type === 'user' && isObject(m.message) && m.parent_tool_use_id == null && this.#turn) {
      // How a step went, and what came of it for the user to see.
      for (const block of Array.isArray(m.message.content) ? m.message.content : []) {
        if (isObject(block) && block.type === 'tool_result' && typeof block.tool_use_id === 'string') {
          this.callbacks.update({ sessionUpdate:'tool_call_update', toolCallId:block.tool_use_id, status:block.is_error === true ? 'failed' : 'completed',
            ...(typeof block.content === 'string' || Array.isArray(block.content) ? { rawOutput:block.content } : {}),
            ...(isObject(m.tool_use_result) && Array.isArray(m.tool_use_result.structuredPatch) ? { patch:m.tool_use_result.structuredPatch } : {}) })
        }
      }
    } else if (m.type === 'system' && typeof m.task_id === 'string') {
      // What a member started and left running goes on after its answer.
      if (m.subtype === 'task_started') this.#tasks.add(m.task_id)
      else if (m.subtype === 'task_notification') this.#tasks.delete(m.task_id)
      else return
      if (!this.#turn) this.callbacks.modeChanged?.()
    } else if (m.type === 'rate_limit_event') {
      observeLimits(m.rate_limit_info)
      if (isObject(m.rate_limit_info)) this.#refused = m.rate_limit_info.status === 'rejected'
      this.callbacks.limitsChanged?.()
    } else if (m.type === 'result') {
      const turn = this.#turn
      if (!turn) return
      const refused=this.#refused
      this.#refused=false
      let stopReason:string
      if (turn.cancelled) stopReason = 'cancelled'
      else if (m.subtype === 'success' && m.is_error !== true) stopReason = 'end_turn'
      else if (m.subtype === 'error_max_turns') stopReason = 'max_turn_requests'
      else stopReason = refused ? 'usage_limit' : 'platform_failed'
      if(this.#context && isObject(m.modelUsage)){
        const detail=m.modelUsage[this.#context.model]
        if(isObject(detail) && typeof detail.contextWindow==='number' && Number.isSafeInteger(detail.contextWindow) && detail.contextWindow>0){
          this.callbacks.update({sessionUpdate:'usage_update',used:this.#context.used,size:detail.contextWindow})
        }
      }
      const usage=isObject(m.usage)?m.usage:null
      const parts=usage?[usage.input_tokens,usage.output_tokens,usage.cache_read_input_tokens??0,usage.cache_creation_input_tokens??0]:[]
      const total=parts.length && parts.every(n=>typeof n==='number' && Number.isSafeInteger(n) && n>=0)
        ? (parts as number[]).reduce((a,b)=>a+b,0):null
      void this.#ended(turn, { stopReason,...(total!==null && Number.isSafeInteger(total)?{usage:{totalTokens:total}}:{}) })
    }
  }

  // Words written too late for the turn are taken back, and wait for the next one. Where Claude Code already began on
  // them, the answer goes on with them and the turn ends at the next result.
  async #ended(turn:Turn, result:{ stopReason:string, usage?:{ totalTokens:number } }) {
    for (const [message_uuid, note] of [...this.#notes]) {
      const back = await this.control({ subtype:'cancel_async_message', message_uuid }).catch(() => null)
      if (this.#notes.has(message_uuid) && (turn.cancelled || isObject(back) && back.cancelled === true)) {
        this.#notes.delete(message_uuid)
        note.settle(false)
      }
    }
    if (this.#turn !== turn) return
    if (this.#notes.size && result.stopReason === 'end_turn') return
    this.#turn = null
    turn.resolve(result)
  }

  /** Words for the turn at work, which Claude Code takes in after the step under way. False: they came too late for it. */
  steer(_attempt:string, text:string, images:Image[] = []) {
    if (!this.#turn || this.#turn.cancelled) return Promise.resolve(false)
    const uuid = randomUUID()
    return new Promise<boolean>((resolve, reject) => {
      this.#notes.set(uuid, { text, settle:resolve })
      try { this.send({ type:'user', uuid, message:{ role:'user', content:blocks(text, images) }, parent_tool_use_id:null, session_id:this.config.session_ref }) }
      catch (err) { this.#notes.delete(uuid); reject(err) }
    })
  }

  #answer(request_id:string, response:Fields | null) {
    if (this.#dead) return
    this.send({ type:'control_response', response:response
      ? { subtype:'success', request_id, response }
      : { subtype:'error', request_id, error:'unsupported' } })
  }

  #permission(request_id:string, request:Fields) {
    const call = toolCall(request)
    const options = [{ optionId:'allow', kind:'allow_once' }, { optionId:'deny', kind:'reject_once' }]
    const task = this.#turn ? this.callbacks.permission?.({ toolCall:call, options }) : null
    Promise.resolve(task).catch(() => null).then(optionId => {
      if (this.#dead) return
      this.#answer(request_id, optionId === 'allow'
        ? { behavior:'allow', updatedInput:isObject(request.input) ? request.input : {} }
        : { behavior:'deny', message:'approval.denied' })
    })
  }

  async prompt(text:string, _attempt?:string, images:Image[] = []) {
    if (this.#turn) throw Error('busy')
    const choice=this.callbacks.modelChoice?.()
    const model=choice?.model??'', effort=choice?.effort??''
    if (model!==this.#appliedModel || effort!==this.#appliedEffort) {
      if (!model && this.#appliedModel) throw Error('model_reset_requires_new_session')
      try { await this.control({subtype:'set_model',model:model||'default',...(effort?{effort}:{})}) }
      catch { this.callbacks.modelRejected?.(); throw Error('model_apply_failed') }
      this.#appliedModel=model; this.#appliedEffort=effort
    }
    const content = blocks(text, images)
    return new Promise<{stopReason?:string}>((resolve, reject) => {
      this.#context=null
      this.#turn = { resolve, reject, cancelled:false }
      try { this.send({ type:'user', message:{ role:'user', content }, parent_tool_use_id:null, session_id:this.config.session_ref }) }
      catch (err) { this.#turn = null; reject(err) }
    })
  }

  cancel() {
    if (!this.#turn) return
    this.#turn.cancelled = true
    this.control({ subtype:'interrupt' }).catch(() => {})
  }

  #lost() {
    if (this.#dead) return
    this.#dead = true
    for (const pending of this.#pending.values()) pending.reject(Error('transport_lost'))
    this.#pending.clear()
    // Nobody can say any more whether they were read; the interrupted turn takes them along when it is resumed.
    this.#notes.clear()
    this.#turn?.reject(Error('transport_lost'))
    this.#turn = null
    this.callbacks.lost?.()
  }

  async close() {
    const child = this.#child
    this.#lost()
    if (!child) return
    child.stdin.end()
    if (child.exitCode !== null || child.signalCode !== null) return
    await new Promise<void>(resolve => {
      const timer = setTimeout(() => { child.kill(); resolve() }, 1500)
      child.once('close', () => { clearTimeout(timer); resolve() })
    })
  }
}

// Only a few kilobytes at each end: the conversation itself is never read.
function edges(path:string, size:number) {
  const fd = openSync(path, 'r')
  try {
    const read = (start:number, length:number) => {
      const buffer = Buffer.alloc(length)
      return buffer.subarray(0, readSync(fd, buffer, 0, length, start)).toString('utf8')
    }
    const span = 65536
    return { head:read(0, Math.min(size, span)), tail:size > span ? read(size - span, span) : '' }
  } finally { closeSync(fd) }
}

function metaOf(path:string, size:number) {
  const { head, tail } = edges(path, size)
  let cwd:string | null = null, title:string | null = null, entrypoint:string | null = null, created:string | null = null
  for (const line of head.split('\n')) {
    if (cwd || !line.includes('"cwd"')) continue
    try {
      const row = JSON.parse(line)
      if (typeof row.cwd === 'string') {
        cwd = row.cwd
        entrypoint = typeof row.entrypoint === 'string' ? row.entrypoint : null
        created = typeof row.timestamp === 'string' ? row.timestamp : null
      }
    } catch {}
  }
  for (const line of (head + '\n' + tail).split('\n')) {
    if (!line.startsWith('{"type":"custom-title"')) continue
    try {
      const row = JSON.parse(line)
      if (typeof row.customTitle === 'string') title = row.customTitle
    } catch {}
  }
  return { cwd, title, entrypoint, created }
}

export function listClaudeSessions(home = claudeHome(), limit = 100):Array<CliRow & { entrypoint:string | null }> {
  const projects = join(home, 'projects')
  const found:{ id:string, path:string, mtime:number, size:number }[] = []
  let dirs:string[] = []
  try { dirs = readdirSync(projects) } catch { return [] }
  for (const dir of dirs) {
    let names:string[] = []
    try { names = readdirSync(join(projects, dir)) } catch { continue }
    for (const name of names) {
      const id = name.slice(0, -'.jsonl'.length)
      if (!name.endsWith('.jsonl') || !uuid.test(id)) continue
      const path = join(projects, dir, name)
      const stat = statSync(path, { throwIfNoEntry:false })
      if (stat?.isFile()) found.push({ id, path, mtime:stat.mtimeMs, size:stat.size })
    }
  }
  found.sort((a, b) => b.mtime - a.mtime)
  const rows:Array<CliRow & { entrypoint:string | null }> = []
  for (const item of found.slice(0, limit)) {
    let meta
    try { meta = metaOf(item.path, item.size) } catch { continue }
    if (!meta.cwd) continue
    rows.push({ session_ref:item.id, cwd:meta.cwd, ...(meta.title ? { title:meta.title } : {}),
      last_used:item.mtime, ...(meta.created ? { created_at:meta.created } : {}), entrypoint:meta.entrypoint })
  }
  return rows
}

function versionKey(name:string) {
  return name.split('.').map(part => part.padStart(6, '0')).join('.')
}

// A standalone claude on PATH first, then the copy the Claude desktop app keeps.
// A run Pivoom starts is its own: it must not inherit the entrypoint of a Claude
// desktop session Pivoom itself happens to run under, or the desktop bridge would claim it.
export function childEnv(env:NodeJS.ProcessEnv = process.env) {
  const next = { ...env }
  delete next.CLAUDE_CODE_ENTRYPOINT
  return next
}

export function findClaude(configured?:string, env = process.env) {
  if (file(configured)) return configured
  const name = process.platform === 'win32' ? 'claude.exe' : 'claude'
  const onPath = (env.PATH ?? '').split(delimiter).filter(isAbsolute).map(dir => join(dir, name)).find(file)
  if (onPath) return onPath
  const base = env.LOCALAPPDATA && isAbsolute(env.LOCALAPPDATA) ? join(env.LOCALAPPDATA, 'Claude-Data') : null
  if (!base) return undefined
  const list = (dir:string) => { try { return readdirSync(dir) } catch { return [] } }
  const found:{ key:string, path:string }[] = []
  for (const install of list(base)) {
    const root = join(base, install, 'claude-code')
    for (const version of list(root)) {
      if (!/^\d+(\.\d+)*$/.test(version)) continue
      for (const build of list(join(root, version))) {
        const path = join(root, version, build, name)
        if (file(path)) found.push({ key:versionKey(version), path })
      }
    }
  }
  found.sort((a, b) => b.key.localeCompare(a.key))
  return found[0]?.path
}

export const claudeCliProvider:CliProvider = {
  limits:['busy_check_unavailable', 'folder_writes_may_bypass_approval'],
  executable:(_root, configured) => findClaude(configured),
  adapter:(binding, callbacks) => new ClaudeClient(binding, callbacks),
  async list(_ctx:CliContext) {
    return listClaudeSessions().map(({ entrypoint:_entry, ...row }) => row)
  },
  // Claude Code writes a session on its first turn; the first load names it.
  async create(ctx:CliContext) {
    return { session_ref:randomUUID(), cwd:ctx.cwd }
  },
}

registerCli('claude', claudeCliProvider)
