// Small DOM helpers. Text always goes in as text nodes, never as markup.
import { reattach } from './motion.js'

export const $ = (id) => document.getElementById(id)

export function el(tag, props = {}, ...children) {
  const node = document.createElement(tag)
  for (const [key, value] of Object.entries(props)) {
    if (value == null) continue
    if (key.startsWith('on')) node.addEventListener(key.slice(2), value)
    else if (key === 'data') Object.assign(node.dataset, value)
    else if (key in node && key !== 'role' && key !== 'style' && key !== 'list') node[key] = value
    else node.setAttribute(key, value)
  }
  node.append(...children.flat().filter((child) => child != null && child !== false))
  return node
}

export const button = (label, onclick, className = 'btn-secondary', props = {}) => el('button', { type: 'button', className, onclick, data: { key: label }, ...props }, label)

const typing = (node) => node.matches('textarea, input:not([type=radio]):not([type=checkbox])')

// Replaces a region's contents and keeps the keyboard where it was. A region someone is typing in is left alone,
// unless its fields keep their own text (keepText), in which case the cursor is put back.
export function swap(region, nodes, { keepText = false } = {}) {
  const active = region.contains(document.activeElement) ? document.activeElement : null
  if (active && active !== region && typing(active) && !keepText) return
  const key = active?.dataset.key
  const same = () => [...region.querySelectorAll('[data-key]')].filter((node) => node.dataset.key === key)
  const index = key ? same().indexOf(active) : -1
  const selection = index >= 0 && typing(active) && [active.selectionStart, active.selectionEnd]
  region.replaceChildren(...nodes.flat().filter(Boolean))
  reattach(region)
  if (index < 0) return
  const node = same()[index]
  node?.focus({ preventScroll: true })
  if (node && selection) node.setSelectionRange(...selection)
}

const hue = (id) => [...id].reduce((sum, char) => (sum * 31 + char.charCodeAt(0)) % 360, 7)
export const avatar = (member) => {
  const node = el('span', { className: 'desk-avatar', 'aria-hidden': 'true' }, [...member.display_name][0] || '?')
  node.style.setProperty('--hue', hue(member.member_id))
  return node
}
