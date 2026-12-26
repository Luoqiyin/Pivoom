// The sign with more to say: one bubble for the whole page, on hover, on focus, and held open by a click.
import { el } from './dom.ts'
import { icon } from './icons.ts'

export const infoTip = (text: string, label = '') => el('button', {
  type: 'button',
  className: 'desk-info',
  'aria-label': label ? `${label}: ${text}` : text,
  'aria-expanded': 'false',
  data: { tip: text, key: 'tip:' + (label || text) },
}, icon('info', 14))

let pop: HTMLElement | null = null
let anchor: HTMLElement | null = null
let pinned = false

function place(at: HTMLElement, bubble: HTMLElement) {
  const rect = at.getBoundingClientRect()
  bubble.style.left = '0px'
  bubble.style.top = '0px'
  const size = bubble.getBoundingClientRect()
  const left = Math.max(12, Math.min(rect.left + rect.width / 2 - size.width / 2, innerWidth - size.width - 12))
  const below = rect.bottom + 6
  const top = below + size.height > innerHeight - 12 ? Math.max(12, rect.top - size.height - 6) : below
  bubble.style.left = `${Math.round(left)}px`
  bubble.style.top = `${Math.round(top)}px`
}

function release() {
  anchor?.classList.remove('is-open')
  anchor?.setAttribute('aria-expanded', 'false')
  anchor?.removeAttribute('aria-describedby')
}

function show(at: HTMLElement, hold = false) {
  const text = at.dataset.tip
  if (!text) return
  if (anchor !== at) release()
  if (!pop?.isConnected) document.body.append(pop = el('div', { id: 'desk-tip-pop', className: 'desk-info__pop', role: 'tooltip' }))
  pop.textContent = text
  pop.classList.add('is-shown')
  place(at, pop)
  anchor = at
  pinned = hold
  at.setAttribute('aria-describedby', 'desk-tip-pop')
  at.classList.toggle('is-open', hold)
  at.setAttribute('aria-expanded', String(hold))
  watch.observe(document.body, { childList: true, subtree: true })
}

function hide() {
  release()
  anchor = null
  pinned = false
  pop?.classList.remove('is-shown')
  watch.disconnect()
}

// The page draws itself anew whenever something happens. The bubble moves to the new sign, or goes with the old one.
const watch = new MutationObserver(() => {
  if (!anchor || anchor.isConnected) return
  const { key, tip } = anchor.dataset
  const next = [...document.querySelectorAll<HTMLElement>('.desk-info')].find((node) => node.dataset.key === key && node.dataset.tip === tip && node.offsetParent)
  if (next && (pinned || next.matches(':hover, :focus'))) show(next, pinned)
  else hide()
})

const signOf = (event: Event) => (event.target instanceof Element ? event.target.closest<HTMLElement>('.desk-info') : null)
const enter = (event: Event) => { const at = signOf(event); if (at && !pinned) show(at) }
const leave = (event: Event) => { if (!pinned && anchor && signOf(event) === anchor) hide() }
document.addEventListener('pointerover', enter)
document.addEventListener('pointerout', leave)
document.addEventListener('focusin', enter)
document.addEventListener('focusout', leave)
document.addEventListener('click', (event) => {
  const at = signOf(event)
  if (!at) { if (pinned) hide(); return }
  // Inside a label, the click would pick the option as well.
  event.preventDefault()
  event.stopPropagation()
  if (pinned && anchor === at) hide()
  else show(at, true)
}, true)
document.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape' || !anchor) return
  event.stopPropagation()
  hide()
}, true)
document.addEventListener('scroll', () => { if (anchor) hide() }, true)
