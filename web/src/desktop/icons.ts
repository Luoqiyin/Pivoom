// AUTO-GENERATED from design/icons/ui/*.svg and design/icons/ui/manifest.json by tools/build-assets.mjs.
// Do not edit by hand; update the raw SVGs under design/icons/ui/ and run `node tools/build-assets.mjs`.
// The desktop's own icons, drawn for Pivoom: a 16-unit grid, 1.5 lines with round ends, one style throughout.
// A button that shows only an icon always says in words what it does, on hover and to a screen reader.
import { el, type Props } from './dom.ts'

const SHAPES = {
  monitor: '<rect x="2" y="2.5" width="12" height="8.5" rx="1.5"/><path d="M8 11v2.5M5.5 13.5h5"/>',
  terminal: '<rect x="2" y="2.5" width="12" height="11" rx="1.5"/><path d="M4.8 6.3l2 1.7-2 1.7M8.5 10.5h2.7"/>',
  grid: '<rect x="2.5" y="2.5" width="4.5" height="4.5" rx="1"/><rect x="9" y="2.5" width="4.5" height="4.5" rx="1"/><rect x="2.5" y="9" width="4.5" height="4.5" rx="1"/><rect x="9" y="9" width="4.5" height="4.5" rx="1"/>',
  person: '<circle cx="8" cy="5.3" r="2.7"/><path d="M2.8 13.5a5.2 5.2 0 0 1 10.4 0"/>',
  bell: '<path d="M4 11V7.3a4 4 0 0 1 8 0V11l1.2 1.4H2.8z"/><path d="M6.6 14a1.5 1.5 0 0 0 2.8 0"/>',
  keyboard: '<rect x="1.5" y="4" width="13" height="8.5" rx="1.5"/><path d="M4.2 6.9h.01M6.7 6.9h.01M9.3 6.9h.01M11.8 6.9h.01M5 9.8h6"/>',
  plug: '<path d="M5.7 2.5v3M10.3 2.5v3"/><path d="M3.5 5.5h9v1.8a4.5 4.5 0 0 1-9 0z"/><path d="M8 11.8v2"/>',
  people: '<circle cx="6" cy="5.5" r="2.4"/><path d="M1.8 13.2a4.2 4.2 0 0 1 8.4 0"/><path d="M10.4 3.2a2.4 2.4 0 0 1 0 4.6M12 9.5a4.2 4.2 0 0 1 2.2 3.7"/>',
  mic: '<rect x="5.8" y="2" width="4.4" height="7.5" rx="2.2"/><path d="M3.5 8a4.5 4.5 0 0 0 9 0M8 12.5V14"/>',
  shield: '<path d="M8 2l5 1.8v3.9c0 3-2.1 5.2-5 6.3-2.9-1.1-5-3.3-5-6.3V3.8z"/>',
  database: '<ellipse cx="8" cy="4" rx="5" ry="1.8"/><path d="M3 4v8c0 1 2.2 1.8 5 1.8s5-.8 5-1.8V4M3 8c0 1 2.2 1.8 5 1.8s5-.8 5-1.8"/>',
  chevronLeft: '<path d="M10 3.5 5.5 8l4.5 4.5"/>',
  chevronRight: '<path d="M6 3.5 10.5 8 6 12.5"/>',
  copy: '<rect x="5.5" y="5.5" width="8" height="8" rx="1.5"/><path d="M10.5 5.5V4A1.5 1.5 0 0 0 9 2.5H4A1.5 1.5 0 0 0 2.5 4v5A1.5 1.5 0 0 0 4 10.5h1.5"/>',
  reply: '<path d="M6.5 3.5 2.5 7.5l4 4"/><path d="M2.5 7.5h6a5 5 0 0 1 5 5v1"/>',
  interject: '<path d="M2.5 3.5h11M2.5 12.5h11"/><path d="M13.5 8h-8M8 5.7 5.5 8 8 10.3"/>',
  undo: '<path d="M3 4.8v3.6h3.6"/><path d="M3.3 8.2a5 5 0 0 1 9.5 2.4"/>',
  door: '<path d="M8.4 2.8H4.2a1 1 0 0 0-1 1v9.7h8.2V9.2"/><path d="M3.6 3l3.1 1.5v9"/><path d="M2 13.5h10.4"/><path d="M12.5 2.5v4M10.5 4.5h4"/>',
  enter: '<path d="M9.5 2.5h2.5A1.5 1.5 0 0 1 13.5 4v8a1.5 1.5 0 0 1-1.5 1.5H9.5"/><path d="M2.5 8h7.5M7 5l3 3-3 3"/>',
  basis: '<path d="M2.5 4h9M2.5 7.5h3.5M2.5 11h3"/><circle cx="10.3" cy="9.8" r="2.5"/><path d="M12.2 11.7l1.6 1.6"/>',
  quote: '<path d="M2.5 3.5h7.5M2.5 6.8h4.2"/><path d="M13 13 8.4 8.4M8.4 12V8.4H12"/>',
  stop: '<rect x="3.5" y="3.5" width="9" height="9" rx="2" fill="currentColor" stroke="none"/>',
  flag: '<path d="M3.5 3.5v9l6.2-4.5z"/><path d="M12.5 3.5v9"/>',
  pencil: '<path d="M10.5 2.5l3 3-8 8h-3v-3z"/><path d="M8.5 4.5l3 3"/>',
  check: '<path d="M3 8.5l3.2 3.2L13 4.8"/>',
  pause: '<path d="M5.5 3.5v9M10.5 3.5v9"/>',
  play: '<path d="M5 3.2v9.6l7.5-4.8z"/>',
  plus: '<path d="M8 3v10M3 8h10"/>',
  close: '<path d="M3.5 3.5l9 9M12.5 3.5l-9 9"/>',
  send: '<path d="M8 13.5v-11M3.5 7 8 2.5 12.5 7"/>',
  chat: '<path d="M4.5 11.5H4A1.5 1.5 0 0 1 2.5 10V4A1.5 1.5 0 0 1 4 2.5h8A1.5 1.5 0 0 1 13.5 4v6a1.5 1.5 0 0 1-1.5 1.5H7.5l-3 2.5z"/>',
  info: '<circle cx="8" cy="8" r="6"/><path d="M8 7.4v3.8"/><circle cx="8" cy="4.7" r=".85" fill="currentColor" stroke="none"/>',
  star: '<path d="M8 2.2l1.8 3.6 4 .6-2.9 2.8.7 4L8 11.3l-3.6 1.9.7-4-2.9-2.8 4-.6z" fill="currentColor" stroke="none"/>',
  starOutline: '<path d="M8 2.2l1.8 3.6 4 .6-2.9 2.8.7 4L8 11.3l-3.6 1.9.7-4-2.9-2.8 4-.6z"/>',
  inbox0: '<path d="M2.2 9.4h3.2l1 1.7h3.2l1-1.7h3.2"/><path d="M3.2 5A1.3 1.3 0 0 1 4.5 3.8h7A1.3 1.3 0 0 1 12.8 5l1 4.4v2.8a1.5 1.5 0 0 1-1.5 1.5H3.7a1.5 1.5 0 0 1-1.5-1.5V9.4z"/>',
  inbox1: '<path d="M2.2 9.4h3.2l1 1.7h3.2l1-1.7h3.2"/><path d="M2.2 9.4v2.8a1.5 1.5 0 0 0 1.5 1.5h8.6a1.5 1.5 0 0 0 1.5-1.5V9.4l-1-3h-1M4.2 6.4h-1l-1 3"/><path d="M4.2 9.4V4.8a1 1 0 0 1 1-1h5.6a1 1 0 0 1 1 1v4.6"/>',
  inbox2: '<path d="M2.2 9.4h3.2l1 1.7h3.2l1-1.7h3.2"/><path d="M2.2 9.4v2.8a1.5 1.5 0 0 0 1.5 1.5h8.6a1.5 1.5 0 0 0 1.5-1.5V9.4l-.9-2.6h-1.2M4.3 6.8H3.1l-.9 2.6"/><path d="M4.3 9.4V5.9a.9.9 0 0 1 .9-.9h5.6a.9.9 0 0 1 .9.9v3.5"/><path d="M5.4 2.7h5.2"/>',
  inbox3: '<path d="M2.2 9.4h3.2l1 1.7h3.2l1-1.7h3.2"/><path d="M2.2 9.4v2.8a1.5 1.5 0 0 0 1.5 1.5h8.6a1.5 1.5 0 0 0 1.5-1.5V9.4l-.8-2.3h-1.1M4.1 7.1H3l-.8 2.3"/><path d="M4.1 9.4V6.8a.8.8 0 0 1 .8-.8h6.2a.8.8 0 0 1 .8.8v2.6"/><path d="M5 3.9h6M6 1.8h4"/>',
  lobby: '<path d="M2 13.5V3.5a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v10"/><path d="M2.6 2.8l2.5 1.7v9M13.4 2.8l-2.5 1.7v9"/><path d="M1.5 13.5h13"/>',
  room: '<path d="M3.2 13.5V3.5a1 1 0 0 1 1-1h7.6a1 1 0 0 1 1 1v10"/><path d="M3.8 2.8l3.5 1.7v9"/><path d="M2.2 13.5h11.6"/>',
  roomPinned: '<path d="M3.2 13.5V3.5a1 1 0 0 1 1-1h7.6a1 1 0 0 1 1 1v10"/><path d="M3.2 2.5l4.4 2v9H3.2z" fill="currentColor" stroke="none"/><path d="M2.2 13.5h11.6"/>',
  pinTop: '<path d="M3.5 3.5h9M8 12.5V6.5M5.2 9.2 8 6.4l2.8 2.8"/>',
  workbench: '<rect x="2.5" y="2.5" width="11" height="11" rx="1.8"/><path d="M7.5 2.5v11M7.5 8h6"/>',
  memory: '<rect x="2.5" y="5" width="11" height="8.5" rx="1.5"/><path d="M4.8 2.7h6.4"/><path d="M5.5 8.2h5M5.5 10.7h3.2"/>',
  search: '<circle cx="7.2" cy="7.2" r="4.4"/><path d="M10.6 10.6 13.5 13.5"/>',
  settings: '<path d="M7.06 2.43 L8.94 2.43 L9.48 4.02 L10.71 4.73 L12.35 4.40 L13.30 6.03 L12.19 7.29 L12.19 8.71 L13.30 9.97 L12.35 11.60 L10.71 11.27 L9.48 11.98 L8.94 13.57 L7.06 13.57 L6.52 11.98 L5.29 11.27 L3.65 11.60 L2.70 9.97 L3.81 8.71 L3.81 7.29 L2.70 6.03 L3.65 4.40 L5.29 4.73 L6.52 4.02 Z"/><circle cx="8" cy="8" r="2"/>',
  sidebar: '<rect x="2" y="3" width="12" height="10" rx="1.5"/><path d="M6 3v10"/>',
  groupRooms: '<path d="M2 13.5V5.4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v8.1"/><path d="M2.6 5.6l2.9 1.3v6.6"/><path d="M1.4 13.5h9.2"/><path d="M6.4 4.4V3.3a1 1 0 0 1 1-1h5.3a1 1 0 0 1 1 1v8h-1.9"/>',
  groupPrivate: '<rect x="3.2" y="7" width="9.6" height="6.5" rx="1.6"/><path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2"/><circle cx="8" cy="10.2" r=".8" fill="currentColor" stroke="none"/>',
  groupMembers: '<circle cx="6" cy="5.2" r="2.2"/><path d="M2 13.5c0-2.6 1.7-3.9 4-3.9s4 1.3 4 3.9"/><path d="M10.4 3.8a1.9 1.9 0 0 1 0 3.3"/><path d="M11.1 9.9c1.6.3 2.7 1.5 2.9 3.6"/>',
  groupArchive: '<rect x="2" y="2.8" width="12" height="3" rx=".9"/><path d="M3.2 5.8v6.2a1.5 1.5 0 0 0 1.5 1.5h6.6a1.5 1.5 0 0 0 1.5-1.5V5.8"/><path d="M6.6 9.2h2.8"/>',
  refresh: '<path d="M13 8a5 5 0 1 1-1.4-3.5M13 2.8v2.7h-2.7"/>',
  pinChoice: '<path d="M4 2.5h8a1 1 0 0 1 1 1v10l-5-3-5 3v-10a1 1 0 0 1 1-1z"/>',
  key: '<circle cx="5.2" cy="8" r="2.7"/><path d="M7.9 8h5.8M11.6 8v2.2M13.7 8v1.7"/>',
  toDesktop: '<path d="M2.5 10.5V4a1.5 1.5 0 0 1 1.5-1.5h8A1.5 1.5 0 0 1 13.5 4v5.5A1.5 1.5 0 0 1 12 11H8.5M8 11v2.5M5.8 13.5h4.4"/><path d="M2.2 13.2 6.8 8.6M4 8.6h2.8v2.8"/>',
  folder: '<path d="M2 12V4.5a1 1 0 0 1 1-1h3l1.5 1.7H13a1 1 0 0 1 1 1V12a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1z"/>',
  importPack: '<path d="M8 2.5v7"/><path d="M5.5 7L8 9.5L10.5 7"/><path d="M3 10.5v2a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1v-2"/>',
  trash: '<path d="M3 4.5h10"/><path d="M6 4.5V3.2A.7.7 0 0 1 6.7 2.5h2.6a.7.7 0 0 1 .7.7v1.3"/><path d="M4.5 4.5l.6 8.1a1 1 0 0 0 1 .9h3.8a1 1 0 0 0 1-.9l.6-8.1"/>',
  globe: '<circle cx="8" cy="8" r="5.8"/><path d="M2.4 8h11.2M8 2.2c1.7 1.6 2.5 3.6 2.5 5.8S9.700 12.200 8 13.800C6.300 12.200 5.500 10.200 5.500 8S6.300 3.800 8 2.200z"/>',
  beside: '<rect x="2" y="3" width="12" height="10" rx="1.500"/><path d="M8.800 3v10"/><path d="M10.900 6h1M10.900 8.200h1"/>',
  whole: '<path d="M9.500 2.500h4v4M6.500 13.500h-4v-4M13.500 2.500 9.300 6.700M2.500 13.500l4.200-4.200"/>',
  target: '<circle cx="8" cy="8" r="5.8"/><circle cx="8" cy="8" r="2.6"/><circle cx="8" cy="8" r=".5" fill="currentColor"/>',
  tasks: '<path d="M2.4 4.4l1.1 1.1 1.9-2.2M2.4 11.1l1.1 1.1 1.9-2.2"/><path d="M8 4.5h5.5M8 11.2h5.5"/>',
  idea: '<path d="M6 11.3v-1a4.3 4.3 0 1 1 4 0v1z"/><path d="M6.5 13.6h3"/>',
  clock: '<circle cx="8" cy="8" r="5.8"/><path d="M8 4.7V8l2.3 1.5"/>',
  pulse: '<path d="M1.8 8.5h2.7l1.9-4.7 3 8.4 1.9-3.7h2.9"/>',
  more: '<circle cx="3.5" cy="8" r="1.1" fill="currentColor" stroke="none"/><circle cx="8" cy="8" r="1.1" fill="currentColor" stroke="none"/><circle cx="12.5" cy="8" r="1.1" fill="currentColor" stroke="none"/>',
} as const

export type IconName = keyof typeof SHAPES

export function icon(name: IconName, size = 16): SVGSVGElement {
  const box = document.createElement('template')
  box.innerHTML = `<svg viewBox="0 0 16 16" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${SHAPES[name]}</svg>`
  return box.content.firstChild as SVGSVGElement
}

/** A button that shows only an icon; label is what the hover and a screen reader say. */
export const iconButton = (name: IconName, label: string, onclick: ((event: MouseEvent) => void) | null | undefined, className = 'desk-icon', props: Props = {}) =>
  el('button', { type: 'button', className, onclick, title: label, 'aria-label': label, data: { key: label }, ...props }, icon(name))

/** Gives a button in the page's markup its icon, keeping its words for hover and screen readers. */
export function setIcon(node: HTMLElement, name: IconName, label = node.textContent?.trim() || '') {
  node.title = label
  node.setAttribute('aria-label', label)
  node.replaceChildren(icon(name))
}

/** What waits for the person: the tray fills with up to three papers; the exact count is in the badge beside it. */
export const inboxIconName = (count: number): IconName => count <= 0 ? 'inbox0' : count === 1 ? 'inbox1' : count === 2 ? 'inbox2' : 'inbox3'

export const ICON_NAMES = Object.keys(SHAPES) as IconName[]
