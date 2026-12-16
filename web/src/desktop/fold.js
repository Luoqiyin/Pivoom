// Folds members' back-and-forth (asking a peer to check, the peer's check) under the answer it led to.
// The answer then stands right under the question; the steps open on request.
//
// A chain folds only when all of this holds:
// - the work item that carries it is finished and names its answer;
// - from that answer, replies lead back to the question the work started from;
// - every message in between is from a member and names only members.
// Anything else (the user joining in, a broken chain) stays in place.

export function foldReviews(messages, works, { human, space }) {
  const byId = new Map(messages.map((message) => [message.message_id, message]))
  const hidden = new Map() // folded message id → id of the answer it sits under
  const hosts = new Map() // answer id → { steps, checkers, origin }
  for (const work of works || []) {
    const answerId = work.result_message_id
    const originId = work.origin?.message_id
    if (!answerId || !originId || work.origin?.space_id !== space) continue
    const answer = byId.get(answerId)
    if (!answer || answer.author_id === human || hosts.has(answerId)) continue
    const steps = []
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

export function foldLabel(host, nameOf, open) {
  const who = host.checkers.map(nameOf).join('、')
  const lead = who ? `经 ${who} 核对` : '成员之间商量过'
  return `${lead} · ${open ? '收起过程' : `看过程（${host.steps.length} 条）`}`
}
