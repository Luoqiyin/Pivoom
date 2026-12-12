// Motion for the desktop page, on the browser's own Web Animations. Runs belong to an id (data-motion), not to a
// node: regions here are rebuilt on every event, and a run moves on to the new node where it was.
import { MOTION } from './motion-tokens.js'
import { Run, atRest, left, rest } from './spring.js'

const calm = matchMedia('(prefers-reduced-motion: reduce)')
const css = ({ x, y, s, o }) => ({ transform: `translate(${x.toFixed(2)}px, ${y.toFixed(2)}px)` + (s === 1 ? '' : ` scale(${s.toFixed(4)})`), opacity: Math.min(1, Math.max(0, o)).toFixed(3) })
const runs = new Map()

export const reduced = () => calm.matches
const place = (node, target) => Object.assign(node.style, atRest(target) ? { transform: '', opacity: '' } : css(target))
const now = (run) => run.at(Math.min(run.end, (run.animation.currentTime || 0) / 1000))

function play(run, node, time) {
  run.node = node
  place(node, run.to)
  const animation = run.animation = node.animate(run.frames, { duration: run.ms, easing: 'linear' })
  animation.currentTime = time
  animation.onfinish = () => { if (run.animation === animation) { runs.delete(run.key); run.done?.() } }
}

function drop(run) {
  runs.delete(run.key)
  run.animation.onfinish = null
  run.animation.cancel()
}

export function stop(key) {
  const run = runs.get(key)
  if (!run) return
  drop(run)
  place(run.node, rest)
}

export const running = (key) => runs.has(key)
export const offset = (key) => (runs.has(key) ? now(runs.get(key)).place : rest)

// Puts a node somewhere without any motion.
export function put(key, node, target) {
  if (runs.has(key)) drop(runs.get(key))
  place(node, { ...rest, ...target })
}

// Moves node to target ({} = where the layout puts it). from: where to start if nothing is running.
// shift: how far the layout has just moved the node; added to where it is now, keeping its speed.
export function to(key, node, target, { from, shift = {}, spring = 'settle', done } = {}) {
  const old = runs.get(key)
  const was = old && now(old)
  if (old) drop(old)
  const end = { ...rest, ...target }
  const start = was ? { ...was.place } : { ...end, ...from }
  for (const c in shift) start[c] += shift[c]
  if (reduced()) Object.assign(start, { x: end.x, y: end.y, s: end.s })
  if (document.hidden || Object.keys(rest).every((c) => start[c] === end[c])) { place(node, end); done?.(); return }
  const run = new Run(MOTION.spring[spring], start, reduced() ? {} : was?.speed, end)
  Object.assign(run, { key, done })
  if (reduced()) {
    run.ms = MOTION.duration.instant
    run.frames = [css(start), css(end)]
  } else {
    const steps = Math.max(2, Math.ceil(run.end * 60))
    run.ms = run.end * 1000
    run.frames = Array.from({ length: steps + 1 }, (_, i) => css(i === steps ? end : run.at((run.end * i) / steps).place))
  }
  runs.set(key, run)
  play(run, node, 0)
}

// After a region was rebuilt: every run whose node is gone goes on with the node that now carries its id.
export function reattach(region) {
  for (const run of runs.values()) {
    if (run.node.isConnected) continue
    const node = region.querySelector(`[data-motion="${CSS.escape(run.key)}"]`)
    if (!node) continue
    const time = run.animation.currentTime || 0
    run.animation.onfinish = null
    run.animation.cancel()
    play(run, node, time)
  }
}

// Shows or hides a node that stays in the page. While it leaves it can no longer be used.
// x and s are functions: a hidden node has no size yet.
export function reveal(key, node, open, { x = () => 0, y = 0, s = () => 1, fade = false, spring = 'space', away = 'hidden' } = {}) {
  const hidden = node.classList.contains(away)
  node.inert = !open
  if (open) node.classList.remove(away)
  const gone = reduced() ? { o: 0 } : { x: x(), y, s: s(), o: fade ? 0 : 1 }
  if (open) to(key, node, {}, { from: hidden ? gone : rest, spring })
  else to(key, node, gone, { from: rest, spring, done: () => { node.classList.add(away); node.inert = false; place(node, rest) } })
}

// Leaves a fading picture of a node that is already gone: cannot be clicked, not read aloud, takes no space.
export function ghost(node, box, layer, y = 0) {
  if (document.hidden || !box.width) return
  const base = layer.getBoundingClientRect()
  const copy = node.cloneNode(true)
  for (const part of [copy, ...copy.querySelectorAll('[id], [data-motion], [data-key]')]) {
    part.removeAttribute('id')
    part.removeAttribute('data-motion')
    part.removeAttribute('data-key')
  }
  copy.removeAttribute('role')
  copy.setAttribute('aria-hidden', 'true')
  copy.inert = true
  Object.assign(copy.style, { position: 'absolute', inset: 'auto', left: `${box.left - base.left}px`, top: `${box.top - base.top}px`, width: `${box.width}px`, height: `${box.height}px`, margin: 0, pointerEvents: 'none', transform: '', opacity: '' })
  layer.append(copy)
  const end = reduced() ? { opacity: 0 } : { opacity: 0, transform: `translate(0, ${y}px)` }
  const fade = copy.animate([{ opacity: 1, transform: 'none' }, end], { duration: reduced() ? MOTION.duration.instant : MOTION.duration.micro, easing: `cubic-bezier(${MOTION.easing.exit})`, fill: 'forwards' })
  fade.onfinish = () => copy.remove()
}

// Redraws a region whose children carry ids: new ones fade in, gone ones fade out, the rest close up.
// guard: for a moment after the items moved, a second click must not land on the next one.
export function list(region, layer, draw, { y = MOTION.distance.nudge, quiet = false, guard = false } = {}) {
  if (quiet) return draw()
  const items = () => new Map([...region.children].filter((node) => node.dataset.motion).map((node) => [node.dataset.motion, node]))
  const before = new Map([...items()].map(([key, node]) => [key, { node, top: node.offsetTop, box: node.getBoundingClientRect() }]))
  draw()
  const after = items()
  const gone = [...before].filter(([key]) => !after.has(key))
  for (const [key, old] of gone) {
    if (runs.has(key)) drop(runs.get(key))
    ghost(old.node, old.box, layer, Math.min(0, y))
  }
  const moved = [...after].filter(([key, node]) => before.has(key) && Math.abs(before.get(key).top - node.offsetTop) > 0.5)
  // More than a handful moving at once is noise: then they are simply in place.
  if (moved.length < 6) for (const [key, node] of moved) to(key, node, {}, { shift: { y: before.get(key).top - node.offsetTop } })
  for (const [key, node] of after) if (!before.has(key)) to(key, node, {}, { from: { y, o: 0 } })
  if (!guard || !gone.length) return
  clearTimeout(region.guard)
  region.style.pointerEvents = 'none'
  region.guard = setTimeout(() => { region.style.pointerEvents = '' }, MOTION.delay.moveGuard)
}

// The door leaf gives a little and swings back; the one thing here that may rebound.
export function swing(leaf) {
  if (document.hidden || reduced()) return
  const steps = 36
  leaf.animate(Array.from({ length: steps + 1 }, (_, i) => ({ transform: `scaleX(${(1 - left(MOTION.spring.door, 0.14, 0, (0.6 * i) / steps)).toFixed(4)})` })), { duration: 600, easing: 'linear' })
}

// A hidden window plays nothing, and nothing is replayed when it comes back.
document.addEventListener('visibilitychange', () => {
  if (document.hidden) for (const run of [...runs.values()]) { drop(run); run.done?.() }
})
