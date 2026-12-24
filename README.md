# YwMatrix

Node.js (TypeScript) 实现的 Agent 能力接入与远程使用平台，连接已有 Agent，支持跨平台终端（Windows、macOS、Linux、麒麟桌面）。

## 文档

**接入已有 Agent 请从 [Agent 接入指南](docs/agent-access.md) 开始。** 文档包含 [可运行的直连示例](examples/direct-agent.mjs)、AgentClient 本地协议、异步配对和数字员工发布步骤。

- [数字员工快速联调](docs/native-quickstart.md)、[自主通信接口](docs/native-employee.md) 与 [A、B、C、D 四进程示例](examples/native-employee.mjs)
- [网关直连和连接器 API](docs/agent-gateway-api.md)
- [HTTP、stdio、WebSocket 本地传输接口](docs/agent-local-transports.md)
- [功能接口与数据结构](docs/agent-feature-api.md)
- [架构设计与通信机制](docs/architecture.md)
- [通信协议规范](docs/protocol.md)
- [本地 Agent 接口标准](docs/local-agent-interface.md)
- [跨平台部署指南](docs/deployment.md)

## 架构

```text
用户工作台 (浏览器)  ←──WebSocket──→  网关 (gateway)  ←──→  MySQL（用户/会话/消息）
                                         │      ├──→  Redis（多实例注册表与扇出，可选）
                                         │      └──→  本地盘 / S3（附件）
                                         │ WebSocket
                                         │
接入端 ──┬── 原生支持网关协议的 Agent（直连）
        └── 终端 AgentClient (client)
            ├── WebSocket ──→  本地 WS Agent
            ├── HTTPAdapter ──HTTP/SSE──→  本地 HTTP Agent
            └── StdioAdapter ──stdin/stdout──→  本地 CLI Agent
```

- **gateway** 维护 AgentClient 和直连 Agent 的连接，按 `agent_id` 路由消息，校验用户 JWT 与接入凭证，持久化会话与消息，支持水平扩容
- **MySQL**: 存储用户（scrypt 密码哈希）、会话、消息，按用户隔离
- **Redis（可选）**: 多实例模式下的 agent 注册表（TTL 心跳刷新）与跨实例消息扇出；不配置则为单机模式
- **client**: 跑在员工终端，内置适配器，连接网关并转发指令到本地 Agent
- **local-agent**: 本地 Agent HTTP 示例（可用可不用）
- **static/index.html**: 用户管理页面

## 环境要求

- **Node.js 24.22.1 的受支持补丁分支，或 Node.js 26.12.1 的受支持补丁分支**：直接运行 `.ts` 文件（原生类型擦除），无需编译步骤。具体范围以 `package.json` 的 `engines.node` 为准。
- **MySQL >= 8.0**：存储用户、会话与消息。
- **Redis（可选）**：多实例部署时需要。

### 2026-10-27 运行时安全升级

针对 [CVE-2026-111497 及 10 月 21 日 Node.js 安全公告](https://nodejs.org/en/blog/vulnerability/october-2026-security-releases)，现代平台随包客户端核心锁定为 **Node 22.23.4**，Docker 网关固定使用 **`node:24.22.1-slim`**，源码／构建环境要求上面的安全补丁分支。客户端应用版本为 **1.1.3**，与 Node 版本分别管理。

Linux x64 Web 与服务端、CLI 离线包使用校验后的新运行时重新构建；离线组装不再默认使用旧 Node 18 预置文件。Windows、麒麟和 macOS 可准备新的核心资源，但 GUI 安装包仍等待已验证的稳定 Electron 补丁版；Win7 社区运行时 18.20.2 也尚无本轮已验证补丁，因此两类发布都被显式阻止。历史 1.1.2 GUI 制品保留用于追溯，不作为已修复的 1.1.3 重新分发。构建、校验、暂存及平台限制详见[桌面客户端说明](desktop/README.md)。

升级操作系统上的 Node 不会替换安装包内自带的 Node，也不会替换 Electron 内嵌运行时。仓库配置与本机产物更新后，还需分别部署新网关运行时／镜像、重启进程并更新客户端；本轮本机升级不代表远端已上线。

### 0. 准备数据库

```sql
CREATE DATABASE IF NOT EXISTS ywmatrix CHARACTER SET utf8mb4;
CREATE USER IF NOT EXISTS 'ywmatrix'@'localhost' IDENTIFIED BY 'ywmatrix_dev';
GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, ALTER, INDEX ON ywmatrix.* TO 'ywmatrix'@'localhost';
```

网关首次启动会自动建表，并创建初始账号 `admin`（密码见 `-admin-password`，默认 `admin123`，请尽快修改）。

## 快速运行

### 1. 安装依赖

```bash
npm install
```

### 2. 启动各组件

```bash
# 终端 1：启动网关（生产环境务必设置 AGENT_MANAGE_JWT_SECRET）
npm run gateway

# 终端 2：启动本地 Agent（HTTP 示例）
npm run local-agent

# 终端 3：登录获取 JWT，启动终端 Client
TOKEN=$(node src/login.ts -name admin -password admin123)
node src/client.ts -adapter http -agent-id demo-mac -local-agent http://localhost:9001 -token "$TOKEN"
```

打开浏览器访问 `http://localhost:8080`，用 `admin / admin123` 登录后即可选择对应 Agent 对话。

也可以用 stdio 适配器接命令行 Agent：

```bash
node src/client.ts -adapter stdio -agent-id demo-stdio -local-agent "/path/to/your/agent" -token "$TOKEN"
```

再启动一个属于其他用户的 Agent：先在 MySQL 的 `users` 表插入该用户，然后用其 JWT 启动 client 即可，各用户只能看到自己的 Agent。

## 团队工作台

用户首页集中显示智能体团队、当前账号全部会话的待确认/运行任务及最近对话。收件人使用实际产品/实例名称，同产品多台设备各自成卡；点击人物进入“工位”的当前任务、工作记录和资料，继续使用原有聊天、附件、确认和结果界面。

首页与聊天共用输入区及隔离草稿，首次发送才创建会话。任务摘要通过 `task.list` / `task.changed` 同步，不轮询每个会话的完整历史。工位资料提供 12 个 Q 版二次元形象（6 男、6 女），每个有日常、工作与举手三态；聊天、列表和成员选择共用同一角色的静态头肩头像，更换形象后一起更新。品牌 Logo 与名称作为独立产品标签展示，不覆盖人物头像。个人选择标为“本机展示偏好”。

首页可按名称、品牌、终端和能力搜索，并按在线、运行、待确认等真实状态筛选；筛选只改变卡片列表，保留已选收件人和未发送草稿。活动任务可每次展开 20 项并收起，不再把超出首屏的任务留在不可访问的计数中。目录与任务概况加载失败时区分错误、加载和空态，提供重试入口；所有筛选均在已加载数据上完成，不增加搜索 RPC 或历史轮询。

任务结束后的账号级运行摘要撤销不再依赖最终消息写库成功。数据库或 Redis 暂时故障时，继续复用原会话写队列和落库重试，避免其他网关残留已结束的待确认任务，同时保留完整历史消息的持久化流程。

纯本机演示可运行 `node test/fixtures/ui-preview.mjs`，打开 `http://127.0.0.1:8766/`，使用 `demo / demo`；这是隔离演示数据，不连接真实网关、数据库或智能体。

## 测试与检查

```bash
# 类型检查
npm run typecheck

# 单元测试
npm test

# 端到端冒烟测试（自动启动 gateway + local-agent + client 并走通一次任务）
./scripts/e2e.sh
```

## 部署

直接以 Node.js 运行时分发源码即可：

```bash
npm pack            # 生成 tarball，拷贝到目标机器
npm install --omit=dev
node src/gateway.ts
```

- **Windows**：可用 `nssm` 注册为系统服务，或 `start /b node src\client.ts ...`
- **Linux/麒麟**：使用 systemd service 或 `nohup node src/client.ts ... &`

如需单文件可执行程序，可使用 Node 官方的 [SEA（Single Executable Applications）](https://nodejs.org/api/single-executable-applications.html) 机制，本项目暂未内置。

## 配置

### gateway

- `-addr`: 监听地址，默认 `:8080`
- `-log-level`: 日志级别（debug/info/warn/error），默认 `info`
- `-agent-timeout`: Agent 心跳超时，默认 `90s`（毫秒值亦可）
- `-user-timeout`: 用户心跳超时，默认 `120s`
- `-task-timeout`: 任务超时，默认 `30m`（编码类长任务足够；旧默认 5m 偏短）
- `-database-url`: MySQL 连接串，默认 `mysql://ywmatrix:ywmatrix_dev@localhost:3306/ywmatrix`
- `-jwt-secret`: JWT 签名密钥（**生产必须设置**，缺省时每次启动随机生成，重启后所有 token 失效）
- `-jwt-ttl`: JWT 有效期，默认 `7d`
- `-admin-password`: 初始 admin 密码（仅在 users 表为空时生效），默认 `admin123`
- `-redis-url`: Redis 地址（如 `redis://localhost:6379`）；配置后启用多实例模式（agent 注册表 + 跨实例消息扇出），缺省单机运行
- `-redis-prefix`: Redis 频道/键前缀，默认 `ywm`（测试或多套环境共用同一 Redis 时用来隔离）
- `-attach-dir`: 附件本地存储目录，默认 `data/attachments`（置空则关闭附件上传）
- `-attach-quota-mb`: 每用户附件配额（MB，仅本地盘模式生效），默认 `0` 不限
- `-retention-days`: 会话保留天数，超期会话（含消息与附件文件）每日自动清理，默认 `0` 不清理
- `-s3-endpoint`: S3 兼容对象存储地址（MinIO / OSS / S3）；配置后附件改用对象存储，优先级高于 `-attach-dir`
- `-s3-region` / `-s3-bucket` / `-s3-access-key` / `-s3-secret-key` / `-s3-public-url`: 对象存储参数，bucket 默认 `ywmatrix`
- `-oidc-issuer` / `-oidc-client-id` / `-oidc-client-secret` / `-oidc-redirect-url`: OIDC 统一认证（授权码 + PKCE），四项全配才启用；启用后登录页出现「使用统一认证登录」，按工号自动建号
- `-oidc-employee-claim`: 工号所在 claim 名，默认 `employee_id`（缺失时回退 `sub`）
- `-aam-server` / `-aam-service-name` / `-aam-sm-public-key` / `-aam-sm-key-pass` / `-aam-bridge-cmd`: 工行 AAM 统一认证（aam-sm-2.0.jar），五项全配才启用；授权页跳转由 SDK 内部构造，Java 桥见 `package/aam/README.md`（需 JDK 与官方 SDK jar），按工号（employeeNo）自动建号，与 OIDC 同款收尾

附件存储两级策略：默认写本地盘并由网关 `GET /files/*` 回源；配置 `-s3-endpoint` 后走 S3 SDK（自动建 bucket、匿名可读），换云厂商 OSS 时无需改代码。两种都未启用时页面退化为消息内嵌 base64。单文件上限 20MB。

### client

- `-gateway`: 网关 WebSocket URL，默认 `ws://localhost:8080/ws/agent`
- `-agent-id`: Agent 唯一标识，默认使用主机名
- `-adapter`: 本地 Agent 适配器类型：`http` 或 `stdio`，默认 `http`
- `-local-agent`: 本地 Agent HTTP 地址或命令路径，默认 `http://localhost:9001`
- `-token`: 用户 JWT（通过 `node src/login.ts` 获取）；会随 `-jwt-ttl` 过期
- `-key`（环境变量 `AGENT_MANAGE_DEVICE_KEY`）与 `-token` 二选一。AgentClient 配对后会从配置读取设备凭证，通常无需手填。旧终端可沿用未绑定的通用密钥（兼容）
- `-log-level`: 日志级别，默认 `info`
- `-task-timeout`: 任务超时，默认 `30m`

### local-agent

- `-addr`: 监听地址，默认 `:9001`

以上参数均有对应的 `AGENT_MANAGE_*` 环境变量（如 `AGENT_MANAGE_ADDR`、`AGENT_MANAGE_TOKEN`），时长环境变量支持 Go 风格写法（`90s`、`5m`）。

## 用户隔离与认证

接入前请在控制台「接入凭证」（`/admin#keys`）核对用途。`amk_` 前缀和 `device_key.*` 接口保持不变。

| 类型 | 使用方式 |
| --- | --- |
| 智能体凭证 | 为一个直连实例签发。签发时为新实例选择启用的品牌，已有实例沿用原品牌。1.1.6 示例在认证后取得本实例信息并自动注册 |
| 设备凭证 | AgentClient 配对获批后保存并绑定指定连接器，可托管分配给它的多个实例 |
| 通用密钥（兼容） | 未绑定实例或连接器的旧版普通密钥，保留原有接入权限，不能发起原生智能体通信 |

**1.1.6 智能体直连只需两项配置。** `YWM_GATEWAY` 填网关地址，`YWM_DEVICE_KEY` 填智能体凭证明文。内网 HTTP 服务使用 `ws://<实际主机>:端口/ws/agent`，HTTPS 服务使用 `wss://`。程序从 `auth.result` 取得实例和品牌信息后仍须发送 `system.register`。专属凭证可省略注册请求中的两个 ID，显式传值时网关会核对。1.1.5 的四项配置仍可用。

直连实例只能获取自己的品牌信息。登录用户可在 `/ws/admin` 调用 `brand.list` 查看完整品牌目录。`/ws/agent` 只有已报到的连接器可以查询启用品牌。

浏览器登录和实例归属规则如下。

1. 用户账号存于 MySQL `users` 表，密码以 scrypt 哈希存储；首次启动自动创建 `admin`（管理员角色）
2. 页面或 CLI 通过 `POST /auth/login` 换取 JWT（HS256，默认 7 天有效）
3. 浏览器通过 WebSocket 首帧 `auth` 提交 JWT。AgentClient 和直连 Agent 使用对应的接入凭证。网关从认证凭据确定归属。
4. 工作台提供真人私聊、个人智能体和数字员工。个人智能体仅本人可用。管理员在 `/admin#directory` 为专用实例设置员工 ID、部门和岗位，发布后全员可见。每位用户独立对话。管理员可维护设备和实例清单，管理权限不授予他人的聊天或确认权限。
5. 管理员在 `/admin` 管理用户、实例和接入凭证，普通用户可以在 `/admin#keys` 管理本人的接入凭证，在「设置 → 修改密码」改密。禁用账号、改密或改角色会断开旧连接。

Agent 注册信息持久化在 `agents` 表（上线 upsert、离线标记、心跳节流刷新），重启网关后历史 Agent 仍可在管理后台查询。

同时支持 OIDC 统一认证（通用授权码 + PKCE 骨架）：配置 `-oidc-*` 后登录页出现「使用统一认证登录」入口；按工号（`employee_id` claim，可用 `-oidc-employee-claim` 调整）关联 `users` 表自动建号，账号密码登录保留作为兜底。

会话与消息持久化在网关侧（`sessions` / `messages` 表），换浏览器/设备不丢；浏览器 localStorage 仅作为缓存。

生产环境务必：设置强 `AGENT_MANAGE_JWT_SECRET`、修改 admin 默认密码、启用 HTTPS/WSS（由 Nginx/Caddy 反代终结 TLS，示例见 `deploy/nginx.conf` 与 `deploy/Caddyfile`，注意 `client_max_body_size` 需 ≥32m 以放行附件上传）。

## 消息协议

本项目采用基于 **JSON-RPC 2.0** 的通信协议，融合了 LSP 的流式进度通知和 MCP 的消息信封。`capabilities` 仅作为描述性标签供页面展示，本地 Agent 自行决定工具调用与确认逻辑。详见 [docs/protocol.md](docs/protocol.md) 和 [docs/local-agent-interface.md](docs/local-agent-interface.md)。

### 核心消息示例

**Agent 注册（AgentClient → Gateway）**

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

**用户创建任务（User → Gateway）**

```json
{
  "jsonrpc": "2.0",
  "id": "req-1",
  "method": "task.create",
  "params": {
    "agent_id": "demo-mac",
    "task_id": "task-001",
    "type": "chat",
    "content": "帮我执行一个任务"
  }
}
```

**流式进度通知（Gateway → User page）**

```json
{
  "jsonrpc": "2.0",
  "method": "admin.task.progress",
  "params": {
    "task_id": "task-001",
    "agent_id": "demo-mac",
    "content": [{"type": "text", "text": "正在处理"}],
    "done": false
  }
}
```

**本地 Agent SSE 响应（Local Agent → AgentClient）**

```
data: {"jsonrpc":"2.0","method":"stream.chunk","params":{"task_id":"task-001","type":"text","content":[{"type":"text","text":"收"}],"done":false}}
data: {"jsonrpc":"2.0","method":"stream.chunk","params":{"task_id":"task-001","type":"text","content":[{"type":"text","text":"到"}],"done":false}}
data: {"jsonrpc":"2.0","method":"stream.chunk","params":{"task_id":"task-001","type":"text","content":[{"type":"text","text":"！"}],"done":true}}
```
