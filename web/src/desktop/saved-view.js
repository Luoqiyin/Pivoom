// Saved Messages ("收藏 / 稍后看") view.
import { button, el } from './dom.ts'
import { iconButton } from './icons.ts'
import { infoTip } from './tips.ts'
import { stripMarkdown } from './markdown.js'
import { timeText } from './view.js'
import { t } from '../i18n/index.ts'

/**
 * @param {{ store: import('./saved-store.ts').SavedStore, read: (input: { space_id: string, message_id: string }) => Promise<unknown>,
 *   spaceOf: (id?: string) => import('../../../shared/index.mts').Space | undefined, titleOf: (space: import('../../../shared/index.mts').Space | null | undefined) => string,
 *   openMessage: (spaceId: string, id: string, options?: object) => void, copyMessage: (text: string) => void,
 *   onRemove: (item: import('./saved-store.ts').SavedItem) => void, onChange: () => void }} options
 */
export function createSavedView({ store, read, spaceOf, titleOf, openMessage, copyMessage, onRemove, onChange }) {
  let query = ''
  let spaceId = ''
  // What the core says now: the words, or null when the message is no longer there to see.
  const words = new Map()
  const wordsOf = (item) => words.get(item.message_id)?.body || ''
  async function refresh() {
    const before = JSON.stringify([...words])
    await Promise.all(store.list().map(async (item) => {
      const result = await read({ space_id: item.space_id, message_id: item.message_id })
      if (result?.ok) words.set(item.message_id, { body: result.data.message.body || '' })
      else if (result?.error === 'not_found') words.set(item.message_id, null)
    }))
    if (JSON.stringify([...words]) !== before) onChange()
  }

  return {
    title: t('keep.saved.title'),
    get subtitle() { return store.count() ? t('keep.saved.count', { count:store.count() }) : t('keep.saved.subtitle') },
    keepText: true,
    refresh,
    opened() {
      refresh()
      if (spaceId && !store.list().some((item) => item.space_id === spaceId)) spaceId = ''
    },
    draw() {
      const all = store.list()
      if (!all.length) {
        return [el('div', { className: 'desk-block desk-saved-empty' },
          el('div', { className: 'desk-head-inline' }, el('p', {}, t('keep.saved.empty')), infoTip(t('keep.saved.empty_hint'), t('keep.saved.title'))))]
      }

      const spaces = []
      const seen = new Set()
      for (const item of all) {
        if (seen.has(item.space_id)) continue
        seen.add(item.space_id)
        const live = spaceOf(item.space_id)
        spaces.push({ id: item.space_id, title: live ? titleOf(live) : (item.space_title || t('keep.saved.original')) })
      }

      const filtered = store.filter({ query, spaceId }, wordsOf)
      const controls = el('div', { className: 'desk-saved-bar' },
        el('input', {
          type: 'search',
          className: 'desk-field desk-saved-search',
          value: query,
          placeholder: t('keep.saved.search'),
          'aria-label': t('keep.saved.search_label'),
          oninput: (event) => { query = event.target.value; onChange() },
        }),
        spaces.length > 1 ? el('div', { className: 'desk-qj__pills', role: 'group', 'aria-label': t('keep.saved.filter_label') },
          el('button', {
            type: 'button',
            className: 'desk-qj__pill' + (!spaceId ? ' is-on' : ''),
            'aria-pressed': String(!spaceId),
            onclick: () => { spaceId = ''; onChange() },
          }, t('keep.saved.all', { count:all.length })),
          ...spaces.map((sp) => el('button', {
            type: 'button',
            className: 'desk-qj__pill' + (spaceId === sp.id ? ' is-on' : ''),
            'aria-pressed': String(spaceId === sp.id),
            onclick: () => { spaceId = sp.id; onChange() },
          }, sp.title))) : null)

      const cards = filtered.length
        ? filtered.map((item) => {
          const live = spaceOf(item.space_id)
          const where = live ? titleOf(live) : (item.space_title || t('keep.saved.original'))
          const gone = words.get(item.message_id) === null
          const plain = stripMarkdown(wordsOf(item))
          return el('article', { className: 'desk-block desk-saved-card', data: { saved: item.message_id } },
            el('div', { className: 'desk-saved-card__head' },
              el('span', { className: 'desk-kind' }, where),
              el('strong', { className: 'desk-saved-card__author' }, item.author_name || t('keep.saved.member')),
              el('span', { className: 'desk-saved-card__time' }, timeText(item.created_at))),
            el('p', { className: 'desk-saved-card__body' }, gone ? t('keep.saved.gone') : plain || (words.has(item.message_id) ? t('keep.saved.no_text') : '…')),
            el('div', { className: 'desk-saved-card__acts' },
              gone ? null : iconButton('quote', t('keep.saved.jump'), () => openMessage(item.space_id, item.message_id, { fromSaved: true })),
              plain ? iconButton('copy', t('keep.saved.copy'), () => copyMessage(wordsOf(item))) : null,
              iconButton('star', t('keep.saved.unstar'), () => onRemove(item))))
        })
        : [el('p', { className: 'desk-note' }, t('keep.saved.no_results'))]

      return [controls, ...cards]
    },
  }
}
