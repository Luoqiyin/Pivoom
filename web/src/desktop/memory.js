// What the members remember: looked up, put right, taken back. Work is shared by all of them; the rest is each one's own.
// Sharing something more widely and forgetting it for good are only asked for here; the shell has them confirmed.
import { generateClientRequestId } from '../draft-store.js'
import { has, memberOf, nameOf, openMessage, openSettings, openView, render, say, spaceOf, titleOf, ui } from './app.ts'
import { avatar, button, el } from './dom.ts'
import { icon, iconButton } from './icons.ts'
import { infoTip } from './tips.ts'
import { MOTION } from './motion-tokens.ts'
import { MEMORY_STATES, buildMemoryShareInput, errorText, isShareOverrideRequired, memoryText, timeText } from './view.js'
import { t } from '../i18n/index.ts'

const core = window.desktop.core
const SIGN = { source: 'quote', past: 'chevronRight', correct: 'pencil', withdraw: 'undo', share: 'people', forget: 'trash' }
const LIMIT = 100
let look = { who: '', state: 'active', q: '' }
let list = { key: null, items: null, error: '', seen: '' }
let disputedCount = { who: null, count: 0 }
let socialPresence = new Map()
let editing = null // { id, text, act: 'correct' | 'share' }
let past = null // { id, versions }
let flash = null // { id, at }
let pendingScroll = null
let busy = false
let timer = null

const keyOf = () => JSON.stringify(look)

async function read() {
  const key = keyOf()
  const scopeParams = look.who ? { member_id: look.who, scope: 'social' } : { scope: 'work' }
  const [result, conflicts] = await Promise.all([
    core.listMemories({ ...scopeParams, state: look.state, ...(look.q ? { q: look.q } : {}), limit: LIMIT }),
    look.state === 'disputed' && !look.q
      ? null
      : core.listMemories({ ...scopeParams, state: 'disputed', limit: LIMIT }),
  ])
  if (key !== keyOf()) return
  const nextCount = conflicts
    ? (conflicts.ok ? conflicts.data.items.length : disputedCount.count)
    : (result.ok ? result.data.items.length : disputedCount.count)
  const countChanged = disputedCount.who !== look.who || disputedCount.count !== nextCount
  disputedCount = { who: look.who, count: nextCount }
  const seen = JSON.stringify(result)
  if (list.key === key && list.seen === seen && !countChanged) {
    scrollHighlighted()
    return
  }
  list = { key, seen, items: result.ok ? result.data.items : list.key === key ? list.items : null, error: result.ok ? '' : errorText(result.error) }
  render()
  scrollHighlighted()
}

function scrollHighlighted() {
  if (!pendingScroll) return
  const id = pendingScroll
  const node = document.querySelector(`[data-memory-id="${CSS.escape(id)}"]`)
  if (!node) return
  pendingScroll = null
  node.scrollIntoView({ block: 'center' })
}

async function readSocialPresence() {
  const roster = ui.roster || []
  if (!roster.length) {
    if (socialPresence.size) { socialPresence = new Map(); render() }
    return
  }
  const results = await Promise.all(roster.map(async (who) => {
    const res = await core.listMemories({ member_id: who.member_id, scope: 'social', state: 'all', limit: 1 })
    return [who.member_id, Boolean(res?.ok && res.data?.items?.length > 0)]
  }))
  const next = new Map(results)
  const changed = next.size !== socialPresence.size || [...next].some(([id, hasOne]) => socialPresence.get(id) !== hasOne)
  socialPresence = next
  if (look.who && !socialPresence.get(look.who)) {
    look = { ...look, who: '', state: 'active' }
    read()
    return
  }
  if (changed) render()
}

const change = (next) => { look = { ...look, ...next }; editing = past = null; render(); read() }

export function focusMemory(item) {
  if (!item) return
  look = { who: item.scope === 'social' ? item.member_id : '', state: item.state || 'active', q: '' }
  editing = past = null
  flash = { id: item.id, at: performance.now() }
  pendingScroll = item.id
  if (ui.view === 'memory') { render(); read() }
  else openView('memory')
}

async function act(name, item, extra = {}) {
  if (busy) return
  busy = true
  render()
  const input = { id: item.id, revision: item.revision, client_request_id: generateClientRequestId(), ...(item.scope === 'social' ? { member_id: item.member_id } : {}), ...extra }
  const result = await core[name](input)
  busy = false
  if (result.ok) {
    editing = past = null
    const who = nameOf(item.member_id)
    say({
      correct: t('keep.memory.corrected'),
      outdated: t('keep.memory.outdated_done'),
      withdraw: t('keep.memory.withdrawn_done', { name:who }),
      share: t('keep.memory.shared_done'),
      forget: t('keep.memory.forgotten'),
    }[extra.action])
  } else if (result.error !== 'cancelled') say(errorText(result.error))
  render()
  read()
}

function editor(item) {
  const share = editing.act === 'share'
  const override = share && isShareOverrideRequired(item)
  const send = () => {
    const text = editing.text.trim()
    if (!text) return
    if (share) {
      // Sharing (including override:true on previously private/withdrawn items) must ONLY go through trusted shareMemory IPC.
      const { ipc, extra } = buildMemoryShareInput(item, text)
      act(ipc, item, extra)
      return
    }
    act('changeMemory', item, { action: editing.act, text })
  }
  const hint = share
    ? (override
      ? t('keep.memory.hint_override')
      : t('keep.memory.hint_share'))
    : item.state === 'disputed'
      ? t('keep.memory.hint_disputed')
      : item.state === 'outdated'
        ? t('keep.memory.hint_outdated')
        : t('keep.memory.hint_edit')
  const field = el('textarea', {
    className: 'desk-field',
    rows: 2,
    maxLength: 500,
    value: editing.text,
    'aria-label': t(share ? 'keep.memory.label_share' : 'keep.memory.label_edit'),
    data: { key: 'mem-text' },
    oninput: (event) => { editing.text = event.target.value },
    onkeydown: (event) => {
      if (event.isComposing || event.keyCode === 229) return
      if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) { event.preventDefault(); send() }
    },
  })
  return el('div', { className: 'desk-memory__edit' },
    field,
    el('p', { className: 'desk-note' }, hint),
    el('div', { className: 'desk-row desk-memory__edit-acts' },
      button(t(share ? 'keep.memory.share_all' : item.state === 'outdated' ? 'keep.memory.save_active' : 'keep.memory.save'), send, 'btn-primary', { disabled: busy, data: { key: 'mem-save' } }),
      !share && item.state === 'active'
        ? button(t('keep.memory.mark_outdated'), () => act('changeMemory', item, { action: 'outdated' }), 'btn-secondary', { disabled: busy, data: { key: 'mem-outdated' } })
        : null,
      button(t('keep.memory.cancel'), () => { editing = null; render() }, 'desk-act', { data: { key: 'mem-cancel' } })))
}

function card(item) {
  const view = memoryText(item, { nameOf, place: item.source && titleOf(spaceOf(item.source.space_id)) })
  const work = item.scope === 'work'
  const live = item.state !== 'shared'
  const since = flash?.id === item.id ? performance.now() - flash.at : Infinity
  const lit = since < MOTION.duration.highlight
  const edit = (action) => () => {
    editing = { id: item.id, text: item.text, act: action }
    render()
    document.querySelector('[data-key="mem-text"]')?.focus()
  }
  const link = (label, name, run, extraClass = '') => button(
    label,
    run,
    'desk-act' + (extraClass ? ' ' + extraClass : ''),
    { lead: icon(SIGN[name], 14), disabled: busy, 'aria-label': t('keep.memory.action_aria', { label, text:item.text.slice(0, 40) }), data: { key: `mem:${name}:${item.id}` } },
  )
  const older = async () => {
    if (past?.id === item.id) { past = null; return render() }
    const result = await core.readMemory({ id: item.id, ...(work ? {} : { member_id: item.member_id }) })
    if (!result.ok) return say(errorText(result.error))
    past = { id: item.id, versions: result.data.versions.slice(1) }
    render()
  }
  const editLabel = t(item.state === 'disputed' ? 'keep.memory.confirm_correct' : item.state === 'outdated' ? 'keep.memory.restore' : 'keep.memory.edit')
  return el('article', {
    className: 'desk-card desk-memory' + (item.state === 'disputed' ? ' desk-memory--disputed' : '') + (lit ? ' desk-flash' : ''),
    style: lit ? `--since: ${-Math.round(since)}ms` : null,
    data: { motion: 'mem:' + item.id, memoryId: item.id },
  },
    view.badges.length
      ? el('div', { className: 'desk-row desk-memory__badges' }, view.badges.map((badge) => el('span', { className: 'desk-mem-tag desk-mem-tag--' + badge.kind }, badge.text)))
      : null,
    el('p', { className: 'desk-memory__text' }, item.text),
    el('div', { className: 'desk-row desk-memory__from' },
      avatar(memberOf(item.member_id) || { member_id: item.member_id, display_name: nameOf(item.member_id) }),
      el('span', {}, view.from),
      item.source ? link(t('keep.memory.view_source'), 'source', () => openMessage(item.source.space_id, item.source.message_id, { fromMemory: true })) : null,
      item.revision > 1 ? link(past?.id === item.id ? t('keep.memory.hide_versions') : t('keep.memory.edit_count', { count:item.revision - 1 }), 'past', older) : null,
      el('span', { className: 'desk-item__state' }, timeText(item.updated_at))),
    view.note ? el('p', { className: item.state === 'disputed' ? 'desk-problem' : 'desk-note' }, view.note) : null,
    past?.id === item.id ? el('ul', { className: 'desk-list desk-memory__past' }, past.versions.map((entry) => el('li', {}, t('keep.memory.version_line', { time:timeText(entry.updated), text:entry.text })))) : null,
    editing?.id === item.id
      ? editor(item)
      : el('div', { className: 'desk-row desk-memory__acts' },
        live ? link(editLabel, 'correct', edit('correct')) : null,
        work ? link(t('keep.memory.withdraw'), 'withdraw', () => act('changeMemory', item, { action: 'withdraw' }))
          : live && has('shareMemory') ? link(t('keep.memory.share'), 'share', edit('share')) : null,
        has('forgetMemory') ? link(t('keep.memory.forget'), 'forget', () => act('forgetMemory', item, { action: 'forget' }), 'desk-act--danger') : null))
}

function scopeTabs() {
  const visibleMembers = ui.roster.filter((who) => socialPresence.get(who.member_id) || look.who === who.member_id)
  const tabs = [
    el('button', {
      type: 'button',
      role: 'tab',
      'aria-selected': String(look.who === ''),
      className: 'desk-mem-tab' + (look.who === '' ? ' is-on' : ''),
      data: { key: 'mem-tab:work' },
      onclick: () => { if (look.who !== '') change({ who: '', state: 'active' }) },
    }, t('keep.memory.shared_work')),
    ...visibleMembers.map((who) => el('button', {
      type: 'button',
      role: 'tab',
      'aria-selected': String(look.who === who.member_id),
      className: 'desk-mem-tab' + (look.who === who.member_id ? ' is-on' : ''),
      data: { key: 'mem-tab:' + who.member_id },
      onclick: () => { if (look.who !== who.member_id) change({ who: who.member_id, state: 'active' }) },
    }, avatar(who), el('span', {}, who.display_name))),
  ]
  const current = look.who ? memberOf(look.who) : null
  const explain = current
    ? t('keep.memory.scope_personal', { name:current.display_name })
    : t('keep.memory.scope_shared')
  const syncGear = has('getSettings') && has('setMemorySharing')
    ? iconButton('settings', t('keep.memory.sync_go_settings'), () => openSettings({ focus: 'memory.share_direct' }), 'desk-icon desk-head-btn', { data: { key: 'to-settings:memory' } })
    : null
  return el('div', { className: 'desk-memory__head' },
    el('div', { className: 'desk-row desk-memory__head-row' },
      el('div', { className: 'desk-memory__tabs', role: 'tablist', 'aria-label': t('keep.memory.scope_label') }, tabs),
      infoTip(explain, t('keep.memory.scope_label')),
      syncGear),
    !visibleMembers.length ? el('p', { className: 'desk-note' }, t('keep.memory.personal_empty_hint')) : null)
}

function statePills() {
  const states = MEMORY_STATES.filter((entry) => !entry.own || look.who)
  return el('div', { className: 'desk-memory__pills', role: 'group', 'aria-label': t('keep.memory.state_filter') },
    states.map((entry) => {
      const active = look.state === entry.id
      const count = entry.id === 'disputed' && disputedCount.who === look.who ? disputedCount.count : 0
      return el('button', {
        type: 'button',
        className: 'desk-mem-pill' + (active ? ' is-on' : '') + (count > 0 ? ' has-alert' : ''),
        'aria-pressed': String(active),
        data: { key: 'mem-state:' + entry.id },
        onclick: () => { if (!active) change({ state: entry.id }) },
      },
        entry.name,
        count > 0 ? el('span', { className: 'desk-mem-pill__count' }, String(count)) : null)
    }))
}

export const memoryView = {
  title: t('keep.memory.title'),
  subtitle: t('keep.memory.subtitle'),
  // What is typed here is kept by this module, so the page may be drawn anew meanwhile.
  keepText: true,
  opened: () => { editing = past = null },
  refresh: () => { read(); readSocialPresence() },
  onEscape: () => {
    if (editing) {
      const id = editing.id
      editing = null
      render()
      document.querySelector(`[data-key="mem:correct:${CSS.escape(id)}"]`)?.focus({ preventScroll: true })
      return true
    }
    const qInput = document.querySelector('[data-key="mem-q"]')
    if (document.activeElement === qInput || look.q) {
      if (look.q || qInput?.value) {
        look.q = ''
        if (qInput) qInput.value = ''
        clearTimeout(timer)
        render()
        read()
      } else {
        qInput?.blur()
      }
      return true
    }
    return false
  },
  draw: () => {
    const search = el('input', {
      type: 'search',
      className: 'desk-field',
      value: look.q,
      maxLength: 200,
      placeholder: t('keep.memory.search'),
      'aria-label': t('keep.memory.search'),
      data: { key: 'mem-q' },
      oninput: (event) => { look.q = event.target.value.trim(); clearTimeout(timer); timer = setTimeout(read, 200) },
    })
    const same = list.key === keyOf()
    return [
      scopeTabs(),
      el('div', { className: 'desk-row desk-memory__bar' }, search, statePills()),
      list.error ? el('p', { className: 'desk-problem', role: 'alert' }, list.error) : null,
      ...(list.items || []).map(card),
      !list.items ? (list.error ? null : el('p', { className: 'desk-note' }, t('keep.memory.loading')))
        : list.items.length ? (list.items.length >= LIMIT ? el('p', { className: 'desk-note' }, t('keep.memory.limit', { count:LIMIT })) : null)
          : same ? el('p', { className: 'desk-empty' }, look.q ? t('keep.memory.no_match') : look.state !== 'active' ? t('keep.memory.empty_state') : look.who ? t('keep.memory.no_personal', { name:nameOf(look.who) }) : t('keep.memory.empty')) : null,
      el('div', { className: 'desk-head-inline' }, infoTip(t('keep.memory.limits_note'), t('keep.memory.title'))),
    ]
  },
}
