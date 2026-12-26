// Pivoom's own browser as the page sees it: tabs, a row of buttons, an address line, and a place the shell lays the web
// page over. It fills the window, or stands beside the chat. The web page itself is never part of this document.
import type { BrowserAct, BrowserState, BrowserTab, DesktopBridge } from '../../../shared/index.mts'
import { t } from '../i18n/index.ts'
import { el } from './dom.ts'
import { icon, iconButton, setIcon } from './icons.ts'
import { openMenu } from './menu.js'
import { browserLine, freePart, shownTab, tabHint, tabName, type Rect } from './browser-model.ts'

type Bridge = NonNullable<DesktopBridge['browser']>

const EMPTY: BrowserState = { tabs: [], shown: null, url: '', failed: null, can_back: false, can_forward: false, can_reopen: false, open_to_members: false, zoom: 100, found: null }
const KINDS = { page: 'globe', member: 'people', messages: 'bell' } as const

export function createBrowserView({ bridge, isBeside, setBeside, close }: { bridge: Bridge; isBeside(): boolean; setBeside(beside: boolean): void; close(): void }) {
  let state = EMPTY
  let sent = ''
  const act = (name: BrowserAct, tab?: string) => { void bridge.act(name, tab) }

  // ---- tabs ----
  type Row = { root: HTMLElement; main: HTMLElement; lead: HTMLElement; name: HTMLElement; count: HTMLElement; looks: string }
  const rows = new Map<string, Row>()
  const plus = iconButton('plus', t('web.tab_new'), () => { act('tab_new'); address.focus() }, 'desk-icon desk-browser__plus', { data: { key: 'web:new' } })
  const strip = el('div', { className: 'desk-browser__tabs', role: 'tablist', 'aria-label': t('web.tabs'),
    onwheel: (event: Event) => { const wheel = event as WheelEvent; if (!wheel.deltaX) strip.scrollLeft += wheel.deltaY },
    onkeydown: (event) => {
      const { key } = event as KeyboardEvent
      if (key !== 'ArrowLeft' && key !== 'ArrowRight') return
      const mains = [...strip.querySelectorAll<HTMLElement>('[role="tab"]')], at = mains.indexOf(document.activeElement as HTMLElement)
      if (at >= 0) { event.preventDefault(); mains[(at + (key === 'ArrowRight' ? 1 : -1) + mains.length) % mains.length]!.focus() }
    } }, plus)
  function rowOf(id: string): Row {
    const lead = el('span', { className: 'desk-browser__lead', 'aria-hidden': 'true' }), name = el('span', { className: 'desk-browser__name' }), count = el('span', { className: 'desk-badge hidden' })
    const main = el('button', { type: 'button', role: 'tab', className: 'desk-browser__main', data: { key: 'web:tab:' + id }, onclick: () => act('tab_show', id) }, lead, name, count)
    const root = el('div', { className: 'desk-browser__tab', onauxclick: (event: Event) => { if ((event as MouseEvent).button === 1) { event.preventDefault(); act('tab_close', id) } } },
      main, iconButton('close', t('web.tab_close'), () => act('tab_close', id), 'desk-icon desk-browser__shut'))
    return { root, main, lead, name, count, looks: '' }
  }
  function drawTabs() {
    for (const [id, row] of rows) if (!state.tabs.some((tab) => tab.id === id)) { row.root.remove(); rows.delete(id) }
    let before: Element | null = strip.firstElementChild
    for (const tab of state.tabs) {
      const row = rows.get(tab.id) ?? rowOf(tab.id)
      rows.set(tab.id, row)
      if (row.root !== before) strip.insertBefore(row.root, before)
      else before = row.root.nextElementSibling
      const looks = JSON.stringify([tab, tab.id === state.shown])
      if (looks !== row.looks) { row.looks = looks; drawTab(row, tab) }
    }
  }
  function drawTab(row: Row, tab: BrowserTab) {
    const shown = tab.id === state.shown
    row.root.className = ['desk-browser__tab', shown && 'is-shown', tab.busy && 'is-busy', tab.loading && 'is-loading', (tab.stop || tab.trouble) && 'is-waiting'].filter(Boolean).join(' ')
    row.main.setAttribute('aria-selected', String(shown))
    row.main.tabIndex = shown ? 0 : -1
    row.name.textContent = tabName(tab)
    row.main.title = tabHint(tab)
    row.main.setAttribute('aria-label', tabHint(tab))
    row.count.textContent = String(tab.news)
    row.count.classList.toggle('hidden', !tab.news)
    // Whose it is matters more than which site it is.
    row.lead.replaceChildren(tab.kind === 'page' && tab.icon ? el('img', { src: tab.icon, alt: '', width: 16, height: 16, draggable: false }) : icon(KINDS[tab.kind], 15))
    if (shown) requestAnimationFrame(() => row.root.scrollIntoView({ block: 'nearest', inline: 'nearest' }))
  }

  // ---- the row of buttons ----
  const address = el('input', { type: 'text', className: 'desk-field desk-browser__address', spellcheck: false, autocomplete: 'off', placeholder: t('web.address'), 'aria-label': t('web.address'), data: { key: 'web:address' },
    onfocus: () => address.select(),
    onblur: () => draw(),
    onkeydown: (event) => {
      const key = (event as KeyboardEvent)
      if (key.isComposing) return
      if (key.key === 'Enter' && address.value.trim()) { key.preventDefault(); const typed = address.value; address.blur(); void bridge.go(typed) }
      if (key.key === 'Escape') { key.stopPropagation(); address.value = state.url; address.blur() }
    } })
  const back = iconButton('chevronLeft', t('web.back'), () => act('back'), 'desk-icon', { data: { key: 'web:back' } })
  const forward = iconButton('chevronRight', t('web.forward'), () => act('forward'), 'desk-icon', { data: { key: 'web:forward' } })
  const loading = () => Boolean(shownTab(state)?.loading)
  const reload = iconButton('refresh', t('web.reload'), () => act(loading() ? 'stop' : 'reload'), 'desk-icon', { data: { key: 'web:reload' } })
  const members = iconButton('people', t('web.members_off'), () => act(state.open_to_members ? 'members_off' : 'members_on'), 'desk-icon desk-browser__members', { data: { key: 'web:members' } })
  const where = iconButton('beside', t('web.beside'), () => setBeside(!isBeside()), 'desk-icon', { data: { key: 'web:where' } })
  const more = iconButton('settings', t('web.more'), () => openMenu({ anchor: more, opener: more, x: undefined, y: undefined, items: [
    ...(state.url ? [
      { label: t('web.find'), action: () => seek() },
      { label: t('web.zoom_in'), action: () => act('zoom_in') },
      { label: t('web.zoom_out'), action: () => act('zoom_out') },
      ...(state.zoom === 100 ? [] : [{ label: t('web.zoom_none', { now: state.zoom }), action: () => act('zoom_none') }]),
    ] : []),
    ...(state.can_reopen ? [{ label: t('web.tab_again'), action: () => act('tab_again') }] : []),
    ...(state.url ? [{ label: t('web.outside'), action: () => act('open_outside') }] : []),
    { label: t('web.clear'), action: () => act('clear'), danger: true },
  ] } as unknown as Parameters<typeof openMenu>[0]), 'desk-icon', { data: { key: 'web:more' } })
  const shut = iconButton('close', t('web.close'), () => close(), 'desk-icon', { data: { key: 'web:close' } })

  // ---- looking for a word in the page ----
  const word: HTMLInputElement = el('input', { type: 'text', className: 'desk-field desk-browser__word', spellcheck: false, autocomplete: 'off', placeholder: t('web.find'), 'aria-label': t('web.find'), data: { key: 'web:word' },
    oninput: () => bridge.find(word.value),
    onkeydown: (event) => {
      const key = event as KeyboardEvent
      if (key.isComposing) return
      if (key.key === 'Enter') { key.preventDefault(); bridge.find(word.value, key.shiftKey) }
      if (key.key === 'Escape') { key.stopPropagation(); unseek() }
    } })
  const hits = el('span', { className: 'desk-browser__hits', role: 'status' })
  const finder = el('div', { className: 'desk-browser__find hidden' }, word, hits,
    iconButton('chevronLeft', t('web.find_before'), () => bridge.find(word.value, true), 'desk-icon'),
    iconButton('chevronRight', t('web.find_after'), () => bridge.find(word.value), 'desk-icon'),
    iconButton('close', t('web.find_end'), () => unseek(), 'desk-icon'))
  function seek() { if (!state.url) return; finder.classList.remove('hidden'); word.focus(); word.select(); if (word.value) bridge.find(word.value) }
  function unseek() { finder.classList.add('hidden'); bridge.find('') }

  const line = el('p', { className: 'desk-browser__line hidden', role: 'status' })
  const hint = el('p', { className: 'desk-note desk-browser__hint' }, t('web.empty'))
  const place = el('div', { className: 'desk-browser__place' }, el('span', { className: 'desk-browser__globe' }, icon('globe', 28)), hint)
  const pane = el('section', { className: 'desk-browser', 'aria-label': t('web.title'),
    // The same keys as in the web page, for when the row of buttons has the keyboard.
    onkeydown: (event) => {
      const key = event as KeyboardEvent, name = key.key.toLowerCase()
      if (!(key.ctrlKey || key.metaKey) || key.altKey || key.isComposing) return
      const does: Record<string, () => void> = { t: () => { if (key.shiftKey) act('tab_again'); else { act('tab_new'); address.focus() } }, w: () => act('tab_close'), l: () => address.focus(), f: seek, r: () => act('reload'), tab: () => act(key.shiftKey ? 'tab_before' : 'tab_after') }
      if (does[name]) { key.preventDefault(); key.stopPropagation(); does[name]() }
    } },
    strip, el('div', { className: 'desk-browser__bar' }, back, forward, reload, address, members, where, more, shut), finder, line, place)

  let last: string | null = null
  function draw() {
    drawTabs()
    if (last !== state.shown) { last = state.shown; finder.classList.add('hidden'); if (document.activeElement === address) { address.value = state.url; address.select() } }
    if (document.activeElement !== address && address.value !== state.url) address.value = state.url
    ;(back as HTMLButtonElement).disabled = !state.can_back
    ;(forward as HTMLButtonElement).disabled = !state.can_forward
    ;(reload as HTMLButtonElement).disabled = !state.url
    setIcon(reload, loading() ? 'close' : 'refresh', t(loading() ? 'web.stop' : 'web.reload'))
    setIcon(members, 'people', t(state.open_to_members ? 'web.members_on' : 'web.members_off'))
    members.setAttribute('aria-pressed', String(state.open_to_members))
    ;(members as HTMLButtonElement).disabled = !state.url
    setIcon(where, isBeside() ? 'whole' : 'beside', t(isBeside() ? 'web.whole' : 'web.beside'))
    hits.textContent = state.found && word.value ? (state.found.of ? `${state.found.at}/${state.found.of}` : t('web.find_none')) : ''
    const words = browserLine(state)
    line.classList.toggle('hidden', !words)
    line.classList.toggle('desk-browser__line--warn', Boolean(words?.warn))
    if (line.textContent !== (words?.text ?? '')) line.textContent = words?.text ?? ''
    place.classList.toggle('is-open', Boolean(state.url))
    follow()
  }

  // The web page lies above everything here, so it is taken away while a dialog, a menu or anything else is in its place.
  function follow() {
    let to: Rect | null = null
    if (pane.isConnected && state.url && !pane.closest('.hidden')) {
      const { left, top, width, height } = place.getBoundingClientRect()
      const covered = [[0.02, 0.02], [0.5, 0.02], [0.98, 0.02], [0.02, 0.5], [0.5, 0.5], [0.98, 0.5], [0.02, 0.98], [0.98, 0.98]].some(([x, y]) => {
        const at = document.elementFromPoint(left + width * x!, top + height * y!)
        return at !== null && !place.contains(at) && !at.closest('#toast')
      })
      const toast = document.getElementById('toast')
      to = freePart({ x: left, y: top, width, height }, covered, toast && !toast.classList.contains('hidden') ? toast.getBoundingClientRect() : null)
    }
    const now = JSON.stringify(to)
    if (now === sent) return
    sent = now
    bridge.place(to)
  }
  // While a side slides open or is dragged, the web page keeps up with every frame; otherwise a look now and then is enough.
  setInterval(follow, 120)
  const desk = document.getElementById('desk')
  const chase = () => { follow(); if (desk?.matches('.is-sliding, .is-resizing')) requestAnimationFrame(chase) }
  if (desk) new MutationObserver(chase).observe(desk, { attributes: true, attributeFilter: ['class'] })
  addEventListener('resize', follow)

  const take = (next: BrowserState | null) => { if (next) { state = next; draw() } }
  bridge.onState(take)
  bridge.onWant((what) => { if (what === 'find') seek(); else address.focus() })
  void bridge.state().then(take)
  draw()

  return {
    pane,
    draw,
    title: t('web.title'),
    /** Whether somebody or something there needs the user. */
    get waiting() { return state.tabs.some((tab) => tab.stop || tab.trouble) },
    get news() { return state.tabs.reduce((sum, tab) => sum + tab.news, 0) },
    /** From a link in the chat: in a tab of its own. */
    go: (url: string) => bridge.go(url, true),
  }
}
