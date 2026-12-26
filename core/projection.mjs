import { words } from './language.mts'
import { digest } from './storage.mts'

import { instructions } from './member-instructions.mts'

// Only an outward answer to this turn is eligible. History, thoughts and tool streams
// are never a fallback answer. The marker correlates a reply; it grants no authority.
export function project(binding, attempt, body, language='zh') {
  const p=instructions(language)
  return [
    p.identity + JSON.stringify({
      member: binding.member_id, name: binding.display_name, purpose: binding.purpose,
      space: binding.space_id, revision: binding.binding_rev,...(binding.role?{role:binding.role}:{}),
    }),
    ...(binding.role || body?.members?.some(m=>m.role)
      ? [p.role]:[]),
    p.scope,
    p.replyLanguage,
    ...(body?.resume ? [p.resume] : []),
    p.permission,
    p.format,
    p.silence,
    p.messages,
    ...(body?.first_look ? [body.first_look.role==='first'
      ? p.first
      : p.follow] : []),
    ...(body?.memory?[p.lookup]:[]),
    ...(body?.members?.length>1?[p.together,
      p.claim,
      p.deliver,
      p.plan,
    ]:body?.work?.some(w=>w.plan||w.step)?[p.claim,p.deliver,p.plan,p.planAlone]:[]),
    ...(body?.discussion?[p.discussion[body.discussion.phase]]:[]),
    ...(body?.work?.length?[p.workDocs]:[]),
    ...(body?.introduce?[p.introduce]:[]),
    ...(body?.room?[p.place]:[]),
    p.room,
    ...(body?.memory?[p.schedule,p.ideas]:[]),
    ...(body?.board && body.memory?[p.board]:[]),
    ...(body?.messages?.some(m=>m.scheduled)?[p.timed]:[]),
    ...(body?.browser && body.memory?[p.browser]:[]),
    p.ask,
    p.waiting,
    ...(body?.memory?[p.memory,
      p.remember]:[]),
    ...(body?.tidy?[p.tidy]:[]),
    ...(body?.session?[
      p.session,
      ...(body.session.desktop_new?[p.sessionDesktop]:[]),
      ...(body.session.handover_needed?[p.handover]:[]),
      ...(body.session.handoff?[p.handoff]:[]),
      ...(body.room_options?[p.sessionRoom]:[]),
      body.session.execute_only?p.execute:p.select,
    ]:[]),

    ...(body?.messages?.some(m=>m.attachments)?[p.attachments]:[]),
    JSON.stringify({ attempt, kind: 'reply', reply: '', progress: '', next: '' }),
    p.body + JSON.stringify(body),
  ].join('\n')
}

export function cleanText(text, max = 4000) {
  return typeof text === 'string' && text.length <= max &&
    !/(?:-----BEGIN .*PRIVATE KEY|\bBearer\s+\S+|\bsk-[a-z\d_-]{12,}|(?:password|api[_-]?key|access[_-]?token|密钥)\s*[:=])/i.test(text)
}

// Check the raw text for sensitive content and the final rendered length.
// Preserve the distinction between CRLF and LF. A bare CR can overwrite text.
export function approvalLabel(text) {
  if (!cleanText(text,4000) || !text.trim()) return null
  const rendered = text.replace(/\r\n/g,'\\r\\n').replace(/\n/g,'\\n').replace(/\t/g,'\\t')
  if (rendered.length > 4000 ||
      /[\p{Cc}\p{Cf}\p{Cs}\p{Default_Ignorable_Code_Point}\p{Zl}\p{Zp}]/u.test(rendered)) return null
  return rendered
}

const maxReply = 64 * 1024
const maxEnvelope = maxReply * 6 + 8192

// Apply after chunk assembly and JSON decoding. Never persist the matched values.
// Remove the whole PEM block, including an unterminated final block.
function redact(text,language) {
  const masked=words(language).masked
  return text
    .replace(/-----BEGIN [A-Z0-9 -]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 -]*PRIVATE KEY-----|$)/gi, masked)
    .replace(/\bBearer\s+[^\s"',;，。；]+/gi, 'Bearer ' + masked)
    .replace(/((?:password|api[_-]?key|access[_-]?token|密钥)["']?\s*[:=]\s*)(?:"(?:\\[\s\S]|[^"\\])*(?:"|$)|'(?:\\[\s\S]|[^'\\])*(?:'|$)|[^\s,;，。；]+)/gi,
      '$1' + masked)
    .replace(/\bsk-[a-z\d_-]{12,}/gi, masked)
}

export function publicReply(text,language='zh') {
  if (typeof text !== 'string' || text.length > maxReply || !text.trim()) return null
  const reply = redact(text.trim(),language)
  return { kind: 'reply', reply, redacted: reply !== text.trim(), checkpoint: null }
}

// A member copies its attempt by hand and sometimes garbles part of it. What is left on both ends still tells it from
// the attempt of another turn, which shares nothing with this one.
function miscopied(value,attempt) {
  if (typeof value!=='string' || value.length>80) return false
  const a=value.toLowerCase().replace(/[^\da-f]/g,''),b=attempt.toLowerCase().replace(/[^\da-f]/g,'')
  const most=Math.min(a.length,b.length)
  let head=0,tail=0
  while (head<most && a[head]===b[head]) head++
  while (tail<most-head && a.at(-1-tail)===b.at(-1-tail)) tail++
  return head+tail>=8
}

export function outward(text, attempt, allowPlain = false, language='zh') {
  const raw = text.trim()
  let value
  try {
    value = JSON.parse(raw.replace(/^```(?:json)?\s*\n([\s\S]*?)\n```$/i, '$1'))
  } catch {
    // Only a live, exclusive, completed RPC identifies a plain answer.
    // Never downgrade a malformed envelope or an old attempt to prose.
    if (!allowPlain || /^(?:\{|\[\s*[{"\[]|```json)|["'](?:attempt|change|kind|reply)["']\s*:/i.test(raw)) return null
    return publicReply(raw,language)
  }
  if (allowPlain && (typeof value === 'number' || typeof value === 'boolean')) return publicReply(raw,language)
  // Only a live, exclusive, completed request may overlook it; history never does.
  if (allowPlain && miscopied(value?.attempt,attempt)) value.attempt=attempt
  if (value?.attempt===attempt && value.kind==='claim' && value.reply==='') return {kind:'claim',work:value.work}
  if (value?.attempt===attempt && value.kind==='recall' && value.reply==='') return {kind:'recall',lookup:value.lookup}
  if (!value || value.attempt !== attempt || !['reply','silence','select'].includes(value.kind) ||
      typeof value.reply !== 'string' || !!value.reply.trim() !== (value.kind === 'reply')) return null
  const result = value.kind === 'reply' ? publicReply(value.reply,language) : { kind: value.kind, reply: '' }
  if (!result) return null
  const checkpoint = [value.progress, value.next].every(s => cleanText(s, 500) && s.trim() && redact(s) === s)
    ? { progress: value.progress.trim(), next: value.next.trim() } : null
  return { ...result, work:value.work, memories:value.memories,tidied:value.tidied,handover:value.handover,ideas:value.ideas,session_action:value.session_action,session_purpose:value.session_purpose,checkpoint, about: value.about_me, change: value.change, mentions: value.mentioned_member_ids, room_action: value.room_action, ask: value.ask, ask_done: value.ask_done, discuss: value.discuss, interject: value.interject }
}

// A change the member has to confirm in its answer. Words put in on the way need no such word.
export const lastChange = turn => JSON.parse(turn.amendments).filter(a => a.tag).at(-1)

export class TurnStream {
  constructor(turn,language='zh') {
    this.language=language
    this.turn = turn
    this.steering = []
    this.mixed = !!turn.mixed
    this.resetAnswer()
  }
  resetAnswer() {
    this.answer = ''
    this.overflow = false
  }
  // Words put in on the way may come after the answer was given. A few plain words then add to it, they do not replace it.
  noted() {
    this.earlier = outward(this.answer,this.turn.attempt_id,false,this.language) ?? this.earlier
    this.resetAnswer()
  }
  accept(update) {
    const { sessionUpdate: type, content } = update
    if (type === 'user_message_chunk') {
      if (content?.type==='text' && digest(content.text)===this.turn.prompt_hash) {
        this.expectedImages=[...this.turn.images??[]]
      } else if (content?.type==='image' && typeof content.data==='string' && this.expectedImages?.length) {
        if (digest(Buffer.from(content.data,'base64'))!==this.expectedImages.shift()) this.mixed=true
      } else if (content?.type==='image' && typeof content.data==='string' && this.noteImages?.length) {
        // Pictures that came with words put in on the way. A platform need not show them again.
        if (digest(Buffer.from(content.data,'base64'))!==this.noteImages.shift()) this.mixed=true
      } else {
        const change=content?.type==='text' && JSON.parse(this.turn.amendments).find(a=>a.hash===digest(content.text))
        if (!change) this.mixed=true
        else if (change.note) { this.noteImages=[...change.images??[]]; this.noted(); this.entered?.(change.note) }
      }
    } else if (type === 'agent_message_chunk' && content?.type === 'text') {
      if (this.overflow || this.answer.length + content.text.length > maxEnvelope) this.overflow = true
      else this.answer += content.text
    } else if (type === 'tool_call' || type === 'agent_thought_chunk') {
      this.resetAnswer()
    }
  }
  final(allowPlain = false) {
    if (this.mixed || this.expectedImages?.length) this.reason = 'mixed'
    else if (this.overflow) this.reason = 'answer_too_long'
    else if (!this.answer.trim() && this.earlier) return this.earlier
    else if (!this.answer.trim()) this.reason = 'no_outward_answer'
    else {
      const last = lastChange(this.turn)
      let answer = outward(this.answer, this.turn.attempt_id, allowPlain && !last, this.language)
      if (this.earlier && answer && !/^\s*(?:\{|```)/.test(this.answer)) {
        answer = this.earlier.kind === 'reply' ? { ...this.earlier, reply: this.earlier.reply + '\n\n' + answer.reply } : this.earlier
      }
      if (last && answer?.change !== last.tag) this.reason = 'change_unconfirmed'
      else if (answer) return answer
      else this.reason = this.answer.length > maxReply ? 'answer_too_long' : 'invalid_answer'
    }
    return null
  }
}

// Observe only the exact persisted input in session/load. Every other user turn
// closes the interval; never publish the last message merely because it is last.
export class Replay {
  constructor(turn,language='zh') { this.turn = turn; this.language=language }
  accept(update) {
    if (!this.turn) return
    if (update.sessionUpdate === 'user_message_chunk') {
      if (this.stream && update.content?.type==='image') return this.stream.accept(update)
      const change = this.stream && update.content?.type === 'text' &&
        JSON.parse(this.turn.amendments).find(a => a.hash === digest(update.content.text))
      if (change) {
        this.stream.noteImages=[...change.images??[]]
        this.stream.resetAnswer()
        return
      }
      if (this.stream) {
        this.result = this.stream.final()
        this.stream = null
      }
      if (update.content?.type === 'text' && digest(update.content.text) === this.turn.prompt_hash) {
        if (this.seen) this.ambiguous = true
        this.seen = true
        this.stream = new TurnStream(this.turn,this.language)
        this.stream.accept(update)
      }
    } else this.stream?.accept(update)
  }
  final() { return this.ambiguous ? null : this.stream?.final() ?? this.result ?? null }
}
