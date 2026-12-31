// Shared by every page of the game's site: footage plays while it is on the screen and can be stopped; pictures enlarge.
{
  const calm = matchMedia('(prefers-reduced-motion: reduce)'), all = (q) => [...document.querySelectorAll(q)]
  // Opened straight from the disk there is no server to find index.html.
  if (location.protocol === 'file:') for (const a of all('a[href]')) { const h = a.getAttribute('href'), [path, mark] = h.split('#'); if (!/^\w+:/.test(h) && path.endsWith('/')) a.setAttribute('href', `${path}index.html${mark ? `#${mark}` : ''}`) }
  // On a phone's own line, a very slow one or with data saving on, the film waits to be asked for; not every browser tells.
  const line = navigator.connection, dear = matchMedia('(pointer: coarse)').matches && Boolean(line && (line.saveData || line.type === 'cellular' || /2g/.test(line.effectiveType ?? '')))
  for (const video of all('video[data-src]')) {
    const button = video.closest('figure').querySelector('.hold'); let held = calm.matches || dear, seen = false
    const show = () => { button.textContent = held ? button.dataset.go : button.dataset.stop; button.hidden = false; if (!held && seen) { if (!video.src) video.src = matchMedia('(max-width: 700px), (max-height: 500px)').matches ? video.dataset.phone : matchMedia('(max-width: 860px)').matches ? video.dataset.small : video.dataset.src; video.play().catch(() => {}) } else video.pause() }
    button.addEventListener('click', () => { held = !held; if (!held) seen = true; show() })
    calm.addEventListener('change', () => { held = calm.matches || dear; show() })
    new IntersectionObserver((all) => { seen = all.at(-1).isIntersecting; show() }, { threshold: 0.25 }).observe(video); show()
  }
  // What would spoil a first run is not in the page: it is asked for here, and only after a fall in this browser.
  const later = document.querySelector('.later')
  if (later) {
    const open = later.querySelector('button'), told = later.querySelector('[role=status]'), words = later.dataset, put = (tag, text, more) => Object.assign(document.createElement(tag), { textContent: text, ...more })
    const allow = () => { open.hidden = false; told.textContent = '' }
    try { if (localStorage.getItem('fold-played')) allow() } catch { /* then only after a fall on this page */ }
    addEventListener('fold-played', allow)
    open.addEventListener('click', async () => {
      open.disabled = true; told.textContent = words.loading
      try {
        const r = await fetch(words.from); if (!r.ok) throw new Error(String(r.status)); const all = await r.json(), box = later.querySelector('.box')
        const films = put('div', '', { className: 'stills' }); for (const [name, alt, w, h] of all.pics) { const f = document.createElement('figure'); f.append(put('img', '', { src: words.media + name + '.webp', alt, width: w, height: h, loading: 'lazy' }), put('figcaption', alt)); films.append(f) }
        const list = put('dl', ''); for (const [v, lines] of all.notes) { const dd = document.createElement('dd'), ul = document.createElement('ul'); ul.append(...lines.map((t) => put('li', t))); dd.append(ul); list.append(put('dt', v), dd) }
        box.append(films, list, put('p', all.note, { className: 'soft small' })); told.textContent = ''; open.remove(); box.hidden = false; box.focus({ preventScroll: true })
      } catch { told.textContent = words.failed; open.disabled = false }
    })
  }
  const view = document.querySelector('dialog.view')
  if (view) {
    for (const b of all('.big')) b.addEventListener('click', () => { const from = b.querySelector('img'), to = view.querySelector('img'); to.src = from.src; to.alt = from.alt; view.querySelector('p').textContent = from.alt; view.showModal() })
    view.addEventListener('click', (e) => { if (e.target === view || e.target.closest('button')) view.close() })
  }
}
