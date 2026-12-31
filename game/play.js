// The trial page: starts the game when asked, listens for the end of a run, and takes feedback.
// Feedback goes to `data-to` on the form as JSON, in the shape the feedback service asks for. Without an address (the preview) it is kept in this browser only.
{
  const $ = (q) => document.querySelector(q), W = JSON.parse($('#words').textContent), F = W.feedback
  const stage = $('.stage'), gate = $('.gate'), start = $('#start'), told = $('#gate-told'), full = $('#full'), fell = $('.fell'), say = $('dialog.say'), form = $('.say form'), text = $('#say'), stuck = $('#stuck'), result = $('#result'), send = $('#send'), done = $('#done')
  const touch = matchMedia('(pointer: coarse)').matches, KEY = 'fold-draft', opened = { at: 0 }, nap = (ms) => new Promise((r) => setTimeout(r, ms))
  const root = document.documentElement, deck = $('.deck'), turn = $('.turn'), more = $('.more'), menu = $('.tools .list')
  let frame = null, begun = null, run = { version: W.version }, asked = 0, active = null, ended = false, pending = null, pinned = false
  const store = (kind, fn) => { try { return fn(window[kind]) } catch { return null } }

  // ---- the game
  start.addEventListener('click', () => {
    if (frame && !touch) return
    // Between a page and a game opened from the disk no message gets through, so nothing could be reported.
    if (location.protocol === 'file:') { told.textContent = W.disk; return }
    if (touch) return void enter()
    load()
  })
  function load() {
    active = null; ended = false; start.disabled = true; told.textContent = W.loading
    frame = document.createElement('iframe'); frame.title = W.h; frame.allow = 'autoplay; fullscreen; gamepad'; frame.addEventListener('load', () => { if (!say.open) frame?.contentWindow.focus() }, { once: true }); frame.src = stage.dataset.game
    const fail = setTimeout(() => { frame.remove(); frame = null; start.disabled = false; leave(); told.textContent = W.failed }, 25000)
    // An error page also counts as loaded, so the cover goes away only when the game itself speaks.
    begun = () => { clearTimeout(fail); begun = null; told.textContent = ''; start.disabled = false; stage.classList.add('on'); if (touch) start.textContent = W.on; if (touch && !playing) return hold(); gate.remove(); if (covered()) hold(); else frame.contentWindow.focus() }; deck.prepend(frame)
  }

  // ---- a phone or a tablet: the game takes the whole window, with or without the browser's full screen, and lies on its side even if the phone does not.
  // Quark's full screen swallows sideways moves of the first finger, so there it is not asked for; the owner has settled that.
  const quark = /Quark/i.test(navigator.userAgent), filled = () => document.fullscreenElement ?? document.webkitFullscreenElement ?? null
  const ask = stage.requestFullscreen ?? stage.webkitRequestFullscreen, back = document.exitFullscreen ?? document.webkitExitFullscreen
  let playing = false, flat = quark, busy = false, spot = 0
  // Some browsers never answer; nobody waits for them.
  const within = (ms, act) => Promise.race([Promise.resolve().then(act).then(() => true, () => false), nap(ms).then(() => false)])
  const small = () => filled() ? within(1000, () => back.call(document)) : Promise.resolve()
  const hold = () => { menu.hidden = true; more.setAttribute('aria-expanded', 'false'); frame?.contentWindow?.postMessage({ channel: 'pivoom.game', type: 'request-pause' }, location.origin) }
  const covered = () => say.open || !menu.hidden || !turn.hidden || document.hidden
  async function grow() {
    if (!ask || quark) return
    // Within the press itself, or browsers refuse.
    const asked = within(1500, () => ask.call(stage, { navigationUI: 'hide' })); await asked
    if (!filled()) await nap(120)
    if (filled() && await within(1000, () => screen.orientation.lock('landscape'))) for (let n = 0; n < 8 && innerWidth < innerHeight; n += 1) await nap(60)
  }
  // Where everything goes: called whenever the window, its direction or the choice changes. The same frame stays, so the run stays.
  function fit() {
    if (!playing || busy || say.open) return
    const W1 = stage.clientWidth, H1 = stage.clientHeight, up = W1 < H1, turned = up && flat, was = turn.hidden
    if (W1 < 1 || H1 < 1) return
    Object.assign(deck.style, { width: `${turned ? H1 : W1}px`, height: `${turned ? W1 : H1}px`, transform: turned ? `translateX(${W1}px) rotate(90deg)` : 'none' }); deck.classList.toggle('turned', turned)
    turn.hidden = !up || turned
    if (!turn.hidden) { if (was) { hold(); $('#as-is').focus({ preventScroll: true }) } } else if (!frame) load()
    else if (!was && !covered()) frame.focus()
  }
  async function enter() {
    if (busy || playing) return
    spot = scrollY; playing = true; busy = true; root.classList.add('playing'); start.disabled = true; told.textContent = W.loading
    // The way back on a phone leaves the game, not the page; a swipe from the edge must not cost the run.
    if (!history.state?.fold) history.pushState({ fold: 1 }, '')
    deck.classList.remove('away'); if (frame) gate.remove(); else fetch(stage.dataset.game).catch(() => {})
    await grow(); busy = false; start.disabled = false; if (!playing) return void small()
    fit()
  }
  function out() {
    if (!playing) return
    playing = false; hold(); turn.hidden = true; fell.hidden = true; root.classList.remove('playing'); deck.classList.add('away'); if (!gate.isConnected) stage.append(gate); start.disabled = false; told.textContent = ''
    small(); scrollTo({ top: spot, behavior: 'instant' }); start.focus({ preventScroll: true })
  }
  const leave = () => { out(); if (history.state?.fold) history.back() }
  if (history.state?.fold) history.replaceState(null, '')
  if (touch) {
    addEventListener('popstate', out); addEventListener('resize', fit); visualViewport?.addEventListener('resize', fit); new ResizeObserver(fit).observe(stage)
    for (const name of ['fullscreenchange', 'webkitfullscreenchange']) document.addEventListener(name, () => { if (playing && !busy && !filled()) hold(); fit() })
    screen.orientation?.addEventListener?.('change', () => { if (playing) hold() }); document.addEventListener('visibilitychange', () => { if (document.hidden && playing) hold() })
    more.addEventListener('click', () => { const on = menu.hidden; hold(); if (!on) return void frame?.focus(); menu.hidden = false; more.setAttribute('aria-expanded', 'true') })
    // A touch on the game shuts the list: the game takes the focus.
    addEventListener('blur', () => { if (document.activeElement === frame && !menu.hidden) { menu.hidden = true; more.setAttribute('aria-expanded', 'false') } })
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !menu.hidden) { hold(); more.focus() } })
    // Sideways without the phone turning: out of a full screen that would not turn, as the game's makers advise; the list has the way back into it.
    $('#as-is').addEventListener('click', async () => { flat = true; busy = true; await small(); busy = false; fit() })
    for (const b of document.querySelectorAll('.leave')) b.addEventListener('click', leave)
    const big = $('#big'); if (!ask || quark) big.hidden = true
    big.addEventListener('click', async () => { hold(); if (filled()) return void small(); busy = true; await grow(); busy = false; fit() })
    for (const name of ['fullscreenchange', 'webkitfullscreenchange']) document.addEventListener(name, () => { big.textContent = filled() ? W.unfull : W.full })
    // Offering to install is left to the browser's own menu; it does not pop up here.
    addEventListener('beforeinstallprompt', (e) => e.preventDefault())
  }
  // The game being played and an unsent draft can belong to different runs: `active` is the game, `run` is what goes with the feedback.
  function snapshot() {
    if (!frame || !active || ended || pinned) return Promise.resolve()
    if (pending) return pending.promise
    const ticket = { round: active.round }
    ticket.promise = new Promise((resolve) => {
      const timer = setTimeout(() => ticket.finish(), 650)
      ticket.finish = () => { clearTimeout(timer); if (pending === ticket) pending = null; resolve() }
    })
    pending = ticket
    frame.contentWindow.postMessage({ channel: 'pivoom.game', type: 'request-state' }, location.origin)
    return ticket.promise
  }
  addEventListener('message', (e) => {
    if (!frame?.contentWindow || e.source !== frame.contentWindow || e.origin !== location.origin ||
        !/^https?:$/.test(location.protocol)) return
    const d = e.data
    if (d?.channel !== 'pivoom.game' || d.debug !== false || d.version !== W.version ||
        !['start', 'fall', 'state'].includes(d.type) ||
        ![d.seed, d.round, d.seconds, d.kills].every((x) => Number.isSafeInteger(x) && x >= 0) ||
        d.round === 0 || d.seed > 999999) return
    if (d.type === 'start') {
      if (d.seconds || d.kills || d.round <= (active?.round ?? 0)) return
      pending?.finish()
      ended = false
      fell.hidden = true
      begun?.()
    } else {
      if (!active || d.round !== active.round || d.seed !== active.seed || ended) return
      if (d.type === 'state' && pending?.round !== d.round) return
    }
    active = { version: d.version, round: d.round, seed: d.seed, seconds: d.seconds, kills: d.kills }
    if (!pinned && !say.open) run = active
    pending?.finish()
    if (d.type === 'fall') {
      ended = true; store('localStorage', (s) => s.setItem('fold-played', '1')); dispatchEvent(new Event('fold-played'))
      if ([0, 2].includes(asked++) && !say.open) {
        $('#fell-says').textContent = W.over.replace('{s}', d.seconds).replace('{k}', d.kills)
        fell.hidden = false
      }
    }
  })
  const wide = async () => { try { await stage.requestFullscreen(); await screen.orientation.lock('landscape') } catch { /* iPhones have neither; the page is tall enough */ } frame?.focus() }
  if (!stage.requestFullscreen) full.hidden = true
  full.addEventListener('click', () => document.fullscreenElement ? document.exitFullscreen() : wide())
  document.addEventListener('fullscreenchange', () => { full.textContent = document.fullscreenElement ? W.unfull : W.full })

  // ---- feedback
  const facts = () => ({ version: run.version ?? W.version, seed: run.seed, seconds: run.seconds, kills: run.kills, device: touch ? 'phone' : 'computer', browser: (navigator.userAgentData?.brands?.find((b) => !/Not|Chromium/.test(b.brand))?.brand ?? navigator.userAgent.match(/(Edg|OPR|Firefox|Chrome|Safari)\/[\d]+/)?.[0] ?? '').slice(0, 40), screen: `${innerWidth}×${innerHeight}`, language: document.documentElement.lang })
  const shown = () => { const f = facts(), dl = $('.with dl'); dl.textContent = ''; for (const [k, name] of Object.entries(F.withItems)) { const dt = document.createElement('dt'), dd = document.createElement('dd'); dt.textContent = name; dd.textContent = k === 'device' ? F.devices[f.device] : f[k] === undefined || f[k] === '' ? F.none : k === 'seconds' ? `${f[k]} ${F.sec}` : f[k]; dl.append(dt, dd) } }
  const left = () => { $('#left').textContent = F.left.replace('{n}', text.maxLength - text.value.length) }
  const tie = () => { pinned = run.seed !== undefined && Boolean(text.value || stuck.value || form.again.value) }
  const keep = () => { tie(); left(); store('localStorage', (s) => s.setItem(KEY, JSON.stringify([text.value, stuck.value, form.again.value, run]))) }
  const draft = store('localStorage', (s) => JSON.parse(s.getItem(KEY))); if (draft) { text.value = draft[0] ?? ''; stuck.value = draft[1] ?? ''; if (draft[2]) form.again.value = draft[2]; if (draft[3]?.version === W.version) { run = draft[3]; tie() } }
  // What could not be sent waits in this browser and is sent again by itself: when the line is back, every minute, and at the next visit.
  // Every message has a number of its own, and the service keeps one of each, however often and on whichever way it comes.
  const UNSENT = 'fold-unsent', WEEK = 6048e5, waiting = () => store('localStorage', (s) => JSON.parse(s.getItem(UNSENT) ?? '[]')) ?? [], put = (all) => store('localStorage', (s) => all.length ? s.setItem(UNSENT, JSON.stringify(all.slice(-5))) : s.removeItem(UNSENT))
  const newId = () => crypto.randomUUID?.() ?? ([1e7] + -1e3 + -4e3 + -8e3 + -1e11).replace(/[018]/g, (c) => (c ^ (crypto.getRandomValues(new Uint8Array(1))[0] & (15 >> (c / 4)))).toString(16))
  let number = newId(), kept = false
  const addresses = () => [form.dataset.to, form.dataset.or].filter(Boolean)
  // One way has 15 s to answer. Where nothing has come after 4 s, or it has failed, the other is asked as well; the first yes counts.
  const post = async (to, body, stop) => {
    const r = await fetch(to, { method: 'POST', headers: { 'content-type': 'application/json' }, body, signal: AbortSignal.any ? AbortSignal.any([stop, AbortSignal.timeout(15000)]) : AbortSignal.timeout(15000) }), said = await r.json().catch(() => ({}))
    if (r.status === 200 && said.ok === true) return true
    throw Object.assign(new Error(String(r.status)), { final: r.status >= 400 && r.status < 500 && r.status !== 408 })
  }
  const once = (body) => new Promise((yes, no) => {
    const stop = new AbortController(), ways = addresses(); if (!ways.length) return no(new Error('no address')); let open = 0, next = 0, timer, worst
    const go = () => {
      clearTimeout(timer); if (next >= ways.length) return
      open++; post(ways[next++], body, stop.signal).then(() => { clearTimeout(timer); yes(true); stop.abort() }, (e) => { open--; if (e.final) { clearTimeout(timer); no(e); return void stop.abort() } worst = e; if (next < ways.length) go(); else if (!open) no(worst) })
      if (next < ways.length) timer = setTimeout(go, 4000)
    }
    go()
  })
  const deliver = async (body, tries) => { for (let i = 0; ; i++) try { return await once(body) } catch (e) { if (e.final || i + 1 >= tries) throw e; await nap(1500 * (i + 1)) } }
  let sweeping = false
  const sweep = async () => {
    if (sweeping || !addresses().length || navigator.onLine === false) return
    sweeping = true
    // Whatever goes wrong in here, the next round must be able to begin.
    try { for (const one of waiting()) {
      if (Date.now() - one.at > WEEK) { put(waiting().filter((x) => x.body.id !== one.body.id)); continue }
      try { await deliver(JSON.stringify(one.body), 1) } catch (e) { if (!e.final) break }
      put(waiting().filter((x) => x.body.id !== one.body.id))
      // It went out by itself while the words still stood in the form.
      if (kept && one.body.id === number && !send.disabled) thanks()
    } } catch {} finally { sweeping = false }
  }
  const thanks = () => { form.reset(); pinned = false; kept = false; number = newId(); run = active || { version: W.version }; store('localStorage', (s) => s.removeItem(KEY)); left(); result.textContent = ''; $('#copy').hidden = true; form.hidden = true; done.hidden = false; if (say.open) $('#done button').focus() }
  // Words that still wait from an earlier visit are the same message, not a new one.
  { const old = waiting().find((x) => x.body.message === text.value.trim()); if (old) { number = old.body.id; kept = true } }
  addEventListener('online', sweep); setInterval(() => { if (waiting().length) sweep() }, 60000); setTimeout(sweep, 3000)
  // Changed words are a new message; the old ones are not to arrive after them.
  form.addEventListener('input', () => { if (kept) { put(waiting().filter((x) => x.body.id !== number)); number = newId(); kept = false } result.textContent = ''; keep() }); left()
  let grown = false
  const open = async () => { grown = touch && playing && Boolean(filled()); if (touch) { if (playing) hold(); await small() } else if (document.fullscreenElement) await document.exitFullscreen().catch(() => {}); fell.hidden = true; await snapshot(); if (say.open) return; shown(); form.hidden = false; done.hidden = true; opened.at = performance.now(); say.showModal(); text.focus() }
  for (const b of document.querySelectorAll('.write')) b.addEventListener('click', open)
  $('#fell-no').addEventListener('click', () => { fell.hidden = true; frame?.focus() })
  for (const b of say.querySelectorAll('.shut')) b.addEventListener('click', () => say.close())
  say.addEventListener('close', async () => { if (!pinned && active) run = active; if (!touch) return void frame?.focus(); if (playing && grown) { busy = true; await grow(); busy = false } fit(); if (playing && turn.hidden) frame?.focus() })
  $('#more').addEventListener('click', () => { if (active) run = active; shown(); form.hidden = false; done.hidden = true; opened.at = performance.now(); text.focus() })
  $('#copy').addEventListener('click', async (e) => {
    const all = [text.value, stuck.value].filter(Boolean).join('\n\n'); let ok = true
    try { await navigator.clipboard.writeText(all) } catch { const t = document.createElement('textarea'); t.value = all; say.append(t); t.select(); ok = document.execCommand('copy'); t.remove() }
    if (ok) e.target.textContent = F.copied
  })
  form.addEventListener('submit', async (e) => {
    e.preventDefault(); result.className = 'told'; $('#copy').hidden = true; $('#copy').textContent = F.copy
    if (!text.value.trim()) { result.textContent = F.empty; result.className = 'told bad'; text.focus(); return }
    const f = facts(), took = () => Math.round(performance.now() - opened.at)
    const body = () => ({ id: number, message: text.value.trim(), replay: form.again.value, stuck: stuck.value.trim(), website: form.website.value, elapsed_ms: took(), meta: { version: f.version, run_id: f.seed === undefined ? '' : String(f.seed), duration_ms: (f.seconds ?? 0) * 1000, device_type: !touch ? 'desktop' : Math.min(screen.width, screen.height) < 600 ? 'mobile' : 'tablet', browser: f.browser, screen: `${innerWidth}x${innerHeight}@${devicePixelRatio}`, lang: f.language } })
    send.disabled = true; result.textContent = F.sending
    try {
      const to = form.dataset.to, fake = new URLSearchParams(location.search).get('feedback')
      if (fake === 'fail') throw new Error('asked to fail')
      // The service turns away anything sent within three seconds; a saved draft can be that quick.
      if (to) await nap(Math.max(0, 3200 - took()))
      if (to) {
        const all = body(); put([...waiting().filter((x) => x.body.id !== all.id), { at: Date.now(), body: all }]); kept = waiting().some((x) => x.body.id === all.id)
        const slow = setTimeout(() => { result.textContent = F.again2 }, 4000)
        try { await deliver(JSON.stringify(all), 2) } catch (e) { if (e.final) { put(waiting().filter((x) => x.body.id !== all.id)); kept = false } throw e } finally { clearTimeout(slow) }
        put(waiting().filter((x) => x.body.id !== all.id))
      } else store('localStorage', (s) => s.setItem('fold-preview', JSON.stringify([...JSON.parse(s.getItem('fold-preview') ?? '[]'), body()])))
      thanks()
    } catch { result.textContent = kept ? F.later : F.fail; result.className = 'told bad'; $('#copy').hidden = false; send.parentElement.scrollIntoView({ block: 'end' }) }
    send.disabled = false
  })
}
