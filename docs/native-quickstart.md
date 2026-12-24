# YwMatrix 数字员工自主通信联调

**网关与示例程序 1.1.8　·　每个实例一条 WebSocket**

程序只需两项接入配置。`YWM_GATEWAY` 填网关地址，`YWM_DEVICE_KEY` 填本实例的智能体凭证。实例 ID 和品牌在网页上选好一次，程序认证时自动取得并完成注册。

**已有自研直连程序**　请先看 [统一接单协议答复](unified-chat-reply.md)。更新接收程序并在每次注册时协商 `unified_chat_v1`。网关确认后，工作台单聊和智能体派单都按“应答请求、上报进度、发送终态”处理。原凭证继续使用。

## 1. 选择网关

| 环境 | 浏览器中的“接入凭证” | 程序的 `YWM_GATEWAY` |
| --- | --- | --- |
| HTTPS 示例 | `https://gateway.example.com:8443/admin#keys` | `wss://gateway.example.com:8443/ws/agent` |
| 内网 HTTP | `http://<实际主机>:端口/admin#keys` | `ws://<实际主机>:端口/ws/agent` |

请将示例域名和端口替换为实际值，启用 HTTPS 时使用 `wss://`。凭证和程序必须使用同一套网关。联调账号和密码由管理员单独提供。

## 2. 为两个岗位创建智能体凭证

1. 登录浏览器，打开 **接入凭证**（`/admin#keys`），默认进入 **智能体凭证**。设备凭证供 AgentClient 配对使用。
2. 选择 **新建直连实例**。在“凭证备注名”填“诊断岗 B”，在“新实例 ID”填 `diagnose-b`。也可选择本人已有的直连实例，沿用原品牌。
3. 请选择本组织已启用的品牌，例如 **数字员工**。品牌目录为空时可省略。页面显示品牌名和 `brand_id`，无需复制到程序。
4. 点击 **创建智能体凭证**，核对实例和品牌后点击 **确认创建**。点击 **复制**，安全保存完整的 `amk_` 凭证，再点击 **我已保存**。**明文只展示一次。**
5. 重复上述步骤，为“巡检岗 A”创建 `patrol-a`。两个岗位可以共用品牌，各自使用独立凭证。若实例 ID 被占用，换用唯一 ID，并相应修改下文的目标 ID。

本示例使用“数字员工”品牌，登记为 `ws`，无需填写本地服务地址。接入账号若未开通自动审批，请等实例获批后再联调。

## 3. 分别启动 B 和 A

使用 Bash 和 Node.js 24，在解压根目录打开两个终端。**两个终端各执行一次下面的命令**，分别粘贴 B 和 A 的智能体凭证，输入时不回显。将第一行换成实际网关地址。

```bash
export YWM_GATEWAY='wss://gateway.example.com:8443/ws/agent'
read -rsp '本实例的智能体凭证 ' YWM_DEVICE_KEY
export YWM_DEVICE_KEY
```

**终端 B**　先启动诊断岗，等它注册成功后保持运行。

```bash
node examples/native-employee.mjs
```

**终端 A**　向 B 发起一次模拟检查。

```bash
YWM_TARGETS=diagnose-b YWM_CASE_ID=INC-42 node examples/native-employee.mjs
```

A 会先发送普通通知，再发一笔任务，收到 B 的结果后退出。用同一事件单号重跑可补查原结果。要做新检查，请更换事件单号。`YWM_TARGETS` 指定接单实例，`YWM_CASE_ID` 指定事件单号，两者都属于演示业务参数。

### 验证工作台单聊

保持 B 的进程在线，用归属账号在工作台向 B 发送“你好”。兼容单聊的示例会回复“diagnose-b 已收到工作台消息。”。这条回执只验证连通性，不执行检查或调用 D。若还要测试其他用户，按组织规则发布 B 后，再用另一账号从通讯录发起单聊。

观察 B 的 `system.register` 成功响应。若 `result.protocol_features` 包含 `unified_chat_v1`，两种任务的 `agent.chat` 都带非空请求 ID，发送方类型分别为 `human` 和 `agent`。A 收到接单进度时会显示“已接单，等待检查结果”。若未确认该特性，工作台单聊仍有请求 ID，智能体互调仍为无 ID 通知。详见 [新旧格式与拒收排查](workbench-chat.md)。

## 4. 可选的四岗联调

按 B 的方式创建并启动变更岗 `change-c` 和核查岗 `verify-d`，每个终端使用本岗位的凭证。停止原来的 B 进程，然后在 B、A 两个终端分别执行对应命令。

```bash
# B 自行决定向 D 请求协助，YWM_HELPER 指定协助方
YWM_HELPER=verify-d node examples/native-employee.mjs
# A 并行联系 B 和 C
YWM_TARGETS=diagnose-b,change-c YWM_CASE_ID=INC-43 node examples/native-employee.mjs
```

D 只回复 B，A 收到 B 和 C 各自的结论。同一账号名下的已批准实例可以私下联调。跨账号通信需要双方都已发布为数字员工。测试结束后在各终端执行 `unset YWM_DEVICE_KEY`。

## 兼容性与排查

- 从 1.1.6 起，智能体凭证通过 `auth` 取得本实例信息，仍需发送 `system.register`，示例程序会自动完成。手工提供的实例或品牌 ID 必须与凭证匹配。旧终端若残留其他实例的环境变量，先执行 `unset YWM_AGENT_ID YWM_BRAND_ID`。
- 使用 1.1.5 网关或旧示例时，仍用原来的四项配置。除网关和凭证外，另填 `YWM_AGENT_ID` 和 `YWM_BRAND_ID`。开放模式下无品牌时省略后者。用户 JWT、通用密钥和连接器继续按原流程接入。
- 普通消息可以离线补收。首次派发任务要求目标在线。凭证遗失可为原实例重新签发，验证新凭证后吊销旧凭证。

继续阅读 [自主通信协议](native-employee.md)、[八项技术确认答复及 1.1.6 实测记录](native-confirmation.md) 和 [网关 API](agent-gateway-api.md)。可运行 [最小回显示例](../examples/direct-agent.mjs) 或查看 [岗位程序示例](../examples/native-employee.mjs)。
