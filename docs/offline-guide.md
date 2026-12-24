# YwMatrix 离线包部署与使用手册

适用版本：含品牌治理 / 配对接入 / 三连接方式（stdio·http·ws）的离线包。
打包方法（源码侧）：`npm run bundle && node scripts/build-offline.mjs`，产物在 `dist/offline/packages/`。

## 1. 包清单

| 包 | 用途 |
|----|------|
| `ywmatrix-server-linux-x64.tar.gz` | 网关服务端（Linux x86_64，自带 Node 运行时） |
| `ywmatrix-client-linux-x64.tar.gz` | 终端 AgentClient（Linux x86_64） |
| `ywmatrix-client-linux-arm64.tar.gz` | 终端 AgentClient（Linux arm64：麒麟/统信、飞腾/鲲鹏） |
| `ywmatrix-client-win-x64.zip` | 终端 AgentClient（Windows x64） |

所有包自带 Node 运行时，目标机器零依赖。网关另需 MySQL 8.0+（单机部署无需 Redis）。

## 2. 服务端部署（Linux）

```bash
sudo mkdir -p /opt/ywmatrix
sudo tar xzf ywmatrix-server-linux-x64.tar.gz -C /opt/ywmatrix --strip-components=1
sudo useradd -r -s /sbin/nologin ywmatrix
sudo mkdir -p /opt/ywmatrix/data/attachments
sudo chown -R ywmatrix:ywmatrix /opt/ywmatrix

# MySQL 只需建库建号（表结构网关自动建，见下）：
#   CREATE DATABASE IF NOT EXISTS ywmatrix CHARACTER SET utf8mb4;
#   CREATE USER IF NOT EXISTS 'ywmatrix'@'%' IDENTIFIED BY '强密码';
#   GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, ALTER, INDEX ON ywmatrix.* TO 'ywmatrix'@'%';

sudo cp /opt/ywmatrix/ywmatrix-gateway.service /etc/systemd/system/
sudo vi /etc/systemd/system/ywmatrix-gateway.service   # 替换 2 处 CHANGE_ME：DB 密码、admin 初始密码
sudo systemctl daemon-reload && sudo systemctl enable --now ywmatrix-gateway
curl http://127.0.0.1:8080/healthz   # {"status":"ok"} 即就绪
```

访问 `http://服务器IP:8080`（聊天页）与 `http://服务器IP:8080/admin`（管控台），admin + 初始密码登录。

### 2.1 无物理外键安装和升级

1.1.7 起，首次安装和从 1.1.3 等未引入外键的版本直接升级，全程使用普通索引、唯一约束和应用层事务维护关系。无需中间版本，无需额外的外键权限，也无需关闭数据库完整性检查。

升级前先备份数据库、原配置和工作目录中的 data/。停派并确认无活动任务后按本次离线包的 DEPLOY.md 操作。网关启动自动应用尚未登记的迁移，最终版本为 `0012-relationship-indexes`。请保留原来的 JWT 密钥、账号、品牌、设备及附件。

只有曾经安装过带物理外键版本的库，才需要额外检查历史约束。网关不会擅自删除数据库中已有的约束，历史库按 [独立维护说明](legacy-relationships.md) 处理。新装、未上线过这些版本的环境可跳过。

### 2.2 品牌治理模式（行为变化，务必知晓）

- **不建品牌 = 开放模式**：agent 自由注册，与旧版行为一致，老 client 不受影响。
- **品牌目录非空时启用治理**。实例必须关联启用的品牌。1.1.6 智能体凭证可由网关补全绑定的品牌 ID，其他接入方式仍须在注册时提交。新建直连实例默认待审批，开通自动接入的账号可自动获批。
- 登录用户可在 `/ws/admin` 调用 `brand.list` 查看完整目录。在 `/ws/agent` 上，仅已报到的连接器能查询启用品牌。AgentClient 配对后按清单注册，直连程序从配置读取选定的品牌 ID。

### 2.3 生产建议

- 前面加 Nginx/Caddy 反代终结 TLS：放行 WebSocket Upgrade、`client_max_body_size 32m`、`proxy_read_timeout 3600s`（参考 `deploy/` 现成配置）。
- 防火墙只需放行终端 → 服务器 8080 入站；终端侧全部 outbound，不开端口。
- 运维端点：`GET /healthz`、`GET /metrics`。

## 3. 终端接入（三平台 AgentClient）

以 Linux 为例（Windows 对应 `start.bat`）：

```bash
tar xzf ywmatrix-client-linux-*.tar.gz && cd ywmatrix-client-linux-*
chmod +x start.sh runtime/node
```

**首次接入与离线审批**

1. 在控制台「接入新设备」生成一次性配对码，核对目标账号。配对码默认有效期 24 小时。
2. 启动客户端，在本机 `http://127.0.0.1:9321` 填写网关地址和配对码。新版网关和新版 AgentClient 配合使用，取得申请编号后就可以关闭终端。旧版在线配对需保持连接。
3. 默认由管理员在“待接入”中核对设备和申请编号，批准或拒绝。开通自动接入的账号可自动获批。以同一系统账号重新启动客户端，自动查询结果，无需再次输入配对码。
4. 妥善保管 `~/.agent-manage/connector.json.pending`。批准后客户端将绑定本机连接器的设备凭证保存到正式配置 `connector.json`，删除待审批文件。异步申请提交即消耗配对码，被拒绝、过期或撤回后须用新码申请。

支持网关协议的 Agent 可使用智能体凭证直连。品牌目录非空时，为新实例选取启用品牌，已有品牌的实例沿用原品牌。1.1.6 程序只需 `YWM_GATEWAY` 和 `YWM_DEVICE_KEY`。内网 HTTP 服务使用 `ws://<实际主机>:端口/ws/agent`，HTTPS 使用 `wss://`。认证成功后示例自动取得本实例信息并发送注册请求。兼容 1.1.5 时另配 `YWM_AGENT_ID` 和 `YWM_BRAND_ID`，开放模式下无品牌可省略后者。详见 [Agent 接入指南](agent-access.md)。

**Windows 开机自启**：任务计划程序建"登录时运行"任务指向 `start.bat`；Linux 用包内 `ywmatrix-client.service`（先手工完成配对再 enable，service 的 `User` 必须是配对时用的账号）。

## 4. 日常使用手册

### 4.1 管理员：管控台（/admin）

- **品牌管理**：维护 agent 目录——名称、logo、能力标签、**连接方式**（stdio 命令启动 / http 服务地址 / ws 服务地址）及对应命令或地址。品牌是终端可选的唯一类型来源。
- **接入凭证**（`/admin#keys`）中，「智能体凭证」用于签发和吊销直连实例的专属密钥，「设备凭证」用于管理 AgentClient 配对后的连接器凭证。未绑定实例或连接器的旧密钥标为「通用密钥（兼容）」。
- **Agent 管理**：
  - 「待接入」批准/拒绝新 connector 的配对请求；
  - 「注册 Agent」给在线 connector 分配品牌实例（也可由终端在本地页自助分配）；
  - 品牌治理下新建的直连实例默认显示「待审批」，获批后可接任务，开通自动接入的账号可自动获批；
  - 移除 connector 托管实例用「移除」（不要用断开，实例共享连接）。
- **用户**：账号、角色、禁用、重置密码。

### 4.2 终端用户：本机管理页（http://127.0.0.1:9321）

- 未接入：页面完成配对（网关地址 + 配对码）；
- 已接入：查看本机托管 agent（品牌/连接方式/运行状态/生效命令或地址）、**添加 agent**（从品牌目录选类型，可填本机覆盖命令/地址）、**编辑覆盖**（如本机路径与品牌默认不同）、**移除**。
- 覆盖优先级：本机覆盖 > 品牌默认 > client 启动参数兜底。

### 4.3 最终用户：聊天页（/）

在通讯录中搜索姓名、岗位或员工 ID，选择真人私聊或数字员工对话。管理员在组织通讯录中显式发布已审批的专用实例后，数字员工全员可见。个人智能体仅本人可用，数字员工历史和任务确认按发起账号隔离。

## 5. FAQ

- **升级后要跑 SQL 吗？** 不用，全部自动迁移，见 §2.1。
- **老 client 升级后连不上？** 检查是否建了品牌（治理模式）。要么先不建品牌，要么老终端改走配对接入。
- **配对码报错 invalid or expired？** 码一次性且默认 24h 有效，重新生成。
- **换网关 / 重新接入？** 删 `~/.agent-manage\connector.json`（Windows 同路径用户目录下）重启后重新配对。
- **终端能自己注册任意 Agent 吗？** 设备凭证只允许注册分配到本连接器的实例。智能体凭证只允许注册绑定的直连实例。
- **本地页安全吗？** 只绑 127.0.0.1，无远程访问；凭证文件 0600。
