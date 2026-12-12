// Side panels (member, space, message) and full views (inbox, settings, new room, connect).
import { generateClientRequestId } from '../draft-store.js'
import { act, has, memberOf, nameOf, openDirect, openMessage, openPanel, openSpace, openView, render, say, spaceOf, titleOf, ui } from './app.js'
import { avatar, button, el } from './dom.js'
import * as motion from './motion.js'
import { INBOX, TIERS, deliveryDetail, errorText, madeBy, platformName, memberProblem, memberState, nativeText, quotaText, timeText } from './view.js'

const core = window.desktop.core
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
  const save = async (value) => { document.activeElement?.blur(); await act('updateMember', { member_id: member.member_id, display_name: value }) }
  return el('form', { className: 'desk-row', onsubmit: (event) => { event.preventDefault(); save(field.value) } }, field, el('button', { type: 'submit', className: 'btn-secondary' }, '改名'),
    member.default_name && member.default_name !== member.display_name ? button('用默认名', () => save(null), 'desk-link') : null)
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
        row(spaceOf()?.kind === 'direct' && here ? null : button('私聊', () => openDirect(id), 'btn-primary'),
          has('updateMember') && ['ready', 'busy', 'paused'].includes(who.state) ? button(who.state === 'paused' ? '恢复' : '先别参与', () => act('updateMember', { member_id: id, paused: who.state !== 'paused' })) : null)),
      who.tier || who.native_permissions ? block('能做什么', who.tier ? tierPicker(who) : null, note(nativeText(who))) : null,
      who.quota?.length ? block('额度', who.quota.map(quotaRow)) : null,
      binding || who.platform ? block('接入', facts([['平台', platformName(who.platform)], ['会话', binding?.title], ['用法', binding && (binding.exclusive ? '只给枢间用' : '你在平台里也在用')], ['授权到', binding?.expires_at && timeText(binding.expires_at)]]), binding && !binding.exclusive ? note('共用的会话里原来的内容，对方在这里说话时也知道。') : null) : null,
      has('updateMember') ? block('名字', nameForm(who)) : null,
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

function space(id) {
  const here = spaceOf(id)
  if (!here) return null
  const room = here.kind === 'room'
  const closed = here.state === 'archived'
  const outside = room && !closed ? ui.roster.filter((entry) => !here.member_ids.includes(entry.member_id)) : []
  const change = (label, fields) => button(label, () => act('updateSpace', { space_id: id, ...fields }))
  const move = (label, action, entry) => button(label, () => act('updateSpace', { space_id: id, action, member_id: entry.member_id }), 'desk-link', { 'aria-label': `${label}：${entry.display_name}`, data: { key: `${action}:${entry.member_id}` } })
  const person = (entry, state, action) => el('li', { className: 'desk-person' }, el('button', { type: 'button', className: 'desk-item', data: { key: 'p:' + entry.member_id }, onclick: () => openPanel('member', entry.member_id) }, avatar(entry), el('span', { className: 'desk-item__name' }, entry.display_name), state ? el('span', { className: 'desk-item__state' }, state) : null), action)
  return {
    title: titleOf(here),
    nodes: [
      here.summary ? block('', el('p', {}, here.summary)) : null,
      block('成员', ui.members.length ? el('ul', { className: 'desk-list' }, ui.members.map((entry) => person(entry, memberState(entry), room && !closed ? move('请出去', 'leave', entry) : null))) : note('还没有成员')),
      outside.length ? block('不在这里', el('ul', { className: 'desk-list' }, outside.map((entry) => person(entry, '', move('请进来', 'invite', entry)))), note('请进来以后，能看到这里说过的话。')) : null,
      room ? block('房间', facts([['谁能看', here.visibility === 'members' ? '房间里的成员和你' : '所有成员'], ['来历', [madeBy(here, ui.human.member_id, nameOf), here.source ? button('看原话', () => openMessage(here.source.space_id, here.source.message_id), 'desk-link') : null]]]),
        closed ? null : titleForm(here)) : null,
      room && !closed ? block('提醒', el('label', { className: 'desk-check' }, el('input', { type: 'checkbox', checked: !here.quiet, data: { key: 'quiet' }, onchange: (event) => act('updateSpace', { space_id: id, quiet: !event.target.checked }) }), '有新动静时在目录里提示'), note('要你批准或决定的事不受影响，照常提醒。')) : null,
      room ? block('管理', row(closed ? change('重新打开', { action: 'reopen' }) : [change(here.pinned ? '取消置顶' : '置顶', { pinned: !here.pinned }), here.state === 'paused' ? change('恢复', { action: 'resume' }) : change('暂停', { action: 'pause' }), change('归档', { action: 'archive' })]),
      note('暂停：成员不再在这里继续，手上正在做的用消息下面的按钮停。归档：只能看，随时可以重新打开，记录不会删。')) : null,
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
  open: (item) => button('去看那条', () => openMessage(item.space_id, item.message_id), 'btn-primary'),
}

const inbox = {
  title: '待我处理',
  subtitle: '要你批准、决定或看一眼的事都在这里',
  draw: () => (ui.inbox.length ? ui.inbox.map((item) => el('article', { className: 'desk-card', data: { motion: 'inbox:' + item.item_id } },
    row(el('span', { className: 'desk-kind desk-kind--' + item.kind }, INBOX[item.kind] || '提醒'), item.space_id ? el('button', { type: 'button', className: 'desk-link', data: { key: 'in:' + item.item_id }, onclick: () => openSpace(item.space_id) }, titleOf(spaceOf(item.space_id))) : null, el('span', { className: 'desk-item__state' }, item.created_at ? timeText(item.created_at) : '')),
    el('h3', {}, item.title), el('p', {}, item.why), row((item.actions || []).map((action) => INBOX_ACTION[action]?.(item))))) : [el('p', { className: 'desk-empty' }, '现在没有要你处理的事。')]),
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

function setting(group, key, label, about, control) {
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
      block('成员自己说话',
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
      block('应用',
        setting('app', 'open_at_login', '开机时启动', '', toggle),
        setting('app', 'close_to_tray', '关窗口后继续在托盘运行', '关着时，关窗口就退出', toggle)),
      settings.data ? block('数据', facts([['存在', settings.data.location], ['占用', `${(settings.data.bytes / 1e6).toFixed(1)} MB`]]), note('记录都在这台电脑。')) : null,
    ]
    if (offline) for (const part of blocks) part?.querySelectorAll('input, select, button').forEach((field) => { field.disabled = true })
    return blocks
  },
}

let asked = { text: '', id: '' } // the same request sent twice must not open two rooms
const newRoom = {
  title: '新建房间',
  subtitle: '把一件事单独拿出来说',
  draw: () => {
    const title = el('input', { className: 'desk-field', maxLength: 40, required: true, placeholder: '比如：周末去哪玩' })
    const summary = el('input', { className: 'desk-field', maxLength: 200, placeholder: '要做什么，一句话' })
    const people = ui.roster.map((entry) => el('label', { className: 'desk-check' }, el('input', { type: 'checkbox', value: entry.member_id, checked: true }), avatar(entry), entry.display_name))
    const closed = el('input', { type: 'checkbox' })
    const { source } = ui
    const submit = async (event) => {
      event.preventDefault()
      const member_ids = people.map((label) => label.firstElementChild).filter((box) => box.checked).map((box) => box.value)
      document.activeElement?.blur()
      const wanted = { title: title.value.trim(), summary: summary.value.trim(), visibility: closed.checked ? 'members' : 'all', member_ids, ...(source ? { source: { space_id: source.space_id, message_id: source.message_id } } : {}) }
      if (asked.text !== JSON.stringify(wanted)) asked = { text: JSON.stringify(wanted), id: generateClientRequestId() }
      const result = await act('createRoom', { client_request_id: asked.id, ...wanted })
      if (!result.ok) return
      asked = { text: '', id: '' }
      ui.source = null
      openSpace(result.data.space.space_id)
    }
    return [el('form', { className: 'desk-form', onsubmit: submit },
      source ? el('div', {}, el('p', { className: 'desk-excerpt' }, source.body), note('从这句话开房间。原话留在原处，那里会有进房间的入口。')) : null,
      el('label', {}, '名称', title), el('label', {}, '简介（可以不填）', summary),
      el('fieldset', {}, el('legend', {}, '请谁进来'), people),
      el('label', { className: 'desk-check' }, closed, '只有房间里的成员能看到'),
      row(el('button', { type: 'submit', className: 'btn-primary' }, '建好并打开'), button('取消', () => openView('space'))))]
  },
}

let platforms = null
let joining = ''
const loadPlatforms = async () => { const result = await core.listPlatforms(); platforms = result.ok ? result.data.platforms : []; render() }

function platformCard(entry) {
  const state = entry.connected ? '已接入' : entry.installed ? '已安装，还没接入' : entry.problem || '没找到'
  const join = async (session_ref) => {
    joining = entry.platform
    render()
    const result = await core.connectMember({ platform: entry.platform, session_ref })
    joining = ''
    if (result.ok) { platforms = null; openSpace('lobby') } else { say('没有接上。没有改动你的平台，可以再试。'); render() }
  }
  return el('article', { className: 'desk-card' },
    row(el('h3', {}, entry.name), el('span', { className: 'desk-item__state' }, state)),
    entry.installed ? el('p', {}, `${entry.can_chat ? '能和你聊天' : '还不能聊天'}；${entry.can_act ? '能在电脑上做事，做什么要看你给的权限' : '现在只能聊天，不能在电脑上做事'}。`) : null,
    entry.installed && !entry.connected ? joining === entry.platform ? note('正在接入，会真的发一句话试一下…') : [
      row(button('新开一个会话（推荐）', () => join(null), 'btn-primary', { data: { key: 'new:' + entry.platform } }), entry.sessions.map((session) => button(`用「${session.title}」`, () => join(session.ref), 'btn-secondary', { data: { key: 'old:' + session.ref } }))),
      note('新会话只给枢间用，最干净。用已有的会话，它里面原来的内容也会跟着进来。'),
    ] : null)
}

const connect = {
  title: '接入成员',
  subtitle: '从这台电脑上已经装好的平台里选',
  draw: () => {
    if (!platforms) { loadPlatforms(); return [note('正在查看这台电脑…')] }
    return [...platforms.map(platformCard), button('再找一遍', () => { platforms = null; render() })]
  },
}

export const views = { inbox, newRoom, connect }
