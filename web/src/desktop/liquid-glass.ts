// Optical Liquid Glass runtime engine (Round 2):
// - Blur-FIRST inside a single SVG <filter filterUnits="userSpaceOnUse"> pipeline.
// - Normalized Snell's-law rounded-rect meniscus displacement map (scale = 2 * max).
// - 3-channel RGB chromatic dispersion at the curved bezel rim.
// - Quantization guard (was) so SVG attributes are never touched when scale is unchanged.
// - Interactive sibling floating lens (.lg-lens) placed OUTSIDE its host container so
//   backdrop-filter samples & bends the host's own icons and labels during press/drag.
// - Respects prefers-reduced-motion and prefers-reduced-transparency cleanly.
// Only active while document.documentElement.dataset.theme === 'liquid-glass'.

export type GlassTier = 'full' | 'frost' | 'solid'
export type GlassTone = 'auto' | 'light' | 'dark'

type BarSpec = {
  id: string
  selector: string
  bezel: number
  blur: number
  split: number
  q?: number
}

const BAR_SPECS: BarSpec[] = [
  { id: 'lg-nav', selector: '.desk-nav', bezel: 26, blur: 7, split: 0.045, q: 0.5 },
  { id: 'lg-topbar', selector: '.desk .topbar', bezel: 22, blur: 6, split: 0.045, q: 0.5 },
  { id: 'lg-composer', selector: '.desk .composer-box', bezel: 24, blur: 6, split: 0.05, q: 0.5 },
  { id: 'lg-panel', selector: '.desk-panel', bezel: 26, blur: 7, split: 0.045, q: 0.5 },
  { id: 'lg-sethead', selector: '.set-head', bezel: 22, blur: 6, split: 0.045, q: 0.5 },
  { id: 'lg-setnav', selector: '.set-nav', bezel: 24, blur: 7, split: 0.045, q: 0.5 },
  { id: 'lg-qj', selector: '.desk-qj', bezel: 24, blur: 7, split: 0.05, q: 0.5 },
]

const SVG_ID = 'pivoom-glass-svg'
const SVG_NS = 'http://www.w3.org/2000/svg'
const MAX_CACHE = 24
const ONLY_RGB = [
  '1 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 1 0',
  '0 0 0 0 0 0 1 0 0 0 0 0 0 0 0 0 0 0 1 0',
  '0 0 0 0 0 0 0 0 0 0 0 0 1 0 0 0 0 0 1 0',
]

type MapResult = { href: string; max: number }
type FilterHandle = { set: (u: number) => void }

const mapCache = new Map<string, MapResult>()
const filterHandles = new Map<string, FilterHandle>()
const appliedSizes = new Map<string, string>()

let svgRoot: SVGSVGElement | null = null
let ro: ResizeObserver | null = null
let mo: MutationObserver | null = null
let rafResize = 0
let rafScan = 0
let installed = false
let active = false
let userTier: GlassTier | null = null
let userTone: GlassTone = 'auto'
let systemDark: MediaQueryList | null = null
let systemCalm: MediaQueryList | null = null

function supportsSvgBackdrop(): boolean {
  try {
    return typeof CSS !== 'undefined' && typeof CSS.supports === 'function'
      && (CSS.supports('backdrop-filter', 'url(#pivoom-test)') || CSS.supports('-webkit-backdrop-filter', 'url(#pivoom-test)'))
  } catch {
    return false
  }
}

function isReducedTransparency(): boolean {
  const root = document.documentElement
  if (root.dataset.reducedTransparency === 'true') return true
  try {
    return Boolean(window.matchMedia?.('(prefers-reduced-transparency: reduce)').matches)
  } catch {
    return false
  }
}

function isCalm(): boolean {
  return Boolean(systemCalm?.matches)
}

export function getGlassTier(): GlassTier {
  if (isReducedTransparency()) return 'solid'
  if (userTier === 'solid') return 'solid'
  if (userTier === 'frost') return 'frost'
  return supportsSvgBackdrop() ? 'full' : 'frost'
}

export function getGlassTone(): 'light' | 'dark' {
  if (userTone === 'light' || userTone === 'dark') return userTone
  return systemDark?.matches ? 'dark' : 'light'
}

function bucket(n: number, step = 16): number {
  return Math.max(24, Math.round(n / step) * step)
}

/** Exact rounded-rect meniscus Snell's-law displacement map normalized by its own true max. */
function makeMeniscusMap(W: number, H: number, bezel: number, zoom = 1, q = 1, refractStrength = 1): MapResult {
  const key = `${W}x${H}b${bezel}z${zoom}q${q}r${refractStrength}`
  const hit = mapCache.get(key)
  if (hit) return hit

  const w = Math.max(16, Math.round(W * q))
  const h = Math.max(16, Math.round(H * q))
  const bz = Math.max(4, Math.min(bezel * q, Math.min(w, h) / 2))
  const r = Math.min(w, h) / 2
  const all = new Float32Array(w * h * 2)
  let max = 1

  const height = (t: number) => Math.pow(1 - Math.pow(1 - t, 4), 0.25)

  for (let y = 0; y < h; y++) {
    const py = y + 0.5 - h / 2
    const ay = Math.abs(py)
    const sy = py < 0 ? -1 : 1
    const qy = Math.max(ay - (h / 2 - r), 0)
    for (let x = 0; x < w; x++) {
      const px = x + 0.5 - w / 2
      const ax = Math.abs(px)
      const sx = px < 0 ? -1 : 1
      const qx = Math.max(ax - (w / 2 - r), 0)
      const l = Math.hypot(qx, qy) || 1e-6
      const d = r - l
      const t = Math.min(Math.max(d / bz, 0), 1)
      let dx = zoom === 1 ? 0 : -px * (1 - 1 / zoom)
      let dy = zoom === 1 ? 0 : -py * (1 - 1 / zoom)
      if (t < 1) {
        const e = 0.004
        const s = (height(Math.min(t + e, 1)) - height(Math.max(t - e, 0))) / (2 * e)
        const a = Math.atan(s)
        const b = Math.asin(Math.sin(a) / 1.5)
        const m = Math.tan(a - b) * height(t)
        const k = Math.min(m, 1.1) * bz * 0.95 * refractStrength
        dx -= ((sx * qx) / l) * k
        dy -= ((sy * qy) / l) * k
      }
      const idx = (y * w + x) * 2
      const sdx = dx / q
      const sdy = dy / q
      all[idx] = sdx
      all[idx + 1] = sdy
      const mAbs = Math.max(Math.abs(sdx), Math.abs(sdy))
      if (mAbs > max) max = mAbs
    }
  }

  const canvas = document.createElement('canvas')
  canvas.width = w
  canvas.height = h
  const ctx = canvas.getContext('2d')
  if (!ctx) return { href: '', max }
  const img = ctx.createImageData(w, h)
  const data = img.data
  for (let i = 0; i < w * h; i++) {
    const o = i * 4
    data[o] = Math.round(127.5 + (127.5 * all[i * 2]!) / max)
    data[o + 1] = Math.round(127.5 + (127.5 * all[i * 2 + 1]!) / max)
    data[o + 2] = 128
    data[o + 3] = 255
  }
  ctx.putImageData(img, 0, 0)
  const res = { href: canvas.toDataURL('image/png'), max }
  if (mapCache.size >= MAX_CACHE) {
    const oldest = mapCache.keys().next().value
    if (oldest) mapCache.delete(oldest)
  }
  mapCache.set(key, res)
  return res
}

function ensureSvg(): SVGSVGElement {
  if (svgRoot && svgRoot.isConnected) return svgRoot
  document.getElementById(SVG_ID)?.remove()
  const svg = document.createElementNS(SVG_NS, 'svg')
  svg.id = SVG_ID
  svg.setAttribute('aria-hidden', 'true')
  svg.setAttribute('width', '0')
  svg.setAttribute('height', '0')
  svg.style.cssText = 'position:fixed;width:0;height:0;overflow:hidden;pointer-events:none;'
  const defs = document.createElementNS(SVG_NS, 'defs')
  svg.appendChild(defs)
  document.body.appendChild(svg)
  svgRoot = svg
  return svg
}

/** Blur FIRST, then normalized Snell displacement with 3-channel RGB dispersion! */
function buildBlurRefractFilter(
  id: string,
  w: number,
  h: number,
  opts: { bezel: number; zoom?: number; blur: number; split: number; soft?: number; q?: number; refractStrength?: number },
): FilterHandle {
  const svg = ensureSvg()
  const defs = svg.firstElementChild as SVGDefsElement
  const { href, max } = makeMeniscusMap(w, h, opts.bezel, opts.zoom ?? 1, opts.q ?? 1, opts.refractStrength ?? 1)
  const filter = document.createElementNS(SVG_NS, 'filter')
  filter.id = id
  filter.setAttribute('filterUnits', 'userSpaceOnUse')
  filter.setAttribute('x', '0')
  filter.setAttribute('y', '0')
  filter.setAttribute('width', String(w))
  filter.setAttribute('height', String(h))
  filter.setAttribute('color-interpolation-filters', 'sRGB')

  const srcStep = opts.blur > 0 ? `<feGaussianBlur in="SourceGraphic" stdDeviation="${opts.blur}" result="src"/>` : ''
  const srcIn = opts.blur > 0 ? 'src' : 'SourceGraphic'
  const channels = ONLY_RGB.map(
    (mat, i) =>
      `<feDisplacementMap in="${srcIn}" in2="m" scale="${(2 * max).toFixed(2)}" data-k="${(1 + opts.split * (i - 1)).toFixed(4)}" xChannelSelector="R" yChannelSelector="G" result="d${i}"/>`
      + `<feColorMatrix in="d${i}" values="${mat}" result="c${i}"/>`,
  ).join('')
  const softStep = opts.soft && opts.soft > 0 ? `<feGaussianBlur stdDeviation="${opts.soft}"/>` : ''

  filter.innerHTML =
    `${srcStep}<feImage href="${href}" x="0" y="0" width="${w}" height="${h}" preserveAspectRatio="none" result="m"/>`
    + `${channels}<feBlend in="c0" in2="c1" mode="screen" result="rg"/><feBlend in="rg" in2="c2" mode="screen"/>${softStep}`

  const existing = document.getElementById(id)
  if (existing) existing.replaceWith(filter)
  else defs.appendChild(filter)

  const parts = [...filter.querySelectorAll('feDisplacementMap')]
  let was: number | null = null
  const set = (u: number) => {
    const q = Math.round(u * 50) / 50
    if (q === was) return
    was = q
    for (const part of parts) {
      const k = Number(part.getAttribute('data-k') || '1')
      part.setAttribute('scale', (2 * max * k * q).toFixed(2))
    }
  }
  set(1)
  return { set }
}

function syncBarFilters(): void {
  if (!active || getGlassTier() !== 'full') return
  for (const spec of BAR_SPECS) {
    const el = document.querySelector<HTMLElement>(spec.selector)
    if (!el) continue
    const rect = el.getBoundingClientRect()
    if (rect.width < 24 || rect.height < 24) continue
    const bw = bucket(rect.width)
    const bh = bucket(rect.height)
    const sig = `${bw}x${bh}`
    if (appliedSizes.get(spec.id) !== sig || !document.getElementById(spec.id)) {
      const handle = buildBlurRefractFilter(spec.id, bw, bh, {
        bezel: spec.bezel,
        blur: spec.blur,
        split: spec.split,
        q: spec.q ?? 1,
      })
      filterHandles.set(spec.id, handle)
      appliedSizes.set(spec.id, sig)
    }
    el.style.setProperty('--lg-filter', `url(#${spec.id})`)
  }
}

function clearAllFilters(): void {
  for (const spec of BAR_SPECS) {
    document.querySelectorAll<HTMLElement>(spec.selector).forEach((node) => node.style.removeProperty('--lg-filter'))
  }
  appliedSizes.clear()
  filterHandles.clear()
  if (svgRoot) { svgRoot.remove(); svgRoot = null }
}

// ---- Sibling draggable magnifying lens controller ----

type LensAxis = 'x' | 'y'
type LensConfig = {
  key: string
  host: HTMLElement
  axis: LensAxis
  items: () => HTMLElement[]
  selectedIndex: (items: HTMLElement[]) => number
  onPick: (item: HTMLElement) => void
  liftScaleX: number
  liftScaleY: number
}

class LensGroup {
  readonly cfg: LensConfig
  readonly el: HTMLDivElement
  private s = { p: 0, v: 0, to: 0, up: 0, uv: 0, upTo: 0 }
  private size = { w: 0, h: 0 }
  private appliedW = -1
  private appliedH = -1
  private held = false
  private moved = false
  private startClient = 0
  private run = 0
  private last = 0
  private filterId: string
  private filterHandle: FilterHandle | null = null
  private filterSig = ''
  private glassOn = false
  private shown = false
  private curIdx = 0
  private destroyFns: (() => void)[] = []

  constructor(cfg: LensConfig, before?: LensGroup) {
    this.cfg = cfg
    this.filterId = `lg-lens-${cfg.key}`
    this.el = document.createElement('div')
    this.el.className = `lg-lens lg-lens--${cfg.axis}`
    this.el.dataset.lgLens = cfg.key
    this.el.setAttribute('aria-hidden', 'true')
    // Keep lens immediately above its own host layer (dialog 55, quick-jump 80, normal shell 35-45)
    const z = cfg.host.closest('.desk-qj-veil') ? '83' : cfg.host.closest('.desk-dialog') ? '58' : '48'
    this.el.style.zIndex = z
    // Must be a sibling outside host so backdrop-filter can sample host's icons & labels!
    document.body.appendChild(this.el)
    cfg.host.dataset.lgLensHost = 'true'

    this.bind()
    // Choosing often draws the whole row of options anew; the lens goes on from where it was on the old one.
    if (before) {
      this.s = { ...before.s }
      this.sync(false)
    } else this.sync(true)
  }

  private bind(): void {
    const { host, axis } = this.cfg
    const onDown = (e: PointerEvent) => {
      if (!active || getGlassTier() === 'solid') return
      if (e.button !== 0 && e.pointerType === 'mouse') return
      const items = this.cfg.items()
      if (items.length < 2) return
      const target = (e.target as HTMLElement | null)?.closest<HTMLElement>('button')
      if (!target || !items.includes(target)) return
      this.held = true
      this.moved = false
      this.startClient = axis === 'x' ? e.clientX : e.clientY
      const idx = items.indexOf(target)
      this.curIdx = idx
      this.s.upTo = 1
      this.s.to = this.itemCenter(target)
      this.measureItem(target)
      this.wake()
    }
    const onMove = (e: PointerEvent) => {
      if (!this.held) return
      const client = axis === 'x' ? e.clientX : e.clientY
      if (Math.abs(client - this.startClient) > 5) this.moved = true
      const items = this.cfg.items()
      if (!items.length) return
      const coord = client - this.origin(items)
      const first = this.itemCenter(items[0]!)
      const last = this.itemCenter(items[items.length - 1]!)
      const min = Math.min(first, last) - 6
      const max = Math.max(first, last) + 6
      this.s.to = Math.max(min, Math.min(max, coord))
      this.curIdx = this.nearestIndex(items, this.s.to)
      this.wake()
    }
    const onUp = () => {
      if (!this.held) return
      const didDrag = this.moved
      this.held = false
      this.moved = false
      const items = this.cfg.items()
      const chosen = items[this.curIdx]
      if (chosen) {
        this.s.to = this.itemCenter(chosen)
        if (didDrag && this.cfg.selectedIndex(items) !== this.curIdx) {
          this.cfg.onPick(chosen)
        }
      }
      this.wake()
    }
    const onKey = (e: KeyboardEvent) => {
      if (!active || getGlassTier() === 'solid') return
      const items = this.cfg.items()
      if (items.length < 2) return
      const step = axis === 'x'
        ? (e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0)
        : (e.key === 'ArrowDown' ? 1 : e.key === 'ArrowUp' ? -1 : 0)
      if (!step) return
      const cur = Math.max(0, this.cfg.selectedIndex(items))
      const next = Math.max(0, Math.min(items.length - 1, cur + step))
      if (next !== cur) {
        this.s.upTo = 1
        this.s.to = this.itemCenter(items[next]!)
        this.wake()
      }
    }

    host.addEventListener('pointerdown', onDown)
    window.addEventListener('pointermove', onMove, { passive: true })
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onUp)
    host.addEventListener('keydown', onKey)
    this.destroyFns.push(
      () => host.removeEventListener('pointerdown', onDown),
      () => window.removeEventListener('pointermove', onMove),
      () => window.removeEventListener('pointerup', onUp),
      () => window.removeEventListener('pointercancel', onUp),
      () => host.removeEventListener('keydown', onKey),
    )
  }

  // Every position is kept relative to the group's first item, so scrolling or resizing carries the lens along.
  private origin(items: HTMLElement[]): number {
    const r = items[0]!.getBoundingClientRect()
    return this.cfg.axis === 'x' ? r.left : r.top
  }

  private itemCenter(item: HTMLElement): number {
    const r = item.getBoundingClientRect()
    return (this.cfg.axis === 'x' ? r.left + r.width / 2 : r.top + r.height / 2) - this.origin(this.cfg.items())
  }

  // At rest the chosen item draws its own shade and is bound to it for good; the lens only carries the way between two.
  private show(on: boolean): void {
    if (on === this.shown) return
    this.shown = on
    this.el.style.display = on ? 'block' : 'none'
    if (on) this.cfg.host.dataset.lgLensMoving = 'true'
    else delete this.cfg.host.dataset.lgLensMoving
  }

  private nearestIndex(items: HTMLElement[], coord: number): number {
    let best = 0
    let dist = Infinity
    for (let i = 0; i < items.length; i++) {
      const d = Math.abs(this.itemCenter(items[i]!) - coord)
      if (d < dist) { dist = d; best = i }
    }
    return best
  }

  private measureItem(item: HTMLElement): void {
    const r = item.getBoundingClientRect()
    this.size.w = Math.max(36, Math.round(r.width))
    this.size.h = Math.max(28, Math.round(r.height))
  }

  private ensureFilter(): void {
    if (getGlassTier() !== 'full') return
    const w = bucket(this.size.w, 8)
    const h = bucket(this.size.h, 8)
    const sig = `${w}x${h}`
    if (this.filterSig === sig && document.getElementById(this.filterId)) return
    this.filterSig = sig
    // Wide short nav rows (h < 50) need a shallower bezel & gentler refraction so text curves cleanly
    // with vivid chromatic rims instead of pinching into unreadable slivers.
    const isShortRow = this.cfg.axis === 'y' && h < 50
    const bezel = isShortRow
      ? Math.max(8, Math.min(11, h * 0.30))
      : Math.max(9, Math.min(14, Math.min(w, h) * 0.36))
    const refractStrength = isShortRow ? 0.56 : 0.78
    const zoom = isShortRow ? 1.07 : 1.10
    const blur = isShortRow ? 0.15 : 0.2
    this.filterHandle = buildBlurRefractFilter(this.filterId, w, h, {
      bezel, zoom, blur, split: 0.088, q: 2, refractStrength,
    })
  }

  private draw(): void {
    const items = this.cfg.items()
    const hostRect = this.cfg.host.getBoundingClientRect()
    if (!active || getGlassTier() === 'solid' || !items.length || hostRect.width < 12 || hostRect.height < 12 || (!this.held && !this.run)) {
      this.show(false)
      return
    }
    this.show(true)

    const ref = items[Math.max(0, Math.min(items.length - 1, this.curIdx))]!
    const refRect = ref.getBoundingClientRect()
    const w = this.size.w || refRect.width
    const h = this.size.h || refRect.height
    const up = Math.max(0, Math.min(1, this.s.up))
    const k = Math.min(Math.abs(this.s.v) / 2600, 0.18)
    const sx = (1 + (this.cfg.liftScaleX - 1) * up) * (this.cfg.axis === 'x' ? 1 + k : 1 - k * 0.45)
    const sy = (1 + (this.cfg.liftScaleY - 1) * up) * (this.cfg.axis === 'y' ? 1 + k : 1 - k * 0.55)
    const at = this.origin(items) + this.s.p
    const left = this.cfg.axis === 'x' ? at - w / 2 : refRect.left
    const top = this.cfg.axis === 'y' ? at - h / 2 : refRect.top

    if (w !== this.appliedW) {
      this.appliedW = w
      this.el.style.width = `${w}px`
    }
    if (h !== this.appliedH) {
      this.appliedH = h
      this.el.style.height = `${h}px`
    }
    this.el.style.transform = `translate3d(${left.toFixed(1)}px, ${top.toFixed(1)}px, 0) scale(${sx.toFixed(4)}, ${sy.toFixed(4)})`
    this.el.style.setProperty('--up', up.toFixed(3))

    const wantGlass = up > 0.02 && getGlassTier() === 'full'
    if (wantGlass !== this.glassOn) {
      this.glassOn = wantGlass
      if (wantGlass) {
        this.ensureFilter()
        this.el.style.backdropFilter = `url(#${this.filterId})`
        ;(this.el.style as CSSStyleDeclaration & { webkitBackdropFilter?: string }).webkitBackdropFilter = `url(#${this.filterId})`
      } else {
        this.el.style.backdropFilter = 'none'
        ;(this.el.style as CSSStyleDeclaration & { webkitBackdropFilter?: string }).webkitBackdropFilter = 'none'
      }
    }
    if (wantGlass && this.filterHandle) {
      this.filterHandle.set(Math.max(0, Math.min(1.15, up)))
    }
  }

  private step = (now: number): void => {
    const dt = Math.min((now - this.last) / 1000, 0.032)
    this.last = now
    const kp = this.held ? 900 : 320
    const cp = this.held ? 52 : 25
    for (let n = 0; n < 4; n++) {
      const h = dt / 4
      this.s.v += ((this.s.to - this.s.p) * kp - this.s.v * cp) * h
      this.s.p += this.s.v * h
      this.s.uv += ((this.s.upTo - this.s.up) * 300 - this.s.uv * 22) * h
      this.s.up += this.s.uv * h
    }
    this.draw()
    if (!this.held && Math.abs(this.s.p - this.s.to) < 12) this.s.upTo = 0
    const energy = Math.abs(this.s.p - this.s.to) + Math.abs(this.s.v) + Math.abs(this.s.up - this.s.upTo) * 50 + Math.abs(this.s.uv) * 5
    if (this.held || energy > 0.35) {
      this.run = requestAnimationFrame(this.step)
    } else {
      this.run = 0
      this.s.p = this.s.to
      this.s.v = 0
      this.s.up = this.s.upTo
      this.s.uv = 0
      this.draw()
    }
  }

  private stop(): void {
    if (this.run) cancelAnimationFrame(this.run)
    this.run = 0
  }

  private wake(): void {
    if (isCalm()) {
      this.stop()
      this.s.p = this.s.to
      this.s.up = 0
      this.s.v = 0
      this.s.uv = 0
      this.draw()
      return
    }
    if (!this.run) {
      this.last = performance.now()
      this.run = requestAnimationFrame(this.step)
    }
  }

  sync(snap = false): void {
    if (this.held) return
    const items = this.cfg.items()
    const idx = items.length ? this.cfg.selectedIndex(items) : -1
    if (idx < 0) {
      this.stop()
      this.show(false)
      return
    }
    this.curIdx = idx
    const target = items[idx]!
    this.measureItem(target)
    const center = this.itemCenter(target)
    if (snap || isCalm() || this.s.p === 0) {
      this.stop()
      this.s.p = center
      this.s.to = center
      this.s.v = 0
      this.s.up = 0
      this.s.upTo = 0
      this.s.uv = 0
      this.draw()
    } else if (Math.abs(center - this.s.to) > 1) {
      this.s.to = center
      this.wake()
    } else {
      this.draw()
    }
  }

  hold(indexFloat: number, up = 1): void {
    const items = this.cfg.items()
    if (!items.length) return
    const i0 = Math.max(0, Math.min(items.length - 1, Math.floor(indexFloat)))
    const i1 = Math.max(0, Math.min(items.length - 1, Math.ceil(indexFloat)))
    const frac = indexFloat - Math.floor(indexFloat)
    const c0 = this.itemCenter(items[i0]!)
    const c1 = this.itemCenter(items[i1]!)
    this.curIdx = i0
    this.measureItem(items[i0]!)
    this.held = true
    this.s.p = this.s.to = c0 + (c1 - c0) * frac
    this.s.v = 0
    this.s.up = this.s.upTo = up
    this.s.uv = 0
    this.draw()
  }

  release(): void {
    this.held = false
    const items = this.cfg.items()
    if (items[this.curIdx]) this.s.to = this.itemCenter(items[this.curIdx]!)
    this.wake()
  }

  destroy(): void {
    this.stop()
    this.show(false)
    for (const fn of this.destroyFns) fn()
    this.destroyFns = []
    delete this.cfg.host.dataset.lgLensHost
    this.el.remove()
  }
}

const lensGroups = new Map<string, LensGroup>()
// The options by name, whatever they count now.
const optionNames = (cfg: LensConfig) => cfg.items().map((item) => (item.textContent ?? '').replace(/[\d+\s]+/g, '')).join('|')

function registerLens(cfg: LensConfig): void {
  const prev = lensGroups.get(cfg.key)
  if (prev) {
    if (prev.cfg.host === cfg.host && prev.cfg.host.isConnected) {
      prev.sync(false)
      return
    }
    prev.destroy()
    lensGroups.delete(cfg.key)
  }
  lensGroups.set(cfg.key, new LensGroup(cfg, prev && optionNames(prev.cfg) === optionNames(cfg) ? prev : undefined))
}

function scanLenses(): void {
  if (!active || getGlassTier() === 'solid') {
    for (const g of lensGroups.values()) g.destroy()
    lensGroups.clear()
    return
  }

  // 1. Left sidebar main items (#nav)
  const nav = document.querySelector<HTMLElement>('#nav')
  if (nav) {
    registerLens({
      key: 'nav',
      host: nav,
      axis: 'y',
      items: () => [...nav.querySelectorAll<HTMLElement>('button.desk-item--main')],
      selectedIndex: (items) => items.findIndex((b) => b.getAttribute('aria-current') === 'true'),
      onPick: (item) => item.click(),
      liftScaleX: 1.04,
      liftScaleY: 1.24,
    })
  }

  // 2. Settings sidebar categories (.set-nav)
  const setNav = document.querySelector<HTMLElement>('.set-nav')
  if (setNav && setNav.getBoundingClientRect().width > 0) {
    registerLens({
      key: 'set-nav',
      host: setNav,
      axis: 'y',
      items: () => [...setNav.querySelectorAll<HTMLElement>('button.set-nav__item')],
      selectedIndex: (items) => items.findIndex((b) => b.getAttribute('aria-current') === 'page'),
      onPick: (item) => item.click(),
      liftScaleX: 1.04,
      liftScaleY: 1.24,
    })
  } else if (lensGroups.has('set-nav')) {
    lensGroups.get('set-nav')!.destroy()
    lensGroups.delete('set-nav')
  }

  // 3. Horizontal segmented pill bars (Workbench time/filter, Memory state, Theme editor seg)
  const pillBars = [...document.querySelectorAll<HTMLElement>('.desk-memory__pills, .theme-seg, .desk-qj__pills')]
  const seenKeys = new Set<string>(['nav', 'set-nav'])
  pillBars.forEach((bar, i) => {
    const key = `pills-${i}`
    seenKeys.add(key)
    registerLens({
      key,
      host: bar,
      axis: 'x',
      items: () => [...bar.querySelectorAll<HTMLElement>('button')],
      selectedIndex: (items) => items.findIndex((b) => b.getAttribute('aria-pressed') === 'true' || b.classList.contains('is-on')),
      onPick: (item) => item.click(),
      liftScaleX: 1.18,
      liftScaleY: 1.28,
    })
  })
  for (const [k, g] of [...lensGroups.entries()]) {
    if (!seenKeys.has(k)) { g.destroy(); lensGroups.delete(k) }
  }
}

function applyState(): void {
  const root = document.documentElement
  const isLg = root.dataset.theme === 'liquid-glass'
  active = isLg
  if (!isLg) {
    delete root.dataset.glassTier
    delete root.dataset.glassTone
    clearAllFilters()
    for (const g of lensGroups.values()) g.destroy()
    lensGroups.clear()
    return
  }
  const tier = getGlassTier()
  const tone = getGlassTone()
  root.dataset.glassTier = tier
  root.dataset.glassTone = tone
  if (tier === 'full') {
    syncBarFilters()
  } else {
    clearAllFilters()
  }
  scanLenses()
}

function scheduleUpdate(): void {
  if (!active || rafResize) return
  rafResize = requestAnimationFrame(() => {
    rafResize = 0
    if (getGlassTier() === 'full') syncBarFilters()
    for (const g of lensGroups.values()) g.sync(true)
  })
}

function scheduleScan(): void {
  if (!active || rafScan) return
  rafScan = requestAnimationFrame(() => {
    rafScan = 0
    if (getGlassTier() === 'full') syncBarFilters()
    scanLenses()
  })
}

function observeDom(): void {
  if (typeof ResizeObserver !== 'undefined' && !ro) {
    ro = new ResizeObserver(scheduleUpdate)
    for (const spec of BAR_SPECS) {
      document.querySelectorAll<HTMLElement>(spec.selector).forEach((el) => ro!.observe(el))
    }
  }
  if (typeof MutationObserver !== 'undefined' && !mo) {
    mo = new MutationObserver(() => {
      if (!active) return
      if (ro) {
        for (const spec of BAR_SPECS) {
          document.querySelectorAll<HTMLElement>(spec.selector).forEach((el) => ro!.observe(el))
        }
      }
      scheduleScan()
    })
    mo.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['aria-current', 'aria-pressed', 'class'] })
  }
}

export function setGlassTier(tier: GlassTier | null): GlassTier {
  userTier = tier
  const root = document.documentElement
  if (tier === 'solid') root.dataset.reducedTransparency = 'true'
  else if (tier === 'full' || tier === 'frost') delete root.dataset.reducedTransparency
  applyState()
  return getGlassTier()
}

export function setGlassTone(tone: GlassTone): 'light' | 'dark' {
  userTone = tone
  applyState()
  return getGlassTone()
}

export function syncLiquidGlass(): void {
  if (typeof document === 'undefined') return
  if (!installed) {
    installed = true
    if (typeof window.matchMedia === 'function') {
      systemDark = window.matchMedia('(prefers-color-scheme: dark)')
      systemCalm = window.matchMedia('(prefers-reduced-motion: reduce)')
      systemDark.addEventListener?.('change', () => applyState())
      systemCalm.addEventListener?.('change', () => applyState())
    }
    window.addEventListener('resize', scheduleUpdate, { passive: true })
    ;(window as unknown as Record<string, unknown>).__pivoomGlass = {
      setTier: setGlassTier,
      getTier: getGlassTier,
      setTone: setGlassTone,
      getTone: getGlassTone,
      refresh: applyState,
      holdLens: (key: string, idx: number, up = 1) => lensGroups.get(key)?.hold(idx, up),
      releaseLens: (key: string) => lensGroups.get(key)?.release(),
      listLenses: () => [...lensGroups.keys()],
      stats: () => ({
        active,
        tier: getGlassTier(),
        tone: getGlassTone(),
        cachedMaps: mapCache.size,
        activeFilters: appliedSizes.size,
        lenses: lensGroups.size,
      }),
    }
  }
  applyState()
  observeDom()
}
