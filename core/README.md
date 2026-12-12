# P0 本机核心

Node 24，使用内置 SQLite。运行时需要 FTS5 和 trigram。安装包须同时携带 schema.sql 和仓库内依赖，入口不导入 Electron、平台 CLI 或外壳。无 IPC 时入口直接退出。Node 宿主用 child_process.fork，桌面宿主用 utilityProcess.fork。每个数据目录只允许一个核心。宿主负责选择当前用户私有的本地目录，保持权限隔离，不用共享盘。

## 对接

- 子进程发 hello，含 protocol 1 和随机 challenge。父进程在同一私有通道回 init，原样带协议、挑战及绝对 data_dir，可选 legacy_path。子进程回 ready，含协议、挑战、instance_id、port、read_token 和 write_token，或 error 和错误码。校验通道及挑战，凭据仅由父进程在内存保存。双开返回 already_running。
- 父进程每十秒发 ping，退出发 drain，均带 instance_id。收到 pong 或 drained，退出以子进程 exit 为准。父通道断开或心跳中断一分钟会收尾。托管外壳负责退避和重启。
- 主进程只代理允许的操作。使用 IPv4 回环和 ready 给出的动态端口，Authorization 用 Bearer，GET 与 POST 分别取读和写令牌，附 X-Pivoom-Instance。POST 使用 JSON，最大 64 KiB。禁用跨域、重定向、Cookie 和令牌日志。请求体不接受主体、代授权或跨空间覆盖字段。
- GET /api/v2/health 和 /api/v2/spaces 查状态、空间和历史名册。POST /api/v2/spaces 按 peer_id 新建或复用私聊。空库只有本机用户和大厅。P0 只有本机操作者，历史成员不能登录或发言。
- GET /api/v2/spaces/{space_id}/snapshot 返回 space、messages 和 tasks。POST 同空间的 messages 接收 client_request_id、body、显式 local_only 为 true，可带 reply_to_message_id 和 mentioned_member_ids。tasks 接收 client_request_id 和 title。新登记返回 201，等价重送 200，异义同号 409。普通发送无可用成员，返回 409。历史内容的原号可查回。仅本地记录与已登记任务都不会自动派发。
- GET /api/v2/events 为 SSE，事件名 core。每次连接先发 snapshot.reset 和 health.changed。space.changed 只给空间、版本和原因。重连重取列表与快照，丢弃旧实例和低版本响应。受限与不存在的读取均返回 404。
- RuntimeRegistry 是独立、未挂到 HTTP 的可信适配器接口，仅供后续接入。未挂载任何真实适配器。未获准的第三方代码不得在核心中运行。

## v1 迁移及回退

1. 保留旧应用和原库。在旧应用停写、正常关库后，用 SQLite 一致性备份生成独立 public_group 数据库副本。只传完整、已检查点的副本，不复制运行中的主文件，不丢弃 WAL 或日志文件。旧版其他实验库不适用。
2. 在全新数据目录首次启动时传副本的绝对路径。校验文档、请求摘要、引用及完整性。DDL、导入和回执同一事务，失败返回 migration_failed。修复副本后可重试。迁移完成后通常省略 legacy_path，同一内容可重复启动，不允许拿另一份源覆盖已有库。
3. 用空间快照核对有权历史。来源快照与历史回执仅在本机账本中保留，不从 HTTP 返回原文档、旧绑定或历史权限。无当前原生能力。新库仅含 P0 本地记录，旧设置和证据保留供后续迁移，不恢复自主执行。
4. 需要回退时先 drain 并等进程退出，保留新目录，使用原版本和未改动的旧库。新写入不会反向合并。恢复 P0 时使用原新目录。不要同时运行两套写入端。数据目录及备份含私有内容，不提交、不公开。

## 验证

- `node --disable-warning=ExperimentalWarning --test core/host.test.mjs` 使用合成数据与真实子进程，包含双开、崩溃、轮换、迁移失败及受限读取。
- `node core/bridge-smoke.mjs` 在外壳合入后可用，也可传一个可信的 core-host.cjs 路径。验证代理接口，无界面。
- `electron --user-data-dir=<isolated-directory> core/electron-smoke.cjs` 单独验证桌面运行时的子进程，不开窗口。使用已安装的 Electron 和独立测试目录。
