import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import { Db } from "../src/db.ts";
import * as proto from "../src/protocol.ts";
import { Hub } from "../src/gateway/hub.ts";
import { issuePeerKey, PeerError, type Peer } from "../src/gateway/peer-access.ts";
import { handlePeerMessage } from "../src/gateway/peer-messages.ts";
import type { AgentConn } from "../src/gateway/types.ts";

type Message = {
  id: string; sender_agent_id: string; recipient_agent_id: string; text: string;
  created_at: number; client_message_id: string; correlation_id?: string;
};
type Conversation = { peer_agent_id: string; last_message_id: string; preview: string; updated_at: number; unread_count: number };

async function fixture(t: TestContext) {
  const url = process.env.AGENT_MANAGE_TEST_DATABASE_URL;
  if (!url) { t.skip("requires an isolated MySQL test database"); return; }
  const db = new Db(url);
  const hub = new Hub(90_000, 120_000, 300_000);
  hub.db = db;
  const owners = [randomUUID(), randomUUID()];
  const brand_id = randomUUID();
  const keys = new Map<string, string>();
  t.after(async () => {
    hub.agents.clear();
    hub.shutdown();
    try {
      for (const id of owners) await db.deleteUserCompletely(id);
      await db.deleteBrand(brand_id);
    }
    finally { await db.close(); }
  });
  await db.init();
  await db.createBrand({ id: brand_id, name: brand_id, description: "", logo_url: null, capabilities: null,
    launch_cmd: null, conn_type: "ws", endpoint: null });
  for (const id of owners) await db.createUser({ id, name: id, password_hash: "test", role: "admin" });
  async function register(owner_id: string, agent_id: string = randomUUID()): Promise<Peer> {
    const id = randomUUID();
    const { identity, approval_status } = await issuePeerKey(db, { id, owner_id, name: agent_id,
      agent_id, brand_id, key_hash: randomBytes(32).toString("hex") }, true);
    keys.set(identity, id);
    if (approval_status !== "approved") await db.setAgentApproval(agent_id, "approved");
    return { identity, agent_id, owner_id, display_name: agent_id, department: "", position: "", online: false };
  }
  const a = await register(owners[0]), b = await register(owners[0]), c = await register(owners[0]);
  const other = await register(owners[1]);
  function listen(peer: Peer) {
    const frames: proto.Message[] = [];
    const ws = { readyState: 1, bufferedAmount: 0, send: (raw: string) => frames.push(JSON.parse(raw)) };
    hub.agents.set(peer.agent_id, { id: peer.agent_id, name: peer.display_name, ownerID: peer.owner_id,
      approval: "approved", ws, deviceKeyID: keys.get(peer.identity), peerIdentity: peer.identity, brandID: brand_id,
      status: "online", capabilities: [], alive: true, lastHeartbeat: Date.now() } as unknown as AgentConn);
    return frames;
  }
  async function publish(peer: Peer) {
    const employee_id = "T-" + peer.agent_id.slice(0, 12);
    await db.setDirectoryEntry(peer.owner_id, {
      id: peer.agent_id, kind: "digital", display_name: peer.agent_id, department: "研发", position: "测试", employee_id,
    });
    return { ...peer, employee_id };
  }
  const rpc = (source: Peer, method: string, params: object) =>
    handlePeerMessage(hub, db, source, proto.newRequest(randomUUID(), "agent.message." + method, params));
  const send = (source: Peer, peer: Peer, client_message_id: string, text: string, correlation_id?: string) =>
    rpc(source, "send", { target_agent_id: peer.agent_id, client_message_id, text, correlation_id }) as
      Promise<{ message: Message; duplicate: boolean }>;
  const history = (source: Peer, peer: Peer, page: object = {}) =>
    rpc(source, "history", { peer_agent_id: peer.agent_id, ...page }) as Promise<{ messages: Message[]; has_more: boolean }>;
  const list = (source: Peer, page: object = {}) =>
    rpc(source, "list", page) as Promise<{ total: number; total_unread: number; conversations: Conversation[] }>;
  const read = (source: Peer, peer: Peer, through_id: string) =>
    rpc(source, "read", { peer_agent_id: peer.agent_id, through_id });
  return { db, a, b, c, other, register, publish, listen, send, history, list, read };
}

test("peer messaging rejects forged identity, malformed payloads and unsafe cursors before database access", async () => {
  const actor = { identity: randomUUID(), agent_id: "caller" } as Peer;
  const send = { target_agent_id: "peer", client_message_id: "i", text: "ok" };
  const cases: [string, unknown][] = [
    ["send", { ...send, sender_agent_id: "spoof" }], ["send", { ...send, sender: { id: "spoof" } }],
    ["send", { ...send, owner_id: "spoof" }], ["send", { ...send, target_agent_id: "caller" }],
    ["send", { ...send, client_message_id: " " }], ["send", { ...send, client_message_id: "x".repeat(65) }],
    ["send", { ...send, text: "  " }], ["send", { ...send, text: "x".repeat(4001) }],
    ["send", { ...send, text: "\uD800" }], ["send", { ...send, correlation_id: 42 }],
    ["send", { ...send, correlation_id: "c".repeat(129) }], ["send", { ...send, correlation_id: "c\n" }],
    ["history", { peer_agent_id: "peer", before_id: "1", after_id: "2" }],
    ["history", { peer_agent_id: "peer", before_id: "18446744073709551616" }],
    ["history", { peer_agent_id: "peer", after_id: 5 }], ["history", { peer_agent_id: "peer", limit: 101 }],
    ["read", { peer_agent_id: "peer", through_id: "0" }], ["read", { peer_agent_id: "peer", through_id: "1e2" }],
    ["list", []], ["list", null], ["list", { identity: "spoof" }], ["list", { offset: -1 }], ["list", { limit: 201 }],
    ["received", { message: send }],
  ];
  for (const [method, params] of cases) {
    const req = proto.newRequest("invalid", "agent.message." + method, params);
    await assert.rejects(handlePeerMessage({} as Hub, {} as Db, actor, req), PeerError);
  }
});

test("simultaneous opposite sends share one transcript and retries never duplicate unread or expose private IDs", async t => {
  const f = await fixture(t);
  if (!f) return;
  const { a, b, c, listen, send, history, list } = f;
  const [toA, toB, unrelated] = [a, b, c].map(listen);
  const submit = () => send(a, b, "retry", "  你好 🌞\n", "job:1");
  const results = await Promise.all([submit(), send(b, a, "retry", "回复"), submit(), submit()]);
  assert.equal(results.filter(r => r.duplicate).length, 2);
  assert.deepEqual(results[0].message, results[2].message);
  assert.deepEqual(results[0].message, results[3].message);
  const { id, created_at } = results[0].message;
  assert.match(id, /^[1-9]\d*$/);
  assert.equal(typeof created_at, "number");
  assert.deepEqual(results[0].message, {
    id, created_at, sender_agent_id: a.agent_id, recipient_agent_id: b.agent_id,
    text: "  你好 🌞\n", correlation_id: "job:1", client_message_id: "retry",
  });
  assert.equal("correlation_id" in results[1].message, false);
  assert.deepEqual(toA, [proto.newNotification("agent.message.received", { message: results[1].message })]);
  assert.deepEqual(toB, [proto.newNotification("agent.message.received", { message: results[0].message })]);
  assert.deepEqual(unrelated, []);
  await assert.rejects(send(a, b, "retry", "另一条消息", "job:1"), PeerError);
  await assert.rejects(send(a, b, "retry", "  你好 🌞\n", "job:2"), PeerError);
  const first = await history(a, b);
  assert.deepEqual(first, await history(b, a));
  assert.equal(first.messages.length, 2);
  const last = first.messages[1];
  assert.deepEqual(await list(a), { total: 1, total_unread: 1, conversations: [{
    peer_agent_id: b.agent_id, last_message_id: last.id, updated_at: last.created_at, preview: last.text, unread_count: 1,
  }] });
  assert.equal((await list(b)).total_unread, 1);
});

test("offline backlog paginates in both directions and read cursors cannot clear later or unrelated messages", async t => {
  const f = await fixture(t);
  if (!f) return;
  const { a, b, c, send, history, read, list } = f;
  const ids: string[] = [];
  for (let i = 0; i < 5; i++) ids.push((await send(b, a, "msg-" + i, "消息" + i)).message.id);
  const latest = await history(a, b, { limit: 3 });
  assert.deepEqual(latest.messages.map(m => m.id), ids.slice(2));
  assert.equal(latest.has_more, true);
  const older = await history(a, b, { before_id: ids[2], limit: 3 });
  assert.deepEqual(older.messages.map(m => m.id), ids.slice(0, 2));
  assert.equal(older.has_more, false);
  const newer = await history(a, b, { after_id: ids[0], limit: 2 });
  assert.deepEqual(newer.messages.map(m => m.id), ids.slice(1, 3));
  assert.equal(newer.has_more, true);
  const rest = await history(a, b, { after_id: ids[2], limit: 2 });
  assert.deepEqual(rest.messages.map(m => m.id), ids.slice(3));
  assert.equal(rest.has_more, false);
  const another = await send(c, a, "msg-0", "其他会话");
  const top = await list(a, { limit: 1 });
  assert.equal(top.total, 2);
  assert.equal(top.total_unread, 6);
  assert.equal(top.conversations[0].peer_agent_id, c.agent_id);
  assert.equal((await list(a, { offset: 1 })).conversations[0].peer_agent_id, b.agent_id);
  await assert.rejects(read(a, b, another.message.id), PeerError);
  assert.deepEqual(await read(a, b, ids[3]), { unread_count: 1 });
  assert.deepEqual(await read(a, b, ids[0]), { unread_count: 1 });
  assert.deepEqual(await read(a, b, ids[4]), { unread_count: 0 });
  assert.equal((await list(a)).total_unread, 1);
  // Crossing a decimal boundary must not sort the string presentation of
  // the BIGINT (e.g. "9" after "10") when choosing a page.
  for (let i = 5; i < 20; i++) ids.push((await send(b, a, "msg-" + i, "消息" + i)).message.id);
  assert.deepEqual((await history(a, b, { limit: 20 })).messages.map(m => m.id), ids);
});

test("the send budget covers retries and is independent per endpoint even under one owner", async t => {
  const f = await fixture(t);
  if (!f) return;
  const { a, b, c, send, list } = f;
  const retries = await Promise.all(Array.from({ length: 120 }, () => send(a, b, "one", "单条消息")));
  assert.equal(retries.filter(r => !r.duplicate).length, 1);
  await assert.rejects(send(a, c, "two", "同一发送方"), { code: proto.ERR_RATE_LIMITED });
  assert.equal((await send(c, b, "one", "其他发送方")).duplicate, false);
  assert.equal((await list(b)).total_unread, 2);
});

test("a stale route cannot start a message thread after endpoint reassignment or owner changes", async t => {
  const f = await fixture(t);
  if (!f) return;
  const { db, a, b, c, other, send, register, history } = f;
  const denied = { code: proto.ERR_UNAUTHORIZED };
  await assert.rejects(send({ ...a, owner_id: other.owner_id }, other, "owner", "旧属主"), denied);
  await assert.rejects(send({ ...a, identity: c.identity }, b, "generation", "错误实例"), denied);

  const stale = await db.peerProfiles({ id: b.agent_id });
  await db.reassignAgent(b.agent_id, other.owner_id);
  await db.reassignAgent(b.agent_id, a.owner_id);
  const fresh = await register(a.owner_id, b.agent_id);
  assert.notEqual(fresh.identity, b.identity);
  // Simulate a pre-transaction target lookup that finished just before reassignment.
  t.mock.method(db, "peerProfiles", async () => stale, { times: 1 });
  await assert.rejects(send(a, b, "to-stale", "旧目标"), denied);
  await assert.rejects(send(b, a, "from-stale", "旧发送方"), denied);
  await db.withTransaction(async conn => {
    const [rows] = await conn.query("SELECT id FROM agent_message_threads WHERE endpoint_a=? OR endpoint_b=?",
      [b.identity, b.identity]);
    assert.deepEqual(rows, []);
  });
  assert.deepEqual((await history(a, fresh)).messages, []);
  assert.equal((await send(a, fresh, "to-stale", "新目标")).duplicate, false);
});

test("cross-owner access needs both publications and recycled endpoint IDs cannot recover history", async t => {
  const f = await fixture(t);
  if (!f) return;
  const { db, a, b, other, publish, register, send, list, history, read } = f;
  await assert.rejects(send(a, other, "id", "禁止"), PeerError);
  const published = await publish(other);
  await assert.rejects(send(a, other, "id", "禁止"), PeerError);
  const source = await publish(a);
  const sent = await send(published, source, "id", "已发布");
  assert.equal((await list(source)).total_unread, 1);
  await db.removeDigitalEmployee(other.owner_id, other.agent_id);
  assert.deepEqual(await list(source), { conversations: [], total: 0, total_unread: 0 });
  await assert.rejects(history(source, other), PeerError);
  await assert.rejects(read(source, other, sent.message.id), PeerError);
  await assert.rejects(send(source, other, "new", "撤回后禁止"), PeerError);
  const old = await send(source, b, "reuse", "原属主");
  const anotherKey = await register(b.owner_id, b.agent_id);
  assert.equal(anotherKey.identity, b.identity);
  assert.deepEqual((await history(anotherKey, source)).messages, [old.message]);
  await db.reassignAgent(b.agent_id, other.owner_id);
  await db.reassignAgent(b.agent_id, a.owner_id);
  const reassigned = await register(a.owner_id, b.agent_id);
  assert.notEqual(reassigned.identity, b.identity);
  assert.deepEqual((await history(source, reassigned)).messages, []);
  const fresh = await send(source, reassigned, "reuse", "新的身份");
  assert.equal(fresh.duplicate, false);
  assert.notEqual(fresh.message.id, old.message.id);
  await db.unassignAgent(b.agent_id);
  const replacement = await register(a.owner_id, b.agent_id);
  assert.notEqual(replacement.identity, reassigned.identity);
  assert.deepEqual((await history(source, replacement)).messages, []);
  assert.equal((await list(source)).total, 0);
  // Hidden records would pass the public history checks. Verify cleanup, too.
  await db.withTransaction(async conn => {
    const ids = [b.identity, reassigned.identity];
    const [threads] = await conn.query(
      "SELECT id FROM agent_message_threads WHERE endpoint_a IN (?) OR endpoint_b IN (?)", [ids, ids]);
    const [messages] = await conn.query(
      "SELECT id FROM agent_peer_messages WHERE id IN (CAST(? AS UNSIGNED), CAST(? AS UNSIGNED))",
      [old.message.id, fresh.message.id]);
    assert.deepEqual(threads, []);
    assert.deepEqual(messages, []);
  });
});
