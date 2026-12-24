# YwMatrix 网关直连接口

**1.1.8 的原生直连只需 `YWM_GATEWAY` 和 `YWM_DEVICE_KEY`。** 主动调用其他 Agent 时，请先阅读 [数字员工自主通信](native-employee.md)。已批准的直连实例使用智能体凭证，在同一条连接上接收和发起任务。设备凭证、通用密钥（兼容）和用户 JWT 均不授予原生智能体通信权限。

本文供实现网关 WebSocket 客户端的开发者使用。接入程序主动连接 YwMatrix，接收用户发来的请求，在自己的业务系统中执行，再把进度、确认请求和结果送回网关。

## 1. 选择连接方式

| 你的程序 | 连接顺序 | 适用凭据 |
| --- | --- | --- |
| 独立 Agent，直接提供业务能力 | 连接网关，发送 `auth`，再发 `system.register` | 在 `/admin#keys` 的「接入凭证 → 智能体凭证」为该 `agent_id` 签发专属密钥 |
| Connector，托管一个或多个实例 | 连接网关，发送 `auth` 和 `connector.hello`，按 `connector.sync` 返回的清单逐个注册 | AgentClient 配对获批后保存的设备凭证，绑定一个 `connector_id` |
| 由现成 AgentClient 托管的本地程序 | AgentClient 负责上面一行的网关连接，你的程序只实现本地接口 | 由 AgentClient 保管网关凭据 |

旧版未绑定直连实例或连接器的密钥在控制台标为「通用密钥（兼容）」。通用密钥与用户 JWT 可沿用已有接入权限，无法替代已绑定实例的智能体凭证。

直连可从 [Node.js 最小示例](../examples/direct-agent.mjs) 和 [启动说明](agent-access.md) 开始。若已有程序只提供 HTTP、stdio 或本地 WebSocket，请先读 [本地传输接口](agent-local-transports.md)。两端都用 WebSocket 时也要区分方法名。网关下发 `agent.chat`，本地程序收到的是 `task.create`。

下文将直连 Agent 和 Connector 统称为**接入端**。示例使用保留域名和占位凭据，所有请求 ID、实例 ID 与会话 ID 仅供联调参考。

## 2. 地址、消息与标识

| 地址 | 用途 |
| --- | --- |
| `wss://gateway.example.com/ws/agent` | 正常接入。连接建立后发送首帧认证 |
| `wss://gateway.example.com/ws/agent?pair=1` | 只供设备申请、查询和撤回，仅接受 `connector.pair` |
| `wss://gateway.example.com/ws/admin` | 浏览器和管理工具通道。用户登录、管理和调用接口见 [通信协议](protocol.md) |

内网 HTTP 服务对应 `ws://<实际主机>:端口/ws/agent`。生产部署使用 WSS，反向代理需转发 WebSocket Upgrade 并允许长连接。参见 [部署说明](deployment.md)。

每条 WebSocket 消息只发送一个 UTF-8 JSON 对象。下文 JSONL 代码块中**一行对应一条独立的 WebSocket 消息**，按标明的方向分别发送。网关入站单条消息上限 4 MiB。文本较长时分块发送，避免把多条消息拼成数组或一个大字符串。

- 请求包含 `jsonrpc:"2.0"`、非空字符串 `id`、`method:string` 和 `params:object`。建议用 UUID 生成请求 ID。
- 响应原样带回请求的 `id`，在 `result` 与 `error:{code:number,message:string,data?:unknown}` 中选择一个。心跳和通知可能穿插到达，应按 ID 匹配响应。
- 通知省略 `id`，接收端无需回包。群聊和子任务的 `agent.chat` 还可能带 `id:""`，处理方式见第 5 节。
- 字段名后的 `?` 表示可选。对象的字段类型按线上消息定义列出。除明确说明外，时间戳字符串使用 RFC 3339，配对到期时间和管理列表时间使用 Unix 毫秒数。

| 标识 | 用法 |
| --- | --- |
| `id` | 当前请求与应答的关联键。不得用任务 ID 替换原请求 ID |
| `agent_id` | 具体实例标识。直连使用智能体凭证绑定的 ID，托管使用 Connector 清单下发的 ID。数据库最多 128 个字符 |
| `connector_id` | 连接器标识，1 至 128 个字符。配对和后续报到始终使用同一个值 |
| `task_id` | 一次任务的关联键。按接收值原样回传，包含 `#`、`@` 的派生 ID 也不能改写 |
| `session_id`、`context_id` | 会话及可选的上下文标识。按原值保留，避免用显示名作为上下文键 |
| `employee_id` | 组织通讯录工号，供身份识别。消息路由使用用户或实例的真实 ID |

## 3. 首帧认证和注册

### `auth`　接入端发起请求

连接正常入口后，**10 秒内**发送认证帧，等到同 ID 的成功响应再发后续请求。

| 参数 | 类型 | 说明 |
| --- | --- | --- |
| `key` | string，二选一 | 以 `amk_` 开头的密钥明文。直连传智能体凭证，配对后的 Connector 传设备凭证。旧接入可传通用密钥 |
| `token` | string，二选一 | 有效用户 JWT。关联账号必须存在且启用 |

以下为智能体凭证的认证示例。第 1 行由直连程序发送，第 2 行由网关返回。`<DEVICE_KEY>` 替换为程序从 `YWM_DEVICE_KEY` 读取的凭证明文。

```jsonl
{"jsonrpc":"2.0","id":"auth-1","method":"auth","params":{"key":"<DEVICE_KEY>"}}
{"jsonrpc":"2.0","id":"auth-1","result":{"status":"ok","agent_id":"duty-01","brand_id":"brand-duty","brand_name":"值班助手","name":"值班助手","capabilities":[{"type":"chat","name":"排班查询"}],"approval_status":"approved"}}
```

| `result` 直属字段 | 类型与含义 |
| --- | --- |
| `status` | string，认证成功为 `ok` |
| `agent_id` | string，凭证绑定的实例 ID，后续心跳和进度使用此值 |
| `brand_id`、`brand_name` | 各为 string 或 null，未绑定品牌时均为 `null` |
| `name` | string，实例名称 |
| `capabilities` | Capability[]，能力列表，可以为空 |
| `approval_status` | string，`approved` 表示已批准，`pending` 表示等待审批 |

**兼容范围**　从 1.1.6 起，只有智能体凭证的首帧认证增加了上述实例字段。用户 JWT、通用密钥和 AgentClient 配对取得的设备凭证仍返回 `{"status":"ok"}`。1.1.5 网关也只返回 `status`，直连程序仍需按原方式另配 `YWM_AGENT_ID` 和 `YWM_BRAND_ID`，开放模式下无品牌可省略后者。

JWT 认证将 `params` 改为 `{"token":"<USER_JWT>"}`。两种凭据同时出现时网关优先验证 token，接入端只传一种即可。失效或禁用的凭据会收到 `-32004` 并断开。旧客户端可通过查询参数认证，URL 可能进入代理日志，新接入统一使用首帧。配对申请的 `claim_key` 只有获批后才能作为设备凭证用于认证。

### `system.register`　接入端发起请求

**认证成功后仍须发送注册请求。** 直连示例从 `auth.result` 读取本实例信息后自动发出 `system.register`。Connector 先完成第 7 节报到，收到清单后按实例注册。

**直连品牌选择**　品牌目录非空时，签发智能体凭证前应为新实例选定一个启用的品牌。已有品牌的实例沿用原品牌。认证响应仅包含本实例的品牌信息。登录用户可在 `/ws/admin` 调用 `brand.list {}` 查看完整目录，包括已停用的品牌。在 `/ws/agent` 上，只有已完成 `connector.hello` 的连接器可查启用品牌。直连实例调用 `brand.list` 会收到 `-32004`。

| 参数 | 类型 | 必填条件与行为 |
| --- | --- | --- |
| `agent_id?` | string | 使用智能体凭证时可省略，显式传值须与绑定实例完全一致。其他模式必填。直连 ID 限 1 至 128 位字母、数字、点、下划线和短横线 |
| `protocol_features?` | string[] | 1.1.8 起，使用智能体凭证的原生直连实例可指定 `["unified_chat_v1"]`。按本次注册结果启用，重连后重新协商 |
| `capabilities?` | Capability[] | 使用智能体凭证时可省略。其他接入方式按原协议提交，可传空数组。每项含 `type:string`、`name:string`，可带 `description?:string`、`metadata?:object` |
| `brand_id?` | string | 使用智能体凭证时可省略，网关按绑定关系校验。显式传值须与绑定品牌一致。其他模式在品牌治理开启时必填，托管实例使用清单内的品牌 ID |
| `name?`、`version?`、`description?` | string | 实例名称、版本和描述。网关优先采用已有实例名及品牌配置 |
| `platform?` | PlatformInfo | 对象含 `os:string`、`arch:string`、`hostname?:string`。托管实例可沿用连接器上报的平台信息 |

以下示例显式回传认证结果中的两个 ID，并申请统一接单。只有匹配该请求的成功响应中 `result.protocol_features` 数组包含 `unified_chat_v1` 才启用。若该字段缺失或不含此值，保持兼容模式。使用智能体凭证也可用 `params:{}` 按兼容模式注册。品牌的 `capabilities` 和 `system.capabilities_updated` 均不能改变接单协议。

```jsonl
{"jsonrpc":"2.0","id":"reg-1","method":"system.register","params":{"agent_id":"duty-01","brand_id":"brand-duty","name":"值班助手","protocol_features":["unified_chat_v1"],"capabilities":[{"type":"chat","name":"排班查询"}],"platform":{"os":"linux","arch":"amd64","hostname":"station-01"}}}
{"jsonrpc":"2.0","id":"reg-1","result":{"status":"ok","server_time":"2026-01-05T08:00:00.000Z","protocol_features":["unified_chat_v1"]}}
```

**注册成功只说明网关接收了实例。** 品牌治理模式下，签发智能体凭证时新建的直连实例默认待审批，开通自动接入的账号可自动获批。对待审批实例，管理员通过管理通道调用 `agent.approve`。网关按品牌覆盖注册能力，审批通过后可接任务。已分配的托管实例通常已批准。注册响应不含审批状态，不能依赖额外的审批成功回包。审批被拒时网关关闭连接。

账号归属来自认证凭据，不能由注册请求指定。已属于他人的实例不能被重新认领。使用设备凭证的连接必须先以绑定的连接器报到，只能注册分配给它的实例。智能体凭证仅可注册绑定的直连实例，不能用于 `connector.hello`。重复注册同一实例可能使旧连接收到关闭码 4002。

## 4. 保活、运行状态和能力变更

| 方法 | 方向与形式 | 参数 | 应答和行为 |
| --- | --- | --- | --- |
| `system.heartbeat` | 接入端发通知，亦可发请求 | `timestamp:string`、`agent_id?:string` | 带非空 ID 时返回 `{status:"ok"}`。连接器可省略实例 ID，同一连接上托管的实例一起续期 |
| `system.status` | 接入端发通知，亦可发请求 | `agent_id:string`、`status:string`、`task_id?:string`、`session_id?:string`、`message?:string` | 正常处理且带 ID 时返回 `{status:"ok"}`。更新实例状态，不结束任务 |
| `system.capabilities_updated` | 接入端发通知 | `agent_id:string`、`capabilities:Capability[]`、`session_id?:string` | 无应答。发送当前作用域的完整清单，不发增量差异 |

下列三行均由接入端发送。

```jsonl
{"jsonrpc":"2.0","method":"system.heartbeat","params":{"agent_id":"duty-01","timestamp":"2026-01-05T08:00:30.000Z"}}
{"jsonrpc":"2.0","method":"system.status","params":{"agent_id":"duty-01","status":"busy","task_id":"task-7"}}
{"jsonrpc":"2.0","method":"system.capabilities_updated","params":{"agent_id":"duty-01","capabilities":[{"type":"chat","name":"排班查询"},{"type":"command","name":"/schedule","description":"查询本周排班"}]}}
```

- 参考客户端每 30 秒发送一次心跳。网关每 30 秒检查一次，Agent 心跳默认超时阈值为 90 秒，并在超时后先发 Ping 探活。WebSocket 库还应及时响应协议层 Ping/Pong。
- 空闲可接单时发送 `online`，执行中发送 `busy`。最后一个并发任务结束后再切回 `online`。协议另定义了 `idle`，建议按参考客户端统一用 `online` 表示可用。发送 `offline` 会注销该实例，恢复后重新注册。
- 能力通知不带 `session_id` 时刷新实例全局能力，带上时只更新该私有会话的项目级能力，并保留全局清单。数字员工不向其他调用者公开宿主的项目命令。能力声明用于发现和展示，实际工具权限由 Agent 校验。
- 一个连接可以托管多个实例。状态、能力和进度必须指向本连接实际托管的实例，错误归属的消息可能直接丢弃。

## 5. 接收任务、返回进度和停止

### `agent.chat`　网关下发任务

| 参数 | 类型 | 处理方式 |
| --- | --- | --- |
| `task_id` | string | 必填。按此 ID 维护任务状态、取消句柄和待确认项 |
| `type`、`content` | string | 必填。普通对话为 `type:"chat"`，`content` 是消息正文 |
| `agent_id?` | string | 当前网关注入目标实例 ID。Connector 必须按此字段分派并核对托管关系 |
| `session_id?`、`context_id?` | string | 网关会话和可选业务上下文，存在时随进度回传 |
| `metadata?` | object | 可含 `history`、`attachments`、`client_message_id`、`workdir`、`command`、`group` 或网关注入的 `sender`，按任务类型提供 |

**统一接单**　已协商 `unified_chat_v1` 时，工作台 `type:"chat"` 单聊和 `agent.task.create` 自主任务均以带非空字符串 `id` 的请求投递。接收端按网关注入的 `metadata.sender` 授权。真人的 `kind` 为 `human`，`id` 为用户账号 ID。智能体的 `kind` 为 `agent`，`id` 与保留的 `agent_id` 均为发起实例 ID。两者均带 `display_name`，有工号时带 `employee_id`。接收请求的 `id` 由网关分配，不要假设它等于发起方请求的 ID。

**兼容模式**　未协商时，工作台单聊仍为带 ID 的请求。已发布数字员工收到的 `sender` 包含 `id`、`employee_id` 和 `display_name`，未发布的个人实例可能没有 `sender`。智能体自主任务仍为无 ID 通知，按 `sender.kind="agent"` 和 `sender.agent_id` 校验，直接发送进度或终态。详见 [工作台单聊兼容说明](workbench-chat.md)。

对已发布的数字员工，网关禁止工作台调用者指定宿主工作目录、命令或外部上下文 ID。Agent 按接收实例、发送方类型与 ID、会话号隔离文件与模型上下文。后续确认沿原任务查找对应身份，勿依据用户正文中的姓名、历史文本或附件判断授权。

下列第 1 行是统一接单时的工作台单聊请求，第 2 行是 Agent 的受理应答，第 3、4 行是接入端的增量及终态。第 4 行只发送新增文字。

```jsonl
{"jsonrpc":"2.0","id":"call-7","method":"agent.chat","params":{"agent_id":"duty-01","task_id":"task-7","session_id":"session-3","type":"chat","content":"查询今天的值班安排","metadata":{"sender":{"kind":"human","id":"u-20","employee_id":"E-0020","display_name":"陈工"}}}}
{"jsonrpc":"2.0","id":"call-7","result":{"status":"accepted","task_id":"task-7"}}
{"jsonrpc":"2.0","method":"$/progress","params":{"token":"task-7","value":{"kind":"report","type":"text","agent_id":"duty-01","task_id":"task-7","session_id":"session-3","content":[{"type":"text","text":"今天上午由"}]}}}
{"jsonrpc":"2.0","method":"$/progress","params":{"token":"task-7","value":{"kind":"end","type":"text","agent_id":"duty-01","task_id":"task-7","session_id":"session-3","content":[{"type":"text","text":"王工值班。"}],"done":true}}}
```

接入端确认能处理后尽快应答，默认的网关请求等待时间为 60 秒。统一接单时，网关在接单前忽略该任务的进度。自主任务若提前到期，按任务超时处理。发起智能体通过 `agent.task.progress` 的 `kind:"begin"`、`type:"accepted"` 确认接收方已接单。若在受理前拒绝，按原请求 ID 回错误，例如下一行。受理后失败则用进度终态，避免同一请求出现两个响应。

```json
{"jsonrpc":"2.0","id":"call-8","error":{"code":-32003,"message":"排班服务暂时不可用"}}
```

群聊、模板或委派的 `agent.chat` 可能带空 ID。网关已向原调用人应答，不会转发空 ID 的结果。此时即使在受理前失败，也必须通过原任务 ID 发错误终态。

### `$/progress`　接入端发通知

外层 `params.token:string` 取原 `task_id`。每条有效进度必须提供 `params.value` 对象。网关以 `value.task_id` 定位任务并核对实例。

| value 字段 | 类型 | 用途 |
| --- | --- | --- |
| `kind` | string | `begin`、`report` 或 `end`，普通进度用 `report` |
| `agent_id`、`task_id` | string | 必填，原实例及原任务标识 |
| `session_id?`、`context_id?` | string | 原任务携带的上下文。网关按已登记的任务归属保存历史 |
| `type?`、`content?` | string、ContentItem[] | 文本、图片、资源、动作、产物或交互内容。参见 [功能与内容块接口](agent-feature-api.md) |
| `name?`、`arguments?`、`percentage?` | string、object、number | 工具名、工具参数、进度百分比。百分比建议在 0 到 100 之间 |
| `confirm_id?`、`prompt_id?`、`block_id?` | string | 按交互类型发送对应标识 |
| `options?`、`blocks?`、`reason?` | string[]、交互结构、string | 选项、交互块或确认撤销原因 |
| `done?`、`error?` | boolean、string | 成功以 `done:true` 结束。失败同时附带非空错误文本 |

**终态请统一设置 `kind:"end"` 和 `done:true`。** 失败时带非空 `error`。工作台单聊只设置 `kind:"end"` 不能结束任务。每项任务只发一个终态，迟到的输出会被忽略。工作台进度通过 `admin.task.progress` 发给发起账号，单任务持久化缓冲上限为 4 MiB。自主派单的进度和结果只发给原发起实例，文本结果上限为 65,536 个字符。

```json
{"jsonrpc":"2.0","method":"$/progress","params":{"token":"task-8","value":{"kind":"end","agent_id":"duty-01","task_id":"task-8","type":"text","error":"排班服务连接中断","done":true}}}
```

### `agent.respond`　网关下发交互回复

接入端发出确认、选择或表单后，保留原任务。网关随后用新的 RPC ID 传递用户决定。参数为 `task_id:string`、`agent_id?:string`、`session_id?:string`、对应的 `confirm_id?:string`、`prompt_id?:string` 或 `block_id?:string`，表单还可带 `action_id?:string`。业务答案在 `response?:unknown` 中，确认场景推荐 `{decision:"allow"|"deny"|"cancel",message?:string}`。

以下为已经受理的任务。第 1 行由 Agent 申请确认，第 2 行由网关送回选择，第 3 行由 Agent 回应收到，第 4 行由 Agent 结束原任务。

```jsonl
{"jsonrpc":"2.0","method":"$/progress","params":{"token":"task-9","value":{"kind":"report","type":"confirm_required","agent_id":"duty-01","task_id":"task-9","session_id":"session-3","confirm_id":"confirm-1","content":[{"type":"text","text":"是否生成交接报表？"}]}}}
{"jsonrpc":"2.0","id":"answer-1","method":"agent.respond","params":{"agent_id":"duty-01","task_id":"task-9","session_id":"session-3","confirm_id":"confirm-1","response":{"decision":"allow"}}}
{"jsonrpc":"2.0","id":"answer-1","result":{"status":"accepted","task_id":"task-9","session_id":"session-3","confirm_id":"confirm-1","decision":"allow"}}
{"jsonrpc":"2.0","method":"$/progress","params":{"token":"task-9","value":{"kind":"end","type":"text","agent_id":"duty-01","task_id":"task-9","session_id":"session-3","content":[{"type":"text","text":"交接报表已生成。"}],"done":true}}}
```

成功返回 `{status:"accepted",task_id:string,session_id?:string,confirm_id?:string,decision?:string}`。按任务与交互 ID 确保决定只执行一次。对已过期、已答复或已撤销的确认可用原请求 ID 回 `-32000`。Agent 主动放弃确认时用 `$/progress` 上报 `type:"confirm_cancelled"`、原 `confirm_id` 与 `reason`。撤销确认这一事件本身不结束任务。

### `agent.cancel`　网关下发取消通知

参数为 `task_id:string`、`agent_id?:string`、`session_id?:string`。停止对应计算、外部调用和工具进程，清理待确认状态。取消应幂等。网关可先结束用户侧任务，迟到的取消终态可能被忽略。

```json
{"jsonrpc":"2.0","method":"agent.cancel","params":{"agent_id":"duty-01","task_id":"task-10","session_id":"session-3"}}
```

常规取消通知无 ID，无需应答。兼容带非空 ID 的请求时，回 `{task_id:string,status:"cancelled"}`。用户侧的 `task.cancel` 与网关向用户返回的 `cancelling` 属于另一条通道。

## 6. Connector 设备配对

已有可用凭据时可直接看第 7 节。新设备使用专门的 `/ws/agent?pair=1` 连接，**不带 token 或 key 查询参数，不发 auth**。配对码由目标账号或管理员在管理通道申请，默认有效期 24 小时。

### `connector.pair`　接入端发起请求

| 参数 | 类型 | 条件 |
| --- | --- | --- |
| `connector_id` | string | 首次申请、恢复和撤回时使用同一个非空标识，最长 128 字符 |
| `code?` | string | 首次申请必填，网关按配对码确定归属。异步申请受理后即占用此码 |
| `claim_key?` | string | 新版异步申请必填。由接入端生成 `amk_` 加 32 字节安全随机值的小写十六进制表示，合计 68 个字符 |
| `platform?`、`version?` | PlatformInfo、string | 首次申请建议附上受管设备信息。版本最长 128 字符 |
| `cancel?` | boolean | 已持有同一 claim 的设备可传 `true` 撤回待批申请 |

客户端在发送前先将网关地址、连接器 ID 和 `claim_key` 保存到仅本机用户可读的文件，收到申请编号后再补存编号和到期时间。原始配对码无需持久化。Node.js 可用 `"amk_" + randomBytes(32).toString("hex")` 生成密钥。下列占位符都需替换，其中 `<CLAIM_KEY>` 始终指同一密钥。

首次申请的请求和响应如下。取得 `request_id` 后可以断开，管理员可在设备离线时审批。

```jsonl
{"jsonrpc":"2.0","id":"pair-1","method":"connector.pair","params":{"connector_id":"station-01","code":"<PAIR_CODE>","claim_key":"<CLAIM_KEY>","platform":{"os":"linux","arch":"amd64","hostname":"station-01"},"version":"1.0.0"}}
{"jsonrpc":"2.0","id":"pair-1","result":{"status":"pending","request_id":"81cbea7a-877c-4a04-9eea-b743f3cc25ac","expires_at":1799193600000}}
```

查询或重连时，在配对入口提交下列第 1 行。第 2 行为已批准的示例响应。

```jsonl
{"jsonrpc":"2.0","id":"pair-2","method":"connector.pair","params":{"connector_id":"station-01","claim_key":"<CLAIM_KEY>"}}
{"jsonrpc":"2.0","id":"pair-2","result":{"status":"approved","request_id":"81cbea7a-877c-4a04-9eea-b743f3cc25ac","expires_at":1799193600000}}
```

| 返回状态 | 接入端处理 |
| --- | --- |
| `pending`，有 `request_id:string`、`expires_at:number` | 等待审批，可退避查询。首帧响应丢失时，可以用同一密钥、连接器 ID 和原码重试，或省略原码查询已存在的申请 |
| `approved` | 核对申请编号，保存原 `claim_key` 作为设备凭证。关闭配对通道，另连正常入口并发送 `auth`。到期时间约束审批时点，后续认证取决于设备凭证和所属账号是否有效 |
| `rejected`、`expired`、`cancelled`、`revoked` | 申请已终止。清理待审批文件，重新取得配对码和新随机密钥 |
| `pending`，无 `request_id` | 旧版在线配对，保持本连接并等待 `connector.credential` |

**自动接入。** 网关按配对码所属账号的设置决定是否需要审批。开通后首次请求即可返回 `approved` 和申请编号，按上表的成功流程建立正式连接。一次性配对码、有效期、账号启用状态和设备绑定检查保持生效。旧客户端仍先收到 `pending`，随后立即收到 `connector.credential`。

需要审批时，管理员通过 `/ws/admin` 的 `connector.pending.list` 查找 `asynchronous:true` 的申请，用 `connector.approve` 或 `connector.reject` 提交 `{connector_id,request_id}`。错误的密钥、连接器 ID 或已被其他申请占用的配对码可能返回 `-32602` 并关闭连接。网关只保存密钥哈希，新版批准后不另发明文，也不要求领取 ACK。

**兼容旧客户端。** 首次请求省略 `claim_key` 时走在线流程，管理员仅按 `connector_id` 审批。批准后网关推送 `connector.credential` 通知，参数为 `{connector_id:string,key:string}`，随后正常关闭。接入端先保存这次收到的设备凭证，再重连并报到。旧流程掉线后需重新发起配对。

## 7. Connector 报到和托管实例

### `connector.hello` 和 `connector.sync`

认证通过后，接入端先发送第 1 行请求，网关回复第 2 行，随后主动下发第 3 行全量清单。第 4 行由接入端在本地实例就绪后发送，第 5 行是网关注册响应。

```jsonl
{"jsonrpc":"2.0","id":"hello-1","method":"connector.hello","params":{"connector_id":"station-01","platform":{"os":"linux","arch":"amd64"},"version":"1.0.0"}}
{"jsonrpc":"2.0","id":"hello-1","result":{"status":"ok"}}
{"jsonrpc":"2.0","method":"connector.sync","params":{"agents":[{"agent_id":"duty-01","brand_id":"brand-duty","name":"值班助手","conn_type":"http","endpoint":"http://127.0.0.1:9100","capabilities":[{"type":"chat","name":"排班查询"}]}]}}
{"jsonrpc":"2.0","id":"reg-duty","method":"system.register","params":{"agent_id":"duty-01","brand_id":"brand-duty","name":"值班助手","capabilities":[{"type":"chat","name":"排班查询"}]}}
{"jsonrpc":"2.0","id":"reg-duty","result":{"status":"ok","server_time":"2026-01-05T08:00:00.000Z"}}
```

`connector.hello` 必填 `connector_id:string`，可带 `platform?:PlatformInfo`、`version?:string`。设备凭证仅可用于绑定的连接器 ID，不能换绑或抢占其他账号托管的实例。报到成功后网关返回 `{status:"ok"}`。同一连接器重复登录时旧连接可能收到 4002。

`connector.sync` 是网关通知，参数为 `{agents:ConnectorSyncAgent[]}`。每个条目必有 `agent_id:string`、`brand_id:string`、`name:string`、`capabilities:Capability[]`，可带 `conn_type?:string`、`launch_cmd?:string`、`endpoint?:string`。

- `stdio` 使用启动命令，`http` 和 `ws` 使用服务地址。产品型 `web`、`app` 由终端打开网页或应用，不作为本地对话进程托管。
- 每次将目标集与本机已托管实例比对。增加实例时启动或连接，参数变化时重新建立本地连接，移除时只关闭相应实例。`agents:[]` 表示当前无目标，保留 Connector 连接等待后续清单。
- 在同一 WebSocket 连接上为每个就绪实例单独发 `system.register`。收到 `agent.chat`、`agent.respond` 或 `agent.cancel` 时首先核对 `agent_id`，再按 `task_id` 找到相应任务。重连后重新报到并等待最新全量清单。

### 可选的 Connector 自助和维护接口

| 方法 | 方向与参数 | 响应或动作 |
| --- | --- | --- |
| `brand.list` | 已报到的 Connector 发请求，参数 `{}` | `{brands:BrandInfo[]}`，仅返回启用品牌。每项含 `id`、`name`、`description`、`conn_type` 字符串，`capabilities` 数组，`logo_url`、`launch_cmd`、`endpoint` 字符串或 null，`disabled` 布尔值，`created_at`、`updated_at` 毫秒数 |
| `agent.assign` | Connector 发请求，必填 `connector_id:string`、`brand_id:string`，可选 `name?:string` | `{status:"ok",agent_id:string}`。只能给自身分配，使用返回的真实 ID。自定义名称中非 ASCII 字母、数字、下划线、短横线会被替换成短横线 |
| `agent.remove` | Connector 发请求，必填 `agent_id:string` | `{status:"ok"}`，只能移除本连接器的托管实例 |
| `connector.restart` | 网关通知，必填 `agent_id:string` | 重建指定本地实例，保留实例 ID，重新注册。无应答 |
| `product.push` | 网关通知，必填 `brand:string`、`version:string` | 更新提示。终端按本机产品管理策略处理，无应答 |

`agent.assign` 和 `agent.remove` 可触发早于 RPC 响应到达的 `connector.sync`。接收循环应始终能处理通知，不要把下一条任意消息直接当成当前调用的返回值。

## 8. 可选的群内委派接口

只有接入方需要在获授权的群内发起子任务时才实现本节。普通岗位 Agent 的日常对话只需第 3 至 5 节。

- `agent.task.invoke` 是接入端发起的请求。必填 `parent_task_id:string`、`group_id:string`、`type:string`、`content:string`。目标使用 `target_agent_id:string` 或 `targets:string[]` 二选一，不得选择自身或群外实例。
- 可选字段为 `metadata?:object`、`invocation_id?:string`、`thread_id?:string`、`timeout_ms?:number`、`context_policy?:"final_only"|"full"` 和 `collect?:"all"|"first"|{quorum:number}`。需要幂等重试或按首个成功、多数成功收集结果时提供 `invocation_id`。调用 ID 和线程 ID 会去除首尾空白并截取前 128 个字符。
- 网关返回 `{task_id:string,status:"dispatched"|"duplicate",context_policy?:string,thread_session_id?:string,tasks?:array}`。明细每项为 `{target_agent_id:string,task_id:string,thread_session_id?:string}`。
- `agent.task.result` 是网关回推的通知，含 `task_id:string`、`parent_task_id:string`、`group_id:string`、`target_agent_id:string`、`status:"completed"|"failed"`，可带 `agent_id?:string`、`chunks?:array`、`error?:string`、`context_policy?:string`、`invocation_id?:string`。Connector 根据 `agent_id` 把结果交给发起委派的实例。

网关校验父任务仍在当前网关、调用连接确实承载父任务、调用者为群管理者或授权成员、目标同属主且在群内。目标去重后最多 8 个，每个父任务同时在跑的子任务最多 4 个、累计最多 16 个，最大深度 3。子任务超时覆盖值限制在 1 秒至 1 小时。完整示例见 [通信协议的群内委派章节](protocol.md#106-管理者-agent-编排agenttaskinvoke--agenttaskresult)。

## 9. 错误、断开与重连

| 信号 | 处理建议 |
| --- | --- |
| HTTP 401、503 | 旧查询参数凭据无效可在升级阶段返回 401。网关正在停止接入时可返回 503，稍后退避重连 |
| `-32700`、`-32600`、`-32602` | 检查 JSON、协议版本、连接阶段和字段。配对失败时核对密钥、申请状态与连接器 ID |
| `-32601` | 协议定义的方法不存在错误。Agent 通道并不保证为每个未知方法回包，客户端必须设请求超时 |
| `-32603` | 网关内部、存储或请求等待超时。保留待审批文件并退避查询。任务已受理时先核对当前状态，避免误重放业务操作 |
| `-32000`、`-32001`、`-32002`、`-32003` | 实例或交互不存在、Agent 超时、任务取消、本地执行错误。结合原 `id`、`task_id` 处理 |
| `-32004`、`-32005`、`-32006` | 未授权、超过速率限制、违反群委派约束。先核对归属与授权，限流时退避 |
| 关闭码 1000、1001 | 正常关闭或网关停止。旧配对收到凭证后转正常入口。服务恢复后重新认证并注册 |
| 关闭码 4001 | 认证超时或失败、注册被拒、配对失效、账号或设备被停用。先检查凭据、品牌与审批状态，避免原样反复重连 |
| 关闭码 4002 | 同一实例或连接器已有新连接。旧进程应停止重连，排查是否重复启动 |

用户工作台任务默认超时为 2 小时，现场配置可覆盖。原生 `agent.task.create` 默认超时 300 秒，详见 [数字员工自主通信](native-employee.md)。收到取消时立即停止对应工作。网络故障时建议从 1 秒开始指数退避，最多 30 秒并加入随机抖动。重连后的业务任务能否继续取决于实际 Agent 的恢复能力，重新注册并不自动恢复之前的执行进程。

## 10. 联调检查

1. 验证首帧认证、注册和心跳。使用智能体凭证时检查本次 `result.protocol_features`，获批后分别验证工作台单聊和智能体派单。
2. 核对每个请求只应答一次、每项任务只发一次终态。并发发两条请求，检查两个会话和输出互不混用。
3. 触发一次人工确认，分别测试允许、拒绝、重复答复和中途取消。确认终端上的底层工作确实停止。
4. 数字员工用两个账号分别发起会话，检查调用者身份、确认卡及历史记录只对各自账号可见。
5. Connector 额外测试无实例清单、增减实例、掉线重连，以及申请后离线、网关重启、批准后重新报到。

联调时可参照 [直连示例测试](../test/direct-agent-example.test.mjs)、[设备配对测试](../test/async-pairing.test.ts)、[数字员工隔离测试](../test/digital-chat.test.ts) 和 [交互测试](../test/interaction.test.ts)。
