// Motion for the desktop page, on the browser's own Web Animations. Runs belong to an id (data-motion), not to a
// node: regions here are rebuilt on every event, and a run moves on to the new node where it was.
import { MOTION, resolveSpring, type SpringName } from './motion-tokens.ts'
import { Run, atRest, left, rest, type Channel, type Place } from './spring.ts'
import { getActiveMotionScale } from './theme.ts'

/** A run once it plays: on which node, and what to do when it is over. */
type Live = Run & { key: string; name?: string | undefined; done?: (() => void) | undefined; ms: number; frames: Keyframe[]; node: HTMLElement; animation: Animation }
type Timer = ReturnType<typeof setTimeout>

const calm = matchMedia('(prefers-reduced-motion: reduce)')
const css = ({ x, y, s, o }: Place) => ({ transform: `translate(${x.toFixed(2)}px, ${y.toFixed(2)}px)` + (s === 1 ? '' : ` scale(${s.toFixed(4)})`), opacity: Math.min(1, Math.max(0, o)).toFixed(3) })
export const WHOLE = 250
const runs = new Map<string, Live>()

export const reduced = () => calm.matches
// A run can also carry one number, a CSS variable the styles work with: x from 0 to WHOLE, about
// as many pixels as a side is wide, so the spring takes as long as it would moving one. Whatever is laid out by it
// changes in the same frame, which a moved node and a layout following it do not. At rest the styles say what it is.
const frame = (at: Place, name?: string): Keyframe => (name ? { [name]: (at.x / WHOLE).toFixed(5) } : css(at))
const place = (node: HTMLElement, target: Place, name?: string) => name ? undefined : Object.assign(node.style, atRest(target) ? { transform: '', opacity: '' } : css(target))
const now = (run: Live) => run.at(Math.min(run.end, (Number(run.animation.currentTime) || 0) / 1000))

function play(run: Live, node: HTMLElement, time: number) {
  run.node = node
  place(node, run.to, run.name)
  const animation = run.animation = node.animate(run.frames, { duration: run.ms, easing: 'linear' })
  animation.currentTime = time
  animation.onfinish = () => { if (run.animation === animation) { runs.delete(run.key); run.done?.() } }
}

function drop(run: Live) {
  runs.delete(run.key)
  run.animation.onfinish = null
  run.animation.cancel()
}

export function stop(key: string) {
  const run = runs.get(key)
  if (!run) return
  drop(run)
  place(run.node, rest, run.name)
}

export const running = (key: string) => runs.has(key)
export const offset = (key: string): Place => { const run = runs.get(key); return run ? now(run).place : rest }

// Puts a node somewhere without any motion.
export function put(key: string, node: HTMLElement, target: Partial<Place>) {
  const run = runs.get(key)
  if (run) drop(run)
  place(node, { ...rest, ...target })
}

// Moves node to target ({} = where the layout puts it). from: where to start if nothing is running.
// shift: how far the layout has just moved the node; added to where it is now, keeping its speed.
export type ToOptions = { from?: Partial<Place>; shift?: Partial<Place>; spring?: SpringName; name?: `--${string}`; done?: (() => void) | undefined }
export function to(key: string, node: HTMLElement, target: Partial<Place>, { from, shift = {}, spring = 'settle', name, done }: ToOptions = {}) {
  const old = runs.get(key)
  const was = old && now(old)
  if (old) drop(old)
  const end: Place = { ...rest, ...target }
  const start: Place = was ? { ...was.place } : { ...end, ...from }
  for (const c of Object.keys(shift) as Channel[]) start[c] += shift[c] ?? 0
  if (reduced()) Object.assign(start, { x: end.x, y: end.y, s: end.s })
  if (document.hidden || (Object.keys(rest) as Channel[]).every((c) => start[c] === end[c])) { place(node, end, name); done?.(); return }
  const tunedSpring = resolveSpring(spring, getActiveMotionScale())
  const run = new Run(tunedSpring, start, reduced() ? {} : was?.speed, end) as Live
  Object.assign(run, { key, name, done })
  if (reduced()) {
    run.ms = MOTION.duration.instant
    run.frames = [frame(start, name), frame(end, name)]
  } else {
    const steps = Math.max(2, Math.ceil(run.end * 120))
    run.ms = run.end * 1000
    run.frames = Array.from({ length: steps + 1 }, (_, i) => frame(i === steps ? end : run.at((run.end * i) / steps).place, name))
  }
  runs.set(key, run)
  play(run, node, 0)
}

// After a region was rebuilt: every run whose node is gone goes on with the node that now carries its id.
export function reattach(region: ParentNode) {
  for (const run of runs.values()) {
    if (run.node.isConnected) continue
    const node = region.querySelector<HTMLElement>(`[data-motion="${CSS.escape(run.key)}"]`)
    if (!node) continue
    const time = Number(run.animation.currentTime) || 0
    run.animation.onfinish = null
    run.animation.cancel()
    play(run, node, time)
  }
}

// Shows or hides a node that stays in the page. While it leaves it can no longer be used.
// x and s are functions: a hidden node has no size yet.
export type RevealOptions = { x?: () => number; y?: number; s?: () => number; fade?: boolean; spring?: SpringName; away?: string }
export function reveal(key: string, node: HTMLElement, open: boolean, { x = () => 0, y = 0, s = () => 1, fade = false, spring = 'space', away = 'hidden' }: RevealOptions = {}) {
  const hidden = node.classList.contains(away)
  node.inert = !open
  if (open) node.classList.remove(away)
  const gone: Partial<Place> = reduced() ? { o: 0 } : { x: x(), y, s: s(), o: fade ? 0 : 1 }
  if (open) to(key, node, {}, { from: hidden ? gone : rest, spring })
  else to(key, node, gone, { from: rest, spring, done: () => { node.classList.add(away); node.inert = false; place(node, rest) } })
}

// Leaves a fading picture of a node that is already gone: cannot be clicked, not read aloud, takes no space.
export function ghost(node: HTMLElement, box: DOMRect | undefined, layer: HTMLElement, y = 0) {
  if (document.hidden || !box?.width) return
  const base = layer.getBoundingClientRect()
  const copy = node.cloneNode(true) as HTMLElement
  for (const part of [copy, ...copy.querySelectorAll<HTMLElement>('[id], [data-motion], [data-key]')]) {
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
export function list(region: HTMLElement & { guard?: Timer }, layer: HTMLElement, draw: () => void, { y = MOTION.distance.nudge, quiet = false, guard = false } = {}) {
  if (quiet) return draw()
  const items = () => new Map(([...region.children] as HTMLElement[]).filter((node) => node.dataset.motion).map((node) => [node.dataset.motion as string, node]))
  const before = new Map([...items()].map(([key, node]) => [key, { node, top: node.offsetTop, box: node.getBoundingClientRect() }]))
  draw()
  const after = items()
  const gone = [...before].filter(([key]) => !after.has(key))
  for (const [key, old] of gone) {
    const run = runs.get(key)
    if (run) drop(run)
    ghost(old.node, old.box, layer, Math.min(0, y))
  }
  const moved = [...after].filter(([key, node]) => before.has(key) && Math.abs(before.get(key)!.top - node.offsetTop) > 0.5)
  // More than a handful moving at once is noise: then they are simply in place.
  if (moved.length < 6) for (const [key, node] of moved) to(key, node, {}, { shift: { y: before.get(key)!.top - node.offsetTop } })
  for (const [key, node] of after) if (!before.has(key)) to(key, node, {}, { from: { y, o: 0 } })
  if (!guard || !gone.length) return
  clearTimeout(region.guard)
  region.style.pointerEvents = 'none'
  region.guard = setTimeout(() => { region.style.pointerEvents = '' }, MOTION.delay.moveGuard)
}

// The door leaf gives a little and swings back; the one thing here that may rebound.
export function swing(leaf: Element | null) {
  if (!leaf || document.hidden || reduced()) return
  const steps = 36
  leaf.animate(Array.from({ length: steps + 1 }, (_, i) => ({ transform: `scaleX(${(1 - left(MOTION.spring.door, 0.14, 0, (0.6 * i) / steps)).toFixed(4)})` })), { duration: 600, easing: 'linear' })
}

// A hidden window plays nothing, and nothing is replayed when it comes back.
document.addEventListener('visibilitychange', () => {
  if (document.hidden) for (const run of [...runs.values()]) { drop(run); run.done?.() }
})
