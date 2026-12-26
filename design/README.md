# 设计源文件（design）

这个目录保存枢间界面的源资产；当前只有 Windows Electron 客户端消费它们，并没有已经完成的 macOS、iOS、Android 或官网客户端。生成后的 TS、CSS、PNG 才是运行物，源目录本身不原样打进安装包。

## 现有内容

| 路径 | 内容 | 生成 / 使用位置 |
| --- | --- | --- |
| `tokens/themes.tokens.json` | W3C Design Tokens 形式的主题变量 | `tools/build-tokens.mjs` → `web/styles/tokens.css`、`web/src/desktop/themes-data.ts` |
| `tokens/theme-layouts.json` | 各主题在桌面界面上的语义版式配置 | 与主题生成、校验及界面一起使用 |
| `icons/ui/` | 67 枚 16×16 界面图标 SVG 及 manifest | `tools/build-assets.mjs` → `web/src/desktop/icons.ts` |
| `icons/brand/` | 13 枚应用、托盘状态、通知叠加图标 SVG | `tools/build-assets.mjs` → `desktop/assets/icons/` 与 `web/assets/app-icon.svg`；PNG 由桌面图标渲染工具生成 |
| `avatars/art/` | 12 枚自绘小伙伴/小物件头像 | `tools/build-assets.mjs` → `web/src/desktop/looks-art.ts` |
| `avatars/agents/` | 18 枚模型/平台品牌示意标识 | `tools/build-assets.mjs` → `web/src/desktop/looks-agents.ts`；出处和许可见 [THIRD-PARTY-NOTICES.md](../THIRD-PARTY-NOTICES.md) |
| `avatars/manifest.json` | 两组内置头像的清单与显示名 | 资产生成器、测试和界面共用 |
| `i18n/<语言>/<区域>.json` | 中文、英文界面文字 | 见 [i18n/README.md](i18n/README.md)；不是图标资产生成器的一部分 |

具体数量以本页核对时的文件数和 manifest 为准；测试会防止清单漏项或生成物与源不同步。界面图标、主题、头像和图标都是枢间自己绘制的说法只适用于上述 `ui`、`brand`、`art` 来源；`agents` 来自 LobeHub 并以 MIT 使用，其商标归各平台。

## 绘制与维护约定

- **界面图标**：统一 `viewBox="0 0 16 16"`，`fill="none"`、`stroke="currentColor"`、`stroke-width="1.5"`，圆头圆角；不写死颜色，由主题继承。改完在 `icons/ui/manifest.json` 登记。
- **应用与托盘图标**：应用标识为矢量源；托盘有明、暗两套状态和多尺寸 PNG。它们不应当由页面运行时临场改色。源文件在 `design/icons/brand/`，不要只改 `desktop/assets/` 或页面里的生成物。
- **内置头像**：统一 `viewBox="0 0 32 32"`，只用基础几何图形，不带脚本、外链、字体、滤镜或事件属性；`art` 自带底色，`agents` 使用 `currentColor`，界面上的色相由用户选择。内置的只是图示，不把第三方社区头像打包。
- **主题**：变量遵循 `$type` / `$value`；主题可读性和对比度由测试校验。新增动效倍率时同步主题动效配置，不要只改一个生成物。

## 改完后同步

在仓库根目录运行：

```powershell
node tools/build-assets.mjs
node tools/build-tokens.mjs
node tools/build-i18n.mjs
node tools/build-assets.mjs --check
node tools/build-tokens.mjs --check
node tools/build-i18n.mjs --check
node --test web/src/desktop/looks.test.mts web/src/desktop/theme.test.mts web/src/desktop/motion.test.mjs
```

`build-assets.mjs` 读取 `design/` 的清单与 SVG，生成运行时代码和图标副本；`build-tokens.mjs` 从主题源生成 CSS 和数据表；`build-i18n.mjs` 检查各语言区域、键和占位符一致后生成消息表。生成文件标有 AUTO-GENERATED，不要手改或用别的生成器覆盖。重新生成 PNG 图标或安装器位图属于设计发布步骤，源 SVG 改动后还应按 [desktop/README.md](../desktop/README.md) 的打包流程验证产物；仅改文档不会自动重打安装包。

## 其他平台

当前没有导出 Swift、Kotlin 或官网组件，也没有已验证的非 Windows 消费端。若以后要做，应从这些源重新生成目标平台格式并增加实际产品支持，不能仅凭这里的 SVG 说那些平台已经可用。
