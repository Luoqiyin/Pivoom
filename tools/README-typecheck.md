# 类型检查工具

`tools/typecheck*.mjs` 给枢间从 JavaScript 迁到 TypeScript 的过程做静态检查。工具和配置在 2026-12-26 核对时已实际包含四类项目；不再是「一个 TS 文件都没有」的初始状态。具体文件集合与当前基线以脚本和 `tools/typecheck-baseline.json` 为准。

## 依赖和配置

类型检查器不从全局 PATH 找 `tsc`，而是通过 `createRequire` 从 `desktop/package.json` 解析：

- `desktop/node_modules/typescript`（package 精确版本 7.0.2）
- `desktop/node_modules/@types/node`（24.19.5）

未安装依赖时工具会说明缺什么并退出 2，不会假称通过。安装方式见 [文档总目录](../docs/README.md#从源码运行和打包-windows-版)。

| 项目 / 配置 | 检查范围 | 要点 |
| --- | --- | --- |
| `core/tsconfig.json` | `core/**` 的 `.mts/.cts/.ts`，可引用 `shared` 类型 | `NodeNext`、`ES2023`、Node 类型；`allowJs: true, checkJs: false` 兼容迁移期调用未迁的 JS。 |
| `web/tsconfig.json` | `web/src/**`、`shared/**`、`desktop/approval/**`、`desktop/connect/**` 的 TS | 浏览器 `ESNext/Bundler`，`types: []`，不让 Node 类型污染界面；排除测试。 |
| `web/tsconfig.test.json` / tool 中的 `web-tests` | 界面测试 TS | 继承浏览器配置，单独加 Node 类型。 |
| `desktop/tsconfig.json` | `desktop/**` 的 `.mts/.cts/.ts` 和列入的预加载 `.cjs`；排除两个页面目录 | `NodeNext`、Node 类型；普通 CJS 仍未全开 `checkJs`，按文件加 `@ts-check` 并列入 include。 |

公共选项在 `tsconfig.base.json`：严格检查、只擦除型语法、显式扩展名导入等。不要把 Node 类型加进浏览器项目来消错；那会掩盖运行时不存在 Node API 的问题。

## 命令

```powershell
node tools/typecheck.mjs                  # 汇总全部项目：0 通过，1 有类型错误，2 缺依赖/配置
node tools/typecheck-baseline.mjs         # 查未纳入检查的基线（也可直接用 --check）
node tools/typecheck-baseline.mjs --write # 只允许把基线往下降
node --test tools/typecheck.test.mjs tools/typecheck-baseline.test.mjs
```

直接运行 `node tools/typecheck.mjs` 前需要装好 `desktop` 开发依赖；这会实际调用 tsc，不只检查文件是否存在。`typecheck-baseline.test.mjs` 等使用合成文件验证工具规则，不必先把真实业务全改完。

## 只许变好的基线

`tools/typecheck-baseline.json` 记尚未受检的 JS/CJS、`@ts-nocheck` 或不在 include 的 TS。核对时读数（2026-12-26）：总数 **97**，其中 core **45**、web **40**、desktop **12**。这是迁移进度快照，不是产品功能缺口清单；迁移完成后工具会更新它。

- 当前未受检集合必须是基线 `unchecked` 的子集。新增未检查文件、把已检查文件换成新的未检查文件、或手工放大基线，都应失败。
- 基线带计数和摘要，直接手改 JSON 会被判无效；恢复请从提交取回原件。
- `--write` 只允许缩小集合，遇到基线外新文件会拒绝且不改文件。
- 每次报告还会列出显式 `any`、忽略指令等统计，供迁移跟进，不凭这个启发式数字声称类型安全已达成。

## 推送前钩子

`node tools/install-pre-push.mjs` 安装的钩子按顺序运行泄露检查和类型检查。`--upgrade` 只升级本工具带标记的旧钩子，`--remove` 只去本工具安装的钩子；不覆盖别人已有钩子。钩子依赖 `node` 在 PATH，适用 linked worktree 时用 Git 的真实 hooks 路径。是否安装是可选的，公开提交前的 CI/人工仍应显式运行工具。
