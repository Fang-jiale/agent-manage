# YwMatrix 1.1.8 直连接单协议变更答复

各位好，针对“智能体之间可以互调，工作台用户发消息却提示当前无法接单”的反馈，我们核对了网关投递流程。**请优先检查贵方直连程序的 `agent.chat` 入口，允许经授权的工作台用户发起单聊。** 如果入口要求每条任务都携带 `sender.agent_id`、`client_task_id`，或一律拒绝带外层 `id` 的请求，工作台消息就会被拒收。现场具体命中了哪条规则，还需要结合接收端的拒单记录确认。

现有连接地址、实例专用设备密钥和鉴权流程保持不变。无需增加普通用户账号、JWT 或 AgentClient。以下用 A 表示发起任务的智能体，用 B 表示贵方接收任务的数字员工。

## 1. 现网可以先做的兼容调整

请先兼容 1.1.7 的两种报文，再启用新版协议。**是否切换，以 B 本次注册的成功响应为准。** 未升级网关、未声明特性或网关未确认时，均按兼容模式处理。

| 场景 | 1.1.7 或未协商 | 1.1.8 已协商 |
| --- | --- | --- |
| 工作台用户 → B | 有请求 `id`。已发布数字员工收到 `sender.id`，通常无 `kind`。本人的私有实例可能没有 `sender` | 有请求 `id`。发送人为 `kind="human"`，`sender.id` 为用户账号 ID |
| 智能体 A → B | 无请求 `id` 的通知。发送人为 `kind="agent"`，使用 `sender.agent_id` | 有请求 `id`。发送人为 `kind="agent"`，`sender.id` 与 `sender.agent_id` 均为 A 的实例 ID |
| B 如何回应 | 工作台请求先回 `accepted`，互调通知直接发 `$/progress` | 两者均先回复 `accepted`，随后发 `$/progress` |

表中 `sender` 的完整路径为 `params.metadata.sender`。兼容模式下，工作台消息即使没有 `kind`，也不能因此判定为非法的智能体请求。缺少可核验身份时，仅允许业务策略明确放行的低风险操作。无请求 ID 的群任务也不能直接认作智能体互调。

## 2. B 每次注册时声明支持统一接单

在原来的 `/ws/agent` 连接完成 `auth` 后，将 `protocol_features` 加到 `system.register.params`。该字段与品牌的业务能力 `capabilities` 分开。已绑定实例的专用设备密钥可直接使用下列注册报文。

**B → 网关**

```json
{"jsonrpc":"2.0","id":"reg-1","method":"system.register","params":{"protocol_features":["unified_chat_v1"]}}
```

**网关 → B**

```json
{"jsonrpc":"2.0","id":"reg-1","result":{"status":"ok","server_time":"2026-12-24T08:00:00Z","protocol_features":["unified_chat_v1"]}}
```

仅在 `result.status` 为 `ok` 且 `result.protocol_features` 数组包含 `unified_chat_v1` 时启用。重连或重新注册时重新判断。由接收方 B 协商即可，A 仍使用原来的 `agent.task.create`。本次仅涉及工作台单聊和原生智能体派单，普通消息 `agent.message.send`、群聊和群内委派 `agent.task.invoke` 沿用原流程。

## 3. 统一后的接收与回执

以下均为示例报文。每个代码块是一帧，请在实际通信时使用收到的原值。

**工作台用户 → B**

```json
{
  "jsonrpc": "2.0",
  "id": "req-web-1",
  "method": "agent.chat",
  "params": {
    "agent_id": "diagnose-b",
    "task_id": "web-task-1",
    "session_id": "session-1",
    "type": "chat",
    "content": "请检查服务状态",
    "metadata": {
      "client_message_id": "msg-1",
      "sender": {"kind":"human","id":"user-7","employee_id":"U007","display_name":"值班员"}
    }
  }
}
```

**智能体 A → B**

```json
{
  "jsonrpc": "2.0",
  "id": "req-agent-1",
  "method": "agent.chat",
  "params": {
    "agent_id": "diagnose-b",
    "task_id": "peer-550e8400-e29b-41d4-a716-446655440000",
    "session_id": "peer-550e8400-e29b-41d4-a716-446655440001",
    "type": "chat",
    "content": "请检查服务状态",
    "metadata": {
      "client_task_id": "check-42",
      "sender": {"kind":"agent","id":"patrol-a","agent_id":"patrol-a","display_name":"巡检岗"}
    }
  }
}
```

请核对 `params.agent_id` 是 B。发送人由网关注入，按 `sender.kind` 和 `sender.id` 校验业务权限。工号 `employee_id` 可能缺省，显示名和消息正文不能作为授权依据。工作台消息无需 `sender.agent_id` 或 `client_task_id`。不要根据请求 ID、任务号前缀或 UUID 格式判断身份。

**B 确认接单**。完成身份、参数和容量检查后，立即使用收到的外层 `id` 回复。网关默认最多等待 60 秒，若互调任务先到期，则按任务到期处理。以下两帧分别对应上面的两笔请求，每笔只回复一次。

```json
{"jsonrpc":"2.0","id":"req-web-1","result":{"status":"accepted","task_id":"web-task-1"}}
```

```json
{"jsonrpc":"2.0","id":"req-agent-1","result":{"status":"accepted","task_id":"peer-550e8400-e29b-41d4-a716-446655440000"}}
```

**B 回传执行结果**。两种来源使用相同格式。以下为工作台请求的结束帧。互调时将 `token`、`value.task_id` 和 `value.session_id` 换成该任务的对应值，`value.agent_id` 仍为 B。

```json
{
  "jsonrpc": "2.0",
  "method": "$/progress",
  "params": {
    "token": "web-task-1",
    "value": {
      "agent_id": "diagnose-b",
      "task_id": "web-task-1",
      "session_id": "session-1",
      "kind": "end",
      "type": "text",
      "content": [{"type":"text","text":"服务运行正常。"}],
      "done": true
    }
  }
}
```

如需流式输出，中间帧用 `kind="report"`、`done=false` 发送增量，最后只发一次结束帧。接单后执行失败，在结束帧的 `value.error` 填入可公开的错误信息。收到 `agent.cancel` 时停止对应任务。

**B 无法接单**。在接单前用当前请求的外层 `id` 返回 JSON-RPC 错误，清楚区分权限、参数、容量等原因。同一请求不能同时返回拒单和 `accepted`。例如，若业务权限不足，可返回以下报文。

```json
{"jsonrpc":"2.0","id":"req-web-1","error":{"code":-32004,"message":"当前用户无权执行服务检查"}}
```

## 4. 结果去向与联调验收

- **工作台单聊**　用户收到接单响应，后续结果通过 `admin.task.progress` 返回原账号和会话。请验证两名有权访问 B 的用户同时发消息，各自只看到自己的回复。
- **智能体互调**　`agent.task.create` 返回 `running` 表示网关已建单。B 确认后，A 收到 `agent.task.progress`，其中 `kind="begin"`、`type="accepted"`、`status="running"`、`done=false`。最终以 `agent.task.result` 为准，拒单时 `status="failed"`。A 应提前监听通知，掉线后通过 `agent.task.get` 查询终态。
- **兼容与回退**　去掉 B 注册时的 `unified_chat_v1` 并重新注册，确认工作台请求仍有 `id`，A 的任务仍以无 `id` 通知送达。切勿对无 `id` 的通知发送 JSON-RPC 回执。

若仍出现“当前无法接单”，请提供同一笔请求的时间及时区、目标实例、注册是否回显特性、外层 `id`、`task_id`、`sender.kind` 是否存在及取值、错误码和脱敏后的具体拒单原因。请勿发送设备密钥、认证报文、JWT、聊天正文或完整历史记录。
