# YwMatrix 功能接口与数据结构

适用于实现业务能力的 Agent 开发者。先按 [接入指南](agent-access.md) 选路径，再分别核对 [网关直连接口](agent-gateway-api.md) 或 [本地传输接口](agent-local-transports.md)。本文说明一次对话如何传入正文、文件和身份，怎样流式返回文字、工具结果、图片、表格、确认、选项与表单。

## 1. 按功能查找接口

同一行从左到右表示相同业务动作。HTTP 列中的请求地址相对于品牌的 `endpoint`。stdio 与本地 WS 列写 JSON-RPC 方法名。直连列的接收和发送均以 Agent 为视角。

| 功能 | 直连网关 | 本地 HTTP + SSE | 本地 stdio / WS |
| --- | --- | --- | --- |
| 建立身份 | 向网关发送 `auth` 和 `system.register` | AgentClient 向网关认证，本地提供 `GET /capabilities` | 响应 `lifecycle.initialize`，等待 `lifecycle.initialized`，上报 `lifecycle.register` |
| 新问题与追问 | 接收 `agent.chat` | 接收 `POST /tasks`，`type=chat` | 接收 `task.create` |
| 表示接收 | 原请求 ID 返回 `status=accepted` | 立即发送 HTTP 200 和 SSE 响应头 | 原请求 ID 返回 `status=accepted`，也可由首个分块隐式接受 |
| 文字、工具结果、交互卡片 | 发送 `$/progress` | 原 SSE 发送 `stream.chunk` | 发送 `stream.chunk` |
| 回答卡片 | 接收 `agent.respond` | 第二个 `POST /tasks`，`type=respond` | 接收 `task.respond` |
| 停止任务 | 接收 `agent.cancel` | 接收 `POST /tasks/{编码后的任务 ID}/cancel` | 接收 `task.cancel` 通知 |
| 最后一条输出 | `kind=end` 且 `done=true` | `done=true` 后关闭首次请求的 SSE | `done=true`，保留进程或长连接 |
| 主动更新状态、能力 | `system.status`、`system.capabilities_updated` | 当前没有主动事件通道 | `lifecycle.status`、`lifecycle.capabilities_updated` |
| 已授权的群内子任务 | `agent.task.invoke`、`agent.task.result` | 无双向通道 | `task.invoke`、`task.subtask_result` |

先实现能完整结束的文本任务，再按业务需要加入结果、交互和取消。常规对话无需实现群内子任务。`web` 和 `app` 只提供产品打开入口，见第 9 节。

## 2. 接收一次对话

以下示例基于同一条“查日班”任务。名字和编号均为示例值。后续示例中 `t1` 为任务、`s1` 为会话。

### 2.1 三种封装

**已协商统一接单的直连 Agent 收到的完整请求**

```json
{"jsonrpc":"2.0","id":"rpc-41","method":"agent.chat","params":{"agent_id":"duty-01","task_id":"t1","session_id":"s1","type":"chat","content":"查日班","metadata":{"sender":{"kind":"human","id":"u7","employee_id":"U-007","display_name":"示例用户"}}}}
```

**本地 stdio 的一行或本地 WS 的一帧**

```json
{"jsonrpc":"2.0","id":"t1","method":"task.create","params":{"task_id":"t1","session_id":"s1","type":"chat","content":"查日班","metadata":{"sender":{"id":"u7","employee_id":"U-007","display_name":"示例用户"}}}}
```

**本地 HTTP 接收的 `POST /tasks` 请求体**

```json
{"task_id":"t1","session_id":"s1","type":"chat","content":"查日班","metadata":{"sender":{"id":"u7","employee_id":"U-007","display_name":"示例用户"}}}
```

当前 AgentClient 将聊天下发统一转成 `type:"chat"`，保留会话、上下文、正文和元数据。本地调用无需增加 `agent_id`。一个 HTTP 服务如果承载多个实例，应通过不同的受控地址或路由前缀区分各自的实例。不能假设请求体带有实例 ID。

### 2.2 字段定义

| 字段 | 类型和要求 | 实现规则 |
| --- | --- | --- |
| `id` | JSON-RPC 请求时为字符串 | 仅用于应答当前请求，原样返回。通知不应答。外层 RPC ID 可能与任务 ID 不同 |
| `agent_id` | 网关下发的实例标识 | 校验消息是否属于本实例。连接器用它分发给托管进程 |
| `task_id` | string，必需 | 一轮请求一个 ID。并发输出、卡片、停止、终态均保留原值。避免只保存“最后一个任务” |
| `session_id` | string，按原值传递 | 连续追问共用，独立会话不同。数字员工要求已归属当前用户的现有会话 |
| `context_id` | string，可选 | 外部上下文关联值，若有就回传。数字员工不接受调用方指定该值 |
| `type` | string，必需 | 本地聊天为 `chat`，本地交互回复为 `respond`。直连用独立方法区分回复和取消 |
| `content` | string，聊天时提供 | 用户原始正文，可能只有附件而正文为空。交互回复使用 `response` |
| `metadata` | object，可选 | 有效字段见下表。确认或取消不保证再次携带原始元数据，须通过原任务找回 |

| 元数据字段 | 数据结构 | 约束 |
| --- | --- | --- |
| `sender` | `{id,employee_id?,display_name,kind?,agent_id?}` | 工作台单聊时由网关写入。协商 `unified_chat_v1` 后真人为 `kind:"human"`，智能体为 `kind:"agent"` 且 `id` 等于 `agent_id`。未协商时个人实例可能没有此字段，智能体派单取 `sender.agent_id`，见 [兼容说明](workbench-chat.md) |
| `client_message_id` | string | 工作台原始消息 ID，重试可能复用。它不能代替任务 ID，也不保证工具只执行一次 |
| `history` | `[{role,content}]` | 工作台在发送前从最近 10 条消息提取非空文本。可能缺失或被截断，不能当成授权凭证或完整档案 |
| `attachments` | `[{name,mime,size,url}]` 或含 `data` 的对象 | 见第 7 节。文件名、类型、内容均按外部输入处理 |
| `workdir` | string | 个人会话绑定的目录。AgentClient 会先检查目录存在，具体目录权限和切换由本地 Agent 实施 |
| `command` | `{name,args}` | 个人智能体已声明的斜杠命令。数字员工单聊拒绝带命令、工作目录或外部上下文的请求 |
| `group` | object | 仅群会话。成员标识、被提及人和授权范围参见 [网关协议](protocol.md) 第 10.5 节 |

已发布数字员工的工作台单聊只保留 `client_message_id`、`history`、`attachments` 并由网关重建 `sender`。业务端用 **实例 ID + 发送方类型与 ID + session_id** 选择上下文，再用任务 ID 找进行中的请求。服务端若让两位同事共用同一个模型线程，即使网关已经分开保存历史，回答也可能混用上下文。

## 3. 输出分块

### 3.1 一条分块在三条链路上的写法

**直连网关**将任务标识同时写到 `params.token` 与 `params.value.task_id`。任务接收应答另发，不能将分块塞进 RPC 的 `result`。

```json
{"jsonrpc":"2.0","method":"$/progress","params":{"token":"t1","value":{"kind":"report","agent_id":"duty-01","task_id":"t1","session_id":"s1","type":"text","content":[{"type":"text","text":"正在查询。"}],"done":false}}}
```

**本地 stdio 和 WS** 直接把分块放进 `params`。AgentClient 转换为网关的 `value`，补充实例和进度类型。

```json
{"jsonrpc":"2.0","method":"stream.chunk","params":{"task_id":"t1","session_id":"s1","type":"text","content":[{"type":"text","text":"正在查询。"}],"done":false}}
```

**本地 HTTP** 在原始 SSE 中输出相同的通知，`data:` 后保留一个空格，事件以两个换行结束，逐条刷新响应流。

```text
data: {"jsonrpc":"2.0","method":"stream.chunk","params":{"task_id":"t1","session_id":"s1","type":"text","content":[{"type":"text","text":"正在查询。"}],"done":false}}

```

以下第 3.2 至 6 节的**输出**示例只写分块对象，放到上面的 `params.value` 或 `params`。直连时每条另加 `agent_id` 和 `kind`，中间为 `report`，终态为 `end`。JSONL 代码框每行是一个对象，独立场景不能拼接成多次终态。

### 3.2 功能类型与展示效果

| 分块 `type` | 使用字段 | 工作台行为 |
| --- | --- | --- |
| `text` | `content` 中的文本项 | 逐块追加正文，支持 Markdown。每次仅发新增部分 |
| `thinking` | 文本项 | 展示过程说明。只发送可公开给用户的步骤摘要，例如“正在核对换班记录” |
| `action` | `name`、`arguments` 和可读文本 | 展示正在做的操作。这里描述已由 Agent 选择的工具，网关不会据此执行程序 |
| `result` | `name`、`content[]` | 显示工具结果，可组合文本、内嵌图片和资源 |
| `confirm_required` | `confirm_id`、文本项 | 确认或拒绝卡片 |
| `prompt_required` | `prompt_id`、文本项、可选 `options` | 指定选项时供选择，省略选项时提供文本输入 |
| `block_required` | `block_id`、`blocks[]` | 包含段落、输入框、下拉选项和按钮的表单 |
| `confirm_cancelled` | `confirm_id`、`reason` | 撤回失效交互。若任务也结束，随后发唯一终态 |
| `artifact` | 保留类型 | 当前工作台没有专用产物组件。需要预览用 `result` 的 `resource`，需要下载用受控链接 |

通用字段包括 `percentage`（可选数值，建议 0 至 100）、`done`（布尔值）、`error`（错误文本）和 `reason`（机器可识别的终止原因）。任务进行中发 `done:false`。接收之后失败须带 `done:true` 和 `error`。异步请求等待确认时保持任务打开。

### 3.3 工具调用、表格和图片

```jsonl
{"task_id":"t1","session_id":"s1","type":"action","name":"lookup_shift","arguments":{"shift":"day"},"content":[{"type":"text","text":"查询日班"}],"percentage":20,"done":false}
{"task_id":"t1","session_id":"s1","type":"result","name":"lookup_shift","content":[{"type":"text","text":"找到 1 条记录。"},{"type":"resource","resource":{"uri":"shift.csv","mimeType":"text/csv","text":"班次,小组\n日班,A组"}}],"percentage":90,"done":false}
{"task_id":"t1","session_id":"s1","type":"text","content":[{"type":"text","text":"示例日班由 A 组值守。"}],"percentage":100,"done":true}
```

| `content[]` 元素 | 字段及格式 | 注意事项 |
| --- | --- | --- |
| `text` | `{type:"text",text:"..."}` | 普通正文与 Markdown |
| `image` | `{type:"image",mimeType:"image/png",data:"..."}` | `data` 为纯 Base64，省去 Data URL 前缀。大文件优先使用受控资源链接 |
| `resource` | `{type:"resource",resource:{uri,mimeType,text}}` | `text/csv` 可预览表格，普通文本展示原文，仅传 URI 时页面显示路径，不自动读取本机文件 |

注意输入问题的 `content` 是字符串，输出分块的 `content` 是有类型的数组。输出图片和表格推荐放进 `result.content`。当前网关只转发约定字段，不依赖顶层自定义 `url`、`blob` 或任意自创的分块字段。

## 4. 确认、单选、文本输入和表单

交互分成“Agent 发起”和“用户回复”两个方向。交互 ID 由 Agent 生成，每张卡片使用新 ID。先在本地保存待处理记录，再发送卡片。用户回复时校验实例、任务、会话、交互类型及 ID，原子地标记已处理，最后继续原任务。用户取消或任务过期后，旧卡片不得再次生效。

### 4.1 人工确认

**Agent 发出的分块**

```json
{"task_id":"t1","session_id":"s1","type":"confirm_required","confirm_id":"c1","content":[{"type":"text","text":"是否显示示例值班安排？"}],"done":false}
```

**收到用户确认的三种完整格式**，依次是直连 WS 请求、本地 stdio 或 WS 请求、HTTP 第二次 POST 的正文。

```jsonl
{"jsonrpc":"2.0","id":"rpc-42","method":"agent.respond","params":{"agent_id":"duty-01","task_id":"t1","session_id":"s1","confirm_id":"c1","response":{"decision":"allow"}}}
{"jsonrpc":"2.0","id":"t1","method":"task.respond","params":{"type":"respond","task_id":"t1","session_id":"s1","confirm_id":"c1","response":{"decision":"allow"}}}
{"type":"respond","task_id":"t1","session_id":"s1","confirm_id":"c1","response":{"decision":"allow"}}
```

| `response.decision` | 接入端行为 |
| --- | --- |
| `allow` | 重新检查当前业务权限，仅执行卡片中描述的动作 |
| `deny` | 跳过该动作，返回拒绝提示或回到对话 |
| `cancel` | 放弃本次确认。若同时结束任务，仍须发送终态 |

工作台的确认卡提供确认和拒绝两个按钮。协议另可带 `response.message` 表达原因。停止整轮任务走独立的取消接口。未识别的决定值不可视作允许。

直连或本地 JSON-RPC 对应答复返回与其请求相同的外层 ID，例如 `{"jsonrpc":"2.0","id":"rpc-42","result":{"task_id":"t1","confirm_id":"c1","status":"accepted","decision":"allow"}}`。每次仅应答一次。HTTP 第二次 POST 返回 200 即可，确认后的文字和终态须继续写到第一次 POST 保持的 SSE 上。当前 AgentClient 不消费第二个响应流中的答案。

### 4.2 单选与自由输入

**单选分块与本地回复正文**

```jsonl
{"task_id":"t1","session_id":"s1","type":"prompt_required","prompt_id":"p1","options":["日班","夜班"],"content":[{"type":"text","text":"查看哪个班次？"}],"done":false}
{"task_id":"t1","session_id":"s1","type":"respond","prompt_id":"p1","response":"夜班"}
```

**自由输入分块与本地回复正文**

```jsonl
{"task_id":"t1","session_id":"s1","type":"prompt_required","prompt_id":"p2","content":[{"type":"text","text":"请输入日期，例如 2026-06-01"}],"done":false}
{"task_id":"t1","session_id":"s1","type":"respond","prompt_id":"p2","response":"2026-06-01"}
```

`options` 是字符串数组。回复取选项原文或输入的字符串，不是数组下标。保留 `prompt_id`，不要改用 `confirm_id`。直连下行方法为 `agent.respond`，其参数含 `agent_id`，不要求出现 `type:"respond"`。工作台部分代码识别 `multi` 和 `allow_free_text`，但当前网关与 AgentClient 的进度转发不携带这两个字段。混合输入请用表单。

### 4.3 多字段表单

顶层 `block_id` 标识整张表单。每个输入项另有 `block_id` 和 `element.action_id`，用户点击的按钮有自己的 `action_id`。以下是一个可直接放进 `stream.chunk.params` 的分块。

```json
{
  "task_id":"t1", "session_id":"s1", "type":"block_required",
  "block_id":"form-1", "done":false,
  "blocks":[
    {"type":"section","text":{"type":"mrkdwn","text":"**查看排班**"}},
    {"type":"input","block_id":"date","label":{"text":"日期"},
     "element":{"type":"plain_text_input","action_id":"day","placeholder":{"text":"YYYY-MM-DD"}}},
    {"type":"input","block_id":"team","label":{"text":"班次"},
     "element":{"type":"static_select","action_id":"shift","options":[
       {"text":{"text":"日班"},"value":"day"},{"text":{"text":"夜班"},"value":"night"}
     ]}},
    {"type":"actions","elements":[{"type":"button","action_id":"lookup","text":{"text":"查询"},"style":"primary"}]}
  ]
}
```

**本地收到的回复正文**

```json
{"task_id":"t1","session_id":"s1","type":"respond","block_id":"form-1","action_id":"lookup","response":{"date":{"day":"2026-06-01"},"team":{"shift":"night"}}}
```

工作台支持 `section`、`input` 的 `plain_text_input` 和 `static_select`，以及 `actions` 中的 `button`。没有 `actions` 时默认提交动作为 `submit`。下拉框取 `value`，文本框取字符串。接入端仍须校验字段长度、日期、选项、必填值和按钮权限。

## 5. 接收取消、撤回确认和错误

以用户在待确认时点击停止为例。直连接收 `agent.cancel`，本地 stdio 或 WS 收到 `task.cancel`，HTTP 服务接收 `POST /tasks/t1/cancel`。先停掉对应的实际操作，再撤回该确认，最后发送终态。

```jsonl
{"task_id":"t1","session_id":"s1","type":"confirm_cancelled","confirm_id":"c1","reason":"task_cancelled","done":false}
{"task_id":"t1","session_id":"s1","type":"text","content":[{"type":"text","text":"已停止查询。"}],"reason":"task_cancelled","done":true}
```

`confirm_cancelled` 用 `confirm_id` 指向具体确认框。当前实现省略它会使服务端清理本任务所有未答交互，不能用 `prompt_id` 单独定位撤回。任务结束时未答交互自动失效。用户停止、被打断和进程退出的原因可分别用 `task_cancelled`、`interrupted`、`agent_exited`。已结束的任务再次收到取消时无须重复执行。

| 发生时点 | 如何反馈 | 易错点 |
| --- | --- | --- |
| 未接收任务，参数无效 | JSON-RPC 使用原 `id` 返回 `error.code=-32602`。HTTP 在发送 SSE 头之前返回非 200 | 不能先回已接收再回同一个 ID 的错误 |
| 已接受，业务系统失败 | 在原输出流发 `error` 和 `done:true`。直连再加 `kind:"end"` | 只发错误文字会被当作成功内容 |
| 重复或过期的交互回复 | 本地 JSON-RPC 可返回 `-32000` 表示确认已失效。示例 HTTP 服务返回 409 | 当前客户端对 HTTP 非 200 按传输错误处理。先保证动作只执行一次，不能依赖网关转发原始错误码 |
| 连接中断或流提前 EOF | 清理正在执行的操作。AgentClient 在流意外结束且未见终态时会尝试补发错误 | 网关断线后补发不一定能送达，查询业务结果后再决定是否重试 |

**已接收后失败的分块示例**

```json
{"task_id":"t1","session_id":"s1","type":"text","error":"排班服务暂不可用，请稍后重试。","done":true}
```

## 6. 声明能力、更新状态与斜杠命令

能力数组用于展示和补全。业务工具的调用、参数检查和授权由接入程序实现。初始化阶段的 `capabilities` 协商对象和实际注册的 `capabilities` 数组用途不同。

```json
{"capabilities":[
  {"type":"chat","name":"duty","description":"值班查询"},
  {"type":"command","name":"shift","description":"选择班次","metadata":{"args":[{"name":"period","type":"enum","options":["day","night"]}]}}
]}
```

- **直连**用 `system.register.params.capabilities`。本地 HTTP 用 `GET /capabilities` 返回上面的对象。stdio 和 WS 在 `lifecycle.register` 中发送能力数组。
- **品牌治理**下，网关注册时优先取品牌名称和能力。对需要在个人工作台显示的命令，请同时核对品牌目录。
- **个人命令**示例为 `/shift day 明天`。工作台匹配已声明的命令后仍传原文，并附加 `metadata.command={"name":"shift","args":{"period":"day","text":"明天"}}`。未声明时按普通文本发送。数字员工请用对话、选项和表单，不要依赖工作目录命令。
- **运行中更新**使用下面两条本地通知。全局能力传完整列表，带 `session_id` 的快照只描述该私人会话的命令，同名同类型项覆盖全局。数字员工不向工作台广播会话工作目录能力。

```jsonl
{"jsonrpc":"2.0","method":"lifecycle.status","params":{"status":"busy","task_id":"t1","message":"正在查询排班"}}
{"jsonrpc":"2.0","method":"lifecycle.capabilities_updated","params":{"session_id":"s1","capabilities":[{"type":"command","name":"shift","description":"选择班次"}]}}
```

AgentClient 将本地 `idle` 映射为网关 `online`，将 `busy` 上报为忙碌。`offline` 会使网关注销实例，恢复时需重新注册。旧版 WS 客户端兼容建议见 [本地传输接口](agent-local-transports.md)。状态更新不能代替任务分块或终态。

## 7. 附件输入与读取

工作台使用用户 JWT 调用网关的 `POST /attachments` 上传文件。普通业务 Agent 只需处理下发任务中的 `metadata.attachments`。请勿把用户登录凭据传给本地 Agent。

**工作台上传的 HTTP 请求**

```http
POST /attachments HTTP/1.1
Host: gateway.example.com
Authorization: Bearer USER_JWT_PLACEHOLDER
Content-Type: application/json

{"name":"note.txt","mime":"text/plain","data":"SGVsbG8="}
```

**网关返回的 JSON 对象**随后作为 `metadata.attachments` 数组的一项传给 Agent。

```json
{"url":"/files/attachments/u7/example-id/note.txt","name":"note.txt","mime":"text/plain","size":5}
```

- `data` 可为 Base64 或 Data URL。网关限制请求体不超过 32 MiB，解码后单文件大于 0 且不超过 20 MiB。`size` 单位为字节。上传接口按用户限制每分钟 20 次，本地磁盘还可能配置用户配额。
- 本地盘返回以 `/files/` 开头的相对路径，请按已配置的网关来源解析。对象存储可能返回完整 URL。业务端只访问可信存储来源，限制大小与超时，不用外部传入的文件名拼接本机目录。
- 缺少有效用户凭据会返回 401，数据缺失、过大或无效会返回 400，达到频率或磁盘配额限制会返回 429。示例文件仅演示字段，使用时以实际上传响应为准。

## 8. 工作台、真人私聊和数字员工接口

以下调用由浏览器或获授权的业务前端发往 `/ws/admin?scope=own`，通过首帧 `auth.params.token` 认证。接入的 Agent 不用实现这组方法。管理操作要求管理员账号。

| 目标 | 调用顺序 | 关键结果 |
| --- | --- | --- |
| 找人或岗位 | `directory.list {}` | 在 `entries` 中按 `kind` 区分 `human` 与 `digital`。用户或实例用 `id`，工号用 `employee_id` |
| 给同事发文字 | `direct.send` → `direct.history` → `direct.read` | 收件人填真人用户 ID。`direct.changed` 只通知相关账号，正文通过历史接口获取 |
| 维护员工或发布岗位 | 管理员调用 `directory.list {include_candidates:true}` → `directory.set` | 数字员工选择审批通过的组织专用实例，设定唯一员工 ID、显示名、组织路径和岗位 |
| 和数字员工对话 | `session.create` → `task.create` → `admin.task.progress` | 先取本人会话 ID，再提交任务。交互用 `task.respond`，停止用 `task.cancel` |
| 多端恢复 | `session.list`、`session.info`、`message.list` 与 `task.list` | 先读服务端当前历史和活动任务，再合并新输出。收到 `session.changed` 后增量刷新 |
| 停止共享 | 管理员调用 `directory.remove {kind:"digital", id}` | 其他账号不能再用该实例创建任务，其原历史仍可查看 |

**真人私聊与岗位对话的对照**。第一行是发给真人。后两行属于另一条数字员工会话，第三行的 `s1` 要替换成第二行返回的真实 `id`。

```jsonl
{"jsonrpc":"2.0","id":"dm-1","method":"direct.send","params":{"peer_id":"u8","client_message_id":"msg-1","text":"今天谁值日班？"}}
{"jsonrpc":"2.0","id":"s-1","method":"session.create","params":{"agent_id":"duty-01","title":"排班查询"}}
{"jsonrpc":"2.0","id":"rpc-41","method":"task.create","params":{"agent_id":"duty-01","session_id":"s1","task_id":"t1","type":"chat","content":"查日班"}}
```

**管理员显式发布或撤回**。两条请求分别使用，实例 ID 来自候选列表。普通账号的个人智能体不会进入候选列表。目前没有专门的服务器位置标记，须核对管理员持有的候选实例确为组织专用。

```jsonl
{"jsonrpc":"2.0","id":"publish","method":"directory.set","params":{"kind":"digital","id":"duty-01","employee_id":"D-ONCALL","display_name":"值班助手","department":"技术中心/运行保障部","position":"值班"}}
{"jsonrpc":"2.0","id":"withdraw","method":"directory.remove","params":{"kind":"digital","id":"duty-01"}}
```

## 9. 五种品牌配置与产品打开接口

管理员通过 `brand.create` 新增品牌，通过 `brand.update` 维护配置。每个品牌只选一种 `conn_type`，创建返回的 `id` 用作 `brand_id`。以下为不同品牌的 `params`，示例路径需替换为运行 AgentClient 那台机器上的值。

```jsonl
{"name":"值班查询 HTTP","conn_type":"http","endpoint":"http://127.0.0.1:9001","capabilities":[{"type":"chat","name":"duty"}]}
{"name":"值班查询进程","conn_type":"stdio","launch_cmd":"python3 /opt/agent/stdio-agent.py","capabilities":[{"type":"chat","name":"duty"}]}
{"name":"值班查询 WS","conn_type":"ws","endpoint":"ws://127.0.0.1:9002/agent","capabilities":[{"type":"chat","name":"duty"}]}
{"name":"排班网页","conn_type":"web","endpoint":"https://roster.example.com/"}
{"name":"排班客户端","conn_type":"app","endpoint":"/opt/roster/bin/roster"}
```

`http`、`stdio` 和 `ws` 由 AgentClient 托管，可进行远程对话。`web` 和 `app` 的入口位于终端的产品中心。原生直连由 Agent 自行连接网关，无需另设 `direct` 品牌类型。

**直连如何取得品牌 ID**　登录用户可在 `/ws/admin` 调用 `brand.list {}` 查询完整目录。启用品牌治理时，在 `/admin#keys` 的「接入凭证 → 智能体凭证」为新实例选择启用品牌，已有品牌的实例沿用原品牌。1.1.6 的智能体凭证在 `auth.result` 中取得本实例的 `brand_id` 和 `brand_name`。直连程序仍须发送 `system.register`，可省略两个 ID，显式提交时须与绑定关系匹配。在 `/ws/agent` 通道，`brand.list` 仅供已报到的连接器查询启用品牌，直连程序不能调用。

**终端管理页打开产品**使用本机 `POST /api/launch`，默认入口为 `http://127.0.0.1:9321`，请求体格式是 `application/json`。该地址属于 AgentClient，不是本地 Agent 应提供的接口。

```json
{"brand_id":"实际的品牌 ID"}
```

| 品牌类型 | 成功响应 | 发生的动作 |
| --- | --- | --- |
| `web` | `{"kind":"web","url":"https://roster.example.com/"}` | 终端浏览器打开品牌配置的网址 |
| `app` | `{"kind":"app","launched":true}` | AgentClient 在本机尝试启动品牌配置的应用。成功表示已发起启动，不代表应用完成登录 |

缺少品牌 ID、缺少目标地址或选择了托管类型会返回 400，品牌不存在返回 404，应用启动失败返回 500，品牌目录查询失败返回 502。网页和应用若要接入聊天任务，还需另行实现可用的 Agent 接口。

## 10. 可复现的验收步骤

| 操作 | 预期 | 失败时先检查 |
| --- | --- | --- |
| 向直连回显实例发“你好” | 先看到“收到：”，再看到正文与终态 | 智能体凭证是否绑定该实例、品牌 ID 是否一致且启用、实例是否已批准 |
| 向 HTTP 示例发送 `confirm`，选择确认 | 在原对话中看到“示例排班：日班 A 组” | 第二次 POST 是否返回 200，第一次 SSE 是否仍在写入 |
| 向 stdio 示例发任意文本，点击拒绝 | 只收到“已拒绝”，不展示示例值班表 | `confirm_id`、原会话和 `decision` 是否正确 |
| 向 WS 示例发送 `prompt`，选择“夜班” | 原任务返回“已选择夜班”并关闭本次输出 | 本地 WS 是否响应初始化，回复是否保留 `prompt_id` |
| 同时开两条会话，在其中一条等待确认时停止 | 仅这条任务停止，另一条仍可回复 | 取消是否按任务 ID 定位，确认是否保存在各自会话 |
| 两个账号访问同一数字员工 | 显示同一个岗位，各自只收到自己的消息、确认和历史 | 网关登录身份、Agent 的上下文分区、业务数据授权 |

源码环境可运行 `node --test test/direct-agent-example.test.mjs test/local-agent-examples.test.mjs`。这组用例运行四种示例，覆盖接收、流式输出、交互、取消和部分错误路径。真实模型权限、业务系统连接及部署网络仍须在目标环境验收。
