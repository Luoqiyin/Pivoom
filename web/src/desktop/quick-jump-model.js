// Pure matching, filtering, and ranking logic for Quick Jump (Ctrl+K) and message search filters.
// Zero DOM dependencies so Node tests can verify every rule directly.

export const TIME_WINDOWS = [
  { id: 'all', label: '全部时间' },
  { id: 'today', label: '今天' },
  { id: '7d', label: '近 7 天' },
  { id: '30d', label: '近 30 天' },
]

function norm(value) {
  return String(value || '').trim().toLowerCase()
}

export function parseSearchQuery(raw, people = []) {
  const input = String(raw || '').trim()
  if (!input) return { text: '', authorId: '' }
  const match = input.match(/(?:^|\s)(?:@|from:|作者[:：])([^\s@]{1,24})(?=\s|$)/i)
  if (!match) return { text: input, authorId: '' }
  const needle = norm(match[1])
  const person = people.find((p) => norm(p.display_name) === needle)
    || people.find((p) => norm(p.display_name).startsWith(needle))
  if (!person) return { text: input, authorId: '' }
  const rest = (input.slice(0, match.index) + ' ' + input.slice(match.index + match[0].length)).replace(/\s+/g, ' ').trim()
  return { text: rest, authorId: person.member_id }
}

export function matchesTimeWindow(iso, windowId = 'all', now = Date.now()) {
  if (!windowId || windowId === 'all') return true
  const ms = Date.parse(iso)
  if (Number.isNaN(ms)) return false
  if (windowId === 'today') {
    const start = new Date(now)
    start.setHours(0, 0, 0, 0)
    return ms >= start.getTime() && ms <= now + 60_000
  }
  const days = windowId === '7d' ? 7 : windowId === '30d' ? 30 : 0
  if (!days) return true
  return now - ms <= days * 86_400_000 && ms <= now + 60_000
}

export function filterMessages(messages = [], { authorId = '', timeWindow = 'all', now = Date.now() } = {}) {
  return messages.filter((message) => {
    if (authorId && message.author_id !== authorId) return false
    if (timeWindow && timeWindow !== 'all' && !matchesTimeWindow(message.created_at, timeWindow, now)) return false
    return true
  })
}

function matchScore(needle, primary, secondary = '') {
  if (!needle) return 1
  const a = norm(primary)
  const b = norm(secondary)
  if (a === needle) return 100
  if (a.startsWith(needle)) return 80
  if (a.includes(needle)) return 60
  if (b && b.includes(needle)) return 35
  return 0
}

export function spaceMetaLabel(space, { draft = false } = {}) {
  const parts = []
  if (space.kind === 'lobby') parts.push('大厅')
  else if (space.kind === 'direct') parts.push('私聊')
  else if (space.state === 'archived') parts.push('已归档')
  else if (space.visibility === 'members') parts.push('仅成员')
  else parts.push('房间')
  if (space.pinned) parts.push('置顶')
  if (draft) parts.push('草稿')
  if (space.unread > 0) parts.push(`${space.unread} 条未读`)
  else if (!space.quiet && space.activity) parts.push('有新动静')
  return parts.join(' · ')
}

export function rankJumpTargets({
  query = '',
  spaces = [],
  roster = [],
  views = [],
  actions = [],
  recentIds = [],
  draftIds = new Set(),
  currentSpace = '',
  currentView = 'space',
} = {}) {
  const needle = norm(query)
  const recentRank = new Map(recentIds.map((id, index) => [id, Math.max(1, 20 - index)]))
  const items = []

  for (const space of spaces) {
    const title = space.kind === 'lobby' ? '大厅' : (space.title || '')
    const secondary = [space.summary || '', space.kind === 'direct' ? '私聊' : '', space.state === 'archived' ? '已归档' : ''].join(' ')
    const base = matchScore(needle, title, secondary)
    if (!base) continue
    const isDraft = draftIds instanceof Set ? draftIds.has(space.space_id) : Boolean(draftIds?.[space.space_id])
    const current = currentView === 'space' && currentSpace === space.space_id
    let boost = 0
    if (!needle) {
      if (space.unread > 0) boost += 30
      if (isDraft) boost += 25
      if (recentRank.has(space.space_id)) boost += recentRank.get(space.space_id)
      if (space.pinned) boost += 10
      if (space.kind === 'lobby') boost += 8
      if (space.state === 'archived') boost -= 15
      if (current) boost -= 4
    } else {
      if (space.pinned) boost += 4
      if (space.unread > 0) boost += 3
      if (space.state === 'archived') boost -= 6
    }
    items.push({
      id: `space:${space.space_id}`,
      group: 'spaces',
      kind: 'space',
      spaceId: space.space_id,
      title,
      meta: spaceMetaLabel(space, { draft: isDraft }),
      summary: space.summary || '',
      badge: space.unread > 0 ? String(space.unread) : '',
      draft: isDraft,
      current,
      score: base + boost,
    })
  }

  for (const view of views) {
    const base = matchScore(needle, view.title, view.keywords || '')
    if (!base) continue
    items.push({
      id: `view:${view.id}`,
      group: 'spaces',
      kind: 'view',
      viewId: view.id,
      title: view.title,
      meta: view.meta || '页面',
      badge: view.badge ? String(view.badge) : '',
      current: currentView === view.id,
      score: base + (needle ? 2 : (view.badge ? 26 : 12)),
    })
  }

  for (const member of roster) {
    const secondary = [member.platform || '', member.default_name || '', '私聊 成员'].join(' ')
    const base = matchScore(needle, member.display_name, secondary)
    if (!base) continue
    items.push({
      id: `member:${member.member_id}`,
      group: 'members',
      kind: 'member',
      memberId: member.member_id,
      member,
      title: member.display_name,
      meta: [member.platform || '', member.stateLabel || '', '进入私聊'].filter(Boolean).join(' · '),
      score: base + (needle ? 0 : 5),
    })
  }

  for (const action of actions) {
    const base = matchScore(needle, action.title, action.keywords || '')
    if (!base) continue
    items.push({
      id: `action:${action.id}`,
      group: 'actions',
      kind: 'action',
      actionId: action.id,
      title: action.title,
      meta: action.meta || '快捷操作',
      score: base + (needle ? -2 : 2),
    })
  }

  items.sort((a, b) => b.score - a.score || a.title.localeCompare(b.title, 'zh-CN'))
  return items
}
