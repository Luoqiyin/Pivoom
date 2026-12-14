// Pure data-shaping helpers for the Workbench view (N10 five-question summaries, digest filtering, quota severity).

export const WORK_STATE = {
  active: { label: '进行中', kind: 'active' },
  blocked: { label: '卡住了', kind: 'warn' },
  claimed: { label: '声称完成', kind: 'neutral' },
  verified: { label: '已核验', kind: 'ok' },
}

export const DIGEST_KIND = {
  verified: { label: '已核验', kind: 'ok' },
  claimed: { label: '声称完成', kind: 'neutral' },
  blocked: { label: '卡住了', kind: 'warn' },
  room_opened: { label: '开了房间', kind: 'active' },
  member_problem: { label: '成员异常', kind: 'danger' },
  member_recovered: { label: '已恢复', kind: 'ok' },
}

export const ROLE_LABEL = {
  owner: '主责',
  assist: '协助',
  reviewer: '核对',
  waiting: '等回复',
}

export const AVAILABILITY_LABEL = {
  ready: '可打开',
  pending: '待查',
  unavailable: '不可用',
}

export function filterDigest(events, windowKey = 'overnight') {
  const list = Array.isArray(events) ? events : []
  if (windowKey === 'all') return list
  if (windowKey === 'day') return list.filter((entry) => entry.window === 'overnight' || entry.window === 'day')
  return list.filter((entry) => entry.window === 'overnight')
}

export function workCounts(works) {
  const list = Array.isArray(works) ? works : []
  let active = 0
  let blocked = 0
  let done = 0
  for (const item of list) {
    if (item.state === 'blocked') blocked += 1
    else if (item.state === 'claimed' || item.state === 'verified') done += 1
    else active += 1
  }
  return { all: list.length, active, blocked, done }
}

export function filterWorks(works, filterKey = 'all') {
  const list = Array.isArray(works) ? works : []
  if (filterKey === 'active') return list.filter((item) => item.state === 'active')
  if (filterKey === 'blocked') return list.filter((item) => item.state === 'blocked')
  if (filterKey === 'done') return list.filter((item) => item.state === 'claimed' || item.state === 'verified')
  return list
}

export function verificationText(verification, nameOf) {
  if (!verification || verification.state === 'none') return { kind: 'none', text: '尚未交回' }
  if (verification.state === 'claimed') {
    return {
      kind: 'claimed',
      text: verification.summary
        ? `声称完成（尚未由他人核验）：${verification.summary}`
        : '声称完成（尚未由非执行成员或你核验）',
    }
  }
  if (verification.state === 'verified') {
    const checker = verification.by_member_id ? nameOf(verification.by_member_id) : '独立核对者'
    return {
      kind: 'verified',
      text: verification.summary
        ? `已由 ${checker} 核验：${verification.summary}`
        : `已由 ${checker} 核验`,
    }
  }
  return { kind: 'none', text: '核验状态不明' }
}

export function quotaLevel(percent) {
  if (!Number.isFinite(percent)) return 'unknown'
  if (percent >= 95) return 'critical'
  if (percent >= 80) return 'high'
  return 'normal'
}

export function summarizeMemberActivity(member, works, activityMap = {}) {
  const explicit = activityMap?.[member.member_id]
  if (explicit?.title) return explicit.title
  const owned = (works || []).find((item) => item.owner_id === member.member_id && (item.state === 'active' || item.state === 'blocked'))
  if (owned) return owned.state === 'blocked' ? `主责（卡住）：${owned.title}` : `主责：${owned.title}`
  const joined = (works || []).find((item) => (item.participants || []).some((p) => p.member_id === member.member_id) && item.state === 'active')
  if (joined) return `参与：${joined.title}`
  if (member.state === 'busy') return '正在处理消息'
  if (member.state === 'paused') return '已叫停，等你恢复'
  if (member.state === 'unavailable') return '当前连不上'
  return '当前空闲'
}

export function inboxSummary(items) {
  const list = Array.isArray(items) ? items : []
  let approvals = 0
  let decisions = 0
  let problems = 0
  for (const item of list) {
    if (item.kind === 'approval' || item.kind === 'session_access') approvals += 1
    else if (item.kind === 'question' || item.kind === 'decision') decisions += 1
    else problems += 1
  }
  const parts = []
  if (approvals) parts.push(`${approvals} 项等你批准或点头`)
  if (decisions) parts.push(`${decisions} 项等你决定`)
  if (problems) parts.push(`${problems} 项异常提醒`)
  return { total: list.length, approvals, decisions, problems, text: parts.join(' · ') }
}

// One-line progress strip shown directly beneath an origin message in chat.
export function workProgressLine(work, nameOf) {
  if (!work || work.state === 'verified') return null
  const owner = work.owner_id ? `${nameOf(work.owner_id)} 主责` : '暂无主责（待认领）'
  if (work.blocker) {
    return {
      warn: true,
      text: `${owner} · 卡在：${work.blocker.reason}`,
      roomId: work.room_id || work.source?.space_id || null,
    }
  }
  const helpers = (work.participants || []).map((p) => `${nameOf(p.member_id)}${p.role === 'reviewer' ? '待核对' : '协助中'}`)
  const tail = helpers.length ? helpers.join('、') : (work.progress || '进行中')
  return {
    warn: false,
    text: `${owner} · ${tail}`,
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
    const suffix = ver.state === 'claimed' ? ' · 声称完成（仅自查）' : ''
    return { kind: 'solo', text: `${author} 独立完成${suffix}` }
  }
  if (verifiedByOther) {
    const checker = nameOf(ver.by_member_id)
    const detail = [
      ver.checked_count ? `核对 ${ver.checked_count} 项` : '独立核对',
      ver.fixed_count ? `（补正 ${ver.fixed_count} 处）` : '',
    ].join('')
    return { kind: 'verified', text: `${author} 起草 · ${checker} ${detail} · 已核验` }
  }
  const helperText = others.length ? ` · ${others.map((c) => nameOf(c.member_id)).join('、')} 协助` : ''
  return { kind: 'claimed', text: `${author} 起草${helperText} · 声称完成（待他人核验）` }
}
