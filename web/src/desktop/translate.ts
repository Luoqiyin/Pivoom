// Words in another language, put into the user's by a translator on this computer. It is fetched once, when the user asks
// for it. Asked for a whole turn, whatever it says in another language follows by itself; one piece can be put over, or back, on its own.
import type { DesktopBridge } from '../../../shared/bridge.mts'
import type { TranslatorState } from '../../../shared/process.mts'
import { t } from '../i18n/index.ts'
import { el } from './dom.ts'
import { icon } from './icons.ts'

type Core = DesktopBridge['core']
type Tools = { core: Core; say: (text: string) => void; errorText: (error: unknown) => string; onRedraw: () => void }
type Piece = { of: string; asking: boolean; text?: string; failed?: boolean; shown?: boolean } // shown: said for this piece alone

const turned = new Set<string>() // the turns that are shown in the user's language
let state: TranslatorState | null = null
let offered: string | null = null // the place that asked for the translator before it was there
let meant: (() => void) | null = null
let watching = false
let told = false
const pieces = new Map<string, Piece>()
const keep = (id: string, piece: Piece) => { pieces.delete(id); pieces.set(id, piece); if (pieces.size > 2000) pieces.delete(pieces.keys().next().value!) }

export const gigabytes = (bytes: number) => (bytes / 1e9).toFixed(1) + ' GB'
export const share = (now: TranslatorState) => Math.floor((now.got ?? 0) / now.bytes * 100)
/** What came with a view may be older than what is known here: it never takes the translator away again. */
export const translatorWas = (then: TranslatorState | null | undefined) => { if (then !== undefined && !watching && !state?.ready) state = then }
export const translatorIs = (now: TranslatorState | null) => { state = now }

function turn(attempt: string, on: boolean) {
  if (on) turned.add(attempt); else turned.delete(attempt)
  told = false
  // The whole counts from here on, also for what was put over on its own.
  for (const [id, piece] of pieces) if (piece.of === attempt) { if (piece.failed) pieces.delete(id); else delete piece.shown }
}
/** Fetches it and tells how far it is; what the user was after is done once it is there. */
export async function fetchTranslator({ core, say, errorText, onRedraw }: Tools) {
  if (watching) return
  watching = true
  let result = await core.installTranslator({})
  for (;;) {
    if (!result.ok) { say(errorText(result.error)); break }
    state = result.data.translator
    onRedraw()
    if (!state || state.ready || state.failed || state.got === null) break
    await new Promise((resolve) => setTimeout(resolve, 700))
    result = await core.translator({})
  }
  watching = false
  if (state?.ready) { offered = null; meant?.(); meant = null }
  onRedraw()
}

const globe = (key: string, on: boolean, busy: boolean, onclick: () => void) => {
  const label = busy ? t('chat.process.translating') : on ? t('chat.process.original') : t('chat.process.translate')
  return el('button', { type: 'button', className: 'desk-icon desk-step__translate' + (busy ? ' is-busy' : ''), title: label, 'aria-label': label, 'aria-pressed': String(on), 'aria-busy': String(busy), data: { key }, onclick }, icon('globe', 14))
}

export type Words = {
  shown: (id: string) => string | null
  /** Something of this turn is drawn: it is put over if the turn is. */
  want: (id: string, foreign: boolean, settled: boolean) => void
  one: (id: string, foreign: boolean, settled: boolean) => HTMLElement | null
  whole: (any: boolean) => HTMLElement | null
  /** The translator is not here yet: what it takes, and how far it is. */
  fetching: () => HTMLElement | null
}
export function wordsIn(here: { space_id: string; attempt_id: string }, tools: Tools): Words {
  const { core, say, errorText, onRedraw } = tools
  const of = here.attempt_id
  const run = async (id: string, alone: boolean) => {
    pieces.set(id, { of, asking: true, ...(alone ? { shown: true } : {}) })
    if (alone) onRedraw()
    const result = await core.translateProcess({ ...here, event_id: id })
    if (!result.ok && result.error === 'translator_missing' && state) state = { ...state, ready: false }
    if (result.ok) keep(id, { ...pieces.get(id), of, asking: false, text: result.data.text })
    else {
      keep(id, { of, asking: false, failed: true })
      // For a whole turn it is said once, not for every piece.
      if (alone || !told) say(errorText(result.error))
      if (!alone) told = true
    }
    onRedraw()
  }
  const first = (then: () => void) => { if (state?.ready) return then(); offered = of; meant = then; onRedraw() }
  const shown = (id: string) => { const piece = pieces.get(id); return piece?.text && (piece.shown ?? turned.has(of)) ? piece.text : null }
  return {
    shown,
    want(id, foreign, settled) { if (turned.has(of) && state?.ready && foreign && settled && !pieces.has(id)) void run(id, false) },
    one(id, foreign, settled) {
      if (!state || !foreign || !settled) return null
      return globe('tr:' + id, Boolean(shown(id)), Boolean(pieces.get(id)?.asking), () => {
        const now = pieces.get(id)
        if (now?.asking) return
        if (now?.text) { keep(id, { ...now, shown: !shown(id) }); return onRedraw() }
        first(() => void run(id, true))
      })
    },
    whole(any) {
      if (!state || !any) return null
      const on = turned.has(of) && state.ready
      const busy = on && [...pieces.values()].some((piece) => piece.asking && piece.of === of)
      return globe('tr-all:' + of, on, busy, () => { if (on) { turn(of, false); onRedraw() } else first(() => { turn(of, true); onRedraw() }) })
    },
    fetching() {
      if (!state || state.ready || offered !== of && state.got === null) return null
      return el('div', { className: 'desk-process__bar' }, state.got !== null
        ? el('span', { className: 'desk-step__state', role: 'status' }, t('chat.process.translator_coming', { percent: share(state) }))
        : [el('span', { className: 'desk-step__state' }, t(state.failed ? 'chat.process.translator_cut' : 'chat.process.translator_first', { size: gigabytes(state.bytes) })),
            el('button', { type: 'button', className: 'desk-act', data: { key: 'tr-get:' + of }, onclick: () => void fetchTranslator(tools) }, t(state.failed ? 'chat.process.translator_again' : 'chat.process.translator_get'))])
    },
  }
}
