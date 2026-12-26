# 枢间（Pivoom）文档总目录

枢间把电脑上已有的 AI 拉进同一个小组：可以聊天，也可以把一件事交给成员，让它查资料、动文件、列步骤、交付，再由另一位没参与的成员核对。这里说的「成员」是各家平台里已经安装、由用户自己登录的 AI；枢间不包含模型权重，也不替用户购买账号。

最后核对：2026-12-26。产品还在第一版收尾阶段，**不是稳定版**。用户看到的 [README](../README.md) 和 [English README](../README.en.md) 是产品入口；本页给读源码、搭环境、查子系统的人用。

## 现在有什么

| 部分 | 在代码里的落点 | 说明 |
| --- | --- | --- |
| Windows 桌面外壳 | `desktop/`、`web/src/desktop/`、`design/` | 唯一已做的客户端。Electron 主进程、托盘、聊天与工作台页面、主题和语言包、安装程序脚本。 |
| 本机核心 | `core/entry.mts`、`core/host.mts` | 受信父进程启动的独立子进程；HTTP/SSE 只监听本机回环，SQLite 存状态。 |
| 房间与消息 | `core/rooms.mjs`、`ledger.mjs`、`history.mjs`、`dispatch.mjs` | 大厅、成员房间、用户和一位成员之间的私聊；点名、引用、附件、消息权限与投递。 |
| 成员回合 | `core/turns.mjs`、`native.mjs`、`sessions.mjs` | 把消息投影成一次有身份的回合；记录等待、暂停、停止、交付、未知结果和后续恢复。 |
| 任务与协作 | `core/claims.mjs`、`work-docs.mts`、`projects.mts`、`arrange.mts`、`board.mts` | 工作事项、要求与证据、分步计划、交付和独立核对；用户可记目标、待办和点子。 |
| 记忆与交接 | `core/memory.mjs`、`memory-tidy.mts`、`memory-organizer.mts`、`handover.mts` | 成员的工作/社交记忆卡、来源权限、整理与纠正；换会话时报告进度和下一步。 |
| 定时与主动协作 | `core/schedules.mts`、`talk.mts`、`interject.mts` | 定时叫醒和到点发表；成员之间的接话；满足条件时把新消息并入正在做的回合。 |
| 共用浏览器 | `core/browser.mts`、`desktop/browser.cts` | 成员只能在用户点过「成员可以用」的网站上，用自己的页签操作；桌面端实际持有浏览器窗口。 |
| 模型与用量 | `core/models.*`、`usage-*.mts`、`quota.mjs`、`desktop/usage-keys.cts` | 平台可用模型目录、成员/房间默认选择、各订阅或账户的用量读数与上限；不把未知写成 0。 |
| 本机翻译 | `core/translate.mts`、`web/src/desktop/translate.ts` | 用户点安装后才下载本机推理引擎和翻译模型；原文仍保留，译文另存展示。 |
| 公共接口与工具 | `shared/`、`tools/` | 核心、外壳、页面共用的类型；构建、泄露检查、类型基线和可选真机脚本。 |

这些是当前代码里的能力，不等于每项都在所有电脑上验证过。测试多用合成成员和模拟平台；实际能连到哪个平台，还取决于本机安装、登录、套餐和平台自身限制。

## 平台接入

成员必须由用户在本机已有的程序中授权。下表只说明仓库里有哪些实现，不表示某版本或某套餐一定支持相应接口。

| 平台 | 命令行会话 | 桌面程序里的会话 | 备注 |
| --- | --- | --- | --- |
| Codex | 有适配 | 此代码没有单独的桌面传输 | 作为独立命令行进程接入。 |
| Antigravity | 有适配 | 有桌面运行时和模型/用量读取 | 桌面联动的能力、授权和原始会话由用户本机程序决定。 |
| Claude Code | 有适配 | 有 Claude 桌面桥接 | 可安装随包的 Claude 插件；插件通过平台公开的钩子与枢间通信。 |
| DeepSeek Harness | 有适配 | 有桌面桥接与随包插件 | 桌面插件版本、核心协议需要匹配。 |
| WorkBuddy | 有专门适配 | 通过用户已打开的 WorkBuddy 对话框递话 | 由一个 Stop 钩子等待枢间消息；只在用户明确放行的房间工作，赚钱房间不允许放行。其平台条款只允许非商业用途。 |

WorkBuddy 的接入与其余平台不同：枢间不把 WorkBuddy 当作通用开放接口，只在一个由用户选定、已说第一句话的对话里，按顺序递一条、收回答复。关掉它后，未交出的消息可以等待重开；已经交给它的生成无法由枢间中止。枢间只负责本侧状态与重试，不能替用户确认第三方条款。

## 数据放在哪、什么会出网

- 房间、消息、附件索引、成员绑定、任务、记忆、草稿之外的持久状态都在本机核心数据库里；桌面版默认位于 Electron 的应用数据目录下 `core-v2`。应用也提供更换数据位置的入口，但真实数据换盘及完整卸载没有在发布前逐项验证。
- 成员说话、思考、调用它自己的工具时，内容照常经过对应平台的服务，并消耗用户在该平台的额度；本机保存不等于平台看不到。
- 翻译是唯一由枢间自己下载的大模型能力：用户点击安装后从项目代码列出的官方发布地址取引擎和模型，校验 SHA-256 后在本机运行，空闲退出子进程。它目前只为 Windows x64 定义了下载项，其他系统没有可用下载表。
- 浏览器页签使用桌面外壳里的独立会话；只有用户勾选允许的站点能由成员访问。没有经过真实网站登录后重启、发帖、盯新消息的全面保证，详见 [共用浏览器说明](#共用浏览器与已知边界)。
- 模型用量查询可能联系对应平台或用户自选的用量服务。用户自己填的用量密钥由系统安全存储加密；未启用时不凭环境外的文件去取账户密钥。

## 从源码运行和打包 Windows 版

这是给开发者和愿意自己编译的用户的操作说明，不是已经发布安装包的声明。以下命令在仓库根目录的 PowerShell 或终端里执行；目录里的 `desktop/node_modules`、`desktop/out` 和各页面的 `dist` 都是生成物，不入库。

### 需要准备

1. **Windows x64**。这是当前唯一组装和验证的目标。
2. **Node.js 24 或更新的可用版本**，以及随它可用的 Corepack / pnpm。核心使用 `node:sqlite`，不依赖外部数据库服务；测试用 Node 运行，桌面端由 Electron 自带运行时运行。
3. 能访问 npm 包源的网络，以下载构建工具和 Electron。构建锁文件是 `desktop/pnpm-lock.yaml`（lockfile v9）。
4. 若要真正让成员答题，还要另行安装、登录对应平台。仅编译界面不需要这些账号，也不应把账号密码写进仓库。

### 安装构建依赖

```powershell
corepack pnpm --dir desktop install --frozen-lockfile
```

如果本机用单独安装的 pnpm，把 `corepack pnpm --dir desktop` 换成等价的 `pnpm -C desktop` 即可。依赖只装在 `desktop/`：Electron 是运行时容器，esbuild 打页面包，electron-builder 组装 NSIS 安装器，TypeScript 做静态检查。打包脚本不会把 `node_modules` 当业务代码收进应用。

### 开发时启动

```powershell
corepack pnpm --dir desktop start
```

未打包启动时，外壳会先用 esbuild 生成页面脚本，再从 `desktop/` 启动 Electron；不需要手工先运行一次构建。界面开发可另开一个进程运行 `watch-ui` 并刷新窗口。应用会写入自己的用户数据目录；排查问题时不要拿正在使用的数据做实验。

### 构建安装包

```powershell
node desktop/tools/pack.mjs
```

或 `corepack pnpm --dir desktop run pack`。脚本依次：

1. 生成聊天、审批、连接页和仅演示页的浏览器脚本；
2. 清空 `desktop/out/app` 与 `desktop/out/dist`，按 `desktop/tools/app-files.mjs` 从入口顺着引用收集真正要发布的文件，避免把测试、旧原型和设计源文件带进去；
3. 从 `desktop/assets/png` 生成应用图标，把 `claude-plugins/` 与 `dsh-plugins/` 作为需要被外部程序直接读取的文件留在 asar 外；
4. 调用 electron-builder 生成 x64 NSIS 安装器。成功时在 `desktop/out/dist` 下，文件名形如 `Pivoom-Setup-<版本>.exe`；只想要未打包目录时加 `node desktop/tools/pack.mjs --dir`。

当前没有配置代码签名，脚本明确关闭自动查找签名身份。自己打出的包不是官方签名分发版；Windows 可能显示未知发布者。不要把它描述成已签名或已发布的稳定版。

### 更新生成物与提交前检查

改了设计源、语言包或主题后，用生成器同步，不要手改标了 AUTO-GENERATED 的文件：

```powershell
node tools/build-assets.mjs
node tools/build-i18n.mjs
node tools/build-tokens.mjs
node tools/build-assets.mjs --check
node tools/build-i18n.mjs --check
node tools/build-tokens.mjs --check
```

常用检查入口：

```powershell
node tools/typecheck.mjs
node tools/leak-check.mjs --all
node --test tools/leak-check.test.mjs
node --test core/workbuddy.test.mts
```

类型与泄露工具详见 [类型检查](../tools/README-typecheck.md) 和 [泄露检查](../tools/README-leak-check.md)。测试按子系统分文件，很多文件会启动真实子进程或模拟平台，全量耗时较长；只跑某个子系统时直接给 `node --test` 对应文件。真机脚本是选做且会碰真实安装的工具，先读 [e2e 说明](../tools/e2e/README.md)。

## 共用浏览器与已知边界

- 共用浏览器只有一个「当前使用者」。成员的请求带着核心记账的成员归属，不能自己指定别人；互斥、释放和过期收回由桌面外壳执行。浏览器页签的网站许可由用户设置。
- 没有逐项验证：英文版 Windows、别的电脑上首次安装、真实数据换盘、完整卸载后的残留清理、成员在公开网站发消息或登录状态在所有站点长期保持。
- 没有发布现成安装包，也没有 mobile、macOS 或 Linux 客户端实现；设计资产可复用，不等于那些客户端已经存在。
- 第三方平台的条款和模型配额由各自决定。特别是 WorkBuddy 的平台条款只许非商业用途；枢间在界面上把赚钱房间排除在外，但这不等于取得平台书面商用授权。
- 真实第三方 UI 的错误、额度耗尽、账户封禁、版本升级造成协议变化，只能由真机试验确认；仓库里的自动化通过不代表所有真实账号都通过。

## 文档怎么找

| 想了解 | 先读 |
| --- | --- |
| 产品或第一次使用 | 根目录 [README.md](../README.md) · [README.en.md](../README.en.md) |
| 核心结构、消息、回合、记忆、任务、私有边界 | [core/README.md](../core/README.md) |
| 模型选择、用量与本地计量 | [core/models.md](../core/models.md) |
| 桌面外壳、生成物和安装器 | [desktop/README.md](../desktop/README.md) |
| 设计资产与生成流程 | [design/README.md](../design/README.md) |
| 多语言文件 | [design/i18n/README.md](../design/i18n/README.md) |
| 共享类型 | [shared/README.md](../shared/README.md) |
| 工作文档的字段和可见性 | [docs/work-documents.md](work-documents.md) |
| 私人记忆整理的阶段记录 | [docs/memory-organizer-stage1.md](memory-organizer-stage1.md) |
| 第三方组件、图标、可选下载的声明 | [THIRD-PARTY-NOTICES.md](../THIRD-PARTY-NOTICES.md) |
| 类型检查、泄露检查、可选真机脚本 | [tools/README-typecheck.md](../tools/README-typecheck.md) · [tools/README-leak-check.md](../tools/README-leak-check.md) · [tools/e2e/README.md](../tools/e2e/README.md) |

以下材料是**历史资料，不是当前运行说明**，只为保留设计取舍与当时的取证：`ah01/`、`group/`、`web/README.md`、`docs/ah02/`、`BASELINE.md`，以及 `core/P1.md`、`core/core-p2.md`、`docs/合同-桌面会话接入-core-v0.1草稿.md`。旧代码样例、端口和验收编号可能已经变化；现在跑什么、看什么以本页和各子系统 README 为准。
