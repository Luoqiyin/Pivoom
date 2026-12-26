#!/usr/bin/env node
// tools/typecheck-baseline.mjs —— 「还没开类型检查的文件」只许变少的基线（零依赖，不需要装 typescript）。
//
//   node tools/typecheck-baseline.mjs            # 同 --check：检查（推送前钩子用这个）
//   node tools/typecheck-baseline.mjs --check    # 检查
//   node tools/typecheck-baseline.mjs --write    # 把基线往下降（只能降，不能升，也不能新建）
//   node tools/typecheck-baseline.mjs --init     # 只在第一次生成基线时用一次（此后用 --write）
//
// 口径（与《TypeScript 迁移方案》第五节一致）：
//   范围：core/**、web/src/**、desktop/**（跳过 node_modules、out、dist、coverage、.git）。
//   源文件：.js .mjs .cjs .jsx .ts .mts .cts .tsx。
//   还没开类型检查的文件（unchecked）：
//     a) 仍是 JS 家族（.js/.mjs/.cjs/.jsx）—— 哪怕被某个 tsconfig include 了，checkJs 关着就不算检查；
//        例外：文件开头有 `// @ts-check` 且被某个项目 include（desktop 项目以后逐个放进来），算已检查；
//     b) TS 家族但开头有 `// @ts-nocheck`（tsc 不检查它）；
//     c) TS 家族但不在任何一个项目 tsconfig 的 include 里，或者被 exclude 掉了。
//   tsconfig 只读 include / exclude 里的通配（*、**、?），不解析 extends —— 基础配置不放 include。
//
// 只许变好的规则（按集合比，不是按个数比）：
//   当前 unchecked 集合必须是基线 unchecked 集合的子集。多出任何一个文件就失败：
//     新文件没开检查；删一个旧文件的同时加一个新文件（总数不变也拦）；把基线里的名字当成额度。
//   基线只允许被 --write 往下降：--write 只在「当前 ⊆ 基线」时重写，否则拒绝、不改文件。
//   直接手改基线 JSON（例如往 unchecked 里塞一个名字、或改 counts）：integrity / counts 对不上，--check 失败。
//   基线不存在：--check 失败（提示先 --init）；--write 不会替你新建（HEAD 里若已有基线，说明是被删了，请 git checkout 恢复）。
//
//   @ts-ignore 一条都不许有，@ts-expect-error 必须写理由：否则把文件改名成 TS、满篇忽略报错，也能让基线变绿。
//
// 另附统计（只报告）：@ts-ignore / @ts-expect-error / @ts-nocheck 各多少条、其中多少条没写理由；
// TS 文件里的显式 any（去掉注释和字符串后按整词 any 计，启发式）多少处。

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, posix, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
export const REPO_ROOT = resolve(HERE, '..')
export const BASELINE_REL = 'tools/typecheck-baseline.json'

export const SCOPE = [
  { area: 'core', dir: 'core' },
  { area: 'web', dir: 'web/src' },
  { area: 'desktop', dir: 'desktop' },
]
export const PROJECT_CONFIGS = ['core/tsconfig.json', 'web/tsconfig.json', 'web/tsconfig.test.json', 'desktop/tsconfig.json']

const TS_EXTS = new Set(['.ts', '.mts', '.cts', '.tsx'])
const JS_EXTS = new Set(['.js', '.mjs', '.cjs', '.jsx'])
const SKIP_DIRS = new Set(['node_modules', 'out', 'dist', 'coverage', '.git', '.pnpm'])
const DIRECTIVE_KINDS = ['ts-ignore', 'ts-expect-error', 'ts-nocheck']

export function areaOf(file) {
  if (file.startsWith('core/')) return 'core'
  if (file.startsWith('web/src/')) return 'web'
  if (file.startsWith('desktop/')) return 'desktop'
  return 'other'
}

// ── 通配匹配（tsconfig 的 include / exclude）──────────────────────────────

export function globToRegExp(pattern) {
  let re = ''
  for (let i = 0; i < pattern.length; i += 1) {
    const c = pattern[i]
    if (c === '*') {
      if (pattern[i + 1] === '*') {
        if (pattern[i + 2] === '/') {
          re += '(?:.*/)?'
          i += 2
        } else {
          re += '.*'
          i += 1
        }
      } else {
        re += '[^/]*'
      }
    } else if (c === '?') {
      re += '[^/]'
    } else {
      re += /[.+^${}()|[\]\\]/.test(c) ? '\\' + c : c
    }
  }
  return new RegExp('^' + re + '$')
}

function escapeRe(s) {
  return s.replace(/[.+^${}()|[\]\\]/g, '\\$&')
}

function repoPattern(baseDir, pattern) {
  return posix.normalize(posix.join(baseDir, pattern)).replace(/^\.\//, '')
}

export function loadProjects(root = REPO_ROOT) {
  const projects = []
  for (const rel of PROJECT_CONFIGS) {
    const abs = join(root, ...rel.split('/'))
    if (!existsSync(abs)) continue
    let cfg
    try {
      cfg = JSON.parse(readFileSync(abs, 'utf8').replace(/^\uFEFF/, ''))
    } catch (err) {
      throw new Error(`读不了 ${rel}：${err.message}`)
    }
    const baseDir = posix.dirname(rel)
    const include = (cfg.include || []).map((p) => globToRegExp(repoPattern(baseDir, p)))
    const exclude = (cfg.exclude || []).map((p) => {
      const pat = repoPattern(baseDir, p)
      if (!/[*?]/.test(pat)) return new RegExp('^' + escapeRe(pat) + '(?:/.*)?$')
      return globToRegExp(pat)
    })
    projects.push({ config: rel, include, exclude })
  }
  return projects
}

function projectsCovering(file, projects) {
  return projects
    .filter((p) => p.include.some((re) => re.test(file)) && !p.exclude.some((re) => re.test(file)))
    .map((p) => p.config)
}

// ── 源码扫描 ───────────────────────────────────────────────────────────

function walkSource(root, dir, out) {
  const abs = join(root, ...dir.split('/'))
  let entries
  try {
    entries = readdirSync(abs, { withFileTypes: true })
  } catch {
    return
  }
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  for (const e of entries) {
    if (e.isSymbolicLink()) continue
    const rel = dir + '/' + e.name
    if (e.isDirectory()) {
      if (!SKIP_DIRS.has(e.name)) walkSource(root, rel, out)
    } else if (e.isFile()) {
      const ext = posix.extname(e.name)
      if (TS_EXTS.has(ext) || JS_EXTS.has(ext)) out.push(rel)
    }
  }
}

/** 文件最开头的注释块（跳过 BOM、shebang、空白、连续的行注释和块注释，遇到第一段代码就停）。 */
export function leadingComments(text) {
  let i = text.charCodeAt(0) === 0xfeff ? 1 : 0
  const n = text.length
  if (text.startsWith('#!', i)) {
    const j = text.indexOf('\n', i)
    i = j < 0 ? n : j
  }
  let out = ''
  for (;;) {
    while (i < n && /\s/.test(text[i])) i += 1
    if (text.startsWith('//', i)) {
      const j = text.indexOf('\n', i)
      const end = j < 0 ? n : j
      out += text.slice(i, end) + '\n'
      i = end
      continue
    }
    if (text.startsWith('/*', i)) {
      const j = text.indexOf('*/', i + 2)
      if (j < 0) {
        out += text.slice(i)
        break
      }
      out += text.slice(i, j + 2) + '\n'
      i = j + 2
      continue
    }
    break
  }
  return out
}

export function hasTsCheck(text) {
  return /(?:^|\s)@ts-check\b/.test(leadingComments(text))
}

export function hasTsNocheck(text) {
  return /(?:^|\s)@ts-nocheck\b/.test(leadingComments(text))
}

/** 统计三种 TS 指令的出现次数，以及「后面不写理由」的条数（只看注释里的指令，不判是否生效位置）。 */
export function directiveStats(text) {
  const stats = {}
  for (const k of DIRECTIVE_KINDS) stats[k] = { total: 0, noReason: 0 }
  const re = /(?:\/\/|\/\*)[ \t]*@(ts-ignore|ts-expect-error|ts-nocheck)\b([^\r\n]*)/g
  for (const m of text.matchAll(re)) {
    const kind = m[1]
    let rest = m[2] ?? ''
    const end = rest.indexOf('*/')
    if (end >= 0) rest = rest.slice(0, end)
    rest = rest.trim().replace(/^[:：\-–—]\s*/, '').trim()
    stats[kind].total += 1
    if (!rest) stats[kind].noReason += 1
  }
  return stats
}

/** 去掉 // 注释、块注释、单双引号字符串、模板字符串（模板插值里的内容整段略过，属启发式的取舍）。 */
export function stripCommentsAndStrings(text) {
  let out = ''
  let i = 0
  const n = text.length
  while (i < n) {
    const c = text[i]
    const d = text[i + 1]
    if (c === '/' && d === '/') {
      i += 2
      while (i < n && text[i] !== '\n') i += 1
      continue
    }
    if (c === '/' && d === '*') {
      i += 2
      while (i < n && !(text[i] === '*' && text[i + 1] === '/')) i += 1
      i += 2
      out += ' '
      continue
    }
    if (c === '"' || c === "'" || c === '`') {
      const q = c
      i += 1
      while (i < n && text[i] !== q) {
        if (text[i] === '\\') i += 1
        i += 1
      }
      i += 1
      out += ' '
      continue
    }
    out += c
    i += 1
  }
  return out
}

/** 显式 any 的个数（启发式，只报告不拦）。 */
export function countExplicitAny(text) {
  const m = stripCommentsAndStrings(text).match(/\bany\b/g)
  return m ? m.length : 0
}

export function scanRepo(root = REPO_ROOT) {
  const projects = loadProjects(root)
  const files = []
  for (const { dir } of SCOPE) walkSource(root, dir, files)
  files.sort()
  const entries = []
  const unchecked = []
  const counts = { core: 0, web: 0, desktop: 0, total: 0 }
  const metrics = { directives: {}, explicitAny: 0, anyFiles: 0 }
  for (const k of DIRECTIVE_KINDS) metrics.directives[k] = { total: 0, noReason: 0 }
  for (const file of files) {
    const ext = posix.extname(file)
    const text = readFileSync(join(root, ...file.split('/')), 'utf8')
    const covering = projectsCovering(file, projects)
    let checked = false
    let reason = ''
    if (TS_EXTS.has(ext)) {
      if (hasTsNocheck(text)) reason = 'ts-nocheck'
      else if (covering.length === 0) reason = 'not-in-any-tsconfig'
      else checked = true
    } else if (JS_EXTS.has(ext)) {
      if (hasTsCheck(text)) {
        if (covering.length > 0) checked = true
        else reason = 'ts-check-but-not-included'
      } else {
        reason = 'js'
      }
    }
    if (!checked) {
      unchecked.push(file)
      counts[areaOf(file)] += 1
      counts.total += 1
    }
    const ds = directiveStats(text)
    for (const k of DIRECTIVE_KINDS) {
      metrics.directives[k].total += ds[k].total
      metrics.directives[k].noReason += ds[k].noReason
    }
    if (TS_EXTS.has(ext)) {
      const n = countExplicitAny(text)
      metrics.explicitAny += n
      if (n > 0) metrics.anyFiles += 1
    }
    entries.push({ file, ext, checked, reason, covering })
  }
  return { files: entries, unchecked, counts, metrics, projects: projects.map((p) => p.config) }
}

// ── 基线文件 ───────────────────────────────────────────────────────────

export function digestOf(unchecked) {
  return 'sha256:' + createHash('sha256').update(JSON.stringify(unchecked), 'utf8').digest('hex')
}

function countsOf(unchecked) {
  const counts = { core: 0, web: 0, desktop: 0, total: 0 }
  for (const f of unchecked) {
    counts[areaOf(f)] += 1
    counts.total += 1
  }
  return counts
}

export function buildBaseline(unchecked) {
  const list = [...unchecked].sort()
  return { version: 1, counts: countsOf(list), unchecked: list, integrity: digestOf(list) }
}

export function baselinePath(root = REPO_ROOT) {
  return join(root, ...BASELINE_REL.split('/'))
}

export function readBaseline(root = REPO_ROOT) {
  const path = baselinePath(root)
  if (!existsSync(path)) return { exists: false, path }
  let raw
  try {
    raw = JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''))
  } catch (err) {
    return { exists: true, path, error: `不是合法 JSON：${err.message}` }
  }
  const problems = []
  if (!raw || raw.version !== 1) problems.push('version 不是 1')
  const list = raw && raw.unchecked
  if (!Array.isArray(list) || list.some((x) => typeof x !== 'string')) {
    problems.push('unchecked 不是字符串数组')
  } else {
    const sorted = [...list].sort()
    if (new Set(list).size !== list.length) problems.push('unchecked 有重复项')
    else if (JSON.stringify(sorted) !== JSON.stringify(list)) problems.push('unchecked 没有按序排列')
    const c = countsOf(list)
    const rc = raw.counts || {}
    if (rc.total !== c.total || rc.core !== c.core || rc.web !== c.web || rc.desktop !== c.desktop) {
      problems.push(`counts 与清单不符（按清单数出来 ${c.total} 条，counts.total=${rc.total}）`)
    }
    if (raw.integrity !== digestOf(list)) problems.push('integrity 与清单不符（基线被直接改过）')
    if (!problems.length) return { exists: true, path, baseline: { version: 1, counts: c, unchecked: list, integrity: raw.integrity } }
  }
  return { exists: true, path, error: problems.join('；') }
}

function writeBaselineFile(root, baseline) {
  const path = baselinePath(root)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, JSON.stringify(baseline, null, 2) + '\n', 'utf8')
}

function gitHasBaseline(root) {
  try {
    execFileSync('git', ['-C', root, 'cat-file', '-e', `HEAD:${BASELINE_REL}`], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

export function checkBaseline(root = REPO_ROOT) {
  const scan = scanRepo(root)
  const loaded = readBaseline(root)
  if (!loaded.exists) return { code: 2, reason: 'missing', scan, added: [], removed: [], baseline: null }
  if (loaded.error) return { code: 2, reason: 'invalid', error: loaded.error, scan, added: [], removed: [], baseline: null }
  const B = new Set(loaded.baseline.unchecked)
  const U = new Set(scan.unchecked)
  const added = scan.unchecked.filter((f) => !B.has(f))
  const removed = loaded.baseline.unchecked.filter((f) => !U.has(f))
  return { code: added.length ? 1 : 0, reason: added.length ? 'added' : 'ok', scan, added, removed, baseline: loaded.baseline }
}

export function writeBaseline(root = REPO_ROOT, { init = false } = {}) {
  const scan = scanRepo(root)
  const loaded = readBaseline(root)
  if (init) {
    if (loaded.exists) return { code: 2, action: 'exists', message: '基线已存在；--init 只用于第一次生成。想把基线往下降请用 --write。' }
    if (gitHasBaseline(root)) return { code: 2, action: 'exists', message: 'HEAD 里已经有基线（工作区这份像是被删了）。用 git checkout -- tools/typecheck-baseline.json 恢复；--init 不会重新生成。' }
    const baseline = buildBaseline(scan.unchecked)
    writeBaselineFile(root, baseline)
    return { code: 0, action: 'created', baseline, scan }
  }
  if (!loaded.exists) {
    if (gitHasBaseline(root)) return { code: 2, action: 'missing', message: '工作区里没有基线，但 HEAD 里有：像是被删了。用 git checkout -- tools/typecheck-baseline.json 恢复；--write 不会重新生成。' }
    return { code: 2, action: 'missing', message: '还没有基线文件。第一次生成用 node tools/typecheck-baseline.mjs --init；之后只用 --write 往下降。' }
  }
  if (loaded.error) {
    return { code: 2, action: 'invalid', message: `基线文件无效：${loaded.error}。不要手改基线；若是误改，用 git checkout -- tools/typecheck-baseline.json 恢复。` }
  }
  const B = new Set(loaded.baseline.unchecked)
  const added = scan.unchecked.filter((f) => !B.has(f))
  if (added.length) return { code: 1, action: 'refused', added, baseline: loaded.baseline, scan, message: '不能把基线调高：这些还没开类型检查的文件不在基线里。' }
  const U = new Set(scan.unchecked)
  const removed = loaded.baseline.unchecked.filter((f) => !U.has(f))
  if (removed.length === 0) return { code: 0, action: 'unchanged', baseline: loaded.baseline, scan, message: '基线与当前一致，没有改动。' }
  const baseline = buildBaseline(scan.unchecked)
  writeBaselineFile(root, baseline)
  return { code: 0, action: 'lowered', baseline, previous: loaded.baseline, scan, removed }
}

// ── 输出与命令行 ────────────────────────────────────────────────────────

function metricsLine(metrics) {
  const d = metrics.directives
  const part = (k) => `${k} ${d[k].total}（无理由 ${d[k].noReason}）`
  return `报表：${part('ts-ignore')} · ${part('ts-expect-error')} · ${part('ts-nocheck')} · 显式 any ${metrics.explicitAny} 处（分布在 ${metrics.anyFiles} 个 TS 文件）`
}

function countsLine(counts) {
  return `${counts.total} 个（core ${counts.core} · web ${counts.web} · desktop ${counts.desktop}）`
}

const USAGE = `用法：node tools/typecheck-baseline.mjs [--check | --write | --init]
  --check（默认）检查当前还没开类型检查的文件是否仍在基线内；多出任何文件就失败。
  --write        把基线往下降：当前集合必须是基线的子集；会把基线重写为当前集合。
  --init         第一次生成基线（只能用一次；此后用 --write）。`

export function main(argv = process.argv.slice(2), root = REPO_ROOT, io = console) {
  const flags = argv.filter((a) => a.startsWith('--'))
  const unknown = flags.filter((f) => !['--check', '--write', '--init', '--help'].includes(f))
  if (unknown.length) {
    io.error(`不认识的参数：${unknown.join(' ')}`)
    io.error(USAGE)
    return 2
  }
  if (flags.includes('--help')) {
    io.log(USAGE)
    return 0
  }
  if (flags.includes('--write') && flags.includes('--init')) {
    io.error('--write 和 --init 不能同时用。')
    return 2
  }
  const scan = scanRepo(root)
  io.log(`还没开类型检查的文件：${countsLine(scan.counts)}`)
  io.log(metricsLine(scan.metrics))

  if (flags.includes('--init')) {
    const r = writeBaseline(root, { init: true })
    if (r.code !== 0) {
      io.error(r.message)
      return r.code
    }
    io.log(`已生成基线 ${BASELINE_REL}：共 ${r.baseline.counts.total} 个（core ${r.baseline.counts.core} · web ${r.baseline.counts.web} · desktop ${r.baseline.counts.desktop}）。`)
    return 0
  }

  if (flags.includes('--write')) {
    const r = writeBaseline(root)
    if (r.action === 'lowered') {
      const b = r.baseline
      io.log(`基线已降低：${r.removed.length} 个文件已被类型检查覆盖，共 ${b.counts.total} 个（core ${b.counts.core} · web ${b.counts.web} · desktop ${b.counts.desktop}）。`)
      return 0
    }
    if (r.action === 'unchanged') {
      io.log(r.message)
      return 0
    }
    if (r.action === 'refused') {
      io.error(r.message)
      for (const f of r.added) io.error(`  + ${f}`)
      io.error('先把它们迁成 TS 并纳入类型检查（或删掉）；--write 只能降不能升，本次没有改基线。')
      return r.code
    }
    io.error(r.message)
    return r.code
  }

  const r = checkBaseline(root)
  if (r.reason === 'missing') {
    io.error('还没有基线文件 tools/typecheck-baseline.json。第一次生成：node tools/typecheck-baseline.mjs --init')
    return r.code
  }
  if (r.reason === 'invalid') {
    io.error(`基线文件无效：${r.error}`)
    io.error('不要直接改基线（只能由 --write 往下降）；若是误改，用 git checkout -- tools/typecheck-baseline.json 恢复。')
    return r.code
  }
  const b = r.baseline
  if (r.added.length) {
    io.error(`不在基线里的未检查文件 ${r.added.length} 个（基线 ${b.counts.total} 个，当前 ${scan.counts.total} 个）：`)
    for (const f of r.added) io.error(`  + ${f}`)
    if (r.removed.length) io.error(`（同时基线里有 ${r.removed.length} 个文件已经不在了 —— 按集合比，删一个换一个也不行）`)
    io.error('处置：把新文件写成 TS 并让对应 tsconfig include 到（或删掉）。基线只允许用 --write 往下降，不能直接调高。')
    return r.code
  }
  const { 'ts-ignore': ignored, 'ts-expect-error': expected } = scan.metrics.directives
  if (ignored.total || expected.noReason) {
    io.error(`跳过类型检查的写法：@ts-ignore ${ignored.total} 条，没写理由的 @ts-expect-error ${expected.noReason} 条。`)
    io.error('处置：补上真实类型；外来数据先当 unknown，核对后再用。实在写不出的那一行才用 @ts-expect-error，并写明理由。')
    return 1
  }
  if (r.removed.length) {
    io.log(`比基线少了 ${r.removed.length} 个（只许减少，符合预期）；可以运行 node tools/typecheck-baseline.mjs --write 把基线降到 ${scan.counts.total} 个。`)
  }
  io.log(`基线检查通过（当前 ${scan.counts.total} 个 ⊆ 基线 ${b.counts.total} 个）。`)
  return 0
}

function invokedDirectly() {
  const arg = process.argv[1]
  if (!arg) return false
  return resolve(arg).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase()
}

if (invokedDirectly()) process.exit(main())
