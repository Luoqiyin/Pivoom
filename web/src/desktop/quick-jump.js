// Global Quick Jump modal (Ctrl+K): jump to any space, view, member, action, or filtered message hit.
import { avatar, el } from './dom.js'
import { stripMarkdown } from './markdown.js'
import { buildSnippet } from './nav-state.js'
import { TIME_WINDOWS, filterMessages, parseSearchQuery, rankJumpTargets } from './quick-jump-model.js'
import { memberState, timeText } from './view.js'

export function createQuickJump({
  core,
  has,
  getUi,
  nameOf,
  spaceOf,
  titleOf,
  getDraftIds,
  getSavedCount = () => 0,
  onOpenSpace,
  onOpenView,
  onOpenMessage,
  onOpenDirect,
  onOpenSettings,
  onToggleRail,
  isRail,
}) {
  let root = null
  let opener = null
  let query = ''
  let authorId = ''
  let timeWindow = 'all'
  let hits = []
  let searching = false
  let searchTimer = null
  let searchSeq = 0
  let activeIndex = 0
  let currentEntries = []
  const recentIds = []

  let inputEl = null
  let filtersEl = null
  let listEl = null
  let statusEl = null

  function recordVisit(spaceId) {
    if (!spaceId) return
    const idx = recentIds.indexOf(spaceId)
    if (idx >= 0) recentIds.splice(idx, 1)
    recentIds.unshift(spaceId)
    if (recentIds.length > 20) recentIds.length = 20
  }

  function isOpen() {
    return Boolean(root)
  }

  function peopleList() {
    const ui = getUi()
    return [ui.human, ...ui.roster]
  }

  function effectiveQuery() {
    const parsed = parseSearchQuery(query, peopleList())
    return {
      text: parsed.text,
      authorId: authorId || parsed.authorId,
      inlineAuthorId: parsed.authorId,
    }
  }

  function buildEntries() {
    const ui = getUi()
    const { text, authorId: activeAuthor } = effectiveQuery()
    const filteringMessagesOnly = !text && Boolean(activeAuthor || timeWindow !== 'all')

    const savedCount = getSavedCount()
    const views = [
      { id: 'inbox', title: '待我处理', keywords: 'inbox 审批 批准 问题', meta: '页面', badge: ui.inbox.length },
      ...(has('getWorkbench') ? [{ id: 'workbench', title: '工作台', keywords: 'workbench 进度 额度 谁在做', meta: '页面' }] : []),
      ...(has('listMemories') ? [{ id: 'memory', title: '记忆', keywords: 'memory 记住了 共享', meta: '页面' }] : []),
      ...(savedCount > 0 ? [{ id: 'saved', title: '收藏', keywords: 'saved 稍后看 书签 星标', meta: '页面', badge: savedCount }] : []),
    ]
    const actions = [
      { id: 'newRoom', title: '新建房间', keywords: '开房 创建 房间', meta: '操作' },
      ...(has('connectMember') ? [{ id: 'connect', title: '接入成员', keywords: '平台 连接', meta: '操作' }] : []),
      ...(has('getSettings') ? [{ id: 'settings', title: '打开设置', keywords: 'settings 名字 通知 额度', meta: 'Ctrl+,' }] : []),
      { id: 'rail', title: isRail() ? '展开左栏目录' : '收起左栏为图标条', keywords: '侧边栏 折叠 展开', meta: 'Ctrl+B' },
    ]

    const targets = filteringMessagesOnly ? [] : rankJumpTargets({
      query: text,
      spaces: ui.spaces,
      roster: ui.roster.map((m) => ({ ...m, stateLabel: m.state ? memberState(m) : '' })),
      views,
      actions,
      recentIds,
      draftIds: getDraftIds(),
      currentSpace: ui.space,
      currentView: ui.view,
    })

    const rawMessages = text
      ? hits
      : (filteringMessagesOnly ? [...ui.messages].reverse() : [])
    const filteredMsgs = filterMessages(rawMessages, { authorId: activeAuthor, timeWindow }).slice(0, 12)
    const msgEntries = filteredMsgs.map((message) => {
      const space = spaceOf(message.space_id)
      const direct = space?.kind === 'direct'
      const where = direct
        ? (message.author_id === ui.human.member_id ? `${ui.human.display_name} · 和 ${space.title} 私聊` : `和 ${space.title} 私聊`)
        : `${nameOf(message.author_id)} · ${titleOf(space)}`
      return {
        id: `msg:${message.message_id}`,
        group: 'messages',
        kind: 'message',
        message,
        where,
        time: timeText(message.created_at),
        snippet: buildSnippet(stripMarkdown(message.body), text || ''),
      }
    })

    const grouped = [
      ...targets.filter((t) => t.group === 'spaces').slice(0, text ? 8 : 6),
      ...targets.filter((t) => t.group === 'members').slice(0, text ? 6 : 4),
      ...msgEntries,
      ...targets.filter((t) => t.group === 'actions').slice(0, 4),
    ]
    return grouped
  }

  function runSearch() {
    clearTimeout(searchTimer)
    const { text } = effectiveQuery()
    if (!has('search') || text.length < 1) {
      hits = []
      searching = false
      renderList()
      return
    }
    searching = true
    const mySeq = ++searchSeq
    renderStatus()
    searchTimer = setTimeout(async () => {
      const result = await core.search({ q: text })
      if (mySeq !== searchSeq || !root) return
      searching = false
      hits = result?.ok ? (result.data.messages || []) : []
      renderList()
    }, 150)
  }

  function execute(entry) {
    if (!entry) return
    close(false)
    if (entry.kind === 'space') return onOpenSpace(entry.spaceId)
    if (entry.kind === 'view') return onOpenView(entry.viewId)
    if (entry.kind === 'member') return onOpenDirect(entry.memberId)
    if (entry.kind === 'message') return onOpenMessage(entry.message.space_id, entry.message.message_id)
    if (entry.kind === 'action') {
      if (entry.actionId === 'newRoom') return onOpenView('newRoom')
      if (entry.actionId === 'connect') return onOpenView('connect')
      if (entry.actionId === 'settings') return onOpenSettings()
      if (entry.actionId === 'rail') return onToggleRail()
    }
  }

  function renderFilters() {
    if (!filtersEl) return
    const ui = getUi()
    const people = peopleList()
    const { inlineAuthorId } = effectiveQuery()
    const activeAuthor = authorId || inlineAuthorId
    const hasActive = Boolean(activeAuthor || timeWindow !== 'all')

    const authorSelect = el('select', {
      className: 'desk-qj__select',
      'aria-label': '按发言人筛选',
      onchange: (event) => {
        authorId = event.target.value
        activeIndex = 0
        renderFilters()
        renderList()
        inputEl?.focus({ preventScroll: true })
      },
    },
      el('option', { value: '' }, '全部发言人'),
      ...people.map((person) => el('option', { value: person.member_id, selected: activeAuthor === person.member_id }, person.member_id === ui.human.member_id ? `${person.display_name}（我）` : person.display_name)))
    authorSelect.value = activeAuthor

    const timePills = TIME_WINDOWS.map((win) => el('button', {
      type: 'button',
      className: 'desk-qj__pill' + (timeWindow === win.id ? ' is-on' : ''),
      'aria-pressed': String(timeWindow === win.id),
      onclick: () => {
        timeWindow = win.id
        activeIndex = 0
        renderFilters()
        renderList()
        inputEl?.focus({ preventScroll: true })
      },
    }, win.label))

    filtersEl.replaceChildren(...[
      authorSelect,
      el('div', { className: 'desk-qj__pills', role: 'group', 'aria-label': '按时间筛选' }, timePills),
      hasActive ? el('button', {
        type: 'button',
        className: 'desk-link desk-qj__reset',
        onclick: () => {
          authorId = ''
          timeWindow = 'all'
          if (inlineAuthorId) {
            query = parseSearchQuery(query, people).text
            if (inputEl) inputEl.value = query
          }
          activeIndex = 0
          renderFilters()
          runSearch()
          renderList()
          inputEl?.focus({ preventScroll: true })
        },
      }, '清空筛选') : null,
    ].filter(Boolean))
  }

  function renderStatus() {
    if (!statusEl) return
    const { text, authorId: activeAuthor } = effectiveQuery()
    if (searching) {
      statusEl.textContent = '正在搜说过的话…'
      return
    }
    if (!text && !activeAuthor && timeWindow === 'all') {
      statusEl.textContent = '↑↓ 选择 · Enter 跳转 · Esc 关闭'
      return
    }
    const msgCount = currentEntries.filter((e) => e.kind === 'message').length
    const total = currentEntries.length
    statusEl.textContent = total
      ? `找到 ${total} 项${msgCount ? `（含 ${msgCount} 条消息）` : ''} · Enter 跳转`
      : '没有找到匹配项，试试换个词或放宽筛选'
  }

  function setActive(index) {
    if (!currentEntries.length) {
      activeIndex = -1
      return
    }
    activeIndex = (index + currentEntries.length) % currentEntries.length
    const rows = [...listEl.querySelectorAll('.desk-qj__item')]
    rows.forEach((node, i) => {
      const on = i === activeIndex
      node.classList.toggle('is-active', on)
      node.setAttribute('aria-selected', String(on))
      if (on) {
        inputEl?.setAttribute('aria-activedescendant', node.id)
        node.scrollIntoView({ block: 'nearest' })
      }
    })
  }

  function renderList() {
    if (!listEl) return
    currentEntries = buildEntries()
    if (activeIndex >= currentEntries.length) activeIndex = Math.max(0, currentEntries.length - 1)
    if (activeIndex < 0 && currentEntries.length) activeIndex = 0

    if (!currentEntries.length) {
      listEl.replaceChildren(el('p', { className: 'desk-qj__empty' }, searching ? '正在搜索…' : '没有匹配的空间、成员或消息。'))
      inputEl?.removeAttribute('aria-activedescendant')
      renderStatus()
      return
    }

    const GROUP_LABEL = {
      spaces: '空间与页面',
      members: '成员',
      messages: '说过的话',
      actions: '快捷操作',
    }
    const nodes = []
    let lastGroup = null
    currentEntries.forEach((entry, idx) => {
      if (entry.group !== lastGroup) {
        lastGroup = entry.group
        nodes.push(el('div', { className: 'desk-qj__group', role: 'presentation' }, GROUP_LABEL[entry.group] || ''))
      }
      const on = idx === activeIndex
      if (entry.kind === 'message') {
        const { before, match, after } = entry.snippet
        nodes.push(el('button', {
          type: 'button',
          id: `qj-opt-${idx}`,
          role: 'option',
          'aria-selected': String(on),
          className: 'desk-qj__item desk-qj__item--msg' + (on ? ' is-active' : ''),
          onmousemove: () => { if (activeIndex !== idx) setActive(idx) },
          onclick: () => execute(entry),
        },
          el('span', { className: 'desk-qj__msg-head' },
            el('span', { className: 'desk-qj__where' }, entry.where),
            el('span', { className: 'desk-qj__time' }, entry.time)),
          el('span', { className: 'desk-qj__snippet' },
            before,
            match ? el('mark', { className: 'desk-hit__mark' }, match) : null,
            after)))
        return
      }
      const space = entry.kind === 'space' ? spaceOf(entry.spaceId) : null
      const lead = entry.kind === 'member'
        ? avatar(entry.member)
        : space?.kind === 'direct'
          ? avatar({ member_id: space.member_ids?.[0] || space.space_id, display_name: space.title })
          : el('span', { className: 'desk-qj__mark', 'aria-hidden': 'true' },
            entry.kind === 'space' ? '#' : entry.kind === 'view' ? (entry.viewId === 'memory' ? '※' : entry.viewId === 'saved' ? '★' : entry.viewId === 'workbench' ? '⊞' : '!') : '›')
      nodes.push(el('button', {
        type: 'button',
        id: `qj-opt-${idx}`,
        role: 'option',
        'aria-selected': String(on),
        className: 'desk-qj__item' + (on ? ' is-active' : ''),
        onmousemove: () => { if (activeIndex !== idx) setActive(idx) },
        onclick: () => execute(entry),
      },
        lead,
        el('span', { className: 'desk-qj__main' },
          el('span', { className: 'desk-qj__title' }, entry.title),
          entry.summary ? el('span', { className: 'desk-qj__sub' }, entry.summary) : null),
        entry.meta ? el('span', { className: 'desk-qj__meta' }, entry.meta) : null,
        entry.badge ? el('span', { className: 'desk-badge' }, entry.badge) : null))
    })

    listEl.replaceChildren(...nodes)
    if (currentEntries.length) inputEl?.setAttribute('aria-activedescendant', `qj-opt-${activeIndex}`)
    renderStatus()
  }

  function onKeyDown(event) {
    if (event.isComposing || event.keyCode === 229) return
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      close(true)
      return
    }
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      setActive(activeIndex + 1)
      return
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault()
      setActive(activeIndex - 1)
      return
    }
    if (event.key === 'Enter') {
      event.preventDefault()
      if (currentEntries[activeIndex]) execute(currentEntries[activeIndex])
    }
  }

  function open(fromEl = document.activeElement) {
    if (root) {
      inputEl?.focus({ preventScroll: true })
      inputEl?.select()
      return
    }
    opener = fromEl
    query = ''
    authorId = ''
    timeWindow = 'all'
    hits = []
    searching = false
    activeIndex = 0

    inputEl = el('input', {
      type: 'search',
      className: 'desk-qj__input',
      placeholder: '去房间、私聊、页面，或搜说过的话（支持 @成员名）',
      'aria-label': '快跳搜索',
      role: 'combobox',
      'aria-expanded': 'true',
      'aria-controls': 'qj-list',
      oninput: (event) => {
        query = event.target.value
        activeIndex = 0
        renderFilters()
        renderList()
        runSearch()
      },
    })
    filtersEl = el('div', { className: 'desk-qj__filters' })
    listEl = el('div', { className: 'desk-qj__list', id: 'qj-list', role: 'listbox', 'aria-label': '快跳结果' })
    statusEl = el('div', { className: 'desk-qj__foot', role: 'status' })

    const box = el('section', {
      className: 'desk-qj',
      role: 'dialog',
      'aria-modal': 'true',
      'aria-label': '快跳',
      onkeydown: onKeyDown,
    },
      el('div', { className: 'desk-qj__head' },
        inputEl,
        el('kbd', { className: 'desk-qj__kbd' }, 'Esc')),
      filtersEl,
      listEl,
      statusEl)

    root = el('div', {
      className: 'desk-qj-veil',
      onmousedown: (event) => { if (event.target === root) close(true) },
    }, box)

    document.body.append(root)
    renderFilters()
    renderList()
    inputEl.focus({ preventScroll: true })
  }

  function close(restoreFocus = true) {
    if (!root) return false
    clearTimeout(searchTimer)
    searchSeq += 1
    root.remove()
    root = null
    inputEl = filtersEl = listEl = statusEl = null
    if (restoreFocus && opener?.isConnected) opener.focus({ preventScroll: true })
    opener = null
    return true
  }

  return { open, close, isOpen, recordVisit }
}
