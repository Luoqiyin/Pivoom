// How wide the directory and the side panel are when open. The user drags their inner edge; the column in the middle
// takes what is left (desktop.css --column). Each width is kept on this computer.

export interface Side {
  /** The CSS variable on the page that holds it. */
  name: '--nav-w' | '--panel-w' | '--browser-w'
  key: string
  base: number
  min: number
  max: number
  /** The directory grows to the right, the panel to the left. */
  grows: 1 | -1
  label: string
}

import { t } from '../i18n/index.ts'
export const NAV: Side = { name: '--nav-w', key: 'pivoom_desktop_nav_w_v1', base: 232, min: 200, max: 360, grows: 1, label: t('chat.side.nav') }
export const PANEL: Side = { name: '--panel-w', key: 'pivoom_desktop_panel_w_v1', base: 320, min: 280, max: 560, grows: -1, label: t('chat.side.panel') }

/** Beside the chat the browser takes the panel's place, and more room than the panel does. */
export const BROWSER: Side = { name: '--browser-w', key: 'pivoom_desktop_browser_w_v1', base: 560, min: 360, max: 1200, grows: -1, label: t('web.width') }

/** The icon strip the directory keeps when folded: what is left of it is moved out of sight. */
export const STRIP = 56

export const clampWidth = (side: Side, width: number) => Math.round(Math.min(side.max, Math.max(side.min, width)))

/** A width kept from before, or the usual one when there is none or it is not a number. */
export function storedWidth(side: Side, saved: string | null) {
  const width = Number(saved)
  return saved && Number.isFinite(width) ? clampWidth(side, width) : side.base
}

/** The width after the pointer moved dx from where the drag began. */
export const draggedWidth = (side: Side, start: number, dx: number) => clampWidth(side, start + side.grows * dx)

/** The width after one press of an arrow key: towards the middle narrows the directory and widens the panel. */
export const steppedWidth = (side: Side, width: number, key: string) =>
  key === 'ArrowRight' ? clampWidth(side, width + 16 * side.grows) : key === 'ArrowLeft' ? clampWidth(side, width - 16 * side.grows) : width

export function readWidth(side: Side, store: Pick<Storage, 'getItem'> = localStorage) { return storedWidth(side, store.getItem(side.key)) }

/** Puts a width on the page and keeps it. */
export function setWidth(page: HTMLElement, side: Side, width: number, store: Pick<Storage, 'setItem'> | null = localStorage) {
  page.style.setProperty(side.name, width + 'px')
  store?.setItem(side.key, String(width))
}

/** A strip along the column's inner edge that changes its width. changed runs after every new width. */
export function resizer(page: HTMLElement, side: Side, changed: () => void) {
  const handle = document.createElement('div')
  handle.className = 'desk-resize desk-resize--' + (side.grows > 0 ? 'nav' : side === BROWSER ? 'panel desk-resize--browser' : 'panel')
  handle.setAttribute('role', 'separator')
  handle.setAttribute('aria-orientation', 'vertical')
  handle.setAttribute('aria-valuemin', String(side.min))
  handle.setAttribute('aria-valuemax', String(side.max))
  handle.tabIndex = 0
  handle.title = side.label
  handle.ariaLabel = side.label
  const show = (width: number) => { handle.setAttribute('aria-valuenow', String(width)); changed() }
  show(readWidth(side))
  handle.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) return
    event.preventDefault()
    const start = readWidth(side)
    const from = event.clientX
    handle.setPointerCapture(event.pointerId)
    page.classList.add('is-resizing')
    const move = (next: PointerEvent) => { const width = draggedWidth(side, start, next.clientX - from); setWidth(page, side, width, null); show(width) }
    const end = (last: PointerEvent) => {
      handle.removeEventListener('pointermove', move)
      handle.removeEventListener('pointerup', end)
      handle.removeEventListener('pointercancel', end)
      page.classList.remove('is-resizing')
      const width = draggedWidth(side, start, last.clientX - from)
      setWidth(page, side, width)
      show(width)
    }
    handle.addEventListener('pointermove', move)
    handle.addEventListener('pointerup', end)
    handle.addEventListener('pointercancel', end)
  })
  handle.addEventListener('dblclick', () => { setWidth(page, side, side.base); show(side.base) })
  handle.addEventListener('keydown', (event) => {
    const width = steppedWidth(side, readWidth(side), event.key)
    if (width === readWidth(side) && event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
    event.preventDefault()
    setWidth(page, side, width)
    show(width)
  })
  return handle
}
