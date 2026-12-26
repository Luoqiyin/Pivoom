// Pure data-shaping helpers for the workbench: which group a matter is in, whose turn it is, and the recent events.
import { list, t, tr } from '../i18n/index.ts'

export const WORK_STATE = {
  planned: { label: t('bench.state.planned'), kind: 'neutral' },
  active: { label: t('bench.state.active'), kind: 'active' },
  blocked: { label: t('bench.state.blocked'), kind: 'warn' },
  partial: { label: t('bench.state.partial'), kind: 'warn' },
  claimed: { label: t('bench.state.claimed'), kind: 'neutral' },
  verified: { label: t('bench.state.verified'), kind: 'ok' },
}

export const DIGEST_KIND = {
  verified: { label: t('bench.digest.verified'), kind: 'ok' },
  claimed: { label: t('bench.digest.claimed'), kind: 'neutral' },
  blocked: { label: t('bench.digest.blocked'), kind: 'warn' },
  started: { label: t('bench.digest.started'), kind: 'active' },
  partial: { label: t('bench.digest.partial'), kind: 'warn' },
  no_reply: { label: t('bench.digest.no_reply'), kind: 'danger' },
  room_opened: { label: t('bench.digest.room_opened'), kind: 'active' },
  member_problem: { label: t('bench.digest.member_problem'), kind: 'danger' },
  member_recovered: { label: t('bench.digest.member_recovered'), kind: 'ok' },
}

export const ROLE_LABEL = {
  owner: t('bench.role.owner'),
  assist: t('bench.role.assist'),
  reviewer: t('bench.role.reviewer'),
  waiting: t('bench.role.waiting'),
}

export function filterDigest(events, windowKey = 'overnight') {
  const list = Array.isArray(events) ? events : []
  if (windowKey === 'all') return list
  if (windowKey === 'day') return list.filter((entry) => entry.window === 'overnight' || entry.window === 'day')
  return list.filter((entry) => entry.window === 'overnight')
}

/**
 * Every matter in the one place that says what comes next: the user has to act, a member is on it, someone should check it, it was set aside, or it is over.
 * asks: ids of the matters the core already puts before the user.
 */
// What goes on in one place, for the narrow side of the window: what needs the user first, then what is being done, then what
// waits. What is over is left to the workbench.
const RANK = { active: 1, working: 1, blocked: 2, partial: 2, claimed: 3, done: 3 }
export function placeWorks(works, space, asks = new Set()) {
  const rank = (item) => item.held ? 5 : item.takeover || item.stuck || reviewStopped(item) || asks.has(item.work_id) ? 0 : item.live?.length ? 1 : RANK[item.state] ?? 4
  return (works || []).filter((item) => !['verified', 'closed'].includes(item.state) && (item.room_id === space || item.source?.space_id === space || item.origin?.space_id === space))
    .sort((a, b) => rank(a) - rank(b) || String(b.updated_at ?? '').localeCompare(String(a.updated_at ?? '')))
}

export function benchGroups(works, ended = [], asks = new Set()) {
  const groups = { yours: [], doing: [], check: [], shelved: [], over: [] }
  // The steps of a project are shown in its own card, never beside it.
  const projects = new Set([...(works || []), ...ended].filter((item) => item.plan).map((item) => item.work_id))
  const inside = (item) => item.step && projects.has(item.step.project_id)
  const stopped = new Set((works || []).filter((item) => inside(item) && (item.takeover || item.stuck || asks.has(item.work_id))).map((item) => item.step.project_id))
  for (const item of works || []) {
    if (inside(item)) continue
    if (item.state === 'verified') groups.over.push(item)
    // Set aside: nothing about it asks for anyone until it goes on.
    else if (item.held) groups.shelved.push(item)
    else if (reviewStopped(item)) groups.yours.push(item)
    else if (item.state === 'claimed') groups.check.push(item)
    else if (item.takeover || item.stuck || asks.has(item.work_id) || stopped.has(item.work_id)) groups.yours.push(item)
    else groups.doing.push(item)
  }
  groups.over = [...groups.over, ...ended.filter((item) => !inside(item))].sort((a, b) => b.updated_at.localeCompare(a.updated_at))
  return groups
}

/** A step, or a whole plan, that a member put on wait: only the user can move it on. */
export const waitsForUser = (item) => Boolean((item.step || item.plan) && item.state === 'blocked' && !item.stuck && !item.takeover)

/** Its check cannot go on by itself, and nobody is at it again yet: the user decides. */
export const reviewStopped = (item) => Boolean(item.check_stuck && !item.live?.length)

/** What the user can do about a delivery, in the order of its buttons. */
export function reviewActions(item) {
  if (item.checking && !reviewStopped(item)) return ['see', 'accept']
  // Sent back twice: the same member may try again, someone else may take it, or it ends here.
  return item.check_stuck === 'rounds' ? ['see', 'go_on', 'hand_over', 'end'] : ['see', 'check', 'accept']
}

export function reviewChoices(item, roster) {
  if (item.state !== 'claimed' || item.checking || item.step || !item.result?.message_id || item.plan?.state === 'paused') return []
  const eligible = new Set(item.check_candidates)
  eligible.delete(item.owner_id)
  return roster.filter((member) => eligible.has(member.member_id))
}

/** One line on where a matter stands and whose turn it is. A matter somebody took on but nobody is at says so. */
export function standing(item, nameOf) {
  const owner = item.owner_id ? nameOf(item.owner_id) : ''
  if (item.state === 'closed') return { kind: 'plain', text: t('bench.stand.closed') }
  if (item.state === 'verified') return { kind: 'ok', text: checkedText(item.verification, nameOf) }
  if (reviewStopped(item)) return { kind: 'warn', text: t('bench.stand.' + item.check_stuck) }
  if (item.checking) return { kind: 'plain', text: t('bench.stand.checking', { name: nameOf(item.checking.member_id), round: item.checking.round }) }
  if (item.state === 'claimed') return { kind: 'plain', text: t('bench.stand.claimed', { name: owner || t('bench.role.owner') }) }
  if (item.takeover) return { kind: 'warn', text: t('bench.stand.takeover', { name: owner }) }
  if (item.live?.length) return null
  if (item.stuck) return { kind: 'warn', text: t('work.stuck.' + item.stuck, { name: owner || t('bench.role.owner') }) }
  if (item.state === 'planned') return { kind: 'plain', text: item.step?.after?.length ? t('bench.stand.planned', { name: owner || t('bench.role.owner'), steps: list(item.step.after.map(String)) }) : t('bench.stand.next') }
  if (item.plan?.state === 'paused') return { kind: 'plain', text: t('bench.stand.paused') }
  if (item.plan) return { kind: 'plain', text: t('bench.stand.plan') }
  if (item.offered_to) return { kind: 'plain', text: t('bench.stand.offered', { name: nameOf(item.offered_to) }) }
  if (!owner) return { kind: 'warn', text: t('bench.stand.unowned') }
  if (item.state === 'blocked') return { kind: 'warn', text: item.blocker?.reason ? t('bench.stand.blocked', { name: owner, reason: item.blocker.reason }) : t('bench.stand.blocked_plain', { name: owner }) }
  if (item.state === 'partial') return { kind: 'warn', text: t('bench.stand.partial', { name: owner }) }
  return { kind: 'plain', text: t('bench.stand.resting', { name: owner }) }
}

/** How much of what was asked is settled: done, left out with a reason, or not applicable. */
export function itemsSettled(item) {
  const items = item.checklist?.items || []
  return { total: items.length, settled: items.filter((entry) => entry.mark && entry.review?.status !== 'issue').length }
}

/** Who checked it, and that they had a part in it when there was nobody without one. */
function checkedText(verification, nameOf) {
  const { text, note } = verificationText(verification, nameOf)
  return note ? note + ' ' + text : text
}

export function verificationText(verification, nameOf) {
  if (!verification || verification.state === 'none' || verification.state === 'pending') return { kind: 'none', text: t('bench.verify.not_returned') }
  if (verification.state === 'claimed') {
    return {
      kind: 'claimed',
      text: verification.summary
        ? t('bench.verify.claimed_summary', { summary:verification.summary })
        : t('bench.verify.claimed'),
    }
  }
  if (verification.state === 'verified') {
    const checker = verification.by_member_id ? nameOf(verification.by_member_id) : t('bench.verify.independent_checker')
    return {
      kind: 'verified',
      text: verification.summary
        ? t('bench.verify.verified_summary', { checker, summary:verification.summary })
        : t('bench.verify.verified', { checker }),
      ...(verification.took_part ? { note: t('bench.verify.took_part') } : {}),
    }
  }
  return { kind: 'none', text: t('bench.verify.unknown') }
}

export function quotaLevel(percent) {
  if (!Number.isFinite(percent)) return 'unknown'
  if (percent >= 95) return 'critical'
  if (percent >= 80) return 'high'
  return 'normal'
}

// Everything a member is at, its own first. One line each: a member with three things on its hands shows three.
export function memberActivities(member, works, running = []) {
  const id = member.member_id
  const going = (works || []).filter((item) => ['active', 'partial', 'blocked'].includes(item.state))
  const lines = [
    ...going.filter((item) => item.owner_id === id).map((item) => t(item.state === 'blocked' ? 'bench.activity.owned_blocked' : 'bench.activity.owned', { title:item.title })),
    ...running.filter((turn) => turn.member_id === id && turn.title).map((turn) => t('bench.activity.running', { title:turn.title })),
    ...going.filter((item) => item.owner_id !== id && (item.participants || []).some((p) => p.member_id === id)).map((item) => t('bench.activity.joined', { title:item.title })),
  ]
  if (lines.length) return lines
  if (member.state === 'busy') return [t('bench.activity.busy')]
  if (member.state === 'paused') return [t('bench.activity.paused')]
  if (member.state === 'unavailable') return [t('bench.activity.unavailable')]
  return [t('bench.activity.idle')]
}

// One-line progress strip shown directly beneath an origin message in chat.
export function workProgressLine(work, nameOf) {
  if (!work || work.state === 'verified') return null
  const owner = work.owner_id ? t('bench.progress.owner', { name:nameOf(work.owner_id) }) : t('bench.progress.vacant')
  if (work.blocker) {
    return {
      warn: true,
      text: t('bench.progress.blocked', { owner, reason:tr(work.blocker.reason) }),
      roomId: work.room_id || work.source?.space_id || null,
    }
  }
  const helpers = (work.participants || []).map((p) => p.role === 'reviewer' ? t('bench.progress.review_pending', { name:nameOf(p.member_id) }) : t('bench.progress.assisting', { name:nameOf(p.member_id) }))
  const tail = helpers.length ? list(helpers) : (work.progress || t('bench.state.active'))
  return {
    warn: false,
    text: t('bench.progress.plain', { owner, tail }),
    roomId: work.room_id || work.source?.space_id || null,
  }
}

// One-line collaboration & verification credit shown under a delivery bubble.
// Solo work is honestly labelled solo, never dressed up as team collaboration.
export function deliveryCreditLine(credit, nameOf) {
  if (!credit || !credit.author_id) return null
  const author = nameOf(credit.author_id)
  const ver = credit.verification || { state: 'none' }
  const others = (credit.contributors || []).filter((c) => c.member_id && c.member_id !== credit.author_id)
  const verifiedByOther = ver.state === 'verified' && ver.by_member_id && ver.by_member_id !== credit.author_id
  if (credit.solo || (!others.length && !verifiedByOther)) {
    const suffix = ver.state === 'claimed' ? t('bench.credit.claimed_self') : ''
    return { kind: 'solo', text: t('bench.credit.solo', { author, suffix }) }
  }
  if (verifiedByOther) {
    const checker = nameOf(ver.by_member_id)
    const detail = (ver.checked_count ? t('bench.credit.checked_count', { count:ver.checked_count }) : t('bench.credit.independent_check')) + (ver.fixed_count ? t('bench.credit.fixed_count', { count:ver.fixed_count }) : '')
    return { kind: 'verified', text: t('bench.credit.verified', { author, checker, detail }) }
  }
  const helperText = others.length ? t('bench.credit.helpers', { names:list(others.map((c) => nameOf(c.member_id))) }) : ''
  return { kind: 'claimed', text: t('bench.credit.claimed', { author, helpers:helperText }) }
}
