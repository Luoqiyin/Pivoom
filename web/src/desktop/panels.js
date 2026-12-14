// Side panels (member, space, message) and full views (inbox, settings, new room, connect).
import { generateClientRequestId } from '../draft-store.js'
import { act, exitTransientView, has, load, memberOf, nameOf, openDirect, openMessage, openPanel, openSpace, openView, reconnectButton, rememberSource, render, say, spaceOf, titleOf, ui } from './app.js'
import { avatar, button, el } from './dom.js'
import { stripMarkdown } from './markdown.js'
import * as motion from './motion.js'
import { suggestRoomTitle } from './nav-state.js'
import { memoryView } from './memory.js'
import { INBOX, TIERS, dayText, deliveryDetail, errorText, madeBy, memberProblem, memberState, nativeText, platformHelp, platformName, platformState, quotaText, sessionGroups, sessionText, sortPlatforms, timeText } from './view.js'
import { workbenchView } from './workbench.js'
import { WORK_STATE, verificationText } from './workbench-model.js'

const core = window.desktop.core
const some = (title, ...nodes) => (nodes.some(Boolean) ? block(title, ...nodes) : null)
const block = (title, ...nodes) => el('section', { className: 'desk-block' }, title ? el('h3', {}, title) : null, ...nodes)
const facts = (rows) => el('dl', { className: 'desk-facts' }, rows.filter((row) => row?.[1]).flatMap(([label, value]) => [el('dt', {}, label), el('dd', {}, value)]))
const note = (text) => el('p', { className: 'desk-note' }, text)
const row = (...nodes) => el('div', { className: 'desk-row' }, ...nodes)

// ---- member ----

function tierPicker(member) {
  const choose = async (tier) => { await act('askTier', { space_id: member.at, member_id: member.member_id, tier }); render() }
  return el('div', { role: 'radiogroup', 'aria-label': `${member.display_name} 的权限` }, TIERS.map((tier) => {
    const on = tier.id === member.tier
    return el('label', { className: 'desk-tier' + (on ? ' desk-tier--on' : '') },
      el('input', { type: 'radio', name: 'tier', checked: on, data: { key: 'tier:' + tier.id }, onclick: (event) => { event.preventDefault(); if (!on) choose(tier.id) } }),
      el('span', { className: 'desk-tier__text' }, el('strong', {}, tier.name), ` ${tier.short}`, on ? el('span', { className: 'desk-tier__more' }, el('span', {}, `直接放行：${tier.opens}`), tier.asks ? el('span', {}, `先问你：${tier.asks}`) : null, tier.blocks ? el('span', {}, `不放行：${tier.blocks}`) : null) : null))
  }))
}

function quotaRow(entry) {
  const view = quotaText(entry)
  return el('div', { className: 'desk-quota' }, row(el('span', {}, view.label), el('span', {}, view.value)),
    view.percent === null ? null : el('div', { className: 'desk-bar', 'aria-hidden': 'true' }, el('span', { style: `width: ${view.percent}%` })),
    view.at ? note(view.at) : null)
}

function nameForm(member) {
  const field = el('input', { value: member.display_name, maxLength: 20, 'aria-label': '名字', className: 'desk-field' })
  const save = async (value) => { document.activeElement?.blur(); settings = null; await act('updateSettings', { names: { members: { [member.member_id]: value } } }) }
  return el('form', { className: 'desk-row', onsubmit: (event) => { event.preventDefault(); if (field.value.trim()) save(field.value.trim()) } }, field, el('button', { type: 'submit', className: 'btn-secondary' }, '改名'),
    member.default_name && member.default_name !== member.display_name ? button('用默认名', () => save(null), 'desk-link') : null)
}

// What can be done about the connection itself. Each opens a window or a dialog of the shell.
const SOON = 30 * 24 * 3600 * 1000
function connection(who) {
  if (!has('connectMember')) return null
  const fields = { member_id: who.member_id }
  if (!who.binding) return row(button('重新接入', () => { ui.rejoin = who; openView('connect') }, 'btn-primary'))
  const ends = Date.parse(who.binding.expires_at) - Date.now()
  return row(ends < SOON ? button('续一年', () => act('renewMember', fields), ends < 0 ? 'btn-primary' : 'btn-secondary') : null,
    button('断开', () => act('disconnectMember', fields), 'desk-link'))
}

// The sessions a member has, with what each is for. Which one is used is the member's own choice; the user sees why,
// and can take back a session of the user's own. Read again whenever the member has moved on.
let book = { id: null, stamp: null, data: null, error: '', asked: false }
let whole = { id: null, own: false, used: false }
async function readBook(who, at, stamp) {
  const same = book.id === who.member_id
  book = { id: who.member_id, stamp, data: same ? book.data : null, error: '', asked: same && book.asked }
  const mine = book
  const input = { member_id: who.member_id, space_id: at }
  const result = await core.memberSessions(input)
  if (book !== mine) return
  Object.assign(book, result.ok ? { data: result.data } : { error: errorText(result.error) })
  render()
  // What changed in the platform itself takes longer to learn.
  if (book.asked || !result.ok) return
  const later = await core.memberSessions({ ...input, refresh: true })
  if (book !== mine || !later.ok) return
  Object.assign(book, { data: later.data, asked: true })
  render()
}

function sessions(who, here) {
  if (!has('memberSessions') || !who.binding) return null
  const at = here ? ui.space : 'lobby'
  const stamp = [at, who.binding_rev, who.state, ui.inbox.filter((item) => item.kind === 'session_access').length].join(' ')
  if (book.id !== who.member_id || book.stamp !== stamp) readBook(who, at, stamp)
  if (whole.id !== who.member_id) whole = { id: who.member_id, own: false, used: false }
  if (book.error) return block('会话', note(book.error), button('再试一次', () => { book.id = null; render() }, 'desk-link'))
  if (!book.data) return block('会话', note('正在读取…'))
  const { current, reason } = book.data
  const { used, own } = sessionGroups(book.data)
  const spaceName = ({ space_id, title }) => (spaceOf(space_id) ? titleOf(spaceOf(space_id)) : title)
  const one = (entry) => {
    const view = sessionText(entry, { current, spaceName, platform: who.platform })
    return el('li', { className: 'desk-session' + (entry.key === current ? ' desk-session--on' : '') },
      row(el('strong', {}, view.title), el('span', { className: 'desk-item__state' }, view.state)), facts(view.facts),
      view.revoke ? button('收回', async () => { await act('revokeSession', { member_id: who.member_id, key: entry.key }); book.stamp = null; render() }, 'desk-link', { 'aria-label': `收回：${view.title}`, data: { key: 'revoke:' + entry.key } }) : null)
  }
  const more = (kind, label) => button(label, () => { whole[kind] = !whole[kind]; render() }, 'desk-link', { data: { key: 'more:' + kind }, 'aria-expanded': String(whole[kind]) })
  const first = whole.used ? used : used.slice(0, 4)
  return block('会话', note(`用哪个由 ${who.display_name} 自己定。想指定，在聊天里说一声。`),
    current && reason ? note(`现在用这个的理由：${reason}`) : null,
    first.length ? el('ul', { className: 'desk-list desk-sessions' }, first.map(one)) : note('还没有用过的会话。'),
    used.length > 4 ? more('used', whole.used ? '收起' : `还有 ${used.length - 4} 个`) : null,
    own.length ? more('own', whole.own ? '收起你自己开的' : `你自己开的 ${own.length} 个，对方想用会先问你`) : null,
    whole.own && own.length ? el('ul', { className: 'desk-list desk-sessions' }, own.map(one)) : null)
}

function member(id) {
  const who = memberOf(id)
  if (!who) return null
  const here = ui.members.some((entry) => entry.member_id === id)
  const problem = who.state && memberProblem(who)
  const binding = who.binding
  return {
    title: who.display_name,
    nodes: [
      block('', row(avatar(who), el('span', {}, who.state ? memberState(who) : '这里看不到状态')), problem ? note(problem) : null,
        row(reconnectButton(who),spaceOf()?.kind === 'direct' && here ? null : button('私聊', () => openDirect(id), 'btn-primary'),
          has('updateMember') && ['ready', 'busy', 'paused'].includes(who.state) ? button(who.state === 'paused' ? '恢复' : '先别参与', () => act('updateMember', { member_id: id, paused: who.state !== 'paused' })) : null)),
      who.about ? block('擅长什么', el('p', {}, who.about), note('这是它自己说的，其他成员找人帮忙时会参考。')) : null,
      who.tier || who.native_permissions ? block('能做什么', who.tier ? tierPicker(who) : null, note(nativeText(who))) : null,
      who.quota?.length ? block('额度', who.quota.map(quotaRow)) : null,
      sessions(who, here),
      binding || who.platform ? block('接入', facts([['平台', platformName(who.platform)], ['授权到', binding?.expires_at && dayText(binding.expires_at)]]), joining === who.platform ? note(JOINING) : connection(who)) : connection(who),
      has('updateSettings') ? block('名字', nameForm(who)) : null,
    ],
  }
}

// ---- space ----

function titleForm(here) {
  const field = el('input', { value: here.title, maxLength: 40, 'aria-label': '房间名称', className: 'desk-field' })
  const save = (event) => {
    event.preventDefault()
    const title = field.value.trim()
    field.blur()
    if (title && title !== here.title) act('updateSpace', { space_id: here.space_id, title })
  }
  return el('form', { className: 'desk-row', onsubmit: save }, field, el('button', { type: 'submit', className: 'btn-secondary' }, '改名'))
}

function summaryForm(here) {
  const field = el('input', { value: here.summary || '', maxLength: 200, 'aria-label': '房间简介', placeholder: '要做什么，一句话', className: 'desk-field' })
  const save = (event) => {
    event.preventDefault()
    const summary = field.value.trim()
    field.blur()
    if (summary !== (here.summary || '')) act('updateSpace', { space_id: here.space_id, summary })
  }
  return el('form', { className: 'desk-row', onsubmit: save }, field, el('button', { type: 'submit', className: 'btn-secondary' }, '保存简介'))
}

function space(id) {
  const here = spaceOf(id)
  if (!here) return null
  const room = here.kind === 'room'
  const closed = here.state === 'archived'
  const outside = room && !closed ? ui.roster.filter((entry) => !here.member_ids.includes(entry.member_id)) : []
  const change = (label, fields) => button(label, () => act('updateSpace', { space_id: id, ...fields }))
  const move = (label, action, entry) => button(label, () => act('updateSpace', { space_id: id, action, member_id: entry.member_id }), 'desk-link', { 'aria-label': `${label}：${entry.display_name}`, data: { key: `${action}:${entry.member_id}` } })
  const person = (entry, state, action) => el('li', { className: 'desk-person' }, el('button', { type: 'button', className: 'desk-item', data: { key: 'p:' + entry.member_id }, onclick: () => openPanel('member', entry.member_id) }, avatar(entry), el('span', { className: 'desk-item__name' }, entry.display_name), state ? el('span', { className: 'desk-item__state' }, state) : null), action)
  const spaceWorks = (ui.works || []).filter((item) => item.room_id === id || item.source?.space_id === id || item.origin?.space_id === id)
  return {
    title: titleOf(here),
    nodes: [
      here.summary ? block('', el('p', {}, here.summary)) : null,
      spaceWorks.length ? block('正在做的事',
        el('ul', { className: 'desk-list desk-panel-works' }, spaceWorks.map((item) => {
          const st = WORK_STATE[item.state] || { label: '进行中', kind: 'active' }
          const ver = verificationText(item.verification, nameOf)
          return el('li', { className: 'desk-panel-work' },
            row(el('span', { className: 'desk-mem-tag desk-mem-tag--' + st.kind }, st.label), el('strong', {}, item.title)),
            note([item.owner_id ? `${nameOf(item.owner_id)} 主责` : '待认领', item.blocker ? `卡在：${item.blocker.reason}` : item.progress].filter(Boolean).join(' · ')),
            el('p', { className: 'desk-wb-ver desk-wb-ver--' + ver.kind }, ver.text))
        })),
        has('getWorkbench') ? button('去工作台看完整五问', () => openView('workbench'), 'desk-link') : null) : null,
      block('成员', ui.members.length ? el('ul', { className: 'desk-list' }, ui.members.map((entry) => person(entry, memberState(entry), room && !closed ? move('请出去', 'leave', entry) : null))) : note('还没有成员')),
      outside.length ? block('不在这里', el('ul', { className: 'desk-list' }, outside.map((entry) => person(entry, '', move('请进来', 'invite', entry)))), note('请进来以后，能看到这里说过的话。')) : null,
      room ? block('房间', facts([['谁能看', here.visibility === 'members' ? '房间里的成员和你' : '所有成员'], ['来历', [madeBy(here, ui.human.member_id, nameOf), here.source ? button('看原话', () => openMessage(here.source.space_id, here.source.message_id), 'desk-link') : null]]]),
        closed ? null : titleForm(here), closed ? null : summaryForm(here)) : null,
      room && !closed ? block('提醒', el('label', { className: 'desk-check' }, el('input', { type: 'checkbox', checked: !here.quiet, data: { key: 'quiet' }, onchange: (event) => act('updateSpace', { space_id: id, quiet: !event.target.checked }) }), '有新动静时在目录里提示'), note('要你批准或决定的事不受影响，照常提醒。')) : null,
      room ? block('管理', row(closed ? change('重新打开', { action: 'reopen' }) : [change(here.pinned ? '取消置顶' : '置顶', { pinned: !here.pinned }), here.state === 'paused' ? change('恢复', { action: 'resume' }) : change('暂停', { action: 'pause' }), change('归档', { action: 'archive' })]),
      note('暂停：成员之间不再自动接着聊，你说的话照常送出。手上正在做的用消息下面的按钮停。归档：只能看，随时可以重新打开，记录不会删。')) : null,
      room ? null : note('大厅一直都在。事情多了可以开房间单独说。'),
    ],
  }
}

// ---- message ----

function message(id) {
  const said = ui.messages.find((entry) => entry.message_id === id)
  if (!said) return null
  return {
    title: '这条消息',
    nodes: [
      block('', el('p', { className: 'desk-excerpt' }, said.body)),
      block('来源', facts([['谁说的', nameOf(said.author_id)], ['什么时候', timeText(said.created_at)], ['在哪里', titleOf(spaceOf())]])),
      said.deliveries?.length ? block('谁收到了什么', said.deliveries.map((entry) => { const view = deliveryDetail(entry); return el('div', { className: 'desk-delivery' }, el('strong', {}, nameOf(entry.member_id)), el('span', {}, view.got), el('span', { className: 'desk-item__state' }, view.step)) })) : said.author_id === ui.human.member_id ? note('还没有转给任何成员。') : null,
    ],
  }
}

export const panels = { member, space, message }

// ---- views ----

const INBOX_ACTION = {
  review: () => button('去处理', () => core.reviewPermissions(), 'btn-primary'),
  member: (item) => button('看看', () => { ui.panel = { kind: 'member', id: item.member_id }; render() }),
  space: (item) => button('去看看', () => openSpace(item.space_id, { fromInbox: true }), 'btn-primary'),
  open: (item) => button('去看那条', () => openMessage(item.space_id, item.message_id, { fromInbox: true }), 'btn-primary'),
}

const inbox = {
  title: '待我处理',
  subtitle: '要你批准、决定或看一眼的事都在这里',
  draw: () => (ui.inbox.length ? ui.inbox.map((item) => el('article', { className: 'desk-card', data: { motion: 'inbox:' + item.item_id } },
    row(el('span', { className: 'desk-kind desk-kind--' + item.kind }, INBOX[item.kind] || '提醒'), item.space_id ? el('button', { type: 'button', className: 'desk-link', data: { key: 'in:' + item.item_id }, onclick: () => openSpace(item.space_id, { fromInbox: true }) }, titleOf(spaceOf(item.space_id))) : null, el('span', { className: 'desk-item__state' }, item.created_at ? timeText(item.created_at) : '')),
    el('h3', {}, item.title), item.subject ? el('p', { className: 'desk-ask__title desk-ask__title--raw' }, item.subject) : null, el('p', {}, item.why), row((item.actions || []).map((action) => INBOX_ACTION[action]?.(item))))) : [el('p', { className: 'desk-empty' }, '现在没有要你处理的事。')]),
}

let settings = null
let unsaved = null // the setting whose last change did not go through
const loadSettings = async () => {
  const [result, data] = await Promise.all([core.getSettings(), has('dataInfo') ? core.dataInfo() : null])
  settings = result.ok ? { ...result.data, data: data?.ok ? data.data : null } : { error: errorText(result.error) }
  render()
}
async function change(group, key, value) {
  const result = await core.updateSettings({ [group]: { [key]: value } })
  if (result.ok) settings = { ...settings, ...result.data }
  unsaved = result.ok ? null : { key, text: `没有保存成功，已改回原来的设置。${errorText(result.error)}` }
  render()
}

// What the core does not keep is left out, and a group with nothing in it as well.
function setting(group, key, label, about, control) {
  if (settings.settings[group]?.[key] === undefined) return null
  const value = settings.settings[group]?.[key]
  const standard = settings.defaults[group]?.[key]
  return el('div', { className: 'desk-setting' }, el('label', {}, el('span', { className: 'desk-setting__text' }, el('strong', {}, label), about ? el('span', {}, about) : null), control(value, group, key)),
    unsaved?.key === key ? el('p', { className: 'desk-problem', role: 'alert' }, unsaved.text) : null,
    JSON.stringify(value) === JSON.stringify(standard) ? null : button('恢复默认', () => change(group, key, null), 'desk-link', { data: { key: 'reset:' + key } }))
}
// The knob slides when the value is not what was last drawn: after a click, or back again when saving failed.
const knobs = new Map()
function toggle(value, group, key) {
  const id = 'switch:' + key
  const knob = el('span', { data: { motion: id } })
  const slide = (on) => {
    if (knobs.has(id) && knobs.get(id) !== on) motion.to(id, knob, {}, { shift: { x: on ? -18 : 18 }, spring: 'snap' })
    knobs.set(id, on)
  }
  slide(value)
  const onchange = (event) => { slide(event.target.checked); change(group, key, event.target.checked) }
  return el('span', { className: 'desk-switch' }, el('input', { type: 'checkbox', role: 'switch', checked: value, data: { key }, onchange }), knob)
}
const number = (min, max, unit) => (value, group, key) => {
  const save = (event) => { const wanted = Number(event.target.value); event.target.blur(); if (Number.isInteger(wanted) && wanted >= min && wanted <= max) change(group, key, wanted); else { say(`要填 ${min} 到 ${max} 的整数`); render() } }
  return el('span', { className: 'desk-number' }, el('input', { type: 'number', min, max, value, className: 'desk-field', onchange: save }), unit)
}
const choice = (options) => (value, group, key) => el('select', { className: 'desk-field', data: { key }, onchange: (event) => change(group, key, event.target.value) }, Object.entries(options).map(([id, label]) => el('option', { value: id, selected: id === value }, label)))
const text = (value, group, key) => el('input', { value, maxLength: 20, className: 'desk-field', onchange: (event) => { const wanted = event.target.value.trim(); event.target.blur(); if (wanted && !wanted.includes('@')) change(group, key, wanted); else { say(errorText('invalid_name')); render() } } })
function quiet(value, group, key) {
  const from = el('input', { type: 'time', value: value?.from || '', className: 'desk-field', 'aria-label': '开始' })
  const to = el('input', { type: 'time', value: value?.to || '', className: 'desk-field', 'aria-label': '结束' })
  const save = () => { if (from.value && to.value) change(group, key, { from: from.value, to: to.value }) }
  from.addEventListener('change', save)
  to.addEventListener('change', save)
  return el('span', { className: 'desk-number' }, from, '到', to)
}

export const settingsView = {
  note: '改了马上生效',
  draw: () => {
    if (!settings) { loadSettings(); return [note('正在读取…')] }
    if (settings.error) return [note(settings.error), button('再试一次', loadSettings)]
    const offline = ui.core.status !== 'ready'
    const blocks = [
      offline ? note('核心没连上，现在不能改设置。连上后就可以。') : null,
      block('你',
        setting('names', 'human', '你的名字', '成员这样称呼你', text)),
      some('成员自己说话',
        setting('autonomy', 'unattended_proactive_enabled', '安静时可以自己开话题', '关着时，你说话照常有人回', toggle),
        setting('autonomy', 'quiet_hours', '休息时段', '这段时间不自己开话题', quiet),
        setting('autonomy', 'idle_first_minutes', '安静多久后可以开话题', '', number(2, 120, '分钟')),
        setting('autonomy', 'idle_max_minutes', '没人接话时，最长隔多久再试', '每次没人开口，等待时间加倍，到这里为止', number(10, 1440, '分钟')),
        setting('autonomy', 'hard_cap_percent', '额度用到多少就不再自己说话', '任一时段到了就停，你说话照常有人回', number(50, 95, '%')),
        setting('autonomy', 'budget_mode', '平时怎么用额度', '', choice({ pace: '按时间慢慢用', cap_only: '只看上限' })),
        setting('autonomy', 'budget_floor_percent', '额度刚刷新时先给多少', '', number(0, 20, '%')),
        setting('autonomy', 'stale_minutes', '读数多久没更新就当没读到', '', number(5, 60, '分钟'))),
      block('提醒',
        setting('notify', 'desktop', '桌面通知', '关掉后，要你批准或决定的事仍会在目录里提示', toggle),
        setting('notify', 'rooms', '房间里的日常讨论', '', choice({ dot: '只在目录里点一下', none: '不提示' })),
        setting('notify', 'member_rooms', '仅成员的房间也提示我', '', toggle)),
      some('应用',
        setting('app', 'open_at_login', '开机时启动', '', toggle),
        setting('app', 'close_to_tray', '关窗口后继续在托盘运行', '关着时，关窗口就退出', toggle)),
      settings.data ? block('数据', facts([['存在', settings.data.location], ['占用', `${(settings.data.bytes / 1e6).toFixed(1)} MB`]]), note('记录都在这台电脑。')) : null,
    ].filter(Boolean)
    if (offline) for (const part of blocks) part?.querySelectorAll('input, select, button').forEach((field) => { field.disabled = true })
    return blocks
  },
}

let asked = { text: '', id: '' } // the same request sent twice must not open two rooms
const newRoom = {
  title: '新建房间',
  subtitle: '把一件事单独拿出来说',
  draw: () => {
    const { source } = ui
    const title = el('input', { className: 'desk-field', value: source ? suggestRoomTitle(stripMarkdown(source.body)) : '', maxLength: 40, required: true, placeholder: '比如：周末去哪玩' })
    const summary = el('input', { className: 'desk-field', maxLength: 200, placeholder: '要做什么，一句话' })
    const people = ui.roster.map((entry) => el('label', { className: 'desk-check' }, el('input', { type: 'checkbox', value: entry.member_id, checked: true }), avatar(entry), entry.display_name))
    const closed = el('input', { type: 'checkbox' })
    const submit = async (event) => {
      event.preventDefault()
      const member_ids = people.map((label) => label.firstElementChild).filter((box) => box.checked).map((box) => box.value)
      document.activeElement?.blur()
      const wanted = { title: title.value.trim(), summary: summary.value.trim(), visibility: closed.checked ? 'members' : 'all', member_ids, ...(source ? { source: { space_id: source.space_id, message_id: source.message_id } } : {}) }
      if (asked.text !== JSON.stringify(wanted)) asked = { text: JSON.stringify(wanted), id: generateClientRequestId() }
      const result = await act('createRoom', { client_request_id: asked.id, ...wanted })
      if (!result.ok) return
      if (source) rememberSource(source)
      asked = { text: '', id: '' }
      ui.source = null
      openSpace(result.data.space.space_id)
    }
    return [el('form', { className: 'desk-form', onsubmit: submit },
      source ? el('div', {}, el('p', { className: 'desk-excerpt' }, source.body), note('从这句话开房间。原话留在原处，那里会有进房间的入口。')) : null,
      el('label', {}, '名称', title), el('label', {}, '简介（可以不填）', summary),
      el('fieldset', {}, el('legend', {}, '请谁进来'), people),
      el('label', { className: 'desk-check' }, closed, '只有房间里的成员能看到'),
      row(el('button', { type: 'submit', className: 'btn-primary' }, '建好并打开'), button('取消', () => exitTransientView())))]
  },
}

let platforms = null
let joining = ''
const JOINING = '先在弹出的小窗口里确认。确认后会真的发一句话试一下，最多等一分钟。'
async function join(platform, member_id) {
  if (joining) return
  const wasEmpty = ui.roster.length === 0
  joining = platform
  render()
  const result = await core.connectMember({ platform, ...(member_id ? { member_id } : {}) })
  joining = ''
  platforms = null
  if (!result.ok) { if (result.error !== 'cancelled') say(errorText(result.error)); return render() }
  ui.rejoin = null
  if (ui.view === 'connect') openSpace('lobby'); else load()
  say(wasEmpty ? '接上了！在大厅发第一句话试试。' : '接上了，可以开始聊。')
}
const loadPlatforms = async () => { const result = await core.listPlatforms(); platforms = result.ok ? result.data.platforms : []; render() }

function platformCard(entry) {
  const open = entry.installed && !entry.problem
  const busy = joining === entry.platform
  const help = platformHelp(entry)
  // Someone who was here before comes back as the same member, with the same name and past.
  const back = ui.rejoin ? [ui.rejoin] : (entry.former_member_ids || []).map(memberOf).filter(Boolean)
  const go = (label, member_id, first) => button(label, () => join(entry.platform, member_id), first ? 'btn-primary' : 'btn-secondary', { disabled: Boolean(joining), data: { key: (member_id ? 'back:' + member_id + ':' : 'new:') + entry.platform } })
  return el('article', { className: 'desk-card' + (busy ? ' desk-card--joining' : '') },
    row(el('h3', {}, entry.name), el('span', { className: 'desk-item__state' }, busy ? '正在接入…' : platformState(entry))),
    entry.connected && entry.can_chat ? el('p', {}, '试过了，能和你聊天。') : null,
    !busy && help ? note(help) : null,
    busy ? el('p', { className: 'desk-joining-note' }, `正在接入 ${entry.name}。${JOINING}`) : open ? row(back.map((who, i) => go(`${ui.rejoin ? '用它接回' : '接回'} ${who.display_name}`, who.member_id, !i)), ui.rejoin || entry.connected ? null : go(back.length ? '接成新成员' : '接入', undefined, !back.length)) : null)
}

const connect = {
  title: '接入成员',
  subtitle: '从这台电脑上已经装好的平台里选',
  // What is installed and connected may have changed since the last look.
  opened: () => { platforms = null },
  draw: () => {
    if (!platforms) { loadPlatforms(); return [note('正在查看这台电脑…')] }
    const ordered = sortPlatforms(platforms)
    const anyReady = ordered.some((entry) => entry.installed && !entry.problem && !entry.connected)
    const anyConnected = ordered.some((entry) => entry.connected)
    const intro = !ui.rejoin && !ui.roster.length
      ? el('div', { className: 'desk-connect-intro' }, '接入前会弹一次系统确认窗。新成员默认是「受限」档——改动文件或联网前都会先问你，之后随时可调或断开。')
      : null
    const noneReady = !anyReady && !anyConnected
      ? el('div', { className: 'desk-block desk-connect-none' },
        el('p', {}, '这台电脑上还没检测到可直接接入的平台。'),
        note('先安装并登录支持的 AI 平台（如 Claude、Codex、Antigravity、DeepSeek Harness），完成后点下方「再找一遍」。'))
      : null
    return [intro, noneReady, ...ordered.map(platformCard), row(button('再找一遍', () => { platforms = null; render() }), button('返回', () => exitTransientView()))].filter(Boolean)
  },
}

export const views = { inbox, newRoom, connect, memory: memoryView, workbench: workbenchView }
