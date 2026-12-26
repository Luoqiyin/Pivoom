// Lightweight context menu & popover controller. Appears directly with no added motion,
// stays within the viewport, and never intercepts native menus on inputs or text selections.
import { el } from './dom.ts'
import { normalizeMenuItems } from './nav-state.ts'
import { t } from '../i18n/index.ts'

let active = null

export function shouldSkipContextMenu(event) {
  const target = event?.target
  if (target?.closest?.('input, textarea, [contenteditable="true"]')) return true
  // Words marked elsewhere on the page do not matter here.
  const selected = window.getSelection()
  return Boolean(selected && !selected.isCollapsed && selected.toString().trim() && event.currentTarget && selected.containsNode(event.currentTarget, true))
}

export function closeMenu(restoreFocus = false) {
  if (!active) return false
  const { node, opener, cleanup } = active
  active = null
  cleanup()
  node.remove()
  if (restoreFocus && opener?.isConnected) opener.focus({ preventScroll: true })
  return true
}

export function isMenuOpen() {
  return Boolean(active)
}

/** @typedef {{ label: string, action: () => unknown, danger?: boolean }} MenuItem */
/**
 * @param {{ x?: number, y?: number, anchor?: Element, items: (MenuItem | '---' | null | undefined | false)[], opener?: EventTarget | null, label?: string }} options
 */
export function openMenu({ x, y, anchor, items, opener = null, label = t('chat.menu.label') }) {
  closeMenu(false)
  const list = normalizeMenuItems(items)
  if (!list.length) return false

  const buttons = []
  const node = el('div', {
    className: 'desk-popmenu',
    role: 'menu',
    'aria-label': label,
    tabIndex: -1,
  }, list.map((entry) => {
    if (entry === '---') return el('div', { className: 'desk-popmenu__sep', role: 'separator' })
    const btn = el('button', {
      type: 'button',
      role: 'menuitem',
      className: 'desk-popmenu__item' + (entry.danger ? ' desk-popmenu__item--danger' : ''),
      onclick: () => {
        closeMenu(false)
        entry.action?.()
      },
    }, entry.label)
    buttons.push(btn)
    return btn
  }))

  document.body.append(node)

  const pad = 8
  const rect = node.getBoundingClientRect()
  const vw = window.innerWidth
  const vh = window.innerHeight
  let left = x
  let top = y
  if (anchor) {
    const box = anchor.getBoundingClientRect()
    left = box.left
    top = box.top - rect.height - 6
    if (top < pad) top = box.bottom + 6
  }
  if (left + rect.width > vw - pad) left = Math.max(pad, vw - rect.width - pad)
  if (top + rect.height > vh - pad) top = Math.max(pad, vh - rect.height - pad)
  if (left < pad) left = pad
  if (top < pad) top = pad
  node.style.left = `${Math.round(left)}px`
  node.style.top = `${Math.round(top)}px`

  const onPointerDown = (event) => {
    if (node.contains(event.target)) return
    // Its own button closes it; the click that follows must not open it again.
    if (anchor?.contains(event.target)) {
      const swallow = (click) => click.stopImmediatePropagation()
      anchor.addEventListener('click', swallow, { capture: true, once: true })
      setTimeout(() => anchor.removeEventListener('click', swallow, true), 1000)
    }
    closeMenu(false)
  }
  const onWheel = (event) => {
    if (!node.contains(event.target)) closeMenu(false)
  }
  const onBlur = () => closeMenu(false)
  const onResize = () => closeMenu(false)
  const onKeyDown = (event) => {
    if (event.isComposing || event.keyCode === 229) return
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      closeMenu(true)
      return
    }
    if (!buttons.length) return
    const current = buttons.indexOf(document.activeElement)
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      buttons[(current + 1) % buttons.length].focus()
    } else if (event.key === 'ArrowUp') {
      event.preventDefault()
      buttons[(current <= 0 ? buttons.length : current) - 1].focus()
    } else if (event.key === 'Home') {
      event.preventDefault()
      buttons[0].focus()
    } else if (event.key === 'End') {
      event.preventDefault()
      buttons[buttons.length - 1].focus()
    }
  }

  document.addEventListener('pointerdown', onPointerDown, true)
  document.addEventListener('wheel', onWheel, { capture: true, passive: true })
  window.addEventListener('blur', onBlur)
  window.addEventListener('resize', onResize)
  node.addEventListener('keydown', onKeyDown)

  active = {
    node,
    opener,
    cleanup() {
      document.removeEventListener('pointerdown', onPointerDown, true)
      document.removeEventListener('wheel', onWheel, true)
      window.removeEventListener('blur', onBlur)
      window.removeEventListener('resize', onResize)
      node.removeEventListener('keydown', onKeyDown)
    },
  }

  ;(buttons[0] || node).focus({ preventScroll: true })
  return true
}
