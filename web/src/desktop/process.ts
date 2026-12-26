// What a member says, thinks and does while at work. One line by default; opened, the words in the order they came, with the
// steps between them drawn together into one line that opens too, and each step opening to what it was given and brought back.
// Members who tell nothing of their steps still show that they are at work and for how long.
import type { DesktopBridge } from '../../../shared/bridge.mts'
import type { ProcessActivity, ProcessThought, ProcessView, StepDetail, TranslatorState } from '../../../shared/process.mts'
import { t } from '../i18n/index.ts'
import { el, type Child } from './dom.ts'
import { openLightbox } from './attach.js'
import { fileCode } from './files.ts'
import { icon, type IconName } from './icons.ts'
import { renderMarkdown } from './markdown.js'
import { at, foreign, gather, gatheredLines, gatheredText, spent, type Doing } from './process-text.ts'
import { shellPieces } from './shell-colors.ts'
import { translatorWas, wordsIn } from './translate.ts'

const FOLD = 12 // lines of a command, a change or an answer shown before the rest is asked for
const NEWEST = 40 // words and runs of steps shown at first; the earlier ones come on request

const KIND: Record<ProcessActivity['kind'], IconName> = { read: 'basis', write: 'pencil', search: 'search', run: 'terminal', other: 'play' }

type Core = DesktopBridge['core']
type Options = { core: Core; say: (text: string) => void; errorText: (error: unknown) => string; all: boolean; showAll: () => void; onRedraw: () => void }

// What the user opened stays open while the turn goes on and its row is drawn anew.
const openRuns = new Set<string>()
const openSteps = new Set<string>()
const details = new Map<string, { of: string; detail: StepDetail | null | undefined }>()
const scrolled = new Map<string, number>()
const whole = new Set<string>()
const count = (added = 0, removed = 0) => added || removed ? el('span', { className: 'desk-step__count' }, added ? el('span', { className: 'desk-count--in' }, '+' + added) : null, removed ? el('span', { className: 'desk-count--out' }, '−' + removed) : null) : null
const flip = (set: Set<string>, id: string) => { if (!set.delete(id)) set.add(id) }
const keep = <V>(map: Map<string, V>, id: string, value: V) => { map.delete(id); map.set(id, value); if (map.size > 300) map.delete(map.keys().next().value!) }

/** Beside the line that opens a turn: all it says, put into the user's language or back. */
export function processWhole(view: (ProcessView & { translator?: TranslatorState | null }) | null | undefined, tools: Pick<Options, 'core' | 'say' | 'errorText' | 'onRedraw'>) {
  if (!view) return null
  translatorWas(view.translator)
  return wordsIn(view, tools).whole(view.entries.some((entry) => entry.type !== 'activity' && foreign(entry.text)))
}

/** The words and steps of one turn. view: undefined while it is read, null when it could not be. */
export function processBody(view: (ProcessView & { translator?: TranslatorState | null }) | null | undefined, { core, say, errorText, all, showAll, onRedraw }: Options) {
  const box = (...inside: Child[]) => el('div', { className: 'desk-process' }, ...inside)
  if (!view) return box(el('span', { className: 'desk-step__state' }, view === null ? t('chat.process.unread') : t('chat.process.reading')))
  if (!view.entries.length) return box(el('span', { className: 'desk-step__state' }, t('chat.process.empty')))
  const here = { space_id: view.space_id, attempt_id: view.attempt_id }

  const pre = (key: string, className: string, ...inside: Child[]) => {
    const node = el('pre', { className: 'desk-step__pre ' + className, onscroll: () => keep(scrolled, key, node.scrollTop) }, ...inside)
    const was = scrolled.get(key)
    // Put back once the row stands on the page again.
    if (was) queueMicrotask(() => { node.scrollTop = was })
    return node
  }
  // Long ones show their beginning; the rest is one button away and stays open.
  const folded = (key: string, className: string, lines: number, draw: (most: number) => Child[]) => {
    const all = whole.has(key) || lines <= FOLD + 3
    return [pre(key, className, ...draw(all ? Infinity : FOLD)),
      lines <= FOLD + 3 ? null : el('button', { type: 'button', className: 'desk-step__fold', 'aria-expanded': String(all), data: { key: 'fold:' + key }, onclick: () => { flip(whole, key); onRedraw() } }, icon('chevronRight', 12), all ? t('chat.process.fold') : t('chat.process.whole', { count: lines }))]
  }
  const plain = (key: string, text: string) => { const lines = text.split('\n'); return folded(key, 'desk-step__pre--plain', lines.length, (most) => [lines.slice(0, most).join('\n')]) }
  const command = (key: string, text: string) => {
    const lines = text.split('\n')
    return folded(key, 'desk-step__pre--command', lines.length, (most) => shellPieces(lines.slice(0, most).join('\n')).map(([shade, piece]) => shade ? el('span', { className: 'desk-sh--' + shade }, piece) : piece))
  }
  const changed = (key: string, { path, diff }: NonNullable<StepDetail['changes']>[number], only: boolean) => {
    const lines = (diff ? diff.split('\n') : []).map((line) => {
      const place = /^@@ -\d+(?:,\d+)? \+(\d+)/.exec(line)
      return place ? ['at', t('chat.process.line', { n: Number(place[1]) })] as const : [line.startsWith('+') ? 'in' : line.startsWith('-') ? 'out' : '', line] as const
    })
    return [path && !only ? el('div', { className: 'desk-step__path' }, fileCode(path, { ...here, event_id: key.split('#')[0] })) : null,
      lines.length ? folded(key, 'desk-step__pre--diff', lines.length, (most) => lines.slice(0, most).map(([kind, line]) => el('span', { className: 'desk-diff' + (kind ? ' desk-diff--' + kind : '') }, line + '\n'))) : null].flat()
  }
  const detailBlock = (id: string, detail: StepDetail | null | undefined) => {
    if (detail === undefined) return el('div', { className: 'desk-step__detail' }, t('chat.process.reading'))
    if (!detail || !Object.keys(detail).length) return el('div', { className: 'desk-step__detail' }, t('chat.process.no_detail'))
    const part = (label: string, ...inside: Child[]) => el('div', { className: 'desk-step__part' }, el('span', { className: 'desk-step__label' }, label), ...inside)
    return el('div', { className: 'desk-step__detail' },
      detail.path ? el('div', { className: 'desk-step__path' }, fileCode(detail.path, { ...here, event_id: id })) : null,
      detail.command ? part(t('chat.process.part.command'), ...command(id + '#c', detail.command)) : null,
      detail.acts?.length ? el('ol', { className: 'desk-step__acts' }, detail.acts.map((line) => el('li', {}, line))) : detail.query ? part(t('chat.process.part.query'), ...plain(id + '#q', detail.query)) : null,
      detail.changes?.length ? part(t('chat.process.part.changes'), detail.changes.flatMap((one, i) => changed(id + '#' + i, one, one.path === detail.path))) : null,
      detail.output ? part(t('chat.process.part.output'), ...plain(id + '#o', detail.output)) : null,
      detail.pictures?.length ? el('div', { className: 'desk-step__pictures' }, detail.pictures.map(({ media, data }, i) => {
        const url = `data:${media};base64,${data}`, name = t('chat.process.picture', { n: i + 1 })
        return el('button', { type: 'button', title: name, 'aria-label': name, data: { key: `pic:${id}:${i}` }, onclick: (event: MouseEvent) => openLightbox({ url, name, opener: event.currentTarget as HTMLElement }) }, el('img', { src: url, alt: name }))
      })) : null)
  }
  const readDetail = async (entry: ProcessActivity | ProcessThought) => {
    const of = entry.type === 'activity' ? entry.status : entry.text, known = details.get(entry.event_id)
    if (known?.of === of) return
    keep(details, entry.event_id, { of, detail: known?.detail })
    const result = await core.readProcessStep({ ...here, event_id: entry.event_id })
    keep(details, entry.event_id, { of, detail: result.ok ? result.data.detail : known?.detail ?? null })
    onRedraw()
  }
  const toggleStep = (entry: ProcessActivity | ProcessThought) => { flip(openSteps, entry.event_id); onRedraw() }

  // Words in another language are put into the user's, and back.
  translatorWas(view.translator)
  const other = wordsIn(here, { core, say, errorText, onRedraw })
  const going = view.state === 'running' || view.state === 'waiting', newestId = view.entries.at(-1)!.event_id
  // Only what is drawn is translated, and what still grows only once it is whole.
  const settled = (id: string) => !going || id !== newestId
  const said = (id: string, text: string) => { other.want(id, foreign(text), settled(id)); return other.shown(id) }
  const words = (id: string, text: string) => {
    const mine = said(id, text)
    return renderMarkdown(mine ?? text, { id: id + (mine ? ':tr' : ''), el, icon, onRedraw, onFile: (name: string) => fileCode(name, { ...here, event_id: id }) })
  }

  const stepLine = (entry: Doing) => {
    const id = entry.event_id, open = openSteps.has(id)
    const thought = entry.type === 'thought'
    if (open && (thought || entry.detailed)) void readDetail(entry)
    const known = details.get(id)?.detail
    const inside = thought
      ? [icon('idea', 14), el('span', { className: 'desk-step__text' }, el('span', { className: 'desk-step__verb' }, t('chat.process.thought')), open ? '' : ' ' + (said(id, entry.text)?.replace(/\s+/g, ' ').slice(0, 160) ?? entry.text))]
      : [icon(KIND[entry.kind] ?? 'play', 14), el('span', { className: 'desk-step__text' }, entry.summary)]
    const took = thought ? 0 : at(entry.ended_at) - at(entry.started_at)
    const how = thought ? '' : { failed: t('chat.process.step_failed'), cancelled: t('chat.process.step_cut'), waiting: t('chat.process.step_waiting'), running: '', completed: '' }[entry.status]
    const marks = [thought ? null : count(entry.added, entry.removed), !thought && entry.pictures ? el('span', { className: 'desk-step__time' }, t('chat.process.pictures', { count: entry.pictures })) : null, how ? el('span', { className: 'desk-step__state' }, how) : null, took >= 1000 ? el('span', { className: 'desk-step__time' }, spent(took)) : null]
    const full = thought ? known?.text ?? entry.text : ''
    return el('li', { className: 'desk-step' + (thought ? ' desk-step--thought' : ` desk-step--${entry.status}`) },
      el('div', { className: 'desk-step__line' },
        thought || entry.detailed
          ? el('button', { type: 'button', className: 'desk-step__open', 'aria-expanded': String(open), data: { key: 'st:' + id }, onclick: () => toggleStep(entry) }, ...inside, ...marks, icon('chevronRight', 12))
          : [...inside, ...marks],
        open && thought ? other.one(id, foreign(entry.text), settled(id)) : null),
      open && thought ? el('div', { className: 'desk-step__detail desk-step__thought' }, words(id, full)) : null,
      open && !thought && entry.detailed ? detailBlock(id, known) : null)
  }

  const groups = gather(view.entries)
  const shown = all ? groups : groups.slice(-NEWEST)
  const rows = shown.map((group) => {
    if (!Array.isArray(group)) return el('div', { className: 'desk-process__words' }, words(group.event_id, group.text))
    if (group.length === 1) return el('ul', { className: 'desk-steps' }, stepLine(group[0]!))
    const id = view.attempt_id + ':' + group[0]!.event_id, open = openRuns.has(id)
    const newest = !open && going && group === groups.at(-1) ? group.at(-1)! : null
    return el('div', { className: 'desk-run' },
      el('button', { type: 'button', className: 'desk-process__toggle', 'aria-expanded': String(open), data: { key: 'run:' + id }, onclick: () => { flip(openRuns, id); onRedraw() } }, icon('chevronRight', 14), gatheredText(group), count(gatheredLines(group).added, gatheredLines(group).removed)),
      open ? el('ul', { className: 'desk-steps' }, group.map(stepLine)) : newest ? el('ul', { className: 'desk-steps' }, stepLine(newest)) : null)
  })
  const hidden = groups.length - shown.length
  return box(other.fetching(), hidden ? el('button', { type: 'button', className: 'desk-act', data: { key: 'pa:' + view.attempt_id }, onclick: showAll }, icon('chevronRight', 14), t('chat.process.earlier', { count: hidden })) : null, rows)
}
