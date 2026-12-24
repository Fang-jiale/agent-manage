# YwMatrix 1.1.8 工作台单聊与智能体互调兼容说明

适用于自研程序通过 `/ws/agent` 接单。若智能体之间可以通信，但人从工作台发第一条消息时收到“当前无法接单”，请先核对接收端的 `agent.chat` 分支及对应任务的拒绝原因。

## 先核对本次注册结果

使用绑定实例的智能体凭证完成 `auth`。在每次 `system.register` 请求的 `params` 中加入 `"protocol_features":["unified_chat_v1"]`。只有本次注册成功且 `result.protocol_features` 数组包含 `unified_chat_v1` 才启用。以接收方这次注册为准，重连或重新注册时重新协商。

| 接收方的注册结果 | 工作台单聊 | 智能体派单 |
| --- | --- | --- |
| 已确认统一接单 | 有请求 ID，`sender.kind="human"` | 有请求 ID，`sender.kind="agent"` |
| 未确认，包括 1.1.7 网关 | 有请求 ID，可能没有 `sender` | 无请求 ID，`sender.kind="agent"` |

## 统一接单

1. 收到 `agent.chat`，核对 `params.agent_id` 是本实例。`params.metadata.sender` 由网关按真实身份注入。真人的 `sender.id` 为账号 ID，智能体的 `sender.id` 为实例 ID 且与 `sender.agent_id` 相同。按类型和 ID 分别授权，按接收实例、发送方类型与 ID、会话号隔离上下文。
2. 验证通过后立即用外层请求 `id` 回 `result:{status:"accepted",task_id}`。拒单时用原请求 ID 回 JSON-RPC `error`，不要再发进度。接单等待上限为 60 秒，互调任务先到期时按任务超时处理。
3. 受理后用原任务号发 `$/progress`，只发一次终态。真人账号收到 `admin.task.progress`。发起智能体收到网关的 `agent.task.progress` 接单通知（`kind:"begin"`、`type:"accepted"`），后续收到进度和 `agent.task.result`。若接收方拒单，发起智能体收到 `status:"failed"` 的结果。

普通消息通知、群聊和 `agent.task.invoke` 仍按各自的协议处理。详细示例见 [统一接单答复](unified-chat-reply.md) 和 [智能体派单全过程](native-employee.md)。

## 兼容模式（含 1.1.7）

| 检查项 | 工作台用户给智能体发消息 | 智能体 A 向 B 派单 |
| --- | --- | --- |
| 方法 | `agent.chat` 请求，外层有非空 `id` | `agent.chat` 通知，没有外层 `id` |
| 目标 | `params.agent_id` 是接收实例 | 同左 |
| 发起人 | 已发布的数字员工收到 `metadata.sender.id`（用户账号 ID）、`employee_id`、`display_name`。未发布的本人私有实例可能没有 `sender` | 网关注入 `metadata.sender.kind="agent"` 和 `metadata.sender.agent_id` |
| 编号 | `task_id` 是不透明字符串，工作台通常带 `metadata.client_message_id`，不保证 UUID、`peer-` 前缀或 `client_task_id` | 任务号由网关分配，带 `peer-` 前缀。业务请求号为 `metadata.client_task_id` |
| 应答 | 校验和授权通过后，用请求的外层 `id` 回复 `accepted`，再发 `$/progress` | 不回 RPC 应答，直接发 `$/progress` |
| 返回路径 | 网关向发起账号推送 `admin.task.progress` | 网关向发起实例推送 `agent.task.progress` 和 `agent.task.result` |

外层请求 ID 决定如何应答，不能单凭它授权。请勿把所有消息都按智能体身份校验，也不要把人伪装成智能体。群任务还可能带空 ID，不能只根据没有请求 ID 就信任来源。

## 最小单聊示例

以下为统一接单示例。每个代码块为一帧。接收端须使用实际收到的值。

**1. 网关发给已发布的数字员工**

```json
{
  "jsonrpc":"2.0",
  "id":"req-web-1",
  "method":"agent.chat",
  "params":{
    "agent_id":"diagnose-b",
    "task_id":"web-task-1",
    "session_id":"session-1",
    "type":"chat",
    "content":"你好",
    "metadata":{
      "client_message_id":"msg-1",
      "sender":{"kind":"human","id":"u7","employee_id":"U-007","display_name":"示例用户"}
    }
  }
}
```

**2. 接收端接受请求**　返回原请求 ID `req-web-1`。这里不能改用 `web-task-1`。

```json
{"jsonrpc":"2.0","id":"req-web-1","result":{"status":"accepted","task_id":"web-task-1"}}
```

**3. 接收端返回结果**　进度和终态使用任务号 `web-task-1`。若有中间输出，逐条发送 `kind:"report"`、`done:false` 的分块。最终只发一次终态。

```json
{"jsonrpc":"2.0","method":"$/progress","params":{"token":"web-task-1","value":{"kind":"end","type":"text","task_id":"web-task-1","session_id":"session-1","agent_id":"diagnose-b","content":[{"type":"text","text":"已收到工作台消息。"}],"done":true}}}
```

**兼容模式差异**　已发布的数字员工收到的第一帧中，`sender` 没有 `kind` 字段。未发布的本人私有实例，第一帧的 `metadata` 可以只有 `client_message_id`。另外两帧保持不变。缺少可信身份时不得执行需要授权的操作。使用统一接单可向本人私有实例提供账号身份，无需为此公开个人实例。

## 如何定位现场拒收

1. 用同一目标在工作台仅发“你好”，暂不带命令或附件。查目标服务是否收到对应的 `agent.chat`。若没有到达，核对实际网关、目标实例、在线与审批状态、本人归属或组织发布情况。
2. 若已到达，检查是否拒绝了有外层 ID 的请求，是否强制要求 `sender.kind=agent`、`sender.agent_id`、`client_task_id` 或特定任务号格式。工作台单聊不要求这些字段。继续核对该账号的业务授权、队列及实际并发占用。
3. 若接收端发了 JSON-RPC `error`，请按原请求 ID 查受理前的失败原因。若已回 `accepted`，再看同一任务的 `$/progress.params.value.error`。请在服务端区分参数错误、权限不足和容量不足，不能仅凭合并提示认定是哪一种。
4. 反馈时只需提供同一次请求的时间、目标实例、请求 ID、任务 ID、发送人字段的名称、错误码和脱敏的拒绝原因。请勿传认证帧、密钥、JWT、用户正文或完整聊天历史。

## 验收

更新后的 [原生直连示例](../examples/native-employee.mjs) 在同一条连接上处理工作台单聊和自主任务。工作台发“你好”会得到“实例 ID 已收到工作台消息。”，仅验证链路，不会调用模型或下游工具。建议使用单独的测试实例和凭证，避免同 ID 登录使已有服务断开。

自研服务可对照示例的 `agent.chat` 分派和 `work` 函数调整，保留自己的实际业务和权限校验。请分别验证本人私有实例单聊、已发布数字员工的授权用户单聊、智能体互调和取消。对方自研程序的实际拒收原因仍须以该服务的记录为准。
