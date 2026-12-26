// One request at a time. Everything from the platform is written as plain text.
import type { ApprovalBridge, PermissionRequest } from '../../shared/index.mts'
import { fillPage, partsText, t, tr } from '../../web/src/i18n/index.ts'

// This window's preload puts only this on the page.
const { approval } = window as unknown as { approval: ApprovalBridge }
function $<T extends HTMLElement = HTMLElement>(id: string): T {
  const node = document.getElementById(id)
  if (!node) throw new Error('missing #' + id)
  return node as T
}
const button = (id: string) => $<HTMLButtonElement>(id)
const words = () => $<HTMLTextAreaElement>('words')
const KIND: Record<string, string> = { read:'approve.kind.read',search:'approve.kind.search',create:'approve.kind.create',edit:'approve.kind.edit',delete:'approve.kind.delete',move:'approve.kind.move',file_change:'approve.kind.file_change',write:'approve.kind.write',permissions:'approve.kind.permissions',execute:'approve.kind.execute',network:'approve.kind.network',fetch:'approve.kind.fetch',unknown:'approve.kind.unknown' }
// These platforms show the same request in their own app; the first answer, there or here, counts.
const BOTH: Record<string, string> = { claude: 'Claude', dsh: 'DSH' }
let current: string | null = null
/** The item last answered from this window, so its words count as sent. */
let sent: string | null = null
let platform = ''
let memberName = ''
let armed = false
fillPage()

// The core shows line breaks as \n inside a quoted command. Keep the mark and also break the line there.
const layout = (text: string) => text.replace(/"(?:[^"\\]|\\.)*"/g, (quoted) => quoted.replace(/\\(.)/g, (mark, char) => (char === 'n' ? mark + '\n' : mark)))

// Text below the fold could be the part that matters: "allow" stays off until every field was seen to its end.
const FIELDS = ['title', 'command', 'impact'] as const
const unseen = new Set<string>()
function look() {
  for (const key of [...unseen]) {
    const node = $(key)
    if (node.scrollHeight - node.scrollTop - node.clientHeight < 4) unseen.delete(key)
  }
  $('more').hidden = !unseen.size
  button('allow').disabled = !armed || unseen.size > 0
}
for (const key of FIELDS) $(key).addEventListener('scroll', look)
addEventListener('resize', look)

let armTimer: ReturnType<typeof setTimeout> | undefined
// With words written neither button stands out: they may go with a yes or with a no.
const label = () => { $('card').classList.toggle('said', Boolean(words().value.trim())); $('deny').textContent = words().value.trim() ? t('approve.deny_revise', { member:memberName }) : t('approve.deny') }
words().addEventListener('input', label)

function show(list: PermissionRequest[]) {
  const next = list[0]
  $('card').hidden = !next
  if (!next) return
  $('count').textContent = list.length > 1 ? t('approve.waiting_more', { count:list.length - 1 }) : ''
  if (next.challenge === current) return
  // Words written for an item that went away without being sent from here stay in the box, unsent, for the user to keep or clear.
  const kept = sent === current ? '' : words().value.trim() ? words().value : ''
  current = next.challenge
  platform = BOTH[next.platform ?? ''] ?? ''
  $('notice').textContent = platform ? t('approve.also_native', { platform }) : ''
  if (kept) $('notice').textContent = t('approve.previous_kept')
  memberName = next.member_name || next.member_id || t('approve.member_fallback')
  $('heading').textContent = t('approve.heading', { member:memberName })
  // The core sends codes; the title of a Codex request comes in parts so every argument stays whole and readable.
  $('title').textContent = layout(partsText(next.title_parts) || tr(next.title) || t('approve.unspecified'))
  $('impact').textContent = layout(tr(next.impact) || t('approve.unspecified'))
  const command = typeof next.command === 'string' ? next.command : ''
  $('command').textContent = layout(command)
  $('command').hidden = !command
  $('command-label').hidden = !command
  $('tool').textContent = next.tool && KIND[next.tool] ? t(KIND[next.tool]) : layout(tr(next.tool) || t('approve.unspecified'))
  $('error').textContent = ''
  words().value = kept
  label()
  button('deny').disabled = false
  armed = false
  for (const key of FIELDS) { $(key).scrollTop = 0; unseen.add(key) }
  look()
  $('deny').focus()
  // A request can pop up while the user is clicking elsewhere: arm "allow" only after a moment.
  clearTimeout(armTimer)
  armTimer = setTimeout(() => { armed = true; look() }, 800)
}

async function answer(allow: boolean) {
  const challenge = current
  if (challenge === null) return
  armed = false
  clearTimeout(armTimer)
  sent = challenge
  button('deny').disabled = button('allow').disabled = true
  const result = await approval.decide(challenge, allow, words().value)
  if (!result.ok && current === challenge) $('error').textContent = result.error === 'outcome_unconfirmed' && platform
    ? t('approve.sent_unconfirmed', { platform })
    : t('approve.not_confirmed')
}

$('deny').addEventListener('click', () => answer(false))
$('allow').addEventListener('click', () => answer(true))
approval.onList(show)
approval.onElsewhere(({ platform: from }) => { const name = BOTH[from ?? ''] ?? t('approve.platform'); $('notice').textContent = words().value.trim() ? t('approve.handled_elsewhere_kept', { platform:name }) : t('approve.handled_elsewhere', { platform:name }) })
show(await approval.list())
