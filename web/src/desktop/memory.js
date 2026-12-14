// What the members remember: looked up, put right, taken back. Work is shared by all of them; the rest is each one's own.
// Sharing something more widely and forgetting it for good are only asked for here; the shell has them confirmed.
import { generateClientRequestId } from '../draft-store.js'
import { has, memberOf, nameOf, openMessage, render, say, spaceOf, titleOf, ui } from './app.js'
import { avatar, button, el } from './dom.js'
import { MEMORY_STATES, errorText, memoryText, timeText } from './view.js'

const core = window.desktop.core
const LIMIT = 100
let look = { who: '', state: 'active', q: '' }
let list = { key: null, items: null, error: '', seen: '' }
let sharing = null
let editing = null // { id, text, act: 'correct' | 'share' }
let past = null // { id, versions }
let busy = false
let timer = null

const keyOf = () => JSON.stringify(look)
async function read() {
  const key = keyOf()
  const result = await core.listMemories({ ...(look.who ? { member_id: look.who, scope: 'social' } : { scope: 'work' }), state: look.state, ...(look.q ? { q: look.q } : {}), limit: LIMIT })
  if (key !== keyOf()) return
  const seen = JSON.stringify(result)
  if (list.key === key && list.seen === seen) return
  list = { key, seen, items: result.ok ? result.data.items : list.key === key ? list.items : null, error: result.ok ? '' : errorText(result.error) }
  render()
}
async function readSharing() {
  const result = await core.memorySettings()
  if (!result.ok || sharing?.revision === result.data.revision) return
  sharing = result.data
  render()
}
const change = (next) => { look = { ...look, ...next }; editing = past = null; render(); read() }

async function act(name, item, extra = {}) {
  if (busy) return
  busy = true
  render()
  const input = { id: item.id, revision: item.revision, client_request_id: generateClientRequestId(), ...(item.scope === 'social' ? { member_id: item.member_id } : {}), ...extra }
  const result = await core[name](input)
  busy = false
  if (result.ok) {
    editing = past = null
    say({ correct: '改好了，以后按这个记', outdated: '标成过时了，成员不再拿它当现在的事', withdraw: '收回了，别的成员查不到了', share: '大家都能查到了', forget: '已经忘掉' }[extra.action])
  } else if (result.error !== 'cancelled') say(errorText(result.error))
  render()
  read()
}

function editor(item) {
  const share = editing.act === 'share'
  const send = () => { const text = editing.text.trim(); if (text) act(share ? 'shareMemory' : 'changeMemory', item, { action: editing.act, text }) }
  return el('div', { className: 'desk-memory__edit' },
    el('textarea', { className: 'desk-field', rows: 2, maxLength: 500, value: editing.text, 'aria-label': share ? '要共享的内容' : '改成', data: { key: 'mem-text' }, oninput: (event) => { editing.text = event.target.value } }),
    el('div', { className: 'desk-row' }, share ? el('span', { className: 'desk-note' }, '只共享你写在这里的这一句。') : null,
      button(share ? '共享给所有成员' : '就这么改', send, 'btn-primary', { disabled: busy, data: { key: 'mem-save' } }), button('算了', () => { editing = null; render() }, 'desk-link', { data: { key: 'mem-cancel' } })))
}

function card(item) {
  const view = memoryText(item, { nameOf, place: item.source && titleOf(spaceOf(item.source.space_id)) })
  const work = item.scope === 'work'
  const live = item.state !== 'shared'
  const edit = (act) => () => { editing = { id: item.id, text: item.text, act }; render(); document.querySelector('[data-key="mem-text"]')?.focus() }
  const link = (label, name, run) => button(label, run, 'desk-link', { disabled: busy, 'aria-label': `${label}：${item.text.slice(0, 40)}`, data: { key: `mem:${name}:${item.id}` } })
  const older = async () => {
    if (past?.id === item.id) { past = null; return render() }
    const result = await core.readMemory({ id: item.id, ...(work ? {} : { member_id: item.member_id }) })
    if (!result.ok) return say(errorText(result.error))
    past = { id: item.id, versions: result.data.versions.slice(1) }
    render()
  }
  return el('article', { className: 'desk-card desk-memory', data: { motion: 'mem:' + item.id } },
    el('p', { className: 'desk-memory__text' }, item.text),
    el('div', { className: 'desk-row desk-memory__from' }, avatar(memberOf(item.member_id) || { member_id: item.member_id, display_name: nameOf(item.member_id) }), el('span', {}, view.from), el('span', { className: 'desk-item__state' }, timeText(item.updated_at))),
    view.note ? el('p', { className: 'desk-note' }, view.note) : null,
    past?.id === item.id ? el('ul', { className: 'desk-list desk-memory__past' }, past.versions.map((entry) => el('li', {}, `${timeText(entry.updated)}：${entry.text}`))) : null,
    editing?.id === item.id ? editor(item) : el('div', { className: 'desk-row' },
      item.source ? link('看原话', 'source', () => openMessage(item.source.space_id, item.source.message_id)) : null,
      live ? link('改正', 'correct', edit('correct')) : null,
      item.revision > 1 ? link(past?.id === item.id ? '收起旧的' : '以前怎么记的', 'past', older) : null,
      item.state === 'active' ? link('标为过时', 'outdated', () => act('changeMemory', item, { action: 'outdated' })) : null,
      work ? link('收回共享', 'withdraw', () => act('changeMemory', item, { action: 'withdraw' })) : live && has('shareMemory') ? link('共享给大家', 'share', edit('share')) : null,
      has('forgetMemory') ? link('忘掉', 'forget', () => act('forgetMemory', item, { action: 'forget' })) : null))
}

const pick = (label, value, options, onchange) => el('select', { className: 'desk-field', 'aria-label': label, data: { key: 'mem-' + label }, onchange: (event) => { const { value: wanted } = event.target; event.target.blur(); onchange(wanted) } }, options.map(([id, name]) => el('option', { value: id, selected: id === value }, name)))

export const memoryView = {
  title: '记忆',
  subtitle: '成员记住的事，你都能查看、改正和收回',
  // What is typed here is kept by this module, so the page may be drawn anew meanwhile.
  keepText: true,
  opened: () => { editing = past = null },
  refresh: () => { read(); readSharing() },
  draw: () => {
    const search = el('input', { type: 'search', className: 'desk-field', value: look.q, maxLength: 200, placeholder: '找记过的事', 'aria-label': '找记过的事', data: { key: 'mem-q' }, oninput: (event) => { look.q = event.target.value.trim(); clearTimeout(timer); timer = setTimeout(read, 200) } })
    const same = list.key === keyOf()
    return [
      el('div', { className: 'desk-row desk-memory__bar' }, search,
        pick('谁的', look.who, [['', '大家共享的'], ...ui.roster.map((who) => [who.member_id, `只有 ${who.display_name} 记得的`])], (who) => change({ who, state: 'active' })),
        pick('哪一类', look.state, MEMORY_STATES.filter((entry) => !entry.own || look.who).map((entry) => [entry.id, entry.name]), (state) => change({ state }))),
      list.error ? el('p', { className: 'desk-problem', role: 'alert' }, list.error) : null,
      ...(list.items || []).map(card),
      !list.items ? (list.error ? null : el('p', { className: 'desk-note' }, '正在读取…'))
        : list.items.length ? (list.items.length >= LIMIT ? el('p', { className: 'desk-note' }, `只显示最近的 ${LIMIT} 条，更早的用上面的框找。`) : null)
          : same ? el('p', { className: 'desk-empty' }, look.q ? '没有找到。' : look.state !== 'active' ? '没有这一类。' : look.who ? '还没有只属于这位成员的记忆。' : '还没有记下什么。聊着聊着，成员会把要点记在这里。') : null,
      sharing && has('setMemorySharing') ? el('section', { className: 'desk-block' }, el('label', { className: 'desk-check' }, el('input', { type: 'checkbox', checked: sharing.share_direct, data: { key: 'mem-share' }, onchange: async (event) => {
        const result = await core.setMemorySharing(event.target.checked)
        sharing = null
        if (!result.ok && result.error !== 'cancelled') say(errorText(result.error))
        await readSharing()
      } }), '私聊里说到的工作，也记进大家共享的记忆'),
      el('p', { className: 'desk-note' }, '关掉只管以后的，已经共享的要一条条收回。你说了「别告诉别人」的，不管开关都不共享。')) : null,
      el('p', { className: 'desk-note' }, '收回和忘掉只管枢间里的记忆。已经聊过的平台会话、聊天记录和你自己的备份里可能还有。'),
    ]
  },
}
