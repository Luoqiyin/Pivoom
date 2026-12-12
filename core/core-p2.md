# 核心 P2 接口说明 v0.1

分支 `feat/core-p2-group-codex`，基线 4bb1eea。第一批只接群聊和权限。协议、鉴权、SSE、退出沿用 P1。数据库 v5 自动迁移旧尝试、候选与权限，降版用备份。下文 HTTP 省略 /api/v2。

## 外壳

- 受信 init 增加 `bindings:[{platform:"agy",space_id,member_id,display_name,domain,session_ref,executable,cwd,purpose,binding_rev,policy_rev,expires_at,exclusive:true}]`。每个空间每个成员一个绑定。值域沿用 P1。优先使用 bindings，单个 agy 兼容旧调用。添加绑定后用原数据目录重开核心。不能向网页暴露原生标识、可执行路径、配置或通用命令通道。
- 大厅用 lobby。私聊先 POST /spaces 取 space_id，使用对方的独立专用会话绑定该空间。禁止跨空间共享同一平台会话。无可用绑定时仍可发消息，显示“已存入空间，未派发”，不会在日后加人时自动补投。
- GET /spaces/{id}/native → `{members,attempts,binding}`。读取 members 数组，每项在 P1 绑定字段上增加 platform、tier 和 permission_scope='platform_requests_only'，删除 highest。binding 仅单成员时兼容。错误时 tier 可能为 null。attempts 仍按 attempt_id 查。SSE space.changed 后重读 native 和 snapshot。
- 只有一个发送动作。POST /spaces/{id}/messages 传 `{client_request_id,body,mentioned_member_ids:[],reply_to_message_id:null}`。点名用 ID 数组，空数组表示未点名。界面不传 local_only，不调用 /turns。201 表示消息和路由已持久化，等价重送 200，异义重号 409。忙时也接收。旧 local_only:true 仅兼容既有保存操作，/turns 仅旧式单 agy 初始化可用。
- POST 的 message 和 GET /spaces/{id}/snapshot 的 messages 含 `deliveries:[{member_id,mode,state,attempt_id}]`。消息状态 posted 表示发到空间，native_reply 表示成员回群。mode=full 全文点名或私聊、duty 值守初看、summary 一行摘要。state=queued 等待，attempt_id=null。派发后全文和值守跟随 P1 尝试状态，同批共享 attempt_id。summary 仅搭载于下次请求，included 表示已放入该批输入，不能标为已读或已回复。blocked 表示版本或受众校验拦截。没有投递则为空数组。
- 同空间同成员静默 2 秒合批，最长 8 秒，忙时 SQLite 排队，用户暂停和未知结果保持阻塞，解除后接着送未派部分。已提交的尝试重启只查回，不再提交。停止、修改、恢复、人工了结仍用 P1 受信 control 和 attempt_id。值守看首行摘要（正文合并空白取前 100 个 UTF-16 单元），优先空闲，同等轮换，无自动认领。成员答复可用 mentioned_member_ids 点名，缺省解析明确的 @ID 或唯一名称。不点名的答复不启动新回合，同一条因果链不重复叫醒已点过的成员。

## 成员权限

受信父进程发 `{type:"permission.mode",instance_id,command_id,space_id,member_id,binding_rev,policy_rev,tier}`，返回 `{tier}`。换档撤销在等的旧挑战。原 highest=1 迁为 full，其余 limited。换绑定或 policy_rev 递增回 limited。更改只由用户本人发起，审批窗口协议沿用 P1。

| tier | 平台发来批准请求时 |
|---|---|
| observe | 读和搜索放行，其他拒绝，不弹窗 |
| limited | 读和搜索放行，其他每次问 |
| trusted | 另放行可核准在工作目录内的新建和修改，路径不明、多目标有越界、删除、移动、命令、联网仍问 |
| full | 逐次允许并留记录 |

只处理平台交来的请求。平台自行放行的动作不可见。工具和路径分类依赖平台提供的结构化信息，路径检查不提供操作系统级隔离。
