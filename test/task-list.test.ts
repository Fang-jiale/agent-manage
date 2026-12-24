import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import net, { type AddressInfo } from "node:net";
import path from "node:path";
import WebSocket from "ws";
import * as proto from "../src/protocol.ts";
import type { Db, DbMessage } from "../src/db.ts";
import { Bus } from "../src/bus.ts";
import { Hub } from "../src/gateway/hub.ts";
import { handleAgentMessage, handleUserMessage } from "../src/gateway/dispatch.ts";
import { handleTaskCreate } from "../src/gateway/orchestration.ts";
import { createGatewayServer, type GatewayConfig } from "../src/gateway.ts";
import type { UserConn, AgentConn } from "../src/gateway/types.ts";
import { signJwt } from "../src/auth.ts";
import { setLogLevel } from "../src/util.ts";

setLogLevel("error");

function memoryDb(): Db {
  const sessions = new Map<string, Record<string, unknown>>();
  return {
    getSession: async (owner: string, id: string) => { const row = sessions.get(id); return row?.owner_id === owner ? row : undefined; },
    createSession: async (row: Record<string, unknown>) => { const saved = { ...row, created_at: Date.now(), updated_at: Date.now() }; sessions.set(row.id as string, saved); return saved; },
    appendMessage: async () => {}, touchSession: async () => {},
    getUserById: async (id: string) => ({ id, role: "user", disabled: 0 }),
    getDigitalEmployee: async () => undefined,
    listNicknamesForOwner: async () => new Map(),
  } as unknown as Db;
}

function socket() {
  const messages: proto.Message[] = [];
  const ws = { readyState: WebSocket.OPEN, bufferedAmount: 0, send: (raw: string) => messages.push(JSON.parse(raw)), close() {} } as unknown as WebSocket;
  return { ws, messages };
}

function user(hub: Hub, owner: string, isAdmin = false) {
  const transport = socket();
  const conn: UserConn = { ws: transport.ws, userID: owner, isAdmin, ownOnly: true, alive: true, lastHeartbeat: Date.now() };
  hub.users.set(conn.ws, conn);
  return { ...transport, conn };
}

function agent(hub: Hub, owner: string) {
  const transport = socket();
  const conn = { id: `${owner}-agent`, ownerID: owner, ws: transport.ws, capabilities: [], lastHeartbeat: Date.now(), status: "online" } as unknown as AgentConn;
  hub.agents.set(conn.id, conn);
  return { ...transport, conn };
}

async function until<T>(get: () => T | undefined, timeoutMs = 2000): Promise<T> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const value = get();
    if (value !== undefined) return value;
    if (Date.now() >= end) throw new Error("timed out waiting for a task RPC/event");
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

let requestSequence = 0;
async function rpc(hub: Hub, target: ReturnType<typeof user>, method: string, params: object): Promise<proto.Message> {
  const id = `task-list-rpc-${++requestSequence}`;
  handleUserMessage(hub, target.conn, JSON.stringify(proto.newRequest(id, method, params)));
  return until(() => target.messages.find((message) => message.id === id));
}

async function list(hub: Hub, target: ReturnType<typeof user>, params: object = {}): Promise<proto.TaskListResult> {
  const response = await rpc(hub, target, proto.METHOD_TASK_LIST, params);
  assert.equal(response.error, undefined, JSON.stringify(response.error));
  return response.result as proto.TaskListResult;
}

function progress(hub: Hub, source: AgentConn, id: string, extra: Partial<proto.ProgressValue>) {
  handleAgentMessage(hub, source, JSON.stringify(proto.newNotification(proto.METHOD_PROGRESS, {
    token: id, value: { kind: proto.PROGRESS_KIND_REPORT, task_id: id, agent_id: source.id, ...extra },
  })));
}

async function create(hub: Hub, source: ReturnType<typeof agent>, target: ReturnType<typeof user>, id: string) {
  await handleTaskCreate(hub, target.conn, proto.newRequest(`create-${id}`, proto.METHOD_TASK_CREATE, {
    task_id: id, session_id: `session-${id}`, agent_id: source.conn.id, type: "chat", content: "A real task request",
  } satisfies proto.TaskCreateParams));
}

function fixture() {
  const hub = new Hub(90_000, 120_000, 300_000);
  hub.db = memoryDb();
  const alice = user(hub, "alice");
  const aliceAdmin = user(hub, "alice", true);
  const bob = user(hub, "bob");
  const aliceAgent = agent(hub, "alice");
  const bobAgent = agent(hub, "bob");
  return { hub, alice, aliceAdmin, bob, aliceAgent, bobAgent, async close() { hub.shutdown(); await hub.waitForAllSessionWrites(); } };
}

function sharedTaskRegistry(authority: Hub, reader: Hub, beforePublish?: () => Promise<void>) {
  const summaries = new Map<string, { owner: string; task: proto.TaskSummary }>();
  const snapshots = new Map<string, { owner: string; task: proto.ActiveSessionTask }>();
  const removals: string[] = [];
  const bus = {
    withSessionLock: async <T>(_owner: string, _session: string, fn: () => Promise<T>) => fn(),
    setSessionTask: async (owner: string, task: proto.ActiveSessionTask) => { snapshots.set(task.task_id, { owner, task: structuredClone(task) }); },
    removeSessionTask: async (_owner: string, _session: string, id: string) => { snapshots.delete(id); },
    setOwnerTaskSummary: async (owner: string, task: proto.TaskSummary) => {
      await beforePublish?.();
      summaries.set(task.task_id, { owner, task: structuredClone(task) });
    },
    removeOwnerTaskSummary: async (_owner: string, id: string) => { removals.push(id); summaries.delete(id); },
    listOwnerTaskSummaries: async (owner: string) => [...summaries.values()].filter((row) => row.owner === owner).map((row) => row.task),
    publishUserMessage: async (owner: string, message: proto.Message) => { reader.deliverToLocalUsers(owner, message); },
  } as unknown as Bus;
  authority.bus = bus;
  reader.bus = bus;
  return { summaries, snapshots, removals };
}

test("ended tasks leave every gateway's work queue even while final history persistence fails", async () => {
  const f = fixture();
  const reader = new Hub(90_000, 120_000, 300_000);
  const otherTab = user(reader, "alice");
  const registry = sharedTaskRegistry(f.hub, reader);
  const attempts: string[] = [];
  const persisted: DbMessage[] = [];
  let failing = true;
  f.hub.db!.appendMessage = async (message) => {
    if (message.role !== "assistant") return;
    attempts.push(message.id);
    if (failing) throw new Error("final history unavailable");
    persisted.push(message as DbMessage);
  };
  try {
    await create(f.hub, f.aliceAgent, f.alice, "pending-approval");
    progress(f.hub, f.aliceAgent.conn, "pending-approval", { type: proto.CHUNK_TYPE_CONFIRM_REQUIRED, confirm_id: "approval" });
    await f.hub.waitForAllSessionWrites();
    assert.deepEqual((await list(f.hub, f.alice)).counts, { running: 0, waiting: 1 });
    assert.deepEqual((await list(reader, otherTab)).counts, { running: 0, waiting: 1 });

    progress(f.hub, f.aliceAgent.conn, "pending-approval", { done: true });
    await assert.rejects(f.hub.waitForSessionWrites("alice", "session-pending-approval"), /final history unavailable/);
    const local = await list(f.hub, f.alice);
    const remote = await list(reader, otherTab);
    assert.deepEqual(local.counts, { running: 0, waiting: 0 });
    assert.deepEqual(remote.counts, local.counts, "another gateway must not retain a completed approval as waiting");
    assert.equal(remote.version, local.version);
    assert.equal(registry.summaries.size, 0);
    assert.equal(registry.snapshots.size, 1, "full history snapshot cleanup still waits for final persistence");
    assert.equal(persisted.length, 0);
    assert.equal(otherTab.messages.filter((m) => m.method === proto.METHOD_TASK_CHANGED && (m.params as proto.TaskChangedParams).removed).length, 1);

    failing = false;
    await f.hub.recoverSessionWrites("alice", "session-pending-approval");
    await f.hub.waitForAllSessionWrites();
    assert.equal(persisted.length, 1);
    assert.equal(new Set(attempts).size, 1, "history recovery must retain the final message's original ID");
    assert.equal(registry.snapshots.size, 0);
    assert.deepEqual(registry.removals, ["pending-approval"]);
    assert.equal(otherTab.messages.filter((m) => m.method === proto.METHOD_TASK_CHANGED && (m.params as proto.TaskChangedParams).removed).length, 1, "history recovery must not send a second terminal notification");
  } finally {
    failing = false;
    await f.close();
    reader.shutdown(); await reader.waitForAllSessionWrites();
  }
});

test("an in-flight summary publish cannot revive an ended task when its final history write fails", async () => {
  const f = fixture();
  const reader = new Hub(90_000, 120_000, 300_000);
  const otherTab = user(reader, "alice");
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let started!: () => void;
  const publishing = new Promise<void>((resolve) => { started = resolve; });
  const registry = sharedTaskRegistry(f.hub, reader, async () => { started(); await gate; });
  let failing = true;
  f.hub.db!.appendMessage = async () => { if (failing) throw new Error("final history unavailable"); };
  try {
    f.hub.trackTask("slow-end", f.aliceAgent.conn.id, "alice", "session-slow-end");
    await publishing;
    f.hub.bufferProgressChunk("slow-end", "alice", f.aliceAgent.conn.id, "session-slow-end", { type: proto.CHUNK_TYPE_CONFIRM_REQUIRED, confirm_id: "approval" });
    f.hub.untrackTask("slow-end", true);
    f.hub.flushTaskBuffer("slow-end", "任务已取消");
    release();
    await assert.rejects(f.hub.waitForSessionWrites("alice", "session-slow-end"), /final history unavailable/);
    assert.deepEqual((await list(reader, otherTab)).counts, { running: 0, waiting: 0 });
    assert.equal(registry.summaries.size, 0);
    assert.deepEqual(registry.removals, ["slow-end"]);
    assert.equal(otherTab.messages.filter((m) => m.method === proto.METHOD_TASK_CHANGED && !(m.params as proto.TaskChangedParams).removed).length, 0, "a late publish cannot advertise active work after termination");
    failing = false;
    await f.hub.recoverSessionWrites("alice", "session-slow-end");
    await f.hub.waitForAllSessionWrites();
    assert.deepEqual(registry.removals, ["slow-end"]);
  } finally {
    release(); failing = false;
    await f.close();
    reader.shutdown(); await reader.waitForAllSessionWrites();
  }
});

test("summary cleanup recovers through the existing final retry even before history storage recovers", async () => {
  const f = fixture();
  const reader = new Hub(90_000, 120_000, 300_000);
  const otherTab = user(reader, "alice");
  const registry = sharedTaskRegistry(f.hub, reader);
  const originalRemove = f.hub.bus!.removeOwnerTaskSummary.bind(f.hub.bus!);
  let removeAttempts = 0;
  f.hub.bus!.removeOwnerTaskSummary = async (owner, id) => {
    if (++removeAttempts <= 2) throw new Error("temporary summary cleanup failure");
    await originalRemove(owner, id);
  };
  let failing = true;
  let persisted = 0;
  f.hub.db!.appendMessage = async (message) => {
    if (message.role !== "assistant") return;
    if (failing) throw new Error("final history unavailable");
    persisted++;
  };
  try {
    await create(f.hub, f.aliceAgent, f.alice, "retry-cleanup");
    progress(f.hub, f.aliceAgent.conn, "retry-cleanup", { type: proto.CHUNK_TYPE_CONFIRM_REQUIRED, confirm_id: "approval" });
    await f.hub.waitForAllSessionWrites();
    progress(f.hub, f.aliceAgent.conn, "retry-cleanup", { done: true });
    await assert.rejects(f.hub.waitForSessionWrites("alice", "session-retry-cleanup"), /final history unavailable/);
    assert.equal(registry.summaries.size, 1, "the first registry cleanup attempts failed");
    await until(() => otherTab.messages.find((m) => m.method === proto.METHOD_TASK_CHANGED && (m.params as proto.TaskChangedParams).removed));
    assert.equal(failing, true, "summary recovery must not require the SQL outage to end");
    assert.equal(persisted, 0);
    assert.deepEqual((await list(reader, otherTab)).counts, { running: 0, waiting: 0 });
    assert.deepEqual(registry.removals, ["retry-cleanup"]);
    failing = false;
    await f.hub.recoverSessionWrites("alice", "session-retry-cleanup");
    assert.equal(persisted, 1);
    assert.equal(removeAttempts, 3, "successful lifecycle cleanup is not retried after history recovers");
    assert.equal(otherTab.messages.filter((m) => m.method === proto.METHOD_TASK_CHANGED && (m.params as proto.TaskChangedParams).removed).length, 1);
  } finally {
    failing = false;
    await f.close();
    reader.shutdown(); await reader.waitForAllSessionWrites();
  }
});

test("task.list discovers all owned sessions and excludes other owners, including for administrators", async () => {
  const f = fixture();
  try {
    await create(f.hub, f.aliceAgent, f.alice, "unopened-one");
    await create(f.hub, f.aliceAgent, f.alice, "unopened-two");
    await create(f.hub, f.bobAgent, f.bob, "bob-private");
    progress(f.hub, f.aliceAgent.conn, "unopened-two", { type: proto.CHUNK_TYPE_CONFIRM_REQUIRED, confirm_id: "approval", content: proto.textContent("PRIVATE TOOL CONTENT") });
    await f.hub.waitForAllSessionWrites();
    const freshLogin = user(f.hub, "alice");
    const result = await list(f.hub, freshLogin);
    assert.deepEqual(result.counts, { running: 1, waiting: 1 });
    assert.equal(result.tasks[0].task_id, "unopened-two");
    assert.equal(result.tasks[0].waiting_count, 1);
    assert.ok(result.tasks.every((task) => task.session_id.startsWith("session-unopened-")));
    const admin = await list(f.hub, f.aliceAdmin);
    assert.equal(admin.tasks.length, 2);
    assert.ok(!JSON.stringify(admin).includes("bob-private"));
    const rejected = await rpc(f.hub, f.aliceAdmin, proto.METHOD_TASK_LIST, { owner_id: "bob" });
    assert.equal(rejected.error?.code, proto.ERR_INVALID_PARAMS);
    const bob = await list(f.hub, f.bob);
    assert.deepEqual(bob.counts, { running: 1, waiting: 0 });
    assert.equal(bob.tasks[0].task_id, "bob-private");
    assert.ok(f.bob.messages.filter((m) => m.method === proto.METHOD_TASK_CHANGED).every((m) => (m.params as proto.TaskChangedParams).task_id === "bob-private"));
  } finally { await f.close(); }
});

test("task.list conditions and version-bound pagination preserve global counts", async () => {
  const f = fixture();
  try {
    for (let i = 0; i < 5; i++) f.hub.trackTask(`task-${i}`, f.aliceAgent.conn.id, "alice", `unopened-${i}`, { createdAt: 1000 + i, ...(i === 0 ? { groupID: "group", parentTaskID: "parent" } : {}) });
    f.hub.bufferProgressChunk("task-0", "alice", f.aliceAgent.conn.id, "unopened-0", { type: proto.CHUNK_TYPE_PROMPT_REQUIRED, prompt_id: "prompt" });
    const first = await list(f.hub, f.alice, { limit: 2 });
    assert.equal(first.tasks.length, 2);
    assert.deepEqual(first.counts, { running: 4, waiting: 1 });
    assert.equal(first.tasks[0].group_id, "group");
    assert.equal(first.tasks[0].parent_task_id, "parent");
    const second = await list(f.hub, f.alice, { limit: 2, cursor: first.next_cursor });
    const third = await list(f.hub, f.alice, { limit: 2, cursor: second.next_cursor });
    assert.equal(new Set([...first.tasks, ...second.tasks, ...third.tasks].map((task) => task.task_id)).size, 5);
    assert.deepEqual(second.counts, first.counts);
    const filtered = await list(f.hub, f.alice, { status: "waiting", limit: 1 });
    assert.equal(filtered.tasks.length, 1);
    assert.deepEqual(filtered.counts, first.counts, "filtering does not turn counts into page counts");
    const unchanged = await list(f.hub, f.alice, { if_version: first.version });
    assert.equal(unchanged.not_modified, true);
    assert.deepEqual(unchanged.tasks, []);
    f.hub.markRespondedChunk("task-0", "", "prompt", "", "answer");
    const expired = await rpc(f.hub, f.alice, proto.METHOD_TASK_LIST, { limit: 2, cursor: first.next_cursor });
    assert.equal(expired.error?.code, proto.ERR_INVALID_PARAMS);
    assert.deepEqual(expired.error?.data, { reason: "cursor_expired" });
    for (const params of [{ limit: 0 }, { limit: 201 }, { limit: 1.5 }, { status: "offline" }, { cursor: "bad" }, { if_version: first.version, cursor: first.next_cursor }]) {
      assert.equal((await rpc(f.hub, f.alice, proto.METHOD_TASK_LIST, params)).error?.code, proto.ERR_INVALID_PARAMS);
    }
  } finally { await f.close(); }
});

test("100 text chunks do not grow task summaries or emit task.changed; legacy respond and cancel update them", async () => {
  const f = fixture();
  try {
    await create(f.hub, f.aliceAgent, f.alice, "work");
    await f.hub.waitForAllSessionWrites();
    const before = await list(f.hub, f.alice);
    const initialEvents = f.alice.messages.filter((m) => m.method === proto.METHOD_TASK_CHANGED).length;
    for (let i = 0; i < 100; i++) progress(f.hub, f.aliceAgent.conn, "work", {
      type: proto.CHUNK_TYPE_TEXT, content: proto.textContent("SECRET LARGE OUTPUT " + "x".repeat(10_000)), arguments: { password: "SECRET TOOL ARGUMENT" },
    });
    const after = await list(f.hub, f.alice, { if_version: before.version });
    assert.equal(after.not_modified, true);
    assert.equal(f.alice.messages.filter((m) => m.method === proto.METHOD_TASK_CHANGED).length, initialEvents);
    const full = await list(f.hub, f.alice);
    assert.ok(Buffer.byteLength(JSON.stringify(full)) < 1024);
    assert.ok(!JSON.stringify(full).includes("SECRET"));
    assert.ok(!("content" in full.tasks[0]) && !("chunks" in full.tasks[0]) && !("arguments" in full.tasks[0]));
    progress(f.hub, f.aliceAgent.conn, "work", { type: proto.CHUNK_TYPE_CONFIRM_REQUIRED, confirm_id: "confirm", arguments: { dangerous: "secret" } });
    await f.hub.waitForAllSessionWrites();
    const waiting = await list(f.hub, f.alice);
    assert.deepEqual(waiting.counts, { running: 0, waiting: 1 });
    assert.ok(waiting.tasks[0].updated_at > before.tasks[0].updated_at);
    const responsePromise = rpc(f.hub, f.alice, proto.METHOD_TASK_RESPOND, {
      task_id: "work", session_id: "session-work", agent_id: f.aliceAgent.conn.id,
      confirm_id: "confirm", response: { decision: proto.RESPOND_DECISION_ALLOW },
    });
    const forwarded = await until(() => f.aliceAgent.messages.find((m) => m.method === proto.METHOD_AGENT_RESPOND));
    handleAgentMessage(f.hub, f.aliceAgent.conn, JSON.stringify(proto.newResponse(forwarded.id!, { task_id: "work", status: "accepted" })));
    assert.equal((await responsePromise).error, undefined);
    await f.hub.waitForAllSessionWrites();
    assert.deepEqual((await list(f.hub, f.alice)).counts, { running: 1, waiting: 0 });
    const cancelled = await rpc(f.hub, f.alice, proto.METHOD_TASK_CANCEL, { task_id: "work", agent_id: f.aliceAgent.conn.id, session_id: "session-work" });
    assert.equal(cancelled.error, undefined);
    await f.hub.waitForAllSessionWrites();
    assert.deepEqual((await list(f.hub, f.alice)).counts, { running: 0, waiting: 0 });
    assert.ok(f.alice.messages.some((m) => m.method === proto.METHOD_TASK_CHANGED && (m.params as proto.TaskChangedParams).removed));
    const eventCount = f.alice.messages.filter((m) => m.method === proto.METHOD_TASK_CHANGED).length;
    progress(f.hub, f.aliceAgent.conn, "work", { type: proto.CHUNK_TYPE_TEXT, done: true });
    await f.hub.waitForAllSessionWrites();
    assert.equal(f.alice.messages.filter((m) => m.method === proto.METHOD_TASK_CHANGED).length, eventCount);
  } finally { await f.close(); }
});

test("an unavailable shared task registry returns an error, not an incomplete local success", async () => {
  const f = fixture();
  try {
    await create(f.hub, f.aliceAgent, f.alice, "work");
    await f.hub.waitForAllSessionWrites();
    f.hub.bus = { listOwnerTaskSummaries: async () => { throw new Error("Redis unavailable"); } } as unknown as Bus;
    const response = await rpc(f.hub, f.alice, proto.METHOD_TASK_LIST, {});
    assert.equal(response.error?.code, proto.ERR_INTERNAL_ERROR);
    assert.equal(response.result, undefined);
  } finally { f.hub.bus = undefined; await f.close(); }
});

test("cancelling from another tab during user-message persistence prevents later agent dispatch", async () => {
  const f = fixture();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let started!: () => void;
  const writing = new Promise<void>((resolve) => { started = resolve; });
  f.hub.db!.appendMessage = async (message) => { if (message.role === "user") { started(); await gate; } };
  try {
    const creating = create(f.hub, f.aliceAgent, f.alice, "early-stop");
    await writing;
    const otherTab = user(f.hub, "alice");
    const stopped = await rpc(f.hub, otherTab, proto.METHOD_TASK_CANCEL, { task_id: "early-stop", agent_id: f.aliceAgent.conn.id, session_id: "session-early-stop" });
    assert.equal(stopped.error, undefined);
    release();
    await creating;
    await f.hub.waitForAllSessionWrites();
    assert.equal(f.alice.messages.find((m) => m.id === "create-early-stop")?.error?.code, proto.ERR_TASK_CANCELLED);
    assert.ok(!f.aliceAgent.messages.some((m) => m.method === proto.METHOD_AGENT_CHAT));
    assert.equal(f.hub.pendingRequests.size, 0);
    assert.deepEqual((await list(f.hub, f.alice)).tasks, []);
  } finally { release(); await f.close(); }
});

test("cancelling a group while asynchronous metadata is loading prevents branch dispatch", async () => {
  const f = fixture();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let started!: () => void;
  const loading = new Promise<void>((resolve) => { started = resolve; });
  f.hub.db!.getGroup = async () => ({ id: "group", owner_id: "alice", name: "Group", manager_agent_id: null, created_at: Date.now() });
  f.hub.db!.listGroupMembers = async () => [f.aliceAgent.conn.id];
  f.aliceAgent.conn.approval = "approved";
  f.hub.db!.groupRoutes = async () => [{id:f.aliceAgent.conn.id, agent_identity:null, can_invoke:0}];
  f.hub.db!.listGroupDelegates = async () => [];
  f.hub.agentProfilesOf = async () => { started(); await gate; return new Map(); };
  try {
    const creating = handleTaskCreate(f.hub, f.alice.conn, proto.newRequest("create-group-early", proto.METHOD_TASK_CREATE, {
      task_id: "group-early", session_id: "session-group-early", group_id: "group", mentions: ["all"], type: "chat", content: "Group request",
    } satisfies proto.TaskCreateParams));
    await loading;
    const otherTab = user(f.hub, "alice");
    const stopped = await rpc(f.hub, otherTab, proto.METHOD_TASK_CANCEL, { task_id: "group-early", group_id: "group", session_id: "session-group-early" });
    assert.equal(stopped.error, undefined);
    release();
    await creating;
    await f.hub.waitForAllSessionWrites();
    assert.equal(f.alice.messages.find((m) => m.id === "create-group-early")?.error?.code, proto.ERR_TASK_CANCELLED);
    assert.ok(!f.aliceAgent.messages.some((m) => m.method === proto.METHOD_AGENT_CHAT));
    assert.deepEqual((await list(f.hub, f.alice)).tasks, []);
  } finally { release(); await f.close(); }
});

test("ending during a slow summary write clears the owner index and cannot publish a stale active task", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = fixture();
  const summaries = new Map<string, proto.TaskSummary>();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let summaryWrites = 0;
  f.hub.bus = {
    withSessionLock: async <T>(_owner: string, _session: string, fn: () => Promise<T>) => fn(),
    setSessionTask: async () => {}, removeSessionTask: async () => {},
    setOwnerTaskSummary: async (_owner: string, task: proto.TaskSummary) => { summaryWrites++; await gate; summaries.set(task.task_id, task); },
    removeOwnerTaskSummary: async (_owner: string, id: string) => { summaries.delete(id); },
    listOwnerTaskSummaries: async () => [...summaries.values()],
    publishUserMessage: async () => {},
  } as unknown as Bus;
  try {
    f.hub.trackTask("slow", f.aliceAgent.conn.id, "alice", "session-slow");
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(summaryWrites, 1);
    f.hub.bufferProgressChunk("slow", "alice", f.aliceAgent.conn.id, "session-slow", { type: proto.CHUNK_TYPE_CONFIRM_REQUIRED, confirm_id: "pending" });
    f.hub.untrackTask("slow", true);
    f.hub.flushTaskBuffer("slow", "任务已取消");
    release();
    await f.hub.waitForAllSessionWrites();
    t.mock.timers.tick(20_000);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(summaryWrites, 1);
    assert.equal(summaries.size, 0);
    assert.deepEqual(await f.hub.listTaskSummaries("alice"), []);
    const events = f.alice.messages.filter((m) => m.method === proto.METHOD_TASK_CHANGED);
    assert.equal(events.length, 1);
    assert.equal((events[0].params as proto.TaskChangedParams).removed, true);
  } finally { release(); await f.close(); }
});

class LiveUser {
  messages: proto.Message[] = [];
  readonly ws: WebSocket;
  private constructor(ws: WebSocket) { this.ws = ws; ws.on("message", (raw) => this.messages.push(JSON.parse(raw.toString()))); }
  static async connect(url: string) {
    const ws = new WebSocket(url);
    const user = new LiveUser(ws);
    await new Promise<void>((resolve, reject) => { ws.once("open", resolve); ws.once("error", reject); });
    return user;
  }
  async rpc(method: string, params: object = {}) {
    const id = `live-${++requestSequence}`;
    this.ws.send(JSON.stringify(proto.newRequest(id, method, params)));
    return until(() => this.messages.find((m) => m.id === id));
  }
}

test("two real gateways share unopened waiting tasks through an owner index and remove them on remote cancellation", async (t) => {
  const redisURL = process.env.AGENT_MANAGE_TEST_REDIS_URL ?? "redis://127.0.0.1:6379";
  const address = new URL(redisURL);
  if (!["localhost", "127.0.0.1", "[::1]", "::1"].includes(address.hostname)) { t.skip("requires an explicitly isolated local Redis"); return; }
  const available = await new Promise<boolean>((resolve) => {
    const probe = net.createConnection({ host: address.hostname.replace(/^\[|\]$/g, ""), port: Number(address.port || 6379) });
    probe.setTimeout(250);
    const finish = (value: boolean) => { probe.destroy(); resolve(value); };
    probe.once("connect", () => finish(true)); probe.once("error", () => finish(false)); probe.once("timeout", () => finish(false));
  });
  if (!available) { t.skip("local Redis unavailable"); return; }
  const prefix = `ywm-task-summary-${crypto.randomUUID()}`;
  const secret = "isolated-task-summary-test-secret";
  const config = (instanceID: string): GatewayConfig => ({
    addr: ":0", logLevel: "error", agentTimeoutMs: 90_000, userTimeoutMs: 120_000, taskTimeoutMs: 300_000,
    databaseURL: "", jwtSecret: secret, jwtTtlMs: 3_600_000, adminPassword: "test", redisURL, redisPrefix: prefix, instanceID,
    attachDir: "", attachQuotaMb: 0, retentionDays: 0, s3Endpoint: "", s3Region: "", s3Bucket: "", s3AccessKey: "", s3SecretKey: "", s3PublicURL: "",
    oidcIssuer: "", oidcClientID: "", oidcClientSecret: "", oidcRedirectURL: "", oidcEmployeeClaim: "", trustProxy: false,
  });
  const gateways: Awaited<ReturnType<typeof createGatewayServer>>[] = [];
  const clients: LiveUser[] = [];
  try {
    for (const id of ["authority", "reader"]) {
      const gateway = await createGatewayServer(config(id), path.resolve("static/index.html"));
      gateways.push(gateway);
      gateway.hub.db = memoryDb();
      await new Promise<void>((resolve) => gateway.server.listen(0, "127.0.0.1", resolve));
    }
    const [source, reader] = gateways;
    source.hub.trackTask("remote-work", "remote-agent", "alice", "never-opened");
    source.hub.bufferProgressChunk("remote-work", "alice", "remote-agent", "never-opened", { type: proto.CHUNK_TYPE_PROMPT_REQUIRED, prompt_id: "prompt", content: proto.textContent("private prompt") });
    await source.hub.waitForAllSessionWrites();
    const token = (owner: string) => signJwt({ sub: owner, name: owner }, secret, 60_000);
    const port = (reader.server.address() as AddressInfo).port;
    const alice = await LiveUser.connect(`ws://127.0.0.1:${port}/ws/admin?token=${token("alice")}`);
    const bob = await LiveUser.connect(`ws://127.0.0.1:${port}/ws/admin?token=${token("bob")}`);
    clients.push(alice, bob);
    const result = await alice.rpc(proto.METHOD_TASK_LIST);
    assert.equal(result.error, undefined);
    const queue = result.result as proto.TaskListResult;
    assert.deepEqual(queue.counts, { waiting: 1, running: 0 });
    assert.equal(queue.tasks[0].session_id, "never-opened");
    assert.ok(!JSON.stringify(queue).includes("private prompt"));
    assert.deepEqual(((await bob.rpc(proto.METHOD_TASK_LIST)).result as proto.TaskListResult).tasks, []);
    source.hub.markRespondedChunk("remote-work", "", "prompt", "", "answer");
    await source.hub.waitForAllSessionWrites();
    await until(() => alice.messages.find((m) => m.method === proto.METHOD_TASK_CHANGED));
    assert.ok(!bob.messages.some((m) => m.method === proto.METHOD_TASK_CHANGED));
    assert.deepEqual(((await alice.rpc(proto.METHOD_TASK_LIST)).result as proto.TaskListResult).counts, { waiting: 0, running: 1 });
    assert.equal((await alice.rpc(proto.METHOD_TASK_CANCEL, { task_id: "remote-work", session_id: "never-opened" })).error, undefined);
    await until(() => alice.messages.find((m) => m.method === proto.METHOD_TASK_CHANGED && (m.params as proto.TaskChangedParams).removed));
    assert.deepEqual(((await alice.rpc(proto.METHOD_TASK_LIST)).result as proto.TaskListResult).counts, { waiting: 0, running: 0 });
    assert.deepEqual(await source.hub.bus!.listOwnerTaskSummaries("alice"), []);
    const short: proto.TaskSummary = { task_id: "short-lease", session_id: "session", agent_id: "agent", created_at: Date.now(), updated_at: Date.now(), status: "running", waiting_count: 0 };
    await source.hub.bus!.setOwnerTaskSummary("lease-owner", short, Date.now() + 25);
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.deepEqual(await reader.hub.bus!.listOwnerTaskSummaries("lease-owner"), []);
    const long = { ...short, task_id: "long-lease" };
    await source.hub.bus!.setOwnerTaskSummary("lease-owner", long, Date.now() + 7_200_000);
    await source.hub.bus!.setOwnerTaskSummary("lease-owner", short, Date.now() + 25);
    const publisher = (source.hub.bus as unknown as { pub: { pTTL(key: string): Promise<number> } }).pub;
    assert.ok(await publisher.pTTL(`${prefix}:owner-tasks:lease-owner`) > 7_200_000, "a short task must not shorten a different task's owner-index lease");
    await source.hub.bus!.removeOwnerTaskSummary("lease-owner", "long-lease");
    await source.hub.bus!.removeOwnerTaskSummary("lease-owner", "short-lease");
  } finally {
    for (const client of clients) client.ws.close();
    for (const gateway of gateways) {
      gateway.hub.shutdown();
      await gateway.hub.waitForAllSessionWrites();
      gateway.server.closeAllConnections();
      await new Promise<void>((resolve) => gateway.server.close(() => resolve()));
      await gateway.hub.bus?.stop();
    }
  }
});
