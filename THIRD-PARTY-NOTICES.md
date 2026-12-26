# 第三方组件与权利声明

适用范围：枢间（Pivoom）本仓库及其 Windows 安装包。项目自身按 Apache License 2.0 发布，全文见 [LICENSE](LICENSE)。本文件记录本仓库实际包含或运行时按用户选择取得的第三方材料；它不改变任何原权利人的许可。

核对日期：2026-12-26。核对依据是当前检出的源码、锁文件和上游官方仓库/模型卡。公开发布前，如果依赖版本或下载地址变化，应重新核对本文件。

## 随仓库或安装包存在的组件

| 组件 | 位置 / 用途 | 版本或来源 | 许可 |
| --- | --- | --- | --- |
| Electron | 桌面运行时；核心也由 Electron 的 utilityProcess 启动 | `desktop/package.json` 声明 `^45.6.2`，锁文件解析为 45.6.2 | MIT；分发包同时包含 Chromium、Node.js 等组件及各自第三方声明，见安装后 Electron 的 `LICENSE` / `LICENSES.chromium.html`。 |
| electron-builder | 构建时组装 NSIS 安装器，不是页面运行库 | `^26.18.0`，锁文件 26.18.0 | MIT；其构建工具链和 NSIS 工具的许可随上游包和生成物保留。 |
| esbuild | 构建时把页面 TypeScript 打成浏览器 bundle | `^0.28.2`，锁文件 0.28.2 | MIT；二进制分发所含 Go 等第三方组件按 esbuild 上游声明。 |
| TypeScript | 开发时类型检查 | `7.0.2` | Apache-2.0。 |
| @types/node | 开发时 Node 类型声明，不进入安装包 | `24.19.5` | MIT。 |

这些依赖是 `desktop/package.json` 的 devDependencies，由 pnpm 锁文件固定整棵依赖树。构建脚本只从仓库收集应用文件，不把 `node_modules` 当应用源复制；Electron 运行时本身仍随打包产物分发。上游包内若带独立 LICENSE/NOTICE，以包内文件为准。

## 平台和模型品牌图标

`design/avatars/agents/*.svg` 是供用户区分成员平台的单色示意图，生成后进入 `web/src/desktop/looks-agents.ts`。生成器 `tools/build-assets.mjs` 的授权头明确记录：图形取自 **@lobehub/icons-static-svg**（LobeHub，MIT，Copyright (c) 2023 LobeHub），枢间只把它们放到 32 单位网格并改成可由当前文字颜色着色。仓库没有记录所取上游包的精确版本号，因此不能声称与某个版本逐字节一致。

涉及 18 个标识：Claude、OpenAI、Codex、Gemini、Antigravity、DeepSeek、OpenCode、Kimi、通义千问、智谱 Z.ai、智谱清言、豆包、MiniMax、Grok、Cursor、Copilot、Ollama、Windsurf。**这些名称和图形属于各自权利人**，仅用于标识用户本机已有的平台或模型，不表示协作、赞助、隶属或对枢间的背书。若权利人要求更正展示方式，应按商标规范调整图标。

LobeHub 图标的 MIT 许可全文：

```text
MIT License

Copyright (c) 2023 LobeHub

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated
documentation files (the "Software"), to deal in the Software without restriction, including without limitation the
rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit
persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the
Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE
WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR
COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR
OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
```

`design/icons/ui/` 的 67 枚界面小图标、`design/icons/brand/` 的应用/托盘图标和 `design/avatars/art/` 的 12 枚小图，按仓库生成器注释是为 Pivoom 自绘的原创 SVG，未见第三方入库声明。社区头像包是用户自己导入的本地文件，不随仓库分发，其授权由导入者和原权利人决定。

## 用户选择安装时才下载的本机翻译组件

枢间仓库和安装包**都不含**下列模型或推理引擎。用户在设置里点安装后，`core/translate.mts` 才按代码中写明的地址下载，并用文件大小与 SHA-256 校验；不需要翻译时不下载、不启动。它们由枢间进程在本机调用，不是把内容发给枢间作者的服务器。

| 组件 | 取得位置 | 用途 | 许可与核对结果 |
| --- | --- | --- | --- |
| llama.cpp 官方 Windows Vulkan x64 二进制 `llama-b13368-bin-win-vulkan-x64.zip` | <https://github.com/ggml-org/llama.cpp/releases/tag/b13368> | 在本机运行 GGUF 翻译模型，提供文章所需的本地推理引擎及 `llama-server.exe` | 上游仓库 **ggml-org/llama.cpp** 为 **MIT**。压缩包解出的可执行文件和 DLL 还可能带入上游当时打包的 Vulkan、编译器运行库等组件；本仓库没有逐个拆包制作二进制级 SBOM，不把整个压缩包声称为单一 MIT。实际使用还取决于显卡/驱动是否支持其 Vulkan 方案；其他系统没有启用下载表。 |
| 腾讯 Hy-MT2-1.8B-GGUF，文件 `Hy-MT2-1.8B-Q4_K_M.gguf` | Hugging Face：<https://huggingface.co/tencent/Hy-MT2-1.8B-GGUF>；代码另列镜像 <https://modelscope.cn/models/Tencent-Hunyuan/Hy-MT2-1.8B-GGUF> | 用户要求时在本机翻译成员回复或思考；仅中、英两种界面语言有调用入口 | 官方 Hugging Face 模型 API/模型卡元数据于 2026-12-26 标注 `license: apache-2.0`，版权归 Tencent。下载的是官方仓库列出的 Q4_K_M 文件；Apache-2.0 全文随上游仓库的 `LICENSE.txt` 提供。镜像站点的文件由用户网络环境选择，代码靠同一固定 SHA-256 验证字节；本次未单独核验镜像页面条款。 |

这两个下载项目不是枢间可重新许可的代码；若上游撤下、改许可或更换二进制内容，用户安装可能失败或需更新本机版本。翻译模型和引擎各自的许可不自动覆盖枢间自身代码，也不表示腾讯或 ggml 为枢间背书。

## 运行环境、平台服务与商标

- Node.js、SQLite 等以 Electron/系统自带运行时形式使用，未作为独立库复制进业务源码。它们的版权声明由 Electron 分发包及 Node.js 上游提供；本仓库不另行重许可。
- Codex、OpenAI、Claude、Anthropic、Antigravity、Gemini、Google、DeepSeek Harness、DeepSeek、WorkBuddy、腾讯、Kimi、通义千问、智谱、MiniMax、Grok、Cursor、Copilot、Ollama、Windsurf 等名称、服务、模型与商标属于各自权利人。枢间只是调用用户已有程序的本地工具，与这些公司没有隶属、合作、代理或背书关系。
- 成员输出、各平台软件及模型、用户自选账户的用量数据仍受各自服务条款、隐私政策和额度规则约束。根目录 [README](README.md) 的产品边界和 [docs/README.md](docs/README.md) 的平台说明不构成法律保证；需要商用或再分发第三方组件时，应另行核对对应版本的许可证与条款。
