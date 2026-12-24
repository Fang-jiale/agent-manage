import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { Db } from "../src/db.ts";
import { Hub } from "../src/gateway/hub.ts";
import { findPeer, issuePeerKey, PeerError, type Peer } from "../src/gateway/peer-access.ts";
import { expirePeerTasks, handlePeerProgress, handlePeerTask } from "../src/gateway/peer-tasks.ts";
import type { AgentConn } from "../src/gateway/types.ts";
import * as proto from "../src/protocol.ts";

type Receipt = { task_id: string; session_id: string; status: string; duplicate: boolean };
type Result = Omit<Receipt, "duplicate"> & {
  client_task_id: string; target_agent_id: string; text: string; truncated?: boolean; error?: string; done: boolean;
};
const options = { skip: process.env.AGENT_MANAGE_TEST_DATABASE_URL ? false : "requires isolated MySQL" };

async function fixture(t: TestContext, pendingTimeoutMs?: number) {
  const url = process.env.AGENT_MANAGE_TEST_DATABASE_URL!;
  const db = new Db(url);
  const other = new Db(url); // Independent pool and progress buffer, as on another gateway.
  const hub = new Hub(60_000, 60_000, 300_000, pendingTimeoutMs);
  hub.db = db;
  const owner_id = randomUUID(), brand_id = randomUUID();
  const owners = new Set<string>([owner_id]);
  t.after(async () => {
    hub.agents.clear();
    hub.shutdown();
    try {
      for (const owner of owners) await db.deleteUserCompletely(owner);
      await db.deleteBrand(brand_id);
    } finally { await Promise.all([db.close(), other.close()]); }
  });
  await db.init();
  await db.createBrand({ id: brand_id, name: brand_id, description: "", logo_url: null,
    capabilities: "[]", launch_cmd: null, conn_type: "ws", endpoint: null });
  await db.createUser({ id: owner_id, name: owner_id, password_hash: "unused", role: "user" });
  async function connect(agent_id: string = randomUUID(), owner = owner_id) {
    if (!owners.has(owner)) {
      await db.createUser({ id: owner, name: owner, password_hash: "unused", role: "admin" });
      owners.add(owner);
    }
    const keyID = randomUUID();
    const { identity } = await issuePeerKey(db, { id: keyID, owner_id: owner, name: "test",
      agent_id, brand_id, key_hash: randomBytes(32).toString("hex") }, true);
    await db.setAgentApproval(agent_id, "approved");
    const peer: Peer = { agent_id, identity, owner_id: owner, display_name: "助手", department: "", position: "", online: true };
    const frames: proto.Message[] = [];
    const ws = { readyState: 1, bufferedAmount: 0, send: (raw: string) => frames.push(JSON.parse(raw)) };
    const connection = { id: agent_id, name: "助手", ownerID: owner, approval: "approved", ws, deviceKeyID: keyID,
      status: "online", brandID: brand_id, capabilities: [], peerIdentity: identity, alive: true } as unknown as AgentConn;
    const online = () => hub.agents.set(agent_id, connection);
    online();
    return { peer, online, offline: () => hub.agents.delete(agent_id), frames,
      received: (method: string) => frames.filter(f => f.method === method) };
  }
  const a = await connect(), b = await connect(), c = await connect();
  const rpc = (peer: Peer, method: string, params: object, store = db) =>
    handlePeerTask(hub, store, peer, proto.newRequest(randomUUID(), "agent.task." + method, params));
  const create = (client_task_id: string, extra: object = {}, store = db) =>
    rpc(a.peer, "create", { target_agent_id: b.peer.agent_id, client_task_id, content: "查询进度", ...extra }, store) as Promise<Receipt>;
  const get = (task_id: string, store = db) => rpc(a.peer, "get", { task_id }, store) as Promise<Result>;
  const progress = (task: Receipt, text: string, extra: Partial<proto.ProgressValue> = {}, store = db, peer = b.peer) =>
    handlePeerProgress(hub, store, peer, { kind: "report", type: "text", task_id: task.task_id,
      session_id: task.session_id, agent_id: peer.agent_id, content: proto.textContent(text), ...extra });
  return { db, other, hub, a, b, c, connect, rpc, create, get, progress };
}

test("an unanswered unified chat fails before task expiry and cancels the executor once", options, async t => {
  const { hub, a, b, create, get, progress } = await fixture(t, 50);
  const target = hub.getAgent(b.peer.agent_id)!;
  target.unifiedChat = true;
  const receipt = await create("unanswered");
  const { task_id } = receipt;
  for (let i = 0; i < 100 && !a.received("agent.task.result").length; i++) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  const result = await get(task_id);
  assert.equal(result.status, "failed");
  assert.match(result.error!, /接单超时/);
  assert.equal(hub.chatReceipts.waiting(task_id), false);
  assert.equal(b.received("agent.cancel").length, 1);
  await progress(receipt, "late", { done:true });
  assert.equal(a.received("agent.task.result").length, 1);
  assert.equal((await get(task_id)).text, "");
});

test("peer task rejects spoofed sender, ambiguous IDs, invalid sizes and timeouts before querying storage", async () => {
  const actor = { identity: randomUUID(), agent_id: "one" } as Peer;
  const submit = (method: string, params: unknown) =>
    handlePeerTask({} as Hub, {} as Db, actor, proto.newRequest("req", "agent.task." + method, params));
  const valid = { client_task_id: "one", target_agent_id: "two", content: "hello" };
  for (const patch of [{ sender: {} }, { metadata: {} }, { agent_id: "one" }, { target_agent_id: "one" },
    { thread_id: " " }, { correlation_id: "a\n" }, { client_task_id: "x".repeat(129) },
    { timeout_ms: 999 }, { timeout_ms: 3600001 }, { content: "界".repeat(22000) }, { content: "\ud800" }]) {
    await assert.rejects(submit("create", { ...valid, ...patch }), PeerError);
  }
  await assert.rejects(submit("cancel", { client_task_id: "one" }), PeerError);
  await assert.rejects(submit("get", { client_task_id: "one", task_id: "peer-id" }), PeerError);
  await assert.rejects(submit("get", []), PeerError);
});

test("peer tasks deduplicate concurrent attempts across pools, bind routing and scope subsequent turns", options, async t => {
  const { db, other, a, b, c, rpc, create, hub } = await fixture(t);
  const fields = { thread_id: "incident-1", correlation_id: "ticket-100" };
  b.offline();
  await assert.rejects(create("try", fields), PeerError);
  b.online();
  const receipts = await Promise.all([db, other, db, other].map(store => create("try", fields, store)));
  assert.equal(receipts.filter(r => !r.duplicate).length, 1);
  assert.equal(new Set(receipts.map(r => r.task_id)).size, 1);
  const task = receipts[0];
  assert.match(task.task_id, /^peer-[a-f0-9-]{36}$/);
  assert.equal(task.status, "running");
  assert.deepEqual(b.received("agent.chat"), [proto.newNotification("agent.chat", {
    agent_id: b.peer.agent_id, task_id: task.task_id, session_id: task.session_id, type: "chat", content: "查询进度",
    metadata: { ...fields, client_task_id: "try", sender: { kind: "agent", agent_id: a.peer.agent_id, display_name: "助手" } },
  })]);
  assert.equal(hub.tasks.size, 0);
  b.offline();
  assert.deepEqual(await create("try", fields), { ...task, duplicate: true });
  for (const patch of [{ content: "修改" }, { target_agent_id: c.peer.agent_id }, { timeout_ms: 1600 }, { correlation_id: "other" }]) {
    await assert.rejects(create("try", { ...fields, ...patch }), PeerError);
  }
  b.online();
  assert.equal((await create("Try", fields)).session_id, task.session_id);
  assert.notEqual((await create("elsewhere", { ...fields, target_agent_id: c.peer.agent_id })).session_id, task.session_id);
  assert.notEqual((await create("fresh")).session_id, task.session_id);
  await assert.rejects(rpc(b.peer, "get", { task_id: task.task_id }), PeerError);
  await assert.rejects(rpc(c.peer, "cancel", { task_id: task.task_id }), PeerError);
  hub.taskLimiter.allow = () => false;
  assert.equal((await create("try", fields)).duplicate, true);
  await assert.rejects(create("limited"), PeerError);
  await assert.rejects(rpc(a.peer, "get", { client_task_id: "limited" }), PeerError);
});

test("peer progress authenticates the executor, checkpoints text, and recovers offline results by both IDs", options, async t => {
  const { db, other, hub, a, b, c, rpc, create, progress, get } = await fixture(t);
  const task = await create("sample", { correlation_id: "T-15" });
  await progress(task, "foreign", { done: true }, other, c.peer);
  await progress(task, "bad session", { session_id: "other" });
  await progress(task, "bad agent", { agent_id: c.peer.agent_id });
  assert.equal(a.frames.length, 0);
  await progress(task, "thinking", { type: "thinking" }, other);
  await progress(task, "进度", { percentage: 50 }, other);
  const updates = a.received("agent.task.progress");
  assert.equal(updates.length, 2);
  assert.equal((updates[1].params as { percentage: number }).percentage, 50);
  assert.equal((await get(task.task_id)).text, "");
  await expirePeerTasks(hub, other);
  assert.equal((await get(task.task_id)).text, "进度");
  a.offline();
  await progress(task, "已", {}, other);
  await progress(task, "更新", { kind: "end" }, other);
  a.online();
  const final = await get(task.task_id, db);
  assert.equal(final.status, "completed");
  assert.equal(final.text, "进度已更新");
  assert.equal(final.done, true);
  assert.deepEqual(await rpc(a.peer, "get", { client_task_id: "sample" }, other), final);
  assert.equal(a.received("agent.task.result").length, 0);
  await progress(task, "late", { error: "late" });
  assert.deepEqual(await rpc(a.peer, "cancel", { task_id: task.task_id }), final);
  assert.equal(b.received("agent.cancel").length, 0);
  const wire = JSON.stringify({ final, updates });
  for (const id of [a.peer.identity, b.peer.identity, a.peer.owner_id]) assert.ok(!wire.includes(id));
});

test("cancellation and timeout each win once across gateways, suppressing late reports and duplicate terminal frames", options, async t => {
  const { db, other, hub, a, b, rpc, create, progress, get } = await fixture(t);
  const first = await create("first");
  const id = { task_id: first.task_id };
  await Promise.all([rpc(a.peer, "cancel", id), rpc(a.peer, "cancel", id, other)]);
  await progress(first, "late success", { done: true }, other);
  assert.equal((await get(first.task_id)).status, "cancelled");
  const second = await create("second");
  await db.withTransaction(conn => conn.query("UPDATE peer_tasks SET expires_at=0 WHERE task_id=?", [second.task_id]));
  await Promise.all([expirePeerTasks(hub, db), expirePeerTasks(hub, other), progress(second, "too late", { done: true })]);
  assert.equal((await get(second.task_id)).status, "timeout");
  const third = await create("third");
  await progress(third, "", { type: "confirm_required", confirm_id: "gate" });
  assert.match((await get(third.task_id)).error!, /人工确认/);
  const fourth = await create("fourth");
  await progress(fourth, "👍".repeat(65537), { done: true });
  const final = await get(fourth.task_id, other);
  assert.equal(final.truncated, true);
  assert.equal(final.text, "👍".repeat(65536));
  assert.equal(b.received("agent.cancel").length, 3);
  assert.deepEqual(a.received("agent.task.result").map(frame => (frame.params as Result).status),
    ["cancelled", "timeout", "failed", "completed"]);
  assert.deepEqual(a.received("agent.task.result").at(-1)?.params, final);
});

test("stale task routes cannot persist or dispatch to recycled public IDs", options, async t => {
  const { db, a, b, connect, create, rpc } = await fixture(t);
  const stale = await db.peerProfiles({ id: b.peer.agent_id });
  await db.unassignAgent(b.peer.agent_id);
  const replacement = await connect(b.peer.agent_id);
  assert.notEqual(replacement.peer.identity, b.peer.identity);
  // Keep the old gateway's routing snapshot while the database has moved on.
  b.online();
  t.mock.method(db, "peerProfiles", async () => stale, { times: 1 });
  await assert.rejects(create("old-target"), { code: proto.ERR_UNAUTHORIZED });
  replacement.online();
  await db.unassignAgent(a.peer.agent_id);
  const caller = await connect(a.peer.agent_id);
  await assert.rejects(create("old-caller"), { code: proto.ERR_UNAUTHORIZED });
  assert.deepEqual(b.received("agent.chat"), []);
  assert.deepEqual(replacement.received("agent.chat"), []);
  await db.withTransaction(async conn => {
    const [rows] = await conn.query("SELECT task_id FROM peer_tasks WHERE source_identity=? OR target_identity=?",
      [a.peer.identity, b.peer.identity]);
    assert.deepEqual(rows, []);
  });
  const receipt = await rpc(caller.peer, "create", {
    target_agent_id: replacement.peer.agent_id, client_task_id: "old-target", content: "新任务",
  }) as Receipt;
  assert.equal(receipt.duplicate, false);
  assert.equal(replacement.received("agent.chat").length, 1);
});

test("a recycled agent ID cannot recover or answer tasks of the old endpoint", options, async t => {
  const { db, b, a, connect, create, get, progress } = await fixture(t);
  const task = await create("old");
  b.offline();
  await db.unassignAgent(b.peer.agent_id);
  const replacement = await connect(b.peer.agent_id);
  assert.notEqual(replacement.peer.identity, b.peer.identity);
  await progress(task, "recycled", { done: true }, db, replacement.peer);
  await assert.rejects(get(task.task_id), PeerError);
  assert.equal(a.received("agent.task.result").length, 0);
});

test("cross-owner tasks require both published identities and stop exposing results after withdrawal", options, async t => {
  const { db, hub, a, connect, rpc, progress } = await fixture(t);
  const remote = await connect(randomUUID(), randomUUID());
  const publish = (peer: Peer, department: string) => db.setDirectoryEntry(peer.owner_id, {
    kind: "digital", id: peer.agent_id, employee_id: "T-" + peer.agent_id, display_name: "值班",
    department, position: "测试",
  });
  await publish(remote.peer, "开发");
  const params = { client_task_id: "cross", target_agent_id: remote.peer.agent_id, content: "上线进度" };
  await assert.rejects(rpc(a.peer, "create", params), PeerError);
  await db.setUserRole(a.peer.owner_id, "admin");
  await publish(a.peer, "运营");
  const caller = (await findPeer(hub, db, a.peer.agent_id))!;
  const worker = (await findPeer(hub, db, remote.peer.agent_id))!;
  const task = await rpc(caller, "create", params) as Receipt;
  const frame = remote.received("agent.chat")[0].params as proto.AgentChatParams;
  assert.deepEqual(frame.metadata?.sender, {
    kind: "agent", agent_id: caller.agent_id, employee_id: caller.employee_id, display_name: "值班",
  });
  await db.removeDigitalEmployee(worker.owner_id, worker.agent_id);
  const privateWorker = (await findPeer(hub, db, worker.agent_id))!;
  await progress(task, "restricted answer", { done: true }, db, privateWorker);
  const answer = await rpc(caller, "get", { task_id: task.task_id }) as Result;
  assert.equal(answer.status, "failed");
  assert.equal(answer.text, "");
  assert.equal(remote.received("agent.cancel").length, 1);
  assert.ok(!JSON.stringify(a.frames).includes("restricted answer"));
  await assert.rejects(rpc(caller, "create", { ...params, client_task_id: "new" }), PeerError);
});

test("simultaneous cancellation and completion settle once and cannot be overwritten", options, async t => {
  const { a, b, rpc, create, get, progress, other } = await fixture(t);
  const task = await create("raced");
  await Promise.all([rpc(a.peer, "cancel", { task_id: task.task_id }), progress(task, "ok", { done: true }, other)]);
  const final = await get(task.task_id, other);
  assert.ok(["completed", "cancelled"].includes(final.status));
  assert.equal(b.received("agent.cancel").length, final.status === "cancelled" ? 1 : 0);
  await progress(task, "", { done: true, error: "ignored" });
  assert.deepEqual(await get(task.task_id), final);
  assert.deepEqual(a.received("agent.task.result").map(f => f.params), [final]);
});
