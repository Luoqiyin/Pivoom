// Global Quick Jump modal (Ctrl+K): jump to any space, view, member, action, or filtered message hit.
import { avatar, el } from './dom.ts'
import * as motion from './motion.ts'
import { stripMarkdown } from './markdown.js'
import { buildSnippet } from './nav-state.ts'
import { TIME_WINDOWS, filterMessages, parseSearchQuery, rankJumpTargets } from './quick-jump-model.js'
import { directPeerMember, memberState, timeText } from './view.js'
import { t } from '../i18n/index.ts'

/**
 * @param {{ core: import('../../../shared/index.mts').DesktopCore, has: (name: string) => boolean, getUi: () => object, nameOf: (id: string) => string,
 *   spaceOf: (id?: string) => import('../../../shared/index.mts').Space | undefined, titleOf: (space: import('../../../shared/index.mts').Space | null | undefined) => string,
 *   getDraftIds: () => Set<string>, getSavedCount?: () => number, onOpenSpace: (id: string) => void, onOpenView: (view: string) => void,
 *   onOpenMessage: (spaceId: string, messageId: string) => void, onOpenDirect: (memberId: string) => void, onOpenSettings: () => void,
 *   onToggleRail: () => void, isRail: () => boolean, findSettings?: (query: string) => { id: string, title: string, meta: string }[], onOpenSetting?: (id: string) => void }} options
 */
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
  findSettings = () => [],
  onOpenSetting = () => {},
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
      { id: 'inbox', title: t('jump.view.inbox'), keywords: t('jump.keywords.inbox'), meta: t('jump.meta.page'), badge: ui.inbox.length },
      ...(has('getWorkbench') ? [{ id: 'workbench', title: t('jump.view.workbench'), keywords: t('jump.keywords.workbench'), meta: t('jump.meta.page') }] : []),
      ...(has('browser') ? [{ id: 'browser', title: t('jump.view.browser'), keywords: t('jump.keywords.browser'), meta: t('jump.meta.page') }] : []),
      ...(has('listMemories') ? [{ id: 'memory', title: t('jump.view.memory'), keywords: t('jump.keywords.memory'), meta: t('jump.meta.page') }] : []),
      ...(savedCount > 0 ? [{ id: 'saved', title: t('jump.view.saved'), keywords: t('jump.keywords.saved'), meta: t('jump.meta.page'), badge: savedCount }] : []),
    ]
    const actions = [
      { id: 'newRoom', title: t('jump.view.new_room'), keywords: t('jump.keywords.new_room'), meta: t('jump.meta.action') },
      ...(has('getWorkbench') && ui.roster.length ? [{ id: 'newProject', title: t('bench.new.title'), keywords: t('jump.keywords.new_project'), meta: t('jump.meta.action') }] : []),
      ...(has('connectMember') ? [{ id: 'connect', title: t('jump.view.connect'), keywords: t('jump.keywords.connect'), meta: t('jump.meta.action') }] : []),
      ...(has('getSettings') ? [{ id: 'settings', title: t('jump.view.settings'), keywords: t('jump.keywords.settings'), meta: 'Ctrl+,' }] : []),
      { id: 'rail', title: isRail() ? t('jump.view.expand_rail') : t('jump.view.collapse_rail'), keywords: t('jump.keywords.rail'), meta: 'Ctrl+B' },
    ]

    const targets = filteringMessagesOnly ? [] : rankJumpTargets({
      query: text,
      spaces: ui.spaces,
      roster: ui.roster.map((m) => ({ ...m, stateLabel: m.state ? memberState({ ...m, closed_here: false }) : '' })),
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
        ? (message.author_id === ui.human.member_id ? t('jump.direct.mine', { member:ui.human.display_name, space:space.title }) : t('jump.direct.other', { space:space.title }))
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

    // Settings found by what people call them; opening one goes straight to it on the settings page.
    const settingEntries = text && !filteringMessagesOnly ? findSettings(text).slice(0, 5).map((found) => ({ id: 'setting:' + found.id, group: 'settings', kind: 'setting', settingId: found.id, title: found.title, meta: found.meta })) : []
    const grouped = [
      ...targets.filter((t) => t.group === 'spaces').slice(0, text ? 8 : 6),
      ...targets.filter((t) => t.group === 'members').slice(0, text ? 6 : 4),
      ...msgEntries,
      ...settingEntries,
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
    if (entry.kind === 'setting') return onOpenSetting(entry.settingId)
    if (entry.kind === 'action') {
      if (entry.actionId === 'newRoom') return onOpenView('newRoom')
      if (entry.actionId === 'newProject') return onOpenView('newProject')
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
      'aria-label': t('jump.filter.author'),
      onchange: (event) => {
        authorId = event.target.value
        activeIndex = 0
        renderFilters()
        renderList()
        inputEl?.focus({ preventScroll: true })
      },
    },
      el('option', { value: '' }, t('jump.filter.all_authors')),
      ...people.map((person) => el('option', { value: person.member_id, selected: activeAuthor === person.member_id }, person.member_id === ui.human.member_id ? t('jump.filter.me', { name:person.display_name }) : person.display_name)))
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
      el('div', { className: 'desk-qj__pills', role: 'group', 'aria-label': t('jump.filter.time') }, timePills),
      hasActive ? el('button', {
        type: 'button',
        className: 'desk-act desk-qj__reset',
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
      }, t('jump.filter.clear')) : null,
    ].filter(Boolean))
  }

  function renderStatus() {
    if (!statusEl) return
    const { text, authorId: activeAuthor } = effectiveQuery()
    if (searching) {
      statusEl.textContent = t('jump.status.searching')
      return
    }
    if (!text && !activeAuthor && timeWindow === 'all') {
      statusEl.textContent = t('jump.status.hint')
      return
    }
    const msgCount = currentEntries.filter((e) => e.kind === 'message').length
    const total = currentEntries.length
    statusEl.textContent = total
      ? msgCount ? t('jump.status.found_messages', { total, msgCount }) : t('jump.status.found', { total })
      : t('jump.status.no_match')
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
      listEl.replaceChildren(el('p', { className: 'desk-qj__empty' }, searching ? t('jump.empty.searching') : t('jump.empty.none')))
      inputEl?.removeAttribute('aria-activedescendant')
      renderStatus()
      return
    }

    const GROUP_LABEL = {
      spaces: t('jump.group.spaces'),
      members: t('jump.group.members'),
      messages: t('jump.group.messages'),
      settings: t('jump.group.settings'),
      actions: t('jump.group.actions'),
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
          ? avatar(directPeerMember(space, (id) => getUi().roster?.find((m) => m.member_id === id)))
          : el('span', { className: 'desk-qj__mark', 'aria-hidden': 'true' },
            entry.kind === 'space' ? '#' : entry.kind === 'view' ? (entry.viewId === 'memory' ? '※' : entry.viewId === 'saved' ? '★' : entry.viewId === 'workbench' ? '⊞' : entry.viewId === 'browser' ? '⊕' : '!') : '›')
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
      placeholder: t('jump.placeholder'),
      'aria-label': t('jump.aria.search'),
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
    listEl = el('div', { className: 'desk-qj__list', id: 'qj-list', role: 'listbox', 'aria-label': t('jump.aria.results') })
    statusEl = el('div', { className: 'desk-qj__foot', role: 'status' })

    const box = el('section', {
      className: 'desk-qj',
      role: 'dialog',
      'aria-modal': 'true',
      'aria-label': t('jump.aria.jump'),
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
    motion.to('quickjump-veil', root, {}, { from: { o: 0 }, spring: 'snap' })
    motion.to('quickjump', box, {}, { from: { y: -8, s: 0.96, o: 0 }, spring: 'snap' })
    renderFilters()
    renderList()
    inputEl.focus({ preventScroll: true })
  }

  function close(restoreFocus = true) {
    if (!root) return false
    clearTimeout(searchTimer)
    searchSeq += 1
    motion.stop('quickjump')
    motion.stop('quickjump-veil')
    root.remove()
    root = null
    inputEl = filtersEl = listEl = statusEl = null
    if (restoreFocus && opener?.isConnected) opener.focus({ preventScroll: true })
    opener = null
    return true
  }

  return { open, close, isOpen, recordVisit }
}
