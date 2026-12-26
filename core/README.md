# 本机核心（core）

核心是枢间的常驻后端，不包含界面，也不包含模型。桌面外壳把它作为 Electron `utilityProcess` 启动，测试可用 Node `child_process.fork` 启动同一个入口 `entry.mts`。它只通过受信父子通道接收初始化信息，再用本机 HTTP/SSE 为外壳和页面服务。入口没有父通道时会退出。

第一次看项目请先读 [文档总目录](../docs/README.md)。这里说明核心的职责、状态和边界，不逐条重复类型定义；字段以 `shared/core.mts` 和实际路由为准。

## 进程、存储和访问

- **数据在本机。** 核心用 Node 内置 `node:sqlite` 打开一个数据目录里的数据库，按版本迁移 schema；不运行独立数据库服务。每个数据目录同时只允许一个写入实例，重复启动会拒绝。数据文件可能含私人消息、附件和记忆，不能当普通示例提交。
- **父子通道是信任边界。** 父进程发 `init`，带协议版本、挑战、数据目录等；子进程经同一私有通道回 `ready`，交出动态回环端口和读写令牌。凭证只留在受信父进程和核心内，不交给页面脚本或日志。断连或心跳中断时按协议 drain/退出。
- **本机 HTTP。** 路由位于 `/api/v2`：读、写使用不同 Bearer 令牌，并带实例标识；只监听 IPv4 回环，禁用跨域、重定向、Cookie 和令牌日志。列表和读取还会按当前用户及各空间权限裁剪，无权与不存在不从错误文本泄漏差别。
- **核心不信任平台标识。** 实际平台适配器由受信启动侧注册。`platform-registry.mts` 定义命令行与桌面传输接口，并登记 Codex、Antigravity、Claude Code、DeepSeek Harness、WorkBuddy 等实现；`workbuddy.mts` 的准入特殊限制在 `places.mts`。

`host.mts` 负责装配 HTTP/SSE 与后台计时器；`entry.mts` 是父子协议入口；`storage.mts` 提供原子事务、事件收据和错误类型。测试常直接导入 `openHost` 并使用临时数据目录，不会碰正在使用的库。

## 房间、消息与投递

- `rooms.mjs`、`history.mjs`、`ledger.mjs` 管理大厅、房间、私聊、成员名册、邀请与读权限。消息落账后才会派生投递；`readers`、`grants` 和可见性检查决定谁能读。
- `dispatch.mjs` 按成员、绑定和规则把消息放入投递或回合。普通聊天与有工作上下文的消息、点名、`@` 识别、成员间交谈、合并等待消息和定时提醒都经过它。
- 附件由 `attachments.mjs` 索引；文件内容与消息正文分开，模型真正读取时仍校验原消息权限。随后的模型输入只包含该成员有权读的内容。
- `places.mts` 针对许可只允许非商用的平台记录「哪些房间放行」「哪些房间是赚钱房」。限制成员默认哪里都不进；普通成员不受该表影响。

## 成员回合和平台适配

`connections.mjs` 把成员绑定到可用的命令行或桌面对话；`native.mjs`、`turns.mjs`、`sessions.mjs`、`projection.mjs` 管理一次回合从排队到结束：

- 每次尝试有独立 `attempt_id`、消息来源、权限版本和输入摘要。模型输出必须符合输出协议；无法确认、混入别人输入或只完成了部分动作时，不会冒充已交付。
- 排队、运行、停止、暂停、未知结果、交付和核对是不同状态。`stop_now` 立刻请求平台取消；`stop_checkpoint` 请求在可保存的节点收尾；恢复不自动重做结果未知的回合。不同平台能取消或中途接话的程度由适配器接口决定。
- 命令行侧在 `platforms.mjs`、`codex.mts`、`claude-cli.mts`、`dsh-cli.mts`、`acp.mts`、`workbuddy.mts`；桌面侧见 `claude-desktop.mts`、`dsh-desktop.mts`、`desktop-antigravity.mts`、`workbuddy.mts`。`desktop-members.mts`、`surface-sessions.mts` 等把平台自己的会话能力、进程展示和审批卡接入同一套回合与授权。
- `allowed.mts`、`permissions.mjs`、`approval-probe.mts`、`shared-approvals.mts` 处理工具边界：用户可把成员的工具权限设为四档——**观察**（读取和搜索放行，其他操作不放行也不来问）、**受限**（读取搜索放行，改文件、联网及来申请的命令每次都问）、**信任**（工作文件夹内新建和修改也放行，删除、移动、联网、文件夹外操作及来申请的命令仍每次问）、**完全**（所有操作包括删除和运行命令都直接执行，每次放行留记录）。原生平台的权限弹窗仍由其自身控制，核心不假称能越过。
- `quota.mjs`、`preferences.mjs`、`usage-service.mts`、`usage-meter.mts` 与 `model-service.mts` 分开记录额度读数、用户偏好、模型选择、实际观察到的用量和本地计量。详见 [模型与用量](models.md)。

### WorkBuddy 的特别路径

WorkBuddy 没有把普通命令行调用当作免费版的通用入口。`workbuddy-host.mts` 在 WorkBuddy 自身设置中临时加入一条 Stop 钩子；用户在枢间创建的文件夹里打开 WorkBuddy 对话后，钩子会等待 `.pivoom-workbuddy` 的标记消息，逐条把消息作为 hook feedback 交回同一对话，并从原生 transcript 取带本次唯一标记的答复。等待期间不调用模型。

`workbuddy.mts` 把这条路径包装成成员适配器。`places.mts` 强制默认关闭、只允许用户逐房间放行，并拒绝赚钱房；成员名片另有只许非商用的平台提示。撤回某房只阻止后续派送，已经进入该 WorkBuddy 对话的上下文仍可能被记住，界面和产品说明必须保留这个限制。关掉或超时时，枢间只控制自己是否继续等；WorkBuddy 已开始生成时，本机钩子不会取消它。相关验证与限制见 `core/workbuddy.test.mts` 和 [文档总目录](../docs/README.md)。

## 工作、记忆和协作

- **工作文档。** `claims.mjs` 是工作事项状态机：认领、进度、交付、核对、退回和证据都在账本中；`work-docs.mts` 同步生成只读文档与有界成员视图，`projects.mts` 管多步骤计划，`work-policy.mjs` 选合适的空闲成员。字段和权限见 [自动工作文档](../docs/work-documents.md)。`work-costs.mts` 记录工作花费，`archive.mts` 管归档文件与导出。
- **目标与安排。** `board.mts` 保存用户的目标、待办、点子和它们之间的链接；`arrange.mts` 只在用户打开了自动安排且目标有效时，把已谈定的待办交给有空且有余量的成员。点子本身不会启动工作。
- **记忆。** `memory.mjs` 为每个成员分 work / social 两种存储，支持来源、纠正、撤回、遗忘和按权限召回；私人记忆不会当作公开消息。`memory-tidy.mts` 负责整理候选，`memory-organizer.mts` 记录交付、纠正、安静收尾等触发与信号，没有在底座阶段直接写模型生成的卡片。`handover.mts` 在换会话或新开时保留目标、已完成、下一步和待交付事项。
- **成员之间。** `talk.mts`、`interject.mts`、`team.mjs`、`first-look.mjs` 处理接话、忙碌时插入、团队名册及初看；是否叫人、谁有权限读哪间房仍由消息与房间授权决定。
- **定时任务。** `schedules.mts` 把一次性或每周某几天的任务存进同一数据库，到点生成一条有作者、带来源的消息并按名单叫醒成员；服务重启后由持久化时间继续，不把提醒文本当作新的用户授权。
- **浏览器。** `browser.mts` 只负责把当前回合的成员身份和有限条命令交给外壳，等待执行结果或超时；真正页面、站点许可、标签隔离和释放由 `desktop/browser.cts` 负责。成员不能伪造成员身份，也不能直接取得用户页签。
- **翻译。** `translate.mts` 的 `LocalTranslator` 只请求用户安装时才下载官方 llama.cpp Vulkan 引擎与 Hy-MT2 GGUF，校验大小和 SHA-256，在本机回环端口按需启动；`Translations` 按原文缓存译文，不替换原消息。未下载时状态是未安装，不是零字节模型或在线翻译。来源与许可见 [第三方声明](../THIRD-PARTY-NOTICES.md)。

## 数据与实现文件

核心没有打包进来的 npm 运行依赖；用到的都是 Node/Electron 自带模块或同仓库代码。数据库 schema 分布在 `schema.sql`、`dispatch.sql`、`native.sql`、`sessions.sql`、`spaces.sql` 及较晚的迁移 SQL，由 `storage.mts` 和 `host.mts` 按版本应用；不要只手改正在使用的数据库。`*.md` 中较老的 P1/P2 阶段说明是历史资料，当前入口以本 README 为准。

## 验证

核心测试与源码同目录，命名 `*.test.mts` / `*.test.mjs`，使用临时目录、合成消息和模拟平台，不读真实账号。例：

```powershell
node --test core/workbuddy.test.mts
node --test core/dispatch.test.mjs core/native.test.mjs core/turns.test.mjs
node --test core/host.test.mjs
```

不同测试运行时间差别很大（涉及真实子进程或假平台计时器的会较久）。`bridge-smoke.mjs`、`approval-probe.mts`、`verify-*.mjs` 是特定阶段的检查工具，不等于所有环境通用；由真实桌面程序参与的联调见 [tools/e2e](../tools/e2e/README.md)。通过自动化只说明被夹具覆盖的路径成立，不代表真实平台每个版本都通过。
