// JSON-RPC 2.0 based communication protocol used between the user page,
// gateway, agent client, and local agents.

export const VERSION = "2.0";

// Standard JSON-RPC 2.0 error codes.
export const ERR_PARSE_ERROR = -32700;
export const ERR_INVALID_REQUEST = -32600;
export const ERR_METHOD_NOT_FOUND = -32601;
export const ERR_INVALID_PARAMS = -32602;
export const ERR_INTERNAL_ERROR = -32603;

// Application specific error codes.
export const ERR_AGENT_NOT_FOUND = -32000;
export const ERR_AGENT_TIMEOUT = -32001;
export const ERR_TASK_CANCELLED = -32002;
export const ERR_LOCAL_AGENT_ERROR = -32003;
export const ERR_UNAUTHORIZED = -32004;
export const ERR_RATE_LIMITED = -32005;
export const ERR_ORCHESTRATION_VIOLATION = -32006; // 管理者编排违规（越权/递归/超限）

// Method names.
export const METHOD_LIFECYCLE_INITIALIZE = "lifecycle.initialize";
export const METHOD_LIFECYCLE_INITIALIZED = "lifecycle.initialized";
export const METHOD_LIFECYCLE_REGISTER = "lifecycle.register";
export const METHOD_LIFECYCLE_PING = "lifecycle.ping";
export const METHOD_LIFECYCLE_STATUS = "lifecycle.status";
export const METHOD_LIFECYCLE_CAPABILITIES_UPDATED = "lifecycle.capabilities_updated";

export const METHOD_REGISTER = "system.register";
export const METHOD_HEARTBEAT = "system.heartbeat";
export const METHOD_STATUS = "system.status";
export const METHOD_CAPABILITIES_UPDATED = "system.capabilities_updated";

// 首帧认证：连接建立后第一条消息（query 凭证之外的安全通道，
// 避免 token/设备密钥进反代 access log 与浏览器历史）
export const METHOD_AUTH = "auth";
export const AUTH_TIMEOUT_MS = 10_000;

export interface AuthParams {
  token?: string; // JWT（/ws/admin 与 /ws/agent 均可）
  key?: string; // 接入凭证（仅 /ws/agent）
}

// Only an instance-scoped credential can supply registration defaults.
// The endpoint generation, key ID, owner and local launch details stay private.
export interface BoundAgentProfile {
  agent_id: string;
  brand_id: string | null;
  brand_name: string | null;
  name: string;
  capabilities: Capability[];
  approval_status: "approved" | "pending";
}

export type AuthResult = { status: "ok" } | ({ status: "ok" } & BoundAgentProfile);

export const METHOD_AGENT_CHAT = "agent.chat";
export const METHOD_AGENT_CANCEL = "agent.cancel";
export const METHOD_AGENT_RESPOND = "agent.respond";

// Autonomous traffic stays on the device channel. No user JWT, group or parent task.
export const METHOD_PEER_DIRECTORY = "agent.directory.list";
export const METHOD_PEER_MESSAGE_SEND = "agent.message.send";
export const METHOD_PEER_MESSAGE_LIST = "agent.message.list";
export const METHOD_PEER_MESSAGE_HISTORY = "agent.message.history";
export const METHOD_PEER_MESSAGE_READ = "agent.message.read";
export const METHOD_PEER_MESSAGE_RECEIVED = "agent.message.received";
export const METHOD_PEER_TASK_CREATE = "agent.task.create";
export const METHOD_PEER_TASK_GET = "agent.task.get";
export const METHOD_PEER_TASK_CANCEL = "agent.task.cancel";
export const METHOD_PEER_TASK_PROGRESS = "agent.task.progress";

export const METHOD_ADMIN_AGENT_LIST = "admin.agentList";
export const METHOD_ADMIN_AGENT_EVENT = "admin.agent.event";
export const METHOD_ADMIN_PROGRESS = "admin.task.progress";

export const METHOD_PROGRESS = "$/progress";

export const METHOD_TASK_CREATE = "task.create";
export const METHOD_TASK_CANCEL = "task.cancel";
export const METHOD_TASK_RESPOND = "task.respond";
export const METHOD_TASK_LIST = "task.list";
export const METHOD_TASK_CHANGED = "task.changed";
export const METHOD_TASK_INVOKE = "task.invoke";                // 本地 Agent → AgentClient：管理者编排发起
export const METHOD_TASK_SUBTASK_RESULT = "task.subtask_result"; // AgentClient → 本地 Agent：子任务结果回推

export const METHOD_SESSION_LIST = "session.list";
export const METHOD_SESSION_INFO = "session.info";
export const METHOD_SESSION_CREATE = "session.create";
export const METHOD_SESSION_RENAME = "session.rename";
export const METHOD_SESSION_DELETE = "session.delete";
export const METHOD_SESSION_CLEAR = "session.clear";
export const METHOD_SESSION_CHANGED = "session.changed";
export const METHOD_SESSION_SET_WORKDIR = "session.set_workdir";
export const METHOD_MESSAGE_LIST = "message.list";

// 群组：一个会话内与多个 agent 沟通，@提及 路由
export const METHOD_GROUP_CREATE = "group.create";
export const METHOD_GROUP_LIST = "group.list";
export const METHOD_GROUP_DETAIL = "group.detail";
export const METHOD_GROUP_ADD = "group.add";
export const METHOD_GROUP_REMOVE = "group.remove";
export const METHOD_GROUP_RENAME = "group.rename";
export const METHOD_GROUP_SET_MANAGER = "group.set_manager";
export const METHOD_GROUP_SET_DELEGATES = "group.set_delegates";
export const METHOD_GROUP_DELETE = "group.delete";
export const METHOD_GROUP_RUN = "group.run"; // 声明式运行模板（round_robin/debate/pipeline）

// 管理者 agent 编排（A2A）：管理者 agent 经 agent 通道调用群内其他 agent
export const METHOD_AGENT_TASK_INVOKE = "agent.task.invoke";  // manager agent → gateway
export const METHOD_AGENT_TASK_RESULT = "agent.task.result";  // gateway → manager agent（notification）

// 编排子任务运行记录（durable run tree）：owner 范围查询派发树/审计
export const METHOD_RUN_LIST = "run.list";

export const METHOD_USER_LIST = "user.list";
export const METHOD_DIRECTORY_LIST = "directory.list";
export const METHOD_DIRECTORY_SET = "directory.set";
export const METHOD_DIRECTORY_REMOVE = "directory.remove";
export const METHOD_DIRECTORY_CHANGED = "directory.changed";
export const METHOD_DIRECTORY_PRESENCE = "directory.presence";
export const METHOD_DIRECT_LIST = "direct.list";
export const METHOD_DIRECT_HISTORY = "direct.history";
export const METHOD_DIRECT_SEND = "direct.send";
export const METHOD_DIRECT_READ = "direct.read";
export const METHOD_DIRECT_CHANGED = "direct.changed";
export const METHOD_USER_CREATE = "user.create";
export const METHOD_USER_DISABLE = "user.disable";
export const METHOD_USER_RESET_PASSWORD = "user.reset_password";
export const METHOD_USER_CHANGE_PASSWORD = "user.change_password";
export const METHOD_USER_SET_ROLE = "user.set_role";
export const METHOD_USER_DELETE = "user.delete";

// 管理后台（均要求 admin 角色）
export const METHOD_AGENT_LIST = "agent.list";
export const METHOD_AGENT_DISCONNECT = "agent.disconnect";
export const METHOD_AGENT_REASSIGN = "agent.reassign";
export const METHOD_ADMIN_OVERVIEW = "admin.overview";

// 品牌目录（admin 维护）与注册审批
export const METHOD_BRAND_LIST = "brand.list";
export const METHOD_BRAND_CREATE = "brand.create";
export const METHOD_BRAND_UPDATE = "brand.update";
export const METHOD_BRAND_DELETE = "brand.delete";
export const METHOD_PRODUCT_PUSH = "product.push"; // admin → 网关 → 各 connector：远程触发产品更新
export const METHOD_AGENT_APPROVE = "agent.approve";
export const METHOD_AGENT_REJECT = "agent.reject";

// 连接器（connector）：AgentClient 纯服务模式，agent 实例在页面上分配
export const METHOD_CONNECTOR_HELLO = "connector.hello"; // client → gateway
export const METHOD_CONNECTOR_LIST = "connector.list";   // admin RPC
export const METHOD_CONNECTOR_SYNC = "connector.sync";   // gateway → client，全量目标 agent 集
export const METHOD_AGENT_ASSIGN = "agent.assign";       // 页面分配 agent 实例
export const METHOD_AGENT_REMOVE = "agent.remove";       // 页面移除 agent 实例
export const METHOD_AGENT_RESTART = "agent.restart";     // 页面重启 connector 托管实例（agent_id 不变）
export const METHOD_CONNECTOR_RESTART = "connector.restart"; // gateway → client，重建指定实例子进程
export const METHOD_AGENT_SET_NICKNAME = "agent.set_nickname"; // 用户给自有 agent 设备注名（空=清除）

// 配对接入：配对码（owner 生成时绑定）→ connector.pair → 审批 → 下发设备密钥
export const METHOD_PAIRING_CREATE = "pairing.create";     // 用户 RPC：生成一次性接入码
export const METHOD_PAIRING_LIST = "pairing.list";         // 用户 RPC：列自己的码
export const METHOD_PAIRING_DELETE = "pairing.delete";     // 用户 RPC：作废自己的码
export const METHOD_CONNECTOR_PAIR = "connector.pair";     // client → gateway（无凭证，凭码）
export const METHOD_CONNECTOR_PENDING_LIST = "connector.pending.list";   // admin RPC
export const METHOD_CONNECTOR_APPROVE = "connector.approve";             // admin RPC：发密钥
export const METHOD_CONNECTOR_REJECT = "connector.reject";               // admin RPC
export const METHOD_CONNECTOR_CREDENTIAL = "connector.credential";       // gateway → client 推送

// 设备密钥（普通用户管理自己的，admin 可管理全员的）
export const METHOD_DEVICE_KEY_CREATE = "device_key.create";
export const METHOD_DEVICE_KEY_LIST = "device_key.list";
export const METHOD_DEVICE_KEY_REVOKE = "device_key.revoke";

// Content item types.
export const CONTENT_TYPE_TEXT = "text";
export const CONTENT_TYPE_IMAGE = "image";
export const CONTENT_TYPE_RESOURCE = "resource";

// Stream chunk types emitted by local agents.
export const CHUNK_TYPE_TEXT = "text";
export const CHUNK_TYPE_THINKING = "thinking";
export const CHUNK_TYPE_ACTION = "action";
export const CHUNK_TYPE_RESULT = "result";
export const CHUNK_TYPE_CONFIRM_REQUIRED = "confirm_required";
export const CHUNK_TYPE_PROMPT_REQUIRED = "prompt_required";
export const CHUNK_TYPE_BLOCK_REQUIRED = "block_required";
export const CHUNK_TYPE_ARTIFACT = "artifact";
// Notification-only (id:null): shim 补发，告诉前端撤销某个待决确认框。
// 触发场景：用户点停止（task_cancelled）、同轮其它操作触发中断（interrupted）、
// ywcoder 子进程异常退出（agent_exited，shim 兜底）。前端收到即关框，幂等。
export const CHUNK_TYPE_CONFIRM_CANCELLED = "confirm_cancelled";
export const CONFIRM_CANCEL_REASON_TASK_CANCELLED = "task_cancelled";
export const CONFIRM_CANCEL_REASON_INTERRUPTED = "interrupted";
export const CONFIRM_CANCEL_REASON_AGENT_EXITED = "agent_exited";

// task.respond 的归一裁决值，前端按钮和 shim 返回都用这三个。
export const RESPOND_DECISION_ALLOW = "allow";
export const RESPOND_DECISION_DENY = "deny";
export const RESPOND_DECISION_CANCEL = "cancel";

// Progress kinds, matching LSP partial result semantics.
export const PROGRESS_KIND_BEGIN = "begin";
export const PROGRESS_KIND_REPORT = "report";
export const PROGRESS_KIND_END = "end";

// Agent status values.
export const AGENT_STATUS_ONLINE = "online";
export const AGENT_STATUS_OFFLINE = "offline";
export const AGENT_STATUS_BUSY = "busy";
export const AGENT_STATUS_IDLE = "idle";

export interface ErrorObject {
  code: number;
  message: string;
  data?: unknown;
}

export interface Message {
  jsonrpc: string;
  id?: string;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: ErrorObject;
}

export function newRequest(id: string, method: string, params: unknown): Message {
  return { jsonrpc: VERSION, id, method, params };
}

export function newNotification(method: string, params: unknown): Message {
  return { jsonrpc: VERSION, method, params };
}

export function newResponse(id: string, result: unknown): Message {
  return { jsonrpc: VERSION, id, result };
}

export function newErrorResponse(id: string, code: number, message: string, data?: unknown): Message {
  const error: ErrorObject = { code, message };
  if (data !== undefined && data !== null) error.data = data;
  return { jsonrpc: VERSION, id, error };
}

export function decodeParams<T>(msg: Message): T {
  return (msg.params ?? {}) as T;
}

export function isNotification(msg: Message): boolean {
  return msg.id === undefined || msg.id === "";
}

export interface Capability {
  type: string;
  name: string;
  description?: string;
  metadata?: Record<string, unknown>;
}

export interface PlatformInfo {
  os: string;
  arch: string;
  hostname?: string;
}

export interface Resource {
  uri: string;
  mimeType?: string;
  text?: string;
  blob?: string;
}

export interface ContentItem {
  type: string;
  text?: string;
  data?: string;
  mimeType?: string;
  resource?: Resource;
}

export function textContent(text: string): ContentItem[] {
  return [{ type: CONTENT_TYPE_TEXT, text }];
}

export interface ClientServerInfo {
  name: string;
  version: string;
}

// C3：网关认可的本 Agent 实例 ID，随 lifecycle.initialize 下发给本地 Agent。
// shim 做群管理者受信判断（metadata.group.manager_agent_id === agent_id）时以此为准，
// 不能用 lifecycle.register 中的自报名代替。
export interface InitializeAgentInfo {
  agent_id: string;
}

export interface InitializeParams {
  protocolVersion: string;
  capabilities?: Record<string, unknown>;
  clientInfo: ClientServerInfo;
  agentInfo?: InitializeAgentInfo;
}

export interface InitializeResult {
  protocolVersion: string;
  capabilities?: Record<string, unknown>;
  serverInfo: ClientServerInfo;
}

export interface RegisterParams {
  agent_id: string;
  name?: string;
  version?: string;
  description?: string;
  capabilities: Capability[];
  platform?: PlatformInfo;
  brand_id?: string; // 治理模式下必填；name/capabilities 以品牌目录为准被网关覆盖
}

// Transport features are negotiated per connection, not brand capabilities.
export const UNIFIED_CHAT_V1 = "unified_chat_v1";
export type AgentRegisterRequest = Partial<RegisterParams> & { protocol_features?: string[] };

export interface RegisterResult {
  status: string;
  server_time: string;
  protocol_features?: string[];
}

export interface PingParams {
  timestamp: string;
}

export interface PingResult {
  timestamp: string;
}

export interface LifecycleStatusParams {
  status: string;
  task_id?: string;
  message?: string;
}

export interface LifecycleCapabilitiesUpdatedParams {
  // C1 两级作用域：不带 session_id = Agent 全局能力全量快照；
  // 带 session_id = 该 session/workdir 的命令与技能全量快照。
  session_id?: string;
  capabilities: Capability[];
}

export interface HeartbeatParams {
  agent_id?: string;
  timestamp: string;
}

export interface StatusParams {
  agent_id: string;
  status: string;
  task_id?: string;
  session_id?: string;
  message?: string;
}

export interface CapabilitiesUpdatedParams {
  agent_id: string;
  // C1：来自本地 Agent 的可选 session_id，标记该快照属于哪个 session/workdir
  session_id?: string;
  capabilities: Capability[];
}

export interface AgentInfo {
  id: string;
  owner_id?: string;
  name?: string;
  status: string;
  capabilities: Capability[];
  platform?: PlatformInfo;
  last_heartbeat?: string;
  // 品牌治理：注册时由网关按品牌行覆盖/补充
  brand_id?: string | null;
  brand_name?: string | null;
  logo_url?: string | null;
  approval_status?: string; // approved | pending | rejected（开放模式下恒 approved）
  // 用户对自有 agent 的备注名（按 owner 私有；推送时普通用户帧带本人昵称，admin 共享帧不含）
  nickname?: string | null;
}

export interface AgentListParams {
  agents: AgentInfo[];
}

export interface AgentEventParams {
  event: string;
  agent_id: string;
  timestamp: string;
}

export interface TaskCreateParams {
  agent_id?: string; // 群聊路径（group_id 存在）可省略
  task_id: string;
  session_id?: string;
  context_id?: string;
  group_id?: string; // 群聊：消息路由到群内被 @ 的成员
  mentions?: string[]; // 目标 agent id 列表；"all" 表示 @全体
  type: string;
  content: string;
  metadata?: Record<string, unknown>;
}

export interface TaskAcceptResult {
  status: string;
  task_id: string;
}

export interface TaskCancelParams {
  agent_id?: string; // 群聊路径（group_id 存在）可省略
  task_id: string;
  session_id?: string;
  group_id?: string; // 群聊任务：批量取消 fan-out 派生任务与编排子任务
}

export interface TaskCancelResult {
  task_id: string;
  status: string;
}

export interface TaskRespondParams {
  agent_id: string;
  task_id: string;
  session_id?: string;
  confirm_id?: string;
  prompt_id?: string;
  block_id?: string;
  action_id?: string;
  // 决策对象；旧实现可能仍传 boolean/string，shim 自行兼容归一为 allow/deny/cancel。
  response?: RespondDecision | boolean | string | unknown;
}

// 用户审批结果的归一格式。message 可选，用于填拒绝理由等。
export interface RespondDecision {
  decision: typeof RESPOND_DECISION_ALLOW | typeof RESPOND_DECISION_DENY | typeof RESPOND_DECISION_CANCEL;
  message?: string;
}

// task.respond 的返回值，shim 原样返回，gateway 透传。confirm_id 不存在/已回复/已撤销 → -32000。
// decision 可选——旧 shim 可能传 boolean/string/无法识别的值，normalizeDecision 兜底返回 undefined。
export interface TaskRespondResult {
  task_id: string;
  session_id?: string;
  confirm_id?: string;
  status: "accepted";
  decision?: typeof RESPOND_DECISION_ALLOW | typeof RESPOND_DECISION_DENY | typeof RESPOND_DECISION_CANCEL;
}

export interface TaskCompleteResult {
  task_id: string;
  status: string;
  summary?: string;
}

export type ChatSender = { id: string; display_name: string; employee_id?: string } & (
  { kind: "human" } | { kind: "agent"; agent_id: string }
);

export interface AgentChatParams {
  task_id: string;
  session_id?: string;
  context_id?: string;
  type: string;
  content: string;
  metadata?: Record<string, unknown>;
  agent_id?: string; // connector 多 agent 托管时由网关注入，client 据此分派
}

export interface AgentCancelParams {
  task_id: string;
  session_id?: string;
  agent_id?: string; // connector 分派用（网关注入）
}

export interface AgentRespondParams {
  task_id: string;
  session_id?: string;
  confirm_id?: string;
  prompt_id?: string;
  block_id?: string;
  action_id?: string;
  response?: unknown;
  agent_id?: string; // connector 分派用（网关注入）
}

export interface ProgressValue {
  kind: string;
  type?: string;
  agent_id: string;
  task_id: string;
  session_id?: string;
  context_id?: string;
  content?: ContentItem[];
  name?: string;
  arguments?: Record<string, unknown>;
  confirm_id?: string;
  prompt_id?: string;
  options?: string[];
  block_id?: string;
  blocks?: unknown;
  percentage?: number;
  done?: boolean;
  error?: string;
  reason?: string;
}

export interface ProgressParams {
  token: string;
  value?: ProgressValue;
}

export interface AdminProgressParams {
  task_id: string;
  type?: string;
  agent_id: string;
  session_id?: string;
  context_id?: string;
  group_id?: string; // 群聊任务：归属群
  parent_task_id?: string; // 管理者编排：发起 invoke 的父任务
  content?: ContentItem[];
  name?: string;
  arguments?: Record<string, unknown>;
  confirm_id?: string;
  prompt_id?: string;
  options?: string[];
  block_id?: string;
  blocks?: unknown;
  percentage?: number;
  done?: boolean;
  error?: string;
  reason?: string;
}

export interface ChatMessage {
  role: string;
  content: string;
}

export interface SessionInfo {
  id: string;
  agent_id: string;
  title: string;
  workdir?: string | null; // 会话绑定的工作目录（task.create 时注入 metadata.workdir）
  created_at: number;
  updated_at: number;
  message_count?: number;
  preview?: string; // 最后一条消息摘要（session.list 下发）
  history_version?: number; // 会话记录变更版本；条件读取使用
}

export interface SessionListParams {
  agent_id?: string;
  if_version?: string;
}

export interface SessionListResult {
  sessions: SessionInfo[];
  version?: string;
  not_modified?: boolean;
}

export interface SessionInfoParams {
  id: string;
  if_version?: number;
}

export interface SessionInfoResult {
  has_active_tasks?: boolean;
  session?: SessionInfo;
  deleted?: boolean;
  not_modified?: boolean;
  history_version?: number;
}

export interface SessionCreateParams {
  id?: string;
  agent_id: string;
  title?: string;
  workdir?: string;
}

export interface SessionSetWorkdirParams {
  id: string;
  workdir: string; // 空串 = 解绑
}

export interface SessionRenameParams {
  id: string;
  title: string;
}

export interface SessionDeleteParams {
  id: string;
}

export interface SessionChangedParams {
  session_id: string;
  agent_id?: string;
  deleted?: boolean;
  messages_cleared?: boolean;
}

export interface ActiveSessionTask {
  task_id: string;
  session_id: string;
  agent_id: string;
  group_id?: string;
  parent_task_id?: string;
  created_at: number;
  content: { chunks: LocalAgentChunk[] };
  status: "running" | "waiting";
}

// Owner-scoped global work queue. Summaries never contain message/tool payloads.
export interface TaskSummary {
  task_id: string;
  session_id: string;
  agent_id: string;
  group_id?: string;
  parent_task_id?: string;
  created_at: number;
  updated_at: number;
  status: "running" | "waiting";
  waiting_count: number;
}

export interface TaskListParams {
  status?: "active" | "running" | "waiting";
  limit?: number;
  cursor?: string;
  if_version?: string;
}

export interface TaskListResult {
  tasks: TaskSummary[];
  counts: { running: number; waiting: number };
  version: string;
  not_modified?: boolean;
  next_cursor?: string;
}

export interface TaskChangedParams {
  task_id: string;
  session_id: string;
  removed?: boolean;
}

export interface MessageListParams {
  session_id: string;
  limit?: number;
  before?: number;
  before_id?: string; // Stable tie-breaker for messages sharing a millisecond timestamp.
  if_version?: number; // Only used for latest history; active tasks always return a full snapshot.
}

export interface StoredMessage {
  id: string;
  session_id: string;
  agent_id: string;
  role: string;
  content: unknown; // 反序列化后的消息体（{text, attachments?} 或 {chunks}）
  task_id?: string | null;
  created_at: number;
}

export interface MessageListResult {
  messages: StoredMessage[];
  total: number;
  active_tasks: ActiveSessionTask[];
  history_version?: number;
  not_modified?: boolean;
}

export interface UserInfo {
  id: string;
  name: string;
  role: string;
  disabled: boolean;
  created_at: number;
  last_login_at: number | null;
}

export interface UserListParams {
  query?: string;
  limit?: number;
  offset?: number;
}

export interface UserListResult {
  users: UserInfo[];
  total: number;
}

export interface UserSetRoleParams {
  id: string;
  role: string; // "admin" | "user"
}

export interface AdminAgentInfo extends AgentInfo {
  first_seen: number;
  last_seen: number;
  online: boolean;
  last_ip?: string | null;
  connector_id?: string | null;
}

export interface AdminAgentListParams {
  owner_id?: string;
  status?: string; // online | busy | offline
  query?: string;
  limit?: number;
  offset?: number;
}

export interface AdminAgentListResult {
  agents: AdminAgentInfo[];
  total: number;
}

export interface AgentDisconnectParams {
  agent_id: string;
}

export interface AgentReassignParams {
  agent_id: string;
  owner_id: string;
}

export interface OverviewResult {
  users_total: number;
  agents_total: number;
  agents_online: number;
  users_connected: number;
  tasks_active: number;
}

export interface DeviceKeyCreateParams {
  name: string;
  agent_id?: string;
  brand_id?: string;
  owner_id?: string; // 仅 admin 可代他人创建
}

export interface DeviceKeyCreateResult {
  id: string;
  agent_id?: string;
  brand_id?: string | null;
  brand_name?: string | null;
  approval_status?: string;
  key: string; // 明文仅此一次返回
}

export interface DeviceKeyInfo {
  id: string;
  agent_id?: string;
  brand_id?: string | null;
  brand_name?: string | null;
  connector_id?: string;
  owner_id: string;
  name: string;
  created_at: number;
  last_used_at: number | null;
  disabled: boolean;
}

export interface DeviceKeyListParams {
  owner_id?: string; // 仅 admin 可查看他人
}

export interface DeviceKeyListResult {
  keys: DeviceKeyInfo[];
}

export interface DeviceKeyRevokeParams {
  id: string;
}

export interface UserCreateParams {
  name: string;
  password: string;
  role?: string; // "admin" | "user"，默认 user
  id?: string; // 手动指定用户 ID；缺省自动生成 UUID。须匹配 /^[A-Za-z0-9._-]{1,64}$/
}

export interface UserDisableParams {
  id: string;
  disabled: boolean;
}

export interface UserDeleteParams {
  id: string;
}

export interface UserResetPasswordParams {
  id: string;
  password: string;
}

export interface UserChangePasswordParams {
  old_password: string;
  new_password: string;
}

// ---- 品牌目录与注册审批 ----

export interface BrandInfo {
  id: string;
  name: string;
  description: string;
  logo_url: string | null;
  capabilities: Capability[];
  conn_type: string; // stdio | http | ws：托管实例与本地服务的连接方式；web | app：产品型（打开网页/独立应用，不托管）
  launch_cmd: string | null; // conn_type=stdio：本地服务启动命令
  endpoint: string | null; // conn_type=http/ws：本地服务地址
  disabled: boolean;
  created_at: number;
  updated_at: number;
}

export interface BrandListResult {
  brands: BrandInfo[];
}

export interface BrandCreateParams {
  name: string;
  description?: string;
  logo_url?: string | null;
  capabilities?: Capability[];
  conn_type?: string; // 默认 stdio
  launch_cmd?: string | null;
  endpoint?: string | null;
}

export interface BrandUpdateParams {
  id: string;
  name: string;
  description?: string;
  logo_url?: string | null;
  capabilities?: Capability[];
  conn_type?: string;
  launch_cmd?: string | null;
  endpoint?: string | null;
  disabled?: boolean;
}

export interface BrandDeleteParams {
  id: string;
}

export interface AgentApprovalParams {
  agent_id: string;
}

// ---- 连接器（connector）----

export interface ConnectorHelloParams {
  connector_id: string;
  platform?: PlatformInfo;
  version?: string;
}

export interface ConnectorInfo {
  id: string;
  owner_id: string;
  platform?: PlatformInfo;
  ip?: string;
  agents: number; // 当前承载的 agent 数
  last_heartbeat: string;
}

export interface ConnectorListResult {
  connectors: ConnectorInfo[];
}

// connector.sync 的全量目标集条目
export interface ConnectorSyncAgent {
  agent_id: string;
  brand_id: string;
  name: string;
  capabilities: Capability[];
  conn_type?: string; // stdio | http | ws | web | app（品牌定义），缺省按 launch_cmd 推断
  launch_cmd?: string; // stdio：本地服务启动命令
  endpoint?: string; // http/ws：本地服务地址
}

export interface ConnectorSyncParams {
  agents: ConnectorSyncAgent[];
}

export interface AgentAssignParams {
  connector_id: string;
  brand_id: string;
  name?: string; // 可选自定义后缀/名称，默认 <brand>-<短id>
}

export interface AgentAssignResult {
  agent_id: string;
  status: string;
}

export interface AgentRemoveParams {
  agent_id: string;
}

export interface AgentRestartParams {
  agent_id: string;
}

export interface ConnectorRestartParams {
  agent_id: string; // 重建该实例的本地子进程，agent_id 不变
}

export interface AgentSetNicknameParams {
  agent_id: string;
  nickname?: string; // 空 = 清除，回退 name
}

export interface AgentSetNicknameResult {
  status: "ok";
  nickname: string | null;
}

// ---- 配对接入 ----

export interface PairingCodeCreateParams {
  owner_id?: string; // 仅 admin 可代他人生成，默认自己
  ttl_seconds?: number; // 默认 86400（24h）
}

export interface PairingCodeCreateResult {
  id: string;
  code: string; // 明文仅此一次返回
  owner_id: string;
  expires_at: number;
}

export interface PairingCodeInfo {
  id: string;
  owner_id: string;
  expires_at: number;
  used_at: number | null;
  created_at: number;
}

export interface PairingCodeListResult {
  codes: PairingCodeInfo[];
}

export interface PairingCodeDeleteParams {
  id: string;
}

// Only the initial asynchronous submission needs the one-time code.
export interface ConnectorPairParams {
  code?: string;
  claim_key?: string;
  cancel?: boolean;
  connector_id: string;
  platform?: PlatformInfo;
  version?: string;
}

export interface ConnectorPairResult {
  status: "pending" | "approved" | "rejected" | "expired" | "revoked" | "cancelled";
  request_id?: string;
  expires_at?: number;
}

// Persistent requests and legacy live connections share the approval list.
export interface PendingConnectorInfo {
  request_id?: string;
  expires_at?: number;
  asynchronous?: boolean;
  connector_id: string;
  owner_id: string; // 配对码归属用户，批准后密钥归该用户
  code_id: string;
  platform?: PlatformInfo;
  version?: string;
  ip?: string;
  paired_at: number;
}

export interface ConnectorPendingListResult {
  connectors: PendingConnectorInfo[];
}

export interface ConnectorApproveParams {
  connector_id: string;
  request_id?: string;
}

// 批准后网关推送给 client 的凭证，client 落盘后凭 key 走 connector.hello
export interface ConnectorCredentialParams {
  connector_id: string;
  key: string; // 设备密钥明文，仅此一次
}

export interface LocalAgentRequest {
  task_id?: string;
  session_id?: string;
  context_id?: string;
  type: string;
  content?: string;
  history?: ChatMessage[];
  reference_task_ids?: string[];
  confirm_id?: string;
  prompt_id?: string;
  block_id?: string;
  action_id?: string;
  response?: unknown;
  metadata?: Record<string, unknown>;
}

export interface LocalAgentChunk {
  type: string;
  task_id?: string;
  session_id?: string;
  context_id?: string;
  content?: ContentItem[];
  name?: string;
  arguments?: Record<string, unknown>;
  confirm_id?: string;
  prompt_id?: string;
  options?: string[];
  block_id?: string;
  blocks?: unknown;
  percentage?: number;
  done?: boolean;
  error?: string;
  reason?: string;
}

export function rfc3339Now(): string {
  return new Date().toISOString();
}

// ---- 群组（多 agent 会话）与管理者编排 ----

export interface GroupInfo {
  id: string;
  name: string;
  manager_agent_id: string | null;
  delegate_agent_ids: string[]; // 管理者之外可发起编排的成员（授权矩阵）
  agent_ids: string[];
  created_at: number;
}

export interface GroupCreateParams {
  name: string;
  agent_ids: string[];
  manager_agent_id?: string | null;
}

export interface GroupCreateResult {
  group_id: string;
}

export interface GroupListResult {
  groups: GroupInfo[];
}

export interface GroupDetailParams {
  group_id: string;
}

export interface GroupDetailResult {
  group: GroupInfo;
}

export interface GroupAddParams {
  group_id: string;
  agent_id: string;
}

export interface GroupRemoveParams {
  group_id: string;
  agent_id: string;
}

export interface GroupRenameParams {
  group_id: string;
  name: string;
}

export interface GroupSetManagerParams {
  group_id: string;
  manager_agent_id: string | null; // null = 取消管理者
}

export interface GroupSetDelegatesParams {
  group_id: string;
  agent_ids: string[]; // 整组替换；须为群成员；空数组 = 清空全部授权
}

// ---- 声明式运行模板（group.run）：常见协作模式一次配置跑完 ----

// 自定义步骤：pipeline 模式或 preset 展开后的执行单元
export interface GroupRunStep {
  run: string | string[]; // 目标成员（单个或多个，多个 = fan-out 并行）
  content: string; // 本步指令（ preset 模式由网关生成）
  collect?: "all" | "first"; // 多目标时的收集策略（缺省 all）
  timeout_ms?: number; // 本步超时覆盖
}

export interface GroupRunParams {
  group_id: string;
  session_id?: string; // 复用群会话（缺省新建）
  preset?: "round_robin" | "debate" | "pipeline"; // 预设模板
  topic?: string; // preset 模式的主题/任务描述
  rounds?: number; // round_robin/debate 轮数（默认 2，1~4）
  steps?: GroupRunStep[]; // pipeline 模式的自定义步骤（与 preset 二选一）
  metadata?: Record<string, unknown>;
}

export interface GroupRunResult {
  run_id: string;
  status: "running" | "completed" | "failed";
  task_ids: string[]; // 全部步骤任务 id（按执行顺序）
  error?: string; // 失败原因（哪个步骤、什么错误）
}

export interface GroupDeleteParams {
  group_id: string;
}

// 编排子任务运行记录（run.list）
export interface RunListParams {
  parent_task_id?: string; // 按父任务查派发树
  session_id?: string; // 按会话（群会话）查审计
  limit?: number; // 默认 200，上限 500
}

export interface RunInfo {
  task_id: string;
  parent_task_id: string;
  group_id: string;
  invoker_agent_id: string;
  target_agent_id: string;
  invocation_id: string | null;
  session_id: string;
  status: string; // running | completed | failed | timeout | cancelled
  error: string | null;
  created_at: number;
  ended_at: number | null;
}

export interface RunListResult {
  runs: RunInfo[];
}

// 管理者 agent → 网关：调用群内另一个 agent（子任务）
export interface AgentTaskInvokeParams {
  parent_task_id: string; // 管理者自己正在处理的任务 id
  group_id: string;
  target_agent_id: string; // 单目标（群成员，非管理者自己）；批量用 targets，二选一
  targets?: string[]; // 批量目标：去重后 ≤8、都必须是群成员且非管理者自己。同 invocation_id 一组派发/收集
  invocation_id?: string; // 幂等键：parent+invocation_id 去重。运行中重复调用返回同一子任务；已结束则重发结果通知。重跑请换新 id
  thread_id?: string; // 续聊线程：同 (group, invoker, target, thread_id) 的多次调用复用同一子会话 id，目标 agent 保留上下文。trim 后 ≤128 字符
  timeout_ms?: number; // 本次子任务超时覆盖（clamp 1s~1h），缺省用网关全局任务超时
  context_policy?: "final_only" | "full"; // 结果回投：final_only=终态文本+产出（默认）；full=全量 chunks
  collect?: "all" | "first" | { quorum: number }; // 收集策略：all=等全部（默认）；first=首个成功即取消其余；quorum(n)=n 个成功即取消其余。仅批量时有意义
  type: string;
  content: string;
  metadata?: Record<string, unknown>;
}

export interface AgentTaskInvokeResult {
  task_id: string; // 单目标=该子任务；批量=首个子任务（明细见 tasks）
  status: "dispatched" | "duplicate"; // duplicate = invocation_id 命中既有调用（子任务仍在跑或结果已重发）
  context_policy?: "final_only" | "full";
  thread_session_id?: string; // thread_id 模式下目标 agent 所见的子会话 id（续聊凭据）
  tasks?: Array<{ target_agent_id: string; task_id: string; thread_session_id?: string }>; // 批量派发明细
}

// 网关 → 管理者 agent：子任务结果（notification，id:null）
export interface AgentTaskResultParams {
  agent_id?: string; // 接收方管理者 agent id（connector 多实例托管时 client 按此路由）
  task_id: string;
  parent_task_id: string;
  group_id: string;
  target_agent_id: string;
  status: "completed" | "failed";
  chunks?: LocalAgentChunk[]; // final_only=终态文本+产出 chunks；full=全量 chunks（失败时缺省/为空）
  error?: string;
  context_policy?: "final_only" | "full"; // 告知接收方 chunks 粒度
  invocation_id?: string; // 回传调用幂等键，便于管理者对账
}
