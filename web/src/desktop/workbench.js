// Workbench view: what happened while away, who is working on what (N10 five-question summaries),
// and every member's live status and quota at a glance. Built exclusively with el() text nodes.
import { has, memberOf, nameOf, openDirect, openMessage, openPanel, openSpace, openView, reconnectButton, render, spaceOf, titleOf, ui } from './app.js'
import { avatar, button, el } from './dom.js'
import { openMenu } from './menu.js'
import { errorText, memberState, platformName, quotaText, timeText } from './view.js'
import { AVAILABILITY_LABEL, DIGEST_KIND, ROLE_LABEL, WORK_STATE, filterDigest, filterWorks, inboxSummary, quotaLevel, summarizeMemberActivity, verificationText, workCounts } from './workbench-model.js'

const core = window.desktop.core
let data = null
let error = ''
let loading = false
let digestWindow = 'overnight' // 'overnight' | 'day' | 'all'
let workFilter = 'all' // 'all' | 'active' | 'blocked' | 'done'
const expanded = new Set()

async function read() {
  if (!has('getWorkbench') || loading) return
  loading = true
  try {
    const result = await core.getWorkbench()
    if (result?.ok) {
      const next = JSON.stringify(result.data)
      const prev = data ? JSON.stringify(data) : ''
      data = result.data
      error = ''
      if (next !== prev) render()
    } else {
      error = errorText(result?.error)
      render()
    }
  } finally {
    loading = false
  }
}

function goSource(source) {
  if (!source?.space_id) return
  if (source.message_id) openMessage(source.space_id, source.message_id, { fromWorkbench: true })
  else openSpace(source.space_id, { fromWorkbench: true })
}

function digestSection() {
  const all = data?.digest || []
  const items = filterDigest(all, digestWindow)
  const pending = inboxSummary(ui.inbox)
  const windows = [
    ['overnight', '昨晚到现在'],
    ['day', '最近 24 小时'],
    ['all', '全部'],
  ]
  return el('section', { className: 'desk-wb-sec' },
    el('div', { className: 'desk-row desk-wb-sec__head' },
      el('h3', {}, '离开期间发生了什么'),
      el('div', { className: 'desk-memory__pills', role: 'group', 'aria-label': '时间范围' },
        windows.map(([id, label]) => el('button', {
          type: 'button',
          className: 'desk-mem-pill' + (digestWindow === id ? ' is-on' : ''),
          'aria-pressed': String(digestWindow === id),
          data: { key: 'wb-win:' + id },
          onclick: () => { digestWindow = id; render() },
        }, label)))),
    pending.total
      ? el('div', { className: 'desk-wb-inbox' },
        el('span', { className: 'desk-wb-inbox__text' }, `眼下有 ${pending.total} 件需要你过目：${pending.text}`),
        button('去待我处理', () => openView('inbox'), 'btn-primary', { data: { key: 'wb-inbox' } }))
      : el('p', { className: 'desk-note' }, '眼下没有等你批准或决定的事。'),
    items.length
      ? el('ul', { className: 'desk-list desk-wb-digest' }, items.map((entry) => {
        const badge = DIGEST_KIND[entry.kind] || { label: '动态', kind: 'neutral' }
        const who = entry.member_id ? nameOf(entry.member_id) : ''
        const place = entry.space_id ? titleOf(spaceOf(entry.space_id)) : ''
        return el('li', { className: 'desk-wb-event' },
          el('span', { className: 'desk-mem-tag desk-mem-tag--' + badge.kind }, badge.label),
          el('div', { className: 'desk-wb-event__body' },
            el('span', { className: 'desk-wb-event__title' }, entry.title),
            entry.detail ? el('span', { className: 'desk-note' }, entry.detail) : null),
          el('span', { className: 'desk-wb-event__meta' }, [who, place, timeText(entry.created_at)].filter(Boolean).join(' · ')),
          entry.space_id ? button('去看看', () => goSource(entry), 'desk-link', { data: { key: 'wb-ev:' + entry.event_id } }) : null)
      }))
      : el('p', { className: 'desk-note desk-wb-empty' }, '这段时间没有新的协作动态。'),
    el('p', { className: 'desk-note' }, '以上由真实事件汇总，未为此调用模型。'))
}

// The user may hand a matter to someone else or end it. The shell asks again; members settle the rest themselves.
function steer(item) {
  if (!has('controlWork') || item.state === 'verified') return []
  const base = { space_id: item.origin?.space_id || item.space_id, work_id: item.work_id, generation: item.generation }
  const send = async (fields) => {
    const result = await core.controlWork({ ...base, ...fields })
    if (result?.ok) return read()
    if (result?.error !== 'cancelled') { error = errorText(result?.error); render() }
  }
  const others = (ui.roster || []).filter((member) => member.member_id !== item.owner_id && member.state !== 'unavailable')
  return [
    others.length ? button(item.owner_id ? '换人' : '请人接', (event) => openMenu({ anchor: event.currentTarget, opener: event.currentTarget, label: '交给谁',
      items: others.map((member) => ({ label: member.display_name, action: () => send({ action: 'assign', owner_id: member.member_id }) })) }), 'desk-link', { data: { key: 'wb-to:' + item.work_id } }) : null,
    button('结束这件事', () => send({ action: 'close' }), 'desk-link', { data: { key: 'wb-end:' + item.work_id } }),
  ]
}

function workCard(item) {
  const st = WORK_STATE[item.state] || { label: '进行中', kind: 'active' }
  const isOpen = expanded.has(item.work_id)
  const owner = item.owner_id ? (memberOf(item.owner_id) || { member_id: item.owner_id, display_name: nameOf(item.owner_id) }) : null
  const place = item.source?.space_id ? spaceOf(item.source.space_id) : null
  const ver = verificationText(item.verification, nameOf)
  const people = [
    owner
      ? el('span', { className: 'desk-wb-person' }, avatar(owner), el('strong', {}, owner.display_name), el('span', { className: 'desk-wb-role' }, '主责'))
      : el('span', { className: 'desk-wb-person desk-wb-person--vacant' }, '暂无主责（待认领）'),
    ...(item.participants || []).map((p) => {
      const m = memberOf(p.member_id) || { member_id: p.member_id, display_name: nameOf(p.member_id) }
      return el('span', { className: 'desk-wb-person' },
        avatar(m),
        el('span', {}, m.display_name),
        el('span', { className: 'desk-wb-role' }, ROLE_LABEL[p.role] || p.role))
    }),
  ]
  const details = isOpen ? el('dl', { className: 'desk-wb-q5' },
    el('dt', {}, '1. 交什么与判据'),
    el('dd', {}, item.goal || item.title, item.criteria ? el('span', { className: 'desk-note' }, `（判据：${item.criteria}）`) : null),
    el('dt', {}, '2. 谁接了哪部分'),
    el('dd', {},
      owner ? `${owner.display_name}（主责）` : '暂无主责',
      ...(item.participants || []).map((p) => `；${nameOf(p.member_id)}（${ROLE_LABEL[p.role] || p.role}${p.note ? '：' + p.note : ''}）`)),
    el('dt', {}, '3. 卡点与下一步'),
    el('dd', {}, item.blocker
      ? [
        `卡在：${item.blocker.reason}`,
        item.blocker.actionable_step ? `。现在可先做：${item.blocker.actionable_by ? nameOf(item.blocker.actionable_by) + ' — ' : ''}${item.blocker.actionable_step}` : '',
        item.blocker.checked_at ? `（最后核对 ${timeText(item.blocker.checked_at)}）` : '',
      ].join('')
      : [item.progress, item.next_step ? `下一步：${item.next_step}` : ''].filter(Boolean).join('；') || '正常推进中'),
    el('dt', {}, '4. 版本与核验'),
    el('dd', {}, [item.version ? `当前版本 ${item.version}` : '', ver.text].filter(Boolean).join(' · ')),
    el('dt', {}, '5. 产物与证据'),
    el('dd', {}, item.artifacts?.length
      ? el('div', { className: 'desk-wb-arts' }, item.artifacts.map((art) => el('button', {
        type: 'button',
        className: 'desk-wb-art',
        disabled: art.availability === 'unavailable' || !art.space_id,
        onclick: () => goSource(art),
      },
        el('span', { className: 'desk-wb-art__name' }, art.name + (art.version ? ` ${art.version}` : '')),
        el('span', { className: 'desk-wb-art__avail' }, AVAILABILITY_LABEL[art.availability] || '待查'))))
      : '暂无独立产物，过程留在原对话中')) : null

  return el('article', {
    className: 'desk-card desk-wb-work' + (item.state === 'blocked' ? ' desk-memory--disputed' : ''),
    data: { motion: 'wb-work:' + item.work_id, workId: item.work_id },
  },
    el('div', { className: 'desk-row desk-wb-work__head' },
      el('span', { className: 'desk-mem-tag desk-mem-tag--' + st.kind }, st.label),
      el('h4', { className: 'desk-wb-work__title' }, item.title),
      place ? button(titleOf(place), () => openSpace(place.space_id, { fromWorkbench: true }), 'desk-link', { data: { key: 'wb-sp:' + item.work_id } }) : null,
      el('span', { className: 'desk-item__state' }, timeText(item.updated_at))),
    el('div', { className: 'desk-row desk-wb-people' }, people),
    item.blocker
      ? el('p', { className: 'desk-problem' }, `卡在：${item.blocker.reason}${item.blocker.actionable_step ? ` · 可先做：${item.blocker.actionable_step}` : ''}`)
      : el('p', { className: 'desk-note' }, [item.progress, item.next_step ? `下一步：${item.next_step}` : ''].filter(Boolean).join(' · ')),
    el('p', { className: 'desk-wb-ver desk-wb-ver--' + ver.kind },
      item.version ? `${item.version} · ` : '',
      ver.text),
    details,
    el('div', { className: 'desk-row desk-wb-work__acts' },
      button(isOpen ? '收起详情' : '展开详情', () => {
        if (isOpen) expanded.delete(item.work_id)
        else expanded.add(item.work_id)
        render()
      }, 'desk-link', { data: { key: 'wb-exp:' + item.work_id } }),
      item.source ? button('看原话', () => goSource(item.source), 'desk-link', { data: { key: 'wb-src:' + item.work_id } }) : null,
      ...steer(item),
      place ? button('进房间', () => openSpace(place.space_id, { fromWorkbench: true }), 'desk-link', { data: { key: 'wb-go:' + item.work_id } }) : null))
}

function worksSection() {
  const works = data?.works || []
  const counts = workCounts(works)
  const shown = filterWorks(works, workFilter)
  const tabs = [
    ['all', `全部 ${counts.all}`],
    ['active', `进行中 ${counts.active}`],
    ['blocked', '卡住了', counts.blocked],
    ['done', `已交回 ${counts.done}`],
  ]
  return el('section', { className: 'desk-wb-sec' },
    el('div', { className: 'desk-row desk-wb-sec__head' },
      el('h3', {}, '谁在做什么'),
      el('div', { className: 'desk-memory__pills', role: 'group', 'aria-label': '事项筛选' },
        tabs.map(([id, label, alertCount = 0]) => el('button', {
          type: 'button',
          className: 'desk-mem-pill' + (workFilter === id ? ' is-on' : '') + (alertCount > 0 ? ' has-alert' : ''),
          'aria-pressed': String(workFilter === id),
          data: { key: 'wb-wf:' + id },
          onclick: () => { workFilter = id; render() },
        }, label, alertCount > 0 ? el('span', { className: 'desk-mem-pill__count' }, String(alertCount)) : null)))),
    shown.length
      ? el('div', { className: 'desk-wb-works' }, shown.map(workCard))
      : el('p', { className: 'desk-note desk-wb-empty' }, '这一类目前没有进行中的事项。'))
}

function quotaLine(entry) {
  const view = quotaText(entry)
  const level = quotaLevel(view.percent)
  return el('div', { className: 'desk-wb-qrow' },
    el('div', { className: 'desk-wb-qrow__top' },
      el('span', {}, view.label),
      el('span', { className: 'desk-wb-qval desk-wb-qval--' + level }, view.value)),
    view.percent === null
      ? el('span', { className: 'desk-note' }, '暂未读到，不影响对话')
      : el('div', { className: 'desk-bar desk-bar--' + level, 'aria-hidden': 'true' }, el('span', { style: `width: ${view.percent}%` })),
    view.at ? el('span', { className: 'desk-wb-qat' }, view.at) : null)
}

function membersSection() {
  const works = data?.works || []
  const activity = data?.member_activity || {}
  return el('section', { className: 'desk-wb-sec' },
    el('div', { className: 'desk-row desk-wb-sec__head' },
      el('h3', {}, '全员状态与额度'),
      el('span', { className: 'desk-note' }, `共 ${ui.roster.length} 位成员`)),
    ui.roster.length
      ? el('div', { className: 'desk-wb-grid' }, ui.roster.map((member) => {
        const stateKind = member.state === 'unavailable' ? 'danger' : member.state === 'busy' ? 'warn' : member.state === 'ready' ? 'ok' : 'muted'
        const nowText = summarizeMemberActivity(member, works, activity)
        return el('article', { className: 'desk-card desk-wb-member', data: { motion: 'wb-m:' + member.member_id } },
          el('div', { className: 'desk-row desk-wb-member__head' },
            avatar(member),
            el('div', { className: 'desk-wb-member__id' },
              el('strong', {}, member.display_name),
              el('span', { className: 'desk-note' }, platformName(member.platform))),
            el('span', { className: 'desk-mem-tag desk-mem-tag--' + stateKind }, memberState(member))),
          el('p', { className: 'desk-wb-member__now' }, nowText),
          member.quota?.length
            ? el('div', { className: 'desk-wb-quotas' }, member.quota.map(quotaLine))
            : el('p', { className: 'desk-note' }, '额度：未读到'),
          el('div', { className: 'desk-row desk-wb-member__acts' },
            button('私聊', () => openDirect(member.member_id), 'desk-link', { data: { key: 'wb-dm:' + member.member_id } }),
            button('详情', () => openPanel('member', member.member_id), 'desk-link', { data: { key: 'wb-info:' + member.member_id } }),
            reconnectButton(member)))
      }))
      : el('p', { className: 'desk-note desk-wb-empty' }, '还没有接入成员。'))
}

export const workbenchView = {
  title: '工作台',
  subtitle: '昨晚发生了什么、谁在做什么、全员额度一眼看清',
  opened: () => { read() },
  refresh: () => { read() },
  draw: () => {
    if (!data && !error) {
      read()
      return [el('p', { className: 'desk-note' }, '正在汇总工作台…')]
    }
    return [
      error ? el('p', { className: 'desk-problem', role: 'alert' }, error) : null,
      digestSection(),
      worksSection(),
      membersSection(),
    ].filter(Boolean)
  },
}
