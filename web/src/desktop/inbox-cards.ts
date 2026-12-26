// What waits for the user, one card per matter, each with the button that settles it or leads to where it is settled.
// The inbox and the workbench show the same cards.
import type { AttemptId, DesktopBridge, MemberId, MessageId, SpaceId, WorkId } from '../../../shared/index.mts'
import { control, memberOf, openMessage, openSpace, openView, reconnectButton, render, say, spaceOf, titleOf, ui } from './app.ts'
import { setBenchPage } from './board-model.ts'
import { allowTodo } from './board-view.ts'
import { approvalCard } from './cards.js'
import { button, el, type Child } from './dom.ts'
import { icon } from './icons.ts'
import { INBOX, errorText, timeText } from './view.js'
import { t } from '../i18n/index.ts'

const core = (window as unknown as { desktop: DesktopBridge }).desktop.core
const row = (...nodes: Child[]) => el('div', { className: 'desk-row' }, ...nodes)

type From = Parameters<typeof openSpace>[1]
// The rows come from the core with the page's words added; which fields one has depends on its kind.
type Matter = { item_id: string; kind: string; title: string; why?: string | null; subject?: string; space_id: SpaceId | null; member_id?: string | null; message_id?: MessageId | null; attempt_id?: AttemptId | null; created_at?: string; generation?: number; actions?: string[] }

// The user did what the step waited for. Pivoom calls the member again by itself.
async function ready(item: Matter) {
  const result = await core.controlWork({ space_id: item.space_id!, work_id: item.item_id as WorkId, generation: item.generation!, action: 'resume' })
  if (!result.ok && result.error !== 'cancelled') say(errorText(result.error))
}

const reconnectOf = (item: Matter) => { const member = memberOf(item.member_id as MemberId); return member ? reconnectButton(member) : null }
const ACTION: Record<string, (item: Matter, from: From) => Child> = {
  review: () => button(t('panels.go_handle'), () => core.reviewPermissions(), 'btn-primary'),
  // The card says to connect again, so the button does it; where that is not possible, the member's own panel tells more.
  member: (item) => reconnectOf(item) ?? button(t('panels.go_look'), () => { ui.panel = { kind: 'member', id: item.member_id! }; render() }),
  space: (item, from) => button(t('panels.go_there'), () => openSpace(item.space_id!, from), 'btn-primary'),
  settle: (item) => button(t('chat.app.action.settle'), () => control(item.attempt_id!, 'settle'), 'desk-act', { lead: icon('check', 14), data: { key: 'in-settle:' + item.item_id } }),
  bench: () => button(t('timer.go'), () => { setBenchPage('timers'); openView('workbench') }, 'btn-primary'),
  ready: (item) => button(t('bench.ui.done_go_on'), () => ready(item), 'btn-primary', { data: { key: 'in-ready:' + item.item_id } }),
  allow: (item) => button(t('board.allow'), () => allowTodo(item.item_id, item.generation!), 'btn-primary', { data: { key: 'in-allow:' + item.item_id } }),
  see: (item, from) => button(t('panels.go_message'), () => openMessage(item.space_id!, item.message_id!, from), 'btn-secondary'),
  open: (item, from) => button(t('panels.go_message'), () => openMessage(item.space_id!, item.message_id!, from), 'btn-primary'),
}

/** The waiting matters that have no approval card of their own. */
export const otherMatters = () => (ui.inbox as Matter[]).filter((item) => item.kind !== 'approval' || !ui.waiting.some((ask) => ask.ref === item.item_id || (item.attempt_id && ask.attempt_id === item.attempt_id)))

// A request for permission is answered right here, on the same card as in its room.
export function inboxCards(from: From, items = otherMatters()) {
  const place = (space_id: SpaceId, key: string) => el('button', { type: 'button', className: 'desk-act', data: { key: 'in:' + key }, onclick: () => openSpace(space_id, from) }, icon(spaceOf(space_id)?.kind === 'direct' ? 'chat' : 'room', 14), titleOf(spaceOf(space_id)))
  return [
    ...ui.waiting.map((ask) => approvalCard(ask, { place: place(ask.space_id, ask.ref) })),
    ...items.map((item) => el('article', { className: 'desk-card desk-matter', data: { motion: 'inbox:' + item.item_id } },
      row(el('span', { className: 'desk-kind desk-kind--' + item.kind }, (INBOX as Record<string, string>)[item.kind] || t('panels.notices')), item.space_id ? place(item.space_id, item.item_id) : null, el('span', { className: 'desk-item__state' }, item.created_at ? timeText(item.created_at) : '')),
      el('h3', {}, item.title), item.subject ? el('p', { className: 'desk-ask__title desk-ask__title--raw' }, item.subject) : null, el('p', {}, item.why), row((item.actions || []).map((action) => ACTION[action]?.(item, from))))),
  ]
}
