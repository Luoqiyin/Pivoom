// Pivoom's own bridge into a Claude desktop conversation.
//
// It only acts while Pivoom has written <home>/.pivoom/claude-host/enabled.json,
// that is while the person keeps Pivoom's Claude desktop link on, and only in a
// session the Claude desktop app started. Only a positively attributed bridge
// turn may offer a one-shot answer. Claude owns the native permission dialog.
//
// Files under the root (all plain, none secret):
//   sessions/<session>.json               this conversation: title, folder, state
//   inbox/<session>.<request>.json        a member's text, written by Pivoom
//   inbox/<session>.<request>.withdraw    Pivoom no longer waits for that text
//   outbox/<session>.<request>.json       what became of it, written here
//   inbox/<session>.<note>.note           words for the turn at work, written by Pivoom
//   outbox/<session>.<note>.note          whether that turn took them in
//   process/<session>.<request>.json      what that turn says and does, for the user to follow
//   process/<session>.<turn>.own          the same for a turn that did not come from Pivoom
const PROTOCOL = 1
const TICK_MS = 1500
const BEAT_MS = 5000
const TITLE_MS = 30000
const FIRST_MESSAGE_MS = 8000
const PROCESS_MS = 400
const PROCESS_KEPT = 40
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const requestId = /^[A-Za-z0-9_-]{8,80}$/

// One module copy runs per session; a reload starts it over.
const s = {
  root: null, sep: '/', session: null, cwd: null, transcript: null,
  status: { status: 'idle' }, title: null, titleAt: 0, beatAt: 0,
  enabled: false, beating: false, busy: false, desktop: false,
  generation: null,
  limits: null, limitsAt: null,
  pending: null, // { id, text, turnId }
  own: null, // the turn at work here that Pivoom did not start
  background: new Set(),
}

function join(...parts) { return parts.join(s.sep) }
function now() { return new Date().toISOString() }
function outbox(id) { return join(s.root, 'outbox', s.session + '.' + id + '.json') }

async function writeJson($, path, value) {
  const tmp = path + '.tmp'
  await $.fs.write(tmp, JSON.stringify(value))
  await $.fs.rename(tmp, path)
}

async function readJson($, path) {
  try { return JSON.parse(await $.fs.read(path)) } catch { return null }
}

async function report($, id, state, extra = {}) {
  await writeJson($, outbox(id), { protocol: PROTOCOL, clientRequestId: id, state, ...extra, updatedAt: now() })
}

// Titles live in the transcript's custom-title rows. Only its last 64 KiB are
// read, and only those rows are parsed: the conversation itself stays unread.
async function readTitle($) {
  if (!s.transcript) return null
  try {
    const { size } = await $.fs.stat(s.transcript)
    const offset = Math.max(0, size - 65536)
    const text = await $.fs.read(s.transcript, { offset, length: size - offset })
    let found = null
    for (const line of text.split('\n')) {
      if (!line.startsWith('{"type":"custom-title"')) continue
      try { const row = JSON.parse(line); if (typeof row.customTitle === 'string') found = row.customTitle } catch {}
    }
    return found
  } catch { return null }
}

async function stop($) {
  s.enabled = false
  if (!s.beating) return
  s.beating = false
  try { await $.fs.remove(join(s.root, 'sessions', s.session + '.json')) } catch {}
}

// The account's own limits as Claude Code last heard them. No credentials, no request.
async function readLimits($) {
  try {
    const { rateLimits } = await $.session.usage()
    const rows = (rateLimits ?? []).filter(r => ['five_hour', 'seven_day'].includes(r.kind) && Number.isFinite(r.percentUsed))
      .map(r => ({ kind: r.kind, percentUsed: r.percentUsed, resetsAt: r.resetsAt ?? null }))
    if (rows.length) { s.limits = rows; s.limitsAt = now() }
  } catch {}
}

async function beat($) {
  if (Date.now() - s.titleAt > TITLE_MS) { s.title = (await readTitle($)) ?? s.title; s.titleAt = Date.now() }
  const firstMessage = Boolean(s.pending && !s.pending.turnId && s.status.status === 'idle' &&
    Date.now() - s.pending.submittedAt >= FIRST_MESSAGE_MS)
  await writeJson($, join(s.root, 'sessions', s.session + '.json'), {
    protocol: PROTOCOL, sessionId: s.session, title: s.title, cwd: s.cwd,
    status: s.status.status, waitingFor: firstMessage ? 'first message' : (s.status.waitingFor ?? null),
    busyWith: s.pending?.id ?? null, notes: true, background: s.background.size, limits: s.limits, limitsAt: s.limitsAt, updatedAt: now(),
  })
  s.beating = true
  s.beatAt = Date.now()
}

const chosen = value => typeof value === 'string' && value.length <= 160 && value.trim() ? value : null

async function submit($, id, text) {
  try {
    const result = await $.prompt.submit({ text })
    // This plugin never hears its own submission. The engine pins on the answer who sent the prompt that
    // entered; a copy of it from anybody else was heard, and ends the grant for good.
    const from = result?.origin, p = s.pending
    if (p?.id === id && !p.foreign && result.text === text && from?.kind === 'plugin' &&
        ['pivoom-desktop-bridge','pivoom-desktop-bridge@pivoom'].includes(from.name) && uuid.test(p.generation)) p.attributed = true
    if (result && result.drop !== undefined && s.pending?.id === id) { s.pending = null; await report($, id, 'failed') }
  } catch {
    if (s.pending?.id === id) { s.pending = null; await report($, id, 'failed').catch(() => {}) }
  }
}

function withdrawal(id) { return join(s.root, 'inbox', s.session + '.' + id + '.withdraw') }

// A text whose turn never began must not hold this conversation for good. It is
// let go when Pivoom no longer waits for it, or when a later turn ended here and
// Claude still did not start it: its queue runs right after a turn, so it is gone.
// Nothing is sent again from here.
async function release($) {
  const p = s.pending
  if (!p || p.turnId) return
  const passed = p.passedAt && s.status.status === 'idle' && Date.now() - p.passedAt >= FIRST_MESSAGE_MS
  if (!passed && p.generation === s.generation && !await $.fs.exists(withdrawal(p.id))) return
  if (s.pending !== p || p.turnId) return
  s.pending = null
  await report($, p.id, 'unknown')
  await beat($)
}

async function take($) {
  if (s.pending) return
  let names = []
  try { names = (await $.fs.list(join(s.root, 'inbox'))).map(e => e.name) } catch { return }
  for (const name of names) {
    if (name.startsWith(s.session + '.') && name.endsWith('.withdraw')) { try { await $.fs.remove(join(s.root, 'inbox', name)) } catch {} }
  }
  const mine = names.filter(n => n.startsWith(s.session + '.') && n.endsWith('.json')).sort()
  for (const name of mine) {
    const path = join(s.root, 'inbox', name)
    const id = name.slice(s.session.length + 1, -'.json'.length)
    const item = await readJson($, path)
    if (!requestId.test(id) || !item || item.clientRequestId !== id || typeof item.text !== 'string' || !item.text.trim() ||
        item.generation !== s.generation) {
      try { await $.fs.remove(path) } catch {}
      continue
    }
    // One request is sent once: an outbox file means it was taken before.
    if (await $.fs.exists(outbox(id))) { try { await $.fs.remove(path) } catch {} continue }
    await report($, id, 'accepted')
    try { await $.fs.remove(path) } catch {}
    s.pending = { id, text: item.text, turnId: null, model:chosen(item.model), effort:chosen(item.effort), generation:item.generation, attributed:false, submittedAt:Date.now(), waitingReported:false }
    await beat($)
    void submit($, id, item.text)
    return
  }
}

// Words for the turn at work. Claude takes them in after the step under way and interrupts nothing. When the turn ended
// first they start the next one, which then still belongs to the same request (see turn.start and turn.complete).
const outNote = id => join(s.root, 'outbox', s.session + '.' + id + '.note')
const tellNote = ($, id, state) => writeJson($, outNote(id), { protocol: PROTOCOL, noteId: id, state, updatedAt: now() })
async function takeNotes($) {
  let names = []
  try { names = (await $.fs.list(join(s.root, 'inbox'))).map(e => e.name) } catch { return }
  for (const name of names.filter(n => n.startsWith(s.session + '.') && n.endsWith('.note')).sort()) {
    const path = join(s.root, 'inbox', name), id = name.slice(s.session.length + 1, -'.note'.length)
    const item = await readJson($, path), p = s.pending
    const valid = uuid.test(id) && item?.noteId === id && typeof item.text === 'string' && item.text.trim() && item.generation === s.generation
    if (!valid || await $.fs.exists(outNote(id))) { try { await $.fs.remove(path) } catch {} continue }
    const open = p?.id === item.clientRequestId && p.turnId && !p.held
    await tellNote($, id, open ? 'sent' : 'returned')
    try { await $.fs.remove(path) } catch {}
    if (open) void submitNote($, p, id, item.text)
  }
}
async function submitNote($, p, id, text) {
  const note = { text, state: 'sent' }
  ;(p.notes ??= []).push(note)
  try { note.state = (await $.prompt.submit({ text, wait: false }))?.drop !== undefined ? 'returned' : 'in' }
  catch { note.state = 'returned' }
  await tellNote($, id, note.state).catch(() => {})
}

// What one of Pivoom's own turns says and does, for the user to follow while it runs: the words between steps, and
// each step as a verb and a short name, with what it was given and what came of it for whoever opens it, and the thinking
// Claude itself shows. It stays on this computer; Pivoom masks secrets before it keeps any of it.
// Only what is new or still open is written, so a long turn stays a small file.
const unseen = new Set(['ToolSearch', 'TodoWrite', 'TaskCreate', 'TaskUpdate', 'TaskList', 'TaskGet', 'TaskOutput'])
const verbOf = { Read: 'read', NotebookRead: 'read', Edit: 'write', MultiEdit: 'write', NotebookEdit: 'write', Write: 'write',
  Glob: 'search', Grep: 'search', Bash: 'run', PowerShell: 'run', WebFetch: 'open', WebSearch: 'web', Agent: 'ask', Task: 'ask' }
const own = (table, key) => Object.prototype.hasOwnProperty.call(table, key) ? table[key] : undefined
const lastPart = path => path.split(/[\\/]+/).filter(Boolean).pop() ?? ''

function shorten(value) {
  if (typeof value !== 'string') return null
  // Any path in it is cut down to its last part.
  const text = value.slice(0, 2000).replace(/(?:\b[A-Za-z]:[\\/]|\\\\|(?:^|(?<=[\s"'=(]))~?\/)[^\s"'<>|*?]*/g, lastPart)
  return Array.from(text.replace(/\s+/g, ' ').trim()).slice(0, 120).join('') || null
}

function targetOf(tool, e) {
  const verb = own(verbOf, tool)
  if (verb === 'read' || verb === 'write') {
    const path = e.file_path ?? e.notebook_path
    return typeof path === 'string' ? shorten(lastPart(path)) : null
  }
  if (verb === 'search') return shorten(e.pattern)
  if (verb === 'web') return shorten(e.query)
  if (verb === 'open') return typeof e.url === 'string' ? shorten(/^[a-z]+:\/\/(?:[^/@?#]*@)?([^/:?#]+)/i.exec(e.url)?.[1]) : null
  // Without words that describe it, the command itself says best what is run.
  if (verb) return shorten(e.description) ?? shorten(e.command)
  if (tool === 'Skill') return shorten(e.skill)
  return shorten(tool.split('__').pop())
}

const str = value => typeof value === 'string' && value ? value : undefined
// The beginning and, longer, the end: that is where a run says how it went.
const clip = (text, most) => text === undefined || text.length <= most ? text : text.slice(0, most / 4) + '\n…\n' + text.slice(-most * 3 / 4)
const around = new Set(['tool', 'tool_use_id', 'agentId', 'origin', 'turnId', 'budget', 'signal'])
function detailOf(tool, e) {
  const verb = own(verbOf, tool), detail = {}
  const set = (key, value) => { if (value) detail[key] = clip(value, 4000) }
  if (verb === 'run') set('command', str(e.command))
  else if (verb === 'search') { set('query', str(e.pattern)); set('path', str(e.path)) }
  else if (verb === 'web') set('query', str(e.query))
  else if (verb === 'open') set('query', str(e.url))
  else if (verb === 'ask') set('query', str(e.prompt) ?? str(e.description))
  else if (verb) set('path', str(e.file_path) ?? str(e.notebook_path))
  else {
    const given = Object.entries(e).filter(([key, value]) => !around.has(key) && value !== undefined && typeof value !== 'function')
    if (given.length) try { set('query', JSON.stringify(Object.fromEntries(given), null, 1)) } catch {}
  }
  if (verb === 'write') {
    const changes = (Array.isArray(e.edits) ? e.edits : [e]).slice(0, 20).map(one => ({ old: clip(str(one?.old_string), 2000), new: clip(str(one?.new_string) ?? str(one?.content) ?? str(one?.new_source), 2000) }))
    if (changes.some(one => one.old || one.new)) detail.changes = changes
  }
  return detail
}
function said(value) {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return value.map(said).filter(Boolean).join('\n')
  if (!value || typeof value !== 'object') return ''
  if (typeof value.text === 'string') return value.text
  if (typeof value.stdout === 'string' || typeof value.stderr === 'string') return [value.stdout, value.stderr].filter(Boolean).join('\n')
  return said(value.content ?? value.output ?? value.result ?? value.matches ?? value.filenames)
}
// What is done in a browser or on the screen: the names and the few fields that say what, never a whole script.
const ACT_FIELDS = ['action', 'url', 'text', 'duration', 'width', 'height', 'query', 'name']
const fieldsOf = input => Object.fromEntries(ACT_FIELDS.flatMap(key => typeof input?.[key] === 'number' ? [[key, input[key]]] : typeof input?.[key] === 'string' ? [[key, input[key].slice(0, 200)]] : []))
function actsOf(tool, e) {
  const parts = tool.split('__')
  if (parts.length < 2 || !/browser|chrome|computer|playwright/i.test(parts.slice(0, -1).join('_'))) return
  if (!Array.isArray(e.actions)) return [{ name: parts.at(-1), input: fieldsOf(e) }]
  return e.actions.slice(0, 60).map(one => typeof one?.name === 'string' ? { name: one.name, input: fieldsOf(one.input) } : { name: 'computer', input: fieldsOf(one) })
}
function picturesIn(value) {
  if (Array.isArray(value)) return value.flatMap(picturesIn)
  if (!value || typeof value !== 'object') return []
  if (value.type === 'image') return [{ type: 'image', source: value.source ?? { media_type: value.mimeType, data: value.data } }].filter(one => typeof one.source.data === 'string')
  return picturesIn(value.content)
}
// The change as it was made, with its lines counted before anything is cut.
function changeOf(item, made) {
  if (!Array.isArray(made?.structuredPatch)) return
  if (made.type === 'create') { item.verb = 'create'; const text = str(made.content); item.detail = { ...item.detail, added: text ? text.replace(/\n$/, '').split('\n').length : 0, removed: 0 }; return }
  const hunks = made.structuredPatch.filter(one => Array.isArray(one?.lines)), lines = hunks.flatMap(one => one.lines)
  if (!lines.length) return
  item.detail = { ...item.detail, added: lines.filter(line => line[0] === '+').length, removed: lines.filter(line => line[0] === '-').length,
    changes: [{ diff: clip(hunks.flatMap(one => [`@@ -${one.oldStart},${one.oldLines} +${one.newStart},${one.newLines} @@`, ...one.lines]).join('\n'), 6000) }] }
}
// What a file holds is in the file: only why it went wrong is worth keeping there.
function outcome(item, result) {
  const failed = !result || result.deny !== undefined || result.isError
  if (!failed) {
    if (item.verb === 'write') changeOf(item, result.result)
    const pictures = picturesIn(result.content ?? result.result).slice(0, 12)
    if (pictures.length) item.shots = pictures
  }
  if (!failed && ['read', 'write', 'create'].includes(item.verb)) return
  const text = (str(result?.deny) ?? str(result?.text) ?? said(result?.result)).trim()
  if (text) item.detail = { ...item.detail, output: clip(text, 6000) }
}

function settleSteps(p) {
  for (const item of p.items ?? []) if (item.type === 'step' && !item.endedAt) Object.assign(item, { status: 'cancelled', endedAt: now() })
  p.fresh = true
}
// Claude went on to another turn: what it does there is not this one's.
function hush(p) {
  if (p.quiet) return
  settleSteps(p)
  p.quiet = true
}

// A line or two on what it is about to do may come as thinking. Claude's own app shows those like words, and so does this.
const ALOUD = 400
function settleThought(p, { item, text }) {
  if (p.quiet || !text.trim()) return
  Object.assign(item, { text: text.trim() }, text.length > ALOUD ? { thought: true } : {})
  p.fresh = true
}

function addItem(p, item, before) {
  p.items ??= []
  item.id = String(p.count = (p.count ?? 0) + 1)
  p.items.splice(before ? p.items.indexOf(before) : p.items.length, 0, item)
  return item
}

// A turn the person started here, or a notice did: Pivoom shows them its work in the room this conversation belongs to.
// Whether it belongs to one is Pivoom's to know; what was typed to start it is never written.
const atWork = () => s.own ?? s.pending
function ownBegins(turnId) {
  s.own = s.enabled && uuid.test(s.generation) && typeof turnId === 'string' ? { own: true, id: crypto.randomUUID(), turnId, generation: s.generation, startedAt: now(), items: [], state: 'running' } : null
}
async function ownEnds($, reason) {
  const p = s.own
  if (!p) return
  s.own = null
  if (p.last) p.last.item.text = p.last.text
  settleSteps(p)
  Object.assign(p, { state: reason === 'answer' ? 'completed' : reason === 'aborted' ? 'cancelled' : 'failed', endedAt: now() })
  for (let i = 0; p.fresh && i < 3; i++) await flush($, p)
}

function beginStep(e) {
  const p = atWork()
  if (!p?.turnId || p.quiet || e.agentId !== undefined || typeof e.tool !== 'string' || unseen.has(e.tool)) return null
  const item = addItem(p, { type: 'step', verb: own(verbOf, e.tool) ?? 'other', target: targetOf(e.tool, e), status: 'running', startedAt: now(), endedAt: null, detail: detailOf(e.tool, e), acts: actsOf(e.tool, e) })
  item.use = e.tool_use_id
  p.fresh = true
  return { p, item }
}
function endStep(step, status) {
  if (step.item.endedAt) return
  Object.assign(step.item, { status, endedAt: now() })
  step.p.fresh = true
}

// While Claude asks the person, the steps that have not begun to run are the ones waiting.
function waitSteps(waiting) {
  const p = atWork()
  for (const item of p?.items ?? []) {
    if (item.type !== 'step' || item.endedAt || item.ran) continue
    const status = waiting ? 'waiting' : 'running'
    if (item.status !== status) { item.status = status; p.fresh = true }
  }
}

async function showProcess($, p) {
  if (!p.fresh || !p.items || !p.generation) return
  // Words alone are a talk between the two of them, not work to follow.
  if (p.own && !p.items.some(item => item.type === 'step')) return
  p.fresh = false
  // Open entries and the newest ones; Pivoom keeps what it has already read.
  const said = p.items.filter(item => item.type === 'step' || item.text)
  const from = said.length - PROCESS_KEPT
  // Pictures lie beside it, each step's written once.
  for (const item of said) if (item.shots) {
    const shots = item.shots
    delete item.shots
    try { await writeJson($, join(s.root, 'process', s.session + '.' + p.id + '.' + item.id + '.pictures'), shots); item.pictures = shots.length } catch {}
  }
  const items = said.filter((item, i) => i >= from || (item.type === 'step' && !item.endedAt)).map(({ use, ran, ...item }) => item)
  try {
    await writeJson($, join(s.root, 'process', s.session + '.' + p.id + (p.own ? '.own' : '.json')),
      { protocol: PROTOCOL, generation: p.generation, clientRequestId: p.id, items, updatedAt: now(),
        ...(p.own ? { state: p.state, startedAt: p.startedAt, endedAt: p.endedAt ?? null } : {}) })
  } catch { p.fresh = true }
}
// One write at a time, and the last one lands before the reply is reported.
let writing = Promise.resolve()
function flush($, p) {
  if (!p?.fresh) return writing
  return writing = writing.then(() => showProcess($, p))
}

// A reload normally cannot know what was in flight, so it says unknown. The
// exception is an imported conversation already known to be waiting for its
// first human message: the native queue may still hold that one submission.
// Re-adopt it without submitting again; it becomes a real reply only when a
// matching turn.start / turn.complete is observed. Plaintext stays in the local
// outbox only until the turn starts so the reloaded hook can recognise it.
async function forget($) {
  let names = []
  try { names = (await $.fs.list(join(s.root, 'outbox'))).map(e => e.name) } catch { return }
  for (const name of names) {
    if (!name.startsWith(s.session + '.') || !name.endsWith('.json')) continue
    const row = await readJson($, join(s.root, 'outbox', name))
    if (!row || !['accepted', 'running'].includes(row.state) || row.clientRequestId === s.pending?.id) continue
    if (row.state === 'accepted' && row.waitingFor === 'first message' && typeof row.pendingText === 'string' &&
        row.generation === s.generation && requestId.test(row.clientRequestId) && !s.pending) {
      s.pending = { id: row.clientRequestId, text: row.pendingText, turnId: null, generation: row.generation,
        attributed: false, submittedAt: Date.parse(row.waitingSince) || Date.now(), waitingReported: true, recovered: true }
    } else {
      await report($, row.clientRequestId, 'unknown')
    }
  }
}

async function tick($) {
  if (s.busy || !s.root || !s.session) return
  s.busy = true
  try {
    const linked = await $.fs.exists(join(s.root, 'enabled.json'))
    if (!linked) return await stop($)
    if (!s.desktop) return await stop($)
    // Pivoom starts a new generation each time it links, and waits for nothing older.
    s.generation = (await readJson($, join(s.root, 'enabled.json')))?.generation ?? s.generation
    // Work that goes on while Pivoom starts again is told of anew, from what is still open.
    if (s.own && s.own.generation !== s.generation) Object.assign(s.own, { id: crypto.randomUUID(), generation: s.generation, startedAt: now(), items: s.own.items.filter(item => item.type === 'step' && !item.endedAt), fresh: true })
    if (!s.enabled) { s.enabled = true; await readLimits($); await forget($) }
    await release($)
    const firstMessage = Boolean(s.pending && !s.pending.turnId && s.status.status === 'idle' &&
      Date.now() - s.pending.submittedAt >= FIRST_MESSAGE_MS)
    if (firstMessage && !s.pending.waitingReported) {
      s.pending.waitingReported = true
      await report($, s.pending.id, 'accepted', { waitingFor:'first message',
        waitingSince:new Date(s.pending.submittedAt).toISOString(), pendingText:s.pending.text,
        generation:s.pending.generation })
    }
    if (s.pending?.held && s.status.status === 'idle' && Date.now() - s.pending.heldAt >= FIRST_MESSAGE_MS) await finished($, s.pending.held)
    if (Date.now() - s.beatAt > BEAT_MS) await beat($)
    await takeNotes($)
    await take($)
  } catch {} finally { s.busy = false }
}

async function start($, cwd) {
  const home = (await $.env.get('USERPROFILE')) || (await $.env.get('HOME'))
  // A conversation the Claude desktop app runs, viewed or not. Pivoom's own command-line runs are not.
  s.desktop = (await $.env.get('CLAUDE_CODE_ENTRYPOINT')) === 'claude-desktop'
  const info = await $.session.info()
  const path = info.transcriptPath || ''
  const id = (path.split(/[\\/]/).pop() ?? '').replace(/\.jsonl$/, '')
  if (!home || !uuid.test(id)) return
  s.sep = home.includes('\\') ? '\\' : '/'
  s.root = [home, '.pivoom', 'claude-host'].join(s.sep)
  s.session = id
  s.transcript = path
  s.cwd = cwd
  $.clock.every(TICK_MS, () => { void tick($) })
  $.clock.every(PROCESS_MS, () => { if (s.enabled) void flush($, atWork()) })
}

async function started($, turnId) {
  s.pending.turnId = turnId
  await report($, s.pending.id, 'running')
  if (s.enabled) await beat($)
}

async function finished($, e) {
  const p = s.pending, { id, used } = p
  s.pending = null
  if (p.items) {
    if (!p.quiet) settleSteps(p)
    for (let i = 0; p.fresh && i < 3; i++) await flush($, p)
  }
  // A few plain words after a note do not replace the answer given before it.
  const answer = p.first && !/^\s*(?:\{|```)/.test(e.answer ?? '') ? p.first : e.answer
  if (e.reason === 'answer' && answer?.trim()) await report($, id, 'replied', { replyText: answer, used })
  else await report($, id, e.reason === 'aborted' ? 'withheld' : 'failed')
  if (s.enabled) await beat($)
}

// Never write the tool input, transcript text or a reusable permission rule.
// tool.check precedes the dialog, so only the quick policy lookup runs there.
// The actual human race belongs to Claude's PermissionRequest dispatcher.
const calls = new Map()
const declined = 'Permission declined in Pivoom.'
function active(call) {
  return s.enabled && s.desktop && call.owner === s.pending && call.owner.attributed &&
    call.owner.turnId === call.turnId && calls.get(call.id) === call && !call.settled
}

async function linked($, call) {
  const flag = await readJson($, join(s.root, 'enabled.json'))
  return active(call) && flag?.enabled === true && flag.generation === call.owner.generation
}

async function offer($, call, next, policyOnly) {
  const room = () => next.budget?.remainingMs ?? 0
  if (!active(call) || room() < 600 || next.signal.aborted) return
  const expiresAt = Date.now() + Math.min(policyOnly ? 600 : 8000, room() - 400)
  const itemId = crypto.randomUUID(), clientRequestId = call.owner.id
  const base = join(s.root, 'approvals', clientRequestId + '.' + itemId)
  const identity = { generation:call.owner.generation, nativeId:s.session, clientRequestId, itemId }
  if (!await linked($, call)) return
  const live = () => active(call) && room() > 300 && Date.now() < expiresAt && !next.signal.aborted
  try {
    await writeJson($, base + '.json', { ...identity, tool:call.tool, title:call.tool,
      path:call.path, cwd:s.cwd, expiresAt, policyOnly })
    while (live()) {
      const answer = await readJson($, base + '.answer')
      if (answer) {
        if (typeof answer.allow !== 'boolean' || !Object.keys(identity).every(k => answer[k] === identity[k])) return
        if (!await linked($, call) || !live()) return
        return { base, ...identity, allow:answer.allow, expiresAt }
      }
      if (!await linked($, call) || !live()) return
      await $.clock.sleep(60, {signal:next.signal})
    }
  } finally {
    try { await $.fs.remove(base + '.json') } catch {}
  }
}

// Confirm an observed outcome only, never just the presence of an answer file.
async function settle($, call, allowed) {
  if (!call || call.settled) return
  call.settled = true
  calls.delete(call.id)
  if (!call.answer) return
  const { base, ...answer } = call.answer
  if (!await $.fs.exists(base + '.answer')) return
  const outcome = allowed === undefined ? 'unknown' : allowed === answer.allow ? 'answered' : 'stale'
  await writeJson($, base + '.ack', { ...answer, outcome })
}

async function fingerprint(input) {
  const bytes = new TextEncoder().encode(JSON.stringify(input))
  return new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)).join('-')
}

const disown = pending => { pending.foreign = true; pending.attributed = false }

// The call itself, with Pivoom's one-shot answer offered on the way.
async function handed($, e, next) {
  if (!s.pending?.turnId || !s.pending.attributed || e.agentId !== undefined ||
      !e.tool_use_id || next.origin.plugin !== 'engine') return next(e)
  const call = { owner:s.pending, turnId:s.pending.turnId, id:e.tool_use_id, tool:e.tool }
  calls.set(call.id, call)
  let result
  try { result = await next(e); return result }
  finally {
    // A hook denial can be a tool error, not a {deny} envelope.
    const refused = result?.deny === declined || (result?.isError && result.text === declined)
    await settle($, call, refused ? false : undefined).catch(() => {})
  }
}

// Work that goes on after its step returned, until Claude's own notice says it ended.
function noteBackground(result) {
  const id = result?.output?.backgroundTaskId ?? result?.result?.backgroundTaskId ?? result?.backgroundTaskId
  if (typeof id === 'string' && id) s.background.add(id)
}

function approvals(on) {
  on('prompt.submit', ($, e, next) => {
    if (e.origin?.kind === 'task-notification') for (const id of [...s.background]) if (e.text.includes(id)) s.background.delete(id)
    // Everything heard here comes from somebody else. A typed copy of the prompt, or
    // anything said into its turn, must not run on this grant.
    if (s.pending && (s.pending.turnId || e.text.includes(s.pending.text))) {
      // What the turn goes on to do is still shown: only its user can see that, and they typed the words.
      disown(s.pending)
    }
    return next(e)
  })

  on('tool.call', async ($, e, next) => {
    const step = beginStep(e)
    if (!step) { const result = await handed($, e, next); noteBackground(result); return result }
    // A file that is not there yet is a new one.
    if (e.tool === 'Write' && typeof e.file_path === 'string' && !await $.fs.exists(e.file_path).catch(() => true)) step.item.verb = 'create'
    let result
    try { result = await handed($, e, next); noteBackground(result); return result }
    finally { if (!step.item.endedAt) outcome(step.item, result); endStep(step, !result || result.deny !== undefined || result.isError ? 'failed' : 'completed') }
  })

  on('tool.run', async ($, e, next) => {
    const step = e.tool_use_id && atWork()?.items?.find(item => item.use === e.tool_use_id)
    if (step && !step.endedAt) {
      step.ran = true
      if (step.status !== 'running') { step.status = 'running'; atWork().fresh = true }
    }
    await settle($, calls.get(e.tool_use_id), true).catch(() => {})
    return next(e)
  })

  on('tool.check', async ($, e, next) => {
    const call = calls.get(e.tool_use_id)
    if (call) call.fingerprint = null
    const verdict = await next(e)
    if (!call || !active(call) || call.tool !== e.tool || e.agentId !== undefined || e.op ||
        next.origin.plugin !== 'engine' || !['person','host'].includes(e.approver) ||
        e.isCeilingUnread || e.ceiling || verdict.ceiling || verdict.decision !== 'ask' ||
        verdict.rule || verdict.setting || verdict.plugin || verdict.hook ||
        ['AskUserQuestion','ExitPlanMode','EnterPlanMode'].includes(e.tool)) return verdict
    try {
      const path = e.input?.file_path ?? e.input?.notebook_path ?? e.input?.path
      if (typeof path === 'string' && path.length <= 2048) call.path = path
      call.fingerprint = await fingerprint(e.input)
      const answer = await offer($, call, next, true)
      if (answer && await linked($, call) && !next.signal.aborted && Date.now() < answer.expiresAt) {
        call.answer = answer
        return answer.allow ? { decision:'allow' } : { decision:'deny', reason:declined }
      }
    } catch { /* keep the original verdict */ }
    return verdict
  })

  on('classic.PermissionRequest', async ($, e, next) => {
    const result = await next(e)
    if (result?.decision || result?.block || result?.preventContinuation ||
        e.agent_id !== undefined || e.session_id !== s.session || !s.pending?.attributed) return result
    try {
      // This event lacks tool_use_id. Never guess between identical calls.
      const hash = await fingerprint(e.tool_input)
      const matches = [...calls.values()].filter(c => active(c) && c.tool === e.tool_name)
      if (matches.length !== 1 || matches[0].fingerprint !== hash) return result
      const call = matches[0]
      if (call.offered || call.answer) return result
      call.offered = true
      const answer = await offer($, call, next, false)
      if (!answer || !await linked($, call) || next.signal.aborted || Date.now() >= answer.expiresAt) return result
      call.answer = answer
      return { ...result, decision:answer.allow ? { behavior:'allow' } : { behavior:'deny', message:declined } }
    } catch { return result }
  })
}

export function register(on) {
  approvals(on)
  on('session.start', async ($, e, next) => {
    const result = await next(e)
    await start($, e.cwd).catch(() => {})
    return result
  })

  on('session.state', async ($, e, next) => {
    s.status = { status: e.status, waitingFor: e.waitingFor }
    waitSteps(e.status === 'waiting')
    if (s.enabled && s.root) await beat($).catch(() => {})
    return next(e)
  })

  on('turn.start', async ($, e, next) => {
    const late = e.agentId === undefined && s.pending?.held && typeof e.text === 'string' && s.pending.notes.find(n => e.text.includes(n.text))
    if (late) Object.assign(s.pending, { turnId: e.turnId, first: s.pending.held.answer, held: null })
    if (e.agentId === undefined && s.pending?.turnId && e.turnId !== s.pending.turnId) { disown(s.pending); hush(s.pending) }
    if (e.agentId === undefined && s.pending && !s.pending.turnId && typeof e.text === 'string' && e.text.includes(s.pending.text)) {
      await started($, e.turnId).catch(() => {})
    }
    if (e.agentId === undefined && s.own?.turnId !== e.turnId) {
      await ownEnds($, 'answer')
      if (s.pending?.turnId !== e.turnId) ownBegins(e.turnId)
    }
    return next(e)
  })

  // The model and effort the person chose for this member hold for Pivoom's own
  // turn alone. The conversation's settings and the person's turns stay as they are.
  on('turn.step', async function* ($, e, next) {
    const p = atWork()
    if (e.agentId !== undefined || !p?.turnId || p.turnId !== e.turnId) return yield* next(e)
    const asked = { ...e, ...(p.model ? { model: p.model } : {}), ...(p.effort ? { effort: p.effort } : {}) }
    p.used = { model: asked.model, effort: typeof asked.effort === 'string' ? asked.effort : null }
    // The turn went on, so what sounded like its last words was said along the way.
    if (p.last && !p.quiet) { p.last.item.text = p.last.text; p.fresh = true }
    p.last = null
    // Words come before the steps they announce, which may start while the answer still arrives: keep their place.
    const item = p.quiet ? null : addItem(p, { type: 'speech', text: '' })
    const stream = next(asked)
    let result, thought = null
    try {
      for (;;) {
        const { done, value } = await stream.next()
        if (done) { result = value; break }
        if (thought && (value?.kind !== 'thinking' || value.index !== thought.index)) { settleThought(p, thought); thought = null }
        if (value?.kind === 'thinking' && typeof value.text === 'string' && item && !p.quiet) {
          thought ??= { index: value.index, text: '', item: addItem(p, { type: 'speech', text: '' }, item) }
          if (thought.text.length < 40000) thought.text += value.text
          if (thought.text.length > ALOUD) { Object.assign(thought.item, { thought: true, text: thought.text }); p.fresh = true }
        }
        yield value
      }
    } finally {
      if (thought) settleThought(p, thought)
      if (!result) await stream.return?.()
    }
    const text = typeof result?.answer === 'string' ? result.answer.trim().slice(0, 20000) : ''
    if (item && text && !p.quiet) {
      // Without a step after it this is the answer itself, which Pivoom gets as the reply.
      if (result.toolUses?.length) { item.text = text; p.fresh = true }
      else p.last = { item, text }
    }
    return result
  })

  on('turn.complete', async ($, e, next) => {
    const result = await next(e)
    if (e.agentId === undefined && s.own?.turnId === e.turnId) await ownEnds($, e.reason).catch(() => {})
    if (e.agentId === undefined && s.enabled) await readLimits($)
    if (e.agentId === undefined && s.pending && !s.pending.turnId) s.pending.passedAt = Date.now()
    if (e.agentId === undefined && s.pending && s.pending.turnId === e.turnId) {
      if (e.reason === 'answer' && s.pending.notes?.some(n => n.state === 'sent')) Object.assign(s.pending, { held: e, heldAt: Date.now() })
      else await finished($, e).catch(() => {})
    }
    return result
  })

  on('session.end', async ($, e, next) => {
    if (s.root && s.session) await stop($).catch(() => {})
    return next(e)
  })
}
