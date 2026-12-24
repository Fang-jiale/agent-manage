import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import path from "node:path";
import WebSocket from "ws";
import { Db } from "../src/db.ts";
import { DirectAccessError, DirectInputError, directHistory, listDirect, readDirect, sendDirect } from "../src/direct-store.ts";
import { handleDirect } from "../src/gateway/direct.ts";
import { Hub } from "../src/gateway/hub.ts";
import type { UserConn } from "../src/gateway/types.ts";
import { createGatewayServer, type GatewayConfig } from "../src/gateway.ts";
import { signJwt } from "../src/auth.ts";
import * as proto from "../src/protocol.ts";

const databaseURL = process.env.AGENT_MANAGE_TEST_DATABASE_URL;
async function fixture(t: TestContext) {
  if (!databaseURL) { t.skip("requires an isolated MySQL test database"); return; }
  const db = new Db(databaseURL);
  const [a, b, c] = ["a", "b", "admin"].map(role => `direct-${role}-${randomUUID()}`);
  t.after(async () => {
    try { for (const id of [a, b, c]) await db.deleteUser(id); }
    finally { await db.close(); }
  });
  await db.init();
  for (const id of [a, b, c]) await db.createUser({ id, name: id, password_hash: "test", role: id === c ? "admin" : "user" });
  return { db, a, b, c };
}

test("opposite and concurrent private sends share one transcript and deduplicate retries without losing unread", async t => {
  const f = await fixture(t);
  if (!f) return;
  const { db, a, b } = f;
  const sent = await Promise.all([
    sendDirect(db, a, b, "收到请回复", "same-id"),
    sendDirect(db, b, a, "已收到", "same-id"),
    sendDirect(db, a, b, "收到请回复", "same-id"),
  ]);
  assert.equal(sent[0].message.id, sent[2].message.id);
  assert.equal(sent.filter(r => r.duplicate).length, 1);
  await assert.rejects(sendDirect(db, a, b, "不要覆盖原消息", "same-id"), DirectInputError);
  const left = await directHistory(db, a, b, 50);
  assert.deepEqual(left, await directHistory(db, b, a, 50));
  assert.equal(left.messages.length, 2);
  assert.deepEqual(new Set(left.messages.map(m => m.recipient_id)), new Set([a, b]));
  for (const who of [a, b]) {
    const list = await listDirect(db, who, 20, 0);
    assert.equal(list.total, 1);
    assert.equal(list.total_unread, 1);
    assert.equal(list.conversations[0].peer_id, who === a ? b : a);
    assert.equal(list.conversations[0].last_message_id, left.messages[1].id);
    assert.equal(list.conversations[0].preview, left.messages[1].text);
    assert.deepEqual(await db.listSessions(who), []);
  }
});

test("private history pagination and read cursors ignore stale tabs, other conversations and newer arrivals", async t => {
  const f = await fixture(t);
  if (!f) return;
  const { db, a, b, c } = f;
  const ids: string[] = [];
  for (let i = 0; i < 5; i++) ids.push((await sendDirect(db, b, a, `消息${i}`, `item-${i}`)).message.id);
  const latest = await directHistory(db, a, b, 3);
  assert.deepEqual(latest.messages.map(m => m.id), ids.slice(2));
  assert.equal(latest.has_more, true);
  const earlier = await directHistory(db, a, b, 3, latest.messages[0].id);
  assert.deepEqual(earlier.messages.map(m => m.id), ids.slice(0, 2));
  assert.equal(earlier.has_more, false);
  const newer = await directHistory(db, a, b, 2, undefined, ids[0]);
  assert.deepEqual(newer.messages.map(m => m.id), ids.slice(1, 3));
  assert.equal(newer.has_more, true);
  const rest = await directHistory(db, a, b, 2, undefined, ids[2]);
  assert.deepEqual(rest.messages.map(m => m.id), ids.slice(3));
  assert.equal(rest.has_more, false);
  assert.equal((await listDirect(db, a, 10, 0)).total_unread, 5, "history fetch does not mark read");
  const newest = await sendDirect(db, b, a, "新到", "new");
  const other = await sendDirect(db, c, a, "另一位同事", "another");
  await assert.rejects(readDirect(db, a, b, other.message.id), DirectInputError);
  assert.equal((await readDirect(db, a, b, ids[4])).unread_count, 1);
  assert.deepEqual(await readDirect(db, a, b, ids[0]), { changed: false, unread_count: 1 });
  assert.equal((await readDirect(db, a, b, newest.message.id)).unread_count, 0);
  const page = await listDirect(db, a, 1, 0);
  assert.equal(page.total, 2);
  assert.equal(page.total_unread, 1);
  assert.deepEqual(page.conversations.map(c => c.peer_id), [c]);
  assert.deepEqual((await listDirect(db, a, 1, 1)).conversations.map(c => c.peer_id), [b]);
  assert.equal((await listDirect(db, b, 1, 0)).total_unread, 0);
});

test("only active human accounts can exchange private messages and reusing a deleted ID cannot recover history", async t => {
  const f = await fixture(t);
  if (!f) return;
  const { db, a, b, c } = f;
  const first = await sendDirect(db, a, b, "仅限双方", "first");
  assert.deepEqual((await directHistory(db, c, b, 20)).messages, [], "admin cannot see a user's other threads");
  assert.equal((await listDirect(db, c, 20, 0)).total, 0);
  for (const id of [a, a.toUpperCase(), b.toUpperCase(), "missing-user", "group:example"]) {
    await assert.rejects(sendDirect(db, a, id, "拒绝", "invalid"), DirectAccessError);
  }
  await db.setUserDisabled(b, true);
  await assert.rejects(directHistory(db, a, b, 20), DirectAccessError);
  await assert.rejects(sendDirect(db, a, b, "拒绝", "reject"), DirectAccessError);
  await assert.rejects(sendDirect(db, b, a, "拒绝", "reject"), DirectAccessError);
  await assert.rejects(readDirect(db, b, a, first.message.id), DirectAccessError);
  await assert.rejects(listDirect(db, b, 10, 0), DirectAccessError);
  assert.equal((await listDirect(db, a, 10, 0)).total, 0);
  await db.setUserDisabled(b, false);
  assert.equal((await directHistory(db, b, a, 20)).messages.length, 1);
  await db.deleteUserCompletely(b);
  await db.createUser({ id: b, name: b, password_hash: "test" });
  assert.deepEqual((await directHistory(db, b, a, 20)).messages, []);
  assert.equal((await listDirect(db, a, 10, 0)).total, 0);
});

test("deleting a user while a private send is in flight leaves no thread or message behind", async t => {
  const f = await fixture(t);
  if (!f) return;
  const { db, a, b } = f;
  await sendDirect(db, a, b, "原记录", "before");
  await Promise.all([
    sendDirect(db, a, b, "并发消息", "during").catch(error => assert.ok(error instanceof DirectAccessError)),
    db.deleteUserCompletely(b),
  ]);
  await db.withTransaction(async conn => {
    const [threads] = await conn.query("SELECT id FROM direct_threads WHERE user_a=? OR user_b=?", [b, b]);
    const [messages] = await conn.query("SELECT id FROM direct_messages WHERE sender_id=?", [a]);
    assert.deepEqual(threads, []);
    assert.deepEqual(messages, []);
  });
  await assert.rejects(sendDirect(db, a, b, "已删除", "after"), DirectAccessError);
});

test("private RPCs reject forged senders, invalid message boundaries and cursor fields before any storage access", async t => {
  const hub = new Hub(90_000, 120_000, 300_000);
  t.after(() => hub.shutdown());
  const messages: proto.Message[] = [];
  const ws = { readyState: WebSocket.OPEN, bufferedAmount: 0, send: (data: string) => messages.push(JSON.parse(data)) } as unknown as WebSocket;
  const user: UserConn = { userID: "caller", ws, ownOnly: false, isAdmin: true, alive: true, lastHeartbeat: Date.now() };
  const send = { peer_id: "peer", text: "ok", client_message_id: "i" };
  const cases: [string, unknown][] = [
    ["direct.send", { ...send, sender_id: "someone" }], ["direct.send", { ...send, owner_id: "caller" }],
    ["direct.send", { ...send, peer_id: "caller" }], ["direct.send", { ...send, text: "  \n" }],
    ["direct.send", { ...send, text: "a".repeat(4001) }], ["direct.send", { ...send, client_message_id: "" }],
    ["direct.history", { peer_id: "peer", before_id: "18446744073709551616" }],
    ["direct.history", { peer_id: "peer", before_id: "10", after_id: "5" }],
    ["direct.history", { peer_id: "peer", after_id: "not-an-id" }],
    ["direct.history", { peer_id: "peer", before_id: 2 }], ["direct.read", { peer_id: "peer", through_id: "0" }],
    ["direct.list", { offset: -1 }], ["direct.list", { limit: 201 }], ["direct.list", { user_id: "other" }],
    ["direct.list", []], ["direct.history", { peer_id: "other", limit: 101 }],
  ];
  for (const [method, params] of cases) {
    await handleDirect(hub, user, proto.newRequest("bad", method, params), {} as Db);
    assert.equal(messages.pop()?.error?.code, proto.ERR_INVALID_PARAMS, method);
  }
});

test("real gateways notify both participants' tabs only, persist offline delivery, and keep read acknowledgements private", async t => {
  const redisURL = process.env.AGENT_MANAGE_TEST_REDIS_URL;
  if (!redisURL || !["localhost", "127.0.0.1", "[::1]"].includes(new URL(redisURL).hostname)) {
    t.skip("requires a local, isolated Redis test instance"); return;
  }
  const f = await fixture(t);
  if (!f) return;
  const { db, a, b, c } = f;
  const secret = randomUUID(), prefix = "direct-test-" + randomUUID();
  const config = (instanceID: string): GatewayConfig => ({
    addr: ":0", logLevel: "error", agentTimeoutMs: 90_000, userTimeoutMs: 120_000, taskTimeoutMs: 300_000,
    databaseURL: databaseURL!, jwtSecret: secret, jwtTtlMs: 3_600_000, adminPassword: "test", redisURL, redisPrefix: prefix, instanceID,
    attachDir: "", attachQuotaMb: 0, retentionDays: 0, s3Endpoint: "", s3Region: "", s3Bucket: "", s3AccessKey: "", s3SecretKey: "", s3PublicURL: "",
    oidcIssuer: "", oidcClientID: "", oidcClientSecret: "", oidcRedirectURL: "", oidcEmployeeClaim: "", trustProxy: false,
  });
  const gateways: Awaited<ReturnType<typeof createGatewayServer>>[] = [];
  const sockets: WebSocket[] = [];
  try {
    for (const index of [0, 1]) {
      const gateway = await createGatewayServer(config("gateway-" + index), path.resolve("static/index.html"), db);
      gateways.push(gateway);
      await new Promise<void>(resolve => gateway.server.listen(0, "127.0.0.1", resolve));
    }
    async function connect(id: string, index: number) {
      const port = (gateways[index].server.address() as AddressInfo).port;
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/admin?scope=own`);
      sockets.push(ws);
      const frames: proto.Message[] = [];
      ws.on("message", data => frames.push(JSON.parse(data.toString())));
      await once(ws, "open");
      async function waitFor(predicate: (m: proto.Message) => boolean) {
        const deadline = Date.now() + 4000;
        while (Date.now() < deadline) {
          const index = frames.findIndex(predicate);
          if (index >= 0) return frames.splice(index, 1)[0];
          await new Promise(resolve => setTimeout(resolve, 5));
        }
        throw Error("Expected private message response or notification");
      }
      async function rpc(method: string, params: object = {}) {
        const request = proto.newRequest(randomUUID(), method, params);
        ws.send(JSON.stringify(request));
        const reply = await waitFor(m => m.id === request.id);
        assert.equal(reply.error, undefined, JSON.stringify(reply.error));
        return reply.result;
      }
      await rpc("auth", { token: signJwt({ sub: id, name: id }, secret, 60_000) });
      return { rpc, frames, changed: async () => (await waitFor(m => m.method === "direct.changed")).params };
    }
    const alice = await connect(a, 0);
    const anotherTab = await connect(a, 1);
    const admin = await connect(c, 1);
    const offlineSend = { peer_id: b, text: "离线消息 <b>原文</b>", client_message_id: "first" };
    const result = await alice.rpc("direct.send", offlineSend) as Awaited<ReturnType<typeof sendDirect>>;
    assert.equal(result.message.sender_id, a);
    assert.equal(result.duplicate, false);
    assert.deepEqual(await alice.changed(), { peer_id: b });
    assert.deepEqual(await anotherTab.changed(), { peer_id: b });
    const bob = await connect(b, 1);
    assert.equal((await bob.rpc("direct.list") as Awaited<ReturnType<typeof listDirect>>).total_unread, 1);
    const history = await bob.rpc("direct.history", { peer_id: a }) as Awaited<ReturnType<typeof directHistory>>;
    assert.deepEqual(history.messages[0], result.message);
    assert.equal((await anotherTab.rpc("direct.send", offlineSend) as Awaited<ReturnType<typeof sendDirect>>).duplicate, true);
    assert.deepEqual(await bob.rpc("direct.read", { peer_id: a, through_id: result.message.id }), { unread_count: 0 });
    assert.deepEqual(await bob.changed(), { peer_id: a });
    assert.ok(!alice.frames.some(m => m.method === "direct.changed"), "read events stay with the reader");
    await bob.rpc("direct.send", { peer_id: a, text: "收到", client_message_id: "reply" });
    assert.deepEqual(await alice.changed(), { peer_id: b });
    assert.deepEqual(await anotherTab.changed(), { peer_id: b });
    assert.deepEqual(await bob.changed(), { peer_id: a });
    assert.ok(!admin.frames.some(m => m.method === "direct.changed"));
    assert.equal((await admin.rpc("direct.list") as Awaited<ReturnType<typeof listDirect>>).total, 0);
  } finally {
    for (const ws of sockets) ws.terminate();
    for (const g of gateways) {
      g.hub.shutdown();
      await g.hub.bus?.stop();
      await new Promise<void>(resolve => g.server.close(() => resolve()));
    }
  }
});
