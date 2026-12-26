// The lobby before anything was said: who can be brought in, what to install when nobody can,
// a read-only preview when nothing is installed yet, and first things to say once someone joins.
import type { DesktopBridge, PlatformEntry } from '../../../shared/index.mts'
import { has, load, openView, render, say, ui } from './app.ts'
import { button, el } from './dom.ts'
import { icon } from './icons.ts'
import { list, t } from '../i18n/index.ts'
import { errorText } from './view.js'
import {
  canShowDemoPreview,
  createInviteBatchState,
  platformInvitePhase,
  remainingJoiningNames,
  runStaggeredInvite,
  starterCardIds,
  type PlatformInvitePhase,
} from './first-run-model.ts'

const { core } = (window as unknown as { desktop: DesktopBridge }).desktop

/** Where each platform is downloaded, from the maker itself. Opened in the system browser. */
export const OFFICIAL: Record<string, string> = {
  claude: 'https://claude.com/download',
  codex: 'https://openai.com/codex/',
  agy: 'https://antigravity.google/download',
  dsh: 'https://download.deepseek.com/desktop/dsh-latest-windows-x64.exe',
}
const ready = (entry: PlatformEntry) => entry.installed && !entry.problem

let found: PlatformEntry[] | null = null
let looking = false
let looked = 0
let demoPreviewOpen = false
const batch = createInviteBatchState()
const left = new Set<string>() // found, but the user took the tick away

async function look() {
  if (looking) return
  looking = true
  const result = await core.listPlatforms({ look: true })
  looking = false
  looked = Date.now()
  found = result.ok ? result.data.platforms.filter((entry) => entry.problem !== 'unsupported_platform' && !entry.opt_in) : found ?? []
  if (found.some((entry) => entry.installed)) demoPreviewOpen = false
  render()
}
// Coming back from installing or signing in somewhere else: look again without being asked.
addEventListener('focus', () => {
  if (!ui.roster.length && ui.loaded && ui.view === 'space' && found && !batch.joining.size && !demoPreviewOpen && Date.now() - looked > 3000) void look()
})

function joinedSet(): Set<string> {
  const out = new Set(batch.joined)
  for (const member of ui.roster) {
    if (member.binding && member.platform) out.add(String(member.platform))
  }
  return out
}

/** Names of platforms still being verified after the first member already entered the Lobby. */
export function joiningSummary(): string {
  const remaining = remainingJoiningNames(batch, joinedSet())
  return remaining.length ? t('start.still_joining', { names: list(remaining) }) : ''
}

function showDemo(open: boolean) {
  demoPreviewOpen = open
  render()
  document.getElementById('stream')!.scrollTop = 0
}

/** Closes the read-only zero-AI preview if it is open; returns true when handled. */
export function closeDemoPreview(): boolean {
  if (!demoPreviewOpen) return false
  showDemo(false)
  return true
}

async function invite(entries: PlatformEntry[]) {
  await runStaggeredInvite(batch, entries, {
    onJoined: core.onJoined,
    connectMembers: core.connectMembers,
    errorText: (code) => errorText(code),
    hasLobbyMember: () => ui.roster.length > 0,
    onLoad: () => load(),
    onRender: () => render(),
    onFailureToast: (platform, reason) => say(t('start.failed', { platform, reason }), { duration: 12000 }),
    onBatchError: (reason) => say(reason),
  })
}

/** One line per platform that is not on this computer: what account it uses, and its official site. */
export function getLinks(entries: PlatformEntry[], named = true) {
  const listed = entries.filter((entry) => !entry.installed && OFFICIAL[entry.platform])
  return listed.length ? el('ul', { className: 'desk-get' }, listed.map((entry) => el('li', {},
    named ? el('strong', {}, entry.name) : null, el('span', { className: 'desk-note' }, t('start.need.' + entry.platform)),
    el('a', { className: 'desk-act', href: OFFICIAL[entry.platform], target: '_blank', rel: 'noreferrer', 'aria-label': t('start.get_label', { platform: entry.name }) }, t('start.get'))))) : null
}

function statusChip(phase: PlatformInvitePhase) {
  const labelKey: Record<PlatformInvitePhase, string> = {
    ready: 'start.installed',
    needs_login: 'start.needs_login',
    joining: 'start.status_joining',
    joined: 'start.status_joined',
    failed: 'start.status_failed',
  }
  return el('span', { className: `desk-found__status desk-found__status--${phase}` }, t(labelKey[phase]))
}

function readOnlyDemoPreview() {
  return el('div', { className: 'desk-empty desk-empty--demo', data: { key: 'demo-preview' } },
    el('div', { className: 'desk-demo-banner', role: 'status' },
      el('span', { className: 'desk-demo-banner__text' }, t('start.demo_banner')),
      button(t('start.demo_close'), () => showDemo(false), 'btn-secondary', { lead: icon('chevronLeft', 14), data: { key: 'close-demo-preview' } })),
    el('section', { className: 'desk-demo-card' },
      el('p', { className: 'desk-demo-card__head' }, icon('people', 14), el('strong', {}, t('start.demo_step_chat'))),
      el('div', { className: 'desk-demo-msg desk-demo-msg--user' },
        el('span', { className: 'desk-demo-msg__who' }, t('start.demo_user_label')),
        el('p', {}, t('start.demo_user_msg'))),
      el('div', { className: 'desk-demo-msg' },
        el('span', { className: 'desk-demo-msg__who' }, t('start.demo_a_name')),
        el('p', {}, t('start.demo_a_msg'))),
      el('div', { className: 'desk-demo-msg' },
        el('span', { className: 'desk-demo-msg__who' }, t('start.demo_b_name')),
        el('p', {}, t('start.demo_b_msg')))),
    el('div', { className: 'desk-demo-grid' },
      el('section', { className: 'desk-demo-card' },
        el('p', { className: 'desk-demo-card__head' }, icon('shield', 14), el('strong', {}, t('start.demo_step_ask'))),
        el('p', { className: 'desk-demo-card__title' }, t('start.demo_ask_title')),
        el('p', { className: 'desk-note' }, t('start.demo_ask_detail')),
        el('div', { className: 'desk-demo-acts' },
          el('button', { type: 'button', className: 'btn-secondary', disabled: true }, t('start.demo_ask_allow')),
          el('button', { type: 'button', className: 'desk-act', disabled: true }, t('start.demo_ask_deny')))),
      el('section', { className: 'desk-demo-card' },
        el('p', { className: 'desk-demo-card__head' }, icon('workbench', 14), el('strong', {}, t('start.demo_step_wb'))),
        el('p', { className: 'desk-demo-card__title' }, t('start.demo_wb_title')),
        el('p', { className: 'desk-found__status desk-found__status--joined' }, icon('check', 12), t('start.demo_wb_state')))))
}

export function welcome() {
  const shell = (...nodes: unknown[]) => el('div', { className: 'desk-empty desk-empty--welcome' },
    el('p', { className: 'desk-empty__title' }, t('start.title')), el('p', { className: 'desk-empty__sub' }, t('start.sub')), ...nodes as Node[])
  if (!has('connectMembers')) return shell()
  if (!found) { void look(); return shell(el('p', { className: 'desk-note' }, t('start.looking'))) }
  const here = found.filter((entry) => entry.installed)
  const joined = joinedSet()
  const busy = batch.joining.size > 0
  const chosen = here.filter((entry) => ready(entry) && !left.has(entry.platform) && !joined.has(entry.platform))
  const again = button(t('start.again'), () => { found = null; batch.failed.clear(); render() }, 'desk-act', { lead: icon('refresh', 14), disabled: looking || busy })

  if (!here.length) {
    if (demoPreviewOpen) return readOnlyDemoPreview()
    return shell(
      el('div', { className: 'desk-found' },
        el('p', { className: 'desk-found__title' }, t('start.none_title')),
        el('p', { className: 'desk-note' }, t('start.none_sub')),
        getLinks(found)),
      canShowDemoPreview(here.length) ? el('div', { className: 'desk-demo-cta' },
        button(t('start.demo_open'), () => showDemo(true), 'btn-secondary', { lead: icon('play', 14), data: { key: 'open-demo-preview' } }),
        el('p', { className: 'desk-note' }, t('start.demo_hint'))) : null,
      again)
  }

  const rows = here.map((entry) => {
    const phase = platformInvitePhase({
      platform: entry.platform,
      installed: entry.installed,
      problem: entry.problem,
      joinedPlatforms: joined,
      joiningPlatforms: batch.joining,
      failedPlatforms: batch.failed,
    })
    const failReason = batch.failed.get(entry.platform)
    const checked = phase === 'joined' || (ready(entry) && !left.has(entry.platform))
    const canToggle = !busy && ready(entry) && phase !== 'joined'
    return el('div', { className: 'desk-found__row', data: { platform: entry.platform, phase } },
      el('label', { className: 'desk-check' },
        el('input', {
          type: 'checkbox',
          checked,
          disabled: !canToggle,
          data: { key: 'found:' + entry.platform },
          onchange: (event: Event) => {
            if ((event.target as HTMLInputElement).checked) left.delete(entry.platform)
            else left.add(entry.platform)
            render()
          },
        }),
        el('span', { className: 'desk-found__main' },
          el('span', { className: 'desk-found__head' }, el('strong', {}, entry.name), statusChip(phase)),
          phase === 'needs_login' ? el('span', { className: 'desk-note' }, t('start.problem')) : null,
          phase === 'failed' && failReason ? el('span', { className: 'desk-problem' }, failReason) : null)))
  })

  const activeJoining = remainingJoiningNames(batch, joined)

  return shell(
    el('div', { className: 'desk-found', role: 'group', 'aria-label': t('start.found') },
      el('p', { className: 'desk-found__title' }, t('start.found')),
      ...rows),
    busy
      ? el('p', { className: 'desk-joining-note', role: 'status' }, t('start.inviting', { names: list(activeJoining) }))
      : el('div', { className: 'desk-invite-act' },
          button(t('start.invite', { count: chosen.length }), () => invite(chosen), 'btn-primary', { disabled: !chosen.length, data: { key: 'invite' } }),
          el('p', { className: 'desk-note desk-trial-note' }, t('start.trial_note'))),
    found.some((entry) => !entry.installed) ? el('details', { className: 'desk-found' }, el('summary', {}, t('start.more')), getLinks(found)) : null,
    again)
}

/** Somebody is here and nothing was said yet. A card only fills the message box; the user sends it. */
export function readyToTalk(names: string[], fill: (text: string) => void) {
  const several = names.length > 1
  const cards = starterCardIds(names.length)
  return el('div', { className: 'desk-empty desk-empty--ready' },
    el('p', { className: 'desk-empty__title' }, t('start.joined', { names: list(names) })),
    el('p', { className: 'desk-empty__sub' }, t(several ? 'start.ready_many' : 'start.ready_one')),
    el('div', { className: 'desk-starters', role: 'group', 'aria-label': t('start.group') }, cards.map((card) =>
      el('button', { type: 'button', className: 'desk-starter desk-starter--card', data: { key: 'starter:' + card }, onclick: () => fill(t(`start.card.${card}_text`)) },
        el('strong', {}, t('start.card.' + card)), el('span', {}, t(`start.card.${card}_text`))))),
    el('p', { className: 'desk-note' }, t('start.ready_tip')),
    !several && has('connectMember') ? button(t('start.add_one'), () => { ui.rejoin = null; openView('connect') }, 'desk-act', { lead: icon('plus', 14) }) : null)
}
