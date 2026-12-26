// Side panels (member, space, message) and full views (inbox, settings, new room, connect).
import { generateClientRequestId } from '../draft-store.js'
import { act, exitTransientView, has, load, openSettings, memberOf, nameOf, openDirect, openMessage, openPanel, openSpace, openView, reconnectButton, rememberSource, render, say, spaceOf, titleOf, ui } from './app.ts'
import { avatar, button, el, hue } from './dom.ts'
import { icon, iconButton } from './icons.ts'
import { infoTip } from './tips.ts'
import { inboxCards } from './inbox-cards.ts'
import { createAvatarPackFileInput } from './avatar-pack-ui.ts'
import { HUES, PRESETS, avatarGroups, hueOf, lettersOf, shrinkImage } from './looks.ts'
import { copyText, stripMarkdown } from './markdown.js'
import { list, partsText, t, tr } from '../i18n/index.ts'
import { getLinks } from './first-run.ts'
import * as motion from './motion.ts'
import { suggestRoomTitle } from './nav-state.ts'
import { memoryView } from './memory.js'
import { chosenBy, summarizeMemberSession } from './panel-summary.ts'
import { TIERS, agoText, choiceReason, sessionWhy, dayText, deliveryDetail, desktopLinkText, errorText, madeBy, memberProblem, memberState, nativeText, platformHelp, platformName, platformState, pluginText, quotaText, usageText, SURFACES, canUse, conversationView, presetText, assignmentText, sessionGroups, sessionText, sortPlatforms, surfaceOf, surfaceText, timeText } from './view.js'
import { lookAgain, looking, modelPart, usageOf } from './models.ts'
import { setBenchPage } from './board-model.ts'
import { filePanel } from './files.ts'
import { workbenchView } from './workbench.js'
import { newProject } from './new-project.ts'
import { scheduleView } from './schedules.ts'
import { WORK_STATE, placeWorks, verificationText } from './workbench-model.js'

const core = window.desktop.core
const WORKS_FIRST = 4
const wholeWorks = new Set() // places whose whole list the user opened
const some = (title, ...nodes) => (nodes.some(Boolean) ? block(title, ...nodes) : null)
const block = (title, ...nodes) => el('section', { className: 'desk-block' }, title ? (typeof title === 'string' ? el('h3', {}, title) : title) : null, ...nodes)
const blockHead = (title, { tip = '', gear = null } = {}) => el('div', { className: 'desk-block__head' }, el('h3', {}, title, tip ? infoTip(tip, title) : null), gear)
const gearButton = (label, onclick, dataKey) => iconButton('settings', label, onclick, 'desk-icon desk-head-btn', dataKey ? { data: { key: dataKey } } : {})
const facts = (rows) => el('dl', { className: 'desk-facts' }, rows.filter((row) => row?.[1]).flatMap(([label, value]) => [el('dt', {}, label), el('dd', {}, value)]))
const note = (text) => el('p', { className: 'desk-note' }, text)
const row = (...nodes) => el('div', { className: 'desk-row' }, ...nodes)

// ---- member ----

// What the user said yes to for good, place by place. Taking one back needs no question: the member simply asks again.
let kept = { id: '', at: 0, items: [], asking: false }
function allowedPart(who) {
  if (kept.id !== who.member_id) kept = { id: who.member_id, at: 0, items: [], asking: false }
  if (!kept.asking && Date.now() - kept.at > 5000) {
    const mine = kept
    mine.asking = true
    core.listAllowed({ member_id: who.member_id }).then((result) => { Object.assign(mine, { asking: false, at: Date.now(), ...(result.ok ? { items: result.data?.items ?? [] } : {}) }); if (kept === mine) render() })
  }
  if (!kept.items.length) return null
  return block(blockHead(t('panels.allowed'), { tip: t('panels.allowed_note', { name: who.display_name }) }), el('ul', { className: 'desk-list desk-sessions' }, kept.items.map((item) => {
    const what = partsText(item.parts)
    const place = spaceOf(item.space_id) ? titleOf(spaceOf(item.space_id)) : ''
    return el('li', { className: 'desk-session' }, el('span', { className: 'desk-allowed' }, what), place ? note(place) : null,
      button(t('panels.allowed_back'), async () => { await act('revokeAllowed', { allowed_id: item.allowed_id }); kept.at = 0; render() }, 'desk-act', { lead: icon('undo', 14), 'aria-label': t('panels.allowed_back_one', { what }), data: { key: 'allowed:' + item.allowed_id } }))
  })))
}

// The account behind the model in use now, which need not be the platform's own subscription.
function quotaPart(who) {
  const usage = who.at && who.state !== 'unavailable' ? usageOf(who.member_id, who.at) : null
  const view = usage && usageText(usage)
  if (!view && !who.quota?.length) return null
  const key = usage?.key && has('setUsageKey') ? usage : null
  return block(blockHead(view?.provider ? t('panels.quota_of', { provider: view.provider }) : t('panels.quota'), {
    gear: has('getSettings') ? gearButton(t('panels.quota_line'), () => openSettings({ focus: 'quota:' + who.platform }), 'to-settings:quota') : null,
  }), view ? view.rows.map(quotaLine) : who.quota.map(quotaRow), key ? keyPart(who, key) : null)
}

// Some accounts can only be read with a key of the user's own. What to do is said here; it is typed in the shell's window.
function keyPart(who, { key, provider }) {
  const change = async (on) => { const result = await act('setUsageKey', { provider: provider.id, on, name: provider.name }); if (result.ok) lookAgain(who.member_id, who.at) }
  return key === 'missing'
    ? el('div', { className: 'desk-key' }, note(t('panels.key_how', { provider: provider.name })), button(t('panels.key_add'), () => change(true), 'desk-act', { lead: icon('key', 14), data: { key: 'usage-key:' + who.member_id } }))
    : el('div', { className: 'desk-key' }, note(t('panels.key_set')), button(t('panels.key_change'), () => change(true), 'desk-act', { lead: icon('key', 14), data: { key: 'usage-key:' + who.member_id } }), button(t('panels.key_remove'), () => change(false), 'desk-act', { lead: icon('undo', 14), data: { key: 'usage-key-off:' + who.member_id } }))
}

function tierPicker(member) {
  const choose = async (tier) => { await act('askTier', { space_id: member.at, member_id: member.member_id, tier }); render() }
  return el('div', { role: 'radiogroup', 'aria-label': t('panels.permission_of', { name: member.display_name }) }, TIERS.map((tier) => {
    const on = tier.id === member.tier
    const detail = [t('panels.tier_opens', { opens: tier.opens }), tier.asks ? t('panels.tier_asks', { asks: tier.asks }) : '', tier.blocks ? t('panels.tier_blocks', { blocks: tier.blocks }) : ''].filter(Boolean).join('\n')
    return el('label', { className: 'desk-tier' + (on ? ' desk-tier--on' : '') },
      el('input', { type: 'radio', name: 'tier', checked: on, data: { key: 'tier:' + tier.id }, onclick: (event) => { event.preventDefault(); if (!on) choose(tier.id) } }),
      el('span', { className: 'desk-tier__row' },
        el('span', { className: 'desk-tier__text' }, el('strong', {}, tier.name), ` ${tier.short}`),
        infoTip(detail, tier.name)))
  }))
}

const quotaRow = (entry) => quotaLine(quotaText(entry))
function quotaLine(view) {
  return el('div', { className: 'desk-quota' }, row(el('span', {}, view.label), el('span', {}, view.value)),
    view.percent === null ? null : el('div', { className: 'desk-bar', 'aria-hidden': 'true' }, el('span', { style: `width: ${view.percent}%` })),
    view.at ? note(view.at) : null)
}

function nameForm(member) {
  const field = el('input', { value: member.display_name, maxLength: 20, 'aria-label': t('panels.name'), className: 'desk-field' })
  const save = async (value) => { document.activeElement?.blur(); await act('updateSettings', { names: { members: { [member.member_id]: value } } }) }
  return el('form', { className: 'desk-row', onsubmit: (event) => { event.preventDefault(); if (field.value.trim()) save(field.value.trim()) } }, field, el('button', { type: 'submit', className: 'btn-secondary' }, t('panels.rename')),
    member.default_name && member.default_name !== member.display_name ? button(t('panels.name_default'), () => save(null), 'desk-act', { lead: icon('undo', 14) }) : null)
}

// What the user wants this member to look after. Theirs to write and to take away; nothing is filled in beforehand.
function roleForm(member) {
  const field = el('textarea', { value: member.role || '', maxLength: 200, rows: 2, placeholder: t('panels.role_hint'), 'aria-label': t('panels.role'), className: 'desk-field desk-role', data: { key: 'role:' + member.member_id } })
  const save = async (value) => {
    if ((value ?? '') === (member.role || '')) return
    const result = await act('updateSettings', { roles: { members: { [member.member_id]: value } } })
    if (result?.ok) say(t('panels.role_saved'))
  }
  return el('form', { onsubmit: (event) => { event.preventDefault(); save(field.value.replace(/\s*\n\s*/g, ' ').trim() || null) } }, field,
    el('div', { className: 'desk-row' }, el('button', { type: 'submit', className: 'btn-secondary' }, t('panels.role_save')), member.role ? button(t('panels.role_clear'), () => { field.value = ''; save(null) }, 'desk-act') : null))
}

// The member's picture: a picture of the user's own, one that comes with the app, or a letter or two on a colour.
// Only the user chooses it; it stays with the member's id and changes nothing about who the member is.
// Whether the built-in pictures were left open, so the panel drawn again keeps them as they were.
let looksOpen = false
function lookForm(member) {
  const look = member.look ?? null
  const save = async (value) => { document.activeElement?.blur(); await act('updateSettings', { looks: { members: { [member.member_id]: value } } }) }
  const letters = el('input', { value: lettersOf(look, member.display_name), maxLength: 64, 'aria-label': t('panels.look_text'), className: 'desk-field desk-field--short' })
  // A one-colour picture takes the hue picked below; otherwise the hue goes with the letters.
  const tinted = look?.kind === 'preset' && PRESETS[look.id]?.hue !== undefined
  const shade = hueOf(look) ?? hue(member.member_id)
  const asText = (h) => { const text = letters.value.trim(); if (text) save({ kind: 'text', text, hue: h }) }
  const tint = (h) => tinted ? save({ kind: 'preset', id: look.id, hue: h }) : asText(h)
  const file = el('input', { type: 'file', accept: 'image/png,image/jpeg,image/webp,image/gif', hidden: true, 'aria-label': t('panels.look_pick'), onchange: async () => {
    const chosen = file.files?.[0]
    file.value = ''
    if (!chosen) return
    const src = await shrinkImage(chosen)
    if (src) save({ kind: 'image', src })
    else say(t('panels.look_unreadable'))
  } })
  const packInput = createAvatarPackFileInput({
    say,
    onImported: () => { looksOpen = true; render() },
  })
  const groups = avatarGroups()
  return [
    row(el('span', { className: 'desk-look' }, avatar(member)), file, packInput, button(t('panels.look_pick'), () => file.click(), 'btn-secondary'),
      look ? button(t('panels.look_reset'), () => save(null), 'desk-act', { lead: icon('undo', 14) }) : null),
    // Folded until asked for: built-in pictures + user-imported community packs.
    groups.length ? el('details', { className: 'desk-looks-more', open: looksOpen, ontoggle: (event) => { looksOpen = event.currentTarget.open } },
      el('summary', { className: 'desk-looks-more__head' },
        el('span', {}, t('panels.look_builtin')),
        iconButton('importPack', t('panels.look_import_hint'), (event) => {
          event.preventDefault()
          event.stopPropagation()
          packInput.click()
        }, 'desk-icon desk-looks-import', { data: { key: 'look:import-pack' } })),
      groups.flatMap((group) => [
        el('p', { className: 'desk-looks__head' },
          el('span', {}, group.name),
          group.imported ? el('span', { className: 'desk-looks__badge' }, t('panels.look_import')) : null),
        el('div', { className: 'desk-looks', role: 'group', 'aria-label': group.name }, group.items.map((item) =>
          el('button', { type: 'button', className: 'desk-looks__one' + (look?.kind === 'preset' && look.id === item.id ? ' is-on' : ''), title: item.tooltip, 'aria-label': item.tooltip, data: { key: 'look:' + item.id }, onclick: () => save({ kind: 'preset', id: item.id }) },
            avatar({ member_id: member.member_id, display_name: member.display_name, look: { kind: 'preset', id: item.id } })))),
      ])) : null,
    el('form', { className: 'desk-row', onsubmit: (event) => { event.preventDefault(); asText(shade) } }, letters,
      el('div', { className: 'desk-swatches', role: 'group', 'aria-label': t('panels.look_color') }, HUES.map((h, index) => {
        const node = el('button', { type: 'button', className: 'desk-swatch' + ((look?.kind === 'text' || tinted) && hueOf(look) === h ? ' is-on' : ''), title: t('panels.look_color_use'), 'aria-label': t('panels.look_color_n', { number: index + 1 }), data: { key: 'hue:' + h }, onclick: () => tint(h) })
        node.style.setProperty('--hue', String(h))
        return node
      }))),
  ]
}

// What can be done about the connection itself. Each opens a window or a dialog of the shell.
const SOON = 30 * 24 * 3600 * 1000
function connection(who) {
  if (!has('connectMember')) return null
  const fields = { member_id: who.member_id }
  if (!who.binding) return row(button(t('panels.reconnect'), () => { ui.rejoin = who; openView('connect') }, 'btn-primary'))
  const ends = Date.parse(who.binding.expires_at) - Date.now()
  return row(ends < SOON ? button(t('panels.renew'), () => act('renewMember', fields), ends < 0 ? 'btn-primary' : 'btn-secondary') : null,
    button(t('panels.disconnect'), () => act('disconnectMember', fields), 'desk-act'))
}

// The sessions a member has, with what each is for. Which one is used is the member's own choice; the user sees why,
// and can take back a session of the user's own. Read again whenever the member has moved on.
let book = { id: null, stamp: null, data: null, error: '', asked: false }
let whole = { id: null, own: false, used: false }
// What the user looks for among them; a platform may have hundreds.
const find = { q: '', text: '', timer: null }
const look = (field) => {
  find.text = field.value
  clearTimeout(find.timer)
  find.timer = setTimeout(() => { find.q = find.text.trim(); render() }, 250)
}
async function readBook(who, at, stamp) {
  const same = book.id === who.member_id
  book = { id: who.member_id, stamp, data: same ? book.data : null, error: '', asked: same && book.asked }
  const mine = book
  const input = { member_id: who.member_id, space_id: at, limit: 50, ...(find.q ? { q: find.q } : {}) }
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

// What each platform's surfaces can do, as the core declares them; read again after a few seconds.
let surfaces = { at: 0, data: null, asking: false }
function surfacesNow() {
  if (!has('sessionContracts')) return []
  if (!surfaces.asking && Date.now() - surfaces.at > 5000) {
    surfaces.asking = true
    core.sessionContracts().then((result) => { surfaces = { at: Date.now(), data: result.ok ? result.data.surfaces : surfaces.data, asking: false }; render() })
  }
  return surfaces.data || []
}

// The user's own conversations in a platform's desktop program, read through the desktop link. Only the one the user
// hands over is used, so here the user picks; a few seconds old is fine.
let talks = { key: '', at: 0, data: null, perms: null, error: '', asking: false }
function talksNow(platform) {
  const where = { platform, surface: 'desktop' }
  const key = platform
  if (talks.key !== key) talks = { key, at: 0, data: null, perms: null, error: '', asking: false }
  if (!talks.asking && Date.now() - talks.at > 5000) {
    talks.asking = true
    Promise.all([core.surfaceConversations(where), has('surfacePermissions') ? core.surfacePermissions(where) : null]).then(([list, perms]) => {
      if (talks.key !== key) return
      talks = { key, at: Date.now(), asking: false, data: list.ok ? list.data.conversations : talks.data, error: list.ok ? '' : errorText(list.error), perms: perms?.ok ? perms.data.permissions : talks.perms }
      render()
    })
  }
  return talks
}
const freshTalks = () => { talks.at = 0; surfaces.at = 0 }

// What each desktop program's list holds and what it needs from the user, said per platform.
const DESK_HINT = {
  claude: t('panels.desktop_claude'),
  dsh: t('panels.desktop_dsh'),
}
function desktopPart(who, desk) {
  const where = { platform: desk.platform, surface: 'desktop' }
  const down = surfaceText(desk)
  const name = platformName(who.platform)
  // Which conversation a member uses is its own choice, asked of the user for the user's own; the user says so in the
  // chat. So there is nothing here to hand one over: only what each is and who has it, as the member sees it too.
  if (down) return [row(note(t('panels.desktop_down', { why: down })), desk.availability?.reason?.code === 'switch_off' && has('setDesktopLink') ? button(t('panels.go_settings'), () => openSettings({ focus: 'link:' + desk.platform }), 'desk-act', { lead: icon('settings', 14) }) : null)]
  if (!canUse(desk, (c) => c.listLoaded)) return [note(t('panels.desktop_later'))]
  const seen = talksNow(desk.platform)
  if (seen.error && !seen.data) return [note(seen.error), row(iconButton('refresh', t('panels.retry'), () => { freshTalks(); render() }))]
  if (!seen.data) return [note(t('panels.reading'))]
  const rename = (conversation, view) => {
    const input = el('input', { type: 'text', value: conversation.title || '', maxLength: 120, 'aria-label': t('panels.conversation_name') })
    const done = async (event) => {
      event.preventDefault()
      const title = input.value.trim()
      if (title && title !== conversation.title) await act('surfaceRenameConversation', { ...where, conversationRef: conversation.conversationRef, title })
      editing = null
      freshTalks()
      render()
    }
    return el('form', { className: 'desk-row', onsubmit: done }, input, button(t('panels.done'), done, 'btn-secondary', { type: 'submit' }), button(t('panels.never_mind'), () => { editing = null; render() }, 'desk-act'))
  }
  const statusOf = (ref) => seen.perms?.find((entry) => entry.conversationRef === ref)?.status
  const one = (conversation) => {
    const view = { ...conversationView(conversation, who.member_id, nameOf), tag: usable.get(conversation.title)?.key === book.data.current ? t('panels.in_use') : t('panels.usable') }
    const status = view.mine ? statusOf(conversation.conversationRef) : null
    const preset = presetText(status)
    // The core's own words only when they add the one thing this line does not say: that Pivoom cannot hold it back.
    const loose = /_looser$/.test(status?.warning || '') || status?.warning?.includes(t('panels.looser')) ? tr(status.warning) : null
    const canWrite = view.mine && canUse(desk, (c) => c.conversationPolicy?.writePreset) && status && status.state !== 'managed'
    return el('li', { className: 'desk-session' + (view.mine ? ' desk-session--on' : '') },
      row(el('strong', {}, view.title), el('span', { className: 'desk-item__state' }, view.tag),
        view.mine && canUse(desk, (c) => c.rename) ? el('button', { type: 'button', className: 'desk-icon', title: t('panels.rename'), 'aria-label': t('panels.rename_one', { title: view.title }), onclick: () => { editing = conversation.conversationRef; render() } }, icon('pencil')) : null),
      editing === conversation.conversationRef ? rename(conversation, view) : null,
      facts(view.facts),
      preset ? note(preset) : null,
      loose ? note(loose) : null,
      canWrite ? button(status.state === 'changed_by_user' ? t('panels.permission_back') : t('panels.permission_set'), async () => { await act('surfaceWritePermission', { ...where, conversationRef: conversation.conversationRef, preset: 'request_review' }); freshTalks() }, 'desk-act') : null)
  }
  // The list itself comes from the member's session pool below; here only the level and name of a conversation the
  // member really works in: one Pivoom opened for it, one the user allowed, or the one in use. Being in its pool is not
  // enough: the user's own conversations are pooled before anyone asks, and their settings are not the member's to set.
  const pool = (book.data?.sessions || []).filter((entry) => surfaceOf(entry) === 'desktop')
  const usable = new Map(pool.filter((entry) => entry.key === book.data.current || entry.origin === 'hub' || entry.access === 'granted').map((entry) => [entry.title, entry]))
  const held = seen.data.filter((conversation) => conversation.memberId === who.member_id && conversation.title && usable.has(conversation.title))
  return [
    held.length ? el('ul', { className: 'desk-list desk-sessions' }, held.map(one)) : null,
  ]
}
let editing = null

// Safe to do at once: it only opens the session in the desktop app, which then waits for the person's first line there.
async function openInDesktop(who, entry) {
  const name = platformName(who.platform)
  const result = await core.openSessionInDesktop({ member_id: who.member_id, key: entry.key })
  say(result.ok ? t('panels.adopted', { name }) : errorText(result.error))
}

function sessions(who, here) {
  if (!who.binding) return null
  const deskRow = surfacesNow().find((entry) => entry.platform === who.platform && entry.surface === 'desktop')
  if (!has('memberSessions')) return null
  const at = here ? ui.space : 'lobby'
  if (whole.id !== who.member_id) { whole = { id: who.member_id, own: false, used: false }; find.q = find.text = '' }
  const stamp = [at, find.q, who.binding_rev, who.state, ui.inbox.filter((item) => item.kind === 'session_access').length].join(' ')
  if (book.id !== who.member_id || book.stamp !== stamp) readBook(who, at, stamp)
  if (book.error) return block(t('panels.sessions'), note(book.error), iconButton('refresh', t('panels.retry'), () => { book.id = null; render() }))
  if (!book.data) return block(t('panels.sessions'), note(t('panels.reading')))
  const { current, reason } = book.data
  const spaceName = ({ space_id, title }) => (spaceOf(space_id) ? titleOf(spaceOf(space_id)) : title)
  const said = assignmentText(book.data, (key) => calledFor(book.data.sessions.find((entry) => entry.key === key)))
  const one = (entry) => {
    const on = entry.key === current
    const by = on ? chosenBy(book.data.effectiveSelection?.source) : null
    const view = sessionText(entry, { current, spaceName, platform: who.platform, why: [by && t(BY[by]), said.why || reason && by !== 'locked' && by !== 'recommended' && choiceReason(reason)].filter(Boolean).join(' · ') })
    const off = on ? null : sessionWhy(entry)
    const kind = SURFACES.find((surface) => surface.id === surfaceOf(entry))
    const mark = el('span', { className: 'desk-session__kind', title: kind.help }, icon(kind.icon, 14))
    const adopt = surfaceOf(entry) === 'cli' && book.data.desktopCapabilities?.canAdopt && has('openSessionInDesktop')
      ? iconButton('toDesktop', t('panels.adopt', { platform: platformName(who.platform) }), () => openInDesktop(who, entry)) : null
    const pin = pinButton(who, at, entry)
    return el('li', { className: 'desk-session' + (entry.key === current ? ' desk-session--on' : '') },
      row(el('strong', {}, mark, view.title), off ? el('span', { className: 'desk-mem-tag desk-mem-tag--' + (entry.reason === 'approval_required' ? 'active' : 'warn'), title: off.tip }, off.label) : el('span', { className: on ? 'desk-mem-tag desk-mem-tag--ok' : 'desk-item__state' }, view.state), adopt, pin), facts(view.facts),
      view.revoke ? button(t('panels.revoke'), async () => { await act('revokeSession', { member_id: who.member_id, key: entry.key }); book.stamp = null; render() }, 'desk-act', { lead: icon('undo', 14), 'aria-label': t('panels.revoke_one', { title: view.title }), data: { key: 'revoke:' + entry.key } }) : null)
  }
  const more = (kind, label, tipText = '') => button(label, () => { whole[kind] = !whole[kind]; render() }, 'desk-act', { lead: icon('chevronRight', 14), data: { key: 'more:' + kind }, 'aria-expanded': String(whole[kind]), ...(tipText ? { title: tipText, 'aria-label': tipText } : {}) })
  // A list of one surface's sessions: what the member works with first, the user's own it never used folded below.
  const list = (entries, kind) => {
    const { used, own, closed } = sessionGroups({ sessions: entries, current })
    const key = (name) => (kind === 'cli' ? name : kind + ':' + name)
    const first = whole[key('used')] || find.q ? used : used.slice(0, 4)
    const showOwn = whole[key('own')] || find.q
    const canAdopt = kind === 'cli' && book.data.desktopCapabilities?.canAdopt
    return [
      first.length ? el('ul', { className: 'desk-list desk-sessions' }, first.map(one)) : own.length || closed.length ? null : note(find.q ? t('panels.find_none') : kind === 'desktop' ? t('panels.desktop_none') : t('panels.sessions_none')),
      used.length > 4 && !find.q ? more(key('used'), whole[key('used')] ? t('panels.fold') : t('panels.more', { count: used.length - 4 })) : null,
      own.length && !find.q ? more(key('own'), whole[key('own')] ? t('panels.own_fold') : t('panels.own_more', { count: own.length }), t('panels.own_more_hint', { count: own.length })) : null,
      showOwn && own.length ? el('ul', { className: 'desk-list desk-sessions' }, own.map(one)) : null,
      closed.length ? more(key('closed'), t('panels.closed_more', { count: closed.length }), canAdopt ? t('panels.closed_adopt') : t('panels.closed_hint')) : null,
      whole[key('closed')] && closed.length ? el('ul', { className: 'desk-list desk-sessions' }, closed.map(one)) : null,
    ]
  }
  const part = (...nodes) => { const section = block(t('panels.sessions'), ...nodes); section.dataset.part = 'sessions'; return section }
  const head = [note(said.set ? said.line : t('panels.decides', { name: who.display_name })), !custom.open && custom.error ? note(custom.error) : null,
    find.q || book.data.total > 12 ? el('input', { type: 'search', className: 'desk-field', value: find.text, maxLength: 120, placeholder: t('panels.find_hint'), 'aria-label': t('panels.find'), data: { key: 'session-find', keeps: 'text' },
      oncompositionstart: (event) => { event.target.dataset.keeps = '' }, oncompositionend: (event) => { event.target.dataset.keeps = 'text'; look(event.target) },
      oninput: (event) => { if (!event.isComposing) look(event.target) } }) : null,
    book.data.next_page ? note(t('panels.find_more', { shown: book.data.sessions.length, count: book.data.total })) : null]
  const cli = book.data.sessions.filter((entry) => surfaceOf(entry) === 'cli')
  const desk = book.data.sessions.filter((entry) => surfaceOf(entry) === 'desktop')
  const fold = customPart(who, at, Boolean(deskRow), said)
  // No desktop surface for this platform: one list, as before.
  if (!deskRow) return part(...head, ...list(cli, 'cli'), fold)
  const deskTip = DESK_HINT[who.platform] || t('panels.opened_only', { name: platformName(who.platform) })
  const title = (id) => { const surface = SURFACES.find((entry) => entry.id === id); return el('h4', { className: 'desk-surface', title: surface.help }, icon(surface.icon), surface.name, id === 'desktop' ? infoTip(deskTip, surface.name) : null) }
  const deskDown = Boolean(surfaceText(deskRow))
  return part(...head, title('desktop'), ...desktopPart(who, deskRow), ...(deskDown && !desk.length ? [] : list(desk, 'desktop')), title('cli'), ...list(cli, 'cli'), fold)
}

// The fine controls, folded away: which session this member uses in this room, whether that is locked, a new one made
// just for it. The default needs none of this: the member chooses, and the user can say so in the chat.
const custom = { open: false, busy: false, error: '', surface: 'cli', lock: false, purpose: '' }
const fresh = () => { book.stamp = null; custom.busy = false; render() }
async function assignCall(name, input) {
  custom.busy = true; custom.error = ''; render()
  const result = await core[name](input)
  if (!result.ok && result.error !== 'cancelled') custom.error = result.error === 'revision_conflict' ? t('panels.changed_elsewhere') : errorText(result.error)
  fresh()
  return result
}
function pinButton(who, at, entry) {
  const assignment = book.data?.assignment
  if (!has('setSessionAssignment')) return null
  // The one given already: the same button takes it back.
  if (assignment?.session_key === entry.key) return iconButton('pinChoice', t('panels.unassign'), () => assignCall('cancelSessionAssignment', { space_id: at, member_id: who.member_id, expected_revision: assignment.assignment_rev }), 'desk-icon desk-pin', { disabled: custom.busy, 'aria-pressed': 'true', data: { key: 'pin:' + entry.key } })
  // One that cannot be used here is not offered; the user's own only needs a yes first.
  if (entry.state === 'unavailable' || entry.reason !== 'approval_required' && sessionWhy(entry)) return null
  // The user's own session is given only after a yes in the shell's own window, which also lets the member in.
  // One already allowed is given like any other.
  if (entry.origin === 'user' && entry.access !== 'granted')
    return has('assignOwnSession') ? iconButton('pinChoice', t('panels.pin_own'), () => assignCall('assignOwnSession', { space_id: at, member_id: who.member_id, session_key: entry.key, locked: Boolean(assignment?.locked) }), 'desk-icon', { disabled: custom.busy, data: { key: 'pin:' + entry.key } }) : null
  return iconButton('pinChoice', t('panels.pin'), () => assignCall('setSessionAssignment', { space_id: at, member_id: who.member_id, session_key: entry.key, locked: Boolean(assignment?.locked), expected_revision: assignment?.assignment_rev ?? 0 }), 'desk-icon', { disabled: custom.busy, data: { key: 'pin:' + entry.key } })
}
// This member's own session rules, over what every member follows; and one for this room alone. Each can go back to
// following the level above. Read when the fold opens, again after each change.
const RULES = [
  { key: 'memberNew', title: t('panels.rule_new'), options: { allow: t('panels.rule_new_allow'), forbid: t('panels.rule_new_forbid') } },
  { key: 'sessionKinds', title: t('panels.rule_kinds'), options: { both: t('panels.rule_kinds_both'), cli: t('panels.rule_kinds_cli'), desktop: t('panels.rule_kinds_desktop') } },
  { key: 'userSessionAsk', title: t('panels.rule_own'), options: { first: t('panels.rule_own_first'), always: t('panels.rule_own_always'), never: t('panels.rule_own_never') }, risky: 'never' },
  { key: 'newDesktopPermission', title: t('panels.rule_permission'), options: { set: t('panels.rule_permission_set'), leave: t('panels.rule_permission_leave') } },
]
let rules = { id: '', data: null }
function readRules(who, at) {
  const id = [who.member_id, at].join(' ')
  if (rules.id === id || !has('readSessionCustomization')) return rules.id === id ? rules.data : null
  rules = { id, data: null }
  Promise.all([core.readSessionCustomization({ platform: who.platform }), core.readSessionCustomization({ member_id: who.member_id }), core.readSessionCustomization({ member_id: who.member_id, space_id: at })]).then(([platform, member, room]) => {
    if (rules.id !== id) return
    rules.data = platform.ok && member.ok && room.ok ? { platform: platform.data, member: member.data, room: room.data } : { error: errorText((platform.ok ? member.ok ? room : member : platform).error) }
    render()
  })
  return null
}
async function setRule(who, at, rule, layer, value) {
  const view = layer === 'room' ? rules.data.room : rules.data.member
  const held = view.overrides.find((item) => item.key === rule.key && item.layer === layer)
  const scope = { member_id: who.member_id, ...(layer === 'room' ? { space_id: at } : {}) }
  const revision = held ? { expected_revision: held.revision } : {}
  custom.busy = true; custom.error = ''; render()
  const result = value === ''
    ? (held ? await core.clearSessionCustomization({ key: rule.key, layer, ...scope, ...revision }) : { ok: true })
    : rule.risky === value ? await core.setRiskySessionCustom({ key: rule.key, value, layer: 'member', member_id: who.member_id })
      : await core.writeSessionCustomization({ key: rule.key, value, layer, ...scope, ...revision })
  if (!result.ok && result.error !== 'cancelled') custom.error = errorText(result.error)
  rules.id = ''
  fresh()
}
function rulesPart(who, at, where) {
  const data = readRules(who, at)
  if (!data) return note(t('panels.reading'))
  if (data.error) return note(data.error)
  const pick = (rule, layer, current, above, aboveName) => el('select', { className: 'desk-field', disabled: custom.busy, 'aria-label': rule.title + (layer === 'room' ? t('panels.rule_room_only') : ''), data: { key: 'rule:' + layer + ':' + rule.key }, onchange: (event) => setRule(who, at, rule, layer, event.target.value) },
    el('option', { value: '', selected: current === null }, t('panels.rule_follow', { above: aboveName, value: rule.options[above] })),
    Object.entries(rule.options).map(([id, label]) => el('option', { value: id, selected: current === id }, label)))
  const own = (view, key, layer) => view.overrides.find((item) => item.key === key && item.layer === layer)?.value ?? null
  return el('div', { className: 'desk-custom__rules' },
    blockHead(t('panels.rules_of', { name: who.display_name }), {
      gear: has('getSettings') ? gearButton(t('panels.rules_all'), () => openSettings({ page: 'members', focus: 'section:sessions' }), 'to-settings:rooms') : null,
    }),
    ...RULES.map((rule) => {
      // memberNew has no level above the member: its default is the one to follow.
      const above = rule.key === 'memberNew' ? 'allow' : data.platform.effective[rule.key]
      return el('label', { className: 'desk-custom__rule' }, el('span', {}, rule.title), pick(rule, 'member', own(data.member, rule.key, 'member'), above, rule.key === 'memberNew' ? t('panels.rule_above_default') : t('panels.rule_above_all')))
    }),
    el('label', { className: 'desk-custom__rule' }, el('span', {}, t('panels.rule_new_here', { where })), pick(RULES[0], 'room', own(data.room, 'memberNew', 'room'), data.member.effective.memberNew, t('panels.rule_above_member'))))
}

function customPart(who, at, desktop, said) {
  if (!has('setSessionAssignment')) return null
  const assignment = book.data?.assignment
  const where = at === 'lobby' || !spaceOf(at) ? t('panels.lobby') : titleOf(spaceOf(at))
  const toggle = button(custom.open ? t('panels.custom_fold') : t('panels.custom'), () => { custom.open = !custom.open; render() }, 'desk-act', { lead: icon('chevronRight', 14), 'aria-expanded': String(custom.open), data: { key: 'session-custom' }, title: t('panels.custom_hint') })
  if (!custom.open) return el('div', { className: 'desk-custom' }, toggle)
  const rev = assignment?.assignment_rev ?? 0
  // Only the kinds this member may use here.
  const kinds = rules.data?.room?.effective.sessionKinds || 'both'
  const surfaces = [['desktop', t('panels.kind_desktop')], ['cli', t('panels.kind_cli')]].filter(([id]) => (id !== 'desktop' || desktop) && (kinds === 'both' || kinds === id))
  if (!surfaces.some(([id]) => id === custom.surface)) custom.surface = surfaces[0]?.[0] || 'cli'
  // i18n-ok: a template may use the Chinese names of its two fields
  const previewName = t('panels.new_name', { name: (rules.data?.member?.effective.newSessionTitleTemplate || t('panels.name_template')).replace(/\{(room|房间)\}/g, where).replace(/\{(purpose|用途)\}/g, custom.purpose.trim() || t('panels.purpose_default')) })
  const purpose = el('input', { type: 'text', className: 'desk-field', maxLength: 56, value: custom.purpose, placeholder: t('panels.purpose_hint'), 'aria-label': t('panels.purpose'), title: previewName, oninput: (event) => { custom.purpose = event.target.value } })
  const pinNew = () => assignCall('sessionPinNew', { space_id: at, member_id: who.member_id, surface: custom.surface, lock: custom.lock, ...(custom.purpose.trim() ? { purpose: custom.purpose.trim() } : {}), expected_revision: rev }).then((result) => { if (result.ok) custom.purpose = '' })
  const assignTip = [t('panels.assign_scope', { name: who.display_name, where }), !assignment ? t('panels.assign_how') : ''].filter(Boolean).join(' ')
  return el('div', { className: 'desk-custom desk-custom--open' },
    el('div', { className: 'desk-block__head' }, toggle, infoTip(assignTip, t('panels.custom'))),
    assignment ? row(
      el('label', { className: 'desk-check' }, el('input', { type: 'checkbox', checked: assignment.locked, disabled: custom.busy, data: { key: 'session-lock' }, onchange: (event) => assignCall('setSessionAssignment', { space_id: at, member_id: who.member_id, session_key: assignment.session_key, locked: event.target.checked, expected_revision: rev }) }), t('panels.lock')),
      button(t('panels.unassign'), () => assignCall('cancelSessionAssignment', { space_id: at, member_id: who.member_id, expected_revision: rev }), 'desk-act', { disabled: custom.busy, data: { key: 'session-unpin' } })) : null,
    el('div', { className: 'desk-custom__new' },
      el('div', { className: 'desk-head-inline' }, el('strong', {}, t('panels.new_assign')), infoTip(previewName, t('panels.new_assign'))),
      row(...surfaces.map(([id, label]) => el('label', { className: 'desk-check' }, el('input', { type: 'radio', name: 'pin-surface', checked: custom.surface === id, onchange: () => { custom.surface = id } }), label)),
        el('label', { className: 'desk-check' }, el('input', { type: 'checkbox', checked: custom.lock, onchange: (event) => { custom.lock = event.target.checked } }), t('panels.new_lock'))),
      row(purpose, button(custom.busy ? t('panels.new_opening') : t('panels.new_open'), pinNew, 'btn-secondary', { disabled: custom.busy, data: { key: 'session-pin-new' } }))),
    rulesPart(who, at, where),
    custom.error ? note(custom.error) : null)
}

// Two collapsible drawers keep the member panel focused on the 4 everyday items (identity, permissions, model, quota/session)
// without removing any capability. Resets when switching to another member.
let drawer = { id: '', profile: false, sessions: false }
function drawerFor(id) {
  if (drawer.id !== id) drawer = { id, profile: false, sessions: false }
  return drawer
}

/** From the chat straight to what this member's sessions are and why. */
export function openSessions(id) {
  drawerFor(id).sessions = true
  openPanel('member', id)
  requestAnimationFrame(() => document.querySelector('#panel [data-drawer="sessions"]')?.scrollIntoView({ block: 'nearest' }))
}

const BY = { locked: 'panels.by_locked', recommended: 'panels.by_recommended', changed: 'panels.by_changed', self: 'panels.by_self', called: 'panels.by_called' }
const BY_YOU = { locked: 'panels.by_you_why_locked', recommended: 'panels.by_you_why_recommended' }
const calledFor = (entry) => tr(entry?.purpose) || entry?.title
const ALERT_LABEL = {
  disconnected: 'panels.current_session_disconnected',
  approval: 'panels.current_session_approval',
  occupied: 'panels.current_session_occupied',
  error: 'panels.current_session_error',
  locked: 'panels.current_session_locked',
}

function ensureSessionBook(who, here) {
  if (!who.binding || !has('memberSessions')) return
  const at = here ? ui.space : 'lobby'
  if (whole.id !== who.member_id) { whole = { id: who.member_id, own: false, used: false }; find.q = find.text = '' }
  const stamp = [at, find.q, who.binding_rev, who.state, ui.inbox.filter((item) => item.kind === 'session_access').length].join(' ')
  if (book.id !== who.member_id || book.stamp !== stamp) readBook(who, at, stamp)
}

function currentSessionSummary(who, here, problem, openDrawer) {
  ensureSessionBook(who, here)
  const data = book.id === who.member_id ? book.data : null
  const currentEntry = data?.current ? (data.sessions || []).find((entry) => entry.key === data.current) : null
  const assignedEntry = data?.assignment?.session_key ? (data.sessions || []).find((entry) => entry.key === data.assignment.session_key) : null
  const hasPendingApproval = ui.inbox.some((item) => item.kind === 'session_access' && item.member_id === who.member_id)
  const hasOccupiedInbox = ui.inbox.some((item) => item.kind === 'native_wait' && item.reason === 'open_elsewhere' && item.member_id === who.member_id)
  const view = summarizeMemberSession({
    connected: Boolean(who.binding),
    problem,
    error: book.id === who.member_id ? book.error : '',
    hasPendingApproval,
    hasOccupiedInbox,
    currentKey: data?.current ?? null,
    currentTitle: currentEntry?.title ?? null,
    currentSurface: currentEntry ? surfaceOf(currentEntry) : null,
    currentState: currentEntry?.state ?? null,
    currentReason: currentEntry?.reason ?? null,
    locked: Boolean(data?.assignment?.locked),
    assignedTitle: assignedEntry?.title ?? null,
  })
  const surfaceIcon = view.surface === 'desktop' ? 'monitor' : 'terminal'
  // Called as in the list below: what it is for, else its name.
  const named = currentEntry ? sessionText(currentEntry, { current: data.current, spaceName: ({ space_id, title }) => (spaceOf(space_id) ? titleOf(spaceOf(space_id)) : title), platform: who.platform }).title : ''
  const titleText = named || view.title || t('panels.current_session_auto')
  const chose = currentEntry ? chosenBy(data.effectiveSelection?.source) : null
  const by = chose === 'self' && data.effectiveSelection?.called ? 'called' : chose
  // What is wrong comes first; otherwise who settled on this one.
  const badgeText = view.alert && view.alert !== 'locked' ? t(ALERT_LABEL[view.alert]) : by ? t(BY[by]) : view.alert ? t(ALERT_LABEL[view.alert]) : ''
  const why = by === 'changed' ? [assignmentText(data, () => calledFor(assignedEntry)).line, data.reason && choiceReason(data.reason)].filter(Boolean).join(' ') : by === 'locked' || by === 'recommended' ? t(BY_YOU[by]) : data?.reason ? choiceReason(data.reason) : ''
  const { context } = currentEntry || {}
  const meta = currentEntry ? [currentEntry.last_used && t('panels.used_ago', { when: agoText(currentEntry.last_used) }), context?.status === 'reported' && context.size > 0 && t('panels.context_at', { percent: Math.min(100, Math.round(context.used / context.size * 100)) })].filter(Boolean).join(' · ') : ''
  // Its size is not told, and a fresh one is the user's to open; past this the answers get slower and worse.
  const long = who.limited && context?.status === 'reported' && context.used > 150_000 ? t('panels.conversation_long', { used: Math.round(context.used / 10_000) * 10_000 }) : ''
  const urgent = view.alert && view.alert !== 'locked'
  const warn = view.warn || by === 'changed' || Boolean(long)
  const tone = urgent || by === 'changed' ? 'warn' : by === 'locked' || view.alert ? 'ok' : by === 'recommended' ? 'active' : 'neutral'
  return el('button', {
    type: 'button',
    className: 'desk-session-summary' + (warn ? ' desk-session-summary--warn' : ''),
    title: [t('panels.current_session_expand'), why, currentEntry?.cwd].filter(Boolean).join('\n'),
    data: { key: 'session-summary' },
    onclick: openDrawer,
  },
    el('span', { className: 'desk-session-summary__head' },
      el('span', { className: 'desk-session-summary__icon', 'aria-hidden': 'true' }, icon(surfaceIcon, 14)),
      el('span', { className: 'desk-session-summary__label' }, t('panels.current_session')),
      badgeText ? el('span', { className: 'desk-mem-tag desk-mem-tag--' + tone }, badgeText) : null,
      el('span', { className: 'desk-session-summary__go', 'aria-hidden': 'true' }, icon('chevronRight', 14))),
    el('span', { className: 'desk-session-summary__body' },
      el('strong', { className: 'desk-session-summary__name' }, titleText),
      why ? el('span', { className: 'desk-session-summary__why' }, why) : null,
      meta ? el('span', { className: 'desk-session-summary__label' }, meta) : null,
      long ? el('span', { className: 'desk-session-summary__why' }, long) : null))
}

function drawerBlock(key, title, subtitle, isOpen, onToggle, children) {
  return el('section', { className: 'desk-block desk-drawer' + (isOpen ? ' desk-drawer--open' : ''), data: { drawer: key } },
    el('button', {
      type: 'button',
      className: 'desk-drawer__head',
      'aria-expanded': String(isOpen),
      data: { key: 'drawer:' + key },
      onclick: onToggle,
    },
      el('span', { className: 'desk-drawer__mark', 'aria-hidden': 'true' }, icon('chevronRight', 14)),
      el('span', { className: 'desk-drawer__text' },
        el('strong', {}, title),
        subtitle ? el('span', { className: 'desk-drawer__sub' }, subtitle) : null)),
    isOpen ? el('div', { className: 'desk-drawer__body' }, ...children.filter(Boolean)) : null)
}

function member(id) {
  const who = memberOf(id)
  if (!who) return null
  const here = ui.members.some((entry) => entry.member_id === id)
  const problem = who.state && memberProblem(who)
  const binding = who.binding
  const state = drawerFor(id)
  const openDrawer = (which) => {
    state[which] = true
    render()
    requestAnimationFrame(() => document.querySelector(`#panel [data-drawer="${which}"]`)?.scrollIntoView({ block: 'nearest', behavior: motion.reduced() ? 'auto' : 'smooth' }))
  }
  const profileParts = [
    has('updateSettings') ? block(t('panels.name'), nameForm(who)) : null,
    has('updateSettings') ? block(blockHead(t('panels.avatar'), { tip: t('panels.look_note') }), ...lookForm(who)) : null,
    has('updateSettings') ? block(blockHead(t('panels.role'), { tip: t('panels.role_note') }), roleForm(who)) : null,
    who.about ? block(blockHead(t('panels.about'), { tip: t('panels.about_note') }), el('p', {}, who.about)) : null,
  ].filter(Boolean)
  const sessionTotal = book.id === who.member_id && book.data ? book.data.total : null
  const sessionSub = [platformName(who.platform), sessionTotal !== null ? t('panels.drawer_sessions_count', { count: sessionTotal }) : ''].filter(Boolean).join(' · ')
  const sessionParts = [
    sessions(who, here),
    binding || who.platform ? block(t('panels.connection'), facts([[t('panels.platform'), platformName(who.platform)], [t('panels.valid_until'), binding?.expires_at && dayText(binding.expires_at)]]), joining === who.platform ? note(JOINING) : connection(who)) : connection(who),
  ].filter(Boolean)
  const metaLine = [platformName(who.platform), who.role ? who.role : ''].filter(Boolean).join(' · ')
  return {
    title: who.display_name,
    nodes: [
      block('',
        row(
          avatar(who),
          el('div', { className: 'desk-member-ident' },
            el('span', { className: 'desk-member-ident__state' }, who.state ? memberState(who) : t('panels.state_hidden')),
            metaLine ? el('span', { className: 'desk-note desk-member-ident__meta' }, metaLine) : null),
          profileParts.length ? iconButton('pencil', t('panels.edit_profile'), () => openDrawer('profile'), 'desk-icon desk-head-btn', { data: { key: 'edit-profile' } }) : null),
        problem ? note(problem) : null,
        who.limited && who.reason === 'conversation_away' ? conversationHelp() : null,
        row(
          reconnectButton(who),
          spaceOf()?.kind === 'direct' && here ? null : button(t('panels.direct'), () => openDirect(id), 'btn-primary'),
          has('updateMember') && ['ready', 'busy', 'paused'].includes(who.state) ? button(who.state === 'paused' ? t('panels.resume') : t('panels.pause'), () => act('updateMember', { member_id: id, paused: who.state !== 'paused' })) : null,
          who.limited && who.state === 'ready' && has('releaseConversation') ? iconButton('door', t('panels.release'), async () => { const result = await act('releaseConversation', { space_id: ui.space, member_id: id }); if (result?.ok) say(t('panels.released')) }, 'desk-icon desk-head-btn', { data: { key: 'release' } }) : null)),
      who.limited ? placePart(who) : null,
      who.tier || who.native_permissions ? block(t('panels.can_do'), who.tier && !who.limited ? tierPicker(who) : null, note(nativeText(who)), has('listAllowed') ? allowedPart(who) : null) : (has('listAllowed') ? allowedPart(who) : null),
      has('getMemberModels') && who.at && who.binding ? block(blockHead(t('panels.models'), {
        tip: t('panels.models_note'),
        gear: iconButton('refresh', looking(id, who.at) ? t('panels.models_reading') : t('panels.models_again'), () => lookAgain(id, who.at), 'desk-icon desk-head-btn', { disabled: looking(id, who.at), data: { key: 'models-again' } }),
      }), ...modelPart(id, who.at)) : null,
      // In a direct chat this panel is where its details are.
      spaceOf()?.kind === 'direct' && spaceOf().member_ids.includes(id) ? folderPart(spaceOf()) : null,
      quotaPart(who),
      (who.binding && has('memberSessions')) || problem ? block('', currentSessionSummary(who, here, problem, () => openDrawer('sessions'))) : null,
      profileParts.length ? drawerBlock('profile', t('panels.drawer_profile'), who.role || t('panels.drawer_profile_hint'), state.profile, () => { state.profile = !state.profile; render() }, profileParts) : null,
      sessionParts.length ? drawerBlock('sessions', t('panels.drawer_sessions'), sessionSub, state.sessions, () => { state.sessions = !state.sessions; render() }, sessionParts) : null,
      // Global defaults stay in one place: a normal button at the foot of the panel.
      has('getSettings') ? el('div', { className: 'desk-panel-foot' },
        button(t('panels.shared_rules_go'), () => openSettings({ page: 'members' }), 'desk-act', { lead: icon('settings', 14), title: t('panels.shared_rules_hint'), data: { key: 'to-settings:members' } })) : null,
    ],
  }
}

// ---- space ----

function titleForm(here) {
  const field = el('input', { value: here.title, maxLength: 40, 'aria-label': t('panels.room_name'), className: 'desk-field' })
  const save = (event) => {
    event.preventDefault()
    const title = field.value.trim()
    field.blur()
    if (title && title !== here.title) act('updateSpace', { space_id: here.space_id, title })
  }
  return el('form', { className: 'desk-row', onsubmit: save }, field, el('button', { type: 'submit', className: 'btn-secondary' }, t('panels.rename')))
}

// Where members work here. The shell picks the folder and asks; the page only shows it.
function folderPart(here) {
  if (!here || here.state === 'archived' || !has('setProjectFolder')) return null
  const set = async (clear) => { const result = await act('setProjectFolder', { space_id: here.space_id, clear }); if (result?.ok) say(t(clear ? 'panels.folder_cleared' : 'panels.folder_set')) }
  return block(blockHead(t('panels.folder'), { tip: t('panels.folder_note') }),
    here.folder ? el('p', { className: 'desk-path', title: here.folder }, icon('folder', 14), el('span', {}, here.folder)) : note(t('panels.folder_none')),
    row(button(t(here.folder ? 'panels.folder_change' : 'panels.folder_pick'), () => set(false), 'desk-act', { lead: icon('folder', 14), data: { key: 'folder-pick' } }),
      here.folder ? button(t('panels.folder_clear'), () => set(true), 'desk-act', { lead: icon('undo', 14), data: { key: 'folder-clear' } }) : null))
}

function summaryForm(here) {
  const field = el('input', { value: here.summary || '', maxLength: 200, 'aria-label': t('panels.room_brief'), placeholder: t('panels.room_brief_hint'), className: 'desk-field' })
  const save = (event) => {
    event.preventDefault()
    const summary = field.value.trim()
    field.blur()
    if (summary !== (here.summary || '')) act('updateSpace', { space_id: here.space_id, summary })
  }
  return el('form', { className: 'desk-row', onsubmit: save }, field, el('button', { type: 'submit', className: 'btn-secondary' }, t('panels.room_brief_save')))
}

// A member whose platform allows non-commercial use alone sees nothing of a place until the user lets it in there.
function placePart(who) {
  const here = spaceOf()
  if (!has('setMemberPlace') || !here || here.kind === 'direct' || here.state === 'archived') return null
  const now = ui.members.find((entry) => entry.member_id === who.member_id)
  const where = here.kind === 'lobby' ? t('panels.lobby') : titleOf(here)
  return block(blockHead(t('panels.place'), { tip: t('panels.place_note') }),
    here.for_money ? note(t('panels.place_money', { room: where }))
      : el('label', { className: 'desk-check' }, el('input', { type: 'checkbox', checked: Boolean(now) && !now.closed_here, data: { key: 'place' }, onchange: async (event) => { const on = event.target.checked; const result = await act('setMemberPlace', { space_id: here.space_id, member_id: who.member_id, on }); if (!result?.ok) render() } }), t('panels.place_here', { room: where })))
}
// How to open a conversation for it, with the folder ready to paste.
function conversationHelp(folder = openIn) {
  if (!folder) { if (!platforms) loadPlatforms(); return note(t('panels.conversation_steps')) }
  return el('div', {}, note(t('panels.conversation_steps')), row(el('p', { className: 'desk-path', title: folder }, icon('folder', 14), el('span', {}, folder)),
    iconButton('copy', t('panels.copy_folder'), async () => say(await copyText(folder) ? t('chat.app.copied') : t('chat.app.copy_failed')), 'desk-icon', { data: { key: 'copy-folder' } })))
}
function moneyPart(here) {
  if (!has('setRoomMoney') || here.kind === 'direct' || here.state === 'archived' || !here.for_money && !ui.roster.some((who) => who.limited)) return null
  return block(blockHead(t('panels.money'), { tip: t('panels.money_note') }),
    el('label', { className: 'desk-check' }, el('input', { type: 'checkbox', checked: Boolean(here.for_money), data: { key: 'money' }, onchange: async (event) => { const on = event.target.checked; const result = await act('setRoomMoney', { space_id: here.space_id, on }); if (!result?.ok) render() } }), t('panels.money_here')))
}

function visibilityPicker(here) {
  const pick = (visibility) => {
    if (here.visibility === visibility) return
    act('setRoomVisibility', { space_id: here.space_id, visibility })
  }
  return el('div', { className: 'desk-seg', role: 'group', 'aria-label': t('panels.who_sees') },
    el('button', {
      type: 'button',
      className: 'desk-seg__btn',
      'aria-pressed': String(here.visibility === 'all'),
      data: { key: 'vis:all' },
      onclick: () => pick('all'),
    }, icon('groupRooms', 14), t('panels.who_sees_all')),
    el('button', {
      type: 'button',
      className: 'desk-seg__btn',
      'aria-pressed': String(here.visibility === 'members'),
      data: { key: 'vis:members' },
      onclick: () => pick('members'),
    }, icon('groupPrivate', 14), t('panels.who_sees_members')))
}

function space(id) {
  const here = spaceOf(id)
  if (!here) return null
  const room = here.kind === 'room'
  const closed = here.state === 'archived'
  // In a room, one that was not let in belongs with those who are not here, whether it was invited once or not.
  const shut = new Set(id === ui.space ? ui.members.filter((entry) => room && entry.closed_here).map((entry) => entry.member_id) : [])
  const hereMembers = id === ui.space ? ui.members.filter((entry) => !shut.has(entry.member_id)) : ui.roster.filter((entry) => here.member_ids.includes(entry.member_id))
  const outside = room && !closed ? ui.roster.filter((entry) => shut.has(entry.member_id) || !here.member_ids.includes(entry.member_id)) : []
  // Inviting one with terms of its own is a question of its own; a room for making money has no place for it.
  const inviting = (entry) => !entry.limited ? move(t('panels.invite'), 'invite', entry) : here.for_money || !has('setMemberPlace') ? null
    : button(t('panels.invite'), () => act('setMemberPlace', { space_id: id, member_id: entry.member_id, on: true }), 'desk-act', { 'aria-label': t('panels.label_member', { label: t('panels.invite'), name: entry.display_name }), data: { key: 'invite:' + entry.member_id } })
  const change = (label, fields) => button(label, () => act('updateSpace', { space_id: id, ...fields }))
  const move = (label, action, entry) => button(label, () => act('updateSpace', { space_id: id, action, member_id: entry.member_id }), 'desk-act', { 'aria-label': t('panels.label_member', { label, name: entry.display_name }), data: { key: `${action}:${entry.member_id}` } })
  const person = (entry, state, action) => el('li', { className: 'desk-person' }, el('button', { type: 'button', className: 'desk-item', data: { key: 'p:' + entry.member_id }, onclick: () => openPanel('member', entry.member_id) }, avatar(entry), el('span', { className: 'desk-item__name' }, entry.display_name), state ? el('span', { className: 'desk-item__state' }, state) : null), action)
  const allWorks = placeWorks(ui.works, id, new Set((ui.inbox || []).filter((item) => ['work_stalled', 'project_stuck', 'project_waiting', 'work_unclaimed'].includes(item.reason)).map((item) => item.item_id)))
  const spaceWorks = wholeWorks.has(id) ? allWorks : allWorks.slice(0, WORKS_FIRST)
  const canEditVisibility = room && !closed && has('setRoomVisibility')
  const roomFacts = [
    canEditVisibility ? null : [t('panels.who_sees'), here.visibility === 'members' ? t('panels.who_sees_value') : t('panels.who_sees_all')],
    [t('panels.origin'), [madeBy(here, ui.human.member_id, nameOf), here.source ? button(t('panels.origin_open'), () => openMessage(here.source.space_id, here.source.message_id, { fromRoom: here.space_id }), 'desk-act', { lead: icon('quote', 14) }) : null]],
  ].filter(Boolean)
  return {
    title: titleOf(here),
    nodes: [
      here.summary ? block('', el('p', {}, here.summary)) : null,
      spaceWorks.length ? block(t('panels.works'),
        el('ul', { className: 'desk-list desk-panel-works' }, spaceWorks.map((item) => {
          const st = WORK_STATE[item.state] || { label: t('panels.work_active'), kind: 'active' }
          const ver = verificationText(item.verification, nameOf)
          return el('li', { className: 'desk-panel-work' },
            row(el('span', { className: 'desk-mem-tag desk-mem-tag--' + st.kind }, st.label), el('strong', {}, item.title)),
            note([item.owner_id ? t('panels.work_owner', { name: nameOf(item.owner_id) }) : t('panels.work_unclaimed'), item.blocker ? t('panels.work_blocked', { reason: tr(item.blocker.reason) }) : item.progress].filter(Boolean).join(' · ')),
            el('p', { className: 'desk-wb-ver desk-wb-ver--' + ver.kind }, ver.text))
        })),
        row(allWorks.length > WORKS_FIRST ? button(wholeWorks.has(id) ? t('panels.works_less') : t('panels.works_rest', { count: allWorks.length - WORKS_FIRST }), () => { if (!wholeWorks.delete(id)) wholeWorks.add(id); render() }, 'desk-act', { lead: icon('chevronRight', 14), 'aria-expanded': String(wholeWorks.has(id)), data: { key: 'works-all' } }) : null,
          has('getWorkbench') ? button(t('panels.works_more'), () => { setBenchPage('tasks'); openView('workbench') }, 'desk-act', { lead: icon('workbench', 14) }) : null)) : null,
      block(room ? t('panels.members') : blockHead(t('panels.members'), { tip: t('panels.lobby_note') }), hereMembers.length ? el('ul', { className: 'desk-list' }, hereMembers.map((entry) => person(entry, memberState(entry), room && !closed ? move(t('panels.remove'), 'leave', entry) : null))) : note(t('panels.members_none'))),
      outside.length ? block(blockHead(t('panels.not_here'), { tip: t('panels.invite_note') }), el('ul', { className: 'desk-list' }, outside.map((entry) => person(entry, '', inviting(entry))))) : null,
      folderPart(here),
      moneyPart(here),
      canEditVisibility ? block(blockHead(t('panels.who_sees'), { tip: t('panels.who_sees_note') }), visibilityPicker(here)) : null,
      room ? block(t('panels.room'), facts(roomFacts),
        closed ? null : titleForm(here), closed ? null : summaryForm(here)) : null,
      room && !closed ? block(blockHead(t('panels.notices'), {
        tip: t('panels.notices_note'),
        gear: has('getSettings') ? gearButton(t('panels.notices_all'), () => openSettings({ focus: 'notify.rooms' }), 'to-settings:notify.rooms') : null,
      }), el('label', { className: 'desk-check' }, el('input', { type: 'checkbox', checked: !here.quiet, data: { key: 'quiet' }, onchange: (event) => act('updateSpace', { space_id: id, quiet: !event.target.checked }) }), t('panels.notices_room')),
        // This room's own choice, against the one every room follows unless it says otherwise.
        here.quiet ? row(el('span', { className: 'set-chip set-chip--changed' }, t('panels.notices_only')), button(t('panels.notices_reset'), () => act('updateSpace', { space_id: id, quiet: false }), 'desk-act', { lead: icon('undo', 14), data: { key: 'quiet-reset' } })) : null) : null,
      room ? block(blockHead(t('panels.manage'), { tip: t('panels.manage_note') }), row(
        closed ? change(t('panels.reopen'), { action: 'reopen' }) : [change(here.pinned ? t('panels.unpin') : t('panels.pin_room'), { pinned: !here.pinned }), here.state === 'paused' ? change(t('panels.resume'), { action: 'resume' }) : change(t('panels.pause_room'), { action: 'pause' }), change(t('panels.archive'), { action: 'archive' })],
        has('deleteRoom') ? button(t('panels.delete_room'), () => act('deleteRoom', { space_id: id }), 'desk-act desk-act--danger', { lead: icon('trash', 14), data: { key: 'delete-room' } }) : null,
      )) : null,
    ],
  }
}

// ---- message ----

function message(id) {
  const said = ui.messages.find((entry) => entry.message_id === id)
  if (!said) return null
  return {
    title: t('panels.message'),
    nodes: [
      block('', el('p', { className: 'desk-excerpt' }, said.body)),
      block(t('panels.source'), facts([[t('panels.source_who'), nameOf(said.author_id)], [t('panels.source_when'), timeText(said.created_at)], [t('panels.source_where'), titleOf(spaceOf())]])),
      said.deliveries?.length ? block(t('panels.received'), said.deliveries.map((entry) => { const view = deliveryDetail(entry); return el('div', { className: 'desk-delivery' }, el('strong', {}, nameOf(entry.member_id)), el('span', {}, view.got), el('span', { className: 'desk-item__state' }, view.step)) })) : said.author_id === ui.human.member_id ? note(t('panels.received_none')) : null,
    ],
  }
}

export const panels = { file: filePanel, member, space, message }

// ---- views ----

const inbox = {
  title: t('panels.inbox'),
  subtitle: t('panels.inbox_note'),
  draw: () => (ui.inbox.length || ui.waiting.length ? inboxCards({ fromInbox: true }) : [el('p', { className: 'desk-empty' }, t('panels.inbox_empty'))]),
}

let asked = { text: '', id: '' } // the same request sent twice must not open two rooms
const newRoom = {
  title: t('panels.new_room'),
  subtitle: t('panels.new_room_note'),
  draw: () => {
    const { source } = ui
    const title = el('input', { className: 'desk-field', value: source ? suggestRoomTitle(stripMarkdown(source.body)) : '', maxLength: 40, required: true, placeholder: t('panels.new_room_hint') })
    const summary = el('input', { className: 'desk-field', maxLength: 200, placeholder: t('panels.room_brief_hint') })
    const people = ui.roster.map((entry) => el('label', { className: 'desk-check' }, el('input', { type: 'checkbox', value: entry.member_id, checked: true }), avatar(entry), entry.display_name))
    // A room nobody is in is allowed, but no one would answer there: said while choosing, not after the first message.
    const alone = el('p', { className: 'desk-note', role: 'status', hidden: ui.roster.length > 0 }, t('panels.new_room_alone'))
    const who = el('fieldset', { onchange: () => { alone.hidden = people.some((label) => label.firstElementChild.checked) } }, el('legend', {}, t('panels.new_room_who')), people, alone)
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
      source ? el('div', { className: 'desk-head-inline' }, el('p', { className: 'desk-excerpt' }, source.body), infoTip(t('panels.new_room_from'), t('panels.new_room'))) : null,
      el('label', {}, t('panels.new_room_name'), title), el('label', {}, t('panels.new_room_brief'), summary),
      who,
      el('label', { className: 'desk-check' }, closed, t('panels.new_room_who_note')),
      row(el('button', { type: 'submit', className: 'btn-primary' }, t('panels.new_room_go')), button(t('panels.cancel'), () => exitTransientView())))]
  },
}

let platforms = null
let openIn = ''
let joining = ''
const JOINING = t('panels.join_confirm')
async function join(platform, member_id) {
  if (joining) return
  const wasEmpty = ui.roster.length === 0
  const second = !member_id && ui.roster.some((who) => who.platform === platform)
  joining = platform
  render()
  const result = await core.connectMember({ platform, ...(member_id ? { member_id } : {}) })
  joining = ''
  platforms = null
  if (!result.ok) { if (result.error !== 'cancelled') say(errorText(result.error)); return render() }
  ui.rejoin = null
  if (ui.view === 'connect') openSpace('lobby')
  await load()
  const made = second && memberOf(result.data?.member_id)
  // Two of one platform are told apart by name and by what they look after: show where to set both.
  if (made) { openPanel('member', made.member_id); return say(t('panels.joined_second', { name: made.display_name })) }
  say(wasEmpty ? t('panels.joined_first') : t('panels.joined'))
}
const loadPlatforms = async () => { const result = await core.listPlatforms({ look: true }); platforms = result.ok ? result.data.platforms.filter((entry) => !entry.opt_in || entry.installed) : []; openIn = platforms.find((entry) => entry.open_in)?.open_in || openIn; render() }

function platformCard(entry) {
  const open = entry.installed && !entry.problem
  const busy = joining === entry.platform
  const help = platformHelp(entry)
  // Someone who was here before comes back as the same member, with the same name and past.
  const back = ui.rejoin ? [ui.rejoin] : (entry.former_member_ids || []).map(memberOf).filter(Boolean)
  const mine = ui.roster.filter((who) => who.platform === entry.platform)
  const go = (label, member_id, first) => button(label, () => join(entry.platform, member_id), first ? 'btn-primary' : 'btn-secondary', { disabled: Boolean(joining), data: { key: (member_id ? 'back:' + member_id + ':' : 'new:') + entry.platform } })
  return el('article', { className: 'desk-card' + (busy ? ' desk-card--joining' : '') },
    row(
      el('div', { className: 'desk-head-inline' }, el('h3', {}, entry.name), open && !busy && !ui.rejoin && mine.length === 1 ? infoTip(t('panels.join_another_note'), entry.name) : null),
      el('span', { className: 'desk-item__state' }, busy ? t('panels.joining') : platformState(entry, { hasMember: mine.length > 0 }))),
    mine.length ? el('p', {}, t('panels.members_here', { names: list(mine.map((who) => who.display_name)) })) : null,
    entry.installed ? null : getLinks([entry], false),
    !busy && help ? note(help) : null,
    entry.opt_in && !mine.length ? note(t('panels.opt_in_note')) : null,
    entry.opt_in && !busy && entry.desktop_link?.enabled && entry.desktop_link.reason === 'no_conversation' ? conversationHelp(entry.open_in) : null,
    !busy && pluginText(entry) ? note(pluginText(entry)) : null,
    busy ? el('p', { className: 'desk-joining-note' }, t('panels.joining_named', { name: entry.name, note: JOINING })) : open ? row(back.map((who, i) => go(`${ui.rejoin ? t('panels.rejoin_with') : t('panels.rejoin')} ${who.display_name}`, who.member_id, !i)), ui.rejoin ? null : go(mine.length ? t('panels.join_another') : back.length ? t('panels.join_new') : t('panels.connection'), undefined, !mine.length && !back.length)) : null)
}

const connect = {
  title: t('panels.connect'),
  subtitle: t('panels.connect_note'),
  // What is installed and connected may have changed since the last look.
  opened: () => { platforms = null },
  draw: () => {
    if (!platforms) { loadPlatforms(); return [note(t('panels.connect_looking'))] }
    const ordered = sortPlatforms(platforms)
    const anyReady = ordered.some((entry) => entry.installed && !entry.problem && !entry.connected)
    const anyConnected = ordered.some((entry) => entry.connected)
    const intro = !ui.rejoin && !ui.roster.length
      ? el('div', { className: 'desk-head-inline' }, el('span', { className: 'desk-note' }, t('panels.connect_note')), infoTip(t('panels.connect_how'), t('panels.connect')))
      : null
    const noneReady = !anyReady && !anyConnected
      ? el('div', { className: 'desk-block desk-connect-none' },
        el('div', { className: 'desk-head-inline' }, el('p', {}, t('panels.connect_none')), infoTip(t('panels.connect_none_how'), t('panels.connect_none'))))
      : null
    return [intro, noneReady, ...ordered.map(platformCard), row(button(t('panels.look_again'), () => { platforms = null; render() }), button(t('panels.back'), () => exitTransientView()))].filter(Boolean)
  },
}

export const views = { inbox, newRoom, newProject, schedule: scheduleView, connect, memory: memoryView, workbench: workbenchView }
