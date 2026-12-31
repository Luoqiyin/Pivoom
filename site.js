// The page reads fine without this. It adds the themes, the sample app, the pictures that move, the small demonstrations,
// the contents that follow the reader, the story on wide screens and the copy button.
(() => {
  const root = document.documentElement, $ = (q, from = document) => from.querySelector(q), $$ = (q, from = document) => [...from.querySelectorAll(q)]
  const calm = matchMedia('(prefers-reduced-motion: reduce)'), night = matchMedia('(prefers-color-scheme: dark)')
  const KEY = 'pivoom.site.theme', HREF = $('script[data-base]').dataset.base
  const doors = $$('.door'), ids = doors.map((door) => door.dataset.theme)
  // Opened straight from the disk there is no server to turn a folder into its page.
  if (location.protocol === 'file:') for (const link of $$('a[href]')) { const at = link.getAttribute('href'); if (!/^[a-z]+:/.test(at)) link.setAttribute('href', at.replace(/\/(?=$|[?#])/, '/index.html')) }

  // ---- themes
  let app = null
  const small = new Set()
  const saved = () => { try { return localStorage.getItem(KEY) } catch { return null } }
  const keep = (id) => { try { id ? localStorage.setItem(KEY, id) : localStorage.removeItem(KEY) } catch {} }
  const dark = () => getComputedStyle(root).colorScheme.includes('dark')
  function dress(id) {
    root.dataset.theme = id
    for (const door of doors) door.setAttribute('aria-pressed', String(door.dataset.theme === id))
    const mode = dark() ? 'dark' : 'light'
    for (const picture of $$('picture[data-pic]')) {
      const { pic, lang } = picture.dataset, phone = `${HREF}img/${pic === 'hall' ? 'talk' : pic}-${lang}-${mode}-phone.webp`
      const wide = 'narrow' in picture.dataset ? phone : pic === 'hall' ? `${HREF}img/hall-${lang}-${id}.webp` : `${HREF}img/${pic}-${lang}-${mode}-wide.webp`
      for (const source of $$('source', picture)) source.srcset = source.media.includes('max-width') ? phone : wide
      $('img', picture).src = wide
    }
    const system = $('.follow'); if (system) system.hidden = !saved()
    root.dispatchEvent(new Event('dressed'))
  }
  async function change(id, { tell = true } = {}) {
    if (id === root.dataset.theme) return
    for (const one of [tell && app, ...small]) if (one) one.contentWindow?.postMessage({ pivoomTheme: id }, '*')
    if (!document.startViewTransition) return dress(id)
    // The new picture is there before the old one goes, unless the network is slow.
    await document.startViewTransition(async () => { dress(id); const img = $('.stage img'); if (img && !app) await Promise.race([img.decode().catch(() => {}), new Promise((r) => setTimeout(r, 500))]) }).finished.catch(() => {})
  }
  const system = () => night.matches ? 'midnight-slate' : 'paper-ink'
  for (const door of doors) door.addEventListener('click', () => { keep(door.dataset.theme); change(door.dataset.theme); $('.follow').hidden = false })
  $('.follow')?.addEventListener('click', () => { keep(null); $('.follow').hidden = true; change(system()); doors.find((door) => door.dataset.theme === system())?.focus() })
  night.addEventListener('change', () => { if (!saved()) change(system()) })
  if (doors.length || saved()) dress(root.dataset.theme)

  // ---- the sample app: there at once, in place, on every width. It plays by itself until somebody uses it (demo-play.js).
  const stage = $('.stage'), bar = $('.play'), says = $('.says'), tell = (what) => app?.contentWindow?.postMessage({ pivoomDo: what }, '*')
  if ($('.try iframe')) { app = $('.try iframe'); app.src = `${app.dataset.src}&theme=${root.dataset.theme}` }
  if (stage) {
    app = document.createElement('iframe'); app.title = stage.dataset.title
    app.src = `${HREF}try/app/index.html?lang=${stage.dataset.lang}&theme=${root.dataset.theme}&play=1`
    stage.append(app); says.textContent = says.dataset.loading
    setTimeout(() => { if (!stage.classList.contains('is-open')) says.textContent = says.dataset.failed }, 30000)
    const hold = $('.hold'), beats = $$('.beats button'), again = $('.again'); let mode = ''
    // About how long each part takes; only the line above its name goes by it.
    const LASTS = { say: 7, take: 8, steps: 19, check: 18, done: 11 }
    const told = ({ mode: now, scene }) => {
      const at = beats.findIndex((beat) => beat.dataset.scene === scene)
      beats.forEach((beat, n) => { beat.classList.toggle('is-done', n < at); if (n === at) { beat.style.setProperty('--lasts', `${LASTS[scene]}s`); beat.setAttribute('aria-current', 'step') } else beat.removeAttribute('aria-current') })
      if (now === mode) return
      mode = now; bar.dataset.mode = now; says.textContent = says.dataset[{ play: 'playing', yours: 'yours', paused: 'paused' }[now]]
      hold.setAttribute('aria-label', now === 'play' ? hold.dataset.pause : hold.dataset.resume); hold.title = hold.getAttribute('aria-label'); again.hidden = now !== 'yours'
    }
    addEventListener('message', (event) => { if (event.source === app.contentWindow && event.data?.pivoomPlay) told(event.data.pivoomPlay) })
    hold.addEventListener('click', () => tell(mode === 'play' ? 'pause' : 'play'))
    again.addEventListener('click', () => { tell('play'); hold.focus() })
    for (const beat of beats) beat.addEventListener('click', () => tell({ scene: beat.dataset.scene }))
    // Out of sight it rests.
    new IntersectionObserver(([seen]) => { stage.dataset.shown = seen.isIntersecting ? 'show' : 'hide'; tell(stage.dataset.shown) }, { threshold: .25 }).observe(stage)
  }
  addEventListener('message', (event) => {
    const from = app && event.source === app.contentWindow ? app : [...small].find((one) => one.contentWindow === event.source)
    if (!from) return
    if (from !== app && event.data?.pivoomReady) from.closest('.shot').classList.add('is-open')
    if (event.data?.pivoomReady && stage && from === app) { stage.classList.add('is-open'); bar.hidden = false; tell(stage.dataset.shown ?? 'show') }
    const id = event.data?.pivoomTheme
    if (ids.includes(id) || (!ids.length && /^[a-z-]+$/.test(id ?? ''))) { keep(id); change(id, { tell: false }) }
  })

  // ---- pictures that move: only while they are in view, and not at all when less motion is asked for, unless one is pressed
  for (const shot of $$('.shot[data-kind=move]')) {
    const box = $('.shot-box', shot), still = $('img', shot), button = $('.shot-hold', shot); let seen = false, held = calm.matches, moving = null
    const lay = () => {
      const on = seen && !held
      moving?.remove(); moving = null
      button.textContent = held ? button.dataset.go : button.dataset.stop; button.setAttribute('aria-pressed', String(!held))
      if (!on) return
      moving = Object.assign(new Image(), { alt: '', className: 'shot-moving', src: (still.currentSrc || still.src).replace(/\.webp$/, '-move.webp') })
      const own = moving; own.addEventListener('load', () => own.classList.add('is-there')); own.addEventListener('error', () => own.remove())
      box.append(own)
    }
    button.hidden = false; button.addEventListener('click', () => { held = !held; seen = true; lay() })
    calm.addEventListener('change', () => { held = calm.matches; lay() })
    still.addEventListener('load', () => { if (moving && !moving.src.startsWith((still.currentSrc || still.src).replace(/\.webp$/, ''))) lay() })
    new IntersectionObserver(([at]) => { if (seen !== at.isIntersecting) { seen = at.isIntersecting; lay() } }, { threshold: .35 }).observe(box)
    lay()
  }

  // ---- small demonstrations: the app itself, there when the reader comes near. With less motion it waits for a press.
  for (const shot of $$('.shot[data-kind=try]')) {
    const box = $('.shot-box', shot), button = $('.shot-open', shot), again = $('.shot-again', shot); let frame = null, used = false
    const open = () => {
      if (frame) return
      frame = Object.assign(document.createElement('iframe'), { title: shot.dataset.title, src: `${HREF}try/app/index.html?lang=${shot.dataset.lang}&theme=${root.dataset.theme}&play=still&at=${shot.dataset.name}` })
      small.add(frame); box.append(frame); button.hidden = true; again.hidden = false
    }
    const shut = () => { if (!frame) return; small.delete(frame); frame.remove(); frame = null; used = false; again.hidden = true; button.hidden = false; shot.classList.remove('is-open') }
    button.hidden = false; button.addEventListener('click', () => { open(); used = true })
    again.addEventListener('click', () => { shut(); open() })
    addEventListener('blur', () => setTimeout(() => { if (frame && document.activeElement === frame) used = true }))
    // One that nobody touched is put away again when it is far off.
    new IntersectionObserver(([at]) => { if (at.isIntersecting) { if (!calm.matches) open() } else if (!used) shut() }, { rootMargin: '400px 0px' }).observe(box)
  }

  // ---- the contents of a page: which part is being read, and how much of the page is behind. A narrow page has it in a bar.
  const side = $('.doc-here') ?? $('.columns .index'), whole = $('.docs article') ?? $('.columns .days')
  if (side && whole) {
    const zh = root.lang.startsWith('zh'), list = $('ul', side), links = $$('a[href^="#"]', list), parts = links.map((link) => document.getElementById(decodeURIComponent(link.hash.slice(1))))
    const title = side.getAttribute('aria-label'), much = (n) => zh ? `看了 ${n}%` : `${n}% read`
    const count = Object.assign(document.createElement('p'), { className: 'here-much' }); side.prepend(count)
    if (!$('p:not(.here-much)', side)) side.prepend(Object.assign(document.createElement('p'), { className: 'here-title', textContent: title })); else side.insertBefore(count, list)
    const bar = document.createElement('div'); bar.className = 'here-bar'
    const press = Object.assign(document.createElement('button'), { type: 'button' }), sheet = document.createElement('nav')
    press.setAttribute('aria-expanded', 'false'); press.setAttribute('aria-controls', 'here-list'); sheet.id = 'here-list'; sheet.hidden = true; sheet.setAttribute('aria-label', title); sheet.append(list.cloneNode(true))
    const name = document.createElement('span'), now = document.createElement('b'), share = document.createElement('span'); name.className = 'here-name'; name.textContent = title; share.className = 'here-share'; press.append(name, now, share)
    bar.append(press, sheet); (whole.matches('article') ? whole.parentElement : whole.closest('.columns').parentElement).insertBefore(bar, whole.matches('article') ? whole.parentElement.firstChild : whole.closest('.columns'))
    root.classList.add('has-here')
    const twins = $$('a', sheet), fold = (shut) => { sheet.hidden = shut; press.setAttribute('aria-expanded', String(!shut)); if (!shut) twins[last]?.scrollIntoView({ block: 'nearest' }) }
    let last = -1, pinned = -1, due = 0
    const read = () => {
      due = 0
      const box = whole.getBoundingClientRect(), high = innerHeight, room = box.height - high, gone = room > 0 ? Math.min(1, Math.max(0, -box.top / room)) : 1
      // The line one reads at is near the top, and comes down over the last screen so that short parts at the end get their turn.
      const base = Math.min(140, high * .25), left = Math.max(0, box.bottom - high), line = left < high && room > 0 ? base + (high - base) * (1 - left / high) * gone : base
      let at = 0; parts.forEach((part, n) => { if (part && part.getBoundingClientRect().top <= line) at = n })
      if (pinned >= 0) at = pinned
      const percent = Math.round(gone * 100)
      for (const el of [count, share]) if (el.textContent !== much(percent)) el.textContent = el === count ? much(percent) : `${percent}%`
      bar.style.setProperty('--read', gone.toFixed(4))
      const mark = links[at]; if (mark) { const top = mark.getBoundingClientRect(), all = list.getBoundingClientRect(); if (all.height) side.style.setProperty('--read', ((gone >= 1 ? all.height : top.bottom - all.top) / all.height).toFixed(4)) }
      if (at === last) return
      last = at; now.textContent = links[at]?.textContent ?? ''
      for (const set of [links, twins]) set.forEach((link, n) => { n === at ? link.setAttribute('aria-current', 'location') : link.removeAttribute('aria-current'); link.classList.toggle('is-read', n < at) })
      // A long list keeps the current part in view, without moving the page.
      const own = side.scrollHeight > side.clientHeight + 1 ? side : null
      if (own && mark) { const a = mark.getBoundingClientRect(), b = own.getBoundingClientRect(); if (a.top < b.top + 60 || a.bottom > b.bottom - 40) own.scrollTop += a.top - b.top - b.height / 2 }
    }
    const soon = () => { due ||= requestAnimationFrame(read) }
    const chosen = (event) => { const link = event.target.closest('a[href^="#"]'); if (!link) return; pinned = links.findIndex((one) => one.hash === link.hash); fold(true); soon() }
    side.addEventListener('click', chosen); sheet.addEventListener('click', chosen)
    // The part that was chosen counts as read from until the reader moves on.
    for (const type of ['wheel', 'touchmove', 'keydown', 'pointerdown']) addEventListener(type, (event) => { if (!event.target.closest?.('.here-bar, .doc-here, .index')) { pinned = -1; if (type !== 'keydown') soon() } }, { passive: true })
    press.addEventListener('click', () => fold(!sheet.hidden))
    document.addEventListener('pointerdown', (event) => { if (!sheet.hidden && !event.target.closest('.here-bar')) fold(true) })
    document.addEventListener('keydown', (event) => { if (event.key === 'Escape' && !sheet.hidden) { fold(true); press.focus() } })
    addEventListener('scroll', soon, { passive: true }); addEventListener('resize', soon); new ResizeObserver(soon).observe(whole)
    if (location.hash) pinned = links.findIndex((one) => one.hash === location.hash)
    read()
  }

  // ---- the story: five steps beside one picture on a wide screen, one after the other on a narrow one
  const story = $('.story'), wide = matchMedia('(min-width: 900px)')
  if (story) {
    const steps = $$('li', story), titles = steps.map((step) => $('h3', step)), texts = titles.map((title) => title.textContent)
    const show = (at) => steps.forEach((step, n) => { step.classList.toggle('is-on', n === at); $('button', step)?.setAttribute('aria-expanded', String(n === at)) })
    const lay = () => {
      story.classList.toggle('is-side', wide.matches)
      titles.forEach((title, n) => {
        if (!wide.matches) return void (title.textContent = texts[n])
        const button = document.createElement('button'); button.type = 'button'; button.textContent = texts[n]; button.setAttribute('aria-controls', $('figure', steps[n]).id)
        title.replaceChildren(button)
      })
      show(Math.max(0, steps.findIndex((step) => step.classList.contains('is-on'))))
    }
    steps.forEach((step, n) => step.addEventListener('click', (event) => { if (wide.matches && !event.target.closest('figure') && !String(getSelection())) show(n) }))
    wide.addEventListener('change', lay); lay()
  }

  // ---- copying the commands
  const copy = $('.copy')
  if (copy) {
    copy.hidden = false; let back
    copy.addEventListener('click', async () => {
      clearTimeout(back); copy.textContent = copy.dataset.copying
      try { await navigator.clipboard.writeText($$('.commands code').map((line) => line.textContent).join('\n')); copy.textContent = copy.dataset.copied } catch { copy.textContent = copy.dataset.failed }
      back = setTimeout(() => { copy.textContent = copy.dataset.copy }, 4000)
    })
  }
})()
