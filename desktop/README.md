# Windows 桌面外壳（desktop）

`desktop/` 是枢间的 Electron 主进程、预加载桥、安装器和打包脚本。页面源在 `web/src/desktop/`，设计源在 `design/`，本目录不复制那些源；需要运行时产物由脚本生成。

## 运行结构

- `main.cts`：Electron 主进程。持有窗口、托盘、菜单、通知、数据位置、平台路径和外壳级功能（浏览器、翻译、用量密钥等）；窗口页面只能通过 `preload.cjs` 暴露的受限 API 请求核心，不直接获得核心令牌或原生会话标识。
- `core-host.cts`：受信父进程一侧，选择本机数据目录，用 `utilityProcess.fork` 启动 `core/entry.mts`，代理受限 HTTP/SSE、处理退避与单实例约束。
- `preload.cjs`、`permission-preload.cjs`、`connect-preload.cjs`：主页面和两个小窗口的窄桥。`desktop/approval/`、`desktop/connect/` 是独立页面源。
- `browser.cts`、`browser-page.cts`：共用浏览器。创建与用户窗口分开的会话和页签，按网站许可与成员占用情况执行核心转来的命令；用户可在窗口中接手，成员用完释放或到期收回。
- `data-location.cts`、`platform-paths.cts`、`binding.cts`：数据目录选择、发现或记住本机平台程序位置、维护受信绑定。
- `usage-keys.cts`：用户自行提供用量密钥时，用 Electron `safeStorage` 加密保存在外壳侧；普通页面与核心 HTTP 只看到有没有设置，不读回明文。
- `messages.cts`：由 `design/i18n/` 生成的主进程文案，不手改。`assets/` 同样是设计源生成物。

核心协议和通用类型分别见 [core/README.md](../core/README.md) 与 [shared/README.md](../shared/README.md)。

## 页面和图标生成物

以下文件不入库，由工具生成：

- `web/dist/desktop.js`、`web/dist/desktop-demo.js`
- `desktop/approval/dist/approval.js`
- `desktop/connect/dist/connect.js`
- `web/styles/tokens.css`、`web/src/desktop/themes-data.ts`
- `web/src/desktop/icons.ts`、`looks-art.ts`、`looks-agents.ts`、`desktop/messages.cts`
- `desktop/assets/icons/*.svg`、`desktop/assets/png/*.png` 等设计资产副本

`tools/build-ui.cts` 用 esbuild 把 TypeScript 页面打成浏览器可加载的 ESM bundle；未压缩也不混淆。正常用 `pnpm --dir desktop start` 时主进程先构建页面；只改界面时可以运行 `watch-ui` 后刷新。设计资产由仓库根目录的 `node tools/build-assets.mjs` 等生成器更新，详见 [design/README.md](../design/README.md)。

## 安装器

`tools/pack.mjs` 先构建页面，再调用 `tools/app-files.mjs` 从一个固定入口列表沿着导入和页面引用收集应用所需文件。它不会把整个仓库或 `node_modules` 拷进安装包；测试、旧原型、设计源不随应用分发。Claude/DSH 的随包插件必须能被外部程序当普通文件读取，所以列为 asar 外；它们的文件也来自仓库自己。

接着由 electron-builder 打 x64 NSIS 安装器：

- 输出目录 `desktop/out/dist`，默认文件模板 `Pivoom-Setup-${version}.exe`；`--dir` 只得到未打包目录。
- 图标由 `desktop/assets/png/app-icon-{16,32,48,256}.png` 合成 `.ico`；安装器界面资源是 `desktop/installer/` 内的自绘位图和 NSIS 脚本。
- 只安装当前用户，可改安装位置由 `installer.nsh` 提供；卸载脚本也在同一文件，不能把测试过的开发卸载当成每个真实升级/覆盖安装组合都保证干净。
- 启用 Electron 的 asar 完整性、`onlyLoadAppFromAsar`，关闭通过环境以纯 Node 或 inspector 方式运行；删除 Electron 默认示例应用。保留中文、英文两种 Electron 语言包。
- **未配置签名。** 构建脚本设 `CSC_IDENTITY_AUTO_DISCOVERY=false`，不寻找签名身份；产物是未签名安装器，不应写成官方已签名发布版。

完整命令、依赖和已知未验证项统一放在 [docs/README.md](../docs/README.md#从源码运行和打包-windows-版)，避免两处步骤漂移。

## 检查

`desktop/tools/app-files.test.mjs` 检查安装文件收集规则；`desktop/tools/render-icons.cjs` 是重新渲染设计图标时使用的开发工具；`desktop/core-host.test.mjs`、`desktop/*.test.mjs` 和 `desktop/*.test.mts` 覆盖父进程协议、路径、数据位置、档案位置、安装脚本等。`desktop/test/` 是可由 Electron 驱动的窗口、浏览器、动效与折叠检查夹具，不是随包发布的应用代码。

这些测试不验证签名、真实平台每个版本或所有电脑上的安装/卸载组合。真实桌面联动脚本见 [tools/e2e/README.md](../tools/e2e/README.md)。
