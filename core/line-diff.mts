// What was changed in a text, line by line, for the user to look at.
const MOST = 250_000 // larger than this is told as all out, all in

/** old and new as one text: lines taken out start with -, put in with +, the rest with a space. */
export function lineDiff(old: string, fresh: string): string {
  const a = old ? old.split('\n') : [], b = fresh ? fresh.split('\n') : []
  let head = 0, tail = 0
  while (head < a.length && head < b.length && a[head] === b[head]) head += 1
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail += 1
  const from = a.slice(head, a.length - tail), to = b.slice(head, b.length - tail)
  return [...a.slice(0, head).map((line) => ' ' + line), ...middle(from, to), ...a.slice(a.length - tail).map((line) => ' ' + line)].join('\n')
}

function middle(a: string[], b: string[]): string[] {
  if (!a.length || !b.length || a.length * b.length > MOST) return [...a.map((line) => '-' + line), ...b.map((line) => '+' + line)]
  // common[i][j]: the most lines a from i and b from j have in common, in order.
  const wide = b.length + 1, common = new Uint32Array((a.length + 1) * wide)
  for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--)
    common[i * wide + j] = a[i] === b[j] ? common[(i + 1) * wide + j + 1]! + 1 : Math.max(common[(i + 1) * wide + j]!, common[i * wide + j + 1]!)
  const lines: string[] = []
  let i = 0, j = 0
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) { lines.push(' ' + a[i]); i++; j++ }
    else if (i < a.length && (j >= b.length || common[(i + 1) * wide + j]! >= common[i * wide + j + 1]!)) lines.push('-' + a[i++])
    else lines.push('+' + b[j++])
  }
  return lines
}

/** How many lines a diff puts in and takes out. Names of files on top of it do not count. */
export function countLines(diff: string) {
  let added = 0, removed = 0
  for (const line of diff.split('\n')) {
    if (line.startsWith('+') && !line.startsWith('+++ ')) added += 1
    else if (line.startsWith('-') && !line.startsWith('--- ')) removed += 1
  }
  return { added, removed }
}

type Hunk = { oldStart?: unknown; oldLines?: unknown; newStart?: unknown; newLines?: unknown; lines?: unknown }
/** The parts of a change as a platform lists them, as one diff. */
export function patchText(hunks: unknown): string {
  if (!Array.isArray(hunks)) return ''
  return hunks.flatMap((hunk: Hunk) => Array.isArray(hunk?.lines) && hunk.lines.every((line) => typeof line === 'string')
    ? [`@@ -${Number(hunk.oldStart)},${Number(hunk.oldLines)} +${Number(hunk.newStart)},${Number(hunk.newLines)} @@`, ...hunk.lines as string[]] : []).join('\n')
}
