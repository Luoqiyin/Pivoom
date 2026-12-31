// The trial page: starts the game when asked, listens for the end of a run, and takes feedback.
// Feedback goes to `data-to` on the form as JSON, in the shape the feedback service asks for. Without an address (the preview) it is kept in this browser only.
{
  const $ = (q) => document.querySelector(q), W = JSON.parse($('#words').textContent), F = W.feedback
  const stage = $('.stage'), gate = $('.gate'), start = $('#start'), told = $('#gate-told'), full = $('#full'), fell = $('.fell'), say = $('dialog.say'), form = $('.say form'), text = $('#say'), stuck = $('#stuck'), result = $('#result'), send = $('#send'), done = $('#done')
  const touch = matchMedia('(pointer: coarse)').matches, KEY = 'fold-draft', opened = { at: 0 }, nap = (ms) => new Promise((r) => setTimeout(r, ms))
  let frame = null, begun = null, run = { version: W.version }, asked = 0, active = null, ended = false, pending = null, pinned = false
  const store = (kind, fn) => { try { return fn(window[kind]) } catch { return null } }

  // ---- the game
  start.addEventListener('click', () => {
    if (frame) return
    // Between a page and a game opened from the disk no message gets through, so nothing could be reported.
    if (location.protocol === 'file:') { told.textContent = W.disk; return }
    active = null; ended = false; start.disabled = true; told.textContent = W.loading
    frame = document.createElement('iframe'); frame.title = W.h; frame.allow = 'autoplay; fullscreen; gamepad'; frame.addEventListener('load', () => { if (!say.open) frame?.contentWindow.focus() }, { once: true }); frame.src = stage.dataset.game
    const fail = setTimeout(() => { frame.remove(); frame = null; start.disabled = false; told.textContent = W.failed }, 25000)
    // An error page also counts as loaded, so the cover goes away only when the game itself speaks.
    begun = () => { clearTimeout(fail); begun = null; gate.remove(); stage.classList.add('on'); stage.querySelector(':scope > img')?.remove(); if (!say.open) frame.contentWindow.focus() }; stage.prepend(frame)
    if (touch) wide()
  })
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
  form.addEventListener('input', () => { result.textContent = ''; keep() }); left()
  const open = async () => { if (document.fullscreenElement) await document.exitFullscreen().catch(() => {}); fell.hidden = true; await snapshot(); if (say.open) return; shown(); form.hidden = false; done.hidden = true; opened.at = performance.now(); say.showModal(); text.focus() }
  for (const b of document.querySelectorAll('.write')) b.addEventListener('click', open)
  $('#fell-no').addEventListener('click', () => { fell.hidden = true; frame?.focus() })
  for (const b of say.querySelectorAll('.shut')) b.addEventListener('click', () => say.close())
  say.addEventListener('close', () => { if (!pinned && active) run = active; frame?.focus() })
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
    const body = () => ({ message: text.value.trim(), replay: form.again.value, stuck: stuck.value.trim(), website: form.website.value, elapsed_ms: took(), meta: { version: f.version, run_id: f.seed === undefined ? '' : String(f.seed), duration_ms: (f.seconds ?? 0) * 1000, device_type: !touch ? 'desktop' : Math.min(screen.width, screen.height) < 600 ? 'mobile' : 'tablet', browser: f.browser, screen: `${innerWidth}x${innerHeight}@${devicePixelRatio}`, lang: f.language } })
    send.disabled = true; result.textContent = F.sending
    try {
      const to = form.dataset.to, fake = new URLSearchParams(location.search).get('feedback')
      if (fake === 'fail') throw new Error('asked to fail')
      // The service turns away anything sent within three seconds; a saved draft can be that quick.
      if (to) await nap(Math.max(0, 3200 - took()))
      if (to) { const r = await fetch(to, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body()), signal: AbortSignal.timeout(15000) }); if (r.status !== 200 || (await r.json()).ok !== true) throw new Error(String(r.status)) } else store('localStorage', (s) => s.setItem('fold-preview', JSON.stringify([...JSON.parse(s.getItem('fold-preview') ?? '[]'), body()])))
      form.reset(); pinned = false; run = active || { version: W.version }; store('localStorage', (s) => s.removeItem(KEY)); left(); result.textContent = ''; form.hidden = true; done.hidden = false; $('#done button').focus()
    } catch { result.textContent = F.fail; result.className = 'told bad'; $('#copy').hidden = false; send.parentElement.scrollIntoView({ block: 'end' }) }
    send.disabled = false
  })
}
