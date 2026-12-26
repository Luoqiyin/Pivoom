// Workbench, one page for each thing it is for: goals, tasks (what waits for the user, what members are at, what has not
// begun, what should be checked, what was set aside and what is over), ideas, timers, what happened, and the members.
// Built exclusively with el() text nodes.
import { filesOf, has, memberOf, nameOf, openDirect, openMessage, openPanel, openSpace, openView, post, reconnectButton, render, say, spaceOf, titleOf, ui } from './app.ts'
import { avatar, button, el } from './dom.ts'
import { icon, iconButton } from './icons.ts'
import { inboxCards, otherMatters } from './inbox-cards.ts'
import { infoTip } from './tips.ts'
import { openMenu } from './menu.js'
import { readSchedules, schedulesAsking, schedulesSection } from './schedules.ts'
import { BENCH_PAGES, benchPage, placesOf, setBenchPage } from './board-model.ts'
import { boardNow, boardProblem, goalCardsAsking, goalChip, goalsPage, ideasPage, newTodo, onBoardMoved, readBoard, shelvedSection, todoCard, todoForm, workTools } from './board-view.ts'
import { awayButton, folderButton, folderNotice } from './folders.ts'
import { usageOf } from './models.ts'
import { processBody } from './process.ts'
import { liveText, sinceText } from './process-text.ts'
import { costText, deliveryText, errorText, memberState, platformName, quotaRows, timeText } from './view.js'
import { stripMarkdown } from './markdown.js'
import { heldUpBy, stepPassed, stepsByProject } from './project-model.ts'
import { list, t, tr } from '../i18n/index.ts'
import { DIGEST_KIND, ROLE_LABEL, benchGroups, reviewActions, reviewChoices, reviewStopped, filterDigest, itemsSettled, memberActivities, quotaLevel, standing, waitsForUser } from './workbench-model.js'

const core = window.desktop.core
const HERE = { fromWorkbench: true }
let data = null
let error = ''
let loading = false
let digestWindow = 'overnight' // 'overnight' | 'day' | 'all'
let digestAll = false
let overOpen = false
// What waits for the user beyond the first few stays folded, so what is under way is seen as well.
const FIRST = 3
let yoursOpen = false
let onlyAt = '' // the one place the tasks and ideas shown belong to
const DIGEST_SHOWN = 6
const STEP_EVERY = 700
let stepping = null
const expanded = new Set()
const steps = new Map() // turn → the newest thing its member said or did
const opened = new Map() // turn → what is shown of it once opened
const asked = new Map() // matter → what the user has just asked for, until the matter moves on

const turnsOf = (bench) => [...(bench?.running || []), ...(bench?.works || []).flatMap((item) => item.live.map((turn) => ({ ...turn, space_id: item.space_id })))]

async function readSteps(space_id = null) {
  if (!has('listProcess')) return
  const turns = turnsOf(data)
  for (const id of opened.keys()) if (!turns.some((turn) => turn.attempt_id === id)) opened.delete(id)
  const spaces = [...new Set(turns.map((turn) => turn.space_id))].filter((id) => !space_id || id === space_id)
  await Promise.all(spaces.map(async (id) => {
    const result = await core.listProcess({ space_id: id, live: true })
    if (result?.ok) for (const item of result.data.items) steps.set(item.attempt_id, item)
  }))
  await Promise.all(turns.filter((turn) => opened.has(turn.attempt_id) && spaces.includes(turn.space_id)).map(readTurn))
}

async function readTurn({ space_id, attempt_id }) {
  const result = await core.readProcess({ space_id, attempt_id })
  const one = opened.get(attempt_id)
  if (!one) return
  if (result?.ok) one.view = { ...result.data.process, translator: result.data.translator }
  else one.view ??= null
}

async function read() {
  if (!has('getWorkbench') || loading) return
  loading = true
  try {
    const result = await core.getWorkbench()
    if (result?.ok) {
      data = result.data
      error = ''
      await readSteps()
    } else error = errorText(result?.error)
    render()
  } finally {
    loading = false
  }
}

function goSource(source) {
  if (!source?.space_id) return
  if (source.message_id) openMessage(source.space_id, source.message_id, HERE)
  else openSpace(source.space_id, HERE)
}

function digestSection() {
  const all = data?.digest || []
  const items = filterDigest(all, digestWindow)
  const windows = [
    ['overnight', t('bench.ui.window.overnight')],
    ['day', t('bench.ui.window.day')],
    ['all', t('bench.ui.window.all')],
  ]
  return el('section', { className: 'desk-wb-sec' },
    el('div', { className: 'desk-row desk-wb-sec__head' },
      el('div', { className: 'desk-wb-sec__title' }, el('h3', {}, t('bench.ui.digest_title')), infoTip(t('bench.ui.real_events'), t('bench.ui.digest_title'))),
      el('div', { className: 'desk-memory__pills', role: 'group', 'aria-label': t('bench.ui.time_range') },
        windows.map(([id, label]) => el('button', {
          type: 'button',
          className: 'desk-mem-pill' + (digestWindow === id ? ' is-on' : ''),
          'aria-pressed': String(digestWindow === id),
          data: { key: 'wb-win:' + id },
          onclick: () => { digestWindow = id; digestAll = false; render() },
        }, label)))),
    items.length
      ? el('ul', { className: 'desk-list desk-wb-digest' }, (digestAll ? items : items.slice(0, DIGEST_SHOWN)).map((entry) => {
        const badge = DIGEST_KIND[entry.kind] || { label: t('bench.digest.fallback'), kind: 'neutral' }
        const who = entry.member_id ? nameOf(entry.member_id) : ''
        const place = entry.space_id ? titleOf(spaceOf(entry.space_id)) : ''
        return el('li', { className: 'desk-wb-event' },
          el('span', { className: 'desk-mem-tag desk-mem-tag--' + badge.kind }, badge.label),
          el('div', { className: 'desk-wb-event__body' },
            el('span', { className: 'desk-wb-event__title' }, entry.title ? tr(entry.title) : t('bench.ui.wordless')),
            entry.detail ? el('span', { className: 'desk-note' }, entry.detail) : null),
          el('span', { className: 'desk-wb-event__meta' }, [who, place, timeText(entry.created_at)].filter(Boolean).join(' · ')),
          entry.space_id ? button(t('bench.ui.take_a_look'), () => goSource(entry), 'desk-act', { data: { key: 'wb-ev:' + entry.event_id } }) : null)
      }))
      : el('p', { className: 'desk-note desk-wb-empty' }, t('bench.ui.no_activity')),
    items.length > DIGEST_SHOWN
      ? el('div', { className: 'desk-row' }, button(digestAll ? t('bench.ui.fewer_events') : t('bench.ui.more_events', { count: items.length - DIGEST_SHOWN }), () => { digestAll = !digestAll; render() }, 'desk-act', { data: { key: 'wb-ev-more' } }))
      : null)
}

const send = async (item, fields) => {
  const result = await core.controlWork({ space_id: item.space_id, work_id: item.work_id, generation: item.generation, ...fields })
  if (result?.ok) return read()
  if (result?.error !== 'cancelled') { error = errorText(result?.error); render() }
}
const chooseFrom = (members, label, pick) => (event) => openMenu({ anchor: event.currentTarget, opener: event.currentTarget, label, items: members.map((member) => ({ label: member.display_name, action: () => pick(member) })) })
// Who else could take it on or look it over: the members of the place it belongs to.
const othersFor = (item) => {
  const place = spaceOf(item.space_id)
  return ui.roster.filter((member) => member.member_id !== item.owner_id && member.state !== 'unavailable' && (place?.kind === 'lobby' || place?.member_ids?.includes(member.member_id)))
}
// Said in the place the matter belongs to, as the user's own message: the member reads it there and answers there.
function ask(item, member, body, told) {
  post({ space_id: item.space_id, member_id: member.member_id, body, reply_to_message_id: item.result?.message_id ?? item.source.message_id })
  asked.set(item.work_id, { at: item.updated_at, text: told })
  say(told)
}

// The user may hand a matter to someone else or end it. The shell asks again; members settle the rest themselves.
function handOver(item, className = 'desk-icon') {
  const others = has('controlWork') ? othersFor(item) : []
  if (!others.length) return null
  const pick = chooseFrom(others, t('bench.ui.assign_who'), (member) => send(item, { action: 'assign', owner_id: member.member_id }))
  const key = { data: { key: 'wb-to:' + item.work_id } }
  return className === 'desk-icon' ? iconButton('people', t('bench.ui.reassign'), pick, className, key) : button(t(item.owner_id ? 'bench.ui.reassign_now' : 'bench.ui.ask_someone'), pick, className, key)
}

// The one or two things that move this matter on, by where it stands.
function movesOf(item, group) {
  const plan = item.plan ? item : (data?.works || []).find((work) => work.work_id === item.step?.project_id)
  const again = item.stuck && plan ? button(t(item.stuck === 'needs_ok' ? 'board.allow' : 'bench.ui.go_on'), () => send(item, { action: 'resume' }), 'btn-secondary', { data: { key: 'wb-again:' + item.work_id } }) : null
  if (group === 'yours' && !reviewStopped(item)) return [handOver(item, 'btn-primary'), again]
  // The steps of a plan are called by Pivoom itself.
  if (group === 'doing' && plan) return []
  const owner = memberOf(item.owner_id)
  const title = tr(item.title)
  const pending = asked.get(item.work_id)?.at === item.updated_at
  const open = spaceOf(item.space_id)?.state === 'active'
  if (group === 'doing') {
    if (item.live.length || item.offered_to || !owner || pending || !open) return []
    if (owner.state === 'unavailable') return [reconnectButton(owner)]
    return [button(t('bench.ui.go_on'), () => ask(item, owner, t('bench.ui.go_on_body', { title }), t('bench.ui.go_on_told', { name: owner.display_name })), 'btn-secondary', { data: { key: 'wb-on:' + item.work_id } })]
  }
  const others = pending || !open || !has('controlWork') ? [] : reviewChoices(item, othersFor(item))
  const doIt = has('controlWork')
  const offer = {
    see: () => item.result || item.source ? button(t('bench.ui.see_result'), () => goSource({ space_id: item.space_id, message_id: item.result?.message_id ?? item.source.message_id }), 'btn-primary', { data: { key: 'wb-see:' + item.work_id } }) : null,
    check: () => others.length ? button(t('bench.ui.ask_check'), chooseFrom(others, t('bench.ui.check_who'), (member) => send(item, { action: 'check', member_id: member.member_id, result_message_id: item.result.message_id })), 'btn-secondary', { data: { key: 'wb-check:' + item.work_id } }) : null,
    go_on: () => owner && owner.state !== 'unavailable' && !pending && open ? button(t('bench.ui.go_on'), () => ask(item, owner, t('bench.ui.go_on_body', { title }), t('bench.ui.go_on_told', { name: owner.display_name })), 'btn-secondary', { data: { key: 'wb-on:' + item.work_id } }) : null,
    hand_over: () => handOver(item, 'btn-secondary'),
    accept: () => doIt ? button(t('bench.ui.accept'), () => send(item, { action: 'close' }), 'btn-secondary', { data: { key: 'wb-ok:' + item.work_id } }) : null,
    end: () => doIt ? button(t('bench.ui.end_work'), () => send(item, { action: 'close' }), 'btn-secondary', { data: { key: 'wb-ok:' + item.work_id } }) : null,
  }
  return reviewActions(item).map((name) => offer[name]())
}

// A member at it this moment: what it says or does now, how long it has been going on, and the steps so far on request.
function liveLine(turn) {
  const { attempt_id: id, member_id, space_id } = turn
  const who = memberOf(member_id) || { member_id, display_name: nameOf(member_id) }
  const item = steps.get(id)
  const asking = ui.waiting.some((entry) => entry.attempt_id === id)
  const one = opened.get(id)
  const words = el('span', { className: 'desk-live__text' }, liveText(item, asking))
  const started = item?.started_at ?? turn.created_at ?? ''
  const told = Boolean(item && item.steps + item.speeches)
  const label = one ? t('chat.process.hide') : t('chat.process.show')
  const toggle = async () => {
    if (one) opened.delete(id)
    else opened.set(id, { all: false, view: undefined })
    render()
    if (!one) { await readTurn({ space_id, attempt_id: id }); render() }
  }
  return el('div', { className: 'desk-wb-live' + (asking || item?.state === 'waiting' ? ' desk-live--waiting' : ''), data: { live: id } },
    el('span', { className: 'desk-wb-person' }, avatar(who), el('strong', {}, who.display_name)),
    told ? el('button', { type: 'button', className: 'desk-process__toggle', 'aria-expanded': String(Boolean(one)), 'aria-label': label, title: label, data: { key: 'wb-p:' + id }, onclick: toggle }, icon('chevronRight', 14), words) : words,
    started ? el('span', { className: 'desk-live__time', data: { started, last: item?.last_activity_at ?? '' } }, sinceText(started, item?.last_activity_at, Date.now())) : null,
    one ? processBody(one.view, { core, say, errorText, all: one.all, showAll: () => { one.all = true; render() }, onRedraw: render }) : null)
}

// The items this matter must deliver: where each came from, how the owner marked it, and what a checker found.
function checklistView(item) {
  const items = item.checklist?.items || []
  const list = items.length
    ? el('ol', { className: 'desk-wb-checklist' }, items.map((entry) => el('li', { className: 'desk-wb-check desk-wb-check--' + (entry.mark || 'none') },
      el('span', { className: 'desk-wb-check__mark' }, t('work.mark.' + (entry.mark || 'none'))),
      el('span', { className: 'desk-wb-check__text' }, entry.text || '—'),
      el('span', { className: 'desk-note' }, [
        t('work.source.' + entry.source),
        entry.reason ? t('bench.ui.label_value', { label:t('work.reason'), value:entry.reason }) : '',
        entry.evidence ? t('bench.ui.label_value', { label:t('work.evidence'), value:entry.evidence }) : '',
        entry.review ? entry.review.findings ? t('bench.ui.label_value', { label:t('work.review.' + entry.review.status), value:entry.review.findings }) : t('work.review.' + entry.review.status) : '',
      ].filter(Boolean).join(' · ')))))
    : el('p', { className: 'desk-note' }, t('work.checklist_empty'))
  if (!has('controlWork') || item.state === 'verified' || item.state === 'closed') return [list]
  const field = el('input', { type: 'text', className: 'desk-field', maxLength: 240, placeholder: t('work.add_item_hint'), 'aria-label': t('work.add_item') })
  const submit = async (event) => {
    event.preventDefault()
    const text = field.value.trim()
    if (!text) return
    const result = await core.controlWork({ action: 'add_item', space_id: item.space_id, work_id: item.work_id, generation: item.generation, text })
    if (result?.ok) { field.value = ''; return read() }
    error = errorText(result?.error); render()
  }
  return [list, el('form', { className: 'desk-row desk-wb-additem', onsubmit: submit }, field, button(t('work.add_item'), null, 'btn-secondary', { type: 'submit' }))]
}

const placeLink = (space_id, key) => (spaceOf(space_id) ? button(titleOf(spaceOf(space_id)), () => openSpace(space_id, HERE), 'desk-act', { lead: icon(spaceOf(space_id).kind === 'direct' ? 'chat' : 'room', 14), data: { key } }) : null)

const TAG = { planned: ['bench.state.planned', 'neutral'], active: ['bench.state.active', 'active'], blocked: ['bench.state.blocked', 'warn'], partial: ['bench.state.partial', 'warn'], claimed: ['bench.state.claimed', 'neutral'], verified: ['bench.state.verified', 'ok'], closed: ['bench.state.closed', 'neutral'] }
function tagOf(item) {
  if (reviewStopped(item)) return [t('bench.state.decision'), 'warn']
  if (item.checking) return [t('bench.state.checking'), 'active']
  if (item.state === 'active' && !item.owner_id) return [t('bench.state.unowned'), 'warn']
  if (item.state === 'active' && !item.live.length) return [t('bench.state.resting'), 'neutral']
  const [key, kind] = item.live.length ? TAG.active : TAG[item.state]
  return [t(key), kind]
}

function workCard(item, group) {
  const isOpen = expanded.has(item.work_id)
  const [label, kind] = tagOf(item)
  const stand = standing(item, nameOf)
  const pending = asked.get(item.work_id)
  const told = pending?.at === item.updated_at && !item.live.length ? pending.text : ''
  const { total, settled } = itemsSettled(item)
  const helpers = item.participants.filter((p) => !item.live.some((turn) => turn.member_id === p.member_id))
  const owner = memberOf(item.owner_id)
  const next = group !== 'over' && item.next_step && item.next_step !== item.blocker?.reason ? item.next_step : ''
  return el('article', { className: 'desk-card desk-wb-work desk-wb-work--' + group, data: { motion: 'wb-work:' + item.work_id, workId: item.work_id } },
    el('div', { className: 'desk-wb-work__head' },
      el('span', { className: 'desk-mem-tag desk-mem-tag--' + kind }, label),
      el('h4', { className: 'desk-wb-work__title' }, tr(item.title)),
      el('div', { className: 'desk-wb-work__tools' },
        iconButton('quote', t('bench.ui.view_source'), () => goSource(item.origin), 'desk-icon', { data: { key: 'wb-src:' + item.work_id } }),
        folderButton(item, item.work_id),
        group === 'doing' ? handOver(item) : null,
        workTools(item),
        (group === 'doing' || group === 'yours') && !reviewStopped(item) && has('controlWork') ? iconButton('check', t('bench.ui.end_work'), () => send(item, { action: 'close' }), 'desk-icon', { data: { key: 'wb-end:' + item.work_id } }) : null)),
    el('div', { className: 'desk-row desk-wb-people' },
      owner && !item.live.some((turn) => turn.member_id === owner.member_id) ? el('span', { className: 'desk-wb-person' }, avatar(owner), el('strong', {}, owner.display_name)) : null,
      helpers.map((p) => {
        const who = memberOf(p.member_id) || { member_id: p.member_id, display_name: nameOf(p.member_id) }
        return el('span', { className: 'desk-wb-person' }, avatar(who), el('span', {}, who.display_name), el('span', { className: 'desk-wb-role' }, ROLE_LABEL[p.role] || p.role))
      }),
      placeLink(item.space_id, 'wb-sp:' + item.work_id), goalChip(item),
      el('span', { className: 'desk-item__state' }, timeText(item.updated_at))),
    item.live.map((turn) => liveLine({ ...turn, space_id: item.space_id })),
    item.check_error ? el('p', { className: 'desk-wb-stand desk-wb-stand--warn' }, t('bench.error.' + item.check_error)) : null,
    told || stand ? el('p', { className: 'desk-wb-stand desk-wb-stand--' + (told ? 'plain' : stand.kind) }, told || stand.text) : null,
    item.result?.summary && !['doing', 'yours'].includes(group) ? el('p', { className: 'desk-wb-summary' }, stripMarkdown(item.result.summary)) : null,
    filesOf(item.space_id, item.result?.artifacts),
    next ? el('p', { className: 'desk-wb-next' }, el('strong', {}, t('bench.ui.next_label')), next) : null,
    isOpen ? el('div', { className: 'desk-wb-more' }, el('h5', {}, t('work.checklist')), checklistView(item), el('p', { className: 'desk-note' }, [deliveryText(item.delivery, item.checklist), t('bench.ui.label_value', { label: t('work.costs'), value: costText(item.costs) })].filter(Boolean).join(' · '))) : null,
    el('div', { className: 'desk-row desk-wb-work__acts' },
      movesOf(item, group),
      el('button', { type: 'button', className: 'desk-act desk-wb-items', 'aria-expanded': String(isOpen), data: { key: 'wb-exp:' + item.work_id }, onclick: () => { if (isOpen) expanded.delete(item.work_id); else expanded.add(item.work_id); render() } },
        icon('chevronRight', 14), total ? t('bench.ui.items', { settled, total }) : t('work.checklist'))))
}

// One step: its number, where it stands, what it waits for or holds up, and who has it. What is asked of it opens below.
function stepRow(item, steps) {
  const { n, after, check, checker, unchecked, external } = item.step
  const passed = stepPassed(item)
  const [label, kind] = passed ? [t('bench.step.passed'), 'ok'] : item.state === 'claimed' ? [t('bench.step.checking'), 'neutral'] : tagOf(item)
  const waits = item.state === 'planned' ? after.filter((one) => steps.some((step) => step.step.n === one && !stepPassed(step))) : []
  const waiting = waitsForUser(item)
  const stopped = item.stuck || item.takeover || waiting
  const holds = stopped ? heldUpBy(item, steps) : []
  const owner = memberOf(item.owner_id)
  const plan = data.works.find((work) => work.work_id === item.step.project_id)
  const isOpen = expanded.has(item.work_id)
  const chip = (text) => el('span', { className: 'desk-wb-chip' }, text)
  return el('li', { className: 'desk-wb-step' + (stopped ? ' desk-wb-step--stopped' : ''), data: { workId: item.work_id } },
    el('span', { className: 'desk-wb-step__n' }, String(n)),
    el('span', { className: 'desk-mem-tag desk-mem-tag--' + kind }, label),
    el('div', { className: 'desk-wb-step__body' },
      el('div', { className: 'desk-wb-step__line' },
        el('button', { type: 'button', className: 'desk-wb-step__title', 'aria-expanded': String(isOpen), title: t('work.checklist'), data: { key: 'wb-exp:' + item.work_id }, onclick: () => { if (isOpen) expanded.delete(item.work_id); else expanded.add(item.work_id); render() } }, tr(item.title)),
        waits.length ? chip(t('bench.step.waits', { steps: list(waits.map(String)) })) : null,
        unchecked ? chip(t('bench.step.unchecked')) : check === false ? chip(t('bench.step.no_check')) : null,
        external ? chip(t('bench.step.external')) : null),
      stopped ? el('p', { className: 'desk-wb-stand desk-wb-stand--warn' }, [standing(item, nameOf).text, holds.length ? t('bench.step.holds', { steps: list(holds.map(String)) }) : ''].filter(Boolean).join(' · '))
        : null,
      item.live.map((turn) => liveLine({ ...turn, space_id: item.space_id })),
      isOpen ? el('div', { className: 'desk-wb-more' }, checklistView(item)) : null),
    el('span', { className: 'desk-wb-step__who' }, owner ? [avatar(owner), el('span', {}, owner.display_name)] : el('span', { className: 'desk-note' }, t('bench.step.anyone')),
      checker && !passed ? el('span', { className: 'desk-note' }, t('bench.step.checker', { name: nameOf(checker) })) : null),
    el('span', { className: 'desk-wb-step__acts' },
      item.result ? iconButton('enter', t('bench.ui.see_result'), () => goSource({ space_id: item.space_id, message_id: item.result.message_id }), 'desk-icon', { data: { key: 'wb-see:' + item.work_id } }) : null,
      passed || item.state === 'claimed' ? null : handOver(item),
      (item.stuck || waiting) && plan && has('controlWork') ? iconButton('play', t(waiting ? 'bench.ui.done_go_on' : item.stuck === 'needs_ok' ? 'board.allow' : 'bench.ui.go_on'), () => send(item, { action: 'resume' }), 'desk-icon desk-icon--go', { data: { key: 'wb-again:' + item.work_id } }) : null))
}

// A matter in steps is one card with all of them, wherever each stands.
function projectCard(item, group, steps) {
  const paused = item.plan.state === 'paused' && item.state !== 'claimed'
  const stopped = steps.filter((step) => step.stuck || step.takeover || waitsForUser(step)).length
  const [label, kind] = reviewStopped(item) ? tagOf(item) : paused ? [t('bench.step.paused'), 'neutral'] : stopped ? [t('bench.step.stopped', { count: stopped }), 'warn'] : item.state === 'claimed' ? tagOf(item) : item.stuck || item.state === 'blocked' ? [t('bench.state.blocked'), 'warn'] : [t('bench.state.active'), 'active']
  const owner = memberOf(item.owner_id)
  const isOpen = expanded.has(item.work_id)
  const waiting = waitsForUser(item)
  const stand = reviewStopped(item) || item.stuck || item.takeover || waiting || item.state === 'claimed' || paused ? standing(paused ? { ...item, stuck: undefined } : item, nameOf) : steps.length ? null : { kind: 'plain', text: t('bench.step.laying', { name: nameOf(item.owner_id) }) }
  const { total, settled } = itemsSettled(item)
  const hold = !reviewStopped(item) && item.state !== 'claimed' && has('controlWork')
  return el('article', { className: 'desk-card desk-wb-work desk-wb-project desk-wb-work--' + group + (paused ? ' is-paused' : ''), data: { motion: 'wb-work:' + item.work_id, workId: item.work_id } },
    el('div', { className: 'desk-wb-work__head' },
      el('span', { className: 'desk-mem-tag desk-mem-tag--' + kind }, label),
      el('h4', { className: 'desk-wb-work__title' }, tr(item.title), steps.length ? el('span', { className: 'desk-wb-chip' }, t('bench.step.count', { passed: steps.filter(stepPassed).length, total: steps.length })) : null),
      el('div', { className: 'desk-wb-work__tools' },
        iconButton('quote', t('bench.ui.view_source'), () => goSource(item.origin), 'desk-icon', { data: { key: 'wb-src:' + item.work_id } }),
        folderButton(item, item.work_id),
        hold ? iconButton(paused || item.stuck || waiting ? 'play' : 'pause', t(waiting && !paused ? 'bench.ui.done_go_on' : item.stuck && !paused ? 'bench.ui.go_on' : paused ? 'bench.ui.plan_resume' : 'bench.ui.plan_pause'), () => send(item, { action: paused || item.stuck || waiting ? 'resume' : 'pause' }), 'desk-icon' + (paused || item.stuck || waiting ? ' desk-icon--go' : ''), { data: { key: 'wb-hold:' + item.work_id } }) : null,
        hold ? handOver(item) : null,
        workTools(item),
        hold ? iconButton('check', t('bench.ui.end_work'), () => send(item, { action: 'close' }), 'desk-icon', { data: { key: 'wb-end:' + item.work_id } }) : null)),
    el('div', { className: 'desk-row desk-wb-people' },
      owner ? el('span', { className: 'desk-wb-person' }, avatar(owner), el('span', {}, t('bench.step.lead', { name: owner.display_name }))) : null,
      placeLink(item.space_id, 'wb-sp:' + item.work_id), goalChip(item),
      el('span', { className: 'desk-item__state' }, timeText(item.updated_at))),
    item.live.map((turn) => liveLine({ ...turn, space_id: item.space_id })),
    item.check_error ? el('p', { className: 'desk-wb-stand desk-wb-stand--warn' }, t('bench.error.' + item.check_error)) : null,
    stand ? el('p', { className: 'desk-wb-stand desk-wb-stand--' + stand.kind }, stand.text) : null,
    item.state === 'claimed' && item.result?.summary ? el('p', { className: 'desk-wb-summary' }, stripMarkdown(item.result.summary)) : null,
    filesOf(item.space_id, item.result?.artifacts),
    steps.length ? el('ol', { className: 'desk-list desk-wb-steps' }, steps.map((step) => stepRow(step, steps))) : null,
    isOpen ? el('div', { className: 'desk-wb-more' }, el('h5', {}, t('work.checklist')), checklistView(item)) : null,
    el('div', { className: 'desk-row desk-wb-work__acts' },
      group === 'check' || reviewStopped(item) ? movesOf(item, group) : null,
      el('button', { type: 'button', className: 'desk-act desk-wb-items', 'aria-expanded': String(isOpen), data: { key: 'wb-exp:' + item.work_id }, onclick: () => { if (isOpen) expanded.delete(item.work_id); else expanded.add(item.work_id); render() } },
        icon('chevronRight', 14), t('bench.ui.items', { settled, total }))))
}

// Something asked of one member that it simply does. Nobody took it on, so there is nothing to hand over or to end here.
const runningCard = (turn) => el('article', { className: 'desk-card desk-wb-work', data: { motion: 'wb-run:' + turn.attempt_id } },
  el('div', { className: 'desk-wb-work__head' },
    el('span', { className: 'desk-mem-tag desk-mem-tag--active' }, t('bench.state.active')),
    el('h4', { className: 'desk-wb-work__title' }, turn.title || t('bench.ui.wordless')),
    el('div', { className: 'desk-wb-work__tools' }, iconButton('quote', t('bench.ui.view_source'), () => goSource(turn), 'desk-icon', { data: { key: 'wb-rsrc:' + turn.attempt_id } }))),
  liveLine(turn),
  el('div', { className: 'desk-row' }, placeLink(turn.space_id, 'wb-rsp:' + turn.attempt_id)))

// One that is over takes one line; what was handed in opens from there.
const overRow = (item) => el('li', { className: 'desk-wb-over', data: { workId: item.work_id } },
  el('span', { className: 'desk-mem-tag desk-mem-tag--' + tagOf(item)[1] }, tagOf(item)[0]),
  el('span', { className: 'desk-wb-over__title', title: standing(item, nameOf).text }, tr(item.title)),
  el('span', { className: 'desk-wb-event__meta' }, [item.owner_id ? nameOf(item.owner_id) : '', timeText(item.updated_at)].filter(Boolean).join(' · ')),
  folderButton(item, item.work_id), awayButton(item, item.work_id, again),
  iconButton('enter', t('bench.ui.see_result'), () => goSource({ space_id: item.space_id, message_id: item.result?.message_id ?? item.source.message_id }), 'desk-icon', { data: { key: 'wb-over:' + item.work_id } }))

const section = (id, title, count, act, ...nodes) => el('section', { className: 'desk-wb-sec', data: { group: id } },
  el('div', { className: 'desk-row desk-wb-sec__head' }, el('h3', {}, title, count ? el('span', { className: 'desk-wb-count' }, String(count)) : null), act), ...nodes)
const empty = (text) => el('p', { className: 'desk-note desk-wb-empty' }, text)

// Only what belongs to the place chosen; a choice shows once there are two places to choose from.
const at = (items) => (onlyAt ? items.filter((item) => item.space_id === onlyAt) : items)
function placeChooser(...lists) {
  const places = placesOf(...lists)
  if (onlyAt && !places.includes(onlyAt)) onlyAt = ''
  return places.length < 2 ? null : el('select', { className: 'desk-field desk-wb-place', 'aria-label': t('board.place.label'), title: t('board.place.label'), data: { key: 'wb-place' }, onchange: (event) => { onlyAt = event.target.value; render() } },
    [['', t('board.place.all')], ...places.map((id) => [id, titleOf(spaceOf(id))])].map(([id, label]) => el('option', { value: id, selected: id === onlyAt }, label)))
}

const asks = () => new Set(ui.inbox.filter((item) => ['work_stalled', 'project_stuck', 'project_waiting'].includes(item.reason) || item.reason === 'work_unclaimed').map((item) => item.item_id))
/** Everything on the tasks page, sorted once: its count stands on the button of the page as well. */
function tasksNow() {
  const groups = benchGroups(data?.works, data?.ended, asks())
  const projects = stepsByProject([...(data?.works || []), ...(data?.ended || [])])
  const shown = new Set(groups.yours.flatMap((work) => [work.work_id, ...(projects.get(work.work_id) || []).map((step) => step.work_id)]))
  const matters = otherMatters().filter((item) => !shown.has(item.item_id))
  const { todos, goals } = boardNow()
  const asking = [...goals, ...todos].filter((item) => item.state === 'proposed')
  return { groups, projects, matters, asking, waiting: todos.filter((todo) => todo.state === 'waiting' && !todo.held), held: todos.filter((todo) => todo.state === 'waiting' && todo.held) }
}

function tasksPage() {
  const { groups, projects, matters, asking, waiting, held } = tasksNow()
  const running = data?.running || []
  const chooser = placeChooser(...Object.values(groups), running, matters, asking, waiting, held)
  const { yours, doing, check, shelved, over } = Object.fromEntries(Object.entries(groups).map(([key, items]) => [key, at(items)]))
  const card = (item, group) => (item.plan ? projectCard(item, group, projects.get(item.work_id) || []) : workCard(item, group))
  // What asks for permission is never hidden behind a choice of place.
  // Each entry is one matter with the forms open under it; the requests for permission come first and always show.
  const cards = [...inboxCards(HERE, at(matters)), ...goalCardsAsking(onlyAt), ...at(asking).filter((item) => item.kind === 'todo').map((todo) => todoCard(todo)), ...yours.map((item) => card(item, 'yours'))]
  const first = Math.max(ui.waiting.length, FIRST)
  // One more button for a single card would take the room of that card.
  const folded = cards.length > first + 1
  const count = ui.waiting.length + at(matters).length + at(asking).length + yours.length
  const active = doing.length + at(running).length
  const fresh = at(waiting)
  const adding = todoForm()
  return [
    section('yours', t('bench.ui.yours'), count, el('div', { className: 'desk-row desk-wb-bar' }, chooser, ui.roster.length ? button(t('bench.ui.new_project'), () => openView('newProject'), 'btn-primary', { lead: icon('plus', 14), data: { key: 'wb-new' } }) : null),
      count ? el('div', { className: 'desk-wb-works' }, (folded && !yoursOpen ? cards.slice(0, first) : cards).flat()) : empty(t('bench.ui.nothing_waiting')),
      folded ? el('button', { type: 'button', className: 'desk-act desk-wb-fold', 'aria-expanded': String(yoursOpen), data: { key: 'wb-yours' }, onclick: () => { yoursOpen = !yoursOpen; render() } }, icon('chevronRight', 14), yoursOpen ? t('bench.ui.yours_less') : t('bench.ui.yours_more', { count: cards.length - first })) : null),
    section('doing', t('bench.ui.doing'), active, null,
      active ? el('div', { className: 'desk-wb-works' }, at(running).map(runningCard), doing.map((item) => card(item, 'doing'))) : empty(t('bench.ui.nothing_doing'))),
    has('controlBoard') ? section('waiting', t('board.todo.title'), fresh.length, iconButton('plus', t('board.todo.new'), () => newTodo(onlyAt), 'desk-icon', { data: { key: 'b-new-todo' } }),
      adding, fresh.length ? el('div', { className: 'desk-wb-works' }, fresh.flatMap((todo) => todoCard(todo, fresh[0]))) : adding ? null : empty(t('board.todo.empty'))) : null,
    check.length ? section('check', t('bench.ui.check'), check.length, null, el('div', { className: 'desk-wb-works' }, check.map((item) => card(item, 'check')))) : null,
    shelvedSection(shelved, at(held)),
    over.length ? el('section', { className: 'desk-wb-sec', data: { group: 'over' } },
      el('button', { type: 'button', className: 'desk-act desk-wb-fold', 'aria-expanded': String(overOpen), data: { key: 'wb-over' }, onclick: () => { overOpen = !overOpen; render() } }, icon('chevronRight', 14), t('bench.ui.over', { count: over.length })),
      overOpen ? el('ul', { className: 'desk-list desk-wb-overs' }, over.map(overRow)) : null) : null,
  ]
}

// The account behind the model in use, as on the member's own panel; what the platform reports itself comes first.
function quotaLines(member) {
  const usage = member.state !== 'unavailable' ? usageOf(member.member_id, 'lobby') : null
  return quotaRows(member.quota, usage)?.map(quotaLine) ?? null
}

function quotaLine(view) {
  const level = quotaLevel(view.percent)
  return el('div', { className: 'desk-wb-qrow' },
    el('div', { className: 'desk-wb-qrow__top' },
      el('span', {}, view.label),
      el('span', { className: 'desk-wb-qval desk-wb-qval--' + level }, view.value)),
    view.percent === null
      ? null
      : el('div', { className: 'desk-bar desk-bar--' + level, 'aria-hidden': 'true' }, el('span', { style: `width: ${view.percent}%` })),
    view.at ? el('span', { className: 'desk-wb-qat' }, view.at) : null)
}

function membersSection() {
  const works = data?.works || []
  return el('section', { className: 'desk-wb-sec' },
    el('div', { className: 'desk-row desk-wb-sec__head' },
      el('h3', {}, t('bench.ui.all_status')),
      el('span', { className: 'desk-note' }, t('bench.ui.member_count', { count:ui.roster.length }))),
    ui.roster.length
      ? el('div', { className: 'desk-wb-grid' }, ui.roster.map((member) => {
        const stateKind = member.state === 'unavailable' ? 'danger' : member.state === 'busy' || member.quota_guard?.stopped && ['ready', 'unknown'].includes(member.state) ? 'warn' : member.state === 'ready' ? 'ok' : 'muted'
        const quotas = quotaLines(member)
        return el('article', { className: 'desk-card desk-wb-member', data: { motion: 'wb-m:' + member.member_id } },
          el('div', { className: 'desk-row desk-wb-member__head' },
            avatar(member),
            el('div', { className: 'desk-wb-member__id' },
              el('strong', {}, member.display_name),
              el('span', { className: 'desk-note' }, platformName(member.platform))),
            el('span', { className: 'desk-mem-tag desk-mem-tag--' + stateKind }, memberState({ ...member, closed_here: false }))),
          el('div', { className: 'desk-wb-member__now' }, memberActivities(member, works, data?.running).map((line) => el('p', {}, line))),
          quotas
            ? el('div', { className: 'desk-wb-quotas' }, quotas)
            : el('p', { className: 'desk-note' }, t('bench.ui.quota_unknown')),
          el('div', { className: 'desk-row desk-wb-member__acts' },
            iconButton('chat', t('bench.ui.direct'), () => openDirect(member.member_id), 'desk-icon', { data: { key: 'wb-dm:' + member.member_id } }),
            iconButton('info', t('bench.ui.details'), () => openPanel('member', member.member_id), 'desk-icon', { data: { key: 'wb-info:' + member.member_id } }),
            reconnectButton(member)))
      }))
      : el('p', { className: 'desk-note desk-wb-empty' }, t('bench.ui.no_members')))
}

const again = () => { read(); readSchedules(); readBoard() }
onBoardMoved(read)

// What brings the eye of the user to a page: things that wait, timers that did not go out, members that cannot be reached.
function countOf(page) {
  if (page === 'tasks') { const { groups, matters, asking } = tasksNow(); return ui.waiting.length + matters.length + asking.length + groups.yours.length }
  if (page === 'timers') return schedulesAsking()
  if (page === 'members') return ui.roster.filter((member) => member.state === 'unavailable').length
  return 0
}
const PAGE_ICON = { goals: 'target', tasks: 'tasks', ideas: 'idea', timers: 'clock', events: 'pulse', members: 'people' }
function pageBar(now) {
  const shown = BENCH_PAGES.filter((page) => !['goals', 'ideas'].includes(page) || has('getBoard'))
  return el('nav', { className: 'desk-wb-pages', 'aria-label': t('board.pages') }, shown.map((page) => {
    const name = t('board.page.' + page)
    const count = countOf(page)
    return el('button', { type: 'button', className: 'desk-wb-page' + (page === now ? ' is-on' : ''), 'aria-current': page === now ? 'page' : null, 'aria-label': count ? t('board.page.count', { page: name, count }) : name, title: count ? t('board.page.count', { page: name, count }) : name, data: { key: 'wb-page:' + page },
      onclick: (event) => { document.activeElement?.blur(); setBenchPage(page); event.currentTarget.closest('.desk-view')?.scrollTo(0, 0); render() } },
      icon(PAGE_ICON[page]), el('span', { className: 'desk-wb-page__name' }, name), count ? el('span', { className: 'desk-wb-page__count' }, String(count)) : null)
  }))
}

const PAGE = {
  goals: () => goalsPage({
    works: data?.works.concat(data.ended || []) || [],
    stops: (item) => Boolean(item.stuck || item.takeover || reviewStopped(item) || waitsForUser(item)),
    stand: (item) => standing(item, nameOf)?.text || '',
    state: tagOf,
    look: (item) => { setBenchPage('tasks'); yoursOpen = true; if (['verified', 'closed'].includes(item.state)) overOpen = true; render(); document.querySelector(`[data-work-id="${item.work_id}"]`)?.scrollIntoView({ block: 'center' }) },
  }),
  tasks: tasksPage,
  ideas: () => { const chooser = placeChooser(boardNow().ideas); return ideasPage(onlyAt, chooser) },
  timers: () => [schedulesSection()],
  events: () => [digestSection()],
  members: () => [membersSection()],
}

export const workbenchView = {
  title: t('bench.ui.title'),
  subtitle: t('bench.ui.subtitle'),
  opened: again,
  refresh: again,
  // Every few words of a member at work: only what it is at is read anew, not the whole board.
  stepped: (space_id) => {
    if (!turnsOf(data).some((turn) => turn.space_id === space_id)) return
    stepping ??= setTimeout(async () => { stepping = null; await readSteps(space_id); if (ui.view === 'workbench') render() }, STEP_EVERY)
  },
  draw: () => {
    if (!data && !error) {
      read()
      return [el('p', { className: 'desk-note' }, t('bench.ui.loading'))]
    }
    const page = benchPage()
    return [
      pageBar(page),
      error ? el('p', { className: 'desk-problem', role: 'alert' }, error) : boardProblem(),
      ['goals', 'tasks'].includes(page) ? folderNotice(boardNow().archive_warnings) : null,
      ...PAGE[page](),
    ].filter(Boolean)
  },
}
