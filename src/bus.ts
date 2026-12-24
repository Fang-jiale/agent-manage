// Redis 总线：多实例网关之间的 agent 注册表与消息扇出。
// 未配置 REDIS_URL 时网关以单机模式运行（不创建 Bus）。
//
// 注册表：
//   ywm:agent:{id}   — JSON（含 instance_id），带 TTL，随心跳刷新
//   ywm:agents       — agent id 集合（枚举用，过期 id 懒清理）
// 频道：
//   ywm:i:{instance} — 点对点：发往本实例持有的 agent 连接
//   ywm:users        — 广播：用户通知 / pending 响应 / agent 列表变更

import { createClient } from "redis";
import crypto from "node:crypto";
import * as proto from "./protocol.ts";
import { logger } from "./util.ts";

export interface RegisteredAgent {
  id: string;
  peer_identity?: string;
  unified_chat?: boolean;
  owner_id: string;
  name: string;
  status: string;
  capabilities: proto.Capability[];
  platform?: proto.PlatformInfo;
  instance_id: string;
  last_heartbeat: number;
  brand_id?: string | null;
  approval_status?: string;
}

export type BusEnvelope =
  | { kind: "peer_msg"; agent_id: string; identity: string; msg: proto.Message }
  | { kind: "agent_msg"; agent_id: string; msg: proto.Message; src?: string }
  | { kind: "task_progress"; agent_id: string; value: proto.ProgressValue }
  | { kind: "task_responded"; owner_id: string; params: proto.TaskRespondParams; src?: string }
  | { kind: "task_cancel"; owner_id: string; params: proto.TaskCancelParams; is_admin: boolean }
  | { kind: "user_msg"; owner_id: string; msg: proto.Message; src?: string }
  | { kind: "pending"; req_id: string; msg: proto.Message }
  | { kind: "agents_changed"; src?: string }
  | { kind: "kick"; user_id?: string; device_key_id?: string; reason: string; src?: string }
  | { kind: "connector_sync"; connector_id: string; msg: proto.Message; src?: string }
  | { kind: "agent_approval"; agent_id: string; status: string; src?: string };

export interface BusHandlers {
  onPeerMessage?(agentID: string, identity: string, msg: proto.Message): void;
  onAgentMessage(agentID: string, msg: proto.Message, sourceInstance?: string): void;
  onTaskProgress?(agentID: string, value: proto.ProgressValue): void;
  onTaskResponded?(ownerID: string, params: proto.TaskRespondParams): void;
  onTaskCancel?(ownerID: string, params: proto.TaskCancelParams, isAdmin: boolean): void;
  onUserMessage(ownerID: string, msg: proto.Message): void;
  onPendingResponse(reqID: string, msg: proto.Message): void;
  onAgentsChanged(): void;
  onKick?(userID: string | undefined, deviceKeyID: string | undefined, reason: string): void;
  onConnectorSync?(connectorID: string, msg: proto.Message): void;
  onAgentApproval?(agentID: string, status: string): void;
}

type RedisClient = ReturnType<typeof createClient>;

export class Bus {
  readonly instanceID: string;
  readonly registryTtlMs: number;
  private pub: RedisClient;
  private sub: RedisClient;
  private handlers: BusHandlers;
  private registryTtlSec: number;
  // 频道/键前缀：默认 ywm；测试或多环境共用 Redis 时用独立前缀隔离
  private prefix: string;

  constructor(url: string, instanceID: string, registryTtlMs: number, handlers: BusHandlers, prefix = "ywm") {
    this.instanceID = instanceID;
    this.registryTtlMs = Math.max(10_000, registryTtlMs);
    this.registryTtlSec = Math.ceil(this.registryTtlMs / 1000);
    this.handlers = handlers;
    this.prefix = prefix;
    this.pub = createClient({ url });
    this.sub = createClient({ url });
  }

  private keyAgents(): string { return `${this.prefix}:agents`; }
  private keyAgent(id: string): string { return `${this.prefix}:agent:${id}`; }
  private chInstance(id: string): string { return `${this.prefix}:i:${id}`; }
  private chUsers(): string { return `${this.prefix}:users`; }

  async start(): Promise<void> {
    this.sub.on("error", (e: unknown) => logger.error("redis sub error", { error: String(e) }));
    this.pub.on("error", (e: unknown) => logger.error("redis pub error", { error: String(e) }));
    await this.pub.connect();
    await this.sub.connect();
    await this.sub.subscribe(this.chInstance(this.instanceID), (raw: string) => this.dispatch(raw));
    await this.sub.subscribe(this.chUsers(), (raw: string) => this.dispatch(raw));
  }

  async stop(): Promise<void> {
    await this.sub.unsubscribe().catch(() => {});
    await this.sub.destroy();
    await this.pub.destroy();
  }

  async ping(): Promise<boolean> {
    try {
      await this.pub.ping();
      return true;
    } catch {
      return false;
    }
  }

  private dispatch(raw: string): void {
    let env: BusEnvelope;
    try {
      env = JSON.parse(raw) as BusEnvelope;
    } catch {
      return;
    }
    // 本实例发出的广播已在本地处理过（forwardToUsers / registerAgent / kick 等的本地分支），跳过回声
    if ((env.kind === "user_msg" || env.kind === "agents_changed" || env.kind === "kick"
      || env.kind === "connector_sync" || env.kind === "agent_approval") && env.src === this.instanceID) {
      return;
    }
    switch (env.kind) {
      case "peer_msg": this.handlers.onPeerMessage?.(env.agent_id, env.identity, env.msg); break;
      case "agent_msg": this.handlers.onAgentMessage(env.agent_id, env.msg, env.src); break;
      case "task_progress": this.handlers.onTaskProgress?.(env.agent_id, env.value); break;
      case "task_responded": this.handlers.onTaskResponded?.(env.owner_id, env.params); break;
      case "task_cancel": this.handlers.onTaskCancel?.(env.owner_id, env.params, env.is_admin); break;
      case "user_msg": this.handlers.onUserMessage(env.owner_id, env.msg); break;
      case "pending": this.handlers.onPendingResponse(env.req_id, env.msg); break;
      case "agents_changed": this.handlers.onAgentsChanged(); break;
      case "kick": this.handlers.onKick?.(env.user_id, env.device_key_id, env.reason); break;
      case "connector_sync": this.handlers.onConnectorSync?.(env.connector_id, env.msg); break;
      case "agent_approval": this.handlers.onAgentApproval?.(env.agent_id, env.status); break;
    }
  }

  // ---- 注册表 ----

  async registerAgent(a: RegisteredAgent): Promise<void> {
    await this.pub
      .multi()
      .set(this.keyAgent(a.id), JSON.stringify(a), { EX: this.registryTtlSec })
      .sAdd(this.keyAgents(), a.id)
      .exec();
    await this.publishAgentsChanged();
  }

  // 心跳/状态刷新：重写 value 并重置 TTL
  async refreshAgent(a: RegisteredAgent): Promise<void> {
    await this.pub.set(this.keyAgent(a.id), JSON.stringify(a), { EX: this.registryTtlSec });
  }

  async unregisterAgent(agentID: string): Promise<void> {
    await this.pub.multi().del(this.keyAgent(agentID)).sRem(this.keyAgents(), agentID).exec();
    await this.publishAgentsChanged();
  }

  async getAgent(agentID: string): Promise<RegisteredAgent | undefined> {
    const raw = await this.pub.get(this.keyAgent(agentID));
    if (!raw) return undefined;
    try {
      return JSON.parse(raw) as RegisteredAgent;
    } catch {
      return undefined;
    }
  }

  async listAgents(): Promise<RegisteredAgent[]> {
    const ids = await this.pub.sMembers(this.keyAgents());
    if (ids.length === 0) return [];
    const raws = await this.pub.mGet(ids.map((id) => this.keyAgent(id)));
    const out: RegisteredAgent[] = [];
    const stale: string[] = [];
    raws.forEach((raw, i) => {
      if (!raw) {
        stale.push(ids[i]);
        return;
      }
      try {
        out.push(JSON.parse(raw) as RegisteredAgent);
      } catch { /* skip */ }
    });
    if (stale.length) await this.pub.sRem(this.keyAgents(), stale);
    return out;
  }

  // ---- 发布 ----

  async sendToPeer(instanceID: string, agentID: string, identity: string, msg: proto.Message): Promise<void> {
    await this.pub.publish(this.chInstance(instanceID),
      JSON.stringify({ kind: "peer_msg", agent_id: agentID, identity, msg } satisfies BusEnvelope));
  }

  async sendToAgent(instanceID: string, agentID: string, msg: proto.Message): Promise<void> {
    await this.pub.publish(this.chInstance(instanceID),
      JSON.stringify({ kind: "agent_msg", agent_id: agentID, msg, src: this.instanceID } satisfies BusEnvelope));
  }

  async sendTaskProgress(instanceID: string, agentID: string, value: proto.ProgressValue): Promise<void> {
    await this.pub.publish(this.chInstance(instanceID),
      JSON.stringify({ kind: "task_progress", agent_id: agentID, value } satisfies BusEnvelope));
  }

  async publishTaskResponded(ownerID: string, params: proto.TaskRespondParams): Promise<void> {
    await this.pub.publish(this.chUsers(), JSON.stringify({ kind: "task_responded", owner_id: ownerID, params, src: this.instanceID } satisfies BusEnvelope));
  }

  async publishTaskCancel(ownerID: string, params: proto.TaskCancelParams, isAdmin: boolean): Promise<void> {
    await this.pub.publish(this.chUsers(), JSON.stringify({ kind: "task_cancel", owner_id: ownerID, params, is_admin: isAdmin } satisfies BusEnvelope));
  }

  private sessionKey(ownerID: string, sessionID: string): string {
    return `${this.prefix}:session:${encodeURIComponent(ownerID)}:${encodeURIComponent(sessionID)}`;
  }

  private ownerTasksKey(ownerID: string): string {
    return `${this.prefix}:owner-tasks:${encodeURIComponent(ownerID)}`;
  }

  async setOwnerTaskSummary(ownerID: string, task: proto.TaskSummary, expiresAt: number): Promise<void> {
    const index = this.ownerTasksKey(ownerID);
    const key = `${index}:task:${encodeURIComponent(task.task_id)}`;
    const ttlMs = Math.max(1, expiresAt - Date.now());
    // Extend, never shorten, the owner's index lease when tasks have different
    // timeouts. Scores let reads prune expired tasks without scanning Redis.
    await this.pub.eval(
      "redis.call('set', KEYS[1], ARGV[1], 'PX', ARGV[2]); " +
      "redis.call('zadd', KEYS[2], ARGV[3], KEYS[1]); " +
      "if redis.call('pttl', KEYS[2]) < tonumber(ARGV[4]) then redis.call('pexpire', KEYS[2], ARGV[4]) end; return 1",
      { keys: [key, index], arguments: [JSON.stringify(task), String(ttlMs), String(expiresAt), String(ttlMs + 3_600_000)] },
    );
  }

  async removeOwnerTaskSummary(ownerID: string, taskID: string): Promise<void> {
    const index = this.ownerTasksKey(ownerID);
    const key = `${index}:task:${encodeURIComponent(taskID)}`;
    await this.pub.multi().del(key).zRem(index, key).exec();
  }

  async listOwnerTaskSummaries(ownerID: string): Promise<proto.TaskSummary[]> {
    const index = this.ownerTasksKey(ownerID);
    const results = await this.pub.multi().zRemRangeByScore(index, "-inf", Date.now()).zRange(index, 0, -1).exec();
    const keys = results[1] as unknown as string[];
    if (!keys.length) return [];
    const summaries: proto.TaskSummary[] = [];
    const stale: string[] = [];
    // Bound individual Redis requests; only small per-owner metadata is read.
    for (let offset = 0; offset < keys.length; offset += 200) {
      const batch = keys.slice(offset, offset + 200);
      const values = await this.pub.mGet(batch);
      values.forEach((raw, i) => {
        if (!raw) { stale.push(batch[i]); return; }
        try { summaries.push(JSON.parse(raw) as proto.TaskSummary); }
        catch { stale.push(batch[i]); }
      });
    }
    if (stale.length) await this.pub.zRem(index, stale);
    return summaries;
  }

  // A short distributed mutation lock complements each Hub's local write queue.
  // All gateways use it for starts, final writes, clear and delete.
  async withSessionLock<T>(ownerID: string, sessionID: string, fn: () => Promise<T>): Promise<T> {
    const key = `${this.sessionKey(ownerID, sessionID)}:lock`;
    const token = crypto.randomUUID();
    const deadline = Date.now() + 10_000;
    while (!(await this.pub.set(key, token, { NX: true, PX: 30_000 }))) {
      if (Date.now() >= deadline) throw new Error("session is busy");
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    let renewalError: unknown;
    const renew = setInterval(() => {
      void this.pub.eval("if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('pexpire', KEYS[1], 30000) else return 0 end", { keys: [key], arguments: [token] })
        .then((renewed) => { if (renewed !== 1) renewalError = new Error("session lock expired"); })
        .catch((e) => { renewalError = e; });
    }, 10_000);
    renew.unref();
    try {
      const result = await fn();
      if (renewalError) throw renewalError;
      return result;
    }
    finally {
      clearInterval(renew);
      await this.pub.eval("if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end", { keys: [key], arguments: [token] });
    }
  }

  async setSessionTask(ownerID: string, task: proto.ActiveSessionTask, expiresAt: number): Promise<void> {
    const base = this.sessionKey(ownerID, task.session_id);
    const key = `${base}:task:${encodeURIComponent(task.task_id)}`;
    const ttl = Math.max(1, Math.ceil((expiresAt - Date.now()) / 1000));
    await this.pub.multi().set(key, JSON.stringify({ task, expiresAt }), { EX: ttl })
      .sAdd(`${base}:tasks`, key).expire(`${base}:tasks`, ttl + 3600).exec();
  }

  async removeSessionTask(ownerID: string, sessionID: string, taskID: string): Promise<void> {
    const base = this.sessionKey(ownerID, sessionID);
    const key = `${base}:task:${encodeURIComponent(taskID)}`;
    await this.pub.multi().del(key).sRem(`${base}:tasks`, key).exec();
  }

  async hasSessionTasks(ownerID: string, sessionID: string): Promise<boolean> {
    // An expired member can cause an extra full read, never a false unchanged response.
    return (await this.pub.sCard(`${this.sessionKey(ownerID, sessionID)}:tasks`)) > 0;
  }

  async listSessionTasks(ownerID: string, sessionID: string): Promise<proto.ActiveSessionTask[]> {
    const index = `${this.sessionKey(ownerID, sessionID)}:tasks`;
    const keys = await this.pub.sMembers(index);
    if (!keys.length) return [];
    const values = await this.pub.mGet(keys);
    const stale: string[] = [];
    const tasks: proto.ActiveSessionTask[] = [];
    values.forEach((raw, i) => {
      try {
        if (raw) {
          const value = JSON.parse(raw) as { task: proto.ActiveSessionTask; expiresAt: number };
          if (value.expiresAt > Date.now()) { tasks.push(value.task); return; }
        }
      } catch { /* discard expired or malformed snapshots */ }
      stale.push(keys[i]);
    });
    if (stale.length) await this.pub.sRem(index, stale);
    return tasks;
  }

  async publishUserMessage(ownerID: string, msg: proto.Message): Promise<void> {
    await this.pub.publish(this.chUsers(),
      JSON.stringify({ kind: "user_msg", owner_id: ownerID, msg, src: this.instanceID } satisfies BusEnvelope));
  }

  async publishPending(reqID: string, msg: proto.Message): Promise<void> {
    await this.pub.publish(this.chUsers(),
      JSON.stringify({ kind: "pending", req_id: reqID, msg } satisfies BusEnvelope));
  }

  async publishAgentsChanged(): Promise<void> {
    await this.pub.publish(this.chUsers(),
      JSON.stringify({ kind: "agents_changed", src: this.instanceID } satisfies BusEnvelope));
  }

  // 跨实例踢线：按 user_id（页面+agent 连接）或 device_key_id（agent 连接）匹配
  async publishKick(userID: string | undefined, deviceKeyID: string | undefined, reason: string): Promise<void> {
    await this.pub.publish(this.chUsers(),
      JSON.stringify({ kind: "kick", user_id: userID, device_key_id: deviceKeyID, reason, src: this.instanceID } satisfies BusEnvelope));
  }

  // connector 目标集同步：广播到各实例，持有该 connector 的实例负责投递
  async publishConnectorSync(connectorID: string, msg: proto.Message): Promise<void> {
    await this.pub.publish(this.chUsers(),
      JSON.stringify({ kind: "connector_sync", connector_id: connectorID, msg, src: this.instanceID } satisfies BusEnvelope));
  }

  // 审批结果广播：各实例检查本地是否有该 agent 连接并生效
  async publishAgentApproval(agentID: string, status: string): Promise<void> {
    await this.pub.publish(this.chUsers(),
      JSON.stringify({ kind: "agent_approval", agent_id: agentID, status, src: this.instanceID } satisfies BusEnvelope));
  }
}
