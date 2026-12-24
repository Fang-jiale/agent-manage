import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import type { PoolConnection } from "mysql2/promise";
import { Db } from "../src/db.ts";
import { sendDirect } from "../src/direct-store.ts";
import { submitPairing } from "../src/gateway/async-pairing.ts";
import { Hub } from "../src/gateway/hub.ts";
import { findPeer, issuePeerKey, PeerError, type Peer } from "../src/gateway/peer-access.ts";
import { handlePeerMessage } from "../src/gateway/peer-messages.ts";
import { handlePeerTask } from "../src/gateway/peer-tasks.ts";
import type { AgentConn } from "../src/gateway/types.ts";
import { newRequest } from "../src/protocol.ts";

const url = process.env.AGENT_MANAGE_TEST_DATABASE_URL;
const options = { skip: url ? false : "requires isolated MySQL" };
const hash = () => randomBytes(32).toString("hex");

test("repeated initialization keeps application relationships indexed without physical foreign keys", options, async () => {
  const db = new Db(url!);
  try {
    await db.init();
    const before = await db.listMigrations();
    await db.init();
    assert.deepEqual(await db.listMigrations(), before);
    await db.withTransaction(async conn => {
      const [keys] = await conn.query(`SELECT TABLE_NAME, CONSTRAINT_NAME FROM information_schema.KEY_COLUMN_USAGE
        WHERE TABLE_SCHEMA = DATABASE() AND REFERENCED_TABLE_NAME IS NOT NULL`);
      assert.deepEqual(keys, []);
      const [indexes] = await conn.query(`SELECT DISTINCT CONCAT(TABLE_NAME, '.', COLUMN_NAME) AS indexed_column
        FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND SEQ_IN_INDEX = 1`);
      const first = new Set((indexes as { indexed_column: string }[]).map(r => r.indexed_column));
      for (const key of ["direct_threads.user_a", "direct_threads.user_b", "direct_messages.thread_id",
        "organization_directory.user_id", "organization_directory.agent_id", "organization_directory.owner_id",
        "connector_pair_requests.owner_id", "agent_endpoints.agent_id", "agent_endpoints.owner_id",
        "device_keys.agent_identity", "agent_message_threads.endpoint_a", "agent_message_threads.endpoint_b",
        "agent_peer_messages.thread_id", "peer_tasks.source_identity", "peer_tasks.target_identity"]) {
        assert.ok(first.has(key), "missing lookup index for " + key);
      }
    });
  } finally { await db.close(); }
});

// Read the child tables directly: a missing parent can hide an orphan in the
// normal directory/history APIs. Keep BIGINT message and thread IDs as strings.
type Rows = [table: string, column: string, ...ids: string[]][];
async function check(db: Db, rows: Rows, present: boolean) {
  await db.withTransaction(async conn => {
    for (const [table, column, ...ids] of rows) {
      const [found] = await conn.query("SELECT CAST(?? AS CHAR) AS id FROM ?? WHERE ?? IN (?)",
        [column, table, column, ids]);
      assert.deepEqual((found as { id: string }[]).map(r => r.id).sort(), present ? ids.sort() : [],
        table + "." + column + (present ? " should survive" : " should be physically removed"));
    }
  });
}

async function fixture(t: TestContext) {
  const db = new Db(url!);
  const hub = new Hub(90_000, 120_000, 300_000);
  hub.db = db;
  const brand_id = randomUUID();
  const owners = ["a-", "b-", "c-"].map(prefix => prefix + randomUUID());
  t.after(async () => {
    hub.agents.clear();
    hub.shutdown();
    try {
      for (const id of owners) await db.deleteUserCompletely(id);
      await db.deleteBrand(brand_id);
    } finally { await db.close(); }
  });
  await db.init();
  await db.createBrand({ id: brand_id, name: brand_id, description: "", logo_url: null,
    launch_cmd: null, conn_type: "ws", endpoint: null, capabilities: "[]" });

  async function account(owner_id: string) {
    await db.createUser({ id: owner_id, name: owner_id, password_hash: "unused", role: "admin" });
    const codeHash = hash();
    await db.createPairingCode({ id: randomUUID(), owner_id, code_hash: codeHash, expires_at: Date.now() + 60_000 });
    const pair = await submitPairing(db, { connectorID: randomUUID(), claimHash: hash(), codeHash });
    assert.equal(pair.status, "pending");
    const agent_id = randomUUID();
    const key = { owner_id, agent_id, brand_id, name: "test" };
    const original = randomUUID(), rotated = randomUUID();
    const { identity } = await issuePeerKey(db, { ...key, id: original, key_hash: hash() }, true);
    await db.setAgentApproval(agent_id, "approved");
    assert.equal((await issuePeerKey(db, { ...key, id: rotated, key_hash: hash() }, true)).identity, identity);
    await db.setDirectoryEntry(owner_id, { id: agent_id, kind: "digital", employee_id: "T-" + agent_id,
      display_name: "值班", department: "研发", position: "测试" });
    const ws = { readyState: 1, bufferedAmount: 0, send() {} };
    hub.agents.set(agent_id, { id: agent_id, ownerID: owner_id, peerIdentity: identity,
      deviceKeyID: rotated, approval: "approved", status: "online", ws } as unknown as AgentConn);
    const peer = await findPeer(hub, db, agent_id);
    assert.ok(peer?.employee_id && peer.online);
    const session = await db.createSession({ id: randomUUID(), owner_id, agent_id, title: "会话" });
    const message = randomUUID();
    await db.appendMessage({ id: message, owner_id, agent_id, session_id: session.id,
      role: "user", content: JSON.stringify({ text: "会话消息" }), task_id: null });
    const personal: Rows = [["users", "id", owner_id], ["organization_directory", "user_id", owner_id],
      ["connector_pair_requests", "id", pair.id], ["pairing_codes", "id", pair.code_id],
      ["sessions", "id", session.id], ["messages", "id", message]];
    const endpoint: Rows = [["organization_directory", "agent_id", agent_id], ["agent_endpoints", "identity", identity],
      ["device_keys", "id", original, rotated]];
    const instance: Rows = [["agents", "id", agent_id]];
    return { peer, personal, instance, endpoint };
  }

  async function exchange(left: Peer, right: Peer) {
    const direct: string[] = [], messages: string[] = [], tasks: string[] = [];
    for (const [from, to] of [[left, right], [right, left]]) {
      const body = "test-" + randomUUID();
      const human = await sendDirect(db, from.owner_id, to.owner_id, body, randomUUID());
      direct.push(human.message.id);
      const message = await handlePeerMessage(hub, db, from, newRequest(randomUUID(), "agent.message.send",
        { target_agent_id: to.agent_id, client_message_id: randomUUID(), text: body })) as { message: { id: string } };
      messages.push(message.message.id);
      const task = await handlePeerTask(hub, db, from, newRequest(randomUUID(), "agent.task.create",
        { target_agent_id: to.agent_id, client_task_id: randomUUID(), content: body })) as { task_id: string };
      tasks.push(task.task_id);
    }
    async function threadID(table: string, first: string) {
      return db.withTransaction(async conn => {
        const [rows] = await conn.query("SELECT CAST(thread_id AS CHAR) AS id FROM ?? WHERE id=CAST(? AS UNSIGNED)", [table, first]);
        return (rows as { id: string }[])[0].id;
      });
    }
    const people: Rows = [["direct_threads", "id", await threadID("direct_messages", direct[0])],
      ["direct_messages", "id", ...direct]];
    const agents: Rows = [["agent_message_threads", "id", await threadID("agent_peer_messages", messages[0])],
      ["agent_peer_messages", "id", ...messages], ["peer_tasks", "task_id", ...tasks]];
    return { people, agents };
  }

  const a = await account(owners[0]), b = await account(owners[1]), c = await account(owners[2]);
  const ab = await exchange(a.peer, b.peer), bc = await exchange(b.peer, c.peer), ac = await exchange(a.peer, c.peer);
  const unrelated: Rows = [...a.personal, ...a.instance, ...a.endpoint, ...c.personal, ...c.instance, ...c.endpoint,
    ...ac.people, ...ac.agents];
  const people: Rows = [...b.personal, ...ab.people, ...bc.people];
  const agents: Rows = [...b.endpoint, ...ab.agents, ...bc.agents];
  const all = [...unrelated, ...people, ...agents, ...b.instance];
  await check(db, all, true);
  return { db, hub, a, b, c, unrelated, people, agents, all };
}

test("account cleanup rolls back atomically and deletes both directions without touching unrelated conversations", options, async t => {
  const { db, b, unrelated, people, agents, all } = await fixture(t);
  const transaction = db.withTransaction.bind(db);
  // Fail after executing the real DELETEs but before committing. No triggers
  // or administrative database privileges required.
  try {
    db.withTransaction = <T>(work: (conn: PoolConnection) => Promise<T>) => transaction<T>(async conn => {
      await work(conn);
      const [rows] = await conn.query("SELECT id FROM users WHERE id=?", [b.peer.owner_id]);
      assert.deepEqual(rows, []);
      throw new Error("rollback account cleanup");
    });
    await assert.rejects(db.deleteUserCompletely(b.peer.owner_id), /rollback account cleanup/);
  } finally { db.withTransaction = transaction; }
  await check(db, all, true);
  await db.deleteUserCompletely(b.peer.owner_id);
  await check(db, [...people, ...agents, ...b.instance], false);
  await check(db, unrelated, true);
});

test("removing an instance clears peer data and all rotated keys, preserving its owner's ordinary data", options, async t => {
  const { db, hub, a, b, unrelated, people, agents } = await fixture(t);
  assert.equal(await db.unassignAgent(b.peer.agent_id), true);
  assert.equal(await db.unassignAgent(b.peer.agent_id), false);
  // A route resolved before the DELETE must not recreate child rows.
  await assert.rejects(handlePeerMessage(hub, db, b.peer, newRequest("late", "agent.message.send",
    { target_agent_id: a.peer.agent_id, client_message_id: randomUUID(), text: "late" })), PeerError);
  await assert.rejects(handlePeerTask(hub, db, b.peer, newRequest("late", "agent.task.create",
    { target_agent_id: a.peer.agent_id, client_task_id: randomUUID(), content: "late" })), PeerError);
  await check(db, [...agents, ...b.instance], false);
  await check(db, [...unrelated, ...people], true);
});

test("an ownership transfer keeps the instance but never transfers credentials, publication, inbox or tasks", options, async t => {
  const { db, b, c, unrelated, people, agents, all } = await fixture(t);
  await db.reassignAgent(b.peer.agent_id, b.peer.owner_id);
  await check(db, all, true);
  assert.equal(await db.reassignAgent(b.peer.agent_id, c.peer.owner_id), true);
  assert.equal((await db.getAgentRow(b.peer.agent_id))?.owner_id, c.peer.owner_id);
  await check(db, agents, false);
  await check(db, [...unrelated, ...people, ...b.instance], true);
});

test("delayed registrations cannot reclaim ownership or bring back deleted users and endpoints", options, async t => {
  const { db, b, c, unrelated, people, agents, all } = await fixture(t);
  const record = {id: b.peer.agent_id, name: "replaced", owner_id: c.peer.owner_id,
    capabilities: null, platform: null, status: "online"};
  await assert.rejects(db.upsertAgent(record, "new-connection"), /owner changed/);
  await check(db, all, true);
  await db.upsertAgent(record);
  assert.equal((await db.getAgentRow(record.id))?.owner_id, record.owner_id);
  await check(db, agents, false);
  await check(db, [...unrelated, ...people, ...b.instance], true);
  await db.deleteUser(b.peer.owner_id);
  await check(db, people, false);
  await assert.rejects(db.upsertAgent({...record, owner_id:b.peer.owner_id}, "known-connection"), /unavailable/);
  await db.unassignAgent(record.id);
  await db.upsertAgent(record, "known-connection");
  assert.equal(await db.getAgentRow(record.id), undefined);
  await check(db, unrelated, true);
});
