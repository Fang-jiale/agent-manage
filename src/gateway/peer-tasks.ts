import { createHash, randomUUID } from "node:crypto";
import type { PoolConnection } from "mysql2/promise";
import type { Db } from "../db.ts";
import { lockPeerParents } from "../peer-schema.ts";
import * as proto from "../protocol.ts";
import { logger } from "../util.ts";
import type { Hub } from "./hub.ts";
import { findPeer, notifyPeer, PeerError, peerTarget, type Peer } from "./peer-access.ts";

// Endpoint UUIDs, never public agent names, authorize retries and results.
// This ledger is deliberately separate from human chat sessions and group runs.
type Status = "running" | "completed" | "failed" | "cancelled" | "timeout";
type Row = {
  task_id: string; session_id: string; source_identity: string; target_identity: string;
  source_agent_id: string; target_agent_id: string; client_task_id: string; request_hash: string;
  correlation_id: string | null; thread_id: string | null;
  status: Status; result_text: string; truncated: number; error: string | null;
  created_at: number; expires_at: number; ended_at: number | null;
};
type Route = Pick<Row, "task_id" | "session_id" | "source_identity" | "source_agent_id" | "target_agent_id"
  | "client_task_id" | "thread_id" | "correlation_id" | "expires_at">;

const textLimit = 65_536;
const hash = (values: unknown[]) => createHash("sha256").update(JSON.stringify(values)).digest("hex");
function identifier(value: unknown, name: string): string {
  if (typeof value !== "string" || !value || value !== value.trim() ||
      /[\x00-\x1f\x7f\uD800-\uDFFF]/u.test(value) || [...value].length > 128) {
    throw new PeerError(name + " 必须为 1 到 128 个有效字符");
  }
  return value;
}

function taskIdentifiers(row: Route) {
  return {
    agent_id: row.source_agent_id, target_agent_id: row.target_agent_id,
    task_id: row.task_id, session_id: row.session_id, client_task_id: row.client_task_id,
    ...(row.correlation_id ? { correlation_id: row.correlation_id } : {}),
    ...(row.thread_id ? { thread_id: row.thread_id } : {}),
  };
}

function result(row: Row) {
  return {
    ...taskIdentifiers(row), status: row.status, done: row.status !== "running", text: row.result_text,
    created_at: row.created_at, expires_at: row.expires_at,
    ...(row.ended_at ? { ended_at: row.ended_at } : {}),
    ...(row.truncated ? { truncated: true } : {}),
    ...(row.error ? { error: row.error } : {}),
  };
}

async function read(conn: PoolConnection, where: string, args: unknown[]): Promise<Row | undefined> {
  const [rows] = await conn.query("SELECT * FROM peer_tasks WHERE " + where, args);
  return (rows as Row[])[0];
}

// Progress is ephemeral. The timer checkpoints accumulated text, not one row
// per token. Terminal writes take the same row lock and drain the buffer first.
type Delta = { text: string; truncated: boolean };
const buffers = new WeakMap<Db, Map<string, Delta>>();
function pending(db: Db) {
  let map = buffers.get(db);
  if (!map) buffers.set(db, map = new Map());
  return map;
}

function combine(a: Delta, b: Delta): Delta {
  const text = a.text + b.text;
  if (text.length <= textLimit) return { text, truncated: a.truncated || b.truncated };
  const chars = [...text];
  return { text: chars.slice(0, textLimit).join(""), truncated: a.truncated || b.truncated || chars.length > textLimit };
}

async function deliver(hub: Hub, db: Db, id: string, identity: string, method: string, params: unknown) {
  // An offline caller can still retrieve the committed terminal result.
  try {
    const peer = await findPeer(hub, db, id);
    if (peer?.identity === identity && peer.online) await notifyPeer(hub, peer, method, params);
  } catch (e) {
    logger.warn("peer task notification unavailable", { method, error: String(e) });
  }
}

type End = { status: Exclude<Status, "running">; error?: string; cancelTarget?: boolean; targetIdentity?: string };
export function failPeerDelivery(hub: Hub, db: Db, taskID: string, targetIdentity: string, error: string) {
  return checkpoint(hub, db, taskID, { status: "failed", error, targetIdentity, cancelTarget: true });
}
async function checkpoint(hub: Hub, db: Db, taskID: string, end?: End): Promise<Row | undefined> {
  const cache = pending(db);
  let taken: Delta | undefined;
  let terminal = false;
  const row = await db.withTransaction(async conn => {
    const r = await read(conn, "task_id = ? FOR UPDATE", [taskID]);
    if (end?.targetIdentity && r?.target_identity !== end.targetIdentity) return;
    if (!r || r.status !== "running") {
      cache.delete(taskID);
      return r;
    }
    const now = Date.now();
    if (r.expires_at <= now) end = { status: "timeout", error: "任务超时", cancelTarget: true };
    taken = cache.get(taskID);
    if (!end && !taken) return r;
    if (taken) {
      cache.delete(taskID);
      const next = combine({ text: r.result_text, truncated: !!r.truncated }, taken);
      r.result_text = next.text;
      r.truncated = Number(next.truncated);
    }
    if (end) {
      terminal = true;
      r.status = end.status;
      r.error = end.error ?? null;
      r.ended_at = now;
    }
    await conn.query(`UPDATE peer_tasks SET status=?, result_text=?, truncated=?, error=?, ended_at=? WHERE task_id=?`,
      [r.status, r.result_text, r.truncated, r.error, r.ended_at, taskID]);
    return r;
  }).catch(e => {
    if (taken) cache.set(taskID, combine(taken, cache.get(taskID) ?? { text: "", truncated: false }));
    throw e;
  });
  if (row && terminal) {
    if (end?.cancelTarget) {
      await deliver(hub, db, row.target_agent_id, row.target_identity, proto.METHOD_AGENT_CANCEL,
        { agent_id: row.target_agent_id, task_id: taskID, session_id: row.session_id });
    }
    await deliver(hub, db, row.source_agent_id, row.source_identity, "agent.task.result", result(row));
  }
  return row;
}

async function create(hub: Hub, db: Db, source: Peer, p: Record<string, unknown>) {
  const clientID = identifier(p.client_task_id, "client_task_id");
  const targetID = identifier(p.target_agent_id, "target_agent_id");
  if (source.agent_id === targetID) throw new PeerError("请选择另一位智能体");
  const thread = p.thread_id === undefined ? null : identifier(p.thread_id, "thread_id");
  const correlation = p.correlation_id === undefined ? null : identifier(p.correlation_id, "correlation_id");
  const timeout = p.timeout_ms === undefined ? 300_000 : p.timeout_ms;
  if (typeof timeout !== "number" || !Number.isInteger(timeout) || timeout < 1000 || timeout > 3_600_000) {
    throw new PeerError("timeout_ms 必须为 1000 到 3600000 之间的整数");
  }
  const content = p.content;
  if (typeof content !== "string" || !content.trim() || /[\uD800-\uDFFF]/u.test(content) || Buffer.byteLength(content) > 65_536) {
    throw new PeerError("content 不能为空且不能超过 64 KiB");
  }
  const digest = hash([targetID, content, thread, correlation, timeout]);
  const receipt = (r: Row, duplicate: boolean) => {
    if (r.request_hash !== digest) throw new PeerError("client_task_id 已用于不同的任务");
    return { task_id: r.task_id, session_id: r.session_id, status: r.status, duplicate };
  };
  const where = "source_identity = ? AND client_task_id = ?";
  const keys = [source.identity, clientID];
  // A retry must also work after the destination disconnects.
  const existing = await db.withTransaction(conn => read(conn, where, keys));
  if (existing) {
    if (existing.status === "running" && existing.expires_at <= Date.now()) {
      const expired = await checkpoint(hub, db, existing.task_id);
      if (expired) return receipt(expired, true);
    }
    return receipt(existing, true);
  }
  const target = await peerTarget(hub, db, source, targetID);
  if (!target.online) throw new PeerError("目标 Agent 离线", proto.ERR_AGENT_NOT_FOUND);
  const taskID = "peer-" + randomUUID();
  const sessionID = "peer-" + (thread ? hash([source.identity, target.identity, thread]).slice(0, 48) : randomUUID());
  const row = await db.withTransaction(async conn => {
    if (!await lockPeerParents(conn, source, target)) {
      throw new PeerError("智能体身份已失效", proto.ERR_UNAUTHORIZED);
    }
    const now = Date.now();
    await conn.query(`INSERT INTO peer_tasks (task_id, session_id, source_identity, target_identity,
      source_agent_id, target_agent_id, client_task_id, request_hash, correlation_id, thread_id,
      status, result_text, created_at, expires_at) VALUES (?,?,?,?,?,?,?,?,?,?,'running','',?,?)
      ON DUPLICATE KEY UPDATE task_id = task_id`,
      [taskID, sessionID, source.identity, target.identity, source.agent_id, targetID,
        clientID, digest, correlation, thread, now, now + timeout]);
    const stored = await read(conn, where + " FOR UPDATE", keys);
    if (!stored) throw new Error("peer task insert failed");
    if (stored.task_id === taskID && !hub.taskLimiter.allow("peer:" + source.owner_id)) {
      throw new PeerError("任务发送过于频繁，请稍后再试", proto.ERR_RATE_LIMITED);
    }
    return stored;
  });
  if (row.task_id !== taskID) return receipt(row, true);
  try {
    await notifyPeer(hub, target, proto.METHOD_AGENT_CHAT, {
      agent_id: targetID, task_id: taskID, session_id: sessionID, type: "chat", content,
      metadata: {
        sender: { kind: "agent", agent_id: source.agent_id, display_name: source.display_name,
          ...(source.employee_id ? { employee_id: source.employee_id } : {}) },
        client_task_id: clientID, ...(thread ? { thread_id: thread } : {}),
        ...(correlation ? { correlation_id: correlation } : {}),
      },
    } satisfies proto.AgentChatParams);
  } catch {
    const failed = await checkpoint(hub, db, taskID, { status: "failed", error: "目标 Agent 未能接收任务" });
    if (!failed) throw new PeerError("目标 Agent 已不可用", proto.ERR_AGENT_NOT_FOUND);
    return receipt(failed, false);
  }
  return receipt(row, false);
}

export async function handlePeerTask(hub: Hub, db: Db, source: Peer, msg: proto.Message): Promise<unknown> {
  const p = proto.decodeParams<Record<string, unknown>>(msg);
  const isCreate = msg.method === "agent.task.create";
  const cancel = msg.method === "agent.task.cancel";
  if (!isCreate && !cancel && msg.method !== "agent.task.get") throw new PeerError("未知任务方法", proto.ERR_METHOD_NOT_FOUND);
  const allowed = isCreate ? ["target_agent_id", "client_task_id", "thread_id", "content", "correlation_id", "timeout_ms"]
    : cancel ? ["task_id"] : ["task_id", "client_task_id"];
  if (typeof p !== "object" || Array.isArray(p) || Object.keys(p).some(key => !allowed.includes(key))) {
    throw new PeerError("任务参数无效");
  }
  if (isCreate) return create(hub, db, source, p);
  if (Object.keys(p).length !== 1) throw new PeerError("请提供一个任务标识");
  const key = p.task_id === undefined ? "client_task_id" : "task_id";
  const id = identifier(p[key], key);
  let row = await db.withTransaction(conn => read(conn, "source_identity = ? AND " + key + " = ?", [source.identity, id]));
  if (row?.status === "running" && (cancel || row.expires_at <= Date.now())) {
    row = await checkpoint(hub, db, row.task_id, cancel ? { status: "cancelled", cancelTarget: true } : undefined);
  }
  if (!row) throw new PeerError("任务不存在或不属于当前 Agent", proto.ERR_UNAUTHORIZED);
  return result(row);
}

export async function handlePeerProgress(hub: Hub, db: Db, source: Peer, value: proto.ProgressValue): Promise<void> {
  if (typeof value.task_id !== "string" || !/^peer-[a-f0-9-]{36}$/.test(value.task_id) ||
      (value.agent_id && value.agent_id !== source.agent_id)) return;
  // Do not read the growing result_text on each streaming frame.
  const row = await db.withTransaction(async conn => {
    const [rows] = await conn.query(`SELECT source_identity, source_agent_id, target_agent_id, task_id,
      session_id, client_task_id, thread_id, correlation_id, expires_at FROM peer_tasks
      WHERE task_id=? AND target_identity=? AND status='running'`, [value.task_id, source.identity]);
    return (rows as Route[])[0];
  });
  if (!row || row.target_agent_id !== source.agent_id || (value.session_id && value.session_id !== row.session_id)) return;
  if (row.expires_at <= Date.now()) { await checkpoint(hub, db, row.task_id); return; }
  let caller: Peer;
  try {
    caller = await peerTarget(hub, db, source, row.source_agent_id);
  } catch (e) {
    if (!(e instanceof PeerError)) throw e;
    await checkpoint(hub, db, row.task_id, { status: "failed", cancelTarget: true, error: "Agent 间通信权限已失效" });
    return;
  }
  if (caller.identity !== row.source_identity) return;
  if (["confirm_required", "prompt_required", "block_required"].includes(value.type ?? "")) {
    await checkpoint(hub, db, row.task_id, { status: "failed", cancelTarget: true,
      error: "Agent 间任务不支持人工确认、提问或表单交互" });
    return;
  }
  const content = Array.isArray(value.content) ? value.content : [];
  if (!value.type || value.type === "text" || value.type === "result") {
    const text = content.map(item => typeof item?.text === "string" ? item.text : "").join("");
    const cache = pending(db);
    const current = cache.get(row.task_id) ?? { text: "", truncated: false };
    if (text && !current.truncated) cache.set(row.task_id, combine(current, { text, truncated: false }));
  }
  const error = typeof value.error === "string" ? [...value.error].slice(0, 2048).join("") : "";
  if (error || value.done || value.kind === proto.PROGRESS_KIND_END) {
    await checkpoint(hub, db, row.task_id, error ? { status: "failed", error } : { status: "completed" });
  } else if (caller.online) {
    await notifyPeer(hub, caller, "agent.task.progress", {
      ...taskIdentifiers(row), status: "running", done: false, kind: value.kind, type: value.type,
      content, name: value.name, percentage: value.percentage,
    });
  }
}

export async function expirePeerTasks(hub: Hub, db: Db): Promise<void> {
  const due = await db.withTransaction(async conn => {
    const [rows] = await conn.query(`SELECT task_id FROM peer_tasks
      WHERE status='running' AND expires_at <= ? ORDER BY expires_at LIMIT 200`, [Date.now()]);
    return (rows as { task_id: string }[]).map(row => row.task_id);
  });
  const ids = [...new Set([...due, ...pending(db).keys()])];
  for (let i = 0; i < ids.length; i += 5) {
    await Promise.all(ids.slice(i, i + 5).map(id => checkpoint(hub, db, id)));
  }
}
