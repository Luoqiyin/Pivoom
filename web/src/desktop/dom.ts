// Small DOM helpers. Text always goes in as text nodes, never as markup.
import type { MemberEntry } from '../../../shared/index.mts'
import { reattach } from './motion.ts'
import { hueOf, lettersOf, resolvePreset } from './looks.ts'

/** The ids looked up are in desktop.html, or drawn before they are looked up: the page counts on finding them. */
export const $ = <T extends HTMLElement = HTMLElement>(id: string): T => document.getElementById(id) as T

/** What a child may be: nothing (left out), a node, text, or a list of these. */
export type Child = Node | string | null | undefined | false | Child[]

type Handler<E extends Event> = ((event: E) => unknown) | null | undefined

/** Properties of an element, event listeners (on…), data-* values (data) or attributes. */
export type Props = {
  data?: Record<string, string | undefined>
  onclick?: Handler<MouseEvent>; ondblclick?: Handler<MouseEvent>; oncontextmenu?: Handler<MouseEvent>
  onmousedown?: Handler<MouseEvent>; onmousemove?: Handler<MouseEvent>
  oninput?: Handler<Event>; onsubmit?: Handler<SubmitEvent>; onkeydown?: Handler<KeyboardEvent>
  [key: string]: unknown
}

export function el<K extends keyof HTMLElementTagNameMap>(tag: K, props: Props = {}, ...children: Child[]): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  for (const [key, value] of Object.entries(props)) {
    if (value == null) continue
    if (key.startsWith('on')) node.addEventListener(key.slice(2), value as EventListener)
    else if (key === 'data') Object.assign(node.dataset, value)
    else if (key in node && key !== 'role' && key !== 'style' && key !== 'list') (node as unknown as Record<string, unknown>)[key] = value
    else node.setAttribute(key, String(value))
  }
  node.append(...(children.flat() as (Node | string | null | undefined | false)[]).filter((child): child is Node | string => child != null && child !== false))
  return node
}

export const button = (label: string, onclick: ((event: MouseEvent) => void) | null | undefined, className = 'btn-secondary', { lead, ...props }: Props & { lead?: Node } = {}) =>
  el('button', { type: 'button', className, onclick, data: { key: label }, ...props }, lead, label)

type Typing = HTMLInputElement | HTMLTextAreaElement
const typing = (node: Element): node is Typing => node.matches('textarea, input:not([type=radio]):not([type=checkbox])')

// Replaces a region's contents and keeps the keyboard where it was. A region someone is typing in is left alone,
// unless its fields keep their own text (keepText), in which case the cursor is put back.
export function swap(region: HTMLElement, nodes: Child[], { keepText = false } = {}) {
  const active = region.contains(document.activeElement) ? document.activeElement as HTMLElement | null : null
  if (active && active !== region && typing(active) && !keepText) return
  const key = active?.dataset.key
  const same = () => [...region.querySelectorAll<HTMLElement>('[data-key]')].filter((node) => node.dataset.key === key)
  const index = key && active ? same().indexOf(active) : -1
  // Drawn anew under a mouse click, a button must not suddenly wear the ring meant for the keyboard.
  const focusVisible = Boolean(active?.matches(':focus-visible'))
  const selection = index >= 0 && active && typing(active) && [active.selectionStart, active.selectionEnd] as const
  region.replaceChildren(...(nodes.flat() as (Node | string | null | undefined | false)[]).filter((node): node is Node | string => Boolean(node)))
  reattach(region)
  if (index < 0) return
  const node = same()[index]
  node?.focus({ preventScroll: true, focusVisible } as FocusOptions)
  if (node && selection && typing(node)) node.setSelectionRange(selection[0], selection[1])
}

// Words the user has marked stay marked although their row is drawn anew. Rows are known by data-motion.
export function keepMarked(region: HTMLElement, draw: () => void) {
  const marked = getSelection()
  const rows = () => [...region.children] as HTMLElement[]
  const spot = (node: Node | null, offset: number) => {
    const row = node && rows().find((each) => each.contains(node))
    if (!node || !row?.dataset.motion) return null
    const range = document.createRange()
    range.setStart(row, 0)
    range.setEnd(node, offset)
    return { key: row.dataset.motion, at: range.toString().length }
  }
  const ends = marked && !marked.isCollapsed && [spot(marked.anchorNode, marked.anchorOffset), spot(marked.focusNode, marked.focusOffset)]
  draw()
  if (!marked || !ends || !ends[0] || !ends[1]) return
  const places = [ends[0], ends[1]].map(({ key, at }) => {
    const row = rows().find((each) => each.dataset.motion === key)
    const texts = row && document.createTreeWalker(row, NodeFilter.SHOW_TEXT)
    let left = at
    while (texts?.nextNode()) {
      const text = texts.currentNode as Text
      if (left <= text.length) return [text, left] as const
      left -= text.length
    }
    return null
  })
  if (places[0] && places[1]) marked.setBaseAndExtent(places[0][0], places[0][1], places[1][0], places[1][1])
}

export const hue = (id: string) => [...id].reduce((sum, char) => (sum * 31 + char.charCodeAt(0)) % 360, 7)
/** The member's picture as the user chose it, or the first letter of the name on a colour from the id. It is only a
 * picture: the name stays beside it wherever a member must be told apart, and state is never shown by it. */
export const avatar = (member: Pick<MemberEntry, 'member_id' | 'display_name'> & { look?: MemberEntry['look'] }) => {
  const look = member.look
  const preset = look?.kind === 'preset' ? resolvePreset(look.id) : undefined
  if (preset?.hue !== undefined && preset.svg) {
    const node = el('span', { className: 'desk-avatar desk-avatar--glyph', 'aria-hidden': 'true' })
    const box = document.createElement('template')
    box.innerHTML = preset.svg
    node.append(box.content)
    node.style.setProperty('--hue', String(hueOf(look)))
    return node
  }
  if (look?.kind === 'image' || preset) {
    const node = el('span', { className: 'desk-avatar desk-avatar--picture', 'aria-hidden': 'true' })
    // A picture that cannot be read shows the letters instead.
    const imgSrc = look?.kind === 'image' ? look.src : preset?.img
    if (imgSrc) node.append(el('img', { src: imgSrc, alt: '', draggable: false, decoding: 'async', onerror: () => node.replaceWith(avatar({ member_id: member.member_id, display_name: member.display_name })) }))
    else if (preset?.svg) { const box = document.createElement('template'); box.innerHTML = preset.svg; node.append(box.content) }
    return node
  }
  const letters = lettersOf(look, member.display_name)
  const node = el('span', { className: 'desk-avatar' + ([...letters].length > 1 ? ' desk-avatar--two' : ''), 'aria-hidden': 'true' }, letters)
  node.style.setProperty('--hue', String(look?.kind === 'text' ? look.hue : hue(member.member_id)))
  return node
}
