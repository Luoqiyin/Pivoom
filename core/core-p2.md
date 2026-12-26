# 核心 P2 接口说明 v0.1

> **历史阶段接口说明，不是当前 API 合同。** 分支名、数据库版本与「P2 新增」的范围只对应当时提交；现在以 [core/README.md](README.md)、`shared/core.mts` 和当前路由为准。

分支 `feat/core-p2-group-codex`，基线 4bb1eea。含群聊、权限和独占 Codex 线程。协议、鉴权、SSE、退出沿用 P1。数据库 v6 自动迁移旧尝试、候选与权限，降版用备份。下文 HTTP 省略 /api/v2。

## 外壳

- 受信 init 增加 `bindings:[{platform:"agy",space_id,member_id,display_name,domain,session_ref,executable,cwd,purpose,binding_rev,policy_rev,expires_at,exclusive:true}]`。每个空间每个成员一个绑定。值域沿用 P1。优先使用 bindings，单个 agy 兼容旧调用。添加绑定后用原数据目录重开核心。不能向网页暴露原生标识、可执行路径、配置或通用命令通道。
- 大厅用 lobby。私聊先 POST /spaces 取 space_id，使用对方的独立专用会话绑定该空间。禁止跨空间共享同一平台会话。无可用绑定时仍可发消息，显示“已存入空间，未派发”，不会在日后加人时自动补投。
- GET /spaces/{id}/native → `{members,attempts,binding}`。读取 members 数组，每项在 P1 绑定字段上增加 platform、tier 和 permission_scope='platform_requests_only'，删除 highest。binding 仅单成员时兼容。错误时 tier 可能为 null。attempts 仍按 attempt_id 查。SSE space.changed 后重读 native 和 snapshot。
- 只有一个发送动作。POST /spaces/{id}/messages 传 `{client_request_id,body,mentioned_member_ids:[],reply_to_message_id:null}`。点名用 ID 数组，空数组表示未点名。界面不传 local_only，不调用 /turns。201 表示消息和路由已持久化，等价重送 200，异义重号 409。忙时也接收。旧 local_only:true 仅兼容既有保存操作，/turns 仅旧式单 agy 初始化可用。
- POST 的 message 和 GET /spaces/{id}/snapshot 的 messages 含 `deliveries:[{member_id,mode,wake,state,attempt_id}]`。消息状态 posted 表示发到空间，native_reply 表示成员回群。mode=full 全文点名或私聊、duty 值守初看、summary 一行摘要。state=queued 等待，attempt_id=null。派发后全文和值守跟随 P1 尝试状态，同批共享 attempt_id。未激活的 summary 搭载于下次请求，included 表示已放入该批输入，不能标为已读或已回复。blocked 表示版本或受众校验拦截。没有投递则为空数组。
- 同空间同成员静默 2 秒合批，最长 8 秒，忙时 SQLite 排队，用户暂停和未知结果保持阻塞，解除后接着送未派部分。已提交的尝试重启只查回，不再提交。停止、修改、恢复、人工了结仍用 P1 受信 control 和 attempt_id。值守看首行摘要（正文合并空白取前 100 个 UTF-16 单元），优先空闲，同等轮换，无自动认领。成员答复可用 mentioned_member_ids 点名，缺省解析明确的 @ID 或唯一名称。不点名的答复不启动新回合，同一条因果链的自动回访受新内容和剩余授权控制。

## 成员权限

受信父进程发 `{type:"permission.mode",instance_id,command_id,space_id,member_id,binding_rev,policy_rev,tier}`，返回 `{tier}`。换档撤销在等的旧挑战。原 highest=1 迁为 full，其余 limited。换绑定或 policy_rev 递增回 limited。更改只由用户本人发起，审批窗口协议沿用 P1。

| tier | 平台发来批准请求时 |
|---|---|
| observe | 读和搜索放行，其他拒绝，不弹窗 |
| limited | 读和搜索放行，其他每次问 |
| trusted | 另放行可核准在工作目录内的新建和修改，路径不明、多目标有越界、删除、移动、命令、联网仍问 |
| full | 逐次允许并留记录 |

只处理平台交来的请求。平台自行放行的动作不可见。工具和路径分类依赖平台提供的结构化信息，路径检查不提供操作系统级隔离。

## 用户纠正后的唤醒规则

N06 §2.3、N08 §2.1、N09 §2.7、N19 V25 和后端定案 §6 共同适用。不要展示“没有 @ 就只请一位值守”。mode 只描述送达内容，另读 wake。

- 全文给点名和主责，重合去重，wake 为 mention 或 owner。私聊 direct。明确需求尚无归属、无人点名时按 wake=duty 询问值守。普通聊天不触发认领。
- 其他成员得到摘要。wake=null 只入收件箱，引用对象 quoted、已有参与者 participant、订阅 subscription、接续 conversation 可合批交给成员自行判断，允许多人发言、稍后接话或沉默。明确广播只入收件箱。
- 当前工程缺少完整工作台和话题来源。受信 init 可给 routing 数组，每项用 space_id 加 client_request_id 或所引用的 message_id 指向已知事项，可给 kind=request 或 broadcast、owner_id、participants。成员可用绑定 follow 表达关注。没有业务依据不会把一句闲聊判为需求。允许按原尝试重核权限取全文的 readMessage 在适配器边界，未给普通页面开放。
- 当前工程的初始策略是新对话无其他线索时给在场空闲聊天成员一次合批摘要，之后优先接续前次实际回应、被引用或关注的成员，无匹配时轮转。它是可调整的实现选择。纯自动回访默认不扩展；受信配置 continuation_budget 允许按空间和成员累计有限回访，有重复内容或授权耗尽则只收摘要。

## Codex 增量

- 继续用 bindings 数组，Codex 设置 platform=codex、domain=cli。session_ref 为本人明确选择的独占测试线程 ID，cwd 必须与原线程工作目录匹配，executable 是绝对路径。只接没有其他写者、没有在途回合和排队项的已知线程。无法证明其他应用是否正在写入时不要绑定。核心不负责发现、创建或接管用户工作线程。桌面共享守护进程及跨窗口队列未验证。
- 队列、修改和停止沿用外壳接口。核心在可派前保存合批，忙时的 queued 是核心等待。交给 Codex 时用原 attempt_id 作 clientUserMessageId，thread/queue/add 后观察原生消费。只对仍在队列的本次 ID 请求 start。原生 queued / started / terminal 各有独立回执。核不到终态保留未知，重启查 thread/read 的原输入、修改与最终答复。平台明确失败对应 ended_without_reply 和 platform_failed。
- 修改和检查点用 turn/steer 附带 expectedTurnId，立刻停用 turn/interrupt 指向同一 turnId。只采纳原线程原回合的 final_answer。审批走 P1 受信窗口，权限仅作用于平台提交审批的请求，Codex 权限请求按 turn 范围返回，不批准整会话。
- 假适配器回归用 `node --test core/dispatch.test.mjs core/codex.test.mjs core/native.test.mjs core/acp.test.mjs`。本机受控样本可离线执行 `node core/verify-p2.mjs <证据目录>`，只需要 events.ndjson、readback.json 和 state/core.sqlite。不要传入平台目录。

## 12 月 12 日全忙与引用补充

- 人发到大厅、没有点名或既定主责、没有明确标为纯广播，且能接收的在线成员全忙时，只选其中一位排队。投递为 `mode=duty, wake=conversation, state=queued`，其他成员只留被动摘要。忙完自动取出，合批和幂等沿用原规则。此处的 duty 只表示忙时暂存给一人先看，不产生任务或主责。仍有人空闲时按上面的普通接话规则。暂停成员可以排队，恢复前不派发。没有可用或可等待的绑定时，消息仍发布，deliveries 为空。
- /snapshot 的成员答复带 reply_to_message_id，指向本批首条实际触发的原消息，跳过随带的被动摘要。多位成员同时答同一条时各有独立 message_id、attempt_id，reply_to_message_id 一致。引用不可见时仍按原有授权规则隐藏。

## 两批评审修正

- 继续聊天时优先核对引用或上一条人类消息对应的原投递，包括仍排队和正在办理的尝试。一直忙时只排给一位，wake=conversation，旧记录中的 wake=busy 保留。暂停期间的新消息可持久排队，恢复后只派未领走的部分。
- 成员答复含非空 mentioned_member_ids 时按结构化 ID 处理，否则按花名册最长匹配正文中的 @名字 或 @ID。允许紧接中文，英文、数字、下划线后不能紧接同类字符。重名不猜。授权过期但明确列在本大厅绑定中的成员可被提及，不给其投递或补授权限。未知成员、无关空间与无权引用仍拒绝。
- Codex 在决定权限之前核对完整申请。命令、执行环境、工作目录、额外权限、目标协议和主机、读写路径及范围按实际请求进入受信窗口的 title 与 impact。未限定主机的联网会明确说明。只有纯读申请可归入 read。无法完整表达的申请直接拒绝，包括未知字段、不支持的路径表达式、缺失操作详情、超长或含禁止字符的内容。该检查优先于四档权限。

## 长命令审批与拒绝提示

- 受信窗口收到的 title 和 impact 各限 4000 个 UTF-16 单元，按转义、拼接后的长度核验。换行 LF、CRLF 和 Tab 以可见的转义文本显示，不改平台原命令或实际路径。单独的 CR、其他控制字符、双向控制和零宽字符仍拒绝。
- 内容无法完整、安全展示时直接拒绝，不发出可点允许的挑战，完全档也适用。/native 的 attempts[].approval_reason 为固定码 `approval_incomplete`，同步权限钩子等待时见下节。建议提示“权限申请无法完整显示，已拒绝，请到平台核对”。这只说明本次尝试中曾有权限申请被拦截，终态另看 state。
- 已有 reason（例如 max_tokens）保留。没有其他原因时 reason 也返回 approval_incomplete。请优先看 approval_reason 并避免同码重复提示。回执 permission.incomplete 按空间和尝试保存，不记录命令、路径或拒绝原文。主动点拒绝、观察档按策略拒绝均不记此码。

## 原生权限和本机审批等待

`GET /api/v2/spaces/{space_id}/native` 的 `members[]` 和单成员 `binding` 增加 `native_permissions` 和 `tier_pending`。原 `tier` 表示用户选择。尚无平台回报或连接已断时 `native_permissions` 为 null。空间授权与收件人仍由核心逐条核定。原生沙箱的联网读数只描述工具的默认网络权限，平台模型通信、收件人范围和临时批准另看，不能据此声称没有外发。

- Codex 每次恢复线程显式指定沙箱、审批策略和审批人。观察、受限、信任均要求只读、默认禁止联网，平台送来的申请由核心按档位区分。只有本人通过受信通道选定完全档才申请完全访问。完全档允许原生读写和联网，平台直接放行的动作可能不触发枢间审批。
- Codex 核对成功示例为 `{"status":"verified","applied_tier":"limited","sandbox":"read-only","network_access":false,"approval_policy":"on-request","approvals_reviewer":"user"}`。完全档期望 `danger-full-access`，审批策略和审批人相同。核对缺项或不符时成员 `state=unavailable`、`reason=native_permission_mismatch`，回报 `status=mismatch`、`applied_tier=null`，展示能识别的实际字段，其余为 null。不得按所选档位填充实际值。
- 受信 `permission.mode` 返回的 `tier` 表示已保存。Codex 加载或等待换档时 `tier_pending=true`。正在执行的回合可能仍持有原权限，尤其从完全档降档时，需立即终止就用立刻停。旧审批挑战失效，等待期不再授权或传入新的修改，停止仍可用。空闲后重新连接，核对成功后才继续派发。结果未知的尝试仍需先核查或人工了结。换绑定或政策版本时回到受限。
- Antigravity 例为 `{"status":"reported","mode":"default","applied_tier":null}`。读取 ACP 会话模式及其更新，缺失或冲突时 `status=unknown`、`mode=null`。当前会话列出的 default、accept-edits、plan 无法逐档对应四种权限。保留原生设置，不自动切换模式。四档只裁决平台交来的请求，不能由模式推断实际读写和联网限制。
- 当同一线程、同一回合的同步 PermissionRequest 钩子等待时，`attempts[].approval_reason` 和 `reason` 暂时均为 `permission_hook_waiting`。建议提示“申请先交给了本机另一个工具，请到那里处理”。最后一个匹配钩子结束或回合结束、断线后清除等待，恢复原原因。重启不重放旧等待。按尝试记录 `permission.hook_started`、`permission.hook_completed` 或 `permission.hook_cleared`，不记钩子路径、输出或标识。等待不代表允许、拒绝或某个特定工具已接管。
