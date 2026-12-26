// Safe, lightweight Markdown parser and DOM renderer for desktop chat bubbles.
// Builds exclusively with el() text nodes (never innerHTML). Caches parsed ASTs by text and
// keeps code/table expansion & horizontal scroll positions intact across renderStream() redraws.
import { t } from '../i18n/index.ts'

const SAFE_URL = /^(https?:|mailto:)/i
const WORD_CHAR = /[A-Za-z0-9_]/
const MAX_CACHE = 500
const CODE_COLLAPSE_AT = 18
const CODE_PREVIEW_LINES = 14
const TABLE_COLLAPSE_AT = 10
const TABLE_PREVIEW_ROWS = 8

const astCache = new Map()
const expanded = new Set()
const scrollPos = new Map()

export function safeUrl(raw) {
  const s = String(raw || '').trim()
  if (!SAFE_URL.test(s)) return null
  if (/[\s<>"'`]/.test(s)) return null
  return s
}

function splitCells(line) {
  let s = line.trim()
  if (s.startsWith('|')) s = s.slice(1)
  if (s.endsWith('|')) s = s.slice(0, -1)
  return s.split('|').map((c) => c.trim())
}

const isTableSep = (line) => {
  const s = line.trim()
  if (!s.includes('|') && !s.includes('-')) return false
  const cells = splitCells(s)
  return cells.length >= 2 && cells.every((c) => /^:?-+:?$/.test(c))
}

export function parseInline(text) {
  const nodes = []
  let i = 0
  const n = text.length
  const pushText = (s) => {
    if (!s) return
    const prev = nodes[nodes.length - 1]
    if (prev && prev.type === 'text') prev.value += s
    else nodes.push({ type: 'text', value: s })
  }

  while (i < n) {
    const ch = text[i]

    // 1. Inline code: `...` (only when closed on same line)
    if (ch === '`') {
      const end = text.indexOf('`', i + 1)
      if (end > i + 1) {
        nodes.push({ type: 'code', value: text.slice(i + 1, end) })
        i = end + 1
        continue
      }
      pushText('`')
      i += 1
      continue
    }

    // 2. Image syntax: ![alt](url) -> never render <img>, downgrade to safe text/link
    if (ch === '!' && text[i + 1] === '[') {
      const mid = text.indexOf('](', i + 2)
      const close = mid > 0 ? text.indexOf(')', mid + 2) : -1
      if (mid > 0 && close > mid + 2) {
        const alt = text.slice(i + 2, mid).trim()
        const url = safeUrl(text.slice(mid + 2, close))
        nodes.push({ type: 'image', alt, url })
        i = close + 1
        continue
      }
      pushText('!')
      i += 1
      continue
    }

    // 3. Markdown link: [label](url)
    if (ch === '[') {
      const mid = text.indexOf('](', i + 1)
      const close = mid > 0 ? text.indexOf(')', mid + 2) : -1
      if (mid > i + 1 && close > mid + 2) {
        const label = text.slice(i + 1, mid)
        const url = safeUrl(text.slice(mid + 2, close))
        if (url) {
          nodes.push({ type: 'link', url, children: parseInline(label) })
          i = close + 1
          continue
        }
      }
      pushText('[')
      i += 1
      continue
    }

    // 4. Bare URL: https://... http://... mailto:...
    if (ch === 'h' || ch === 'H' || ch === 'm' || ch === 'M') {
      const slice = text.slice(i)
      const m = slice.match(/^(?:https?:\/\/[^\s<>"'）)】，。；！？]+|mailto:[^\s<>"'）)】，。；！？]+)/i)
      if (m) {
        let raw = m[0]
        while (/[.,;:!?)]$/.test(raw)) {
          if (raw.endsWith(')') && (raw.match(/\(/g) || []).length >= (raw.match(/\)/g) || []).length) break
          raw = raw.slice(0, -1)
        }
        const url = safeUrl(raw)
        if (url) {
          nodes.push({ type: 'link', url, children: [{ type: 'text', value: raw }] })
          i += raw.length
          continue
        }
      }
    }

    // 5. Bold: **...**
    if (ch === '*' && text[i + 1] === '*') {
      const end = text.indexOf('**', i + 2)
      if (end > i + 2 && text[i + 2] !== ' ') {
        nodes.push({ type: 'bold', children: parseInline(text.slice(i + 2, end)) })
        i = end + 2
        continue
      }
      pushText('**')
      i += 2
      continue
    }

    // 6. Strikethrough: ~~...~~
    if (ch === '~' && text[i + 1] === '~') {
      const end = text.indexOf('~~', i + 2)
      if (end > i + 2) {
        nodes.push({ type: 'strike', children: parseInline(text.slice(i + 2, end)) })
        i = end + 2
        continue
      }
      pushText('~~')
      i += 2
      continue
    }

    // 7. Italic: *...*, but not the signs in 3*4*5
    if (ch === '*' && text[i + 1] !== '*') {
      const end = text.indexOf('*', i + 1)
      const inWord = WORD_CHAR.test(text[i - 1] || '') && WORD_CHAR.test(text[end + 1] || '')
      if (end > i + 1 && text[i + 1] !== ' ' && text[end - 1] !== ' ' && !inWord) {
        nodes.push({ type: 'italic', children: parseInline(text.slice(i + 1, end)) })
        i = end + 1
        continue
      }
      pushText('*')
      i += 1
      continue
    }

    // 8. Italic: _..._ (must NOT be flanked by word/alphanumeric chars like a_b_c)
    if (ch === '_') {
      const prev = i > 0 ? text[i - 1] : ''
      if (!WORD_CHAR.test(prev)) {
        let end = text.indexOf('_', i + 1)
        while (end > i + 1) {
          const next = end + 1 < n ? text[end + 1] : ''
          if (!WORD_CHAR.test(next) && text[i + 1] !== ' ' && text[end - 1] !== ' ') {
            nodes.push({ type: 'italic', children: parseInline(text.slice(i + 1, end)) })
            i = end + 1
            break
          }
          end = text.indexOf('_', end + 1)
        }
        if (end > i + 1) continue
      }
      pushText('_')
      i += 1
      continue
    }

    pushText(ch)
    i += 1
  }

  return nodes
}

const LIST_ITEM = /^(\s*)(?:([-*+])|(\d{1,4})[.)])\s+(.*)$/

function parseLines(lines) {
  const blocks = []
  let i = 0
  const n = lines.length

  const isBlockStart = (idx) => {
    const l = lines[idx]
    if (!l || !l.trim()) return true
    if (/^\s*```/.test(l)) return true
    if (/^#{1,4}\s+/.test(l)) return true
    if (/^\s*(?:---+|\*\*\*+|___+)\s*$/.test(l)) return true
    if (/^\s*>\s?/.test(l)) return true
    if (LIST_ITEM.test(l)) return true
    if (idx + 1 < n && l.includes('|') && isTableSep(lines[idx + 1])) return true
    return false
  }

  while (i < n) {
    const line = lines[i]
    if (!line.trim()) { i += 1; continue }

    // 1. Fenced code block (only if closing ``` exists; never swallow text if unclosed)
    const fence = line.match(/^\s*```\s*([^\s`]*)[^`]*$/)
    if (fence) {
      let end = -1
      for (let j = i + 1; j < n; j++) {
        if (/^\s*```\s*$/.test(lines[j])) { end = j; break }
      }
      if (end > i) {
        blocks.push({ type: 'codeblock', lang: fence[1] || '', code: lines.slice(i + 1, end).join('\n') })
        i = end + 1
        continue
      }
    }

    // 2. Heading #..####
    const head = line.match(/^(#{1,4})\s+(.+?)\s*#*\s*$/)
    if (head) {
      blocks.push({ type: 'heading', level: head[1].length, children: parseInline(head[2]) })
      i += 1
      continue
    }

    // 3. Horizontal rule
    if (/^\s*(?:---+|\*\*\*+|___+)\s*$/.test(line)) {
      blocks.push({ type: 'hr' })
      i += 1
      continue
    }

    // 4. Table
    if (i + 1 < n && line.includes('|') && isTableSep(lines[i + 1])) {
      const headers = splitCells(line).map(parseInline)
      const rows = []
      i += 2
      while (i < n && lines[i].trim() && lines[i].includes('|')) {
        rows.push(splitCells(lines[i]).map(parseInline))
        i += 1
      }
      blocks.push({ type: 'table', headers, rows })
      continue
    }

    // 5. Blockquote
    if (/^\s*>\s?/.test(line)) {
      const inner = []
      while (i < n && /^\s*>\s?/.test(lines[i])) {
        inner.push(lines[i].replace(/^\s*>\s?/, ''))
        i += 1
      }
      blocks.push({ type: 'quote', blocks: parseLines(inner) })
      continue
    }

    // 6. Lists: one list as long as items follow, whatever their signs. Every number is shown as it was written.
    if (LIST_ITEM.test(line)) {
      const items = []
      const indents = []
      while (i < n) {
        const found = lines[i].replace(/\t/g, '    ').match(LIST_ITEM)
        if (!found) {
          const next = lines[i].trim() ? -1 : lines.findIndex((each, at) => at > i && each.trim())
          if (next > 0 && LIST_ITEM.test(lines[next])) { i = next; continue }
          break
        }
        const indent = found[1].length
        while (indents.length && indent < indents.at(-1)) indents.pop()
        if (!indents.length || indent > indents.at(-1)) indents.push(indent)
        const task = !found[3] && found[4].match(/^\[(x|X| )\]\s+(.*)$/)
        items.push({ depth: Math.min(2, indents.length - 1), number: found[3] ? Number(found[3]) : null, checked: task ? task[1] !== ' ' : null, children: parseInline(task ? task[2] : found[4]) })
        i += 1
      }
      blocks.push({ type: 'list', items })
      continue
    }

    // 7. Paragraph (preserving single line breaks)
    const para = [line]
    i += 1
    while (i < n && !isBlockStart(i)) {
      para.push(lines[i])
      i += 1
    }
    blocks.push({ type: 'paragraph', lines: para.map(parseInline) })
  }

  return blocks
}

export function parseMarkdown(text) {
  const key = String(text ?? '')
  if (astCache.has(key)) return astCache.get(key)
  const ast = parseLines(key.replace(/\r\n?/g, '\n').split('\n'))
  if (astCache.size >= MAX_CACHE) astCache.delete(astCache.keys().next().value)
  astCache.set(key, ast)
  return ast
}

function inlinePlain(nodes) {
  return nodes.map((node) => {
    if (node.type === 'text' || node.type === 'code') return node.value
    if (node.type === 'image') return node.alt ? t('chat.image.alt', { alt:node.alt }) : t('chat.image.plain')
    if (node.children) return inlinePlain(node.children)
    return ''
  }).join('')
}

function blocksPlain(blocks) {
  return blocks.map((block) => {
    if (block.type === 'paragraph') return block.lines.map(inlinePlain).join(' ')
    if (block.type === 'heading') return inlinePlain(block.children)
    if (block.type === 'codeblock') return block.code.replace(/\s+/g, ' ').trim()
    if (block.type === 'quote') return blocksPlain(block.blocks)
    if (block.type === 'list') return block.items.map((it) => inlinePlain(it.children)).join(' ')
    if (block.type === 'table') return [block.headers.map(inlinePlain).join(' '), ...block.rows.map((r) => r.map(inlinePlain).join(' '))].join(' ')
    return ''
  }).filter(Boolean).join(' ')
}

export function stripMarkdown(text) {
  return blocksPlain(parseMarkdown(text)).replace(/\s+/g, ' ').trim()
}

export async function copyText(text) {
  const value = String(text ?? '')
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(value)
      return true
    }
  } catch {}
  try {
    const area = document.createElement('textarea')
    area.value = value
    area.setAttribute('readonly', '')
    area.style.cssText = 'position:fixed;top:-9999px;left:-9999px;opacity:0'
    document.body.appendChild(area)
    area.select()
    const ok = document.execCommand('copy')
    area.remove()
    return ok
  } catch {
    return false
  }
}

function highlightMentions(text, mentions, el) {
  if (!mentions?.length || !text.includes('@')) return [text]
  return text.split(/(?=@)/).flatMap((part) => {
    const name = part.startsWith('@') && mentions.find((entry) => part.startsWith(entry, 1))
    return name ? [el('span', { className: 'desk-at' }, '@' + name), part.slice(name.length + 1)] : [part]
  })
}

/**
 * @param {string} text
 * @param {{ id?: string, mentions?: string[], el: typeof import('./dom.ts').el, icon?: (name: 'copy' | 'check') => Node, onFile?: (name: string) => HTMLElement, onCopy?: (ok: boolean) => void, onRedraw?: () => void }} options
 * @returns {HTMLElement}
 */
export function renderMarkdown(text, { id = 'msg', mentions = [], el, icon, onFile, onCopy, onRedraw }) {
  // The copy button shows an icon when the page gives one, and its word otherwise.
  const face = (name, word) => icon ? icon(name) : word
  const ast = parseMarkdown(text)
  let codeIdx = 0
  let tableIdx = 0

  const renderInlines = (nodes) => nodes.flatMap((node) => {
    if (node.type === 'text') return highlightMentions(node.value, mentions, el)
    if (node.type === 'code') return [onFile ? onFile(node.value) : el('code', { className: 'md-inline-code' }, node.value)]
    if (node.type === 'bold') return [el('strong', {}, renderInlines(node.children))]
    if (node.type === 'italic') return [el('em', {}, renderInlines(node.children))]
    if (node.type === 'strike') return [el('del', { className: 'md-strike' }, renderInlines(node.children))]
    if (node.type === 'link') {
      return [el('a', { className: 'md-link', href: node.url, title: node.url, target: '_blank', rel: 'noopener noreferrer' }, renderInlines(node.children))]
    }
    if (node.type === 'image') {
      const label = node.alt ? t('chat.image.alt', { alt:node.alt }) : t('chat.image.link')
      if (node.url) {
        return [el('a', { className: 'md-link md-img-link', href: node.url, title: node.url, target: '_blank', rel: 'noopener noreferrer' }, label)]
      }
      return [el('span', { className: 'md-img-text' }, label)]
    }
    return []
  })

  const renderBlocks = (blocks) => blocks.map((block) => {
    if (block.type === 'paragraph') {
      const parts = []
      block.lines.forEach((lineNodes, idx) => {
        if (idx > 0) parts.push(el('br'))
        parts.push(...renderInlines(lineNodes))
      })
      return el('p', { className: 'md-p' }, parts)
    }

    if (block.type === 'heading') {
      return el('p', { className: `md-h md-h${block.level}`, role: 'heading', 'aria-level': String(block.level + 2) }, renderInlines(block.children))
    }

    if (block.type === 'hr') return el('hr', { className: 'md-hr' })

    if (block.type === 'quote') {
      return el('blockquote', { className: 'md-quote' }, renderBlocks(block.blocks))
    }

    if (block.type === 'list') {
      return el(block.items.some((item) => item.number !== null) ? 'ol' : 'ul', { className: 'md-list' }, block.items.map((item) => {
        const box = item.checked === null ? null : el('span', { className: 'md-task' + (item.checked ? ' is-done' : ''), role: 'img', 'aria-label': item.checked ? t('chat.task.done') : t('chat.task.open') }, item.checked ? '✓' : '')
        const node = el('li', { className: 'md-li' + (item.depth ? ` md-li--d${item.depth}` : '') + (item.checked !== null ? ' md-li--task' : item.number === null ? ' md-li--dot' : '') }, box, renderInlines(item.children))
        if (item.number !== null) node.value = item.number
        return node
      }))
    }

    if (block.type === 'codeblock') {
      const key = `${id}:code:${codeIdx++}`
      const allLines = block.code.split('\n')
      const collapsible = allLines.length > CODE_COLLAPSE_AT
      const open = !collapsible || expanded.has(key)
      const shown = open ? block.code : allLines.slice(0, CODE_PREVIEW_LINES).join('\n')

      const copyBtn = el('button', {
        type: 'button',
        className: 'desk-icon md-code__copy',
        title: t('chat.copy'),
        'aria-label': t('chat.copy'),
        data: { key: 'copy:' + key },
        onclick: async () => {
          const ok = await copyText(block.code)
          if (ok) {
            copyBtn.replaceChildren(face('check', t('chat.copied')))
            copyBtn.title = t('chat.copied')
            setTimeout(() => { if (copyBtn.isConnected) { copyBtn.replaceChildren(face('copy', t('chat.copy'))); copyBtn.title = t('chat.copy') } }, 1500)
          }
          onCopy?.(ok)
        },
      }, face('copy', t('chat.copy')))

      const toggle = () => {
        if (expanded.has(key)) expanded.delete(key)
        else expanded.add(key)
        onRedraw?.()
      }

      const pre = el('pre', {
        className: 'md-code__pre',
        data: { mdScroll: key },
        onscroll: (event) => scrollPos.set(key, event.target.scrollLeft),
      }, el('code', {}, shown))

      return el('div', { className: 'md-code' + (!open ? ' is-collapsed' : '') },
        el('div', { className: 'md-code__head' },
          el('span', { className: 'md-code__lang' }, block.lang || ''),
          el('span', { className: 'md-code__acts' },
            collapsible && open ? el('button', { type: 'button', className: 'desk-act', data: { key: 'fold:' + key }, onclick: toggle }, t('chat.collapse')) : null,
            copyBtn)),
        pre,
        collapsible ? el('div', { className: 'md-fold-bar' },
          el('button', { type: 'button', className: 'desk-act md-fold-btn', data: { key: 'toggle:' + key }, onclick: toggle },
            open ? t('chat.code.collapse') : t('chat.code.expand', { count:allLines.length }))) : null)
    }

    if (block.type === 'table') {
      const key = `${id}:table:${tableIdx++}`
      const collapsible = block.rows.length > TABLE_COLLAPSE_AT
      const open = !collapsible || expanded.has(key)
      const shownRows = open ? block.rows : block.rows.slice(0, TABLE_PREVIEW_ROWS)
      const toggle = () => {
        if (expanded.has(key)) expanded.delete(key)
        else expanded.add(key)
        onRedraw?.()
      }

      const wrap = el('div', {
        className: 'md-table__wrap',
        data: { mdScroll: key },
        onscroll: (event) => scrollPos.set(key, event.target.scrollLeft),
      }, el('table', { className: 'md-table' },
        el('thead', {}, el('tr', {}, block.headers.map((h) => el('th', {}, renderInlines(h))))),
        el('tbody', {}, shownRows.map((row) => el('tr', {}, row.map((cell) => el('td', {}, renderInlines(cell))))))))

      return el('div', { className: 'md-table-box' + (!open ? ' is-collapsed' : '') },
        wrap,
        collapsible ? el('div', { className: 'md-fold-bar' },
          el('button', { type: 'button', className: 'desk-act md-fold-btn', data: { key: 'toggle:' + key }, onclick: toggle },
            open ? t('chat.table.collapse') : t('chat.code.expand', { count:block.rows.length }))) : null)
    }

    return null
  })

  return el('div', { className: 'msg-body md-body' }, renderBlocks(ast))
}

export function restoreMarkdownScroll(root) {
  if (!root) return
  for (const node of root.querySelectorAll('[data-md-scroll]')) {
    const saved = scrollPos.get(node.dataset.mdScroll)
    if (saved) node.scrollLeft = saved
  }
}
