// What the members remember: looked up, put right, taken back. Work is shared by all of them; the rest is each one's own.
// Sharing something more widely and forgetting it for good are only asked for here; the shell has them confirmed.
import { generateClientRequestId } from '../draft-store.js'
import { has, memberOf, nameOf, openMessage, openView, render, say, spaceOf, titleOf, ui } from './app.js'
import { avatar, button, el } from './dom.js'
import { MOTION } from './motion-tokens.js'
import { MEMORY_STATES, buildMemoryShareInput, errorText, isShareOverrideRequired, memoryText, timeText } from './view.js'

const core = window.desktop.core
const LIMIT = 100
let look = { who: '', state: 'active', q: '' }
let list = { key: null, items: null, error: '', seen: '' }
let disputedCount = { who: null, count: 0 }
let sharing = null
let savingSharing = false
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

async function readSharing() {
  const result = await core.memorySettings()
  if (!result.ok || sharing?.revision === result.data.revision) return
  sharing = result.data
  render()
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
      correct: '改好了，以后按这个记',
      outdated: '标成过时了，成员不再拿它当现在的事',
      withdraw: `已收回共享，其他成员查不到了，原内容只留在 ${who} 的个人记忆里`,
      share: '大家都能查到了',
      forget: '已经忘掉',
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
      ? '这条之前标过不外传或收回过；继续共享会在系统确认窗里再让你确认一次，只共享你写在这里的这一句。'
      : '只共享你写在这里的这一句，私聊里的其余内容不会外传。')
    : item.state === 'disputed'
      ? '改好保存后，这条会重新生效，以后按你改过的为准。'
      : item.state === 'outdated'
        ? '保存后这条会重新生效，成员可以再次查到。'
        : '改完后成员按新说法记；也可以直接标成过时，保留记录但不再当现状用。'
  const field = el('textarea', {
    className: 'desk-field',
    rows: 2,
    maxLength: 500,
    value: editing.text,
    'aria-label': share ? '要共享的内容' : '改成',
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
      button(share ? '共享给所有成员' : item.state === 'outdated' ? '保存并改回有效' : '保存修改', send, 'btn-primary', { disabled: busy, data: { key: 'mem-save' } }),
      !share && item.state === 'active'
        ? button('标为过时', () => act('changeMemory', item, { action: 'outdated' }), 'btn-secondary', { disabled: busy, data: { key: 'mem-outdated' } })
        : null,
      button('取消', () => { editing = null; render() }, 'desk-link', { data: { key: 'mem-cancel' } })))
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
    'desk-link' + (extraClass ? ' ' + extraClass : ''),
    { disabled: busy, 'aria-label': `${label}：${item.text.slice(0, 40)}`, data: { key: `mem:${name}:${item.id}` } },
  )
  const older = async () => {
    if (past?.id === item.id) { past = null; return render() }
    const result = await core.readMemory({ id: item.id, ...(work ? {} : { member_id: item.member_id }) })
    if (!result.ok) return say(errorText(result.error))
    past = { id: item.id, versions: result.data.versions.slice(1) }
    render()
  }
  const editLabel = item.state === 'disputed' ? '确认并改正' : item.state === 'outdated' ? '改回有效' : '改正 / 标过时'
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
      item.source ? link('看原话', 'source', () => openMessage(item.source.space_id, item.source.message_id, { fromMemory: true }), 'desk-memory__meta-link') : null,
      item.revision > 1 ? link(past?.id === item.id ? '收起旧版本' : `改过 ${item.revision - 1} 次`, 'past', older, 'desk-memory__meta-link') : null,
      el('span', { className: 'desk-item__state' }, timeText(item.updated_at))),
    view.note ? el('p', { className: item.state === 'disputed' ? 'desk-problem' : 'desk-note' }, view.note) : null,
    past?.id === item.id ? el('ul', { className: 'desk-list desk-memory__past' }, past.versions.map((entry) => el('li', {}, `${timeText(entry.updated)}：${entry.text}`))) : null,
    editing?.id === item.id
      ? editor(item)
      : el('div', { className: 'desk-row desk-memory__acts' },
        live ? link(editLabel, 'correct', edit('correct')) : null,
        work ? link('收回共享', 'withdraw', () => act('changeMemory', item, { action: 'withdraw' }))
          : live && has('shareMemory') ? link('共享给大家', 'share', edit('share')) : null,
        has('forgetMemory') ? link('忘掉', 'forget', () => act('forgetMemory', item, { action: 'forget' }), 'desk-link--danger') : null))
}

function scopeTabs() {
  const tabs = [
    el('button', {
      type: 'button',
      role: 'tab',
      'aria-selected': String(look.who === ''),
      className: 'desk-mem-tab' + (look.who === '' ? ' is-on' : ''),
      data: { key: 'mem-tab:work' },
      onclick: () => { if (look.who !== '') change({ who: '', state: 'active' }) },
    }, '共享工作记忆'),
    ...ui.roster.map((who) => el('button', {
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
    ? `只有 ${current.display_name} 和你自己能看到，其他成员完全查不到。`
    : '所有已接入成员都能查到，一起干活时共用这份记录。'
  return el('div', { className: 'desk-memory__head' },
    el('div', { className: 'desk-memory__tabs', role: 'tablist', 'aria-label': '记忆范围' }, tabs),
    el('p', { className: 'desk-note desk-memory__scope' }, explain))
}

function statePills() {
  const states = MEMORY_STATES.filter((entry) => !entry.own || look.who)
  return el('div', { className: 'desk-memory__pills', role: 'group', 'aria-label': '状态筛选' },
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
  title: '记忆',
  subtitle: '成员记住的事，你都能查看、改正和收回',
  // What is typed here is kept by this module, so the page may be drawn anew meanwhile.
  keepText: true,
  opened: () => { editing = past = null },
  refresh: () => { read(); readSharing() },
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
      placeholder: '找记过的事',
      'aria-label': '找记过的事',
      data: { key: 'mem-q' },
      oninput: (event) => { look.q = event.target.value.trim(); clearTimeout(timer); timer = setTimeout(read, 200) },
    })
    const same = list.key === keyOf()
    return [
      scopeTabs(),
      el('div', { className: 'desk-row desk-memory__bar' }, search, statePills()),
      list.error ? el('p', { className: 'desk-problem', role: 'alert' }, list.error) : null,
      ...(list.items || []).map(card),
      !list.items ? (list.error ? null : el('p', { className: 'desk-note' }, '正在读取…'))
        : list.items.length ? (list.items.length >= LIMIT ? el('p', { className: 'desk-note' }, `只显示最近的 ${LIMIT} 条，更早的用上面的框找。`) : null)
          : same ? el('p', { className: 'desk-empty' }, look.q ? '没有找到相关记忆。' : look.state !== 'active' ? '这一类目前没有记录。' : look.who ? `还没有只属于 ${nameOf(look.who)} 的个人记忆。` : '还没有记下什么。聊着聊着，成员会把要点记在这里。') : null,
      sharing && has('setMemorySharing') ? el('section', { className: 'desk-memory__settings' },
        el('label', { className: 'desk-check' },
          el('input', {
            type: 'checkbox',
            checked: sharing.share_direct,
            disabled: savingSharing,
            data: { key: 'mem-share' },
            onchange: async (event) => {
              const wanted = event.target.checked
              savingSharing = true
              render()
              const result = await core.setMemorySharing(wanted)
              savingSharing = false
              if (!result.ok && result.error !== 'cancelled') say(errorText(result.error))
              await readSharing()
              render()
            },
          }),
          '私聊里说到的工作，自动同步到共享工作记忆'),
        el('p', { className: 'desk-note' }, '关掉只管以后的，已经共享的可以点上面的「收回共享」撤回。你说了「别告诉别人」或点亮「只告诉对方」的，不管开关都不共享。')) : null,
      el('p', { className: 'desk-note' }, '收回和忘掉只管枢间里的记忆。已经聊过的平台会话、聊天记录和你自己的备份里可能还有。'),
    ]
  },
}
