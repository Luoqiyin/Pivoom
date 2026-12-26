// tools/typecheck-baseline.mjs 自测：全部用临时目录里的合成文件，不碰真仓库。
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'

import {
  countExplicitAny,
  checkBaseline,
  directiveStats,
  digestOf,
  main,
  readBaseline,
  scanRepo,
  writeBaseline,
} from './typecheck-baseline.mjs'

const REPO = join(import.meta.dirname, '..')
const CONFIGS = ['core/tsconfig.json', 'web/tsconfig.json', 'web/tsconfig.test.json', 'desktop/tsconfig.json']

function put(root, files) {
  for (const [rel, text] of Object.entries(files)) {
    const p = join(root, ...rel.split('/'))
    mkdirSync(dirname(p), { recursive: true })
    writeFileSync(p, text, 'utf8')
  }
}

/** 临时仓库根：拷真仓库的四份 tsconfig（保证和线上口径一致），再放合成源文件。 */
function fixture(files = {}) {
  const root = mkdtempSync(join(tmpdir(), 'ts-baseline-'))
  for (const rel of CONFIGS) {
    const dst = join(root, ...rel.split('/'))
    mkdirSync(dirname(dst), { recursive: true })
    writeFileSync(dst, readFileSync(join(REPO, ...rel.split('/'))))
  }
  put(root, files)
  return root
}

function del(root, rel) {
  rmSync(join(root, ...rel.split('/')), { force: true })
}

const baselineFile = (root) => join(root, 'tools', 'typecheck-baseline.json')

function capture() {
  const out = []
  const err = []
  return { io: { log: (...a) => out.push(a.join(' ')), error: (...a) => err.push(a.join(' ')) }, out, err }
}

test('首次 --init 生成基线；--check 通过；已有基线时 --init 拒绝', () => {
  const root = fixture({
    'core/a.mjs': 'export const a = 1\n',
    'core/b.mjs': 'export const b = 2\n',
    'web/src/c.js': 'export const c = 3\n',
    'desktop/d.cjs': 'module.exports = 4\n',
    'README.md': 'not source\n',
    'web/other.js': 'not in web/src\n',
  })
  try {
    const before = checkBaseline(root)
    assert.equal(before.code, 2)
    assert.equal(before.reason, 'missing')

    const init = writeBaseline(root, { init: true })
    assert.equal(init.code, 0)
    assert.equal(init.action, 'created')
    assert.deepEqual(init.baseline.counts, { core: 2, web: 1, desktop: 1, total: 4 })
    assert.deepEqual(init.baseline.unchecked, ['core/a.mjs', 'core/b.mjs', 'desktop/d.cjs', 'web/src/c.js'])
    assert.equal(JSON.parse(readFileSync(baselineFile(root), 'utf8')).integrity, digestOf(init.baseline.unchecked))

    const after = checkBaseline(root)
    assert.equal(after.code, 0)
    assert.equal(after.reason, 'ok')
    assert.deepEqual(after.added, [])

    const again = writeBaseline(root, { init: true })
    assert.equal(again.code, 2)
    assert.equal(again.action, 'exists')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('新文件没开检查 → 失败并列出；--write 拒绝且不改基线', () => {
  const root = fixture({ 'core/a.mjs': 'export const a = 1\n' })
  try {
    assert.equal(writeBaseline(root, { init: true }).code, 0)
    put(root, { 'core/new.mjs': 'export const n = 1\n' })

    const r = checkBaseline(root)
    assert.equal(r.code, 1)
    assert.equal(r.reason, 'added')
    assert.deepEqual(r.added, ['core/new.mjs'])

    const cap = capture()
    assert.equal(main(['--check'], root, cap.io), 1)
    assert.ok(cap.err.some((l) => l.includes('+ core/new.mjs')), cap.err.join('\n'))
    assert.ok(cap.out.some((l) => l.includes('还没开类型检查的文件：2 个')), cap.out.join('\n'))

    const before = readFileSync(baselineFile(root))
    const w = writeBaseline(root)
    assert.equal(w.code, 1)
    assert.equal(w.action, 'refused')
    assert.deepEqual(w.added, ['core/new.mjs'])
    assert.deepEqual(readFileSync(baselineFile(root)), before, '--write 拒绝时不能改基线文件')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('删一个旧文件同时加一个新文件（总数不变）→ 按集合比失败', () => {
  const root = fixture({ 'core/a.mjs': 'export const a = 1\n', 'core/b.mjs': 'export const b = 2\n' })
  try {
    assert.equal(writeBaseline(root, { init: true }).code, 0)
    del(root, 'core/a.mjs')
    put(root, { 'core/a.mts': 'export const a: number = 1\n', 'core/c.mjs': 'export const c = 3\n' })

    const r = checkBaseline(root)
    assert.equal(r.code, 1)
    assert.equal(r.reason, 'added')
    assert.deepEqual(r.added, ['core/c.mjs'])
    assert.deepEqual(r.removed, ['core/a.mjs'])
    // 只是个数的基线会放过（当前 2 个，基线 2 个）；按集合比必须失败。
    assert.equal(r.scan.counts.total, 2)
    assert.equal(r.baseline.counts.total, 2)

    const cap = capture()
    assert.equal(main(['--check'], root, cap.io), 1)
    assert.ok(cap.err.join('\n').includes('删一个换一个也不行'), cap.err.join('\n'))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('--write 只能往下降：迁成 TS 后基线变小；之后想调高会被拒绝', () => {
  const root = fixture({ 'core/a.mjs': 'export const a = 1\n', 'core/b.mjs': 'export const b = 2\n' })
  try {
    assert.equal(writeBaseline(root, { init: true }).code, 0)
    del(root, 'core/a.mjs')
    put(root, { 'core/a.mts': 'export const a: number = 1\n' })

    const beforeWrite = checkBaseline(root)
    assert.equal(beforeWrite.code, 0)
    assert.deepEqual(beforeWrite.removed, ['core/a.mjs'])

    const w = writeBaseline(root)
    assert.equal(w.code, 0)
    assert.equal(w.action, 'lowered')
    assert.deepEqual(w.removed, ['core/a.mjs'])
    assert.deepEqual(w.baseline.unchecked, ['core/b.mjs'])
    assert.deepEqual(w.baseline.counts, { core: 1, web: 0, desktop: 0, total: 1 })
    assert.equal(readBaseline(root).error, undefined)
    assert.deepEqual(readBaseline(root).baseline, w.baseline)

    const again = writeBaseline(root)
    assert.equal(again.code, 0)
    assert.equal(again.action, 'unchanged')

    // 再想加一个未检查的新文件并 --write：拒绝（不能把基线调高）
    put(root, { 'web/src/new.js': 'export const n = 1\n' })
    const before = readFileSync(baselineFile(root))
    const raise = writeBaseline(root)
    assert.equal(raise.code, 1)
    assert.equal(raise.action, 'refused')
    assert.deepEqual(raise.added, ['web/src/new.js'])
    assert.deepEqual(readFileSync(baselineFile(root)), before)

    const cap = capture()
    assert.equal(main(['--write'], root, cap.io), 1)
    assert.ok(cap.err.some((l) => l.includes('不能把基线调高')), cap.err.join('\n'))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('直接把基线调高（手改 JSON 塞进新文件名）→ --check 失败：integrity / counts 对不上', () => {
  const root = fixture({ 'core/a.mjs': 'export const a = 1\n' })
  try {
    assert.equal(writeBaseline(root, { init: true }).code, 0)
    put(root, { 'core/new.mjs': 'export const n = 1\n' })

    // 手改：把新文件塞进 unchecked，连 counts 也一起改 —— 看起来「当前 ⊆ 基线」，但 integrity 对不上。
    const p = baselineFile(root)
    const good = JSON.parse(readFileSync(p, 'utf8'))
    const b = JSON.parse(readFileSync(p, 'utf8'))
    b.unchecked = ['core/a.mjs', 'core/new.mjs']
    b.counts = { core: 2, web: 0, desktop: 0, total: 2 }
    writeFileSync(p, JSON.stringify(b, null, 2) + '\n', 'utf8')

    const r = checkBaseline(root)
    assert.equal(r.code, 2)
    assert.equal(r.reason, 'invalid')
    assert.match(r.error, /integrity/)

    const cap = capture()
    assert.equal(main(['--check'], root, cap.io), 2)
    assert.ok(cap.err.join('\n').includes('基线文件无效'), cap.err.join('\n'))
    // 手改过的基线也不能用 --write 洗白
    const w = writeBaseline(root)
    assert.equal(w.code, 2)
    assert.equal(w.action, 'invalid')

    // 只改 counts 不改清单：同样无效（从有效基线出发，把 counts 调高）
    const b2 = { ...good, counts: { ...good.counts, total: 2 } }
    writeFileSync(p, JSON.stringify(b2, null, 2) + '\n', 'utf8')
    const countsOnly = checkBaseline(root)
    assert.equal(countsOnly.code, 2)
    assert.match(countsOnly.error, /counts 与清单不符/)

    // 不是合法 JSON：无效
    writeFileSync(p, '{ not json', 'utf8')
    const bad = checkBaseline(root)
    assert.equal(bad.code, 2)
    assert.equal(bad.reason, 'invalid')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('@ts-nocheck 的 TS 算未检查；@ts-check 的 .cjs 只有被项目 include 才算已检查', () => {
  const root = fixture({
    'core/good.mts': 'export const a: number = 1\n',
    'core/bad.mts': '// @ts-nocheck\nexport const b: number = "x"\n',
    'desktop/main.cjs': "// @ts-check\n'use strict'\n/** @type {number} */\nconst n = 1\nmodule.exports = { n }\n",
  })
  try {
    const s = scanRepo(root)
    const by = (f) => s.files.find((x) => x.file === f)
    assert.equal(by('core/good.mts').checked, true)
    assert.equal(by('core/bad.mts').checked, false)
    assert.equal(by('core/bad.mts').reason, 'ts-nocheck')
    assert.equal(by('desktop/main.cjs').checked, false)
    assert.equal(by('desktop/main.cjs').reason, 'ts-check-but-not-included')
    assert.deepEqual(s.unchecked, ['core/bad.mts', 'desktop/main.cjs'])

    // 以后把 main.cjs 加进 desktop/tsconfig.json 的 include 之后 → 算已检查
    const cfgPath = join(root, 'desktop', 'tsconfig.json')
    const cfg = JSON.parse(readFileSync(cfgPath, 'utf8'))
    cfg.include.push('main.cjs')
    writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), 'utf8')
    const s2 = scanRepo(root)
    assert.equal(s2.files.find((x) => x.file === 'desktop/main.cjs').checked, true)
    assert.deepEqual(s2.unchecked, ['core/bad.mts'])

    // TS 写错扩展名被 exclude：web 的 *.test.ts 不进 UI 项目，但 web-tests 项目兜住；
    // approval / connect 归 web 项目，desktop 项目 exclude 它们，不会重复检查。
    put(root, { 'web/src/x.test.ts': 'export {}\n', 'desktop/approval/approval.ts': 'export {}\n' })
    const s3 = scanRepo(root)
    assert.deepEqual(s3.files.find((x) => x.file === 'web/src/x.test.ts').covering, ['web/tsconfig.test.json'])
    assert.deepEqual(s3.files.find((x) => x.file === 'desktop/approval/approval.ts').covering, ['web/tsconfig.json'])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('报表：指令有无理由、显式 any 的计数；忽略报错的写法会被拦', () => {
  const text = [
    '// @ts-ignore',
    '// @ts-ignore: 旧接口的形状',
    '// @ts-expect-error',
    '/* @ts-expect-error 上游下个版本改 */',
    '// @ts-nocheck',
    'export const a: any = 1',
    'export function f(x: any): any { return x as any }',
    'const arr: any[] = []',
    '// any in comment',
    "const s = 'any string'",
    'const t = `any ${a}`',
  ].join('\n')
  const d = directiveStats(text)
  assert.deepEqual(d['ts-ignore'], { total: 2, noReason: 1 })
  assert.deepEqual(d['ts-expect-error'], { total: 2, noReason: 1 })
  assert.deepEqual(d['ts-nocheck'], { total: 1, noReason: 1 })
  // 计入 5 处：a: any、x: any、): any、as any、any[]；注释、单引号字符串、模板里的 any 不算。
  assert.equal(countExplicitAny(text), 5)

  // any 只是报表数字；@ts-ignore 和没理由的 @ts-expect-error 会让 --check 失败。
  const root = fixture({
    'core/messy.mts': '// @ts-ignore\nexport const a: any = 1\nexport const b: number = a as number\n',
  })
  try {
    assert.equal(writeBaseline(root, { init: true }).code, 0)
    const s = scanRepo(root)
    assert.equal(s.metrics.directives['ts-ignore'].total, 1)
    assert.equal(s.metrics.directives['ts-ignore'].noReason, 1)
    assert.equal(s.metrics.explicitAny, 1)
    const cap = capture()
    assert.equal(main(['--check'], root, cap.io), 1)
    const report = cap.out.find((l) => l.includes('报表：'))
    assert.ok(report && report.includes('ts-ignore 1（无理由 1）') && report.includes('显式 any 1 处'), report ?? cap.out.join('\n'))
    for (const [line, code] of [['// @ts-expect-error', 1], ['// @ts-expect-error 上游下个版本改', 0], ['', 0]]) {
      put(root, { 'core/messy.mts': line + '\nexport const a: any = 1\n' })
      assert.equal(main(['--check'], root, capture().io), code, line)
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
