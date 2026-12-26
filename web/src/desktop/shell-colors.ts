// A command line told apart by eye: what is run, what is quoted, what is filled in. No parser: only good enough to read.
export type Shade = 'run' | 'word' | 'text' | 'var' | 'note' | ''
const RESERVED = new Set(['if', 'then', 'else', 'elif', 'fi', 'for', 'while', 'until', 'do', 'done', 'case', 'esac', 'in', 'function', 'export', 'local', 'set', 'import', 'from', 'const', 'let', 'return', 'await', 'foreach', 'param'])
const PIECES = /(#[^\n]*)|("(?:\\[\s\S]|[^"\\])*"|'[^']*')|(\$\{[^}\n]*\}|\$[\w@?!#*]+|%\w+%)|(\n|&&|\|\||[|;&(){}])|([^\s"'$|;&(){}#]+(?:#[^\s"'$|;&(){}]*)*)|(\s)|([\s\S])/g

export function shellPieces(command: string): [shade: Shade, text: string][] {
  const pieces: [Shade, string][] = []
  const add = (shade: Shade, text: string) => { const last = pieces.at(-1); if (last && last[0] === shade) last[1] += text; else pieces.push([shade, text]) }
  let first = true // the next word is what is run
  for (const [, note, quoted, filled, between, word, space, other] of command.matchAll(PIECES)) {
    if (note) add('note', note)
    else if (quoted) { add('text', quoted); first = false }
    else if (filled) { add('var', filled); first = false }
    else if (between) { add('', between); first = between !== ')' }
    else if (word) {
      if (RESERVED.has(word)) add('word', word)
      else if (first && /^\w+=/.test(word)) add('', word)
      else { add(first ? 'run' : '', word); first = false }
    } else add('', space ?? other ?? '')
  }
  return pieces
}
