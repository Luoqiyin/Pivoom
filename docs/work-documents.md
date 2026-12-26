# 自动工作文档与记忆数字回执

> 子系统说明，最后核对 2026-12-26。工作文档与记忆整理仍在随第一版演进；当前程序总览见 [文档总目录](README.md) 和 [核心说明](../core/README.md)，具体字段以 `core/work-docs.mts`、`shared/core.mts` 与对应测试为准。

完整文档是工作事项的持久化投影，不是第二本手填账。权威来源是 `work_items`
里的清单、交付、核对和状态，以及追加式的消息、附件名、讨论结论。`Claims.save()`
和读取时的 `WorkDocs.sync()` 只做确定性的生成，不调用模型，不读取成员的主动记忆。
完整版本存库；给成员的是由它派生的紧凑视图。

## 完整文档

类型在 `shared/core.mts` 的 `WorkDocument`，版本快照为 `WorkDocumentRevision`。

| 字段 | 内容 |
| --- | --- |
| `work_id`, `space_id`, `title`, `state`, `owner_id`, `participants` | 事项身份、目标标题、当前状态、负责人和参与人 |
| `materials[]` | 用户来源消息 `message_id`、可读标签，以及该消息附件的 `name/media_type/size/attachment_id`；不含附件字节 |
| `decisions[]` | 两类已记录决定：`user_requirement` 保存用户加入的原文，`previous` 为其加入时已有要求的逐字拼接，不猜哪条作废；`discussion_conclusion` 保存讨论最终结论原文、结论消息与讨论起点 |
| `requirements[]` | 全部现行要求及各自 `id/source/text/mark/state/reason/evidence/review/updated_at` |
| `deliverables` | `status/result_message_id/summary/artifacts/checklist_version/done/skipped/na/missing`；`summary` 是实际交付正文的有界节选，`artifacts` 是交付所附文件名和消息编号，不是状态口号 |
| `verification` | 仅声称完成或独立核对通过、核对人、检查/依据/发现；退改后旧结论不冒充当前核对结果 |
| `progress`, `next_step`, `offered_to` | 当前进展、下一步、待谁接手 |
| `open_items[]` | 从当前要求、阻塞、待交付算出的缺口，如未标记、缺证据、`review_issue` |
| `source_message_ids[]` | 事项合法来源；附件和结论仍只在原消息权限范围内被读取 |
| `history[]`, `history_truncated` | 最近 24 个可见变化事件；更早的完整内容仍在不可变快照里 |

要求状态只用 `pending/done/skipped/not_applicable/changes_requested`；交付状态只用
`not_submitted/incomplete/submitted`。新要求由用户追加时不会自动删除旧要求，新旧及来源都保留。

## 给成员的单份紧凑视图

`WorkDocs.memberView()` 的输出 `WorkMemberProjection`：

- 和这轮有关的（来源相连、交给它的、消息里叫到标题的、它手上正在做的；都没有而用户又叫了它，就给最近动过的一件）：给 `work_id/title/owner_id/state/revision/updated_at`，以及**存在的**
  `progress/next/requirements/materials/decisions/deliverables/open_items` 和最近 3 条 `history`。
  空字段不输出；`requirements` 一份，不再同时给旧 `checklist`；不外带 `sources/costs` 等内部字段。
- 其余未完成事项：只给 `work_id/title/owner_id/state` 一行，成员可以用 `lookup={"work_id":"…"}` 读全文。
- 已有 `verified` 的事项不在无关提示里列出；本轮输入引用到它时仍给完整视图。
- 交付摘要有界节选，完整原文按 `result_message_id` 查；附件只列名字，读取原文仍走原附件授权。

## 自动更新与读取

- 创建、认领、进度、等待、移交、交付、核对及用户 `add_item` 都经 `Claims.save()`，
  可见内容变化才增加 `revision`，内部提醒标记等无变化写入不造空版本。
- 结论形成、消息撤回等追加式变化由 `Claims.document()`/`project()` 的 `sync()`发现并记版本。
- `Claims.project()` 把紧凑视图放入 `work[]`；有工作项时指令要求先读最新要求、资料、决定、交付、未解决项和下一步。
- `Claims.document(space,workId,actor)` 与 `Claims.documentRevisions(...)` 用与事项相同的可见性校验。

## 记忆回执（只有数字和规则码）

`recall.mjs` 的 `seenNotesAudit()` 与 `Memory.finish()` 每次处理答复时，在核心 `receipts`
记一条 `memory.report`，`subject_id` 为该轮 attempt。`detail` 仅含
`carried`（本次是否带候选，0/1）、`offered`（带了几条）、`checked`、`accepted`（收了几条）、
`rejected`、`rules`（固定规则码到条数）。不记候选正文、消息内容、成员资料或拒绝文本。

规则码包括预筛 `limit/invalid_note/invalid_replaces/invalid_message_id/message_not_received/hidden_summary`，
以及存储阶段 `no_projection/not_a_list/wrong_mount/stale_context/unsafe_input/message_not_input/message_unavailable/source_not_readable/source_locked/text_locked/invalid_based_on/unknown_parent/stale_parent/duplicate_work/exists_or_deleted`。

## 权限与当前接线

文档可见性复用车间的成员与消息权限；共享附件不因列名而放宽授权。成员拿到的是与当前任务相关的紧凑投影，完整文档和历史仍由有权用户或成员按 ID 读取。桌面界面已有工作台与事项视图，它们只呈现投影，不成为第二套可手改的权威状态。

私人记忆整理后来已有独立的整理器和宿主计时接线（见 `memory-organizer.mts`、`memory-tidy.mts`、`host.mts`）；上面的数字回执仍只记计数和规则码，不把候选正文写进回执。具体整理效果、模型是否调用以及界面入口应另按对应版本和测试核对，本文不把早期底座描述当作最终产品范围。
