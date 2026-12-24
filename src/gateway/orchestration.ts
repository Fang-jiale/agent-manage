// 任务入口与管理者编排：task.create 路由（单 agent / 群 fan-out）、agent.task.invoke
// （幂等/线程/超时/策略/批量 collect）、群黑板 recent_turns 注入、run.list。
import crypto from "node:crypto";
import * as proto from "../protocol.ts";
import type { Db } from "../db.ts";
import { logger } from "../util.ts";
import type { Hub } from "./hub.ts";
import { sendMsg, sendError } from "./hub.ts";
import { chatRequestID } from "./chat-receipts.ts";
import { activeGroupTargets } from "./groups.ts";
import type { AgentConn, UserConn, TaskState, InvocationRecord } from "./types.ts";
import {
  MAX_GROUP_FANOUT, MAX_PARENT_SUBTASKS_RUNNING, MAX_PARENT_SUBTASKS_TOTAL,
  MAX_ORCHESTRATION_DEPTH, MAX_PARENT_INVOCATIONS,
  INVOKE_TIMEOUT_MIN_MS, INVOKE_TIMEOUT_MAX_MS,
  textOfChunk, finalOnlyChunks,
} from "./types.ts";

export async function handleTaskCreate(hub: Hub, user: UserConn, msg: proto.Message): Promise<void> {
  const params = proto.decodeParams<proto.TaskCreateParams>(msg);
  if (typeof params.task_id !== "string" || !params.task_id || params.task_id.startsWith("peer-")) {
    sendError(user.ws, msg.id, proto.ERR_INVALID_PARAMS, "invalid or reserved task_id");
    return;
  }
  // Sender identity is reserved for the gateway, including on group paths.
  if (params.metadata) delete params.metadata.sender;
  let expectedExistingSession = false;
  // 会话绑定的工作目录注入 metadata.workdir（单 agent / 群聊 / 编排子任务统一经此）；
  // 本地 Agent 自行决定如何使用，不识别则忽略，见 local-agent-interface §6.1
  if (hub.db) {
    const sess = await hub.db.getSession(user.userID, params.session_id || `${params.task_id}-session`);
    if (sess && sess.agent_id !== (params.group_id ? `group:${params.group_id}` : params.agent_id)) {
      sendError(user.ws, msg.id, proto.ERR_INVALID_PARAMS, "会话与接收对象不匹配"); return;
    }
    expectedExistingSession = !!sess;
    if (sess?.workdir) {
      params.metadata = { ...(params.metadata ?? {}), workdir: sess.workdir };
    }
  }
  if (params.group_id) {
    await handleGroupTaskCreate(hub, user, msg, params);
    return;
  }
  const agent = await hub.resolveAgent(params.agent_id ?? "");
  if (!agent) {
    sendError(user.ws, msg.id, proto.ERR_AGENT_NOT_FOUND, "agent not found");
    return;
  }
  if (!(await hub.canChat(user, agent))) {
    sendError(user.ws, msg.id, proto.ERR_UNAUTHORIZED, "not authorized to manage this agent");
    return;
  }
  const published = agent.ownerID !== user.userID || !!await hub.db?.getDigitalEmployee(agent.id);
  const unified = agent.unifiedChat && params.type === "chat";
  if (unified && (typeof msg.id !== "string" || !msg.id.trim())) {
    sendError(user.ws, msg.id, proto.ERR_INVALID_REQUEST, "chat requires a request id"); return;
  }
  if (published) {
    if (!expectedExistingSession || !params.session_id || params.type !== "chat" ||
        params.context_id || params.metadata?.workdir || params.metadata?.command) {
      sendError(user.ws, msg.id, proto.ERR_INVALID_PARAMS, "请在自己的数字员工会话中发送消息"); return;
    }
    const { client_message_id, history, attachments } = params.metadata ?? {};
    params.metadata = { client_message_id, history, attachments };
  }
  if (published || unified) {
    const sender = await hub.db?.directoryUser(user.userID);
    if (!sender) { sendError(user.ws, msg.id, proto.ERR_UNAUTHORIZED, "员工身份不可用"); return; }
    const identity = { id: sender.id, employee_id: sender.employee_id, display_name: sender.display_name };
    params.metadata = { ...params.metadata, sender: unified
      ? { ...identity, kind: "human" } satisfies proto.ChatSender : identity };
  }
  // 待审批 agent 不接任务（仅本地连接可能处于 pending；注册表里的都已批准）
  if (hub.getAgent(params.agent_id ?? "")?.approval === "pending") {
    sendError(user.ws, msg.id, proto.ERR_UNAUTHORIZED, "agent pending approval");
    return;
  }
  if (!hub.taskLimiter.allow(user.userID)) {
    sendError(user.ws, msg.id, proto.ERR_RATE_LIMITED, "too many tasks, please slow down");
    return;
  }
  const sessionID = params.session_id || `${params.task_id}-session`;
  hub.trackTask(params.task_id, params.agent_id ?? "", user.userID, sessionID);
  const trackedTask = hub.tasks.get(params.task_id);
  try { await hub.persistUserMessage(params, sessionID, user.userID, expectedExistingSession); }
  catch (e) { hub.untrackTask(params.task_id); hub.taskBuffers.delete(params.task_id); throw e; }
  if (hub.tasks.get(params.task_id) !== trackedTask) {
    sendError(user.ws, msg.id, proto.ERR_TASK_CANCELLED, "task ended before dispatch");
    return;
  }
  // Two browsers may use the same JSON-RPC id concurrently.
  const deliveryID = unified ? chatRequestID() : msg.id ?? "";
  if (msg.id) hub.trackPendingRequest(deliveryID, user, params.task_id, unified ? msg.id : undefined);

  hub.forwardToAgent(params.agent_id ?? "", proto.newRequest(deliveryID, proto.METHOD_AGENT_CHAT, {
    task_id: params.task_id,
    session_id: sessionID,
    context_id: params.context_id,
    type: params.type,
    content: params.content,
    metadata: params.metadata,
  } satisfies proto.AgentChatParams));
}

// ---- 群黑板（blackboard lite）：把会话里最近的"轮次"摘要注入 metadata.group.recent_turns ----
// 一轮 = 一条群用户消息 + 其后的各成员回复（fan-out 与编排子任务的落库消息都算）。
// 成员由此"看得见"群里发生过什么，群聊不再是互盲的并行私聊。
export const RECENT_TURN_COUNT = 3;         // 注入最近几轮
export const RECENT_TURN_MSG_SCAN = 60;     // 向后扫描的最近消息条数上限
export const RECENT_TURN_TOTAL_BYTES = 8192; // recent_turns 总体积上限（超出丢最旧的轮）
export const TURN_USER_TEXT_MAX = 200;
export const TURN_REPLY_TEXT_MAX = 300;

export function truncateText(s: string, max: number): string {
  return s.length > max ? s.slice(0, max) + "…" : s;
}

// 存储消息 content JSON → 可读文本（user 取 text；assistant 取 chunks 终态文本）
export function textOfStoredContent(role: string, content: string): string {
  try {
    const c = JSON.parse(content) as { text?: string; chunks?: proto.LocalAgentChunk[] };
    if (role === "user") return c.text ?? "";
    return finalOnlyChunks(c.chunks ?? []).map(textOfChunk).join("");
  } catch {
    return "";
  }
}

export async function recentTurnsOf(
  db: Db, ownerID: string, sessionID: string, nameOf: Map<string, string>, currentTurnID?: string,
): Promise<unknown[] | undefined> {
  let msgs;
  try {
    msgs = await db.listMessages(ownerID, sessionID, RECENT_TURN_MSG_SCAN);
  } catch {
    return undefined;
  }
  // 按用户消息切轮（正序）；当前轮（turn_id 命中）不注入——它的 user 消息就是本条 content
  const turns: Array<{ turn_id: string; user_text: string; replies: Array<{ agent_id: string; name: string; text: string }> }> = [];
  for (const m of msgs) {
    if (m.role === "user") {
      turns.push({ turn_id: m.task_id ?? m.id, user_text: truncateText(textOfStoredContent("user", m.content), TURN_USER_TEXT_MAX), replies: [] });
    } else if (m.role === "assistant" && turns.length > 0) {
      turns[turns.length - 1].replies.push({
        agent_id: m.agent_id,
        name: nameOf.get(m.agent_id) ?? m.agent_id,
        text: truncateText(textOfStoredContent("assistant", m.content), TURN_REPLY_TEXT_MAX),
      });
    }
  }
  let prev = turns.filter((t) => t.turn_id !== currentTurnID).slice(-RECENT_TURN_COUNT);
  // 体积收敛：超限从最旧的轮开始丢
  while (prev.length > 0 && JSON.stringify(prev).length > RECENT_TURN_TOTAL_BYTES) prev.shift();
  return prev.length > 0 ? prev : undefined;
}

// 群上下文注入：转发 agent.chat 时在 metadata.group 带上群/成员/管理者信息与最近轮次，
// 让本地 Agent 无需额外配置即可感知自己是否为管理者、群里有谁、本条 @ 了谁、之前聊了什么。
// metadata 是自由扩展字段，不识别的 Agent 自动忽略，无兼容性问题。
export async function buildGroupMetadata(
  hub: Hub, ownerID: string,
  group: { id: string; name: string; manager_agent_id: string | null; delegates?: string[] },
  members: string[], mentions: string[], base?: Record<string, unknown>,
  sessionID?: string, turnID?: string,
): Promise<Record<string, unknown>> {
  const meta: Record<string, unknown> = { ...(base ?? {}) };
  delete meta.sender; // Group and delegated metadata cannot assert a native peer identity.
  const profiles = await hub.agentProfilesOf(ownerID);
  const nameOf = new Map([...profiles].map(([id, p]) => [id, p.name]));
  const online = await hub.onlineAgentIDs();
  const g: Record<string, unknown> = {
    group_id: group.id,
    group_name: group.name,
    manager_agent_id: group.manager_agent_id,
    delegate_agent_ids: group.delegates ?? [],
    // 成员档案（Agent Card 内化）：管理者可按能力选目标，而不是靠用户口头介绍谁会什么
    members: members.map((id) => {
      const p = profiles.get(id);
      const caps = (p?.capabilities ?? []).slice(0, 8).map((c) => ({
        type: c.type, name: c.name,
        ...(c.description ? { description: c.description.slice(0, 200) } : {}),
      }));
      const firstDesc = (p?.capabilities ?? []).find((c) => c.description)?.description?.slice(0, 200);
      return {
        agent_id: id,
        name: p?.name ?? id,
        ...(firstDesc ? { description: firstDesc } : {}),
        ...(caps.length ? { capabilities: caps } : {}),
        online: online.has(id),
      };
    }),
    mentions,
  };
  if (turnID) g.turn_id = turnID;
  if (hub.db && sessionID) {
    const recent = await recentTurnsOf(hub.db, ownerID, sessionID, nameOf, turnID);
    if (recent) g.recent_turns = recent;
  }
  meta.group = g;
  return meta;
}

// 管理者 agent 编排：父任务的处理连接经 agent 通道调用群内另一 agent（子任务）。
// 鉴权：调用连接 === 承载父任务的连接 + 群管理者 === 父任务 agent + 目标同群且属主一致；
// depth 硬限 1（编排产生的子任务不能再发起编排）。多实例下任务态在创建实例，
// 跨实例 invoke 会得到 parent task not found（编排要求管理者与任务同实例）。
// 可选参数：invocation_id（幂等，命中既有调用不重复派发）、targets[]（批量派发，
// 同 invocation_id 一组）、collect（all 默认 / first / quorum(n)：条件满足收割其余）、
// thread_id（续聊线程，批量时按目标各建线程）、timeout_ms（本次子任务超时覆盖）、
// context_policy（final_only 默认 / full）。
// 同父任务未决子任务并发 ≤ MAX_PARENT_SUBTASKS_RUNNING。
export async function handleAgentTaskInvoke(
  hub: Hub, agent: AgentConn, msg: proto.Message, params: proto.AgentTaskInvokeParams,
): Promise<void> {
  if (!hub.db) {
    sendError(agent.ws, msg.id, proto.ERR_INTERNAL_ERROR, "storage not configured");
    return;
  }
  const ts = hub.tasks.get(params.parent_task_id);
  if (!ts) {
    sendError(agent.ws, msg.id, proto.ERR_INVALID_PARAMS, "parent task not found");
    return;
  }
  if (ts.depth >= MAX_ORCHESTRATION_DEPTH) {
    sendError(agent.ws, msg.id, proto.ERR_ORCHESTRATION_VIOLATION,
      `orchestration depth limit exceeded (max ${MAX_ORCHESTRATION_DEPTH})`);
    return;
  }
  const parentConn = hub.agents.get(ts.agentID);
  if (!parentConn || parentConn.ws !== agent.ws || parentConn.ownerID !== ts.ownerID || parentConn.approval !== "approved") {
    sendError(agent.ws, msg.id, proto.ERR_ORCHESTRATION_VIOLATION, "parent task not served by this connection");
    return;
  }
  const db = hub.db;
  const group = await db.getGroup(ts.ownerID, params.group_id);
  // 鉴权（权限矩阵）：群管理者 ∪ 群授权 delegates 可发起编排
  const delegates = group ? await db.listGroupDelegates(group.id) : [];
  if (!group || (group.manager_agent_id !== ts.agentID && !delegates.includes(ts.agentID))) {
    sendError(agent.ws, msg.id, proto.ERR_ORCHESTRATION_VIOLATION, "caller is not authorized to orchestrate (manager or delegate)");
    return;
  }
  const members = await db.listGroupMembers(group.id);
  if (!members.includes(ts.agentID)) {
    sendError(agent.ws, msg.id, proto.ERR_ORCHESTRATION_VIOLATION, "caller is no longer a group member");
    return;
  }
  // 目标解析：targets[]（批量，去重）或 target_agent_id（单目标），二选一
  const targets = params.targets?.length
    ? [...new Set(params.targets.filter((t) => t !== ""))]
    : [params.target_agent_id].filter((t) => t !== "");
  if (targets.length === 0) {
    sendError(agent.ws, msg.id, proto.ERR_INVALID_PARAMS, "target required (target_agent_id or targets)");
    return;
  }
  if (targets.length > MAX_GROUP_FANOUT) {
    sendError(agent.ws, msg.id, proto.ERR_ORCHESTRATION_VIOLATION, `too many targets (max ${MAX_GROUP_FANOUT})`);
    return;
  }
  for (const t of targets) {
    if (t === ts.agentID || !members.includes(t)) {
      sendError(agent.ws, msg.id, proto.ERR_ORCHESTRATION_VIOLATION, "target agent not in group");
      return;
    }
  }
  // 收集策略：all（默认等全部）/ first（首个成功收割其余）/ quorum(n)（n 个成功收割其余）
  let collect: "all" | "first" | { quorum: number } = "all";
  if (params.collect === "first") {
    collect = "first";
  } else if (params.collect !== undefined && params.collect !== "all" && typeof params.collect === "object") {
    const q = Math.floor(params.collect.quorum);
    if (!Number.isFinite(q) || q < 1 || q > targets.length) {
      sendError(agent.ws, msg.id, proto.ERR_INVALID_PARAMS, `quorum must be 1..${targets.length}`);
      return;
    }
    collect = { quorum: q };
  }
  const childMeta = await buildGroupMetadata(
    hub, ts.ownerID, { ...group, delegates }, members, targets, params.metadata, ts.sessionID, params.parent_task_id);
  // 子任务复用父任务会话：会话绑定的 workdir 同样注入（manager 未显式携带时兜底）
  const childSession = ts.sessionID
    ? await db.getSession(ts.ownerID, ts.sessionID).catch(() => undefined)
    : undefined;
  if (childSession?.workdir && childMeta.workdir === undefined) {
    childMeta.workdir = childSession.workdir;
  }
  const active = await activeGroupTargets(hub, db, ts.ownerID, group.id, [ts.agentID, ...targets], ts.agentID);
  if (hub.tasks.get(params.parent_task_id) !== ts) {
    sendError(agent.ws, msg.id, proto.ERR_TASK_CANCELLED, "parent task ended before dispatch");
    return;
  }
  if (!active.has(ts.agentID) || hub.getAgent(ts.agentID)?.ws !== agent.ws) {
    sendError(agent.ws, msg.id, proto.ERR_ORCHESTRATION_VIOLATION, "caller no longer authorized to orchestrate");
    return;
  }
  const invocationID = params.invocation_id?.trim().slice(0, 128) ?? "";
  // 幂等：同 parent+invocation_id 命中既有记录——仍在跑返回同子任务；已结束重发终态结果。
  // 要重跑请换新 invocation_id。
  if (invocationID !== "") {
    const record = ts.invocations?.get(invocationID);
    if (record) {
      const running = record.children.filter((c) => !c.done);
      for (const c of record.children) {
        if (c.lastResult && running.length === 0) {
          // 接收方 = 父任务的承载 agent（管理者）；父任务自身没有 invokerAgentID（那是子任务字段）
          hub.forwardToAgent(ts.agentID, proto.newNotification(proto.METHOD_AGENT_TASK_RESULT, c.lastResult));
        }
      }
      sendMsg(agent.ws, proto.newResponse(msg.id ?? "", {
        task_id: (running[0] ?? record.children[record.children.length - 1]).taskID,
        status: running.length > 0 ? "dispatched" : "duplicate",
        context_policy: params.context_policy === "full" ? "full" : "final_only",
        tasks: record.children.map((c) => ({ target_agent_id: c.target, task_id: c.taskID })),
      } satisfies proto.AgentTaskInvokeResult));
      return;
    }
  }
  const unavailable = targets.find(id => !active.has(id));
  if (unavailable) {
    sendError(agent.ws, msg.id, proto.ERR_AGENT_NOT_FOUND, `target agent not available: ${unavailable}`);
    return;
  }
  // 每父任务并发上限：管理者连发会把目标 agent 打满（限速器按属主记，兜不住单任务）
  let running = 0;
  for (const t of hub.tasks.values()) {
    if (t.parentTaskID === params.parent_task_id) running++;
  }
  if (running + targets.length > MAX_PARENT_SUBTASKS_RUNNING) {
    sendError(agent.ws, msg.id, proto.ERR_ORCHESTRATION_VIOLATION,
      `too many running subtasks (max ${MAX_PARENT_SUBTASKS_RUNNING})`);
    return;
  }
  // 预算制：本父任务累计派发的子任务总数（含已完成）也受限——多级/重试都不能刷出无限任务
  if ((ts.subtasksDispatched ?? 0) + targets.length > MAX_PARENT_SUBTASKS_TOTAL) {
    sendError(agent.ws, msg.id, proto.ERR_ORCHESTRATION_VIOLATION,
      `subtask budget exceeded (max ${MAX_PARENT_SUBTASKS_TOTAL} per parent task)`);
    return;
  }
  if (!hub.taskLimiter.allow(ts.ownerID)) {
    sendError(agent.ws, msg.id, proto.ERR_RATE_LIMITED, "too many tasks");
    return;
  }
  // 续聊线程：同 (group, invoker, target, thread_id) 复用稳定子会话 id（目标 agent 侧上下文连续）。
  // 子会话不落库——进度归因仍走群/父会话（progress 处理优先取网关侧登记的 sessionID）
  const threadSessions = new Map<string, string>();
  const threadID = params.thread_id?.trim().slice(0, 128) ?? "";
  if (threadID !== "") {
    for (const t of targets) {
      const key = `${group.id}:${ts.agentID}:${t}:${threadID}`;
      let sid = hub.invocationThreads.get(key);
      if (!sid) {
        sid = crypto.randomUUID();
        hub.invocationThreads.set(key, sid);
      }
      threadSessions.set(t, sid);
    }
  }
  const timeoutMs = params.timeout_ms !== undefined
    ? Math.min(Math.max(Math.floor(params.timeout_ms), INVOKE_TIMEOUT_MIN_MS), INVOKE_TIMEOUT_MAX_MS)
    : undefined;
  const policy: "final_only" | "full" = params.context_policy === "full" ? "full" : "final_only";
  // 仅对即将派发的任务登记幂等记录，防止失效目标留下空记录。
  ts.subtasksDispatched = (ts.subtasksDispatched ?? 0) + targets.length;
  let record: InvocationRecord | undefined;
  if (invocationID !== "") {
    const m = ts.invocations ??= new Map();
    if (m.size >= MAX_PARENT_INVOCATIONS) m.delete(m.keys().next().value as string);
    record = { invocationID, children: [], collect, collected: false };
    m.set(invocationID, record);
  }
  const tasks: Array<{ target_agent_id: string; task_id: string; thread_session_id?: string }> = [];
  for (const t of targets) {
    const childTaskID = `${params.parent_task_id}@${crypto.randomUUID().slice(0, 8)}`;
    const threadSessionID = threadSessions.get(t);
    hub.trackTask(childTaskID, t, ts.ownerID, ts.sessionID, {
      groupID: group.id,
      parentTaskID: params.parent_task_id,
      invokerAgentID: ts.agentID,
      depth: ts.depth + 1,
      contextPolicy: policy,
      invocationID: invocationID !== "" ? invocationID : undefined,
      threadSessionID,
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    });
    if (record) record.children.push({ taskID: childTaskID, target: t, done: false, ok: false });
    hub.recordRunStart(childTaskID, hub.tasks.get(childTaskID)!);
    tasks.push({ target_agent_id: t, task_id: childTaskID, ...(threadSessionID ? { thread_session_id: threadSessionID } : {}) });
    hub.forwardToAgent(t, proto.newRequest("", proto.METHOD_AGENT_CHAT, {
      task_id: childTaskID,
      session_id: threadSessionID ?? ts.sessionID, // thread 模式下目标 agent 见稳定子会话
      type: params.type,
      content: params.content,
      metadata: childMeta,
    } satisfies proto.AgentChatParams));
  }
  sendMsg(agent.ws, proto.newResponse(msg.id ?? "", {
    task_id: tasks[0].task_id,
    status: "dispatched",
    context_policy: policy,
    tasks,
    ...(threadSessions.size === 1 ? { thread_session_id: [...threadSessions.values()][0] } : {}),
  } satisfies proto.AgentTaskInvokeResult));
}

// 群聊路径：@提及 路由（mentions 空则拒绝，保证"默认不触发"），多目标 fan-out 派生 task_id（<tid>#<n>）。
// 网关立即应答 task.create（不等 agent），避免多个 agent 对同一 msg.id 重复响应。
export async function handleGroupTaskCreate(
  hub: Hub, user: UserConn, msg: proto.Message, params: proto.TaskCreateParams,
): Promise<void> {
  if (!hub.db) {
    sendError(user.ws, msg.id, proto.ERR_INTERNAL_ERROR, "storage not configured");
    return;
  }
  const db = hub.db;
  const group = await db.getGroup(user.userID, params.group_id!);
  if (!group) {
    sendError(user.ws, msg.id, proto.ERR_INVALID_PARAMS, "group not found");
    return;
  }
  const members = await db.listGroupMembers(group.id);
  const mentions = [...new Set(params.mentions ?? [])];
  if (mentions.length === 0) {
    sendError(user.ws, msg.id, proto.ERR_INVALID_PARAMS, "mentions required in group chat (@agent or @all)");
    return;
  }
  const targets = mentions.includes("all") ? members : mentions;
  if (targets.length === 0) {
    sendError(user.ws, msg.id, proto.ERR_INVALID_PARAMS, "group has no member agents");
    return;
  }
  if (targets.length > MAX_GROUP_FANOUT) {
    sendError(user.ws, msg.id, proto.ERR_ORCHESTRATION_VIOLATION, `too many targets (max ${MAX_GROUP_FANOUT})`);
    return;
  }
  for (const m of targets) {
    if (!members.includes(m)) {
      sendError(user.ws, msg.id, proto.ERR_INVALID_PARAMS, `agent not in group: ${m}`);
      return;
    }
  }
  if (!hub.taskLimiter.allow(user.userID)) {
    sendError(user.ws, msg.id, proto.ERR_RATE_LIMITED, "too many tasks, please slow down");
    return;
  }
  // 离线目标不派发（forwardToAgent 只会静默丢弃）：跳过并在响应中告知
  const available = await activeGroupTargets(hub, db, user.userID, group.id, targets);
  const online = targets.filter(t => available.has(t));
  const skipped = targets.filter(t => !available.has(t));
  if (online.length === 0) {
    sendError(user.ws, msg.id, proto.ERR_AGENT_NOT_FOUND, `all mentioned agents offline: ${skipped.join(", ")}`);
    return;
  }
  const sessionID = params.session_id || `${params.task_id}-session`;
  // 群会话标识 group:<gid>；一条 user 消息只落一次
  const taskIDs = online.map((target, i) => online.length === 1 ? params.task_id : `${params.task_id}#${i}`);
  online.forEach((target, i) => hub.trackTask(taskIDs[i], target, user.userID, sessionID, { groupID: group.id }));
  const trackedTasks = new Map(taskIDs.map((id) => [id, hub.tasks.get(id)]));
  const discard = (id: string) => {
    if (hub.tasks.get(id) !== trackedTasks.get(id)) return;
    hub.untrackTask(id);
    hub.taskBuffers.delete(id);
  };
  let groupMeta: Record<string, unknown>, active: Set<string>;
  try {
    await hub.persistUserMessage({ ...params, agent_id: `group:${group.id}` }, sessionID, user.userID);
    groupMeta = await buildGroupMetadata(
      hub, user.userID, { ...group, delegates: await db.listGroupDelegates(group.id) },
      members, online, params.metadata, sessionID, params.task_id);
    active = await activeGroupTargets(hub, db, user.userID, group.id, online);
  } catch (e) { taskIDs.forEach(discard); throw e; }
  (groupMeta.group as { mentions: string[] }).mentions = online.filter(t => active.has(t));
  const dispatched: string[] = [];
  online.forEach((target, i) => {
    const taskID = taskIDs[i];
    if (hub.tasks.get(taskID) !== trackedTasks.get(taskID)) return;
    if (!active.has(target)) { skipped.push(target); discard(taskID); return; }
    dispatched.push(taskID);
    hub.forwardToAgent(target, proto.newRequest("", proto.METHOD_AGENT_CHAT, {
      task_id: taskID,
      session_id: sessionID,
      context_id: params.context_id,
      type: params.type,
      content: params.content,
      metadata: groupMeta,
    } satisfies proto.AgentChatParams));
  });
  if (!dispatched.length) {
    if (!active.size) sendError(user.ws, msg.id, proto.ERR_AGENT_NOT_FOUND, "no available group members");
    else sendError(user.ws, msg.id, proto.ERR_TASK_CANCELLED, "group task ended before dispatch");
    return;
  }
  sendMsg(user.ws, proto.newResponse(msg.id ?? "", {
    task_id: params.task_id,
    status: "accepted",
    group_id: group.id,
    task_ids: dispatched,
    ...(skipped.length ? { skipped_offline: skipped } : {}),
  }));
}

// 编排子任务运行记录查询：owner 范围（admin 可看全部），供前端派发树/审计
export async function handleRunList(hub: Hub, user: UserConn, msg: proto.Message, db: Db): Promise<void> {
  const params = proto.decodeParams<proto.RunListParams>(msg);
  const runs = await db.listRuns({
    ownerID: user.isAdmin ? undefined : user.userID,
    parentTaskID: params.parent_task_id || undefined,
    sessionID: params.session_id || undefined,
    limit: Math.min(Math.max(Math.floor(params.limit ?? 200), 1), 500),
  });
  sendMsg(user.ws, proto.newResponse(msg.id ?? "", {
    runs: runs.map((r) => ({
      task_id: r.id,
      parent_task_id: r.parent_task_id,
      group_id: r.group_id,
      invoker_agent_id: r.invoker_agent_id,
      target_agent_id: r.target_agent_id,
      invocation_id: r.invocation_id,
      session_id: r.session_id,
      status: r.status,
      error: r.error,
      created_at: r.created_at,
      ended_at: r.ended_at,
    })),
  } satisfies proto.RunListResult));
}

// 群级取消：按基任务 id 收敛 fan-out 派生任务（<tid>#n）与编排子任务（parent 指向本批），
// authority 立即持久化取消终态并下发 agent.cancel，不依赖设备端确认。
export function handleGroupTaskCancel(hub: Hub, user: UserConn, msg: proto.Message, params: proto.TaskCancelParams): void {
  hub.cancelTaskFamily(user.userID, params);
  // 根 run 行（run-xxx 本身没有对应 TaskState，不在 matches 里）
  if (hub.db && params.task_id.startsWith("run-")) {
    void hub.db.finishRun(params.task_id, "cancelled", "user cancelled", Date.now(), user.userID)
      .catch((e) => logger.error("run finish failed", { task_id: params.task_id, error: String(e) }));
  }
  sendMsg(user.ws, proto.newResponse(msg.id ?? "", { task_id: params.task_id, status: "cancelling" } satisfies proto.TaskCancelResult));
}

// cancel/respond 的公共转发逻辑：agent_id 为空时广播给该用户名下所有 agent
export async function handleTaskForward(
  hub: Hub, user: UserConn, msg: proto.Message, method: string,
  params: object, agentID?: string,
): Promise<boolean> {
  // 登记 pendingRequest，让 client.ts 的响应能通过 forwardToPendingUser 路由回 browser。
  // task.cancel 通常不期待有意义的响应，但 task.respond 必须把 result 透传回去（rule ③）。
  const req = proto.newRequest(msg.id ?? "", method, params);
  const target = agentID ?? (params as { agent_id?: string }).agent_id ?? "";
  if (target !== "") {
    const agent = await hub.resolveAgent(target);
    if (!agent) {
      sendError(user.ws, msg.id, proto.ERR_AGENT_NOT_FOUND, "agent not found");
      return false;
    }
    if (!(await hub.canChat(user, agent))) {
      sendError(user.ws, msg.id, proto.ERR_UNAUTHORIZED, "not authorized to manage this agent");
      return false;
    }
    if (msg.id) hub.trackPendingRequest(msg.id, user);
    hub.forwardToAgent(target, req);
    return true;
  }
  const targets = await hub.resolveOwnerAgentIDs(user.userID);
  if (msg.id && targets.length) hub.trackPendingRequest(msg.id, user);
  for (const id of targets) {
    hub.forwardToAgent(id, req);
  }
  return targets.length > 0;
}

// ---- 声明式运行模板（group.run）：round_robin / debate / pipeline ----
// 常见协作模式一次配置跑完：网关按步骤顺序派发 agent.chat、等终态、把上一步输出
// 注入下一步输入。步骤即普通群任务（归因落库、进度推送、可按 run_id 家族取消），
// 无需管理者 agent 参与——网关就是编排器。

const GROUP_RUN_MAX_STEPS = 12;
const GROUP_RUN_DEFAULT_STEP_TIMEOUT_MS = 300_000;
const GROUP_RUN_OUTPUT_CHAR_MAX = 800; // 单个成员输出注入下一步时的截断

interface RunStepSpec {
  label: string;
  targets: string[];
  content: string; // 支持 {{prev}}（上一步输出）与 {{all}}（此前全部输出）占位
  collect: "all" | "first";
  timeoutMs: number;
}

function clampTimeoutMs(v: number | undefined, fallback: number): number {
  if (v === undefined) return fallback;
  return Math.min(Math.max(Math.floor(v), INVOKE_TIMEOUT_MIN_MS), INVOKE_TIMEOUT_MAX_MS);
}

// 把上一步各目标输出拼成注入文本（带成员名，截断防爆）
function renderPrevOutputs(prev: Array<{ target: string; text: string }>): string {
  if (prev.length === 0) return "";
  return prev.map((p) => `【${p.target}】${p.text.slice(0, GROUP_RUN_OUTPUT_CHAR_MAX)}`).join("\n\n");
}

// 预设展开：round_robin（轮流发言）/ debate（正反辩+裁决）/ pipeline（自定义步骤）
function expandRunSteps(
  params: proto.GroupRunParams, members: string[], online: string[], manager: string | null,
): RunStepSpec[] {
  if (params.steps !== undefined) {
    if (params.preset !== undefined && params.preset !== "pipeline") {
      throw new ProtocolError(-32602, "steps 与 preset 只能二选一（steps 属 pipeline 模式）");
    }
    if (params.steps.length === 0 || params.steps.length > GROUP_RUN_MAX_STEPS) {
      throw new ProtocolError(-32602, `steps 需 1..${GROUP_RUN_MAX_STEPS} 步`);
    }
    return params.steps.map((s, i) => {
      const targets = Array.isArray(s.run) ? [...new Set(s.run)] : [s.run];
      if (targets.length === 0) throw new ProtocolError(-32602, `step ${i}: run 不能为空`);
      for (const t of targets) {
        if (!members.includes(t)) throw new ProtocolError(-32602, `step ${i}: 非群成员 ${t}`);
      }
      if (!targets.some(t => online.includes(t))) throw new ProtocolError(proto.ERR_AGENT_NOT_FOUND, `步骤 ${i + 1} 没有可用的群成员`);
      if (typeof s.content !== "string" || s.content.trim() === "") {
        throw new ProtocolError(-32602, `step ${i}: content 不能为空`);
      }
      return {
        label: `step-${i}`,
        targets,
        content: s.content,
        collect: s.collect === "first" ? "first" : "all",
        timeoutMs: clampTimeoutMs(s.timeout_ms, GROUP_RUN_DEFAULT_STEP_TIMEOUT_MS),
      };
    });
  }
  const preset = params.preset;
  const topic = (params.topic ?? "").trim();
  if (preset === undefined) throw new ProtocolError(-32602, "preset 或 steps 必填其一");
  if (topic === "") throw new ProtocolError(-32602, "preset 模式必须提供 topic");
  const rounds = Math.min(Math.max(Math.floor(params.rounds ?? 2), 1), 4);
  if (preset === "round_robin") {
    if (online.length === 0) throw new ProtocolError(-32000, "群内无在线成员");
    const steps: RunStepSpec[] = [];
    let first = true;
    for (let r = 1; r <= rounds; r++) {
      for (const p of online) {
        steps.push({
          label: `round-${r}-${p}`,
          targets: [p],
          content: first
            ? `【圆桌讨论 · 共 ${rounds} 轮】主题：${topic}\n请给出你的观点。`
            : `【圆桌讨论 · 共 ${rounds} 轮】主题：${topic}\n\n【此前发言】\n{{all}}\n\n请结合此前发言给出你的观点（可补充、反驳或收敛）。`,
          collect: "all",
          timeoutMs: GROUP_RUN_DEFAULT_STEP_TIMEOUT_MS,
        });
        first = false;
      }
    }
    return steps;
  }
  if (preset === "debate") {
    if (online.length < 2) throw new ProtocolError(-32000, "debate 需要至少 2 个在线成员（正方/反方）");
    const [pro, con] = online;
    const judge = manager !== null && online.includes(manager) ? manager : online[0];
    const steps: RunStepSpec[] = [];
    for (let r = 1; r <= rounds; r++) {
      steps.push({
        label: `debate-${r}-pro`,
        targets: [pro],
        content: `【辩论 · 第 ${r}/${rounds} 轮 · 正方】辩题：${topic}\n${r === 1 ? "请陈述正方立场与论据。" : "【对方上一轮论述】\n{{prev}}\n请反驳并强化正方立场。"}`,
        collect: "all",
        timeoutMs: GROUP_RUN_DEFAULT_STEP_TIMEOUT_MS,
      });
      steps.push({
        label: `debate-${r}-con`,
        targets: [con],
        content: `【辩论 · 第 ${r}/${rounds} 轮 · 反方】辩题：${topic}\n【对方上一轮论述】\n{{prev}}\n请反驳并陈述反方立场。`,
        collect: "all",
        timeoutMs: GROUP_RUN_DEFAULT_STEP_TIMEOUT_MS,
      });
    }
    steps.push({
      label: "debate-verdict",
      targets: [judge],
      content: `【辩论裁决】辩题：${topic}\n\n【双方全部论述】\n{{all}}\n\n请作为裁判总结双方观点并给出结论与建议。`,
      collect: "all",
      timeoutMs: GROUP_RUN_DEFAULT_STEP_TIMEOUT_MS,
    });
    return steps;
  }
  throw new ProtocolError(-32602, `未知 preset: ${preset}`);
}

// 简易协议错误（模板参数校验用）
class ProtocolError extends Error {
  code: number;
  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

// group.run 入口：校验+展开 → 立即回 {run_id, status:"running"} → 异步逐步执行
export async function handleGroupRun(hub: Hub, user: UserConn, msg: proto.Message, db: Db): Promise<void> {
  const params = proto.decodeParams<proto.GroupRunParams>(msg);
  const group = await db.getGroup(user.userID, params.group_id ?? "");
  if (!group) {
    sendError(user.ws, msg.id, proto.ERR_INVALID_PARAMS, "group not found");
    return;
  }
  const members = await db.listGroupMembers(group.id);
  const available = await activeGroupTargets(hub, db, user.userID, group.id, members);
  const online = members.filter(m => available.has(m));
  let steps: RunStepSpec[];
  try {
    steps = expandRunSteps(params, members, online, group.manager_agent_id);
  } catch (e) {
    const err = e as ProtocolError;
    sendError(user.ws, msg.id, err.code ?? proto.ERR_INVALID_PARAMS, err.message);
    return;
  }
  if (!hub.taskLimiter.allow(user.userID)) {
    sendError(user.ws, msg.id, proto.ERR_RATE_LIMITED, "too many tasks, please slow down");
    return;
  }
  // 会话：复用传入的，或新建群会话
  let sessionID = params.session_id || "";
  if (sessionID !== "") {
    const sess = await db.getSession(user.userID, sessionID).catch(() => undefined);
    if (!sess || sess.agent_id !== `group:${group.id}`) {
      sendError(user.ws, msg.id, proto.ERR_INVALID_PARAMS, "session_id 不是本群的会话");
      return;
    }
  } else {
    sessionID = crypto.randomUUID();
    const title = ((params.topic ?? params.preset ?? "运行模板").trim().replace(/\s+/g, " ").slice(0, 20)) || "运行模板";
    await db.createSession({ id: sessionID, owner_id: user.userID, agent_id: `group:${group.id}`, title });
  }
  const runID = `run-${crypto.randomUUID().slice(0, 8)}`;
  await hub.persistUserMessage({
    task_id: runID, session_id: sessionID, group_id: group.id, agent_id: `group:${group.id}`,
    type: "chat", content: `【${params.preset ?? "pipeline"}】${params.topic ?? "自定义流程"}`,
  } as proto.TaskCreateParams, sessionID, user.userID);
  sendMsg(user.ws, proto.newResponse(msg.id ?? "", {
    run_id: runID, status: "running", task_ids: [],
  } satisfies proto.GroupRunResult));
  // 异步执行：步骤即普通群任务，进度/落库走既有链路；失败即中止后续步骤
  const delegates = await db.listGroupDelegates(group.id);
  void executeGroupRun(hub, user.userID, { ...group, delegates }, members, sessionID, runID, steps, params).catch((e) => {
    logger.error("group.run failed", { run_id: runID, error: String(e) });
  });
}

async function executeGroupRun(
  hub: Hub, ownerID: string,
  group: { id: string; name: string; manager_agent_id: string | null; delegates: string[] },
  members: string[], sessionID: string, runID: string,
  steps: RunStepSpec[], params: proto.GroupRunParams,
): Promise<void> {
  let prev: Array<{ target: string; text: string }> = [];
  const all: Array<{ target: string; text: string }> = [];
  // 运行模板自身与各步骤任务也落 orchestration_runs（durable run tree）：步骤不走
  // agent 委派链路（trackTask 不带 parentTaskID，recordRunStart 会跳过），在这里
  // 直接记录/收口，run.list 才能给出模板运行的完整派发树
  const db = hub.db;
  if (!db) throw new Error("storage not configured");
  const instanceID = hub.bus?.instanceID ?? "local";
  const runStatusOf = (r: { error?: string }): "completed" | "failed" | "timeout" | "cancelled" => {
    if (r.error === undefined || r.error === "") return "completed";
    if (/超时|timeout/i.test(r.error)) return "timeout";
    if (/取消|cancel/i.test(r.error)) return "cancelled";
    return "failed";
  };
  const recordStepRuns = (ids: string[], targets: string[]): void => {
    if (!db) return;
    ids.forEach((id, n) => {
      void db.createRun({
        id, owner_id: ownerID, group_id: group.id, parent_task_id: runID,
        invoker_agent_id: "", target_agent_id: targets[n], invocation_id: null,
        session_id: sessionID, instance_id: instanceID, status: "running", created_at: Date.now(),
      }).catch((e) => logger.error("run create failed", { task_id: id, error: String(e) }));
    });
  };
  const finishStepRuns = (ids: string[], results: Array<{ error?: string; text: string }>): void => {
    if (!db) return;
    ids.forEach((id, n) => {
      const r = results[n] ?? {};
      void db.finishRun(id, runStatusOf(r), r.error ?? null, Date.now())
        .catch((e) => logger.error("run finish failed", { task_id: id, error: String(e) }));
    });
  };
  const finishRootRun = (status: string, error: string | null): void => {
    if (!db) return;
    void db.finishRun(runID, status, error, Date.now())
      .catch((e) => logger.error("run finish failed", { task_id: runID, error: String(e) }));
  };
  if (db) {
    void db.createRun({
      id: runID, owner_id: ownerID, group_id: group.id, parent_task_id: "",
      invoker_agent_id: "", target_agent_id: `group:${group.id}`, invocation_id: null,
      session_id: sessionID, instance_id: instanceID, status: "running", created_at: Date.now(),
    }).catch((e) => logger.error("run create failed", { task_id: runID, error: String(e) }));
  }
  try {
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    const content = step.content
      .replaceAll("{{prev}}", renderPrevOutputs(prev))
      .replaceAll("{{all}}", renderPrevOutputs(all));
    const meta = await buildGroupMetadata(
      hub, ownerID, group, members, step.targets, params.metadata, sessionID, runID);
    // Previous steps can take minutes. Never rely on the membership snapshot at run creation.
    const active = await activeGroupTargets(hub, db, ownerID, group.id, step.targets);
    const targets = step.targets.filter(target => active.has(target));
    if (!targets.length) {
      finishRootRun("failed", `步骤 ${i + 1} 没有可用的群成员，后续步骤中止`);
      return;
    }
    (meta.group as { mentions: string[] }).mentions = targets;
    const ids: string[] = [];
    targets.forEach((target, n) => {
      const id = targets.length === 1 ? `${runID}:${i}` : `${runID}:${i}#${n}`;
      ids.push(id);
      hub.trackTask(id, target, ownerID, sessionID, { groupID: group.id, timeoutMs: step.timeoutMs });
      hub.forwardToAgent(target, proto.newRequest("", proto.METHOD_AGENT_CHAT, {
        task_id: id, session_id: sessionID, type: "chat", content, metadata: meta,
      } satisfies proto.AgentChatParams));
    });
    recordStepRuns(ids, targets);
    logger.info("group.run step dispatched", { run_id: runID, step: step.label, targets });
    // collect:first = 首个成功即收割其余；all = 等全部
    const results = step.collect === "first" && ids.length > 1
      ? await waitFirstAndHarvest(hub, ids, targets)
      : await Promise.all(ids.map((id, n) => hub.waitTaskDone(id).then((r) => ({ ...r, target: targets[n] }))));
    finishStepRuns(ids, results);
    prev = results.map((r) => ({ target: r.target, text: r.text }));
    all.push(...prev);
    const allFailed = results.every((r) => r.error !== undefined || r.text === "");
    if (allFailed) {
      logger.warn("group.run aborted: step produced no output", { run_id: runID, step: step.label });
      finishRootRun("failed", `步骤 ${i + 1}（${step.label}）无输出，后续步骤中止`);
      return;
    }
  }
  logger.info("group.run completed", { run_id: runID, steps: steps.length });
  finishRootRun("completed", null);
  } catch (e) {
    finishRootRun("failed", String(e));
    throw e;
  }
}

// collect:first：等第一个成功结果，取消收割其余运行中任务
async function waitFirstAndHarvest(
  hub: Hub, ids: string[], targets: string[],
): Promise<Array<{ target: string; error?: string; text: string }>> {
  const results = new Map<number, { target: string; error?: string; text: string }>();
  await new Promise<void>((resolve) => {
    let pending = ids.length;
    let settled = false;
    ids.forEach((id, n) => {
      void hub.waitTaskDone(id).then((r) => {
        if (settled) {
          results.set(n, { target: targets[n], error: r.error ?? "collected", text: "" });
          return;
        }
        results.set(n, { target: targets[n], error: r.error, text: r.text });
        if (r.error === undefined) {
          settled = true;
          resolve();
        } else if (--pending === 0) resolve();
      });
    });
  });
  for (const [n, id] of ids.entries()) {
    if (results.has(n)) continue;
    const ts = hub.tasks.get(id);
    if (ts) {
      hub.forwardToAgent(ts.agentID, proto.newNotification(proto.METHOD_AGENT_CANCEL, {
        task_id: id, session_id: ts.sessionID || undefined,
      } satisfies proto.AgentCancelParams));
      hub.untrackTask(id, true); // 未决任务直接回收（模板步骤无 run 行/子任务回投）
      hub.flushTaskBuffer(id, "cancelled: collect condition met");
    }
    results.set(n, { target: targets[n], error: "cancelled: collect condition met", text: "" });
  }
  return ids.map((_id, n) => results.get(n)!);
}

