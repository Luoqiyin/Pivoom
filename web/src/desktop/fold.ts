// Folds members' back-and-forth (asking a peer to check, the peer's check) under the answer it led to.
// The answer then stands right under the question; the steps open on request.
//
// A chain folds only when all of this holds:
// - the work item that carries it is finished and names its answer;
// - from that answer, replies lead back to the question the work started from;
// - every message in between is from a member and names only members.
// Anything else (the user joining in, a broken chain) stays in place.

import type { MemberId, Message, MessageId, SpaceId } from '../../../shared/index.mts'
import { list, t } from '../i18n/index.ts'

type Step = Pick<Message, 'message_id' | 'author_id' | 'reply_to_message_id' | 'mentioned_member_ids'>
type Work = { result_message_id?: MessageId | null; origin?: { space_id: SpaceId; message_id: MessageId } | null }
export interface FoldHost<M extends Step = Message> { steps: M[]; checkers: MemberId[]; origin: MessageId }

export function foldReviews<M extends Step>(messages: M[], works: Work[] | null | undefined, { human, space }: { human: MemberId; space: SpaceId }) {
  const byId = new Map(messages.map((message) => [message.message_id, message]))
  const hidden = new Map<MessageId, MessageId>() // folded message id → id of the answer it sits under
  const hosts = new Map<MessageId, FoldHost<M>>() // answer id → { steps, checkers, origin }
  for (const work of works || []) {
    const answerId = work.result_message_id
    const originId = work.origin?.message_id
    if (!answerId || !originId || work.origin?.space_id !== space) continue
    const answer = byId.get(answerId)
    if (!answer || answer.author_id === human || hosts.has(answerId)) continue
    const steps: M[] = []
    let at = answer.reply_to_message_id
    let reached = false
    while (at) {
      if (at === originId) { reached = true; break }
      const step = byId.get(at)
      const names = step?.mentioned_member_ids || []
      if (!step || step.author_id === human || !names.length || names.includes(human) || hidden.has(at)) break
      steps.unshift(step)
      at = step.reply_to_message_id
    }
    if (!reached || !steps.length) continue
    const checkers = [...new Set(steps.map((step) => step.author_id).filter((id) => id !== answer.author_id))]
    for (const step of steps) hidden.set(step.message_id, answerId)
    hosts.set(answerId, { steps, checkers, origin: originId })
  }
  return { hidden, hosts }
}

export function foldLabel(host: { checkers: MemberId[]; steps: unknown[] }, nameOf: (id: MemberId) => string, open: boolean) {
  const who = list(host.checkers.map(nameOf))
  const lead = who ? t('chat.fold.checked_by', { names:who }) : t('chat.fold.discussed')
  return `${lead} · ${open ? t('chat.fold.hide') : t('chat.fold.show', { count:host.steps.length })}`
}
