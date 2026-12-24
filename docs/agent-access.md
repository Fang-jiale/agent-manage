# YwMatrix Agent 接入指南

YwMatrix 让用户从手机或电脑浏览器远程调用已有 Agent。网关核验身份、按实例路由请求、转发进度并保存会话。业务执行、模型上下文和工具权限由接入的 Agent 负责。

## 按开发任务查接口

| 我要做什么 | 应读的接口 | 可运行的示例 |
| --- | --- | --- |
| 数字员工之间主动寻址、发消息和派单 | [数字员工自主通信](native-employee.md)，每个直连实例用自己的智能体凭证 | [四进程联调示例](../examples/native-employee.mjs) |
| 自研 Agent 直接连接网关 | [网关 API](agent-gateway-api.md) 中的首帧认证、注册审批、心跳、任务和进度 | [Node.js 直连示例](../examples/direct-agent.mjs)，仅需 Node.js 24 |
| 把已有 HTTP 服务接入 AgentClient | [本地传输接口](agent-local-transports.md) 中的能力发现、任务 SSE、回复和取消路由 | [Python HTTP 示例](../examples/http-agent.py)，发送 `confirm` 测试确认 |
| 由 AgentClient 启动命令行程序 | [本地传输接口](agent-local-transports.md) 中的 stdio 初始化、单行 JSON-RPC 和交互 | [Python stdio 示例](../examples/stdio-agent.py)，发送任意问题后可选择确认或拒绝 |
| 已有常驻 WebSocket 服务 | [本地传输接口](agent-local-transports.md) 中的 WS 角色、握手和分帧 | [Node.js 本地 WS 示例](../examples/ws-agent.mjs)，发送 `prompt` 测试选择班次 |
| 做工具结果、附件、表格、人工审批、问答或表单 | [功能接口与数据结构](agent-feature-api.md) 第 2 至 7 节 | 同一问题的三套报文、交互 ID 与回传格式 |
| 管理终端、创建岗位账号、发布组织共享能力 | [网关 API](agent-gateway-api.md) 的连接器配对和 [功能接口](agent-feature-api.md) 第 8 至 9 节 | 设备审批、通讯录、真人私聊与五种品牌配置 |

**示例运行条件。** 两个 Python 示例只用 Python 3 标准库。直连示例无第三方依赖。本地 WebSocket 示例需 `ws` 8.x，已在项目依赖中声明，离线文档包未内置运行时或 npm 依赖。示例只用于联调，不连接实际排班系统。使用同一台电脑联调时，HTTP 与本地 WS 示例默认只监听回环地址。

## 1. 选择接入路径

| 适用情况 | 连接关系 | 接入方要实现的协议 |
| --- | --- | --- |
| 可以修改 Agent，能自行维护网关长连接 | Agent 主动连接网关 | 网关协议，包含认证、注册、心跳、任务与进度 |
| 已有进程或本地服务，想由客户端管理接入 | AgentClient 主动连接网关，同时启动或连接本地 Agent | 本地 Agent 协议，由 AgentClient 转换成网关协议 |
| 只有通用 `/chat`、厂商 API 或自定义 WebSocket | 在已有接口前加一层适配程序，再用以上任一路径 | 适配程序负责转换请求、增量输出、终态和取消语义 |

**先核对业务消息，再选传输方式。** 两端都用 WebSocket 只说明能传输消息。网关发出的 `agent.chat` 和本地接口接收的 `task.create` 有不同的方法名、字段及生命周期。通用聊天接口不能仅凭一个 URL 自动接入。

### 在哪里获取接入凭证

登录控制台，打开「接入凭证」（`/admin#keys`）。按接入方式选择栏目。

| 使用场景 | 凭证 | 绑定范围 |
| --- | --- | --- |
| Agent 自行连接网关 | 「智能体凭证」中为直连实例签发的专属密钥 | 仅可注册指定的 `agent_id`。实例获批后可使用原生通信接口 |
| AgentClient 托管本地程序 | 「设备凭证」中管理的连接器凭证，由 AgentClient 配对获批后自动保存 | 绑定 `connector_id`，可托管该连接器获分配的多个实例 |
| 维护旧接入 | 「通用密钥（兼容）」 | 旧版未绑定实例或连接器的普通密钥，仅保留原有权限，不能用于原生智能体通信 |

三类密钥都使用 `amk_` 前缀。识别类型要看绑定信息。配对码仅用于发起设备接入申请。

### 同一条消息如何经过 AgentClient

假设员工从手机上向“值班助手”发送“查询今天的值班安排”。下表以本地 WebSocket 服务为例，假设该服务已经接入值班系统。

| 步骤 | 网关与 AgentClient 之间 | AgentClient 与本地 Agent 之间 |
| --- | --- | --- |
| 建立连接 | 客户端主动连接网关并认证，按实例注册 | 客户端主动连接本地服务，发送 `lifecycle.initialize` 协商能力 |
| 发送问题 | 网关下发 `agent.chat`，正文为“查询今天的值班安排” | 客户端发送 `task.create`，保留任务 ID、会话 ID 和正文 |
| 返回答案 | 客户端向网关发送 `$/progress`，网关只推给发起人 | 本地 Agent 查询排班并发送 `stream.chunk`，最后一条带 `done:true` |
| 员工中途停止 | 网关下发 `agent.cancel` | 客户端转发 `task.cancel`，由本地 Agent 停止查询 |

如果值班助手本身可以实现表中间一列的全部行为，它就可以直接连接网关。若它仅实现右侧接口，AgentClient 可以承担设备配对、多实例托管、断线重连和消息转换。排班查询逻辑和数据访问权限始终由值班助手负责。

## 2. Agent 直连网关

### 运行最小示例

使用 Node.js 24 运行 [direct-agent.mjs](../examples/direct-agent.mjs)，无需 npm 包。示例只回显文本。新版示例搭配 1.1.6 及以上网关只需网关地址和智能体凭证。

1. 登录 `/admin#keys`，打开「接入凭证 → 智能体凭证」，选择「新建直连实例」或本人已有的直连实例。
2. 填写「凭证备注名」。新建时填写「新实例 ID」并选择已启用的品牌，已有实例沿用原品牌。品牌目录为空时可以不选。
3. 依次点击「创建智能体凭证」→「确认创建」→「复制」，安全保存仅显示一次的 `amk_` 凭证明文，再点击「我已保存」。

在项目根目录用 Bash 启动。请把第一行换成实际网关地址。

```bash
export YWM_GATEWAY='wss://gateway.example.com/ws/agent'
read -rsp '智能体凭证 ' YWM_DEVICE_KEY
export YWM_DEVICE_KEY
node examples/direct-agent.mjs
unset YWM_DEVICE_KEY
```

| 环境变量 | 取值 |
| --- | --- |
| `YWM_GATEWAY` | HTTPS 服务使用 `wss://`。内网 HTTP 使用 `ws://<实际主机>:端口/ws/agent`。不要在地址中包含凭据、查询参数或片段 |
| `YWM_DEVICE_KEY` | 该直连实例的智能体凭证明文。设备凭证、通用密钥和配对码不能用于原生自主通信 |

1.1.5 的四项配置仍可用。若网关或示例仍为 1.1.5，请另设 `YWM_AGENT_ID` 和 `YWM_BRAND_ID`。未绑定品牌且处于开放模式时可省略后者。升级到 1.1.6 后，保留的 ID 必须与智能体凭证绑定信息一致。

### 实现网关协议

每条 WebSocket 文本消息承载一个 JSON-RPC 2.0 对象。以下示例每行是一帧，凭据均为占位值。

1. **认证并注册。** 连接后 10 秒内用首帧 `auth` 提交 `key`。收到同 ID 的 `result.status = "ok"` 后再发 `system.register`。实例归属来自认证凭据。示例把智能体凭证放入 `auth.params.key`。用户 JWT 和通用密钥无法注册已绑定智能体凭证的实例。

```jsonl
{"jsonrpc":"2.0","id":"auth-1","method":"auth","params":{"key":"amk_REPLACE_ME"}}
{"jsonrpc":"2.0","id":"auth-1","result":{"status":"ok","agent_id":"office-echo-01","brand_id":"office","brand_name":"办公助手","name":"文本回显","capabilities":[{"type":"chat","name":"文本回显"}],"approval_status":"approved"}}
{"jsonrpc":"2.0","id":"reg-1","method":"system.register","params":{"agent_id":"office-echo-01","name":"文本回显","brand_id":"office","protocol_features":["unified_chat_v1"],"capabilities":[{"type":"chat","name":"文本回显"}],"platform":{"os":"linux","arch":"amd64"}}}
{"jsonrpc":"2.0","id":"reg-1","result":{"status":"ok","server_time":"2026-01-05T08:00:00.000Z","protocol_features":["unified_chat_v1"]}}
```

示例从 `auth.result` 读取本实例的 ID、品牌、名称和能力，再自动发送注册请求。未绑定品牌时 `brand_id` 和 `brand_name` 为 `null`。使用智能体凭证时，注册报文也可省略 `agent_id` 和 `brand_id`，显式传错会被拒绝。治理模式下网关采用品牌能力。`approval_status` 为 `pending` 时需等审批通过，`approved` 表示已获批。直连实例只能获取自身品牌信息，无法调用 `brand.list`。

**统一接单**　从 1.1.8 起，每次注册成功后检查 `result.protocol_features`。若数组包含 `unified_chat_v1`，工作台单聊和智能体自主任务均有非空请求 ID。校验 `sender.kind` 为 `human` 或 `agent`，再按 `sender.id` 核验各自权限。未获确认时继续按 [兼容模式](workbench-chat.md) 处理。

2. **接受任务并反馈。** 下例为协商成功的工作台单聊，依次是网关下发、Agent 确认接收、Agent 两次上报。应答使用原请求 `id`，进度的 `token` 与 `value.task_id` 都使用原任务 ID。按原值回传 `agent_id`、`session_id` 和存在时的 `context_id`。

```jsonl
{"jsonrpc":"2.0","id":"r1","method":"agent.chat","params":{"agent_id":"office-echo-01","task_id":"t1","session_id":"s1","type":"chat","content":"你好","metadata":{"sender":{"kind":"human","id":"u7","employee_id":"U-007","display_name":"示例用户"}}}}
{"jsonrpc":"2.0","id":"r1","result":{"status":"accepted","task_id":"t1"}}
{"jsonrpc":"2.0","method":"$/progress","params":{"token":"t1","value":{"kind":"report","agent_id":"office-echo-01","task_id":"t1","session_id":"s1","type":"text","content":[{"type":"text","text":"收到："}],"done":false}}}
{"jsonrpc":"2.0","method":"$/progress","params":{"token":"t1","value":{"kind":"end","agent_id":"office-echo-01","task_id":"t1","session_id":"s1","type":"text","content":[{"type":"text","text":"你好"}],"done":true}}}
```

接收前拒绝任务时，用原请求 ID 返回 JSON-RPC `error`。接收后失败时，发送 `kind:"end"`、`done:true` 和 `error` 文本。每个已接受任务只发一次终态。无请求 ID 的调用不发送 RPC 应答，仍需发送任务进度与终态。

3. **处理取消和人工确认。** 收到 `agent.cancel` 后按 `task_id` 终止对应计算及工具操作，停止后续输出，并尽力上报取消终态。有请求 ID 时返回 `{task_id,status:"cancelled"}`。需要人确认时，用 `$/progress` 发送 `type:"confirm_required"`、唯一 `confirm_id` 和提示内容，保持任务未结束。收到 `agent.respond` 后核对任务、会话和交互 ID，再处理 `response.decision`。只接受仍待处理的一次答复。回显示例不发起确认，收到答复时返回 `-32602`。

4. **维持连接。** 示例注册后每 30 秒发送 `system.heartbeat`，参数为 `agent_id` 和 ISO 时间戳 `timestamp`。可以用 `system.status` 上报 `busy`、`online` 或 `offline`。普通断线采用带抖动的指数退避，重连后重新认证和注册。认证或注册遭拒、收到 `4001` 或 `4002` 时示例退出。遇到 `4002` 先排查相同实例 ID 的重复进程，避免互相挤下线。

## 3. 通过 AgentClient 接入

### 配对和审批

在管理页面“接入新设备”生成一次性配对码。终端启动 AgentClient，打开 `http://127.0.0.1:9321` 填写组织地址和配对码。也可在已装好依赖的源码目录使用下列命令，连接器 ID 需在组织内唯一。

```bash
read -rsp '配对码：' pair_code
AGENT_MANAGE_PAIR_CODE="$pair_code" node src/client.ts -gateway https://gateway.example.com -connector-id workstation-07
unset pair_code
```

配对时不要同时传 `-key`、`-token` 或 `-agent-id`。使用独立客户端包时，用包内运行时与 `client.mjs` 替换 `node src/client.ts`，其他参数相同。

- 客户端连接 `/ws/agent?pair=1`，用 `connector.pair` 提交 `connector_id`、`code`、本机生成的 `claim_key` 和平台信息。若配对码所属账号已开通自动接入，首次响应可直接返回 `approved`，客户端保存配置并自动连接。其他账号的新网关返回 `pending`、`request_id` 和 `expires_at` 后即可关闭客户端，管理员可在设备离线时审批。旧网关未返回申请编号时需保持在线。
- 同一系统账号重启时运行 `node src/client.ts`。客户端从默认的 `~/.agent-manage/connector.json.pending` 恢复查询，无需再次输入已使用的配对码。使用过 `-config` 时沿用原路径。审批通过后客户端写入 `connector.json` 并移除待审批文件。被拒绝、过期或已撤回时使用新配对码重新申请。
- 配对获批后，AgentClient 使用绑定本机连接器的设备凭证认证并发送 `connector.hello`。管理员为该设备分配品牌实例后，网关推送 `connector.sync` 全量清单。AgentClient 根据 `agent_id`、`brand_id`、`conn_type`、`launch_cmd` 或 `endpoint` 启动或连接本地 Agent，再向网关注册实例。一个连接器可接入多个实例。

待审批文件和正式配置均含敏感凭据，应只允许运行账号读取。申请恢复指恢复设备接入流程，不保证断线前的业务任务能自动续跑。

### 实现本地 Agent 协议

| 品牌连接方式 | 配置示例 | 本地接口约定 |
| --- | --- | --- |
| `http` | `endpoint=http://127.0.0.1:9001` | `GET /capabilities` 返回能力数组对象。向 `POST /tasks` 提交任务 JSON，HTTP 200 后通过 SSE 返回 `stream.chunk`。取消用 `POST /tasks/{task_id}/cancel` |
| `stdio` | `launch_cmd=python3 /opt/my-agent/bridge.py` | AgentClient 拉起子进程。标准输入输出每行一个 JSON-RPC 对象，日志写入标准错误 |
| `ws` | `endpoint=ws://127.0.0.1:9002/agent` | AgentClient 主动连接本地 WS 服务，每条消息一个 JSON-RPC 对象，初始化、任务与分块语义同 stdio |

本机覆盖优先于品牌配置。品牌类型 `web` 和 `app` 只用于打开网页或应用，不会启动上述三种适配器。使用 `ws` 本地接口或品牌治理时，采用连接器模式。旧版单实例 CLI 的 `-adapter` 分支只接受 `http` 和 `stdio`，且不会在初次注册时填入品牌 ID。

**HTTP 联调。** 运行 `python3 examples/http-agent.py`，用 `curl -fsS http://127.0.0.1:9001/capabilities` 检查返回的 `{"capabilities":[...]}`。本地任务请求是普通 JSON，示例如下。

```json
{"task_id":"t1","session_id":"s1","type":"chat","content":"你好"}
```

每条 SSE 数据行以 `data: ` 开头，后接单行 JSON-RPC 通知，事件之间空一行。交互回复也提交到 `POST /tasks`，带 `type:"respond"`、原 `task_id`、交互 ID 和 `response`。如支持确认，保留原任务的 SSE 流，继续在原流推送后续分块和终态。

```text
data: {"jsonrpc":"2.0","method":"stream.chunk","params":{"task_id":"t1","session_id":"s1","type":"text","content":[{"type":"text","text":"你好"}],"done":true}}

```

**stdio 或 WebSocket 联调。** AgentClient 先发 `lifecycle.initialize`，本地 Agent 按原请求 ID 返回协商结果。收到 `lifecycle.initialized` 后可用 `lifecycle.register` 声明能力。随后处理 `task.create`、`task.respond` 和 `task.cancel`，通过 `stream.chunk` 回传内容。建议尽快显式应答接收，默认在 30 秒内也可用首个分块表示接收。以 `task_id` 关联并发任务，每个任务以 `done:true` 结束。参考 [stdio 示例](../examples/stdio-agent.py)、[本地 WS 示例](../examples/ws-agent.mjs) 和 [本地传输接口](agent-local-transports.md)。Python 示例演示握手、回显、待确认任务、同意、拒绝与按任务取消。

### 适配已有厂商接口

现有服务仅提供 `POST /chat` 时，最小改动是在本机加一个 HTTP 适配服务。由它提供能力清单，将 `/tasks` 的正文及会话标识转换为厂商请求，把厂商回复包装成 `stream.chunk`。如果厂商只返回一次完整文本，发送一个 `done:true` 的文本分块即可。取消时需将取消请求传递到实际运行的工具或模型。

若要在 AgentClient 内扩展传输方式，实现 [LocalAgentAdapter](../src/adapters/types.ts) 的 `send`、`getCapabilities`、`events`、`close`，按需实现 `sendToAgent`。还需更新 [客户端适配器选择](../src/client.ts)、品牌参数校验及管理界面，并为新客户端单独构建和验收。

## 4. 作为个人智能体或数字员工使用

每位已启用的用户都有真人通讯录身份。真人私聊直接写入会话双方的消息记录，不会向任何 Agent 派发任务。组织中的员工 ID 用于查找和展示，实际路由使用用户 ID 或实例 ID。

个人智能体默认只在本人工作台可用。组织共享时，由管理员在“组织通讯录”中显式发布管理员名下已批准的实例，配置唯一员工 ID、显示名、组织路径和岗位。关联品牌须处于启用状态。数字员工面向全员可见，实际业务能力仍来自已接入的 Agent。

例如，在管理后台的“组织通讯录”中选择运行在服务器上的值班专用实例，设置名称“值班助手”、员工 ID `D-ONCALL`、部门“技术中心/运行保障部”和岗位“值班”。发布后同事可在工作台搜索该工号。撤回后其他人不能再给它发新任务，已有消息仍保留在各自的会话中。

**当前没有独立的服务器设备标识。** 候选列表按账号归属和审批状态筛选，可能包含管理员自己的终端实例。发布前请确认它是组织专用实例，且只开放对应岗位需要的数据和工具。

数字员工以用户各自的会话接收对话。网关在请求的 `metadata.sender` 中写入真实的 `id`、`employee_id`、`display_name`。接入端按 **实例 ID、发送方类型与 ID、会话 ID** 隔离模型上下文、文件及工具状态。后续确认按原任务和交互 ID 查找对应上下文。不要把显示名、客户端提供的历史文本或能力标签当作授权依据。工具权限、数据访问范围和需要人工确认的操作由接入方落实。

## 5. 上线前验收

在安装项目依赖的源码目录执行以下命令，可验证直连和本地适配示例。只有文档包时可直接按上表选取示例运行，逐项核对 [功能验收清单](agent-feature-api.md) 第 10 节。

```bash
node --test test/direct-agent-example.test.mjs test/local-agent-examples.test.mjs
```

1. 用测试账号的专用凭据注册，核对实例归属与审批状态。
2. 在工作台发送文字，检查接收应答、增量显示、唯一终态及重开会话后的历史。执行期间取消，确认底层工作也已停止。
3. 若支持确认，分别测试允许、拒绝和重复答复。若使用配对，取得申请编号后关闭客户端，审批通过再启动，检查实例恢复上线。
4. 用两个账号验证个人智能体隔离和数字员工可见性。分别发送不同内容并复查历史，确保消息、上下文和确认请求不会串到另一账号。

完整字段和错误码见 [网关通信协议](protocol.md) 及 [本地 Agent 接口规范](local-agent-interface.md)。网关部署和 WebSocket 反向代理见 [部署指南](deployment.md)。
