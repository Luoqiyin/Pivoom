// tools/typecheck.mjs 的测试：临时目录 + 软链到本仓已装的 desktop/node_modules；没装依赖的机器上跑 tsc 的用例自动跳过。
import assert from 'node:assert/strict'
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'

import { PROJECTS, REPO_ROOT, runTypecheck } from './typecheck.mjs'

const CONFIGS = ['tsconfig.base.json', ...PROJECTS.map((p) => p.config)]
const REAL_MODULES = join(REPO_ROOT, 'desktop', 'node_modules')
const hasDeps = existsSync(join(REAL_MODULES, 'typescript', 'package.json')) && existsSync(join(REAL_MODULES, '@types', 'node', 'package.json'))

function put(root, files) {
  for (const [rel, text] of Object.entries(files)) {
    const p = join(root, ...rel.split('/'))
    mkdirSync(dirname(p), { recursive: true })
    writeFileSync(p, text, 'utf8')
  }
}

function fixture({ deps = true, files = {} } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'ts-typecheck-'))
  for (const rel of CONFIGS) {
    const dst = join(root, ...rel.split('/'))
    mkdirSync(dirname(dst), { recursive: true })
    cpSync(join(REPO_ROOT, ...rel.split('/')), dst)
  }
  if (deps) symlinkSync(REAL_MODULES, join(root, 'desktop', 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir')
  put(root, files)
  return root
}

function drop(root) {
  try { unlinkSync(join(root, 'desktop', 'node_modules')) } catch { /* 没建或已删 */ }
  rmSync(root, { recursive: true, force: true })
}

function run(root) {
  const out = []
  const err = []
  const r = runTypecheck(root, { log: (...a) => out.push(a.join(' ')), error: (...a) => err.push(a.join(' ')) })
  return { ...r, out, err }
}

test('没装依赖：明确说缺什么，以非零退出（2），不跑任何项目', () => {
  const root = fixture({ deps: false })
  try {
    const r = run(root)
    assert.equal(r.code, 2)
    assert.deepEqual(r.results, [])
    const msg = r.err.join('\n')
    assert.ok(msg.includes('没有找到依赖'), msg)
    assert.ok(msg.includes('typescript') && msg.includes('@types/node'), msg)
    assert.ok(msg.includes('pnpm install'), msg)
  } finally {
    drop(root)
  }
})

test('一个 TS 文件都没有：四个项目都跳过、不报错，退出码 0', { skip: !hasDeps }, () => {
  const root = fixture()
  try {
    const r = run(root)
    assert.equal(r.code, 0)
    assert.deepEqual(r.results.map((x) => x.status), ['skipped', 'skipped', 'skipped', 'skipped'])
    assert.ok(r.out.some((l) => l.includes('跳过 4') && l.includes('失败 0')), r.out.join('\n'))
  } finally {
    drop(root)
  }
})

test('core 的 .mts 被检查：对的通过；类型错的报 TS 错、退出码 1', { skip: !hasDeps }, () => {
  const good = "import { readFileSync } from 'node:fs'\nexport const s: string = readFileSync(new URL(import.meta.url), 'utf8')\nexport const label: 'ok' = 'ok'\n"
  const root = fixture({ files: { 'core/ok.mts': good, 'core/legacy.mjs': 'export function legacy(x) { return x + 1 }\n' } })
  try {
    const ok = run(root)
    assert.equal(ok.code, 0, ok.err.join('\n'))
    assert.deepEqual(ok.results.map((x) => x.status), ['ok', 'skipped', 'skipped', 'skipped'])

    put(root, { 'core/bad.mts': "export const n: number = 'not a number'\n" })
    const bad = run(root)
    assert.equal(bad.code, 1)
    assert.equal(bad.results[0].status, 'failed')
    assert.ok(bad.results[0].detail.includes('TS2322'), bad.results[0].detail)
    assert.ok(bad.out.some((l) => l.includes('失败 1')), bad.out.join('\n'))
  } finally {
    drop(root)
  }
})

test('界面项目 types: []：DOM 可用、Node 全局不可见；界面测试项目带 node 类型', { skip: !hasDeps }, () => {
  const root = fixture({ files: { 'web/src/dom.ts': "export const el: HTMLElement | null = document.getElementById('x')\n" } })
  try {
    const ok = run(root)
    assert.equal(ok.code, 0, ok.err.join('\n'))
    assert.deepEqual(ok.results.map((x) => x.status), ['skipped', 'ok', 'skipped', 'skipped'])

    // 同一份界面源码里写 Node 的 process：界面项目不该看得见它
    put(root, { 'web/src/uses-node.ts': "export const p: string = process.env.HOME ?? ''\n" })
    const bad = run(root)
    assert.equal(bad.code, 1)
    assert.equal(bad.results[1].status, 'failed')
    assert.ok(bad.results[1].detail.includes('process'), bad.results[1].detail)

    // 界面测试归另一个项目（带 node 类型）：process 看得见，通过
    rmSync(join(root, 'web', 'src', 'uses-node.ts'))
    put(root, { 'web/src/dom.test.ts': "import { test } from 'node:test'\nexport const p: string = process.env.HOME ?? ''\ntest('x', () => { void p })\n" })
    const tests = run(root)
    assert.equal(tests.code, 0, tests.err.join('\n'))
    assert.deepEqual(tests.results.map((x) => x.status), ['skipped', 'ok', 'ok', 'skipped'])
  } finally {
    drop(root)
  }
})
