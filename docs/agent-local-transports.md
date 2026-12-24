# 本地 Agent 传输接口

客户端 AgentClient 在受管电脑上连接网关，将调用转给本地 Agent 或适配程序。下文统称接收调用的一方为“服务”。服务负责业务逻辑、工具授权、上下文隔离和实际停止操作。

先按[接入指南](agent-access.md)完成设备配对和实例分配。完整的内容块及交互字段见[功能接口](agent-feature-api.md)。要自行维护网关连接，请读[网关协议](agent-gateway-api.md)。

## 1. 选用一种连接方式

| 品牌配置 | 连接由谁建立 | 本地服务如何收发数据 | 首次发现能力 |
| --- | --- | --- | --- |
| `conn_type=http`，`endpoint=http://127.0.0.1:9001` | 服务先监听，客户端发 HTTP 请求 | POST 普通 JSON，响应流为 SSE | `GET /capabilities` |
| `conn_type=stdio`，`launch_cmd=python3 "/opt/agent bridge/stdio-agent.py"` | 客户端拉起子进程 | stdin 收请求，stdout 发响应，每行一个 JSON-RPC 对象 | 初始化后发 `lifecycle.register` |
| `conn_type=ws`，`endpoint=ws://127.0.0.1:9002/agent` | 服务先监听，客户端发起 WebSocket 连接 | 每条文本消息一个 JSON-RPC 对象 | 同 stdio |

在连接器模式中，客户端依次采用本机实例覆盖、品牌下发参数、`-adapter` 与 `-local-agent` 兜底。本机覆盖和服务端目录变更可能触发适配器重建。`web`、`app` 是打开网页或应用的产品类型，不能作为这里的任务接口。

客户端的单实例启动分支目前仅接受 `-adapter http` 和 `-adapter stdio`。本地 WebSocket 应使用连接器模式并配置 `conn_type=ws`。不能把本地服务地址填到接入组织的网关地址字段。

下文命令在项目根目录执行。Python 示例只用标准库，WebSocket 示例需要 Node.js 和项目依赖 `ws` 8.x。示例仅监听本机回环地址，演示内容不调用真实业务系统。配对后的设备凭证由 AgentClient 保管。HTTP、stdio 和本地 WS 接口都不要求本地程序提交网关凭证。自行直连网关时，按[接入指南](agent-access.md)为每个实例申请智能体凭证。

### 一次任务如何关联

| 客户端发给服务的字段 | 接入方处理方式 |
| --- | --- |
| `task_id` | 每个任务的稳定字符串 ID。并发时按此值分流，同一任务的答复和取消沿用它 |
| `session_id` | 会话标识。按收到的值保存和回传，不要在应答中另造会话 ID |
| `context_id` | 可选的上下文标识。首次请求如有传入，请随输出回传 |
| `type`、`content` | 首次调用为 `chat`，正文为字符串。回复交互时 `type` 为 `respond` |
| `metadata` | 原始任务的扩展信息，可含附件、工作目录和发送人。客户端会在转发前检查非空 `workdir` 是否为终端上的目录 |
| `confirm_id`、`prompt_id`、`block_id` | 回复时带对应的交互 ID。表单操作还可携带 `action_id`，实际答案在 `response` 中 |

同一服务承载多个数字员工或多名用户时，按实例、网关确认的发送人和会话隔离工作状态。`respond` 不重复发送首次调用的 `metadata` 或 `context_id`，服务要从活动任务中恢复上下文，并核对会话和交互 ID。不要按最后收到的一条消息猜测答复归属。

## 2. HTTP 请求与 SSE 输出

启动 [HTTP 示例服务](../examples/http-agent.py)，保持该终端运行。

```bash
python3 examples/http-agent.py
```

另开终端执行以下命令。服务若使用其他端口，启动时传入端口号，并同步修改 `BASE`。

```bash
BASE=http://127.0.0.1:9001
curl -fsS "$BASE/capabilities"
curl -fsSN "$BASE/tasks" -H 'Content-Type: application/json' \
  --data '{"task_id":"t-http","session_id":"7df2154f-66df-49b2-bc6c-f83f87676284","type":"chat","content":"你好"}'
```

### 2.1 能力发现

客户端去掉基地址末尾的斜线，缺少 HTTP 协议头时补 `http://`，然后访问 `GET {BASE}/capabilities`。基地址可包含前缀，客户端在该前缀下拼接所有路径。建议配置完整协议头。

服务返回 2xx 和 JSON 对象。以下是示例服务的正文。

```json
{"capabilities":[{"type":"chat","name":"http-demo"}]}
```

字段缺失时适配器采用空数组。非成功状态码、无效 JSON 或初始化超时会使适配器启动失败。此方式没有 `lifecycle.initialize` 握手，也没有常驻的主动事件流。

### 2.2 创建任务

上面第二条 curl 对应的请求如下，正文是 UTF-8 的单个 JSON 对象。`Content-Length` 按该行实际字节数计算，不包括 Markdown 换行。

```http
POST /tasks HTTP/1.1
Host: 127.0.0.1:9001
Content-Type: application/json
Content-Length: 105

{"task_id":"t-http","session_id":"7df2154f-66df-49b2-bc6c-f83f87676284","type":"chat","content":"你好"}
```

示例响应如下。客户端要求 `200` 和可读取的响应体，收到响应头即可视为请求已接收。请尽快发送响应头，每次输出后立即刷新缓冲区。

```http
HTTP/1.0 200 OK
Content-Type: text/event-stream; charset=utf-8
Cache-Control: no-cache

data: {"jsonrpc":"2.0","method":"stream.chunk","params":{"task_id":"t-http","session_id":"7df2154f-66df-49b2-bc6c-f83f87676284","type":"text","content":[{"type":"text","text":"收到："}],"done":false}}

data: {"jsonrpc":"2.0","method":"stream.chunk","params":{"task_id":"t-http","session_id":"7df2154f-66df-49b2-bc6c-f83f87676284","type":"text","content":[{"type":"text","text":"你好"}],"done":true}}

```

- 每条事件写成 `data: `、单行 JSON 和两个换行。冒号后的空格必须保留。客户端逐行解析，忽略无效 JSON 和非 `stream.chunk` 消息，不合并多行 `data:`。正文内的换行应由 JSON 编码为 `\n`。
- HTTP 适配器会用请求中的值补齐缺少的任务、会话和上下文 ID。建议显式回传全部已有 ID。
- 发送唯一的 `done:true` 后结束响应体。客户端一直读到 EOF，仅发送终态但不结束响应会使该任务的读取循环继续等待。
- 接收前可用 HTTP 4xx/5xx 拒绝请求，客户端上报状态码。已开始流式输出后，失败应在原流发送 `done:true` 和 `error`。直接断流会产生“未收到结果”错误。

### 2.3 人工确认需要两个并发 HTTP 请求

先在终端 A 发起下面的请求并保留原连接。示例服务的确认等待时限为 60 秒。

```bash
curl -fsSN http://127.0.0.1:9001/tasks -H 'Content-Type: application/json' \
  --data '{"type":"chat","task_id":"t-confirm","session_id":"7df2154f-66df-49b2-bc6c-f83f87676284","content":"confirm"}'
```

原流中会出现类似的消息，`confirm_id` 由服务生成。

```text
data: {"jsonrpc":"2.0","method":"stream.chunk","params":{"type":"confirm_required","task_id":"t-confirm","session_id":"7df2154f-66df-49b2-bc6c-f83f87676284","confirm_id":"c-1","content":[{"type":"text","text":"是否显示示例值班安排？"}],"done":false}}

```

在终端 B 把 `c-1` 换成刚才收到的编号，向同一个 `POST /tasks` 发送答复。`decision` 可为 `allow`、`deny` 或 `cancel`。

```bash
curl -i http://127.0.0.1:9001/tasks -H 'Content-Type: application/json' \
  --data '{"type":"respond","task_id":"t-confirm","session_id":"7df2154f-66df-49b2-bc6c-f83f87676284","confirm_id":"c-1","response":{"decision":"allow"}}'
```

**第二次 POST 只作应答，后续内容必须写回终端 A 的原始 SSE 流。** 客户端的交互处理只等第二次请求被接收，不消费它的输出队列。服务应支持并发请求，按 `task_id` 找到原流并原子地完成交互。示例的第二次请求成功时返回 HTTP 200 和空正文，原流输出“示例排班：日班 A 组”并结束。使用 204 回应 `respond` 会被客户端视为失败。

### 2.4 取消和断线

重新执行终端 A 的确认请求，在等待期间改用以下命令取消。路径参数采用 `encodeURIComponent(task_id)` 编码，服务端解码一次。

```bash
curl -i -X POST http://127.0.0.1:9001/tasks/t-confirm/cancel
```

取消请求不带正文，示例返回 HTTP 204。客户端还会保留原流，允许服务发送 `confirm_cancelled` 和取消终态，5 秒后仍未结束则强制中断 HTTP 读取。实现时要把取消传给实际执行的工具，客户端断开读取并不能保证工具停止。

## 3. stdio 子进程与 JSONL

将 `conn_type` 设为 `stdio`，`launch_cmd` 设置为 Python 解释器和 [stdio 示例脚本](../examples/stdio-agent.py) 的绝对路径。客户端直接派生子进程，支持用单引号或双引号包裹含空格的参数。若需要 shell 语法，请显式启动对应解释器。Windows 的 `.cmd` 或 `.bat` 可用 `cmd /c` 包装。

标准输入和标准输出采用 UTF-8，每行只放一个完整 JSON-RPC 2.0 对象。发送每条响应和通知后立即 flush。日志只写 stderr，不能在 stdout 混入进度条、欢迎词或多行格式化 JSON。

### 3.1 启动与登记

下面四行按收发顺序排列。第 1、3 行由客户端发出，第 2、4 行由服务发出。

```jsonl
{"jsonrpc":"2.0","id":"init-1","method":"lifecycle.initialize","params":{"protocolVersion":"1.0.0","capabilities":{"chat":{},"streaming":{},"confirmations":{},"prompts":{}},"clientInfo":{"name":"agent-client","version":"1.0.0"},"agentInfo":{"agent_id":"oncall-01"}}}
{"jsonrpc":"2.0","id":"init-1","result":{"protocolVersion":"1.0.0","capabilities":{"chat":{},"streaming":{},"confirmations":{}},"serverInfo":{"name":"stdio-agent-example","version":"1.0.0"}}}
{"jsonrpc":"2.0","method":"lifecycle.initialized","params":{}}
{"jsonrpc":"2.0","method":"lifecycle.register","params":{"agent_id":"oncall-01","capabilities":[{"type":"chat","name":"stdio-demo","description":"示例对话与确认"}]}}
```

`agentInfo.agent_id` 存在时表示网关认可的实例 ID。服务回复初始化请求时应回显原 `id`，无法初始化时回复 JSON-RPC 错误。收到 `lifecycle.initialized` 后再发 `lifecycle.register`，以免登记被忽略。适配器预留最多 5 秒接收登记，没等到也可启动。托管模式的实例名称、品牌和初始能力由网关下发，客户端只从本地登记提取运行版本。单实例模式读取适配器的能力，空列表回退为通用对话能力。

### 3.2 创建任务、确认、结束

以下交互按实际收发顺序排列。第一行和第五行写入 stdin，其余行来自 stdout。示例中的 `c-1` 要替换为服务实际生成的确认 ID。

```jsonl
{"jsonrpc":"2.0","id":"t1","method":"task.create","params":{"type":"chat","task_id":"t1","session_id":"7df2154f-66df-49b2-bc6c-f83f87676284","content":"查看排班"}}
{"jsonrpc":"2.0","id":"t1","result":{"status":"accepted","task_id":"t1"}}
{"jsonrpc":"2.0","method":"stream.chunk","params":{"type":"text","task_id":"t1","content":[{"type":"text","text":"收到：查看排班"}],"done":false}}
{"jsonrpc":"2.0","method":"stream.chunk","params":{"type":"confirm_required","task_id":"t1","confirm_id":"c-1","content":[{"type":"text","text":"是否显示示例值班安排？"}],"done":false}}
{"jsonrpc":"2.0","id":"t1","method":"task.respond","params":{"type":"respond","task_id":"t1","session_id":"7df2154f-66df-49b2-bc6c-f83f87676284","confirm_id":"c-1","response":{"decision":"allow"}}}
{"jsonrpc":"2.0","id":"t1","result":{"status":"accepted","task_id":"t1","confirm_id":"c-1","decision":"allow"}}
{"jsonrpc":"2.0","method":"stream.chunk","params":{"type":"text","task_id":"t1","content":[{"type":"text","text":"示例排班：日班 A 组"}],"done":true}}
```

客户端对 `task.create` 与 `task.respond` 都用 `task_id` 作本地请求 `id`。服务回显请求 `id`，并在每条分块里明确携带 `params.task_id`。按任务维护独立队列，允许不同任务的输出交错。交互请求保持 `done:false`，后续答复沿用这一任务的输出队列。

### 3.3 用管道检查握手和取消

下面只包含写给子进程的消息。示例脚本收到文本后会等待确认，最后一条通知直接取消这次任务。

```bash
python3 -u examples/stdio-agent.py <<'JSONL'
{"jsonrpc":"2.0","id":"init-1","method":"lifecycle.initialize","params":{"protocolVersion":"1.0.0","clientInfo":{"name":"agent-client","version":"1.0.0"},"agentInfo":{"agent_id":"oncall-01"}}}
{"jsonrpc":"2.0","method":"lifecycle.initialized","params":{}}
{"jsonrpc":"2.0","id":"t2","method":"task.create","params":{"type":"chat","task_id":"t2","session_id":"7df2154f-66df-49b2-bc6c-f83f87676284","content":"查看排班"}}
{"jsonrpc":"2.0","method":"task.cancel","params":{"task_id":"t2","session_id":"7df2154f-66df-49b2-bc6c-f83f87676284"}}
JSONL
```

输出应包含初始化应答、登记、任务接收、文本、确认请求、撤销确认和唯一取消终态。`task.cancel` 是无 `id` 的通知，不回 RPC 结果。服务应先撤回仍待处理的确认，再发 `done:true` 和 `reason:"task_cancelled"`。

## 4. 本地 WebSocket 服务

启动 [WebSocket 示例服务](../examples/ws-agent.mjs)，在连接器的品牌或本机覆盖中选择 `ws`，地址填 `ws://127.0.0.1:9002/agent`。可在启动命令末尾指定其他端口。该路径由示例服务定义，客户端直接连接配置的完整 URL。

```bash
node examples/ws-agent.mjs
```

服务接受 WebSocket 升级后等待客户端发出 `lifecycle.initialize`。初始化、能力登记、任务应答及取消顺序同第 3 节。每条 WebSocket 文本消息承载一个 JSON 对象，直接发送，不加 `data: ` 前缀，不把多条 JSONL 合成一条消息。

在工作台发送 `prompt`，示例请求选择班次。客户端收到 `prompt_required` 后等待用户输入，选择“日班”时 `response` 是选项字符串。下面第一条消息来自服务，第二条来自客户端，第三、四条来自服务。

```jsonl
{"jsonrpc":"2.0","method":"stream.chunk","params":{"type":"prompt_required","task_id":"t-ws","prompt_id":"q-1","options":["日班","夜班"],"content":[{"type":"text","text":"查看哪个班次？"}],"done":false}}
{"jsonrpc":"2.0","id":"t-ws","method":"task.respond","params":{"type":"respond","task_id":"t-ws","session_id":"7df2154f-66df-49b2-bc6c-f83f87676284","prompt_id":"q-1","response":"日班"}}
{"jsonrpc":"2.0","id":"t-ws","result":{"status":"accepted","task_id":"t-ws"}}
{"jsonrpc":"2.0","method":"stream.chunk","params":{"type":"text","task_id":"t-ws","content":[{"type":"text","text":"已选择日班"}],"done":true}}
```

也可另开终端运行以下探针，直接检查本地 WS 服务。它会获取真实的 `prompt_id` 并选中首项，省去手动复制编号。

```bash
node --input-type=module <<'JS'
import WebSocket from 'ws'
const sock = new WebSocket('ws://127.0.0.1:9002/agent')
const ids = {task_id: 't-ws', session_id: '7df2154f-66df-49b2-bc6c-f83f87676284'}
const send = frame => sock.send(JSON.stringify({jsonrpc: '2.0', ...frame}))
sock.on('open', () => send({id: 'init-1', method: 'lifecycle.initialize', params: {
  protocolVersion: '1.0.0', clientInfo: {name: 'local-probe', version: '1.0.0'}
}}))
sock.on('message', data => {
  const m = JSON.parse(data.toString())
  console.log(m)
  if (m.error) return sock.close()
  if (m.id === 'init-1') send({method: 'lifecycle.initialized', params: {}})
  if (m.method === 'lifecycle.register') send({id: ids.task_id, method: 'task.create', params: {...ids, type: 'chat', content: 'prompt'}})
  if (m.method !== 'stream.chunk') return
  if (m.params.type === 'prompt_required') {
    send({id: ids.task_id, method: 'task.respond', params: {
      ...ids, type: 'respond', prompt_id: m.params.prompt_id, response: m.params.options[0]
    }})
  }
  if (m.params.done) sock.close()
})
JS
```

## 5. 应答、错误和超时

| 阶段 | HTTP | stdio 与 WebSocket |
| --- | --- | --- |
| 初始化 | 获取能力默认限 10 秒 | 等初始化响应默认限 10 秒。WS 升级握手另有独立的 10 秒时限 |
| 任务接收 | 收到 `200` 与响应体。无单独的 JSON-RPC 接收应答计时器 | 创建和回复默认在 30 秒内回同 ID 的 `result` 或 `error`。匹配的首个分块也可表示接收 |
| 用户取消或客户端任务超时 | POST 取消，最多等 5 秒再中止流读取 | 发 `task.cancel` 后等待任务终态或连接关闭。没有 HTTP 的 5 秒强断机制 |
| 异常断开 | 结束当前 HTTP 请求。能力查询成功不表示后续服务一直在线 | 关闭全部在途输出队列，仍在等应答的请求收到 `-32003`。托管实例仍在目标清单时，客户端安排重建 |

客户端启动前可设置以下选项。所有时限都是客户端自己的等待限制，网关和业务服务可以有独立的时限。

| 配置 | 默认 | 影响 |
| --- | --- | --- |
| `YWM_AGENT_INIT_TIMEOUT_MS` | 10000 毫秒 | 三种适配器初始化。有效正数按整数毫秒处理，范围限制在 1 到 60000 |
| `YWM_ACK_WAIT_MS` | 30000 毫秒 | stdio / WS 的任务应答等待。无显式应答且无分块时失败，错误码 `-32001` |
| `-task-timeout` 或 `AGENT_MANAGE_TASK_TIMEOUT` | 2 小时 | 从创建任务起计时，包含等待人工交互的时间。支持 `30m`、`2h` 等写法 |

### 5.1 接收前拒绝与接收后失败

对 stdio 或 WS，接收前使用原请求 ID 回 JSON-RPC 错误。以下是两种独立示例，分别表示拒绝参数和拒绝已失效的确认。

```jsonl
{"jsonrpc":"2.0","id":"t3","error":{"code":-32602,"message":"缺少查询日期"}}
{"jsonrpc":"2.0","id":"t4","error":{"code":-32000,"message":"确认已失效"}}
```

任务已接收后，应在原任务流报告失败。HTTP 将下一行包成 SSE 的 `data: ` 行，stdio 直接输出一行，WS 发送一条消息。

```jsonl
{"jsonrpc":"2.0","method":"stream.chunk","params":{"type":"text","task_id":"t5","error":"排班服务暂时不可用","done":true}}
```

`task.respond` 返回 `-32000` 时客户端视为答复与撤销发生竞争。其他显式业务拒绝如 `-32602` 会记入日志，原任务仍须自行收尾。连接中断或应答超时可使客户端上报终态错误。不要依赖连接关闭代替任务完成。

### 5.2 主动事件和兼容性

| 本地消息 | stdio / WS 中的效果 |
| --- | --- |
| `lifecycle.register` | 上报初始能力。托管实例的注册归属及名称仍由网关决定 |
| `lifecycle.status` | 上报实例状态。客户端将 `idle` 转换为 `online` 并转发 |
| `lifecycle.capabilities_updated` | 全量替换对应作用域的能力，带 `session_id` 时表示该会话的能力快照 |
| `event.notification` | 适配器能读取该事件，当前客户端不把它作为会话消息转发。需要用户看见的内容用 `stream.chunk` |
| `event.error`、`task.completed` | 兼容存量实现。携带有效的活动 `task_id` 时分别合成错误或成功终态，建议新实现直接发终态分块 |
| `task.invoke` | 有请求 ID 的受控群内委派。客户端向网关转发，回传原请求的结果或错误，子任务结果另用 `task.subtask_result` 通知 |

HTTP 无上述主动事件通道。旧版 WS 适配器可能把带活动 `task_id` 的状态或能力变化误判为任务终态。兼容旧版时，实例级变化不要附加任务 ID。任务进度始终使用 `stream.chunk`。

## 6. 联调排错

- **看到已连接但没有结果**。确认服务收到本地 `task.create` 或 HTTP `POST /tasks`，核对 `task_id`，检查 JSONL 行末换行、SSE 每帧刷新和唯一终态。WS 不接受把多个对象拼成一条消息。
- **确认后没有续流**。检查答复的交互 ID 和会话 ID。HTTP 要保持首次请求的输出流，并允许第二个并发 POST。stdio 与 WS 请保持同一任务队列，直到 `done:true`。
- **客户端已取消，业务仍在跑**。核对服务是否收到取消端点或通知，追踪执行中的工具、模型和子进程是否真正中断，再检查是否发出撤销通知和终态。
- **网络恢复后旧任务没有继续**。网关连接断开时客户端会取消在途任务。重新连接会恢复注册和实例同步，业务执行能否恢复需由服务自行设计。
