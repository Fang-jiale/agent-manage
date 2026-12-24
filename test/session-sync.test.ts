import { test } from "node:test";
import assert from "node:assert/strict";
import WebSocket from "ws";
import * as proto from "../src/protocol.ts";
import { Db, type DbMessage, type DbSession } from "../src/db.ts";
import type { Bus } from "../src/bus.ts";
import { Hub } from "../src/gateway/hub.ts";
import { handleAgentMessage, handleForwardedProgress, handleUserMessage } from "../src/gateway/dispatch.ts";
import { handleTaskCreate } from "../src/gateway/orchestration.ts";
import { handleMessageList, handleSessionClear, handleSessionCreate, handleSessionDelete, handleSessionRename, handleSessionInfo, handleSessionList, storedPreview } from "../src/gateway/sessions.ts";
import type { AgentConn, UserConn } from "../src/gateway/types.ts";

class MemoryDb {
  sessions = new Map<string, DbSession>();
  messages = new Map<string, DbMessage>();
  beforeAppend?: (message: DbMessage) => Promise<void>;
  async getSession(owner: string, id: string) {
    const row = this.sessions.get(id);
    return row?.owner_id === owner ? row : undefined;
  }
  async createSession(row: { id: string; owner_id: string; agent_id: string; title: string; workdir?: string | null }) {
    if (this.sessions.has(row.id)) throw new Error("duplicate session");
    const stored = { ...row, workdir: row.workdir ?? null, created_at: Date.now(), updated_at: Date.now(),
      message_count: 0, preview: "", history_version: 1, last_message_id: null as string | null,
      last_message_role: null as string | null, last_message_at: null as number | null };
    this.sessions.set(row.id, stored);
    return stored;
  }
  async getAgentRow(id: string) { return { id, owner_id: "owner" }; }
  async getDigitalEmployee() { return undefined; }
  async appendMessage(row: DbMessage) {
    await this.beforeAppend?.(row);
    if (!(await this.getSession(row.owner_id, row.session_id))) throw new Error("session not found");
    const prior = this.messages.get(row.id);
    if (prior) {
      if (prior.owner_id === row.owner_id && prior.session_id === row.session_id && prior.role === row.role && prior.content === row.content) return;
      throw new Error("message id already used");
    }
    const lastAt = Math.max(0, ...[...this.messages.values()].filter((m) => m.session_id === row.session_id).map((m) => m.created_at));
    const createdAt = Math.max(row.created_at, lastAt + 1);
    this.messages.set(row.id, { ...row, created_at: createdAt });
    const session = this.sessions.get(row.session_id)!;
    session.message_count++; session.history_version++;
    session.preview = storedPreview(row.role, row.content);
    session.last_message_id = row.id; session.last_message_role = row.role; session.last_message_at = createdAt;
    session.updated_at = createdAt;
  }
  async touchSession(id: string, at: number) { const row = this.sessions.get(id); if (row) row.updated_at = Math.max(row.updated_at, at); }
  async listMessages(owner: string, id: string, limit: number, before?: number, beforeID?: string) {
    return [...this.messages.values()].filter((m) => m.owner_id === owner && m.session_id === id && (before === undefined || m.created_at < before || (m.created_at === before && !!beforeID && m.id < beforeID)))
      .sort((a, b) => a.created_at - b.created_at || a.id.localeCompare(b.id)).slice(-limit);
  }
  async listSessions(owner: string, agentId?: string) {
    return [...this.sessions.values()].filter(s => s.owner_id === owner && (!agentId || s.agent_id === agentId))
      .sort((a, b) => b.updated_at - a.updated_at || a.id.localeCompare(b.id));
  }
  async countMessages(owner: string, id: string) { return (await this.listMessages(owner, id, Number.MAX_SAFE_INTEGER)).length; }
  async renameSession(owner: string, id: string, title: string) {
    const row = await this.getSession(owner, id);
    if (!row) return false;
    if (row.title !== title) { row.title = title; row.history_version++; row.updated_at++; }
    return true;
  }
  async clearSessionMessages(owner: string, id: string) {
    const row = await this.getSession(owner, id);
    if (!row) return false;
    for (const [key, m] of this.messages) if (m.owner_id === owner && m.session_id === id) this.messages.delete(key);
    row.message_count = 0; row.preview = ""; row.history_version++;
    row.last_message_id = null; row.last_message_role = null; row.last_message_at = null;
    return true;
  }
  async deleteSession(owner: string, id: string) {
    if (!(await this.clearSessionMessages(owner, id))) return false;
    this.sessions.delete(id);
    return true;
  }
}

function socket() {
  const sent: proto.Message[] = [];
  const ws = { readyState: WebSocket.OPEN, bufferedAmount: 0, send: (raw: string) => sent.push(JSON.parse(raw)), close() {} } as unknown as WebSocket;
  return { ws, sent };
}
function user(hub: Hub, owner = "owner") {
  const s = socket();
  const conn: UserConn = { ws: s.ws, userID: owner, isAdmin: false, ownOnly: true, alive: true, lastHeartbeat: Date.now() };
  hub.users.set(conn.ws, conn);
  return { ...s, conn };
}
function agent(hub: Hub, owner = "owner") {
  const s = socket();
  const conn = { id: "agent", ownerID: owner, ws: s.ws, capabilities: [], lastHeartbeat: Date.now(), status: "online" } as unknown as AgentConn;
  hub.agents.set(conn.id, conn);
  return { ...s, conn };
}
function fixture(db = new MemoryDb()) {
  const hub = new Hub(90_000, 120_000, 300_000);
  hub.db = db as unknown as Db;
  const first = user(hub);
  const second = user(hub);
  const other = user(hub, "other");
  const a = agent(hub);
  return { hub, db, first, second, other, a };
}
async function dispose(hub: Hub) { hub.shutdown(); await hub.waitForAllSessionWrites(); }
function task(taskID: string, messageID?: string): proto.TaskCreateParams {
  return { task_id: taskID, session_id: "session", agent_id: "agent", type: "chat", content: "hello", ...(messageID ? { metadata: { client_message_id: messageID } } : {}) };
}
function progress(hub: Hub, a: AgentConn, taskID: string, extra: Partial<proto.ProgressValue>) {
  handleAgentMessage(hub, a, JSON.stringify(proto.newNotification(proto.METHOD_PROGRESS, { token: taskID, value: { task_id: taskID, agent_id: a.id, kind: proto.PROGRESS_KIND_REPORT, ...extra } })));
}
async function history(hub: Hub, u: UserConn, db: MemoryDb): Promise<proto.MessageListResult> {
  const reply = socket();
  await handleMessageList(hub, { ...u, ws: reply.ws }, proto.newRequest("history", proto.METHOD_MESSAGE_LIST, { session_id: "session" }), db as unknown as Db);
  assert.equal(reply.sent[0]?.error, undefined);
  return reply.sent[0].result as proto.MessageListResult;
}

test("session mutations notify every tab of the owner after saving", async () => {
  const f = fixture();
  try {
    await handleSessionCreate(f.hub, f.first.conn, proto.newRequest("create", proto.METHOD_SESSION_CREATE, { id: "session", agent_id: "agent" }), f.db as unknown as Db);
    await handleSessionRename(f.hub, f.first.conn, proto.newRequest("rename", proto.METHOD_SESSION_RENAME, { id: "session", title: "renamed" }), f.db as unknown as Db);
    assert.equal(f.db.sessions.get("session")?.title, "renamed");
    for (const tab of [f.first, f.second]) assert.equal(tab.sent.filter((m) => m.method === proto.METHOD_SESSION_CHANGED).length, 2);
    assert.equal(f.other.sent.length, 0);
  } finally { await dispose(f.hub); }
});

test("history recovers empty running tasks, partial output and answered confirmations", async () => {
  const f = fixture();
  try {
    await handleTaskCreate(f.hub, f.first.conn, proto.newRequest("create", proto.METHOD_TASK_CREATE, task("task")));
    let snapshot = await history(f.hub, f.second.conn, f.db);
    assert.equal(snapshot.messages.length, 1);
    assert.equal(snapshot.active_tasks[0].status, "running");
    assert.deepEqual(snapshot.active_tasks[0].content.chunks, []);
    progress(f.hub, f.a.conn, "task", { type: proto.CHUNK_TYPE_TEXT, content: proto.textContent("partial") });
    progress(f.hub, f.a.conn, "task", { type: proto.CHUNK_TYPE_CONFIRM_REQUIRED, confirm_id: "confirm", content: proto.textContent("Continue?") });
    snapshot = await history(f.hub, f.second.conn, f.db);
    assert.equal(snapshot.active_tasks[0].status, "waiting");
    assert.equal(snapshot.active_tasks[0].content.chunks.length, 2);
    f.hub.markRespondedChunk("task", "confirm", "", "", { decision: "allow" });
    snapshot = await history(f.hub, f.second.conn, f.db);
    assert.equal(snapshot.active_tasks[0].status, "running");
    assert.equal((snapshot.active_tasks[0].content.chunks[1] as unknown as { answered: boolean }).answered, true);
    progress(f.hub, f.a.conn, "task", { done: true });
    snapshot = await history(f.hub, f.second.conn, f.db);
    assert.equal(snapshot.messages.length, 2);
    assert.deepEqual(snapshot.active_tasks, []);
    assert.equal(snapshot.messages[1].task_id, "task");
  } finally { await dispose(f.hub); }
});

test("delayed user and assistant writes finish before history and committed notifications", async () => {
  const f = fixture();
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  f.db.beforeAppend = async (m) => { if (m.role === "user") await gate; };
  try {
    f.hub.trackTask("task", "agent", "owner", "session");
    const userWrite = f.hub.persistUserMessage(task("task"), "session", "owner");
    progress(f.hub, f.a.conn, "task", { type: proto.CHUNK_TYPE_TEXT, content: proto.textContent("result"), done: true });
    let resolved = false;
    const read = history(f.hub, f.second.conn, f.db).then((r) => { resolved = true; return r; });
    await new Promise((r) => setTimeout(r, 5));
    assert.equal(resolved, false);
    assert.equal(f.db.messages.size, 0);
    release();
    await userWrite;
    const result = await read;
    assert.deepEqual(result.messages.map((m) => m.role), ["user", "assistant"]);
    assert.ok(f.second.sent.some((m) => m.method === proto.METHOD_SESSION_CHANGED));
  } finally { release(); await dispose(f.hub); }
});

test("clear and delete refuse running tasks, then clear both tabs and ignore late output", async () => {
  const f = fixture();
  try {
    await handleTaskCreate(f.hub, f.first.conn, proto.newRequest("create", proto.METHOD_TASK_CREATE, task("task")));
    for (const handler of [handleSessionClear, handleSessionDelete]) {
      await handler(f.hub, f.first.conn, proto.newRequest("busy", proto.METHOD_SESSION_CLEAR, { id: "session" }), f.db as unknown as Db);
      assert.equal(f.first.sent.at(-1)?.error?.code, proto.ERR_INVALID_PARAMS);
      assert.equal(f.db.messages.size, 1);
    }
    progress(f.hub, f.a.conn, "task", { type: proto.CHUNK_TYPE_TEXT, content: proto.textContent("result"), done: true });
    await handleSessionClear(f.hub, f.first.conn, proto.newRequest("clear", proto.METHOD_SESSION_CLEAR, { id: "session" }), f.db as unknown as Db);
    assert.equal(f.db.messages.size, 0);
    assert.ok(f.db.sessions.has("session"));
    assert.equal((f.second.sent.findLast((m) => m.method === proto.METHOD_SESSION_CHANGED)?.params as proto.SessionChangedParams).messages_cleared, true);
    const progressCount = f.second.sent.filter((m) => m.method === proto.METHOD_ADMIN_PROGRESS).length;
    progress(f.hub, f.a.conn, "task", { type: proto.CHUNK_TYPE_TEXT, content: proto.textContent("late"), done: true });
    await f.hub.waitForSessionWrites("owner", "session");
    assert.equal(f.db.messages.size, 0);
    assert.equal(f.second.sent.filter((m) => m.method === proto.METHOD_ADMIN_PROGRESS).length, progressCount);
    await handleSessionDelete(f.hub, f.first.conn, proto.newRequest("delete", proto.METHOD_SESSION_DELETE, { id: "session" }), f.db as unknown as Db);
    assert.equal(f.db.sessions.size, 0);
  } finally { await dispose(f.hub); }
});

test("retry reuses a user message ID and assistant history belongs to the task owner", async () => {
  const f = fixture();
  try {
    for (const id of ["first", "retry"]) {
      await handleTaskCreate(f.hub, f.first.conn, proto.newRequest(id, proto.METHOD_TASK_CREATE, task(id, "client-message")));
      progress(f.hub, f.a.conn, id, { type: proto.CHUNK_TYPE_TEXT, content: proto.textContent(id), done: true });
      await f.hub.waitForSessionWrites("owner", "session");
    }
    const messages = [...f.db.messages.values()];
    assert.equal(messages.filter((m) => m.role === "user").length, 1);
    assert.equal(messages.filter((m) => m.role === "assistant").length, 2);
    await f.db.createSession({ id: "admin-session", owner_id: "admin", agent_id: "agent", title: "Admin task" });
    f.hub.trackTask("admin-task", "agent", "admin", "admin-session");
    progress(f.hub, f.a.conn, "admin-task", { type: proto.CHUNK_TYPE_TEXT, content: proto.textContent("admin result"), done: true });
    await f.hub.waitForSessionWrites("admin", "admin-session");
    assert.equal([...f.db.messages.values()].find((m) => m.task_id === "admin-task")?.owner_id, "admin");
  } finally { await dispose(f.hub); }
});

test("cross-instance progress is buffered at its task authority and snapshots are shared", async () => {
  const db = new MemoryDb();
  const origin = fixture(db);
  const remote = fixture(db);
  origin.hub.agents.clear();
  const records = new Map<string, proto.ActiveSessionTask>();
  const hubs = new Map([["origin", origin.hub], ["remote", remote.hub]]);
  const makeBus = (instanceID: string) => ({
    instanceID, registryTtlMs: 60_000,
    withSessionLock: async <T>(_owner: string, _session: string, fn: () => Promise<T>) => fn(),
    getAgent: async () => ({ id: "agent", owner_id: "owner", instance_id: "remote", capabilities: [] }),
    sendToAgent: async (instance: string, id: string, msg: proto.Message) => hubs.get(instance)!.deliverToLocalAgent(id, msg, instanceID),
    sendTaskProgress: async (instance: string, id: string, value: proto.ProgressValue) => handleForwardedProgress(hubs.get(instance)!, id, value),
    publishUserMessage: async (owner: string, msg: proto.Message) => { for (const [id, hub] of hubs) if (id !== instanceID) hub.deliverToLocalUsers(owner, msg); },
    publishTaskResponded: async (owner: string, params: proto.TaskRespondParams) => { for (const hub of hubs.values()) if (hub.tasks.get(params.task_id)?.ownerID === owner) hub.markRespondedChunk(params.task_id, params.confirm_id ?? "", params.prompt_id ?? "", params.block_id ?? "", params.response); },
    publishTaskCancel: async (owner: string, params: proto.TaskCancelParams, isAdmin: boolean) => { for (const hub of hubs.values()) hub.cancelTaskFamily(owner, params, isAdmin); },
    setSessionTask: async (_owner: string, value: proto.ActiveSessionTask) => { records.set(value.task_id, JSON.parse(JSON.stringify(value))); },
    setOwnerTaskSummary: async () => {},
    removeOwnerTaskSummary: async () => {},
    listOwnerTaskSummaries: async () => [],
    removeSessionTask: async (_owner: string, _session: string, id: string) => { records.delete(id); },
    listSessionTasks: async () => [...records.values()],
  } as unknown as Bus);
  origin.hub.bus = makeBus("origin");
  remote.hub.bus = makeBus("remote");
  try {
    await handleTaskCreate(origin.hub, origin.first.conn, proto.newRequest("create", proto.METHOD_TASK_CREATE, task("task")));
    await new Promise((r) => setTimeout(r, 0));
    progress(remote.hub, remote.a.conn, "task", { type: proto.CHUNK_TYPE_CONFIRM_REQUIRED, confirm_id: "confirm", content: proto.textContent("Continue?") });
    await new Promise((r) => setTimeout(r, 220));
    await origin.hub.waitForSessionWrites("owner", "session");
    const active = await history(remote.hub, remote.first.conn, db);
    assert.equal(active.active_tasks[0].status, "waiting");
    assert.equal(remote.hub.taskBuffers.size, 0);
    assert.equal(origin.hub.taskBuffers.get("task")?.chunks.length, 1);
    await handleSessionClear(remote.hub, remote.first.conn, proto.newRequest("busy", proto.METHOD_SESSION_CLEAR, { id: "session" }), db as unknown as Db);
    assert.equal(remote.first.sent.at(-1)?.error?.code, proto.ERR_INVALID_PARAMS);
    progress(remote.hub, remote.a.conn, "task", { type: proto.CHUNK_TYPE_TEXT, content: proto.textContent("done"), done: true });
    await origin.hub.waitForSessionWrites("owner", "session");
    const done = await history(remote.hub, remote.first.conn, db);
    assert.deepEqual(done.active_tasks, []);
    assert.equal(done.messages.filter((m) => m.role === "assistant").length, 1);
    assert.equal(origin.hub.tasks.size, 0);
    assert.equal(records.size, 0);
    await handleTaskCreate(origin.hub, origin.first.conn, proto.newRequest("second", proto.METHOD_TASK_CREATE, task("cancel-from-remote", "message-cancel")));
    await new Promise((r) => setTimeout(r, 0));
    handleUserMessage(remote.hub, remote.other.conn, JSON.stringify(proto.newRequest("denied", proto.METHOD_TASK_CANCEL, { task_id: "cancel-from-remote", session_id: "session", agent_id: "agent" })));
    await new Promise((r) => setTimeout(r, 0));
    assert.ok(origin.hub.tasks.has("cancel-from-remote"));
    handleUserMessage(remote.hub, remote.first.conn, JSON.stringify(proto.newRequest("cancel", proto.METHOD_TASK_CANCEL, { task_id: "cancel-from-remote", session_id: "session", agent_id: "agent" })));
    await new Promise((r) => setTimeout(r, 0));
    await origin.hub.waitForSessionWrites("owner", "session");
    assert.equal(origin.hub.tasks.size, 0);
    assert.equal(records.size, 0);
    const cancelled = (await history(remote.hub, remote.first.conn, db)).messages.find((m) => m.task_id === "cancel-from-remote" && m.role === "assistant")!;
    assert.equal((cancelled.content as { status: string }).status, "cancelled");
    assert.ok(remote.a.sent.some((m) => m.method === proto.METHOD_AGENT_CANCEL));
  } finally { await dispose(origin.hub); await dispose(remote.hub); }
});

test("ordinary streaming chunks do not repeatedly invalidate the session directory", async () => {
  const f = fixture();
  try {
    await handleTaskCreate(f.hub, f.first.conn, proto.newRequest("create", proto.METHOD_TASK_CREATE, task("task")));
    await f.hub.waitForSessionWrites("owner", "session");
    const before = f.second.sent.filter((m) => m.method === proto.METHOD_SESSION_CHANGED).length;
    for (let i = 0; i < 30; i++) progress(f.hub, f.a.conn, "task", { type: proto.CHUNK_TYPE_TEXT, content: proto.textContent(String(i)) });
    await new Promise((r) => setTimeout(r, 220));
    await f.hub.waitForSessionWrites("owner", "session");
    assert.equal(f.second.sent.filter((m) => m.method === proto.METHOD_SESSION_CHANGED).length, before);
    progress(f.hub, f.a.conn, "task", { type: proto.CHUNK_TYPE_CONFIRM_REQUIRED, confirm_id: "confirm" });
    await f.hub.waitForSessionWrites("owner", "session");
    assert.equal(f.second.sent.filter((m) => m.method === proto.METHOD_SESSION_CHANGED).length, before + 1);
  } finally { await dispose(f.hub); }
});

test("a failed user write prevents task dispatch and frees the running reservation", async () => {
  const f = fixture();
  f.db.beforeAppend = async () => { throw new Error("disk unavailable"); };
  try {
    await assert.rejects(handleTaskCreate(f.hub, f.first.conn, proto.newRequest("create", proto.METHOD_TASK_CREATE, task("task"))), /disk unavailable/);
    assert.equal(f.a.sent.length, 0);
    assert.equal(f.hub.tasks.size, 0);
    assert.equal(f.hub.taskBuffers.size, 0);
  } finally { await dispose(f.hub); }
});

test("message pagination uses a timestamp and ID cursor without dropping equal timestamps", async () => {
  const f = fixture();
  await f.db.createSession({ id: "session", owner_id: "owner", agent_id: "agent", title: "pagination" });
  for (let i = 0; i < 5; i++) f.db.messages.set(`message-${i}`, { id: `message-${i}`, owner_id: "owner", session_id: "session", agent_id: "agent", role: "user", content: "{}", task_id: null, created_at: 1000 });
  try {
    const newest = await f.db.listMessages("owner", "session", 2);
    const reply = socket();
    await handleMessageList(f.hub, { ...f.first.conn, ws: reply.ws }, proto.newRequest("earlier", proto.METHOD_MESSAGE_LIST, { session_id: "session", limit: 2, before: newest[0].created_at, before_id: newest[0].id }), f.db as unknown as Db);
    assert.deepEqual((reply.sent[0].result as proto.MessageListResult).messages.map((m) => m.id), ["message-1", "message-2"]);
    await handleMessageList(f.hub, { ...f.first.conn, ws: reply.ws }, proto.newRequest("invalid", proto.METHOD_MESSAGE_LIST, { session_id: "session", before_id: "message-1" }), f.db as unknown as Db);
    assert.equal(reply.sent.at(-1)?.error?.code, proto.ERR_INVALID_PARAMS);
    let sql = "";
    let values: unknown[] = [];
    await Db.prototype.listMessages.call({ pool: { query: async (q: string, params: unknown[]) => { sql = q; values = params; return [[]]; } } } as unknown as Db, "owner", "session", 2, 1000, "message-3");
    assert.match(sql, /ORDER BY created_at DESC, id DESC LIMIT/);
    assert.match(sql, /ORDER BY created_at ASC, id ASC/);
    assert.deepEqual(values, ["session", "owner", 1000, 1000, "message-3", 2]);
  } finally { await dispose(f.hub); }
});

test("database append validates parent ownership and safely reuses an identical message ID", async () => {
  const row: DbMessage = { id: "message", session_id: "session", owner_id: "owner", agent_id: "agent", role: "user", content: '{"text":"hello"}', task_id: "first", created_at: 1000 };
  const queries: string[] = [];
  let sessionExists = true;
  let prior: DbMessage | undefined = row;
  const fakeDb = { withTransaction: async (fn: (connection: unknown) => Promise<void>) => fn({ query: async (sql: string) => {
    queries.push(sql);
    if (/^SELECT id(?:, last_message_at)? FROM sessions/.test(sql)) return [sessionExists ? [{ id: "session", last_message_at: 0 }] : []];
    if (sql.startsWith("SELECT * FROM messages")) return [prior ? [prior] : []];
    return [{ affectedRows: 1 }];
  } }) } as unknown as Db;
  await Db.prototype.appendMessage.call(fakeDb, { ...row, task_id: "retry" });
  assert.equal(queries.some((sql) => sql.startsWith("INSERT")), false);
  prior = { ...row, owner_id: "another-owner" };
  await assert.rejects(Db.prototype.appendMessage.call(fakeDb, row), /message id already used/);
  sessionExists = false;
  prior = undefined;
  await assert.rejects(Db.prototype.appendMessage.call(fakeDb, row), /session not found/);
});

for (const outcome of ["failed", "cancelled", "timeout", "completed"] as const) {
  test(`history preserves ${outcome} status and timing, including empty output`, async () => {
    const f = fixture();
    try {
      f.hub.trackTask("task", "agent", "owner", "session", outcome === "timeout" ? { timeoutMs: 10 } : undefined);
      await f.hub.persistUserMessage(task("task"), "session", "owner");
      if (outcome === "timeout") await new Promise((r) => setTimeout(r, 30));
      else if (outcome === "cancelled") f.hub.cancelTaskFamily("owner", { task_id: "task" });
      else progress(f.hub, f.a.conn, "task", { done: true, ...(outcome === "failed" ? { error: "command failed" } : {}) });
      const result = await history(f.hub, f.second.conn, f.db);
      const assistant = result.messages.find((m) => m.role === "assistant");
      assert.ok(assistant, "even an empty completion must have a persisted message");
      const content = assistant.content as { status: string; error?: string; duration_ms: number; started_at: number };
      assert.equal(content.status, outcome);
      assert.ok(content.duration_ms >= 0);
      assert.ok(content.started_at > 0);
      assert.equal(!!content.error, outcome !== "completed");
      assert.equal(result.active_tasks.length, 0);
    } finally { await dispose(f.hub); }
  });
}

test("failed final writes return storage errors, then recover the same message exactly once", async () => {
  const f = fixture();
  let failing = true;
  f.db.beforeAppend = async (m) => { if (m.role === "assistant" && failing) throw new Error("temporary storage failure"); };
  try {
    await handleTaskCreate(f.hub, f.first.conn, proto.newRequest("create", proto.METHOD_TASK_CREATE, task("task")));
    progress(f.hub, f.a.conn, "task", { type: proto.CHUNK_TYPE_TEXT, content: proto.textContent("preserve this result"), done: true });
    await assert.rejects(history(f.hub, f.second.conn, f.db), /temporary storage failure/);
    assert.equal(f.db.messages.size, 1);
    handleUserMessage(f.hub, f.second.conn, JSON.stringify(proto.newRequest("failed-history", proto.METHOD_MESSAGE_LIST, { session_id: "session" })));
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(f.second.sent.find((m) => m.id === "failed-history")?.error?.code, proto.ERR_INTERNAL_ERROR);
    failing = false;
    const recovered = await history(f.hub, f.second.conn, f.db);
    const assistant = recovered.messages.find((m) => m.role === "assistant")!;
    assert.ok(JSON.stringify(assistant.content).includes("preserve this result"));
    const repeated = await history(f.hub, f.second.conn, f.db);
    assert.equal(repeated.messages.length, 2);
    assert.equal(repeated.messages.find((m) => m.role === "assistant")!.id, assistant.id);
  } finally { failing = false; await dispose(f.hub); }
});

test("a committed message followed by a failed session touch is retried without duplicating it", async () => {
  const f = fixture();
  const touch = f.db.touchSession.bind(f.db);
  let failing = true;
  f.db.touchSession = async (id, at) => {
    if (failing && [...f.db.messages.values()].some((m) => m.role === "assistant")) throw new Error("touch failed");
    await touch(id, at);
  };
  try {
    await handleTaskCreate(f.hub, f.first.conn, proto.newRequest("create", proto.METHOD_TASK_CREATE, task("task")));
    progress(f.hub, f.a.conn, "task", { done: true });
    await assert.rejects(history(f.hub, f.second.conn, f.db), /touch failed/);
    const storedID = [...f.db.messages.values()].find((m) => m.role === "assistant")!.id;
    failing = false;
    const recovered = await history(f.hub, f.second.conn, f.db);
    assert.equal(recovered.messages.length, 2);
    assert.equal(recovered.messages.find((m) => m.role === "assistant")!.id, storedID);
  } finally { failing = false; await dispose(f.hub); }
});

test("graceful shutdown drains in-flight history and records interrupted tasks as failed", async () => {
  const f = fixture();
  try {
    await handleTaskCreate(f.hub, f.first.conn, proto.newRequest("create", proto.METHOD_TASK_CREATE, task("task")));
    progress(f.hub, f.a.conn, "task", { type: proto.CHUNK_TYPE_TEXT, content: proto.textContent("partial") });
    f.hub.shutdown();
    await f.hub.waitForAllSessionWrites();
    assert.equal(f.hub.tasks.size, 0);
    const assistant = [...f.db.messages.values()].find((m) => m.role === "assistant")!;
    const content = JSON.parse(assistant.content);
    assert.equal(content.status, "failed");
    assert.match(content.error, /中断/);
    assert.ok(JSON.stringify(content.chunks).includes("partial"));
  } finally { await dispose(f.hub); }
});

test("background final retry shares one write with reconciliation and clears its timer after recovery", async () => {
  const f = fixture();
  let attempts = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let backgroundStarted!: () => void;
  const started = new Promise<void>((resolve) => { backgroundStarted = resolve; });
  f.db.beforeAppend = async (m) => {
    if (m.role !== "assistant") return;
    attempts++;
    if (attempts === 1) throw new Error("temporary final write failure");
    backgroundStarted();
    await gate;
  };
  try {
    await handleTaskCreate(f.hub, f.first.conn, proto.newRequest("create", proto.METHOD_TASK_CREATE, task("task")));
    progress(f.hub, f.a.conn, "task", { done: true });
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("background retry did not start")), 2000);
      void started.then(() => { clearTimeout(timer); resolve(); });
    });
    const read = history(f.hub, f.second.conn, f.db);
    await new Promise((r) => setTimeout(r, 5));
    assert.equal(attempts, 2, "read must join the background write instead of dispatching another one");
    release();
    assert.equal((await read).messages.length, 2);
    const pending = (f.hub as unknown as { pendingFinalMessages: Map<string, unknown> }).pendingFinalMessages;
    assert.equal(pending.size, 0);
    await new Promise((r) => setTimeout(r, 550));
    assert.equal(attempts, 2, "successful recovery must remove the pending retry timer");
  } finally { release(); await dispose(f.hub); }
});

test("shutdown cancels pending final retry timers before draining", async () => {
  const f = fixture();
  let attempts = 0;
  let failing = true;
  f.db.beforeAppend = async (m) => {
    if (m.role !== "assistant") return;
    attempts++;
    if (failing) throw new Error("temporary final write failure");
  };
  try {
    await handleTaskCreate(f.hub, f.first.conn, proto.newRequest("create", proto.METHOD_TASK_CREATE, task("task")));
    progress(f.hub, f.a.conn, "task", { done: true });
    await assert.rejects(history(f.hub, f.second.conn, f.db), /temporary final write failure/);
    f.hub.shutdown();
    const pending = (f.hub as unknown as { pendingFinalMessages: Map<string, { retryTimer?: NodeJS.Timeout }> }).pendingFinalMessages;
    assert.ok([...pending.values()].every((entry) => entry.retryTimer === undefined));
    failing = false;
    await f.hub.waitForAllSessionWrites();
    const afterDrain = attempts;
    await new Promise((r) => setTimeout(r, 550));
    assert.equal(attempts, afterDrain);
  } finally { failing = false; await dispose(f.hub); }
});

test("a task finishing during a delayed history read cannot return old rows with no active task", async () => {
  const f = fixture();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let readStarted!: () => void;
  const started = new Promise<void>((resolve) => { readStarted = resolve; });
  const list = f.db.listMessages.bind(f.db);
  let delayNextRead = true;
  f.db.listMessages = async (...args) => {
    const rows = await list(...args);
    if (delayNextRead) { delayNextRead = false; readStarted(); await gate; }
    return rows;
  };
  try {
    await handleTaskCreate(f.hub, f.first.conn, proto.newRequest("create", proto.METHOD_TASK_CREATE, task("task")));
    const read = history(f.hub, f.second.conn, f.db);
    await started;
    progress(f.hub, f.a.conn, "task", { type: proto.CHUNK_TYPE_TEXT, content: proto.textContent("completed while reading"), done: true });
    release();
    const result = await read;
    assert.equal(result.active_tasks.length, 0);
    assert.equal(result.messages.length, 2);
    assert.ok(JSON.stringify(result.messages[1].content).includes("completed while reading"));
  } finally { release(); await dispose(f.hub); }
});


test("unchanged history reads only session metadata and keeps full reads for active tasks", async () => {
  const f = fixture();
  try {
    await handleTaskCreate(f.hub, f.first.conn, proto.newRequest("create", proto.METHOD_TASK_CREATE, task("task", "client-id")));
    const version = f.db.sessions.get("session")!.history_version;
    const whileRunning = socket();
    await handleMessageList(f.hub, { ...f.first.conn, ws: whileRunning.ws }, proto.newRequest("active", proto.METHOD_MESSAGE_LIST, {
      session_id: "session", if_version: version,
    }), f.db as unknown as Db);
    assert.equal((whileRunning.sent[0].result as proto.MessageListResult).active_tasks.length, 1);
    assert.notEqual((whileRunning.sent[0].result as proto.MessageListResult).not_modified, true);
    progress(f.hub, f.a.conn, "task", { done: true, type: "text", content: proto.textContent("reply") });
    await f.hub.waitForAllSessionWrites();
    const committed = f.db.sessions.get("session")!;
    let messageReads = 0, countReads = 0;
    f.db.listMessages = async () => { messageReads++; throw Error("must not read unchanged payload"); };
    f.db.countMessages = async () => { countReads++; throw Error("must not recount cached history"); };
    const response = socket();
    await handleMessageList(f.hub, { ...f.first.conn, ws: response.ws }, proto.newRequest("unchanged", proto.METHOD_MESSAGE_LIST, {
      session_id: "session", if_version: committed.history_version,
    }), f.db as unknown as Db);
    const result = response.sent[0].result as proto.MessageListResult;
    assert.equal(result.not_modified, true); assert.equal(result.total, 2);
    assert.deepEqual(result.messages, []); assert.deepEqual(result.active_tasks, []);
    assert.equal(messageReads, 0); assert.equal(countReads, 0);
  } finally { await dispose(f.hub); }
});

test("conditional directories and session info use cached summaries and isolate accounts", async () => {
  const f = fixture();
  try {
    await f.db.createSession({ id: "session", owner_id: "owner", agent_id: "agent", title: "hello" });
    const response = socket(), conn = { ...f.first.conn, ws: response.ws };
    await handleSessionList(f.hub, conn, proto.newRequest("list", proto.METHOD_SESSION_LIST, {}), f.db as unknown as Db);
    const initial = response.sent.at(-1)!.result as proto.SessionListResult;
    assert.equal(initial.sessions.length, 1); assert.ok(initial.version);
    await handleSessionList(f.hub, conn, proto.newRequest("same", proto.METHOD_SESSION_LIST, { if_version: initial.version }), f.db as unknown as Db);
    const unchanged = response.sent.at(-1)!.result as proto.SessionListResult;
    assert.equal(unchanged.not_modified, true); assert.deepEqual(unchanged.sessions, []);
    await handleSessionInfo(f.hub, conn, proto.newRequest("info", proto.METHOD_SESSION_INFO, { id: "session", if_version: 1 }), f.db as unknown as Db);
    assert.equal((response.sent.at(-1)!.result as proto.SessionInfoResult).not_modified, true);
    await handleSessionInfo(f.hub, f.other.conn, proto.newRequest("foreign", proto.METHOD_SESSION_INFO, { id: "session" }), f.db as unknown as Db);
    assert.equal((f.other.sent.at(-1)!.result as proto.SessionInfoResult).deleted, true);
    await f.db.renameSession("owner", "session", "changed");
    await handleSessionInfo(f.hub, conn, proto.newRequest("changed", proto.METHOD_SESSION_INFO, { id: "session", if_version: 1 }), f.db as unknown as Db);
    assert.equal((response.sent.at(-1)!.result as proto.SessionInfoResult).session?.title, "changed");
    await handleSessionList(f.hub, conn, proto.newRequest("new-list", proto.METHOD_SESSION_LIST, { if_version: initial.version }), f.db as unknown as Db);
    assert.notEqual((response.sent.at(-1)!.result as proto.SessionListResult).version, initial.version);
  } finally { await dispose(f.hub); }
});
