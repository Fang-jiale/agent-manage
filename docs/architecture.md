# 架构设计

## 1. 设计目标

YwMatrix 让员工从手机和电脑访问已有的 Agent 能力。接入可选 [Agent 直连或 AgentClient 托管](agent-access.md)。

- 用户通过浏览器即可查看在线 Agent 并与其对话
- 个人智能体仅本人可用。管理员可将组织专用实例发布为岗位数字员工，供全员独立对话
- Agent 运行在员工内网终端，不需要暴露公网端口
- 支持跨平台终端（Windows、Linux、麒麟桌面）
- 实时双向通信，支持流式返回

## 2. 总体架构

### 数字员工自主通信

数字员工的岗位、显示形象和工号来自现有实例和组织档案。为直连实例签发智能体凭证后，已批准的实例可以用同一条 WebSocket 接收和发起调用。网关校验实例身份和通信范围，不为 Agent 创建虚拟用户或用户 JWT。

- 控制台「接入凭证」（`/admin#keys`）按绑定对象区分用途。智能体凭证绑定单个直连实例，设备凭证由 AgentClient 配对获得并绑定连接器。旧版未绑定的密钥标为「通用密钥（兼容）」。内部实例标识与凭证分离，轮换智能体凭证保留原身份，删除实例后重新使用同名 ID 不继承旧记录。
- 路由层沿用网关和可选的 Redis 注册表。普通消息按实例收件，独立任务用 `agent.chat` 和 `$/progress` 投递及回传。收件箱和回执使用同一个 MySQL 库，独立于真人会话和群编排。
- 业务层由各岗位 Agent 自行实现定时触发、判断、工具操作、追问和汇总。不同实例之间没有预设的上下级关系。分组授权委派继续使用原协议。

接口与可运行示例见 [数字员工自主通信接入指南](native-employee.md)。

### 用户工作台与终端接入

浏览器使用同一个账号访问通讯录、真人私聊和智能体会话。真人私聊由网关直接保存和通知双方。智能体会话按实例 ID 路由，进度和历史按发起账号隔离。

支持网关协议的 Agent 可主动连接 `/ws/agent` 完成首帧认证、注册和心跳，直接接收任务。下图展示另一种常见部署，由 AgentClient 托管多个已有的终端程序。

```text
┌─────────────────────────────────────────────────────────────────┐
│                          用户浏览器                              │
│                      http://gateway.internal:8080               │
└───────────────────────────┬─────────────────────────────────────┘
                            │ WebSocket
                            │ /ws/admin
┌───────────────────────────▼─────────────────────────────────────┐
│                          统一网关 (gateway)                      │
│  - 维护 AgentClient 连接注册表                                   │
│  - 维护用户页面连接                                              │
│  - 按 agent_id 路由消息                                          │
│  - 提供静态管理页面                                              │
└───────────────────────────┬─────────────────────────────────────┘
                            │ WebSocket
                            │ /ws/agent
        ┌───────────────────┼───────────────────┐
        │                   │                   │
┌───────▼──────┐    ┌───────▼──────┐    ┌───────▼──────┐
│  员工终端 A   │    │  员工终端 B   │    │  员工终端 C   │
│ AgentClient  │    │ AgentClient  │    │ AgentClient  │
│   (client)   │    │   (client)   │    │   (client)   │
│              │    │              │    │              │
│  HTTPAdapter │    │  StdioAdapter│    │  HTTPAdapter │
│     or       │    │     or       │    │     or       │
│  StdioAdapter│    │  HTTPAdapter │    │  StdioAdapter│
└───────┬──────┘    └───────┬──────┘    └───────┬──────┘
        │                   │                   │
        │ HTTP + SSE        │ stdin/stdout      │ HTTP + SSE
        │ /capabilities     │ JSON lines        │ /capabilities
        │ /tasks            │                   │ /tasks
┌───────▼──────┐    ┌───────▼──────┐    ┌───────▼──────┐
│ 本地 Coding  │    │  本地 Office │    │  本地 Oncall │
│    Agent     │    │    Agent     │    │    Agent     │
│ （已有产品）  │    │ （命令行）   │    │ （已有产品）  │
└──────────────┘    └──────────────┘    └──────────────┘
```

## 3. 核心组件职责

### 3.1 Gateway（网关）

网关是系统的控制中心，通常部署在内网服务器上。

职责：
- 接收用户页面的 WebSocket 连接，认证并识别用户身份
- 接收终端 AgentClient 的 WebSocket 连接，绑定 Agent 到所属用户
- 维护 Agent 在线列表和能力清单
- 按用户权限过滤 Agent 列表
- 根据 `agent_id` 把用户消息路由到对应终端，并校验操作权限
- 把 Agent 的流式响应转发给任务发起账号的在线页面
- 提供静态管理页面 `static/index.html`

### 3.2 AgentClient（终端客户端）

AgentClient 是终端上的常驻程序，负责设备接入、进程托管和本地协议适配。一个连接器可以承载多个 Agent 实例。

职责：
- 主动连接网关（只开 outbound，不监听外部端口）
- 配对获批后使用设备凭证认证，按网关下发的实例清单同步本机服务
- 通过适配器上报本地 Agent 能力列表和所属用户
- 接收网关转发的用户指令
- 把指令转发给本地 Agent（HTTP、stdio 或 WebSocket）
- 把本地 Agent 的流式响应回传给网关
- 维持心跳，断线自动重连

AgentClient 内置适配器：
- **WSAdapter** 连接本地 WebSocket 服务，每帧承载一条 JSON-RPC 消息
- **HTTPAdapter**：与本地 Agent 通过 HTTP + SSE 通信
- **StdioAdapter**：把本地 Agent 作为子进程启动，通过 stdin/stdout JSON lines 通信

### 3.3 本地 Agent

本地 Agent 是实际干活的程序，部署在员工终端上，与 AgentClient 同机运行。它**不感知网关协议**，只按约定格式与 AgentClient 交互。

本地 Agent 可以是：
- 一个已有产品（如 Claude Code 类代码 Agent）
- 一个 Python/FastAPI HTTP 服务
- 一个命令行交互式程序（stdio）
- 任何能提供约定输入输出接口的程序

AgentClient 的适配器层把不同形态的本地 Agent 统一成同一套网关协议。

## 4. 通信机制

### 4.1 三层通信链路

| 链路 | 协议 | 方向 | 用途 |
|------|------|------|------|
| 浏览器 ↔ 网关 | WebSocket | 双向 | 用户发指令、接收流式结果 |
| 网关 ↔ 直连 Agent | WebSocket | 双向 | 认证、注册、心跳、任务与进度 |
| 网关 ↔ AgentClient | WebSocket | 双向 | 指令下发、结果上传 |
| AgentClient ↔ 本地 Agent | stdio 或 WebSocket | 双向 | 生命周期协商、任务与分块 |
| AgentClient ↔ 本地 Agent | HTTP + SSE | 请求/流式响应 | 调用本地能力 |

### 4.2 为什么用 WebSocket

- **全双工**：用户发送指令后，Agent 可以实时推送进度和结果
- **有状态连接**：网关知道哪个 Agent 在线、掉线
- **浏览器原生支持**：管理页面直接用浏览器 WebSocket API

### 4.3 为什么 AgentClient 要主动连网关

员工终端通常处于内网、NAT 或防火墙后，无法被外部直接访问。让 AgentClient **主动 outbound 连接网关**：

- 不需要在员工电脑上开端口
- 不受 DHCP、换网、VPN 影响
- 网关只需要一个固定内网地址
- 本地 Agent 不需要具备网络连接能力

### 4.4 为什么 AgentClient 要加适配器层

不同本地 Agent 形态各异：有的是 HTTP 服务，有的是命令行程序，有的甚至有自己的 GUI。让 AgentClient 承担适配器角色：

- 本地程序须实现对应接口。已有厂商 API 可在外部增加适配程序，由它转换参数、流式结果和取消操作
- **统一远程协议**：网关和页面只认一种消息格式
- **灵活扩展**：新增一种本地 Agent，只需新增一个适配器
- **安全隔离**：AgentClient 可以做本地确认、命令白名单，网关不直接访问 Agent

### 4.5 本地 Agent 通信方式

连接器模式支持三种本地通信方式。

| 方式 | 适用场景 | 优点 | 缺点 |
|------|---------|------|------|
| HTTP + SSE | 本地 Agent 是 HTTP 服务 | 跨平台、语言无关、调试方便 | 多一个本地端口 |
| stdin/stdout JSON lines | 本地 Agent 是命令行程序 | 无需端口、启动即连 | 日志须写到标准错误 |
| WebSocket | 已有本地 WS 服务 | 双向消息 | 必须实现本地初始化和任务协议 |

连接器按品牌的 `conn_type` 选择适配器。旧版单实例 CLI 的 `-adapter` 仅接受 `http` 和 `stdio`。

## 5. 消息协议

所有 WebSocket 消息采用 **JSON-RPC 2.0** 格式，详见 [docs/protocol.md](protocol.md)。下面是简化示意。

### 5.1 Agent 注册

1.1.6 的直连 Agent 只需网关地址和智能体凭证。网关在 `auth.result` 中提供当前实例的 ID、品牌、名称、能力和审批状态。程序仍需发送 `system.register`，可以省略已绑定的实例 ID 和品牌 ID。连接器模式先发送 `connector.hello`，收到 `connector.sync` 后逐一注册实例。

```json
{
  "jsonrpc": "2.0",
  "id": "reg-1",
  "method": "system.register",
  "params": {
    "agent_id": "demo-mac",
    "capabilities": [
      {"type": "chat", "name": "coding", "description": "编码智能体"}
    ]
  }
}
```

网关收到后更新 Agent 列表，并按可见范围推送给用户页面：

```json
{
  "jsonrpc": "2.0",
  "method": "admin.agentList",
  "params": {
    "agents": [
      {"id": "demo-mac", "capabilities": [{"type": "chat", "name": "coding", "description": "编码智能体"}]}
    ]
  }
}
```

### 5.2 用户发送指令

用户在页面选择 Agent 并发送消息：

```json
{
  "jsonrpc": "2.0",
  "id": "req-1",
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

### 5.3 Agent 流式响应

AgentClient 把本地 Agent 的流式输出转换为 `$/progress` 通知，每行对应一帧。

```jsonl
{"jsonrpc":"2.0","method":"$/progress","params":{"token":"task-001","value":{"kind":"report","type":"text","agent_id":"demo-mac","task_id":"task-001","session_id":"session-001","content":[{"type":"text","text":"收到指令"}],"done":false}}}
{"jsonrpc":"2.0","method":"$/progress","params":{"token":"task-001","value":{"kind":"end","type":"text","agent_id":"demo-mac","task_id":"task-001","session_id":"session-001","content":[{"type":"text","text":"！"}],"done":true}}}
```

`params.token` 和 `value.task_id` 填同一任务 ID，`session_id` 标识所属会话。

### 5.4 本地 Agent HTTP 接口

AgentClient 向本地 Agent 发送 POST 请求：

```http
POST /tasks
Content-Type: application/json

{"task_id": "task-001", "session_id": "session-001", "type": "chat", "content": "帮我执行一个任务"}
```

本地 Agent 返回 SSE 流，每个 `data:` 行是一条 JSON-RPC 通知：

```http
HTTP/1.1 200 OK
Content-Type: text/event-stream
Connection: keep-alive

data: {"jsonrpc": "2.0", "method": "stream.chunk", "params": {"task_id": "task-001", "type": "text", "content": [{"type": "text", "text": "收到指令"}]}}

data: {"jsonrpc": "2.0", "method": "stream.chunk", "params": {"task_id": "task-001", "type": "text", "content": [{"type": "text", "text": "！"}], "done": true}}
```

## 6. 消息路由流程

以用户给 `demo-mac` 发送消息为例：

```text
1. 用户在浏览器输入消息
        │
        ▼
2. 浏览器通过 WebSocket 发送给网关
        │ {"jsonrpc":"2.0","id":"req-1","method":"task.create","params":{"agent_id":"demo-mac","session_id":"...","content":"..."}}
        ▼
3. 网关根据 agent_id 查找 demo-mac 的 WebSocket 连接
        │
        ▼
4. 网关把消息转发给 demo-mac 上的 AgentClient
        │ {"jsonrpc":"2.0","id":"req-1","method":"agent.chat","params":{...}}
        ▼
5. AgentClient 解析消息，转发给本地 Agent 的 /tasks 接口
        │ HTTP POST
        ▼
6. 本地 Agent 流式返回 SSE
        │
        ▼
7. AgentClient 把每个 SSE chunk 转成 `$/progress` 通知发回网关
        │
        ▼
8. 网关把响应转发给任务发起账号的在线页面
        │
        ▼
9. 浏览器实时显示流式结果
```

## 7. 连接生命周期

### 7.1 AgentClient 连接

```text
启动 ──► 连接网关 WebSocket ──► 发送 system.register ──► 网关广播 admin.agentList
                              │
                              ├── 心跳保活（system.heartbeat）
                              ├── 接收 agent.chat 指令
                              └── 断线后重连
```

### 7.2 用户页面连接

```text
打开页面 ──► 连接 /ws/admin ──► 收到 admin.agentList ──► 选择 Agent 对话
                              │
                              ├── 发送 task.create
                              └── 接收 admin.task.progress / $/progress 流
```

### 7.3 掉线处理

- AgentClient 断线：网关从注册表移除，广播新的 admin.agentList
- 用户页面断线：网关从用户列表移除，不再向该页面推送
- 消息不持久化：Demo 版本离线消息会丢失，生产环境需要加消息队列

## 8. 并发模型

### 8.1 网关

- Node.js 单线程事件循环，所有连接共享一个进程
- 每个连接通过 `ws` 的 `message` 事件驱动，写操作直接 `ws.send()`
- 注册表为普通 `Map`，无需加锁
- 心跳超时检查由 `setInterval` 周期执行

### 8.2 AgentClient

- 主循环读取网关消息，每个 `chat` 任务以 async 函数并发处理
- 本地 Agent 的 SSE 流以异步迭代读取，并发回网关
- 任务取消通过 `AbortController` 实现

## 9. 接入权限与生产配置

### 9.1 平台负责的权限检查

- AgentClient 只开 outbound，不监听外网
- 网关与 Client 之间通过 WebSocket 通信，可升级 WSS
- 网关按凭据确定实例归属，按数字员工发布状态校验调用权限，按发起账号隔离会话和任务确认
- 页面敏感操作二次确认

### 9.2 部署与接入方的职责

- 维护账号和接入凭证，及时吊销停用的连接器及直连实例所用的凭证
- 数字员工按服务端提供的发送人 ID、实例和会话隔离业务数据，按岗位授权工具
- **终端授权**：敏感操作前弹窗让员工确认
- 按组织要求审计敏感操作，日志中避免保存凭据和会话正文
- **TLS/WSS**：内网也建议启用 TLS
- **命令沙箱**：限制 Agent 可执行的命令和访问的文件范围
- **超时与熔断**：防止单个任务卡死或占用资源过久
- **适配器安全**：Stdio 适配器注意命令注入，HTTP 适配器注意 localhost 访问控制

## 10. 为什么这样设计

| 设计选择 | 优点 | 代价 |
|---------|------|------|
| AgentClient 主动连网关 | 穿越 NAT/防火墙，无需开端口 | 网关是单点，需要高可用 |
| WebSocket 全双工 | 实时、浏览器原生支持 | 连接有状态，需要心跳保活 |
| AgentClient 内置适配器 | 本地程序只需实现约定的本地接口 | 多一层本地进程 |
| 本地 Agent 用 HTTP+SSE / stdio / WS | 跨平台、语言无关、调试方便 | HTTP 方式多一个本地端口 |
| 网关集中路由 | 统一管理、审计方便 | 网关性能需要随规模扩展 |

这个架构在复杂度、实时性、跨平台性和对已有 Agent 的兼容性之间做了平衡，适合作为内部 Agent 管理平台的起点。
