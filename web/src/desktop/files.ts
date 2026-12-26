// Files members name in what they write: a click shows one beside the chat, and it can be shown in its folder.
import type { DesktopBridge, NamedFile, NamedFileAsk } from '../../../shared/bridge.mts'
import { t, tag } from '../i18n/index.ts'
import { el, type Child } from './dom.ts'
import { icon } from './icons.ts'
import { renderMarkdown } from './markdown.js'
import { copyText } from './markdown.js'
import { openMenu, shouldSkipContextMenu } from './menu.js'
import { fileName, rowsOf } from './file-names.ts'

type Page = { desktop: DesktopBridge; say: (text: string) => void; errorText: (error: unknown) => string; open: (id: string) => void; render: () => void }
let page: Page | null = null
export const useFiles = (given: Page) => { page = given }

type Shown = { ask: NamedFileAsk; file?: NamedFile; error?: unknown; raw?: boolean }
const shown = new Map<string, Shown>()
type Where = Omit<NamedFileAsk, 'name'>

const why = (error: unknown) => (error === 'not_found' ? t('chat.file.missing') : page?.errorText(error) ?? '')
async function inFolder(ask: NamedFileAsk) {
  const result = await page!.desktop.showNamedFile!(ask)
  if (!result.ok) page!.say(why(result.error))
}
async function read(id: string) {
  const one = shown.get(id)
  if (!one || !page) return
  const result = await page.desktop.core.readNamedFile(one.ask)
  if (result.ok) Object.assign(one, { file: result.data.file, error: undefined })
  else one.error = result.error
  page.render()
}
function open(ask: NamedFileAsk) {
  const id = [ask.message_id ?? ask.attempt_id, ask.event_id, ask.name].join('|')
  if (shown.size > 20) shown.delete(shown.keys().next().value!)
  shown.set(id, { ask })
  page!.open(id)
  void read(id)
}
async function copy(text: string) { page!.say(await copyText(text) ? t('chat.app.copied') : t('chat.app.copy_failed')) }

/** Inline code that names a file, or just the code when it does not. */
export function fileCode(name: string, where: Where): HTMLElement {
  if (!page?.desktop.showNamedFile || typeof page.desktop.core.readNamedFile !== 'function' || !fileName(name)) return el('code', { className: 'md-inline-code' }, name)
  const ask = { ...where, name }
  return el('code', {
    className: 'md-inline-code md-file', role: 'button', tabIndex: 0, title: t('chat.file.open'), data: { key: 'file:' + (where.event_id ?? where.message_id) + name },
    onclick: (event) => { event.stopPropagation(); open(ask) },
    onkeydown: (event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); open(ask) } },
    oncontextmenu: (event) => {
      if (shouldSkipContextMenu(event)) return
      event.preventDefault(); event.stopPropagation()
      openMenu({ x: event.clientX, y: event.clientY, opener: event.currentTarget, items: [
        { label: t('chat.file.open'), action: () => open(ask) },
        { label: t('chat.file.in_folder'), action: () => void inFolder(ask) },
        { label: t('chat.file.copy_name'), action: () => void copy(name) },
      ] })
    },
  }, name)
}

const sizeOf = (bytes: number) => bytes < 1024 ? bytes + ' B' : bytes < 1 << 20 ? (bytes / 1024).toFixed(1) + ' KB' : (bytes / (1 << 20)).toFixed(1) + ' MB'
const ROWS = 300
function lookAt(id: string, one: Shown, file: NamedFile): Child[] {
  const text = file.text ?? ''
  const kind = file.name.split('.').pop()!.toLowerCase()
  if (file.kind === 'image') return [el('img', { className: 'desk-file__image', src: `data:${file.media};base64,${file.image}`, alt: file.name })]
  if (file.kind !== 'text') return [el('p', { className: 'desk-note' }, t(file.kind === 'folder' ? 'chat.file.is_folder' : 'chat.file.no_look'))]
  const cut = file.truncated ? el('p', { className: 'desk-note' }, t('chat.file.cut')) : null
  if (!text.trim()) return [el('p', { className: 'desk-note' }, t('chat.file.empty'))]
  if (!one.raw && kind === 'md') return [el('div', { className: 'desk-file__text' }, renderMarkdown(text, { id: 'file:' + id, el, icon, onRedraw: page!.render })), cut]
  if (!one.raw && (kind === 'csv' || kind === 'tsv')) {
    const rows = rowsOf(text, kind === 'tsv' ? '\t' : ',', ROWS + 2), [head = [], ...rest] = rows
    return [el('div', { className: 'desk-file__table' }, el('table', { className: 'md-table' }, el('thead', {}, el('tr', {}, head.map((cell) => el('th', {}, cell)))),
      el('tbody', {}, rest.slice(0, ROWS).map((row) => el('tr', {}, row.map((cell) => el('td', {}, cell))))))),
    rest.length > ROWS || file.truncated ? el('p', { className: 'desk-note' }, t('chat.file.rows', { count: Math.min(ROWS, rest.length) })) : null]
  }
  return [el('pre', { className: 'desk-file__plain' }, text), cut]
}

/** The file beside the chat. */
export function filePanel(id: string): { title: string; nodes: Child[] } | null {
  const one = shown.get(id)
  if (!one) return null
  const { file, ask } = one
  const act = (name: 'folder' | 'copy' | 'refresh' | 'quote', label: string, run: () => unknown, pressed?: boolean) =>
    el('button', { type: 'button', className: 'desk-icon', title: label, 'aria-label': label, ...(pressed === undefined ? {} : { 'aria-pressed': String(pressed) }), data: { key: 'file-' + name }, onclick: () => void run() }, icon(name, 16))
  const pretty = file?.kind === 'text' && /\.(?:md|csv|tsv)$/i.test(file.name)
  const body = one.error !== undefined ? [el('p', { className: 'desk-note' }, why(one.error))] : !file ? [el('p', { className: 'desk-note' }, t('chat.file.reading'))] : lookAt(id, one, file)
  return { title: file?.name ?? ask.name.split(/[\\/]/).pop() ?? ask.name, nodes: [
    file ? el('div', { className: 'desk-file__head' },
      el('div', { className: 'desk-file__about' }, el('span', { className: 'desk-file__path', title: file.path }, file.path),
        el('span', { className: 'desk-note' }, [file.kind === 'folder' ? '' : sizeOf(file.size), new Date(file.modified).toLocaleString(tag(), { dateStyle: 'medium', timeStyle: 'short' })].filter(Boolean).join(' · '))),
      el('div', { className: 'desk-file__acts' },
        act('folder', t('chat.file.in_folder'), () => inFolder(ask)),
        act('copy', t('chat.file.copy_path'), () => copy(file.path)),
        pretty ? act('quote', t('chat.file.raw'), () => { one.raw = !one.raw; page!.render() }, Boolean(one.raw)) : null,
        act('refresh', t('chat.file.again'), () => read(id)))) : null,
    el('div', { className: 'desk-file' }, ...body),
  ] }
}
