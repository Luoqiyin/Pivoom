// Dragging entries and whole groups of the directory into another order. The one that is held follows the pointer, the
// others make way, and on release it settles into the gap. The page must not redraw the list while busy() is true.
// Markup: every movable node has data-sort (its list), data-id and data-motion.
import * as motion from './motion.ts'

const START = 5 // px before a press becomes a drag
const EDGE = 36 // px from the edge of the list where it begins to scroll

// Distance from the top of root, whatever transforms are running in between.
export function topIn(root, node) {
  let top = 0
  for (let at = node; at && at !== root; at = at.offsetParent) top += at.offsetTop
  return top
}

export function sortable(nav, { enabled, commit }) {
  const scroller = nav.parentElement
  let held = null

  const peers = (unit) => [...unit.parentElement.children].filter((node) => node.dataset.sort === unit.dataset.sort)
  const unitAt = (target) => {
    const entry = target.closest('li[data-sort]')
    if (entry) return entry
    const head = target.closest('.desk-nav__head')
    return head && !target.closest('.desk-nav__act') ? head.closest('[data-sort]') : null
  }

  // is-sorting lasts until the last node has come to rest; meanwhile the chosen entry carries its own background.
  let placing = false
  function rested() {
    if (!placing && !held?.on && ![...nav.querySelectorAll('[data-sort]')].some((node) => motion.running(node.dataset.motion))) nav.classList.remove('is-sorting')
  }

  // A change that makes groups taller or shorter: the others slide from where they were.
  function glide(change) {
    const before = [...nav.querySelectorAll('[data-sort="groups"]')].map((node) => [node.dataset.motion, topIn(nav, node)])
    change()
    placing = true
    nav.classList.add('is-sorting')
    for (const [key, top] of before) {
      const node = nav.querySelector(`[data-motion="${CSS.escape(key)}"]`)
      const y = node ? top - topIn(nav, node) : 0
      if (y) motion.to(key, node, {}, { shift: { y }, done: rested })
    }
    placing = false
    rested()
  }

  // Puts the list in its new order and lets every node slide from where it was seen last.
  function settle(units, ids, lifted) {
    const before = units.map((unit) => ({ ...unit, key: unit.node.dataset.motion }))
    commit(units[0].node.dataset.sort, ids)
    placing = true
    nav.classList.add('is-sorting')
    for (const { key, top, y } of before) {
      const node = nav.querySelector(`[data-motion="${CSS.escape(key)}"]`)
      if (!node) continue
      const mine = key === lifted
      if (mine) node.classList.add('is-lifted')
      motion.to(key, node, {}, {
        from: { y },
        shift: { y: top - topIn(nav, node) },
        done: () => { if (mine) nav.querySelector('.is-lifted')?.classList.remove('is-lifted'); rested() },
      })
    }
    placing = false
    rested()
  }

  const measure = (nodes) => nodes.map((node) => ({ node, top: topIn(nav, node), height: node.offsetHeight, y: 0 }))

  function lift() {
    const { unit, pointer } = held
    Object.assign(held, { on: true, units: measure(peers(unit)) })
    held.index = held.to = held.units.findIndex(({ node }) => node === unit)
    nav.setPointerCapture(pointer)
    nav.classList.add('is-sorting')
    unit.classList.add('is-lifted')
    document.body.classList.add('is-dragging')
    held.frame = requestAnimationFrame(roll)
  }

  function follow() {
    const { units, index } = held
    const own = units[index]
    own.y = held.y - held.startY + scroller.scrollTop - held.scroll
    motion.put(own.node.dataset.motion, own.node, { y: own.y })
    let to = index
    units.forEach(({ top, height }, i) => {
      if (i > index && own.top + own.height + own.y > top + height / 2) to = i
      if (i < index && i < to && own.top + own.y < top + height / 2) to = i
    })
    held.to = to
    units.forEach((unit, i) => {
      if (i === index) return
      const y = i > index && i <= to ? -own.height : i < index && i >= to ? own.height : 0
      if (y === unit.y) return
      motion.to(unit.node.dataset.motion, unit.node, { y }, { from: { y: unit.y } })
      unit.y = y
    })
  }

  // Near an edge the list itself moves on.
  function roll() {
    if (!held?.on) return
    const box = scroller.getBoundingClientRect()
    const was = scroller.scrollTop
    if (held.y < box.top + EDGE) scroller.scrollTop -= 6
    else if (held.y > box.bottom - EDGE) scroller.scrollTop += 6
    if (scroller.scrollTop !== was) follow()
    held.frame = requestAnimationFrame(roll)
  }

  function release(keep) {
    if (!held) return
    const { on, units, index, to, pointer, frame, unit } = held
    held = null
    if (!on) return
    cancelAnimationFrame(frame)
    document.body.classList.remove('is-dragging')
    if (nav.hasPointerCapture(pointer)) nav.releasePointerCapture(pointer)
    // The press ends as a click on what was dragged; it must not open it.
    const swallow = (event) => { event.preventDefault(); event.stopPropagation() }
    window.addEventListener('click', swallow, { capture: true, once: true })
    setTimeout(() => window.removeEventListener('click', swallow, true))
    const ids = units.map(({ node }) => node.dataset.id)
    if (keep) ids.splice(to, 0, ...ids.splice(index, 1))
    settle(units, ids, unit.dataset.motion)
  }

  nav.addEventListener('pointerdown', (event) => {
    if (event.button || event.pointerType === 'touch' || !enabled()) return
    const unit = unitAt(event.target)
    if (unit) held = { unit, pointer: event.pointerId, startX: event.clientX, startY: event.clientY, y: event.clientY, scroll: scroller.scrollTop }
  })
  window.addEventListener('pointermove', (event) => {
    if (!held || event.pointerId !== held.pointer) return
    if (!event.buttons) return release(false)
    held.y = event.clientY
    if (!held.on && Math.hypot(event.clientX - held.startX, event.clientY - held.startY) < START) return
    // The list may have been redrawn between the press and the first movement.
    if (!held.on && !held.unit.isConnected) held.unit = nav.querySelector(`[data-motion="${CSS.escape(held.unit.dataset.motion)}"]`)
    if (!held.unit) { held = null; return }
    if (!held.on) lift()
    follow()
  })
  window.addEventListener('pointerup', () => release(true))
  window.addEventListener('pointercancel', () => release(false))
  window.addEventListener('blur', () => release(false))
  window.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || !held?.on) return
    event.preventDefault()
    event.stopPropagation()
    release(false)
  }, true)

  // The same from the keyboard: Alt and an arrow move the entry, with Shift its whole group.
  nav.addEventListener('keydown', (event) => {
    const step = { ArrowUp: -1, ArrowDown: 1 }[event.key]
    if (!step || !event.altKey || !enabled()) return
    const unit = event.shiftKey || event.target.matches('.desk-fold') ? event.target.closest('.desk-group') : event.target.closest('li[data-sort]')
    if (!unit) return
    event.preventDefault()
    const units = measure(peers(unit))
    const index = units.findIndex(({ node }) => node === unit)
    if (!units[index + step]) return
    const ids = units.map(({ node }) => node.dataset.id)
    ids.splice(index + step, 0, ...ids.splice(index, 1))
    settle(units, ids, unit.dataset.motion)
  })

  return { busy: () => Boolean(held?.on), glide }
}
