// What reads like the name of a file, and tables kept as text: no page needed, so they can be checked by themselves.
const ENDINGS = new Set(('md txt csv tsv json jsonl yaml yml toml ini log html htm css js mjs cjs ts mts cts tsx jsx py ps1 bat sh sql xml svg png jpg jpeg gif webp bmp ico pdf doc docx xls xlsx ppt pptx zip 7z rar mp3 wav mp4 mov c h cc cpp hpp cs rs go java kt swift rb php lua vue svelte exe asar').split(' '))
// Written like files, meant as something else.
const NOT = /^(?:console\.log|(?:node|next|vue|three|react|express|d3)\.js)$/i

export function fileName(text: string): boolean {
  const name = text.trim().replace(/(?::\d+){1,2}$/, '')
  if (!name || name.length > 500 || /[\n*?"<>|]/.test(name) || /^[a-z][a-z\d+.-]+:\/\//i.test(name) || /^[\\/]{2}/.test(name)) return false
  const parts = name.split(/[\\/]/), last = parts.at(-1)!
  if (parts.includes('..')) return false
  // A whole path is one with or without an ending; a colon belongs to its disk only.
  if (/^[A-Za-z]:[\\/]/.test(name)) return !name.slice(2).includes(':') && name.length > 3
  if (name.includes(':') || NOT.test(last)) return false
  const dot = last.lastIndexOf('.')
  return dot > 0 && ENDINGS.has(last.slice(dot + 1).toLowerCase()) && !/^\s|\s$/.test(last) && !(parts.length === 1 && /[()=;,]\s|=>/.test(last))
}

/** Rows of a comma or tab separated table, quoted cells and all. */
export function rowsOf(text: string, by: string, most = Infinity): string[][] {
  const rows: string[][] = []
  let row: string[] = [], cell = '', quoted = false
  const end = () => { row.push(cell); cell = '' }
  for (let i = 0; i < text.length && rows.length < most; i++) {
    const sign = text[i]!
    if (quoted) {
      if (sign !== '"') cell += sign
      else if (text[i + 1] === '"') { cell += '"'; i++ }
      else quoted = false
    } else if (sign === '"' && !cell) quoted = true
    else if (sign === by) end()
    else if (sign === '\n') { end(); if (row.length > 1 || row[0]) rows.push(row); row = [] }
    else if (sign !== '\r' && sign !== '\ufeff') cell += sign
  }
  if (rows.length < most && (cell || row.length)) { end(); rows.push(row) }
  return rows
}
