#!/usr/bin/env node
// tools/typecheck.mjs —— 依次跑各类型检查项目，汇总退出码。
//
//   node tools/typecheck.mjs
//
// 项目顺序：core → web（界面源码，types: []，不带 node 类型）→ web-tests（界面测试，带 node 类型）→ desktop。
// - 一个输入文件都没有的项目：tsc 会报 TS18003 "No inputs were found in config file"，这里当作「跳过」，不算失败。
// - desktop 项目现在不开 checkJs；.cjs 以后逐个加 `// @ts-check`，再加进 desktop/tsconfig.json 的 include。
// - TypeScript 从 desktop/package.json 解析（desktop/node_modules 里的 typescript@7.0.2），不依赖全局 tsc。
// - 退出码：0 全部通过（含跳过）；1 有项目报错；2 环境问题（缺依赖、配置缺失等）。

import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
export const REPO_ROOT = resolve(HERE, '..')

export const PROJECTS = [
  { name: 'core', config: 'core/tsconfig.json' },
  { name: 'web', config: 'web/tsconfig.json' },
  { name: 'web-tests', config: 'web/tsconfig.test.json' },
  { name: 'desktop', config: 'desktop/tsconfig.json' },
]

export const DEPS_HINT = [
  '类型检查需要 desktop 的开发依赖：typescript@7.0.2、@types/node@24.19.5（只进 devDependencies，不随安装包发布）。',
  '安装：在仓库根目录运行  cd desktop && pnpm install',
].join('\n')

export function resolveTypeScript(root = REPO_ROOT) {
  const require = createRequire(join(root, 'desktop', 'package.json'))
  const missing = []
  let tsc = null
  try {
    tsc = join(dirname(require.resolve('typescript/package.json')), 'lib', 'tsc.js')
  } catch {
    missing.push('typescript')
  }
  try {
    require.resolve('@types/node/package.json')
  } catch {
    missing.push('@types/node')
  }
  return { tsc, missing }
}

export function runTypecheck(root = REPO_ROOT, { log = console.log, error = console.error } = {}) {
  const { tsc, missing } = resolveTypeScript(root)
  if (missing.length) {
    error(`没有找到依赖：${missing.join('、')}。`)
    error(DEPS_HINT)
    return { code: 2, results: [] }
  }
  const results = []
  for (const project of PROJECTS) {
    const config = join(root, ...project.config.split('/'))
    if (!existsSync(config)) {
      results.push({ ...project, status: 'failed', detail: '配置文件不存在' })
      error(`[失败] ${project.name}：找不到 ${project.config}`)
      continue
    }
    const r = spawnSync(process.execPath, [tsc, '-p', config, '--pretty', 'false'], {
      cwd: root,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    })
    const out = `${r.stdout ?? ''}${r.stderr ?? ''}`
    if (r.error) {
      results.push({ ...project, status: 'failed', detail: String(r.error.message ?? r.error) })
      error(`[失败] ${project.name}：没能启动 tsc：${r.error.message ?? r.error}`)
      continue
    }
    if (r.status === 0) {
      results.push({ ...project, status: 'ok' })
      log(`[通过] ${project.name}  (${project.config})`)
      continue
    }
    if (out.includes('TS18003') && out.includes('No inputs were found in config file')) {
      results.push({ ...project, status: 'skipped' })
      log(`[跳过] ${project.name}  还没有输入文件  (${project.config})`)
      continue
    }
    results.push({ ...project, status: 'failed', detail: out.trim() })
    if (out.trim()) error(out.replace(/\s+$/, ''))
    error(`[失败] ${project.name}  (${project.config})`)
  }
  const failed = results.filter((r) => r.status === 'failed')
  const ok = results.filter((r) => r.status === 'ok').length
  const skipped = results.filter((r) => r.status === 'skipped').length
  log(`类型检查汇总：通过 ${ok} · 跳过 ${skipped} · 失败 ${failed.length}`)
  if (failed.length) log(`失败的项目：${failed.map((r) => r.name).join('、')}`)
  return { code: failed.length ? 1 : 0, results }
}

function invokedDirectly() {
  const arg = process.argv[1]
  if (!arg) return false
  return resolve(arg).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase()
}

if (invokedDirectly()) {
  const i = process.argv.indexOf('--root')
  const root = i > 0 ? resolve(process.argv[i + 1] ?? '') : REPO_ROOT
  process.exit(runTypecheck(root).code)
}
