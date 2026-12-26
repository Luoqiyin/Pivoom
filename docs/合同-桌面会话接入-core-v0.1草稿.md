# core ↔ 界面合同 · 桌面会话与统一权限（v0.1 草稿）

> **历史设计草稿。** 本文保留桌面会话、审批卡与能力表的设计过程；其中「尚待验证」「只剩某项」之类状态是当时阶段结论，不是当前实现清单。当前结构见 [docs/README.md](README.md) 和 [core/README.md](../core/README.md)。

> 第 0 步合同，第 1 步补上可选 `expectedLabel / actualLabel` 并接入能力表实响应。类型在 `shared/session-contract.mts`，同时从 `shared/index.mts` 导出，全部 `export type` / `interface`，没有任何运行代码。
> **状态（第 6 步完成时）**：`sessionContracts` 仍只有 `agy/desktop` 一行；清单、新建、改名、发送文本、三类 media 附件、`approvals.observe/respond`、`conversationPolicy.readPreset/writePreset` 均 `supported`，只剩 `cancel` `disabled`。第 2–5 步见 §8–§11；第 6 步新增把已加载桌面对话绑定为房间成员的 `desktopMemberBind` / `desktopMemberUnbind`，成员消息走既有 Dispatch/Turns 投影与收件箱，入站审批按该成员唯一的四档裁决（full 自动允许、observe 自动拒绝、limited/trusted 目前对可见请求保守询问）。直接 surface 通道仍保留，两者共用同一底层发送/审批实现与卡表。真实第 6 步尚待整合的人验证。

## 1. 能力表：`CoreSurfaceContract`

一个 `(platform, surface)` 一条。`surface: 'cli' | 'desktop'`，不按平台名猜能力。

| 字段 | 类型 | 含义 |
|---|---|---|
| `schemaVersion` | `1` | 合同版本，后续破坏性改动才升级。 |
| `provider` | `string` | 稳定 provider id，如 `antigravity.desktop`；仅诊断/调试，不放程序路径、凭据。 |
| `platform` | `string` | 平台标识。 |
| `surface` | `'cli' \| 'desktop'` | 命令行或平台自己的桌面程序。 |
| `availability` | `CoreSurfaceAvailability` | 这个 surface **现在**是否可用。`state` 为 `available / connecting / unavailable`；只有 `unavailable` 带 `reason`。 |
| `capabilities` | `CoreCapabilitySet` | 经证据证实的能力声明，连不上时仍保留声明供界面稳定布局。 |
| `attachmentLimits` | `CoreAttachmentLimits \| null` | 该 surface 的外发附件限制；没有媒体附件通道则 `null`。 |

### 1.1 单项能力 `CoreCapability`

```ts
type CoreCapability =
  | { state: 'supported'; reason: null }
  | { state: 'unavailable' | 'unverified' | 'disabled'; reason: CoreCapabilityReason }
```

- `supported`：已由对应 provider/版本的证据证明「能做」，所以 `reason` 必须 `null`。**不代表已连上**；页面可否点击还要看 `availability.state === 'available'`。
- `unavailable`：该 surface 没有/当前不能提供。
- `unverified`：有说法但未在该 provider/版本证实，界面只能只读/禁用，不放可点按钮。
- `disabled`：存在但被关闭或被策略禁止。
- 非 `supported` 必须有 `reason: { code, detail }`。`detail` 是 core 已清洗过的短句或 `null`，不含原始平台错误、账号、token、路径；界面可直接展示 `detail`，按 `code` 做稳定样式。

`CoreCapabilitySet` 的全部键（每个值都是上面的 `CoreCapability`）：

| 键 | 能力 |
|---|---|
| `listLoaded` | 列当前程序**已加载**的对话（不是全部历史）。 |
| `create` | 新建对话。 |
| `rename` | 给对话改名并读回。 |
| `sendText` | 向绑定对话发送文本、回收正式回复。 |
| `attachments.image` / `.video` / `.text` | 分别声明的图片 / 视频 / 文本附件能力；不互相代替。 |
| `approvals.observe` | 观察原生 permission 等待。 |
| `approvals.respond` | 对等待中的原生请求回应（一次 allow/deny）；必须与 observe 分开声明。 |
| `conversationPolicy.readPreset` | 读该对话的原生权限档。 |
| `conversationPolicy.writePreset` | 写该对话的原生权限档并读回。 |
| `cancel` | 中途取消；第一版 Antigravity 为 `unverified`，不开放。 |

### 1.2 原因码 `CoreCapabilityReasonCode`

| `code` | 含义 |
|---|---|
| `switch_off` | 桌面联动开关关着。 |
| `not_connected` | 尚未连接。 |
| `not_installed` | 没找到程序/提供者。 |
| `app_not_running` | 桌面程序没在运行。 |
| `unreachable` | 本机服务连不上。 |
| `version_unsupported` | 只发现未证实/不支持的版本。 |
| `unsupported_on_surface` | 这个平台/接口没有该能力。 |
| `not_verified` | 声称有，但该 provider/版本没有证据，第一版不放行。 |
| `disabled` | 被关闭或策略禁止。 |
| `unknown` | 无法安全确定原因。 |

**界面判定**：只有 `availability.state === 'available'` 且对应能力 `state === 'supported'` 才可点；否则显示禁用态与原因，不用「平台名是 Antigravity」推断按钮。

## 2. 附件限制：`CoreAttachmentLimits`

只用于第一版的 repeated `media` 数组附件。界面拿本地文件做选择/预览/大小校验，核心负责在内存编码并发送；不在页面构造 base64 请求。

| 字段 | 类型 | 含义 |
|---|---|---|
| `transport` | `'media'` | 唯一附件通道是 `media` 数组；`images` 字段永不发。 |
| `maxFilesPerMessage` | `number` | 一条消息所有类型合计的最多文件数。 |
| `maxMessageBytes` | `number` | 一条消息全部附件原始文件字节数之和上限（不是 base64 长度）。 |
| `image` | `{ mimeTypes: string[]; maxBytes: number }` | 接受的原图 MIME 类型、单文件原始字节上限。能力不支持时数组空、上限 0。 |
| `video.maxBytes` / `video.mimeTypes` | 同上 | 视频单文件上限、类型。 |
| `video.maxDurationSeconds` | `number` | 视频最长整秒数；不支持时 0。 |
| `text.mimeTypes` / `text.maxBytes` | 同上 | 文本文件接受类型和单文件字节上限。 |

注意：这些是 core 对外承诺并会自己校验的**保守限制**，不是宣称平台极限。S0 只实测了很小的 PNG、1 秒小 MP4 和短 txt，所以第一版必须给有限值且明确报不支持原因，不能写「任意大小/格式都行」。

## 3. 权限状态：`CorePermissionStatus`

每个由枢间管理的平台对话一份。字段名固定为整合阶段约定的五个：

```ts
interface CorePermissionStatus {
  state: 'managed' | 'changed_by_user' | 'unknown' | 'unavailable'
  expected: string | null
  actual: string | null
  expectedLabel?: string | null
  actualLabel?: string | null
  platformLooser: boolean | null
  warning: string | null
}
```

| 字段 / 状态 | 含义与界面用法 |
|---|---|
| `state: 'managed'` | core 曾写入该对话预设，最近读回 `actual === expected`。只是基线一致，平台仍可能原生自动放行某些动作；看 `platformLooser`。 |
| `state: 'changed_by_user'` | 读到原生值与 core 对该对话的预期不同，通常是用户自己改了。提示档位被改，列预期/实际；**不静默改回**，只有用户明确点恢复才再写一次。 |
| `state: 'unknown'` | 没建立过基线（不是 core 管的），或响应没有该字段、可能继承平台全局。不能当作已管理/已收紧。 |
| `state: 'unavailable'` | 这个 provider 不能读写对话预设，或本次读取失败/不支持。显示原因，不伪装有基线。 |
| `expected` | core 最近一次自己写入并读回的原生值，作为基线；没有基线为 `null`。Antigravity 第一版是界面实际存的 Request Review 值 **`AGENT_PERMISSION_PRESET_DEFAULT`**。不是枢间四档名。 |
| `actual` | 最近一次从只读摘要观察到的原生值；缺失/读不到为 `null`。Antigravity 必须从 GetAll 摘要读，product GetConversation 不带它。界面原样显示，不解析/拼造枚举。 |
| `expectedLabel` / `actualLabel` | **可选**，由 core 给出的、人能看懂的原生档位名（如 `AGENT_PERMISSION_PRESET_DEFAULT` → `Request Review`）；没有标签填 `null`（字段省略时界面同样按没有处理），此时显示对应原值。界面不自己维护原生枚举翻译表。 |
| `platformLooser` | `true`：已知平台会自动放行某些枢间该档应拒绝或要先问的操作；`false`：仅在已知不比枢间松时；`null`：无法判断，别显示成「管住了」。 |
| `warning` | 给用户看的整句提示，界面原样显示；无则 `null`。为 `true` 时**必须包含**固定句 **「平台的设置比枢间松，枢间管不住」**。`changed_by_user` 本身另有档位被改提示；两种同时成立则 `warning` 包含两件事。 |

第一版的诚实边界：平台全局档读不到，也不写。只能逐对话写 core 管理的值并读回；用户后来把该对话改宽，由 `actual !== expected` 检出。若 `expected`/`actual` 一致但平台仍自动做了枢间不会允许的事，`platformLooser` 仍为 `true` 并带同一句警告。

## 4. 统一审批卡：`CoreApprovalCard`

`CoreApprovalCard` 是现有 `InboxItem` 的 `kind:'approval'` 分支加上桌面原生请求需要的展示/动作字段，仍显示在现有「待我处理」；**没有单独审批开关，也没有“永远允许”**。

现有 Inbox 字段沿用 snake_case，页面已有的审批卡/计数可直接用：

| 字段 | 类型 | 含义 |
|---|---|---|
| `item_id` | `string` | 这条待办的稳定不透明句柄，也是允许/拒绝要提交的 id。不解析、不拿它显示、不当原生轨迹 id。 |
| `kind` | `'approval'` | 复用现有审批类型。 |
| `reason` | `'permission_requested'` | 现有审批原因。 |
| `space_id` / `member_id` / `attempt_id` / `message_id` | 相应不透明 Id | 归属哪个房间、成员、尝试、消息；用于跳转/关联，不用于猜原生身份。 |
| `created_at` | `Time` | 进入待办的时间（ISO 8601）。 |

新增的展示/动作字段：

| 字段 | 类型 | 含义 |
|---|---|---|
| `platform` | `string` | 哪个平台发起的请求。 |
| `surface` | `'cli' \| 'desktop'` | 来自命令行还是平台桌面程序。 |
| `tool` | `string` | core 归一化后的工具/动作种类，给界面选图标/动词，例如运行命令；不是原始 native tool 名。 |
| `title` | `string` | 卡片短标题：要批准的是什么。 |
| `detail` | `string` | 已安全整理的请求详情（目标/动作等），可直接展示；可能很长时由 core 限长，不放 token/原始原生 payload。 |
| `note` | `string` | 原生说明或空串 `''`；只作补充文字。 |
| `actions.allow` / `actions.deny` | `boolean` | 当前卡片是否提供就地「允许」「拒绝」。第一版桌面原生请求两者都 `true`；若某 surface 只有原窗口能允许，则 `allow:false` 仅保留它能做的动作。 |
| `scope` | `'once'` | 永远只是这一个仍等待的请求一次；没有 always、没有记住/永久放行选项。 |

`CoreApprovalAnswer = 'allow' | 'deny'` 是仅有的两种回应。界面不接触原生 `trajectoryId`、`stepIndex`、`cascadeId`、challenge、权限回调或 Handle 请求体；这些由 core 保存并在回应前重新核对仍等待、归属与摘要一致。卡片消失/开关关/会话结束即不可再答；返回结果不明时显示无法确认、**不提供重试按钮**。自动放行的请求不生成卡片；到「待我处理」的就是该成员档位判定为要问用户的请求。

## 5. 假数据示例（不是实际 core 输出）

```ts
import type {
  CoreApprovalCard, CorePermissionStatus, CoreSurfaceContract,
} from '../shared/session-contract.mts'

const antigravityDesktop: CoreSurfaceContract = {
  schemaVersion: 1,
  provider: 'antigravity.desktop',
  platform: 'agy',
  surface: 'desktop',
  availability: { state: 'available', reason: null },
  capabilities: {
    listLoaded: { state: 'supported', reason: null },
    create: { state: 'supported', reason: null },
    rename: { state: 'supported', reason: null },
    sendText: { state: 'supported', reason: null },
    attachments: {
      image: { state: 'supported', reason: null },
      video: { state: 'supported', reason: null },
      text: { state: 'supported', reason: null },
    },
    approvals: {
      observe: { state: 'supported', reason: null },
      respond: { state: 'supported', reason: null },
    },
    conversationPolicy: {
      readPreset: { state: 'supported', reason: null },
      writePreset: { state: 'supported', reason: null },
    },
    cancel: { state: 'unverified', reason: { code: 'not_verified', detail: '2.42 的中途取消尚未实测' } },
  },
  attachmentLimits: {
    transport: 'media',
    maxFilesPerMessage: 4,
    maxMessageBytes: 20 * 1024 * 1024,
    image: { mimeTypes: ['image/png', 'image/jpeg', 'image/webp'], maxBytes: 8 * 1024 * 1024 },
    video: { mimeTypes: ['video/mp4', 'video/webm'], maxBytes: 10 * 1024 * 1024, maxDurationSeconds: 30 },
    text: { mimeTypes: ['text/plain'], maxBytes: 256 * 1024 },
  },
}

const permissionOk: CorePermissionStatus = {
  state: 'managed', expected: 'AGENT_PERMISSION_PRESET_DEFAULT', actual: 'AGENT_PERMISSION_PRESET_DEFAULT',
  expectedLabel: 'Request Review', actualLabel: 'Request Review', platformLooser: null, warning: null,
}
const permissionChanged: CorePermissionStatus = {
  state: 'changed_by_user', expected: 'AGENT_PERMISSION_PRESET_DEFAULT', actual: 'AGENT_PERMISSION_PRESET_TURBO',
  expectedLabel: 'Request Review', actualLabel: 'Turbo', platformLooser: true,
  warning: '这个对话的权限档位已被修改。平台的设置比枢间松，枢间管不住',
}

const card: CoreApprovalCard = {
  item_id: 'opaque-item-id', kind: 'approval', reason: 'permission_requested',
  space_id: 'space-id', member_id: 'member-id', attempt_id: 'attempt-id', message_id: 'message-id',
  created_at: '2026-12-19T00:00:00.000Z', platform: 'agy', surface: 'desktop',
  tool: 'run_command', title: '在临时目录运行一条命令', detail: 'curl 访问本机回环地址并写入临时文件',
  note: '', actions: { allow: true, deny: true }, scope: 'once',
}
```

上面附件上限数字只是**假数据示例**，真正数值由第一版 core 配置决定并随能力表返回。`platformLooser: null` 在 `managed` 时表示尚未能判断该档原生自动放行是否超出枢间；不能把它当 `false` 展示成确认管住。

## 6. 第一版边界提醒

- 只有实测能力可 `supported`：列表仅已加载；图片/视频/txt 走 repeated `media`；观察和回应用实测结果；读/写对话预设可用，但正式写值按界面实际存值，`DEFAULT` 与 `REQUEST_REVIEW` 行为等价另验。
- 全局平台档读不到，不提供字段；取消未测，`cancel` 先 `unverified`。`images` 字段、永久允许、重试未知回应都不在合同里。
- 这些类型是界面假数据的唯一来源。core 实现时若需要增减或改含义，先同步界面并更新本文件/类型，不静默漂移。

## 7. 第 1 步已接实的 core 读取面（历史；当前能力状态见 §8）

- `shared/index.mts` 的 `CoreCalls` 新增只读 `sessionContracts: [{}, CoreSurfaceContracts]`；shell/preload 已透传 `desktop.core.sessionContracts({})`（可选无参数），HTTP 为 `GET /api/v2/session-contracts`。
- 当前返回 `surfaces` 只有一行：`provider:'antigravity.desktop', platform:'agy', surface:'desktop'`。注册表按 `(platform,surface)` 是通用结构，旧 CLI 仍走原 `/platforms`、`native` 等接口，不改行为，也还没被冒充成新合同里的 supported 行。
- `availability` 来自真实 `desktop.link` 状态：开关关→`{state:'unavailable',reason:{code:'switch_off',detail:null}}`；已开且该代连接检查未结束→`{state:'connecting',reason:null}`；连上→`{state:'available',reason:null}`；失败→`unavailable`（`app_not_running` / `unreachable` 等）。
- 第 1 步交付时每个能力都是 `disabled`；第 2 步把 listLoaded/create/rename/sendText 改为 `supported`（§8）；第 3 步把 attachments.image/video/text 改为 `supported` 并填 `attachmentLimits`（§9）；第 4 步把 approvals.observe / respond 改为 `supported`（§10）；第 5 步把 conversationPolicy.readPreset / writePreset 改为 `supported`（§11）。只剩 cancel 为 `disabled`。界面用 `state==='supported' && availability.state==='available'` 控制可点。
- 原生档位显示名：core 提供 `nativePermissionPresetLabel(platform,value)`，Antigravity 已知映射为 `AGENT_PERMISSION_PRESET_DEFAULT` / `..._REQUEST_REVIEW`→`Request Review`、`..._AUTO`→`Auto`、`..._TURBO`→`Turbo`；其它未确认值返回 `null`，未来权限状态实际发出时分别填入 `expectedLabel` / `actualLabel`，界面显示原值。

## 8. 第 2 步：清单、新建、改名、文本闭环（已接实）

本步是 core 的直接 `surface*` 调用，shell 与 preload 已透传；还没有改既有房间消息/成员派发流水线来消费这些调用。界面可通过下列真实调用完成一组桌面对话操作；文本回复从 `surfaceSendText` 的返回值取得，不经旧 CLI 路由，关开关不会回退到 CLI。

### 8.1 调用表与 HTTP 映射

第 2 步 `CoreCalls` 新增四项，输入字段是 camelCase（原有旧调用仍保持原命名）；第 3 步扩展 `surfaceSendText` 并再加三项 staging，见 §9：

| CoreCalls 名称 | 输入 | 响应（CoreCalls 的 data） | HTTP（`/api/v2` 下） |
| --- | --- | --- | --- |
| `surfaceConversations` | `{platform,surface}` | `CoreConversationList` = `{conversations: CoreConversationSummary[]}` | `GET /surfaces/{platform}/{surface}/conversations` |
| `surfaceCreateConversation` | `{platform,surface}` | `{conversation: CoreConversationSummary}` | `POST /surfaces/{platform}/{surface}/conversations`，空 body `{}` |
| `surfaceRenameConversation` | `{platform,surface,conversationRef,title}` | `{conversation: CoreConversationSummary}`（标题已读回） | `POST /surfaces/{platform}/{surface}/conversations/{ref}/rename`，body `{title}` |
| `surfaceSendText` | `{platform,surface,conversationRef,clientRequestId,text,attachmentIds?}` | `CoreSendResult` | `POST /surfaces/{platform}/{surface}/conversations/{ref}/messages`，body `{clientRequestId,text,attachmentIds?}` |

`platform` 当前只接受 `'agy'`，`surface` 只接受 `'desktop'`；其它组合 core 返 `unsupported_platform`（409）。未连接/开关关返 `not_connected`（409），失败不自动重试、不改走别的平台或 CLI。`surfaceSendText` 是长请求：core 最多等 90 秒，shell 的本次代理上限设 120 秒；界面要允许它等待。旧 CLI 调用保持原样。

### 8.2 `CoreConversationSummary` 与三个短调用

```ts
interface CoreConversationSummary {
  conversationRef: string        // core 生成的不透明句柄，界面只原样传回；不含原生 id
  title: string | null           // 清洗成单行的显示标题；无标题为 null
  state: 'idle' | 'busy' | 'waiting' | 'unknown'
  createdAt: string | null       // 规范化 ISO 时间或 null
  lastUsedAt: string | null
  workspace: string | null       // 仅显示用的本地工作区路径或 null
  stepCount: number | null
}
```

- **清单**：只调原生 `GetAllCascadeTrajectories` 读当前已加载的摘要，不读数据库、不拉消息正文；只输出上面白名单字段。`idle` = 原生 status 为 `CASCADE_RUN_STATUS_IDLE` 且无 waitingSteps；有 waitingSteps→`waiting`；其它已知非空闲 status→`busy`；摘要没有可识别 status→`unknown`。只有 `idle` 可安全派新文本。
- `conversationRef` 是随机 UUID 句柄，映射只存在该 core 进程内，每次桌面连接代际变更后重列会换新句柄；未知/上一代句柄返 `not_found`（404），不要跨重连或跨 core 重启用旧 ref。
- **新建**：core 在自己数据目录 `desktop/agy/<uuid>` 下建一个受管空工作区（不接受界面传任意路径），调一次原生 `StartCascade`（INTERACTIVE 来源 + file URI）后读回摘要并返回其 ref。不自动改名或发送；随后可 `surfaceRenameConversation`。
- **改名**：`title` 先去首尾空白，拒绝空串、含换行/控制字符或超过 120 个 Unicode 码点的值（`invalid_input` 400，不发原生请求）。core 只调一次 `UpdateConversationAnnotations`，带 `annotations:{title}` 且 `mergeAnnotations:true`（不覆盖其它注解），再读回摘要确认原生标题等于请求值才返回成功；读回不一致返 `control_failed`（502）。原生 HTTP 失败不重试。

### 8.3 `surfaceSendText`：一次发送、按水位回收、可归属才算回复

输入校验：`clientRequestId` 为 `[A-Za-z0-9_-]{1,100}`；`text` 去首尾空白后非空、不超过 32000 UTF-16 码元、不含 NUL；可选 `attachmentIds` 规则见 §9。界面生成的请求 id 用于幂等。core 同一进程内记住「请求 id → 该输入对应的同一次发送结果」：同 id 同平台/surface/ref/文本及附件 id 列表直接返回先前同一个结果（**不再次调用原生发送**）；同 id 换了任一输入（含附件列表）返 `request_conflict`（409）。该表在 core 进程重启后不保留，未知结果不要靠换新 id 自动重试。

发送前：读 `GetConversationMetadata` 得原生步数水位 `numSteps`（缺省按 0）；确认该会话在刚读的全量摘要里且 `state==='idle'`，否则 `member_busy`/`not_ready`（409），不发。水位 0 的新对话发送时附 core 在握手状态里取出的默认模型 `cascadeConfig:{plannerConfig:{requestedModel:…}}`；已有对话（水位>0）不附，避免覆盖其已绑定模型。原生载荷为一条 `items:[{text}]`，`deliveryStrategy:'MESSAGE_DELIVERY_STRATEGY_WHEN_IDLE'`，只发一次。

发送请求被原生 2xx 接受后，core 轮询 `GetCascadeTrajectorySteps(stepOffset=水位)` 与全量摘要，直到能给出下列一种诚实结果。原生在步数末尾（包括刚新建的零步对话，以及发送已被接受但新步骤还没出现在本次读取时）会回 200 但**响应里没有 `steps` 数组**；core 把它当作「本轮此刻读到 0 条新步骤」继续按间隔轮询，不当作读取错误，只有非空却不是数组等畸形才归 `platform_error`。原生没接受（非 2xx）返 `control_failed`（502）；若刚切开关还没发出则 `not_connected`（409），不自动重发。

```ts
type CoreSendState = 'replied' | 'withheld' | 'failed' | 'unknown_outcome'
type CoreSendReason = 'mixed_user_input' | 'waiting_permission' | 'error_step'
  | 'timeout' | 'connection_lost' | 'platform_error'
interface CoreSendResult {
  clientRequestId: string
  conversationRef: string
  state: CoreSendState
  replyText: string | null    // 只有 replied 才有值；其余全是 null
  reason: CoreSendReason | null  // 只有 replied 时为 null
  elapsedMs: number
}
```

| state | reason | 含义 |
| --- | --- | --- |
| `replied` | `null` | 新步骤中只有本次那一条 USER_INPUT（文本匹配）；原生本轮 status 回到 IDLE、不再等待，且有至少一条非空 DONE 的 PLANNER_RESPONSE。`replyText` 取本轮**最后一条**非空最终回复；中间非空文本不会提前当终答，也不返回旧水位前的回答。 |
| `withheld` | `mixed_user_input` | 新水位里出现别的 USER_INPUT（或不止一条输入）。本轮回复不发布，`replyText:null`；不重发。 |
| `unknown_outcome` | `waiting_permission` | 已接受发送，但本轮在原生等待交互/批准处停住。文本步骤不代点、不自动允许，提前返回无回复；审批回应留第 4 步。 |
| `failed` | `error_step` | 已接受发送，本轮归属明确且回到 IDLE，且原生确实发出 ERROR_MESSAGE；不提供回复、不自动重试。审批被拒绝不必然走这个结果（见 §10）。 |
| `unknown_outcome` | `timeout` / `connection_lost` / `platform_error` | 90 秒内没证明最终归属（超时）、轮询中开关关闭/连接断开、或已接受后原生读取异常。都不能声称已送达或未送达，不能自动重试。 |

`withheld`/失败/未知都是正常的结构化 `CoreSendResult`（HTTP 200），不是调用报错；只有发送前的校验/忙碌/未连接或原生明确拒绝才走 error envelope。真正原生回复是否成功仍以隔离测试版实测为准，本节的 mock 回归只证明 core 的逻辑与边界。

## 9. 第 3 步：media 附件（已接实；真实新格式待下一轮验收）

唯一外发通道是原生 `SendUserCascadeMessage.media` 的 **repeated 数组**；S0 实测 `images`（base64/uri）与 `items.file` 均不是可用通用附件通道，core 永不发送它们。界面只上传原始文件字节，**不得在页面构造 base64 或 `inlineData`**；core 校验后在内存中编码 `inlineData`。

### 9.1 能力表与保守限制（core 真正强制，不是平台最大值）

`sessionContracts` 的 `attachments.image/video/text` 均 `supported`，`attachmentLimits`：

```ts
{
  transport: 'media', maxFilesPerMessage: 4, maxMessageBytes: 8 * 1024 * 1024,
  image: { mimeTypes: ['image/png'], maxBytes: 2 * 1024 * 1024 },
  video: { mimeTypes: ['video/mp4'], maxBytes: 4 * 1024 * 1024, maxDurationSeconds: 15 },
  text: { mimeTypes: ['text/plain'], maxBytes: 64 * 1024 },
}
```

- 仅开放 S0 真实验证过的三种确切格式：`.png`→`image/png`、`.mp4`→`video/mp4`、`.txt`→`text/plain`；JPEG/WebP/WebM/PDF 等暂不开放，不靠扩展名猜支持。限额是 core 产品上限；S0 只实测了很小的 96×96 PNG、约 1 秒小 MP4、短 txt，**不声称接近上限的大小或长视频也已被平台验证**。
- 图片校验 PNG 头与 IEND；MP4 只读 ISO BMFF 盒找 `moov/mvhd` 的 timescale/duration（支持 v0/v1），无法解析、无时长或时长 0→`invalid_attachment`，超过 15 秒→`too_large`；文本必须是无 NUL 的合法 UTF-8。文件扩展名大小写不敏感，显示名 NFC 后只留首尾空白，最多 120 码点，拒路径分隔符/控制字符/Windows 保留符号等。
- core 进程内还限制待发 staging 总数 16 个、总量 16 MiB，超出返 `staging_full`（409）。一条消息实际检查：最多 4 个附件、原始文件总字节 ≤8 MiB；单文件按上面类型上限。超限在发送前抛 `too_large`（413）/`invalid_attachment`（400），不调用原生。错误码还有上传的 `not_connected`（409）、未知 staging id 的 `attachment_missing`（404）。

### 9.2 staging 调用与生命周期

```ts
interface CoreSurfaceStagedAttachment {
  attachmentId: string          // 不透明 UUID，只在这代连接内有效
  name: string                  // 已校验的显示名
  kind: 'image' | 'video' | 'text'
  mediaType: 'image/png' | 'video/mp4' | 'text/plain'
  size: number                  // 原始解码后字节数
  durationSeconds: number | null // 视频从 MP4 解析，其余 null
}
```

| CoreCalls | 输入 | 响应 data | HTTP（`/api/v2` 下） |
| --- | --- | --- | --- |
| `surfaceAddAttachment` | `{platform,surface,name,bytes:Uint8Array}` | `{attachment: CoreSurfaceStagedAttachment}` | `POST /surfaces/{platform}/{surface}/attachments`，原始 `application/octet-stream` + `X-Surface-Attachment-Name: encodeURIComponent(name)`；成功 201 |
| `surfaceStagedAttachments` | `{platform,surface}` | `{attachments: CoreSurfaceStagedAttachment[]}` | `GET /surfaces/{platform}/{surface}/attachments` |
| `surfaceDiscardAttachment` | `{platform,surface,attachmentId}` | `{discarded:true}` | `POST /surfaces/{platform}/{surface}/attachments/{id}/discard`，body `{}` |
| `surfaceSendText` | 原字段 + 可选 `attachmentIds?: string[]` | `CoreSendResult`（同 §8.3） | 原 messages 路由 body 加可选 `attachmentIds` |

界面用文件选择/拖放的 `File` 取原始字节后调 `surfaceAddAttachment`（preload 已透传，Electron 的结构化克隆支持 `Uint8Array`），拿 `attachmentId` 组成 `attachmentIds` 调 `surfaceSendText`。**没有**把页面自带 base64/路径直接交给 core 的入口。原始上传经 shell 到 core 的 HTTP 上限 8 MiB（core-host 自有 `MAX_FILE`），core 读取器总上限 4 MiB 后按类型细分；拒绝仍以 core 返回的错误码为准。

staging 只在当前 core 进程、当前桌面连接代际的内存里：成功发送/明确撤销/关开关/断连或刷新代际时立即清零原始字节并移除；上传校验失败也清零传入字节。它不是持久附件库，重启 core 或重开开关后旧 `attachmentId` 均无效；`surfaceDiscardAttachment` 对已消费/已丢的 id 幂等返回 `{discarded:true}`，但离线仍先报 `not_connected`。`surfaceStagedAttachments` 供界面刷新待发清单，只返回元数据，不含字节/base64。

### 9.3 发送时的原生载荷与消费规则

有附件时保留 `items:[{text}]` 和 `MESSAGE_DELIVERY_STRATEGY_WHEN_IDLE`，并附加：

```json
{
  "media": [
    { "mimeType": "image/png", "inlineData": "<core 生成 base64>", "displayName": "card.png", "description": "image attachment" },
    { "mimeType": "video/mp4", "inlineData": "<core 生成 base64>", "displayName": "clip.mp4", "description": "video attachment", "durationSeconds": 1 },
    { "mimeType": "text/plain", "inlineData": "<core 生成 base64>", "displayName": "note.txt", "description": "text attachment" }
  ]
}
```

`description` 是固定非敏感种类词；视频额外带解析出的 `durationSeconds`。不添加 `images`、`items.file` 或旧 `attachment_ids`。附件不改变 §8.3 的水位、回复归属、幂等、混入/等待/错误/超时语义：`clientRequestId` 幂等指纹包含有序 `attachmentIds`（同 id 不同附件列表也 `request_conflict`）；同 id 同输入在附件已被消费后仍返回原结果，不二次发送。

准备发送时先把选中 staging 编码快照进载荷；元数据/空闲/限额等发送前校验失败或原生明确拒绝（非 2xx）时**不消费** staging，可改正后换新请求 id 再发。原生 2xx 接受后立即消费清零；请求已调用但传输结果不明时也消费（可能已被接受，不能再用同一 staging 重试）。幂等表只记结果，不含附件字节。

## 10. 第 4 步：桌面原生审批观察与回应（已接实；真实产品调用待验）

`sessionContracts` 的 `approvals.observe` 与 `approvals.respond` 均 `supported`。本步接实的是**直接 surface 发送通道内的原生 permission 等待**：调用 `surfaceSendText` 后，如果本次归属明确的新回合出现唯一可识别 permission WAITING，core 保存卡并继续轮询；用户从 `surfaceApprovals` 看到卡、点允许或拒绝，`surfaceAnswerApproval` 在原请求仍匹配时调用原生 Handle **最多一次**。没有新的审批开关；未回答前 `surfaceSendText` 保持等待，原生等待清除后按 §8.3 返回最终回复/错误。

**当前边界（如实说明）**：第 2、3 步是直接的 `surface*` 通道，尚未把桌面发送并入既有成员派发/Attempt；因此本步暂不消费成员的四档（`observe/limited/trusted/full`），也不自动允许或自动拒绝，不往现有 `listInbox` / shell 独立审批窗注入伪造成员卡。所有可识别桌面等待都交给界面/用户手动决定。现有成员四档自动/询问/拒绝和统一收件箱的最终合并要在后续联调接入；本步不声称已完成那部分。原生脏形状、多个候选、来源不明等**不生成卡**，旧文本发送的 `unknown_outcome/waiting_permission` 保底仍在。S0 的真实成功证据是一次 `allow:true, scope:"PERMISSION_SCOPE_ONCE"` 返回 200、约 626ms 后等待清除与实际命令完成；产品封装本身尚未真机验证，`deny` 的协议字段按同一 permission schema 发 `allow:false, scope:"PERMISSION_SCOPE_ONCE"`，**拒绝真实行为未实测**。

### 10.1 调用与 HTTP 映射

| CoreCalls | 输入 | 响应 data | HTTP（`/api/v2` 下） |
| --- | --- | --- | --- |
| `surfaceApprovals` | `{platform,surface}` | `CoreSurfaceApprovalList` = `{approvals: CoreSurfaceApprovalCard[]}` | `GET /surfaces/{platform}/{surface}/approvals` |
| `surfaceAnswerApproval` | `{platform,surface,itemId,answer:'allow'\|'deny'}` | `{approval: CoreApprovalResult}` | `POST /surfaces/{platform}/{surface}/approvals/{itemId}/answer`，body `{answer}` |

界面在发起 `surfaceSendText` 后不必等它返回，另并发轮询 `surfaceApprovals`（或收到答案后的重新拉取）；`surfaceSendText` 最长仍等 90 秒（从原生接受发送起算），用户需在该窗口内回应，否则发送结果 `unknown_outcome/timeout` 且卡移除。一次连接可有多条 sends；卡各自关联 `conversationRef`、`clientRequestId`，不会跨会话授权。

`CoreSurfaceApprovalCard` 是 §4 的 `CoreApprovalCard` 再加 `conversationRef` 与 `clientRequestId`。直接通道没有真实成员归属，故 `space_id`、`member_id` 固定为 `'desktop-surface'` 占位，`attempt_id`、`message_id`、`item_id` 为 core 随机不透明 UUID；**不要用这些字段去跳转房间/成员**。真实平台、surface、归一化 `tool`（如 `run_command`）、标题/详情/备注、`actions`、`scope:'once'` 按 §4；绝不输出原生 `cascadeId`、`trajectoryId`、`stepIndex`、challenge、回调、`thinkingSignature` 或原始权限 payload。

卡片详情只从 WAITING permission 的白名单字段生成（`resource.action/target`、`actionDescription`、`shellName`、`generic.args.toolSummary`），经 `approvalLabel` 检查/转义并限长。若目标含敏感模式而无法安全展示，卡仍只读出现但 `actions.allow=false, deny=false`，详情提示去 Antigravity 原窗口核对；手动答案返 `not_answerable`，不调用 Handle。

### 10.2 观察、重核、一次回应与失效

- **观察**：仅处理本次已接受发送的新步骤且 `USER_INPUT` 归属为本轮；要求新步骤里恰一个 `status=WAITING` 且有 `requestedInteraction.permission`，同时 `GetAll` 摘要 `waitingSteps` 恰一项并指向同一轨迹/步号/cascade。`trajectoryId`、非负整数 `stepIndex` 必须完整；cascadeId 若出现必须等于本次 conversation。发送前水位以 `GetConversationMetadata.numSteps` 为基准，并用刚读到的摘要 `stepCount` 校正：两者不一致时取较早值，缺省水位不越过摘要已知步数，避免把新回合挡在水位之外。轮询优先按发送前水位读新步骤；当摘要已报等待、本轮尚未匹配到 USER_INPUT 且回读只有 WAITING 等边界情形时，额外只读一次 `[max(0,水位-16), …]` 的有界回溯窗口，只取位置 `>= 水位` 的步骤再按同一 USER_INPUT 精确文本归属；仍不匹配/混入时维持 withheld，绝不只靠摘要认定归属。卡按尝试与规范化指纹稳定复用，不因轮询重复发放；相同请求被处理/失效后不会重新发第二张卡，只有指纹/轨迹/步号真正变化的另一等待才会得到新 `item_id`。
- **`surfaceAnswerApproval` 发前重核**：先移除卡的待点状态，重新读当前步骤与摘要；请求已消失→`not_pending/resolved_elsewhere`，指纹/目标/轨迹/步号变了→`not_pending/changed`，均不发 Handle。只有仍等待且完全一致的这一条才发一次：
  `HandleCascadeUserInteraction {cascadeId, interaction:{trajectoryId, stepIndex, permission:{allow:<true|false>, scope:"PERMISSION_SCOPE_ONCE"}}}`。永不发 always/conversation/workspace/global 等更宽 scope，不重试，不回答其它卡/其它尝试。
- **`CoreApprovalResult`**：`{itemId, answer, state, reason}`。`answered` 仅表示原生 Handle 返回 2xx 一次（reason null），**不保证被阻塞动作最终成功**；随后 `surfaceSendText` 继续轮询，批准则正常进入最终回复/错误归类。**2026-12-19 Antigravity 2.42 真实路径**：允许后回环请求 1 次且文件写出，发送 `replied`「完成」；拒绝后回环 0 次、文件未生成，模型正常回复（发送 `replied`「没运行」），**不会因拒绝自动产生 ERROR_MESSAGE / `failed`**。只有平台实际发出终态错误消息时才按 §8.3 归 `failed/error_step`，mock 不再把拒绝固定成错误。原生明确非 2xx→`failed/native_rejected`；已调用后传输不明→`unknown_outcome/connection_lost` 或 `platform_error`；这两种都不提供重试按钮。预读取失败/离线未发 Handle→`not_pending` 带 `platform_error`/`connection_lost`。已答、已变、已超时、已关开关的 id 再点只返 `not_pending`，原生 Handle 调用数不增。
- **失效**：原生窗口自己批了、请求撤销或回合结束，下一次观察到等待消失即撤卡且不发 Handle；关开关/断连/换连接代际立即清空所有卡与缓存（在途发送按 `connection_lost` 结束）；等待到 90 秒超时也撤卡。卡片只存在 core 当前进程内存，不持久化，重启后不可答。

`approvalLabel` 证明不了的目标只读；平台自己直接放行、没向 core 报告 WAITING 的动作不生成卡，不能声称审批层管住了它们。真实测试需要把测试对话设成 Request Review，并只在可丢弃会话/临时目录操作。2026-12-19 隔离测试版已实测出卡、允许/拒绝、原生拒绝 scope、外部清除与失效；mock 只用于回归核心逻辑。

可选诊断：设置 `PIVOOM_ANTIGRAVITY_SEND_TRACE=<JSONL路径>` 时，直接发送循环会为每次发送追加脱敏事件（启动水位/摘要校正、接受状态、每次轮询的步骤数/尾部 type-status-步号/输入数量与长度/是否匹配/waiting/fallback/卡数量）。第 6 步成员派发复用同一路径，另追加 `member_dispatch`、`member_surface_call`、`member_card_seen`、`member_auto_answered`、`member_surface_result`、`member_dispatch_error`、`member_transport_lost`、`member_tier_changed`、`member_unbind*`。不写消息正文、原生 ID、token 或权限目标；不设环境变量时没有任何额外文件输出。

## 11. 第 5 步：对话权限档读写、基线与被用户改动（直接 surface 通道）

`conversationPolicy.readPreset` 与 `writePreset` 均 `supported`。capability 只声明对**单个已加载桌面对话**的注解读写；不读、不改平台全局档，也不自动替任何成员四档写值。与 §10 一样，当前发送仍是直接 `surface*` 通道，尚未在成员派发前自动投影档位；本步提供显式读取、写入/恢复和漂移事实，UI 据此提示。

### 11.1 调用与 HTTP

| CoreCalls | 输入 | 响应 data | HTTP（`/api/v2` 下） |
| --- | --- | --- | --- |
| `surfacePermissions` | `{platform,surface}` | `{permissions: CoreSurfacePermissionEntry[]}` | `GET /surfaces/{platform}/{surface}/permissions` |
| `surfaceWritePermission` | `{platform,surface,conversationRef,preset:'request_review'}` | `{permission: CoreSurfacePermissionEntry}` | `POST /surfaces/{platform}/{surface}/conversations/{ref}/permission`，body `{preset}` |

```ts
interface CoreSurfacePermissionEntry { conversationRef: string; status: CorePermissionStatus }
type CoreRequestedPermissionPreset = 'request_review'
```

`surfacePermissions` 对当前已加载对话逐个读 `GetAllCascadeTrajectories.trajectorySummaries[*].annotations.permissionPreset`，返回 core 的 `CorePermissionStatus`；未加载或未知 ref 不在列表。`preset` 只接受 UI 的规范请求 `'request_review'`，其它值 `invalid_input`（400）；core 写入的原生 canonical 值固定是 **`AGENT_PERMISSION_PRESET_DEFAULT`**（S0 实测 UI 的 Request Review 实际存值），不把未证实行为等价的 `REQUEST_REVIEW` 当正式写入路径。

### 11.2 写入、读回与基线

- `surfaceWritePermission` 只对目标 `cascadeId` 调一次 `UpdateConversationAnnotations {cascadeId, annotations:{permissionPreset:'AGENT_PERMISSION_PRESET_DEFAULT'}, mergeAnnotations:true}`，保留标题和其它注解；不写全局/项目/其它对话。原生非 2xx/传输失败返 `control_failed`（502）/连接错误，不重试写。
- 写后重新读 `GetAll` 摘要，确认该对话的 `annotations.permissionPreset === 'AGENT_PERMISSION_PRESET_DEFAULT'` 才把本对话记为已管理基线 `expected` 并返回 `managed`；最多读回三次（约 100 ms 间隔），始终不一致返 `control_failed`（502），**不建立新基线、不重写、不假装管住**。若之前有旧基线，旧基线保留，之后状态读取可如实变为 `changed_by_user`。
- 基线在本 core 进程内按原生对话保存，跨 `desktop.link` 关/开重连保留，重新列出的 opaque `conversationRef` 变化不影响识别；core 进程重启后内存基线丢失，未重新成功写入的对话回到 `unknown`。不持久化到数据库，也不把用户自己在 UI 设的值伪造成 core 管理基线。
- 读回字段及状态完全按 §3：`expected`/`expectedLabel`、`actual`/`actualLabel` 是原生原始值及 core 翻译名，缺失字段 `null`。有基线且实际等于预期→`managed`；有基线且原生值为其它、空/缺失或读不到→`changed_by_user`；无基线→`unknown`。读状态永远不自动写回，只有用户明确再次调用 `surfaceWritePermission` 才单次写入恢复。

### 11.3 `platformLooser` 与 `warning` 的当前诚实值

- Antigravity 2.42 即使在 Request Review 下，终端沙箱内仍有原生直接放行、枢间本来要裁决的动作。第 6 步起 `surfacePermissions` 对已绑定 DesktopSession 的对话读取该成员存储的 `tier`：成员为 **`full`** 时，枢间完全档本来就允许所有动作，`platformLooser:false`、warning 不再含固定句；`observe/limited/trusted` 时为 `true` 并含固定句 **「平台的设置比枢间松，枢间管不住」**。尚未绑定成员或无法读到档位时保留平台侧保守结论 `true`。实际枚举未知/缺失仍为 `null`，不声称管住；不读全局设置。
- `managed` 的 warning 在较松时提示平台原生仍会自动放行部分操作并含固定句，成员 full 时说明「当前成员是完全档，平台不比枢间松」；`changed_by_user` 的 warning 含「这个对话的权限档位已被修改」，若已知较松也含固定句。**真实验证补充（2026-12-19 第 5 步）**：用户把对话改宽后原生直接移除 `permissionPreset` 字段，`actual:null`，并非写成 AUTO/TURBO；core 不自动写回、warning 现改为「原生已移除该对话的预设字段，实际生效档位无法从摘要确认」。本机 2.42 language_server 二进制只证实枚举和 RPC 字段存在；没有协议证据证明缺失必然继承全局，因此暂不把“正在跟随全局设置”当事实写入。即使 `actual:null`，有旧基线仍判 `changed_by_user`，不退回 `unknown`。
- `unknown` 提示枢间尚未接管，实际已知较松时含固定句，成员 full 时说明不更松。界面用 `expectedLabel`/`actualLabel` 显示人能看懂的档位，原始枚举仍在 `expected/actual`，未知值时标签为 `null`、界面显示原值。
- 直连发送/审批**不**依据 member 四档自动写或自动决策：改变成员四档不会自动调用本接口，`surfaceSendText` 也不会自动重写该对话的 preset。第 6 步绑定的 `DesktopSession` 审批按成员四档裁决（§12），但写 preset 仍是显式操作。UI 应在“接管/恢复枢间档位”操作调用 `surfaceWritePermission`，并把 `changed_by_user` 作提示；是否按成员档位自动选择别的 preset 尚无实测映射，不自动放宽。

## 12. 第 6 步：桌面对话作为成员接入派发与四档

### 12.1 绑定入口

| CoreCalls | 输入 | 响应 data | HTTP（`/api/v2` 下） |
| --- | --- | --- | --- |
| `desktopMemberBind` | `{platform:'agy',surface:'desktop',member_id,conversationRef,display_name?}` | `{member}`（与 `/native/view` 同形状的成员行） | `POST /desktop/members`，201 |
| `desktopMemberUnbind` | `{member_id}` | `{member_id,state:'disconnected'}` | `POST /desktop/members/{member_id}/disconnect` |

- 页面通过 core-host 白名单 `desktopMemberBind`/`desktopMemberUnbind` 调用；名称不含受保护的通用 `connect/renew/allow/revoke`，原 CLI 连接仍只能由私有 IPC 控制。preload 已透出。
- `desktopMemberUnbind` 的页面代理必须发送 JSON body `{}`：core 在分发前解析 POST JSON，无 body 的 `POST .../disconnect` 会先得到 `invalid_input/400`、到不了解绑 handler。2026-12-19 真实 trace 无 `member_unbind` 行定位到这一层；core-host 固定 `body:{}`，回归验证它到 core 的原始 body 非空。
- 开关 must connected、`conversationRef` 必须是当前 `surfaceConversations` 的 opaque ref；core 解析成稳定原生 cascade id 后写入 `desktop_member_bindings` 与既有 `native_bindings`。同 member 若已有根会话不抢占，返回 `member_busy`。成员显示名用传入值或「桌面成员」，首版绑定一个已加载对话，不自动新建。解绑只允许空闲且无 unknown pending。
- 绑定是 `domain:'desktop', platform:'agy'` 的 `DesktopSession`，不是第二个 NativeSession/第二份 tier。持久化保存在 core 的 `desktop_member_bindings` 表；重启按稳定 native id 恢复同一 `native_turns`、`tier`。桌面会话未连接时成员为 `unavailable/desktop_off`，重连恢复 ready。`native.view`/派发队列/消息入站读投影都经既有 Dispatch、Turns、Ledger；不复制大厅历史到桌面。

### 12.2 派发与回复归属

- 房间消息按既有 mention/唤醒/quiet/batch 规则生成 `Turns.claim` 的 prompt 与 attempt。`DesktopSession.dispatch` 把这个投影后的 prompt 原样通过 `SurfaceSessions.sendText` 发给绑定的原生 cascade；不另发第二次 Send、不直接改 native store。每个 attempt 仅一个 `clientRequestId=randomUUID`。
- 完成仍要求本轮 user_input 与 sent prompt 精确归属、最终摘要 idle。答复先按既有 `outward(reply, attempt, allowPlain=true)` 解协议信封，普通文本走 `publicReply`（同脱敏规则），再调 `Turns.finish(...,'session.prompt')` 入消息库、回复楼中楼并触发 memory/claims 等后续。不能归属/超时/连接丢失→`unknown_outcome`；明确的 error 平台失败→ended_without_reply/platform_error；混入→withheld/mixed。现有 Steer/Cancel 未接入，桌面成员 `cancel:'UNKNOWN'`；control 不伪装成功。
- `DesktopSession.approvals()` 把进行中 attempt 的卡映射回该成员/attempt/message，供 attention 显示；`permission.decide` 命令也代理到同一 `surface.answerApproval`。**安全加固后页面只可读 `surfaceApprovals`，不能直接回答；人工允许/拒绝由 shell 独立批准窗口经 `permission.decide` 完成，见 §12.6。**
- **成员卡的归属**：DesktopSession 调底层发送时只从内部传 `memberOrigin:{attemptId:本轮尝试, messageId:触发本次派发的原消息, spaceId:房间, memberId:成员}`；页面 HTTP 不能传这个字段。SurfaceSessions 把真实 `space_id/member_id/attempt_id/message_id` 写进同一张 pending 卡，因此 `surfaceApprovals`、`/attention` 与成员映射读取的是同一份真实归属；直接非成员 surface 调用仍保留原占位值。回归断言 limited 成员卡的 `space_id==='lobby'`、`member_id` 为绑定成员、`message_id` 为触发的那条大厅消息、`attempt_id` 为该成员尝试的 UUID，且整卡不含 `desktop-surface`。

### 12.3 四档裁决（同一份 `native_bindings.tier`）

- `permission.mode` 继续写既有成员 tier 行（按 member+platform 最新 binding）；前台改档立即生效于该成员当前等待的卡，之后请求读新档。`DesktopSession` 不维护独立档位，Full 等档位选择继续由既有权限面板提供。
- 每次 WAITING 卡出现时调用既有 `permissions.decide(tier, binding.cwd, tool)`，不按档位名字重写规则：
  * `full`：`allow` → core 内部调一次同一 `SurfaceSessions.answerApproval allow`（底层 Handle `allow:true, ONCE`），记录 `permission.automatic` receipt（tier/decision/member_id/item_id）；不向 shell 发 `permission.request`，无需人去点。
  * `observe`：未知非 read/search → `reject` → 一次 `allow:false, ONCE`，同样留 receipt；模型通常正常回「没运行」。
  * `limited`/`trusted`：当前从脱敏卡只能证实 `run_command → execute`，其余记 `other` 且无已核实文件位置，`decide` 返回 `ask`，卡片留在同一 `surfaceApprovals`（只读），并由 DesktopSession 发布到 shell 独立批准窗口等待 `permission.decide`。故首版 trusted 对 shell 命令询问；没有安全文件分类前不声称会自动允许编辑。仅有可证明的 read/search 等既有判定可自动 allow。
- 自动决定与人工点击竞争时，内部 `answerApproval` 的稳定指纹/单次状态机保证只发一次；已自动答的卡不会再作为可回答请求留在批准窗口，不会二次 Handle。权限档仍不自动写；绑定/派发本身不会把对话 preset 改成 Request Review，需 UI 先走 §11 的显式写入/恢复。即便 full 平台不比枢间松，也不修改平台全局。

### 12.4 验证边界

回环端到端测试（真实 openHost HTTP + 假 native 服务）已覆盖：绑定→大厅 @成员→full 自动允许并交付「完成」→observe 自动拒绝并交付「没运行」→limited 留卡、无自动 Handle、HTTP 点允许后交付→trusted 留卡、点拒绝后交付→解绑；Handle payload 均 once，卡可见/不可见与 tier 改变对应。2026-12-19 真实验证（提交 05dc9c8）：新成员 mem_desk_t2 + fresh data，普通聊天回「桌面成员收到」，limited 出卡人工允许、完成并写文件；full `member_auto_answered allow` 写文件并回完成；observe 自动拒绝，回环未访问并回「没运行」。真实 trace 确认 `observed:'waiting'`、`pendingCards:1`、四档 decision 正确。解绑的 400 由空 POST body 在 core 路由前触发；本提交修复。仍待真实复核：修复后的解绑 200、trusted 档自动文件编辑分类（当前保守询问）、重连恢复与 UI 入口。

### 12.5 同一成员切换 surface（v0.2 第 56/72 行）

同一 `(space_id,member_id)` 始终只有一个活动根会话；surface 是绑定方式，`member_id`、显示名、记忆、大厅历史与唯一一份 tier 不因切换而新建或丢失。绑定修订继续递增，`policy_rev` 延续，使用既有 `Turns.install(..., switching=true)` 把旧修订的 tier 与 queued deliveries 接到新修订；不删除旧 turn/message/memory。

- **CLI → 桌面**：仍调用 `desktopMemberBind`。现有根是命令行且 `status==='ready'`、无 running、无 `turns.pending()` 时，先验证目标桌面对话，再建立下一 `binding_rev` 的 DesktopSession，最后只关闭原 CLI 根进程，不调用 unbind、不改成员身份。传 `display_name` 则用它（经偏好名称更新），省略沿用原显示名；`previousCli` 随桌面绑定保留原 CLI 的 platform/executable/cwd/session_ref/title/purpose 供反向恢复。原 CLI 连接记录标 disabled，防止重启时两个根争用。结果 `member` 同一 id，另带 `switch:{from:'cli',to:'desktop',mode:'rebound',platform}`。成员忙/有未决回合/其他非空闲状态仍 `member_busy/409`，原 CLI 不动。
- **桌面 → 命令行**：新增 `desktopMemberSwitchToCli`，HTTP `POST /api/v2/desktop/members/{id}/use-cli`，body `{platform?:'agy'|'codex',display_name?}`；只接受当前为该成员 DesktopSession 且 `status==='ready'`、无 running、无 pending，否则 `member_busy/409`（非桌面成员 `not_found/404`）。`platform` 省略时用 `previousCli.platform`，没有旧 CLI 时默认 `'agy'`；显式平台只在探测旧会话时优先同平台。
- **反方向结果说明**：先尝试重开该成员上次的 CLI 会话（仅当目标 platform 与 `previousCli.platform` 相同），用原 `executable/cwd/session_ref` 建立下一修订的 NativeSession 并实际 `session.start()` 加载；加载成功且 ready→继续原有会话，返回 `switch.mode:'resumed'`，不建新会话。旧会话不存在、加载失败、不可用或不匹配→撤掉失败的候选、恢复桌面路由，再走标准新 CLI 会话创建 + nonce 验证 roundtrip，返回 `switch.mode:'new'`；只有该新会话成功才关闭桌面并停用桌面表。结果 `{member, switch:{from:'desktop',to:'cli',mode:'resumed'|'new',platform}}`。若连新 CLI 也不可用则保留桌面成员并返回原错误。
- **UI 调用入口**：页面用 `window.desktop.core.desktopMemberBind`（现在可传已有 CLI 成员 id）与新增 `window.desktop.core.desktopMemberSwitchToCli({member_id,platform?,display_name?})`；core-host 仅代理已知字段并以 JSON body 发往 core。`desktopMemberUnbind` 仍是解绑停用，不等同于切换。
- **已回环验证**：同一 member 初始 CLI（trusted）→忙时 bind 返 409 且原 CLI 仍活→空闲 bind，显示名示例「小改」保留、tier=trusted、旧 CLI client 被关、历史仍在→桌面成功回复同成员→切回 CLI 走 `resumed`，factory 收到旧 `session_ref`，原会话再次回复，新会话创建次数 0→再次切桌面时显式改名并在反向沿用、禁用旧会话后反向自动落 `new`，新会话创建 1 次且 tier 仍 trusted，再回复成功。此测试用假 CLI 与假 native 服务；真实 CLI/桌面对话的切换待整合的人联调。

### 12.6 桌面成员请求只走 shell 独立批准窗口

- **页面不再有回答能力**：`CoreCalls`、core-host `CALLS` 与 preload 都删除 `surfaceAnswerApproval`；`surfaceApprovals` 仅只读列出 pending 卡。核心 HTTP `POST /surfaces/{platform}/{surface}/approvals/{itemId}/answer` 仅为隔离测试保留，页面/ main 的正式路径不调用它。页面仍只有 `getWaiting`（`core:waiting`）、`reviewPermissions`（打开 shell 窗口）和 `refuse`（`core:refuse` 仅拒绝）。
- **发出请求**：仅当 DesktopSession 按成员唯一 tier 判定该卡为 `ask`（当前 limited/trusted）时，才调用 `SurfaceSessions.publishApprovalForShell(item_id)`；幂等，每张卡最多一条 `permission.request`。full 自动 allow、observe 自动 reject 都不发布，不闪批准窗口。
- **事件字段**：`notify` 由 host 注入 SurfaceSessions，并补 `instance_id`。`permission.request` 含 core-host 白名单 `challenge`（=卡 `item_id`）、`attempt_id`（真实成员尝试）、`member_id`、`space_id`、`binding_rev`、`policy_rev`、`tool`、`title`、`impact`、`command`。`tool` 为 `execute`/`unknown`；`title` 是中文人话「运行终端命令」/「执行平台操作」；`impact` 是中文影响说明；`command` 是单独的原生命令原文，不在 title/impact 里混入。core-host `PERMISSION` 白名单同步加入 `command`，`PermissionRequest` 类型加可选 `command`，其余事件未知字段仍丢弃。
- **显示**：`desktop/approval/index.html` 增加独立「命令原文」行（等宽字体、独立滚动区）；`approval.ts` 把 `next.command` 用 `layout` 后写入该行，无命令时隐藏。`command` 和 title、impact 一样必须滚到底才能启用允许；按钮仍等 800ms 才 arm。页面/窗口均用 `textContent`，不解析平台文本为 HTML。
- **结束与人工决定**：卡的 `publish` 标记随 ApprovalRecord 保存；答完（`#approvalResult` 任一结果）、正常撤回（`#retireApproval`/`#noteNotWaiting`）、尝试结束/超时（`#finishAttempt`）、断线或开关关闭（`#clearApprovals`）都只会发一次 `permission.closed {challenge:item_id}`。助手端 `command permission.decide`（shell `permission:decide`）与页面 `core:refuse`→main `answer` 都走既有 `permission.decide`→DesktopSession.command→同一 `answerApproval` 稳定指纹重核→单次 ONCE Handle。批准窗口未回应时请求保持 pending，不超时重发，卡超时结束会同时 close 事件。
- **已回环验证**：full/observe 两轮 `permission.request` 数 0；limited 人工 allow 与 trusted 经 `host.command permission.decide allow:false`（等同 shell/refuse 路径）各发一次请求与一次关闭，字段/中文说明/命令原文核对；另测 publish 幂等、原生窗口自行清掉卡后发出恰好一次 `permission.closed`。真实 shell 窗口显示和按钮路径待整合的人验证。

### 12.7 界面识别对话与成员绑定

- `CoreConversationSummary` 新增必填 `memberId: string | null`。`surfaceConversations` 每项由 host 注入的当前绑定解析器填：该原生对话当前由某个活跃 `DesktopSession` 使用时为对应 `member_id`，未绑定或已切回 CLI 时为 `null`；不暴露原生 cascade id。
- `DesktopSession.member().binding.conversationRef` 不再放 `desktopNativeId`。仅当连接代际可用时，放当前代际的 opaque `conversationRef`，与同时刻 `surfaceConversations` 返回的引用一致，界面据此匹配成员用的对话；连接不可用拿不到时省略该字段。回归验证未绑定列表 `memberId:null`、绑定后 opaque ref 与列表一致、`memberId` 为绑定成员，且 `member` JSON 不含原生对话 id。

## 13. 6A：桌面对话并入 SessionBook；用户自定义指定/锁定

> 2026-12-19 整合的人同意方向并拍板，取代 §12.5/12.7 中「桌面绑定根、CLI↔桌面切换」的产品模型；§12.6 的 shell 审批事件在新载体上继续生效。团队方向见 `方向说明-桌面对话并入会话自选-v0.2.md`。

### 13.1 数据与选择

- schema v13：`session_pool.domain`（`cli`/`desktop`，默认 cli）、`session_choices.domain` + `overrode_assignment_rev`；`session_assignments(space_id,member_id,session_key,locked,assignment_rev,set_by,created_at,updated_at)`；`session_spaces(session_key,space_id,used_at)` 记桌面对话服务过的空间以守可见性。桌面对话在池里以平台 `agy` + 服务端 hash(`desktop`,`nativeId`) 唯一，一行只归一个成员；`session_ref` 仅留服务端，清单给 opaque `session_key`。
- 用户桌面对话由 `DesktopMembers.syncPool(memberId)` 从原生 inventory 登记为 `origin:'user', access:'ask'`，出现在普通 `memberSessions` 清单（`domain:'desktop'`）；首次被成员选择生成既有 `session_access` 卡，`session.allow` 后长期 granted。成员动作 `session_action:{action:'new',purpose,reason,surface:'desktop'}` 经下一批工作由 core 调 `SurfaceSessions.createConversation` 新建，登记 `origin:'hub', access:'granted'`，不需要询问卡。没有页面新建/发消息接口。
- `NativeSession` 成为承载成员的普通路由；`carrier` 可在当前代际指向池里的桌面对话。CLI 选择沿既有 retarget；桌面选择不替换成员根、不杀 CLI 进程，`#runDesktop` 用同一 Turns 尝试/身份/四档/回复归属，经 `SurfaceSessions.sendText` 单次发送、轮询、自动或人工裁决。CLI 根进程在桌面回合期间保持存活；`member()` 在 carrier 为 desktop 时报告 `domain:'desktop'` 和当前代际 opaque `binding.conversationRef`（不可得不放）。`surfaceConversations.memberId` 由池行归属统一给出。
- 每房间每成员当前一个有效 carrier（6A 已知上限）。桌面对话被某路由实际使用时记 `session_spaces`；启用前 `checkTarget` 核原生状态和占用，同一对话任一时刻最多一个活跃回合，其他路由看到 `state:'busy', occupied:true` 并等待；断线/未知不重发。可见性 `allowed()` 用服务过的空间按既有 `mayCarry` 判；不可见不能靠指定绕过。

### 13.2 有效选择与用户指定

- `SessionBook.rawChoice` 只记成员自己的选择；`SessionBook.choice` 合成 effective：无指定→成员自选；指定 locked→指定会话，成员 `choose` 其他/新开抛 `assigned_locked` 并写 `session.selection_denied` receipt，错误经下一轮 `choice_error` 告知成员；指定未锁→默认用指定，但成员在本次 `assignment_rev` 之后显式选了合法会话（`overrode_assignment_rev` 相同）则成员选择生效并保留其 `reason`。`session_choices.state='active'` 表示成员自选已由 carrier 消费；用户新指定递增 revision，旧自选不覆盖新指令；取消指定删指令，成员仍保有自己的 raw choice，否则等成员自选。
- `setAssignment` 仅用户接口：校验 target 属该成员/平台、在会话池、allowed 于目标空间；对 `origin:'user'` 在同一事务置 `access='granted'`（指定即同意，取消后仍保留授权）；`locked` 真值锁、假值仅推荐；`expected_revision` CAS 不符返 `revision_conflict/409`。新指令不改 tier、preset、成员身份、消息或记忆；已发在途回合按原 carrier 收尾。`cancelAssignment` CAS 删除指令；`session.revoke` 同时删指向该会话的 choices 与 assignments。`readSessionAssignment` 返回 `assignment`（会话 opaque key、title、domain、locked、assignment_rev、set_by、时间、overridden）及 `effective {key,source,reason}`。
- 页面 `CoreCalls`/preload/core-host 仅保留：`surfaceConversations`（只读）、`surfacePermissions`、`surfaceWritePermission`、`surfaceRenameConversation`、`sessionContracts`，以及 `readSessionAssignment` / `setSessionAssignment` / `cancelSessionAssignment`（HTTP GET/POST `/api/v2/spaces/{space}/members/{member}/session-assignment`、`.../cancel`）。`surfaceSendText`、`surfaceCreateConversation`、`surfaceAdd/edit/discard Attachment`、`surfaceApprovals`、`surfaceAnswerApproval`、`desktopMemberBind/Unbind/SwitchToCli` 不再是页面调用；相应内部 HTTP 路径仅供隔离测试，旧桌面成员注册表不恢复。`memberSessions` 每项有 `domain/occupied/assigned`，顶层有 `assignment/effectiveSelection` 与 `current/reason`。

### 13.3 回环验证

`core/surface-sessions.test.mts` 新增 6A 全链（真实 openHost HTTP + 假 CLI ACP + 假 native 服务）：CLI 根先答，选择用户桌面对话发 `session_access` 卡；allow 后桌面承载回复且清单一度 `busy/occupied:true`；CLI client 从未关闭、桌面回合不经过 CLI；limited 人工作答通过 shell `permission.decide` 发出/关闭事件，full 自动允许不发布事件；用户指定自己的第二条桌面直接授权且无卡，取消后保留授权并回成员原选择；锁 CLI 后新工作转 CLI、成员尝试桌面收 `assigned_locked` 且旧选择不变；解锁后成员改选桌面，清单显示 `assignment.overridden:true`、成员理由与 `effectiveSelection.source:'self_override'`；取消指定回成员自选；成员新开桌面走成员工具、进池为 hub 且无卡；房间指定锁定同一桌面后新房间路由也可承载且不杀 CLI。另跑 install/dispatch/native 112 项通过。真实 UI 接线与真实 Antigravity 验证由整合的人进行。

### 13.3b 用户自有会话的指定是授权动作（仅主进程受信命令）

- `SessionBook.setAssignment(b,input,{trusted})` 默认按页面/成员不可信处理：目标 `origin:'user'` 且不是「既有指定已指向同一会话、该会话已 granted」时返回 `forbidden/403`，不写 assignment、不改 access。真正的用户确认来自 shell 主进程原生对话框；主进程随后调用 CoreHost 的 `assignSession({space_id,member_id,session_key,locked,expected_revision})`（只存在主进程对象方法，不进 CoreCalls/preload），经 `#command({type:'session.assign',...})` 发受信命令。entry 白名单放行，host.command 转 `connections.command`，Connections.run 校验后调用 `setAssignment(...,{trusted:true})`，同事务授予用户自有会话并写指定。`CommandData` 允许回传 `assignment/effective`。
- 页面 HTTP 可直接：指定 hub-created 会话；取消任意指定；改既有且已由主进程授权、同一用户自有目标的 `locked`。页面不能新指定一条用户自有会话，也不能把既有授权改指向另一条用户自有会话（均 forbidden）；不能借改锁重获已 revoke 的授权（revoke 已删指定/清 access）。`sessionPinNew` 产生 hub 会话，不属此限制。6A 回环回归验证 HTTP forbidden 后 access 仍 ask/assignment 空，受信 `session.assign` 后 granted/锁生效，页面同目标解锁与重锁成功、改指另一用户目标仍 forbidden，取消仍成功且授权保留。

### 13.4 新开：成员默认自新开；用户 `sessionPinNew` 一次调用新开并指定

- `core/session-title.mts::hubSessionTitle` 统一生成枢间新开名称「枢间 · 房间名／用途」，清控制符/压空白、房间与用途各限 56、总长 ≤120。成员默认新开桌面经 `DesktopMembers.createFor(member,purpose,spaceId)`：`createConversation` 后立刻 `renameConversation` 写回此标题，再登记 `origin:'hub',access:'granted'`；用途缺省「专属会话」。CLI 默认新开仍走原平台适配器。成员 `session_action new surface:'desktop'` 在房间内从其房间标题取名；锁定指定仍不许用 new 绕过。
- `SessionBook.pinNew(b,input)` 是唯一页面可达的内部新开路径。输入 `{surface:'cli'|'desktop',lock?:boolean,purpose?:string,expected_revision?:number}`；先校验 scope/入参与 CAS，再调 `DesktopMembers.createFor` 或 CLI `provider.create` 实际新开。CLI 新行记 `domain:'cli',origin:'hub',access:'granted',title:hubSessionTitle(room,purpose),purpose,...`；桌面同上并已写回原生标题。随后复用 `setAssignment` 把新 `session_key` 指定给该成员房间（`lock===true` 才锁），返回 `{session: SessionEntry, assignment: SessionAssignmentState}`；`session` 来自同一 `list()` 投影，purpose/标题/清单项与普通新行一致。创建失败不落池；创建成功而后续指定 CAS 失败则保留 hub-granted 普通会话，不删已创建的平台对话。
- `CoreCalls`/preload/core-host 增 `sessionPinNew({member_id,space_id,surface,lock?,purpose?,expected_revision?})`，host HTTP `POST /api/v2/spaces/{space}/members/{member}/session-pin-new`，映射到 `book.pinNew`；`surface:'cli'|'desktop'` 与可选类型在 core-host 校验，未知字段不转发。6A 全链回归另验证成员自新开桌面名称写回、origin hub 无卡；用户 `sessionPinNew desktop lock:true purpose` 返回清单项与锁定 assignment/revision；`sessionPinNew cli` 无 lock 返回 hub 新 CLI 行且未锁 assigned；非法 surface 400，CoreHost 映射单测通过。
