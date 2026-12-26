#!/usr/bin/env node
// 推送前钩子安装脚本 —— 由用户自己决定装不装，本工具不会自动装。
//
//   node tools/install-pre-push.mjs           # 安装
//   node tools/install-pre-push.mjs --upgrade # 现有的若是本工具装的旧版，更新成最新版
//   node tools/install-pre-push.mjs --remove  # 卸载
//
// 装好后每次 git push 前会依次跑（任一步失败都拦住这次推送）：
//   1. node tools/leak-check.mjs --range origin/main..HEAD   公开仓泄露检查
//   2. node tools/typecheck-baseline.mjs --check             类型检查基线（只许降不许升）
//   3. node tools/typecheck.mjs                              类型检查（core / web / web-tests / desktop）
//
// 不会覆盖不是本工具装的钩子；--remove / --upgrade 也只认带 MARKER 的钩子。

import { execFileSync } from 'node:child_process'
import { writeFileSync, readFileSync, existsSync, unlinkSync, chmodSync, mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const MARKER = '# leak-check: 公开仓泄露自动检查（tools/install-pre-push.mjs 安装）'

export function hookScript() {
  return `#!/bin/sh
${MARKER}
# 依次：公开仓泄露检查 → 类型检查基线 → 类型检查。任一失败就挡住这次推送。
node "$(git rev-parse --show-toplevel)/tools/leak-check.mjs" --range origin/main..HEAD || {
  echo ""
  echo "推送被拦下：公开仓泄露检查未通过。处置办法见 tools/README-leak-check.md"
  exit 1
}
node "$(git rev-parse --show-toplevel)/tools/typecheck-baseline.mjs" --check || {
  echo ""
  echo "推送被拦下：类型检查基线未通过（有还没开类型检查的新文件，或基线被调高/改动）。说明见 tools/README-typecheck.md"
  exit 1
}
node "$(git rev-parse --show-toplevel)/tools/typecheck.mjs" || {
  echo ""
  echo "推送被拦下：类型检查未通过（先看上面的报错；未装依赖先 cd desktop && pnpm install）。说明见 tools/README-typecheck.md"
  exit 1
}
`
}

function findHook() {
  const repo = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim()
  // 用 git rev-parse --git-path hooks：在主仓库和 linked worktree 里都指向真正生效的 hooks 目录。
  const hooksRel = execFileSync('git', ['rev-parse', '--git-path', 'hooks'], { cwd: repo, encoding: 'utf8' }).trim()
  return { repo, hooks: resolve(repo, hooksRel), hook: join(resolve(repo, hooksRel), 'pre-push') }
}

export function main(argv = process.argv.slice(2)) {
  const { hook: HOOK } = findHook()

  if (argv.includes('--remove')) {
    if (existsSync(HOOK) && readFileSync(HOOK, 'utf8').includes(MARKER)) {
      unlinkSync(HOOK)
      console.log('已卸载 pre-push 钩子。')
    } else {
      console.log('没有本工具装的 pre-push 钩子，未改动。')
    }
    return 0
  }

  if (existsSync(HOOK)) {
    if (argv.includes('--upgrade')) {
      const current = readFileSync(HOOK, 'utf8')
      if (current.includes(MARKER)) {
        writeFileSync(HOOK, hookScript(), 'utf8')
        try { chmodSync(HOOK, 0o755); } catch { /* Windows 上不需要 */ }
        console.log('已把本工具装的 pre-push 钩子更新为最新版（泄露检查 → 类型检查基线 → 类型检查）。')
        return 0
      }
    }
    console.log('已存在 pre-push 钩子，本工具不覆盖别人的钩子。要装请先手动移走它（若是本工具装的旧版，可用 --upgrade 更新）。')
    return 1
  }

  const { hooks: HOOKS } = findHook()
  mkdirSync(HOOKS, { recursive: true })
  writeFileSync(HOOK, hookScript(), 'utf8')
  try { chmodSync(HOOK, 0o755); } catch { /* Windows 上不需要 */ }
  console.log('已安装 pre-push 钩子（泄露检查 → 类型检查基线 → 类型检查）。卸载：node tools/install-pre-push.mjs --remove')
  return 0
}

function invokedDirectly() {
  const arg = process.argv[1]
  if (!arg) return false
  return resolve(arg).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase()
}

if (invokedDirectly()) process.exit(main())
