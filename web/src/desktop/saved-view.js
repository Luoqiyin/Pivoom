// Saved Messages ("收藏 / 稍后看") view.
import { button, el } from './dom.js'
import { stripMarkdown } from './markdown.js'
import { timeText } from './view.js'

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
    title: '收藏',
    get subtitle() { return store.count() ? `已收藏 ${store.count()} 条消息` : '把重要结论或待办收在这里' },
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
          el('p', {}, '还没有收藏的消息。'),
          el('p', { className: 'desk-note' }, '在任意一条消息下方点「收藏」，或右键选「收藏这条」，就能把它收进这里，随时跳回原处。'))]
      }

      const spaces = []
      const seen = new Set()
      for (const item of all) {
        if (seen.has(item.space_id)) continue
        seen.add(item.space_id)
        const live = spaceOf(item.space_id)
        spaces.push({ id: item.space_id, title: live ? titleOf(live) : (item.space_title || '原对话') })
      }

      const filtered = store.filter({ query, spaceId }, wordsOf)
      const controls = el('div', { className: 'desk-saved-bar' },
        el('input', {
          type: 'search',
          className: 'desk-field desk-saved-search',
          value: query,
          placeholder: '在收藏里搜索…',
          'aria-label': '在收藏里搜索',
          oninput: (event) => { query = event.target.value; onChange() },
        }),
        spaces.length > 1 ? el('div', { className: 'desk-qj__pills', role: 'group', 'aria-label': '按空间筛选收藏' },
          el('button', {
            type: 'button',
            className: 'desk-qj__pill' + (!spaceId ? ' is-on' : ''),
            'aria-pressed': String(!spaceId),
            onclick: () => { spaceId = ''; onChange() },
          }, `全部 ${all.length}`),
          ...spaces.map((sp) => el('button', {
            type: 'button',
            className: 'desk-qj__pill' + (spaceId === sp.id ? ' is-on' : ''),
            'aria-pressed': String(spaceId === sp.id),
            onclick: () => { spaceId = sp.id; onChange() },
          }, sp.title))) : null)

      const cards = filtered.length
        ? filtered.map((item) => {
          const live = spaceOf(item.space_id)
          const where = live ? titleOf(live) : (item.space_title || '原对话')
          const gone = words.get(item.message_id) === null
          const plain = stripMarkdown(wordsOf(item))
          return el('article', { className: 'desk-block desk-saved-card', data: { saved: item.message_id } },
            el('div', { className: 'desk-saved-card__head' },
              el('span', { className: 'desk-kind' }, where),
              el('strong', { className: 'desk-saved-card__author' }, item.author_name || '成员'),
              el('span', { className: 'desk-saved-card__time' }, timeText(item.created_at))),
            el('p', { className: 'desk-saved-card__body' }, gone ? '这条已经撤回，或者现在看不到了。' : plain || (words.has(item.message_id) ? '（没有文字）' : '…')),
            el('div', { className: 'desk-saved-card__acts' },
              gone ? null : button('跳到原话', () => openMessage(item.space_id, item.message_id, { fromSaved: true }), 'btn-secondary'),
              plain ? button('复制', () => copyMessage(wordsOf(item)), 'desk-link') : null,
              button('取消收藏', () => onRemove(item), 'desk-link')))
        })
        : [el('p', { className: 'desk-note' }, '当前筛选下没有匹配的收藏。')]

      return [controls, ...cards]
    },
  }
}
