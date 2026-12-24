# 通信协议规范

使用智能体凭证的原生通信方法、身份边界、离线消息和结果查询见 [数字员工自主通信](native-employee.md)。

入口与可运行示例见 [Agent 接入指南](agent-access.md)。直连 Agent 实现网关侧协议，AgentClient 托管的 Agent 实现本地接口。

## 1. 设计原则

本协议用于**用户页面、网关、终端 AgentClient、本地 Agent** 四方之间的实时通信。设计时参考了以下业界成熟方案：

| 参考协议 | 借鉴点 |
|---------|--------|
| **JSON-RPC 2.0** | 请求/响应信封、`id` 关联、标准错误对象 |
| **LSP (Language Server Protocol)** | 流式进度通知（`$/progress`）、部分结果（partial results） |
| **MCP (Model Context Protocol)** | JSON-RPC 2.0 信封、能力协商、typed content |
| **A2A (Agent2Agent)** | Agent 身份标识、任务（task）语义、多轮协作 |
| **STOMP / MQTT** | 基于主题的发布订阅思想（用于 agent_list 广播） |

注意：本协议不照搬 MCP 的工具调用模型。本地 Agent 自己就是 AI，工具调用、确认、提示等由 Agent 自行决定并通过流式消息输出；`capabilities` 仅作为描述性标签供页面展示。

设计原则：
- **基于 JSON-RPC 2.0**：信封简单、成熟、易于调试
- **统一信封**：所有消息用同一格式，便于统一日志和审计
- **请求可追踪**：每个请求有唯一 `id`，响应和流式 chunk 都能对应
- **能力协商**：连接建立时交换能力，避免硬编码
- **用户隔离**：每个 Agent 属于一个用户，用户只能管理自己的 Agent
- **流式原生支持**：不依赖 HTTP SSE，WebSocket 内原生支持进度通知
- **错误标准化**：错误码、错误消息、扩展数据分离

## 2. 消息信封

所有 WebSocket 消息都是 JSON，必须符合 JSON-RPC 2.0 基本结构。

### 2.1 请求/通知

```json
{
  "jsonrpc": "2.0",
  "id": "req-uuid-or-null",
  "method": "agent.chat",
  "params": {"task_id":"task-001","session_id":"session-001","type":"chat","content":"查询日班"}
}
```

- `jsonrpc`: 固定为 `"2.0"`
- `id`: 请求唯一标识，字符串或数字；通知（不需要响应）为 `null` 或省略
- `method`: 方法名，点分命名空间，如 `agent.chat`、`system.heartbeat`
- `params`: 方法参数，对象或数组，推荐对象

### 2.2 成功响应

```json
{
  "jsonrpc": "2.0",
  "id": "req-uuid",
  "result": {"task_id":"task-001","status":"accepted"}
}
```

### 2.3 错误响应

```json
{
  "jsonrpc": "2.0",
  "id": "req-uuid",
  "error": {
    "code": -32600,
    "message": "Invalid Request",
    "data": {
      "detail": "missing required field 'agent_id'"
    }
  }
}
```

## 3. 认证与授权

### 3.1 登录与 JWT

账号密码通过 HTTP 接口换取 JWT：

```
POST /auth/login
Content-Type: application/json

{"name": "admin", "password": "..."}
```

响应：

```json
{"token": "eyJhbGciOi...", "user": {"id": "u-xxx", "name": "admin"}}
```

密码错误返回 `401`。密码以 scrypt 哈希存储在 `users` 表。

以下带凭据的 URL 仅用于辨认旧版连接。新接入使用下一节的首帧认证。

```
/ws/agent?token=eyJhbGciOi...
/ws/admin?token=eyJhbGciOi...
```

JWT 为 HS256 签名（密钥：`AGENT_MANAGE_JWT_SECRET`），`sub` 即用户 ID，有效期由 `AGENT_MANAGE_JWT_TTL` 控制（默认 7 天）。Token 缺失、签名错误或过期，网关返回 `401 Unauthorized`。

### 3.1.0.1 WebSocket 首帧认证（推荐）

query 凭证（`?token=` / `?key=`）会随完整 URL 落进反向代理 access log、shell 历史与浏览器记录。新客户端应改用**首帧认证**：不带 query 凭证升级连接，第一条消息必须是 `auth` 请求（10s 内未完成即被断开，close code `4001`）：

```json
{ "jsonrpc": "2.0", "id": "auth-1", "method": "auth", "params": { "token": "<JWT>" } }
```

- `/ws/agent` 可使用 `token`（JWT）或 `key`（`amk_` 接入凭证）之一。`/ws/admin` 仅接受 `token`
- 认证通过收到正常响应后，连接才进入已认证状态，之后的消息按常规处理
- 认证失败收到 `-32004` 错误响应并断开（`4001 invalid credentials`）；首帧不是 `auth` 同样断开
- query 凭证路径保留（存量终端兼容），新代码不应再使用

### 3.1.1 接入凭证

控制台「接入凭证」（`/admin#keys`）按绑定对象区分凭证类型。三类凭证都可通过 `auth.params.key` 提交，具体权限取决于绑定记录。

| 名称 | 获取方式 | 使用范围 |
| --- | --- | --- |
| 智能体凭证 | 在「智能体凭证」为指定 `agent_id` 签发直连实例专属密钥 | 仅限该实例注册。获批后可调用原生通信方法，不能以连接器身份报到 |
| 设备凭证 | AgentClient 配对获批后自动保存，可在「设备凭证」中管理 | 绑定 `connector_id`，仅允许该连接器报到并注册已分配的托管实例 |
| 通用密钥（兼容） | 旧版未绑定实例或连接器的普通密钥 | 沿用原有接入权限，不能注册已绑定智能体凭证的实例，也不能发起原生智能体通信 |

直连示例从 `YWM_GATEWAY` 读取网关地址，从 `YWM_DEVICE_KEY` 读取智能体凭证。以下四行依次为首帧认证请求、网关响应、直连程序发出的注册请求及网关的注册响应。

```jsonl
{"jsonrpc":"2.0","id":"auth-1","method":"auth","params":{"key":"amk_REPLACE_ME"}}
{"jsonrpc":"2.0","id":"auth-1","result":{"status":"ok","agent_id":"office-echo-01","brand_id":"office","brand_name":"办公助手","name":"文本回显","capabilities":[],"approval_status":"approved"}}
{"jsonrpc":"2.0","id":"reg-1","method":"system.register","params":{"protocol_features":["unified_chat_v1"]}}
{"jsonrpc":"2.0","id":"reg-1","result":{"status":"ok","server_time":"2026-01-05T08:00:00.000Z","protocol_features":["unified_chat_v1"]}}
```

**1.1.8 原生直连可协商统一接单。** 每次 `system.register` 请求在 `params.protocol_features` 中声明 `unified_chat_v1`，仅当本次成功响应在 `result.protocol_features` 中确认才启用。工作台单聊和 `agent.task.create` 均以带非空请求 ID 的 `agent.chat` 下发，`metadata.sender.kind` 为 `human` 或 `agent`，`sender.id` 为真实账号 ID 或实例 ID。接收方先按原请求 ID 应答 `{task_id,status:"accepted"}` 或返回错误，接单后才上报 `$/progress`。未确认时按 [兼容模式](workbench-chat.md) 处理。用户端请求 ID 不得使用网关保留的 `ywm-chat-` 前缀。

**仅智能体凭证增加实例信息。** `result.agent_id` 标识当前实例。`brand_id` 和 `brand_name` 在无品牌时均为 `null`。`name` 是实例名称，`capabilities` 是能力数组，`approval_status` 的值为 `approved` 或 `pending`。收到 `status:"ok"` 后仍须注册，获批后才能收发任务。

使用用户 JWT、通用密钥或连接器设备凭证时，成功结果仍为 `{"status":"ok"}`。旧网关同样不返回实例信息。1.1.5 的四项配置继续兼容，另设 `YWM_AGENT_ID` 和 `YWM_BRAND_ID`，开放模式下无品牌可省略后者。

- `device_key.create` 返回的明文为 `amk_` 加 24 字节随机数的 base64url 编码，**仅在创建时返回一次**。异步配对用客户端生成的 `claim_key`，获批后作为设备凭证。`device_keys` 表只存密钥的 SHA-256 哈希。
- 密钥没有固定到期时间。网关根据凭证的属主确定 `owner_id`。
- 未知、已吊销或属主被禁用的密钥均无法认证。首帧认证失败会关闭连接，旧版 URL 认证失败返回 HTTP 401。`/ws/admin` 不接受 `amk_` 凭证
- `token` 与 `key` 二选一（同时带 `token` 时忽略 `key`）；未配置数据库时密钥认证不可用（`401`）

### 3.2 Agent 所有权

网关从认证凭证提取 `owner_id`，忽略注册请求中自行填写的 `owner_id`。已绑定智能体凭证的实例不能改用用户 JWT、通用密钥或设备凭证注册。

工作台通过 `/ws/admin?scope=own` 获取自己的设备和实例，通过 `directory.list` 获取组织公开的人员与数字员工。管理员在资产管理页可以查看其他账号的设备和实例，工作台对话权限仍按当前账号判断。

### 3.3 操作授权

- 个人智能体只接受属主的任务。管理员也不能直接调用其他账号的私人实例。越权调用返回 `-32004`。
- 数字员工须由管理员显式发布。调用者先通过 `session.create {agent_id}` 获取独立会话，再通过 `task.create` 发起 `type="chat"` 任务。不可指定工作目录、命令或外部上下文 ID。网关从登录账号写入 `metadata.sender`，其中包含 `id`、`employee_id` 和 `display_name`。
- 网关仅向任务发起账号转发实时进度和待确认请求。其他用户与托管账号均不能代为确认、取消或读取聊天记录。接入端须按实例、发送人和会话隔离业务上下文，详见 [Agent 接入指南](agent-access.md)。

### 3.3.1 组织通讯录

| 方法 | 参数 | 行为 |
| --- | --- | --- |
| `directory.list` | `{include_candidates?}` | 返回 `entries`。仅管理员可设 `include_candidates:true` 获取可发布的 `candidates` |
| `directory.set` | `{kind, id, employee_id, display_name, department?, position?}` | 管理员维护真人档案或发布、更新数字员工。部门用 `/` 分隔，最多 8 层 |
| `directory.remove` | `{kind:"digital", id}` | 管理员撤回发布，其他人不可再发新任务。用户自己的历史仍保留 |

`kind="human"` 的 `id` 是启用账号的用户 ID，`kind="digital"` 的 `id` 是 Agent 实例 ID。客户端用类型和 ID 共同定位，不能用工号 `employee_id` 路由。工号在组织内唯一，`employee_id_locked:true` 表示由统一身份系统绑定。数字员工有 `online` 状态。候选实例须由启用的管理员账号持有、已经通过审批，关联的品牌须启用。系统不按机器所在位置判断是否属于服务器，发布前请核对实例。

调用列表后，该连接可以接收 `directory.changed {}` 并刷新列表。在线状态更新使用 `directory.presence {online:[...]}`，其中只包含在线或忙碌的数字员工实例 ID。

### 3.3.2 真人私聊

真人消息由网关直接存储并通知双方，不经 Agent。发送人由当前登录身份确定。`peer_id` 必须是另一位启用用户的账号 ID。消息 ID 使用十进制字符串。

| 方法 | 参数 | 结果 |
| --- | --- | --- |
| `direct.list` | `{limit?, offset?}` | `{conversations, total, total_unread}`，单页最多 200 条 |
| `direct.history` | `{peer_id, limit?, before_id?, after_id?}` | `{messages, has_more}`，单页最多 100 条。两个游标不能同时使用 |
| `direct.send` | `{peer_id, text, client_message_id}` | `{message, duplicate}`。文本非空且不超过 4000 个 UTF-16 代码单元。重试沿用原客户端消息 ID |
| `direct.read` | `{peer_id, through_id}` | `{unread_count}`，更新本人截至该消息的已读位置 |

`client_message_id` 为 1 至 64 位字母、数字或 `._:-`。新消息触发双方的 `direct.changed {peer_id}`，已读变化只通知本人其他在线页面和当前页面。通知不包含消息正文，客户端按需增量读取。

### 3.4 会话与消息持久化

会话与消息存储在 MySQL（`sessions` / `messages` 表），按 `owner_id` 隔离。用户侧方法：

| 方法 | 参数 | 结果 |
|------|------|------|
| `session.list` | `{agent_id?, if_version?}` | `{sessions: [{id, agent_id, title, workdir, created_at, updated_at, message_count, preview, history_version}], version, not_modified?}`，`preview` 为最后一条消息的摘要（≤80 字，供列表展示）；`agent_id` 省略时返回该用户全部会话（含群会话，`agent_id = group:<gid>`） |
| `session.info` | `{id, if_version?}` | 定向读取单个本人会话，返回 `{session, has_active_tasks}`；版本未变时返回 `{not_modified:true, history_version, has_active_tasks}`；不存在或非本人会话返回 `{deleted:true}` |
| `session.create` | `{id?, agent_id, title?, workdir?}` | Session 对象（`id` 缺省由服务端生成） |
| `session.rename` | `{id, title}` | `{status: "ok"}` |
| `session.set_workdir` | `{id, workdir}` | `{status:"ok", workdir}`；空串 = 解绑。绑定后该会话的 `task.create` 网关会在 `metadata.workdir` 注入目录（单 Agent / 群聊 / 编排子任务统一生效），本地 Agent 据此切换工作目录，不识别则忽略 |
| `session.delete` | `{id}` | `{status: "ok"}`（级联删除消息；有活动任务时拒绝，须先停止任务） |
| `session.clear` | `{id}` | `{status: "ok"}`；保留会话及目录绑定，删除工作台历史；有活动任务时拒绝 |
| `message.list` | `{session_id, limit?, before?, before_id?, if_version?}` | `{messages: [...], total, active_tasks: [...], history_version, not_modified?}`；`before` 为毫秒时间戳，与 `before_id` 组成复合游标，避免同毫秒消息漏页 |

落库与同步规则：

- `task.create` 先保存 `role=user` 消息，再派发任务。`content` 为 `{text, attachments?}`；显式指定的会话必须存在且属于请求用户，未指定时可自动创建。`metadata.client_message_id` 可提供长度不超过 64 的稳定用户消息 ID；重复请求/重新生成时，同一属主、会话、角色和相同内容才允许复用，避免历史重复。
- `$/progress` 按 `task_id` 缓冲；完成、失败、取消或超时后写入 `role=assistant`。`content` 包含 `{chunks, error?, started_at, duration_ms, status}`，即使没有输出也记录终态。`status` 为 `completed` / `failed` / `cancelled` / `timeout`。
- 最终消息落库失败时，网关保留固定消息 ID 并退避重试；对账不能恢复写入时返回明确的存储错误，页面保留现有内容并提示尚未同步，不能把成功的旧快照误当成完整历史。优雅关闭会把仍在执行的任务标为中断，并在关闭数据库前等待写入队列。
- 同一属主、会话的写入串行执行；历史读取等待在途写入。MySQL 在会话行锁内分配递增消息时间；分页按 `(created_at, id)` 排序，`before_id` 必须与 `before` 一起提供。
- 创建、重命名、目录修改、清空、删除以及消息保存完成后，网关向同账号的所有在线页面推送 `session.changed`，参数为 `{session_id, agent_id?, deleted?, messages_cleared?}`。页面收到通知后向服务端对账，不能把另一个标签页的缓存直接当作自己的会话状态。
- `active_tasks` 是该会话当前任务快照：`{task_id, session_id, agent_id, group_id?, parent_task_id?, created_at, content:{chunks}, status:"running"|"waiting"}`。新页面和重连页面据此恢复流式输出、待确认操作和任务耗时；最终消息落库后由历史版本替换活动占位。
- 多实例通过总线把进度交回任务发起实例处理，并以 Redis 共享有过期时间的活动快照。普通文本块继续走进度事件，不为每个块触发完整历史拉取。

同步减负：

- `sessions` 缓存消息数量、80 字摘要、最后消息及 `history_version`，随消息写入在同一事务内维护；清空同步重置。目录与计数读取不再扫描消息历史，追加消息也不再为时间戳查询整段历史的 MAX。
- `session.list.version` 是轻量目录元数据的版本标识；传入相同 `if_version` 时返回 `sessions:[]` 和 `not_modified:true`。`session.info` 使用数值 `history_version` 定向检查单个会话。
- `message.list.if_version` 只用于最新一页。版本相同且没有活动任务时，返回 `not_modified:true`，省略消息载荷（`messages:[]`）；客户端必须保留已有正文和视图，不得把空数组解释为清空。存在活动任务或分页读取时仍返回完整快照。浏览器本地仍有待对账任务时不发送条件版本，以收敛丢失的运行态。
- 普通 `session.changed` 合并 80ms 内同会话事件，只查询该会话；首次连接和重连执行全量目录对账，其他会话未打开时延迟加载正文。无变更的页面每 5 分钟兜底检查，隐藏页面暂停轮询，短暂切换焦点不触发查询；并发后台历史读取共用一个在途请求。
- 多实例 Redis 的普通输出检查点每 2 秒合并写一次；关键交互立即保存，同任务最多一个排队/在途快照和一个 dirty 标记，慢 Redis 不会持续积累重复快照。实时输出仍走 WebSocket 增量。
- `0007-session-history-summary` 迁移只在首次升级时回填已有会话摘要。多实例升级须协调切换写入版本，避免旧程序写入后不维护新的聚合字段。

浏览器只缓存历史以加速打开，并单独保留草稿、当前页面选择和个人界面偏好。缓存按账号隔离；会话目录和消息以服务端为准，迟到的旧请求不得覆盖新记录或恢复已清空/删除的消息。

`session.clear` 清除的是本系统的工作台历史，不承诺清理第三方智能体的原生上下文；需要全新上下文时应创建新会话。活动快照用于页面重连恢复，不代表第三方智能体在网关硬崩溃后可以自动续跑。

### 3.4.1 全局任务摘要与团队工作台

`task.list` 用于当前账号跨会话、跨实例的活动任务，不返回消息正文或审批凭据。参数 `{status?: "active"|"running"|"waiting", limit?: 1..200, cursor?, if_version?}`；默认 50 条。管理员的用户工作台同样限定本人，禁止传入 `owner_id`。

结果 `{tasks, counts:{running,waiting}, version, not_modified?, next_cursor?}`。单项包含 `task_id, session_id, agent_id, group_id?, parent_task_id?, created_at, updated_at, status, waiting_count`。计数覆盖账号全部活动任务，状态筛选和分页不改变计数；不把任务实例数解释为去重后的用户目标数。

游标绑定版本与状态筛选；过期返回 `ERR_INVALID_PARAMS` 和 `error.data.reason = "cursor_expired"`，客户端从第一页有界重取，分页完成前不提交半份快照。`cursor` 与 `if_version` 互斥；条件版本未变化时保留已有摘要。

`task.changed` 通知 `{task_id, session_id, removed?}` 仅在任务创建、进入/离开等待以及结束时发送，普通输出块不发送。多实例通过账号级 Redis 摘要索引和过期时间读取，无 Redis 全库扫描；数据源故障须返回错误而不是不完整的成功列表。点击待办后加载原会话的 `message.list`，继续使用原确认、回复和取消链路。

团队首页的收件人绑定真实 `agent_id` 与本地未发送草稿，首次发送才创建会话。首页与聊天复用唯一输入区，历史和审批不另起一套。人物名称沿用已有昵称/注册名/产品信息，外观由稳定实例标识默认选择；只有真实任务运行或等待确认时改变工位形象姿态。聊天消息、会话列表、输入提示及建群成员使用同一角色日常姿态的头肩特写，品牌 Logo 与品牌名独立展示为产品标签。切换外观仅定点更新已显示的头像，不重建聊天正文。12 个 Q 版形象（6 男、6 女）的可选外观仅为账号与实例隔离的本机展示偏好，不改变职责、身份、权限或任务内容。

首页的名称、品牌、终端和能力搜索及状态筛选复用已加载的 Agent 名册与活动摘要，不发搜索 RPC；搜索和展开状态按当前登录上下文隔离。任务首屏摘要可以逐次展开，每次增加 20 项，仍只展示活动任务；确认操作继续进入原会话。名册读取失败不再误显示首次接入引导，任务概况失败不再误显示无限加载，两者均提供手动重试。

任务终态的账号级摘要撤销在既有会话队列内独立执行，并在原最终消息重试流程中幂等重试，不依赖历史消息写库成功。正文快照仍在最终历史持久化成功后按原规则清理；不新增轮询或协议字段。

### 3.5 用户管理

用户分 `admin` / `user` 两种角色（`users.role`），首次启动创建的 `admin` 账号自动为管理员。除 `user.change_password` 为自助修改外，其余仅管理员可调（否则返回 `-32004`）：

| 方法 | 参数 | 说明 |
|------|------|------|
| `user.list` | `{query?, limit?, offset?}` | `{users: [{id, name, role, disabled, created_at, last_login_at}], total}`；不带参数返回全量（兼容旧行为） |
| `user.create` | `{name, password, role?, id?}` | 创建用户，role 默认 `user`；`id` 可手动指定（`/^[A-Za-z0-9._-]{1,64}$/`，须唯一），缺省自动生成 UUID |
| `user.disable` | `{id, disabled}` | 禁用/启用；禁用即时踢掉该用户全部连接，登录返回 401 |
| `user.reset_password` | `{id, password}` | 管理员重置密码，重置后踢掉旧连接 |
| `user.set_role` | `{id, role}` | 调整角色（`admin`/`user`）；不能改自己，变更后目标用户被踢线重连刷新缓存 |
| `user.delete` | `{id}` | 删除用户（不能删自己）。**连带清理**：名下 Agent 全部下线注销（connector 同步对账）、会话/消息、接入凭证、配对码、群组及成员、备注名一并删除，在线连接即时踢线。不可恢复 |
| `user.change_password` | `{old_password, new_password}` | 自助改密（新密码至少 6 位） |

禁用账号即使持有未过期 JWT 也无法新建 WebSocket 连接（网关升级时校验）。

### 3.6 管理后台与个人控制台

`/admin` 页面同时服务 admin（全量管理）与普通用户（个人控制台：我的 Agent、品牌目录只读、接入凭证、配对码）。权限在服务端强制执行，前端隐藏仅为界面简化：

| 方法 | 参数 | 说明 |
|------|------|------|
| `admin.overview` | `{}` | admin only。`{users_total, agents_total, agents_online, users_connected, tasks_active}` |
| `agent.list` | `{owner_id?, status?, query?, limit?, offset?}` | DB 分页（含离线历史）+ 实时状态合并，返回 `{agents: [...AgentInfo & {first_seen, last_seen, online, nickname}], total}`。admin 可选 `owner_id` 过滤看全量；普通用户**服务端强制只返回自己名下的 Agent**（显式传他人 `owner_id` 也会被覆盖） |
| `agent.set_nickname` | `{agent_id, nickname?}` | 给自己名下的 Agent 设置备注名（≤256 字符，trim 后为空即清除）。仅属主可用，他人操作返回 `-32602`。返回 `{status:"ok", nickname}`，成功后触发全量 `admin.agentList` 重新广播 |
| `agent.disconnect` | `{agent_id}` | admin only。断开本实例上的 Agent 连接（跨实例一期返回 `-32000`） |
| `agent.reassign` | `{agent_id, owner_id}` | 仅管理员可转移归属。绑定智能体凭证的直连实例和连接器托管的实例均不支持跨账号转移 |
| `agent.remove` | `{agent_id}` | 属主或 admin（connector 托管的实例走此移除） |
| `agent.restart` | `{agent_id}` | 属主或 admin。重启 connector 托管实例：经 `connector.restart` 通知 client 杀掉本地子进程并按原 launch 配置重建，agent_id / 会话历史 / 审批状态不变（适合"程序更新了、启动命令没变"的场景；非 connector 托管返回 `-32602`） |

**AgentInfo.nickname 按用户私有**：昵称存储在 `agent_nicknames` 表（`PRIMARY KEY(owner_id, agent_id)`），每个用户对同一 Agent 有独立备注。因此 `admin.agentList` 推送与 `agent.list` 结果中的 `nickname` 字段按接收者各自盖章——普通用户帧只含自己的昵称；**admin 共享广播帧不含昵称**（始终为 `null`，因跨管理员共享帧无法按人区分），admin 需要昵称时走 `agent.list`（RPC 按调用者盖章）。

权限矩阵（页面通道 `/ws/admin`）：

| 类别 | 方法 |
|------|------|
| admin only | `admin.overview`、`user.*`、`agent.disconnect/reassign/approve/reject`、`connector.list/pending.list/approve/reject`、`brand.create/update/delete` |
| owner-scoped | `agent.list`（普通用户强制自己）、`agent.set_nickname`、`agent.remove`、`agent.restart`、`device_key.*`（本人或由管理员代办）、`pairing.*`（配对码创建/作废对本人开放，**接入审批仍 admin**） |
| 所有登录用户可读 | `brand.list`（返回完整品牌目录，包含已停用项） |

Agent 注册信息持久化在 `agents` 表。网关核验账号归属及实例绑定，断连后标记离线，心跳按 60 秒间隔刷新 `last_seen`。

### 3.7 接入凭证管理

管理工具使用 `/ws/admin` 调用 `device_key.*`。登录用户可管理本人的凭证，管理员可代其他账号办理。设备凭证由配对流程生成，详见第 10.4 节。

| 方法 | 参数 | 说明 |
|------|------|------|
| `device_key.create` | `{name, owner_id?, agent_id?, brand_id?}` | 指定 `agent_id` 时签发智能体凭证，1.1.6 返回 `{id,key,agent_id,brand_id,brand_name,approval_status}`。省略 `agent_id` 时签发通用密钥（兼容），返回 `{id,key}`，此时不能提交 `brand_id`。密钥明文仅返回一次。每用户每分钟限 10 次 |
| `device_key.list` | `{owner_id?}` | 返回 `{keys:[...]}`，含 `agent_id` 为智能体凭证，1.1.6 同时提供 `brand_id` 和 `brand_name`。含 `connector_id` 为设备凭证，两者皆无为通用密钥（兼容）。不返回密钥明文或哈希 |
| `device_key.revoke` | `{id}` | 按凭证记录 `id` 吊销并断开使用该凭证的在线连接，返回 `{status:"ok"}` |

启用品牌治理后，签发智能体凭证时应为新实例指定启用的 `brand_id`。已有品牌的实例可省略该字段，若填写须与原品牌一致。轮换时为同一实例签发新凭证，切换并验证后再吊销旧凭证。吊销最后一把密钥不会解除实例绑定。

### 3.8 附件上传

大文件不走 WebSocket，先通过 HTTP 上传再引用 URL：

```
POST /attachments
Authorization: Bearer <JWT>
Content-Type: application/json

{"name": "截图.png", "mime": "image/png", "data": "<base64 或 dataURL>"}
```

响应 `{"url": "/files/attachments/<uid>/<uuid>/<name>", "name", "mime", "size"}`。随后在 `task.create` 的 `metadata.attachments` 中携带 `{name, mime, size, url}`（无需再带原始数据）。单文件上限 20MB；未配置存储时返回 `503`，客户端可退化为在 `attachments[].data` 内嵌 base64。

存储后端：默认本地盘（`-attach-dir`，由网关 `GET /files/*` 回源，URL 含 UUID 不可枚举）；配置 `-s3-endpoint` 后切换为 S3 兼容对象存储（自动建 bucket 并对 `attachments/*` 开启匿名读）。

## 4. 标准错误码

| 错误码 | 名称 | 说明 |
|--------|------|------|
| `-32700` | Parse error | JSON 解析失败 |
| `-32600` | Invalid Request | 请求格式非法 |
| `-32601` | Method not found | 方法不存在 |
| `-32602` | Invalid params | 参数错误 |
| `-32603` | Internal error | 内部错误 |
| `-32000` | Agent not found | 目标 Agent 不在线 |
| `-32001` | Agent timeout | Agent 响应超时 |
| `-32002` | Task cancelled | 任务被取消 |
| `-32003` | Local agent error | 本地 Agent 执行出错 |
| `-32004` | Unauthorized | 未授权操作 |
| `-32005` | Rate limited | 触发限流（如 `task.create` 超过 30 次/分钟） |
| `-32006` | Orchestration violation | 管理者编排违规（嵌套编排、非管理者调用、跨群目标、fan-out 超 8 个目标等） |

## 5. 命名空间与方法

方法名采用 `namespace.action` 格式：

| 命名空间 | 用途 |
|---------|------|
| `directory.*` | 组织通讯录和数字员工发布，见 3.3.1 |
| `direct.*` | 真人私聊和已读同步，见 3.3.2 |
| `pairing.*`、`connector.*` | 配对审批与终端托管，见 10.4 |
| `agent.directory.list`、`agent.message.*` | 使用智能体凭证的通信目录、私信和已读同步 |
| `agent.task.create/get/cancel` | 实例自主派单和结果查询，独立于用户任务和群委派 |
| `system.*` | 系统级消息（心跳、注册、状态） |
| `agent.*` | Agent 相关（`agent.chat/cancel/respond` 为网关与 AgentClient 之间；`agent.list/disconnect/reassign` 为管理方法） |
| `admin.*` | 用户页面相关（页面与网关之间，命名空间保留 `admin`） |
| `user.*` | 用户管理（见 3.5） |
| `device_key.*` | 接入凭证管理（见 3.7） |
| `task.*` | 任务相关（创建、取消、进度；`group_id` 群路由见 10.5） |
| `group.*` | 群组管理（含 `group.set_delegates` 授权矩阵，见 10.5） |
| `group.run` | 声明式运行模板：round_robin / debate / pipeline（见 10.7） |
| `run.list` | 编排子任务运行记录查询（派发树/审计，见 10.6） |
| `agent.task.*` | 管理者编排：`agent.task.invoke` 请求 / `agent.task.result` 结果回推（见 10.6） |

## 6. 生命周期消息

### 6.1 Agent 注册（AgentClient → Gateway）

```json
{
  "jsonrpc": "2.0",
  "id": "reg-001",
  "method": "system.register",
  "params": {
    "agent_id": "demo-mac",
    "name": "张三的 MacBook",
    "version": "1.0.0",
    "capabilities": [
      {
        "type": "chat",
        "name": "coding",
        "description": "编码智能体，可读写文件、执行命令、分析代码"
      }
    ],
    "platform": {
      "os": "darwin",
      "arch": "arm64",
      "hostname": "zhangsan-mac"
    }
  }
}
```

网关响应：

```json
{
  "jsonrpc": "2.0",
  "id": "reg-001",
  "result": {
    "status": "ok",
    "server_time": "2026-07-07T12:00:00Z"
  }
}
```

### 6.2 心跳（双向通知）

AgentClient 定期发送：

```json
{
  "jsonrpc": "2.0",
  "method": "system.heartbeat",
  "params": {
    "agent_id": "demo-mac",
    "timestamp": "2026-07-07T12:00:30Z"
  }
}
```

网关可选回复：

```json
{
  "jsonrpc": "2.0",
  "method": "system.heartbeat",
  "params": {
    "timestamp": "2026-07-07T12:00:30Z"
  }
}
```

### 6.3 Agent 状态更新（AgentClient → Gateway）

```json
{
  "jsonrpc": "2.0",
  "method": "system.status",
  "params": {
    "agent_id": "demo-mac",
    "status": "busy",
    "task_id": "task-001",
    "message": "正在执行命令"
  }
}
```

## 7. 用户与 Agent 交互

### 7.1 用户创建任务（User → Gateway）

```json
{
  "jsonrpc": "2.0",
  "id": "req-001",
  "method": "task.create",
  "params": {
    "agent_id": "demo-mac",
    "task_id": "task-001",
    "session_id": "session-001",
    "type": "chat",
    "content": "帮我执行一个任务"
  }
}
```

> **个人智能体的斜杠命令**：`content` 以 `/` 开头表示斜杠命令（如 `/model kimi-k2`）。页面对已声明的命令会附带 `metadata.command: {name, args}` 结构化参数，网关不解析、原样透传给 AgentClient。命令的 capabilities 声明格式与执行语义见《本地 Agent 接口标准》§6.5。

### 7.2 网关转发任务给 AgentClient（Gateway → AgentClient）

```json
{
  "jsonrpc": "2.0",
  "id": "req-001",
  "method": "agent.chat",
  "params": {
    "agent_id": "demo-mac",
    "task_id": "task-001",
    "session_id": "session-001",
    "type": "chat",
    "content": "帮我执行一个任务"
  }
}
```

### 7.3 AgentClient 立即响应已接收

```json
{
  "jsonrpc": "2.0",
  "id": "req-001",
  "result": {
    "status": "accepted",
    "task_id": "task-001"
  }
}
```

### 7.4 AgentClient 上报进度（流式）

参考 LSP 的 `$/progress`，AgentClient 发送进度通知。`value.content` 推荐采用 typed content 数组，与本地 Agent 的 `stream.chunk` 保持一致：

```json
{
  "jsonrpc": "2.0",
  "method": "$/progress",
  "params": {
    "token": "task-001",
    "value": {
      "kind": "report",
      "agent_id": "demo-mac",
      "task_id": "task-001",
      "type": "text",
      "session_id": "session-001",
      "content": [{"type": "text", "text": "正在分析"}],
      "percentage": 10
    }
  }
}
```

最终完成时：

```json
{
  "jsonrpc": "2.0",
  "method": "$/progress",
  "params": {
    "token": "task-001",
    "value": {
      "kind": "end",
      "agent_id": "demo-mac",
      "task_id": "task-001",
      "type": "text",
      "session_id": "session-001",
      "content": [{"type": "text", "text": "任务执行完成"}],
      "done": true
    }
  }
}
```

### 7.5 网关转发给用户页面（Gateway → User page）

网关把 `$/progress` 转发给用户页面，`content` 保持 typed content 数组：

```json
{
  "jsonrpc": "2.0",
  "method": "admin.task.progress",
  "params": {
    "task_id": "task-001",
    "agent_id": "demo-mac",
    "session_id": "session-001",
    "content": [{"type": "text", "text": "正在分析"}],
    "percentage": 10,
    "done": false
  }
}
```

### 7.6 任务终态

网关将 RPC 应答与任务完成分开处理。`agent.chat` 的请求 ID 只应答一次。若尚未接收任务，可直接用该 ID 返回 JSON-RPC 错误。已经接收时，最后一条 `$/progress` 必须携带原任务 ID、`kind:"end"` 和 `done:true`。执行失败时在 `value.error` 中说明原因。若有结果摘要，把它放在最终分块的 `content` 中。

### 7.7 用户回复确认或输入（User → Gateway）

当本地 Agent 返回 `confirm_required` 或 `prompt_required` 时，页面让用户回复：

```json
{
  "jsonrpc": "2.0",
  "id": "req-003",
  "method": "task.respond",
  "params": {
    "agent_id": "demo-mac",
    "task_id": "task-001",
    "session_id": "session-001",
    "confirm_id": "c-001",
    "response": {
      "decision": "allow",
      "message": "已核对，放行"
    }
  }
}
```

`response` 字段格式、`decision` 枚举、返回 result、多确认框并存、确认框撤销（`confirm_cancelled`）等约定，详见 [本地 Agent 接口标准 §6.2 / §8](local-agent-interface.md)。网关对语义仅做透传，但会做**应答状态持久化**：`task.respond` 到达时把该任务缓冲中命中的 `confirm_required` / `prompt_required` / `block_required` chunk 标记 `answered: true` + `answer: <原样 response>`；收到 `confirm_cancelled` 或任务终结时把仍未应答的交互 chunk 标记 `cancelled: true` + `reason`。这些标记随 assistant 消息一起落库，页面刷新后从 `message.list` 加载历史时据此渲染"已回复 / 已撤销"，不会重新弹待确认框。

前端层补充约定：

- 收到 `confirm_cancelled` 即关框，幂等，重复忽略；用户点击与撤销交叉时那次 `task.respond` 会返回 `-32000`，属正常不是错误。
- 收到 `task.completed` / `event.error` 时，兜底清掉该 task 下所有未回复的框（网关侧落库时同样把未答交互 chunk 标记为撤销）。

## 8. 任务取消

### 8.1 用户取消任务（User → Gateway）

```json
{
  "jsonrpc": "2.0",
  "id": "req-002",
  "method": "task.cancel",
  "params": {
    "agent_id": "demo-mac",
    "task_id": "task-001",
    "session_id": "session-001"
  }
}
```

`task_id` 必填，`session_id` 推荐带上。AgentClient 收到 `agent.cancel` 后向本地 Agent 补发取消的约定（stdio 子进程必须收到 `task.cancel` 否则是假停止）详见 [本地 Agent 接口标准 §6.3 / §10.3](local-agent-interface.md)。

**级联取消**：不带 `group_id` 的单 Agent 取消同样按 `parent_task_id` 级联——父任务被取消或超时时，网关对所有未完成子任务逐个下发 `agent.cancel`（语义与群路径一致）；已完成子任务不受影响，迟到/重复的 `task.subtask_result` 幂等忽略。

### 8.2 网关转发取消（Gateway → AgentClient）

```json
{
  "jsonrpc": "2.0",
  "id": "req-002",
  "method": "agent.cancel",
  "params": {
    "task_id": "task-001",
    "session_id": "session-001"
  }
}
```

AgentClient 收到后必须做两件事：

1. 中断本地 AbortController（释放 SSE/异步队列）
2. **向本地 Agent 补发 `task.cancel`**（stdio 通过 stdin 写 JSON-RPC 通知，HTTP 取决于 LocalAgent 是否暴露 cancel 接口）

仅做 ① 不做 ② 是"假停止"——LocalAgent 和被控子进程仍继续运行、消耗资源。完整约定详见 [本地 Agent 接口标准 §6.3](local-agent-interface.md)。

### 8.3 取消完成

```json
{
  "jsonrpc": "2.0",
  "id": "req-002",
  "result": {
    "task_id": "task-001",
    "status": "cancelled"
  }
}
```

## 9. Agent 列表广播

### 9.1 网关广播在线 Agent（Gateway → User page）

```json
{
  "jsonrpc": "2.0",
  "method": "admin.agentList",
  "params": {
    "agents": [
      {
        "id": "demo-mac",
        "name": "张三的 MacBook",
        "status": "online",
        "capabilities": [
          {"type": "chat", "name": "coding", "description": "编码智能体"}
        ],
        "platform": {"os": "darwin", "arch": "arm64"}
      }
    ]
  }
}
```

> 页面的斜杠命令菜单即来自这里的 `type: "command"` 能力项（含 `metadata.args` 参数规格与 `metadata.current` 当前值）；Agent 运行中通过 `system.capabilities_updated` 推送全量新列表，网关更新注册表并重新广播（广播有 1s 合并窗口）。`params.session_id` 可选：不带 = Agent 全局能力（走上述广播路径）；带 = 该 session/workdir 的命令与技能快照，网关不改 Agent 全局能力，而是把通知（含 `session_id`）直接推给可见用户，页面做两层合并展示（会话层同 `type/name` 优先）。
>
> `AgentInfo.nickname`（备注名）按接收者私有：普通用户的推送帧带自己的昵称；admin 间共享的缓存帧不含昵称（见 3.6）。

### 9.2 Agent 事件通知

```json
{
  "jsonrpc": "2.0",
  "method": "admin.agent.event",
  "params": {
    "event": "offline",
    "agent_id": "demo-mac",
    "timestamp": "2026-07-07T12:05:00Z"
  }
}
```

事件类型：`online`、`offline`、`status_changed`、`capability_changed`

## 10. AgentClient 与本地 Agent 的接口

> 完整本地 Agent 接口标准见 [docs/local-agent-interface.md](local-agent-interface.md)。本文只列出最小可用子集。

AgentClient 通过**适配器**与本地 Agent 通信。适配器屏蔽了本地 Agent 的具体形态，上层网关协议保持一致。

### 10.1 通用消息格式

AgentClient 发给本地 Agent 的请求（`task.create` 的 `params`）：

```json
{
  "task_id": "task-001",
  "session_id": "session-001",
  "type": "chat",
  "content": "帮我执行一个任务"
}
```

`type` 为 `chat` 表示新消息，`respond` 表示用户对确认/反问的回复。

本地 Agent 返回的流式 chunk（JSON-RPC 通知）：

```jsonl
{"jsonrpc": "2.0", "method": "stream.chunk", "params": {"task_id": "task-001", "type": "text", "content": [{"type": "text", "text": "收到指令"}]}}
{"jsonrpc": "2.0", "method": "stream.chunk", "params": {"task_id": "task-001", "type": "confirm_required", "confirm_id": "c-001", "content": [{"type": "text", "text": "是否显示示例值班安排？"}]}}
{"jsonrpc": "2.0", "method": "stream.chunk", "params": {"task_id": "task-001", "type": "prompt_required", "prompt_id": "p-001", "content": [{"type": "text", "text": "选择文件"}], "options": ["a.txt", "b.txt"]}}
{"jsonrpc": "2.0", "method": "stream.chunk", "params": {"task_id": "task-001", "type": "text", "content": [{"type": "text", "text": "完成"}], "done": true}}
```

chunk `type` 说明：

| type | 含义 |
|------|------|
| `text` | 普通文本输出 |
| `thinking` | 思考过程 |
| `action` | Agent 内部动作记录（原 `tool_use`） |
| `result` | 动作结果（原 `tool_result`） |
| `confirm_required` | 需要用户确认 |
| `prompt_required` | 需要用户输入/选择 |
| `block_required` | 需要用户填写表单/复杂交互 |
| `confirm_cancelled` | 待决确认被系统撤销（用户没点但 Agent 已放弃），通知类 `id:null`，前端关框 |

各 chunk 的字段细节、`task.respond` 的 response 对象格式与返回值、多确认框并存规则、stdio 取消转发等完整约定，见 [本地 Agent 接口标准](local-agent-interface.md)。

### 10.2 HTTP 适配器

本地 Agent 暴露 HTTP 接口：

```http
GET /capabilities

HTTP/1.1 200 OK
Content-Type: application/json

{
  "capabilities": [
    {"type": "chat", "name": "coding", "description": "编码智能体"}
  ]
}
```

```http
POST /tasks
Content-Type: application/json

{
  "task_id": "task-001",
  "session_id": "session-001",
  "type": "chat",
  "content": "帮我执行一个任务"
}
```

返回 SSE（每个 `data:` 行是一条 JSON-RPC 通知）：

```http
HTTP/1.1 200 OK
Content-Type: text/event-stream

data: {"jsonrpc": "2.0", "method": "stream.chunk", "params": {"task_id": "task-001", "type": "text", "content": [{"type": "text", "text": "收到指令"}], "done": false}}

data: {"jsonrpc": "2.0", "method": "stream.chunk", "params": {"task_id": "task-001", "type": "text", "content": [{"type": "text", "text": "完成"}], "done": true}}
```

### 10.3 Stdio 适配器

本地 Agent 作为子进程启动，AgentClient 通过 stdin/stdout JSON lines 通信。

AgentClient 向 stdin 写入：

```text
{"type":"chat","task_id":"task-001","session_id":"session-001","content":"帮我执行一个任务"}
```

本地 Agent 向 stdout 写入 JSON-RPC 通知：

```text
{"jsonrpc":"2.0","method":"stream.chunk","params":{"task_id":"task-001","type":"text","content":[{"type":"text","text":"收到指令"}]}}
{"jsonrpc":"2.0","method":"stream.chunk","params":{"task_id":"task-001","type":"confirm_required","confirm_id":"c-001","content":[{"type":"text","text":"确认执行吗？"}]}}
```

当本地 Agent 返回 `confirm_required` 或 `prompt_required` 时，本次请求读取暂停，等待用户通过 `task.respond` 回复后继续。

**取消必须显式转发**：AgentClient 收到 `agent.cancel` 后只中断本地 AbortController 是不够的（shim 与子进程仍在跑、继续烧 token）。stdio 适配器在 AbortSignal 触发时必须额外通过 stdin 写一条 `task.cancel` 通知给本地 Agent。详见 [本地 Agent 接口标准 §6.3](local-agent-interface.md)。

## 10.4 品牌目录、注册审批与连接器（connector）

### 品牌目录与治理模式

网关维护 `agent_brands` 表（名称、描述、logo、能力标签、连接方式 `conn_type`（stdio/http/ws）、stdio 启动命令 `launch_cmd`、http/ws 服务地址 `endpoint`）。仅管理员可以执行 `brand.create/update/delete`。品牌目录为空时使用开放模式，目录非空时启用品牌治理。

**`brand.list {}` 的调用边界**

| 连接 | 可见范围 |
| --- | --- |
| `/ws/admin` 已登录用户 | 返回完整品牌目录，含已停用项。选择 `disabled:false` 的条目，使用其 `id` 作为 `brand_id` |
| `/ws/agent` 已完成 `connector.hello` 的连接器 | 只返回启用的品牌 |
| `/ws/agent` 直连实例 | 调用返回 `-32004`。1.1.6 使用智能体凭证时，首帧 `auth` 仅返回本实例的品牌信息 |

**治理模式下的注册要求**

- 1.1.6 使用智能体凭证的直连实例可以省略 `system.register` 中的 `agent_id` 和 `brand_id`，最简可提交 `params:{}`。网关根据绑定关系补全并校验。显式传值与绑定信息不匹配或品牌停用时，网关拒绝注册并断开连接（4001）。
- 托管实例仍使用 `connector.sync` 清单中的实例和品牌 ID。使用通用密钥、用户 JWT 或旧版网关注册时，仍须按原协议提交实例 ID 和已启用的品牌 ID。
- 网关优先使用已有实例名称，其次采用品牌名称。能力声明采用品牌配置。
- 页面展示所需的 `brand_id/brand_name/logo_url` 随 `admin.agentList` / `agent.list` 下发。

### 注册审批

治理模式下，签发智能体凭证时新建的直连实例，以及首次主动注册的新实例，默认进入 `pending`。开通自动接入的账号可自动获批。待审批期间可以保持连接，尚不能接收任务或开展原生通信。管理员在智能体管理页处理申请。

- `agent.approve {agent_id}` → 转 approved，立即生效（多实例经总线广播）；
- `agent.reject {agent_id}` → 标记 rejected 并踢线；被拒 agent 再次注册仍被拒绝（需先由 admin 处理记录）。

页面上分配的实例（见下）视为 admin 已决策，直接 approved，免审批。

### 连接器模式（connector）

AgentClient 以 `-connector-id <id>` 启动时进入连接器模式。配对后使用设备凭证连接网关，发送 `connector.hello {connector_id, platform}` 报到。管理后台或连接器本机管理页可以分配、移除托管实例。

```text
Admin 页面                Gateway                 AgentClient(connector)
    │──agent.assign────────▶│                        │
    │  {connector_id,       │──connector.sync───────▶│ 全量目标 agent 集
    │   brand_id, name?}    │  {agents:[{agent_id,   │ 对比现状：新 agent 起本地
    │                       │   brand_id,name,       │ 服务进程并 system.register；
    │                       │   capabilities}]}      │ 移除的 kill 并注销
    │◀──{agent_id}──────────│                        │
```

- `connector.sync` 是**全量对账**：hello 后自动推一次（重连自愈），assign/remove 后再推；条目含品牌的 `conn_type`/`launch_cmd`/`endpoint`，client 按连接方式起/连本地服务（stdio 拉起子进程，http/ws 连指定地址），配置变更时 client 重建对应实例。
- 页面上 `agent.assign`（connector 属主或 admin）生成实例（默认 id `<品牌名>-<短随机>`），`agent.remove` 移除。
- 一个 connector 可托管多个 agent：网关转发 `agent.chat/cancel/respond` 时注入 `agent_id`，client 按此分派到对应本地服务进程；注册为每 agent 建独立连接记录（共享一条 WS）。
- connector 托管的 agent 不能用 `agent.disconnect`（共享连接会误伤兄弟实例），用 `agent.remove`。

相关 RPC：`connector.list`（admin）返回在线 connector 及其承载数。

**单实例约束**：同一 `connector_id`（传统单 agent 模式同理，按 `agent_id`）同一时刻只允许一条连接。新连接 hello/注册时若同 id 的旧连接仍在，网关以关闭码 **4002**（"replaced by new connection"）踢掉旧连接，路由表归新实例；client 收到 4002 必须以非 0 码**退出而非重连**，否则双实例互踢。旧连接迟到的 close 事件不会误删新连接的 connector 条目（清理时按连接对象校验）。

**connector 自助通道**：已 hello 的 connector 连接上还允许 `brand.list`（只读品牌目录）、`agent.assign` / `agent.remove`（强制限定本 connector，`connector_id` 填别人的直接拒绝）——client 本机管理页经此自助管理实例，无需 admin 通道凭证。

### 配对接入（pairing）

`pairing.create` 生成一次性码，默认有效期 24 小时，创建时绑定目标账号。管理员可以指定 `owner_id` 代用户创建。用 `pairing.list` 查阅状态，用 `pairing.delete` 作废。生产环境使用 WSS。配对连接 `/ws/agent?pair=1` 只接受 `connector.pair`。

**新版异步申请**需要同时升级网关和 AgentClient。

默认由管理员审批。服务器可为指定账号启用自动接入（`users.auto_approve_access=1`），仅对该账号的新申请和首次直连注册生效。网关依据配对码实际归属或已认证用户判断，不接收客户端要求免审的参数。启用后首帧配对可直接返回 `approved`，客户端按步骤 4 保存配置并重新认证。已拒绝的实例不会自动解禁。

1. 客户端在本机生成由 `amk_` 和 32 字节密码学随机数的小写十六进制表示组成的 `claim_key`，保存到仅当前账号可读的配置中。首次调用 `connector.pair {connector_id, code, claim_key, platform?, version?}`。密钥仅通过消息正文提交，服务端存储哈希。
2. 网关在事务中登记申请并消耗配对码，返回 `{status:"pending", request_id, expires_at}`。过期时间为 Unix 毫秒时间戳。取得申请编号后可以断开，网关重启不丢申请。
3. 管理员用 `connector.pending.list` 查看 `connectors`。标有 `asynchronous:true` 的记录用 `connector.approve` 或 `connector.reject` 提交 `{connector_id, request_id}`，避免误批同一设备的旧请求。
4. 客户端用 `connector.pair {connector_id, claim_key}` 查询，无需再次提交配对码。待批时可带 `cancel:true` 撤回。若返回 `approved`，本机已有的 `claim_key` 即获得授权，成为绑定该连接器的设备凭证。客户端保存正式配置，重新连接 `/ws/agent`，先通过 `auth` 再发送 `connector.hello`。设备凭证不能用于独立实例直连。
5. 遇到 `rejected`、`expired`、`cancelled` 或 `revoked` 时重新申请。请保护 `~/.agent-manage/connector.json.pending` 和正式配置 `connector.json`。登录账号、配置路径和连接器 ID 应保持一致。

**兼容旧版在线配对。** 旧客户端只提交配对码和连接器信息，等待期间需要保持连接。管理员仅用 `{connector_id}` 审批。批准时网关消耗配对码并通过 `connector.credential` 向该连接推送一次设备凭证。新版客户端连接旧网关时，若未收到申请编号，也按在线配对处理。

## 10.5 群组多 Agent 沟通（group）

一个会话内与多个自有 Agent 沟通：@某成员 精确路由，@全体 广播 fan-out。数据模型复用 sessions/messages——群会话的 `sessions.agent_id` 填 `group:<gid>`，群内 user 消息的 `messages.agent_id` 同为 `group:<gid>`，assistant 消息按回复 Agent 归因。

### 群管理 RPC（User → Gateway）

| 方法 | 参数 | 结果 | 说明 |
|------|------|------|------|
| `group.create` | `{name, agent_ids[], manager_agent_id?}` | `{group_id}` | 成员去重；`manager_agent_id` 必须是成员，指定后该 Agent 可编排群内其他 Agent（见 10.6）。所有成员必须是本用户名下的 Agent |
| `group.list` | `{}` | `{groups: GroupInfo[]}` | 仅返回自己名下的群 |
| `group.detail` | `{group_id}` | `{group: GroupInfo}` | |
| `group.add` | `{group_id, agent_id}` | `{status:"ok"}` | 添加成员（须为自有 Agent） |
| `group.remove` | `{group_id, agent_id}` | `{status:"ok"}` | 移除成员；移除的是管理者时管理者清空。该成员名下未完成的群任务（含编排子任务）级联 `agent.cancel` |
| `group.rename` | `{group_id, name}` | `{status:"ok"}` | 改名（trim，≤128 字符） |
| `group.set_manager` | `{group_id, manager_agent_id}` | `{status:"ok"}` | 设置/更换管理者；`null` 取消；目标必须是群成员 |
| `group.set_delegates` | `{group_id, agent_ids[]}` | `{status:"ok", delegate_agent_ids}` | **整组替换**授权成员（须为群成员，≤8，空数组=清空）。delegate 与管理者一样可 `agent.task.invoke`（受同样的深度/预算/并发约束）——多级编排的前提 |
| `group.delete` | `{group_id}` | `{status:"ok"}` | 解散群（连成员关系一并删除；群会话的消息保留在 messages 表）。全部未完成群任务级联 `agent.cancel` |

所有群 RPC 均限属主（他人操作返回 `-32602`，含不存在的 group_id）。

`GroupInfo = {id, name, manager_agent_id, delegate_agent_ids[], agent_ids[], created_at}`。

**运行记录查询**：`run.list` `{parent_task_id? | session_id?, limit?}` → `{runs: RunInfo[]}`（owner 范围，admin 全量）。`RunInfo = {task_id, parent_task_id, group_id, invoker_agent_id, target_agent_id, invocation_id, session_id, status, error, created_at, ended_at}`，`status ∈ running | completed | failed | timeout | cancelled`——编排派发树 / 审计视图的数据源。

### 群消息路由（task.create 扩展）

`task.create` 携带 `group_id` 时进入群路径，`agent_id` 忽略：

```json
{
  "method": "task.create",
  "params": {
    "group_id": "<gid>",
    "task_id": "task-101",
    "type": "chat",
    "content": "@全体 帮我查一下",
    "mentions": ["all"]
  }
}
```

- `mentions` 必填（实现"默认不触发"）：`["all"]` = 全体成员；否则为 agent_id 数组，且都必须是群成员。为空返回 `-32602`。
- **离线成员自动跳过**：离线目标不派发（否则消息会被静默丢弃），仅 fan-out 在线目标；被跳过的成员以 `skipped_offline` 返回，全部离线返回 `-32000`。前端 @ 补全亦只列在线成员。
- fan-out 时每个目标派生独立 task_id `<tid>#<n>`（单目标保持原 task_id 不派生），各自独立跟踪、超时与取消。
- 群消息只落**一条** user 消息（`agent_id = group:<gid>`）；每个 Agent 的回复按各自 agent_id 落 assistant 消息。
- 网关立即应答（不等 Agent）：

```json
{ "result": { "task_id": "task-101", "status": "accepted", "group_id": "<gid>", "task_ids": ["task-101#0", "task-101#1"], "skipped_offline": ["worker-c"] } }
```

- 广播上限 8 个目标，超出返回 `-32006`。
- 转发到 AgentClient 的 `agent.chat` 与单 Agent 路径完全一致（connector 模式照常注入 `agent_id`），并在 `metadata.group` 注入群上下文（编排子任务同样注入）：

```json
{
  "metadata": {
    "group": {
      "group_id": "<gid>",
      "group_name": "调研群",
      "manager_agent_id": "leader-1",
      "delegate_agent_ids": ["worker-a"],
      "members": [
        {"agent_id": "leader-1", "name": "张三的 MacBook", "description": "代码评审", "capabilities": [{"type": "chat", "name": "review"}], "online": true},
        {"agent_id": "worker-a", "name": "A", "online": false}
      ],
      "mentions": ["leader-1"],
      "turn_id": "task-101",
      "recent_turns": [
        {
          "turn_id": "task-99",
          "user_text": "上一轮用户问题（≤200 字）",
          "replies": [{"agent_id": "worker-a", "name": "A", "text": "该成员最终回复摘要（≤300 字）"}]
        }
      ]
    }
  }
}
```

`mentions` 为本条消息实际命中的目标（`@全体` 已展开为成员列表）。本地 Agent 据此即可感知自己是否为管理者（`manager_agent_id` === 自身 id）、群里有谁、本条 @ 了谁，无需用户在消息文本里重复说明（AgentClient 透传 metadata，见《本地 Agent 接口标准》§6.1）。

**群黑板（recent_turns）**：`turn_id` 为本轮基任务 id；`recent_turns` 为最近 3 轮（不含当前轮）的摘要——每轮含用户问题与各成员最终回复文本（fan-out 回复与编排子任务输出都算，取终态文本而非过程 chunks；总体积上限 8KB，超限丢最旧轮）。首轮无可注入时字段缺省。成员由此"看得见"群里发生过什么，群聊不再是互盲的并行私聊；Agent 不识别则忽略。

**成员档案（Agent Card 内化）**：`members[]` 除 `agent_id/name` 外带 `description`（首个能力描述，≤200 字）、`capabilities`（注册能力，≤8 条，含 type/name/description）、`online`（实时在线态）——管理者/成员可按能力选目标，不必靠用户口头介绍谁会什么。`delegate_agent_ids` 为当前授权可编排的成员。
- `admin.task.progress` 附加 `group_id`（群内任务）与 `parent_task_id`（编排子任务，见 10.6），前端据此归因渲染群聊气泡。
- `task.cancel` 携带 `group_id` 时按基任务 id 收敛整个 fan-out 家族（`<tid>`、`<tid>#n` 及编排子任务）逐个下发 `agent.cancel`，立即回 `{status:"cancelling"}`。

## 10.6 管理者 Agent 编排（agent.task.invoke / agent.task.result）

群内管理者 Agent 被 @ 后可受控调度群内其他 Agent（子任务），网关负责鉴权、归因、审计与防递归。

> 链路两端经 AgentClient 桥接：本地 Agent 用 `task.invoke` 发起、收 `task.subtask_result` 结果（stdio/ws 适配器，见《本地 Agent 接口标准》§6.6）；AgentClient 将其翻译为本节的 `agent.task.invoke` / `agent.task.result`。

### 发起（管理者 AgentClient → Gateway）

```json
{
  "jsonrpc": "2.0",
  "id": "inv-1",
  "method": "agent.task.invoke",
  "params": {
    "parent_task_id": "task-101",
    "group_id": "<gid>",
    "target_agent_id": "worker-a",
    "invocation_id": "step-1",
    "thread_id": "research",
    "timeout_ms": 120000,
    "context_policy": "final_only",
    "type": "chat",
    "content": "查一下数据"
  }
}
```

批量（scatter-gather / 竞速）：`targets` 替代 `target_agent_id`，配合 `collect` 收集策略：

```json
{
  "method": "agent.task.invoke",
  "params": {
    "parent_task_id": "task-101",
    "group_id": "<gid>",
    "target_agent_id": "",
    "targets": ["worker-a", "worker-b", "worker-c"],
    "invocation_id": "vote-1",
    "collect": { "quorum": 2 },
    "type": "chat",
    "content": "并行调研"
  }
}
```

网关校验（任一不过返回对应错误）：

1. 父任务存在且由**本连接**承载（`-32006`）——多实例下编排要求管理者与任务同实例；
2. 编排深度 < 3：depth 0（用户任务）→1→2→3，第 4 层拒绝（`-32006`，预算制取代旧单层硬限）；
3. 调用方 Agent 是该群 `manager_agent_id` **或** `delegate_agent_ids` 之一（`-32006`，见 `group.set_delegates`）；
4. 目标是群成员、非调用方自己、与群主同属主（`-32006` / `-32000`）；批量目标去重后 ≤8；
5. 同父任务未决子任务并发 ≤ 4（`-32006`，防管理者连发打满目标）；
6. **每父任务子任务总量预算 ≤16**（含已完成，`-32006`）：多级/重试都不能刷出无限任务。

可选参数（旧调用方全部可省，零兼容性问题）：

| 参数 | 语义 |
|---|---|
| `invocation_id` | **幂等键**（`parent_task_id + invocation_id` 去重）。子任务运行中重复调用返回同一 task_id（`status:"dispatched"`）；已结束则**重发终态结果通知**并回 `status:"duplicate"`，不重新派发。要重跑请换新 id |
| `targets` | **批量目标**：一次逻辑调用派发多个子任务，响应 `tasks[]` 给出明细。同 `invocation_id` 归一组 |
| `collect` | **收集策略**：`all`（默认，等全部）；`first`（首个成功即收割其余——竞速/speculative）；`{"quorum": n}`（n 个成功即收割其余——多数派）。被收割子任务收到 `agent.cancel`，管理者收到合成 `failed` 结果（error=`cancelled: collect condition met`），真实结果先于合成结果到达 |
| `thread_id` | **续聊线程**：同 `(group, invoker, target, thread_id)` 的多次调用复用同一子会话 id 下发（目标 Agent 侧上下文连续，响应带 `thread_session_id`）。子会话不落库——进度归因仍落群/父会话。批量时按目标各建线程 |
| `timeout_ms` | 本次子任务超时覆盖，clamp 1s~1h；缺省用网关全局任务超时 |
| `context_policy` | 结果回投粒度：`final_only`（**默认**）只回终态文本+artifact 产出；`full` 回全量 chunks |

通过后子任务 task_id 为 `<parent_task_id>@<random8>`，复用父任务会话（群里可见；`thread_id` 模式下目标侧见稳定子会话 id），立即返回：

```json
{ "result": { "task_id": "task-101@ab12cd34", "status": "dispatched", "context_policy": "final_only", "tasks": [{"target_agent_id": "worker-a", "task_id": "task-101@ab12cd34"}], "thread_session_id": "<uuid>" } }
```

### 结果回推（Gateway → 管理者 AgentClient，notification）

子任务终结（done/error/timeout）时：

```json
{
  "method": "agent.task.result",
  "params": {
    "agent_id": "leader-1",
    "task_id": "task-101@ab12cd34",
    "parent_task_id": "task-101",
    "group_id": "<gid>",
    "target_agent_id": "worker-a",
    "status": "completed",
    "chunks": [{"type": "text", "text": "调研结果…"}],
    "error": null,
    "context_policy": "final_only",
    "invocation_id": "step-1"
  }
}
```

- `chunks` 粒度由发起时的 `context_policy` 决定，回投时原样带回该字段（与 `invocation_id`）供管理者对账。
- 用户页面同时收到带 `parent_task_id` 的 `admin.task.progress`，与普通群消息归因一致。
- 所有子任务派发/终态落 `orchestration_runs` 表（durable run tree）：网关重启后本实例残留与超龄孤儿 running 行统一兜底 failed；`run.list` RPC 按 `parent_task_id` / `session_id` 查询派发树（owner 范围，admin 全量）。
- 子任务回复落库归因到 worker agent，会话内完整可审计。
- `agent_id` 为接收方管理者 id：connector 多实例托管（共享一条 WS）时，client 据此路由到对应本地实例转发 `task.subtask_result`。

## 10.7 声明式运行模板（group.run）

常见协作模式一次配置跑完——**网关就是编排器**，无需管理者 Agent 参与。网关按步骤顺序向成员派发 `agent.chat`、等待终态、把上一步输出注入下一步输入；每个步骤即普通群任务（归因落库、进度推送、群聊气泡、可取消）。

```json
{
  "method": "group.run",
  "params": {
    "group_id": "<gid>",
    "preset": "debate",
    "topic": "是否采用微服务",
    "rounds": 1
  }
}
```

| 字段 | 语义 |
|---|---|
| `preset` | `round_robin`（成员轮流发言，后者看到前者的全部发言）；`debate`（前两个在线成员任正反方交替 `rounds` 轮，最后由管理者/首成员裁决）；`pipeline`（自定义 `steps`） |
| `topic` | preset 模式的主题（必填） |
| `rounds` | round_robin/debate 轮数，默认 2，1~4 |
| `steps` | pipeline 自定义步骤（与 preset 二选一）：`[{run: "agent-id"|["a","b"], content, collect?, timeout_ms?}]`，≤12 步；`content` 支持 `{{prev}}`（上一步输出）与 `{{all}}`（此前全部输出）占位 |
| `session_id` | 复用群会话；缺省新建 |

响应立即返回 `{run_id, status:"running", task_ids:[]}`；步骤任务 id 为 `<run_id>:<n>`（fan-out 派生 `<run_id>:<n>#<m>`），按 `run_id` 做 `task.cancel` 即取消整个家族。某步全部目标无输出（失败/超时）即中止后续步骤。`collect:"first"` 的多目标步骤在首个成功后收割其余。

## 11. 消息时序图

### 11.1 用户发送聊天消息

```text
User           Gateway          AgentClient       LocalAgent
 │               │                  │                 │
 │─task.create──▶│                  │                 │
 │               │──agent.chat─────▶│                 │
 │               │◀─result:accepted─│                 │
 │               │                  │────请求─────────▶│
 │               │                  │◀────流式输出─────│
 │               │◀──$/progress─────│                 │
 │◀─admin.task.─────────────────────│                 │
 │    progress                     │                  │
 │               │                  │◀──confirm_required
 │               │◀──$/progress:confirm_required       │
 │◀─admin.task.─────────────────────│                 │
 │   progress:confirm_required     │                  │
 │─task.respond─▶│                  │                 │
 │               │──agent.respond──▶│                 │
 │               │                  │────回复─────────▶│
 │               │                  │◀────继续输出─────│
 │               │◀──$/progress─────│                 │
 │◀─admin.task.─────────────────────│                 │
 │    progress:done                │                  │
```

## 12. 与业界方案对比

### 12.1 为什么不用纯 MCP？

MCP 主要解决**外部 AI 调用本地工具/资源**的问题，重点是工具发现、schema 定义和外部编排。本系统中**本地 Agent 自己就是 AI**，工具调用、确认、提示等由 Agent 自行决定；远程页面只负责聊天和展示。因此本协议借鉴 MCP 的 JSON-RPC 信封和 typed content，但不使用其工具调用模型。

### 12.2 为什么不用纯 JSON-RPC？

JSON-RPC 2.0 本身不支持流式。本系统借鉴 LSP 的 `$/progress` 通知，在 JSON-RPC 基础上扩展了原生流式能力。

### 12.3 为什么不用 A2A？

A2A 还处于早期，且偏向 Agent 之间的协作。本系统当前主要是**人与 Agent 的交互**，未来 Agent 互操作时再引入 A2A 更合适。

## 13. 扩展建议

- **消息压缩**：大消息可启用 per-message deflate
- **二进制数据**：文件传输建议用独立 HTTP 接口，不在 WebSocket 里传大文件
- **鉴权字段**：在 `system.register` 和每个请求中增加 `auth.token`
- **端到端加密**：敏感内容可在 AgentClient 与管理页面之间加密，网关只透传密文
- **批处理**：未来可支持 JSON-RPC batch，一次发送多个请求
