import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { WebSocket } from "ws";
import { Db } from "../src/db.ts";
import { signJwt } from "../src/auth.ts";
import { createGatewayServer, loadGatewayConfig } from "../src/gateway.ts";
import { hashDeviceKey } from "../src/gateway/agents.ts";
import * as proto from "../src/protocol.ts";

const options = { skip: process.env.AGENT_MANAGE_TEST_DATABASE_URL ? false : "requires an isolated MySQL database" };
const key = () => "amk_" + randomBytes(32).toString("hex");

async function setup(t: TestContext) {
  const db = new Db(process.env.AGENT_MANAGE_TEST_DATABASE_URL!);
  await db.init();
  const suffix = randomUUID(), admin = "admin-" + suffix, owner = "user-" + suffix;
  await db.createUser({ id: admin, name: admin, password_hash: "unused", role: "admin" });
  await db.createUser({ id: owner, name: owner, password_hash: "unused" });
  const jwtSecret = key();
  async function launch() {
    const config = { ...loadGatewayConfig(), jwtSecret, redisURL: "", s3Endpoint: "", oidcIssuer: "", aamServer: "" };
    const { server, wss, hub } = await createGatewayServer(config, path.resolve("static/index.html"), db);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const base = "ws://127.0.0.1:" + (server.address() as AddressInfo).port;
    let closed = false;
    async function stop() {
      if (closed) return;
      closed = true;
      for (const ws of wss.clients) ws.terminate();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
    return { base, hub, stop };
  }
  let gateway = await launch();
  t.after(async () => {
    await gateway.stop();
    for (const id of [admin, owner]) await db.deleteUserCompletely(id);
    await db.close();
  });
  async function rpc(route: string, method: string, params: object, authKey?: string) {
    const socket = new WebSocket(gateway.base + route);
    await once(socket, "open");
    const exchange = async (name: string, data: object) => {
      const id = randomUUID();
      return new Promise<proto.Message>((resolve, reject) => {
        const timer = setTimeout(() => reject(Error("timed out: " + name)), 3000);
        socket.on("message", raw => {
          const msg = JSON.parse(raw.toString()) as proto.Message;
          if (msg.id === id) { clearTimeout(timer); resolve(msg); }
        });
        socket.send(JSON.stringify(proto.newRequest(id, name, data)));
      });
    };
    try {
      if (authKey) {
        const auth = await exchange("auth", { key: authKey });
        if (auth.error) return auth;
      }
      return await exchange(method, params);
    } finally {
      if (socket.readyState === WebSocket.OPEN) socket.close();
    }
  }
  const userRPC = (method: string, params: object, id = admin) =>
    rpc("/ws/admin?token=" + encodeURIComponent(signJwt({ sub: id, name: id }, jwtSecret, 60_000)), method, params);
  async function code() {
    const msg = await userRPC("pairing.create", {}, owner);
    assert.equal(msg.error, undefined);
    return msg.result as proto.PairingCodeCreateResult;
  }
  const connector = "station-" + suffix;
  const pair = (params: object) => rpc("/ws/agent?pair=1", "connector.pair", { connector_id: connector, ...params });
  const pending = async () => {
    const reply = await userRPC("connector.pending.list", {});
    return (reply.result as proto.ConnectorPendingListResult).connectors.filter(r => r.connector_id === connector);
  };
  const hello = (claim_key: string, id = connector) => rpc("/ws/agent", "connector.hello", { connector_id: id }, claim_key);
  return { db, admin, owner, code, connector, userRPC, pair, pending, hello, rpc, restart: async () => {
    await gateway.stop(); gateway = await launch();
  } };
}

test("only the pairing code owner's current access policy can auto-approve a device, including pre-issued codes", options, async t => {
  const { db, owner, admin, connector, code, pair, pending, userRPC, hello, restart } = await setup(t);
  const preissued = await code();
  const disabledCode = await code();
  await db.withTransaction(async conn => {
    await conn.query("UPDATE users SET auto_approve_access = 1 WHERE id = ?", [owner]);
  });
  const request = { code: preissued.code, claim_key: key() };
  const [first, replay] = await Promise.all([pair(request), pair(request)]);
  assert.equal(first.error, undefined);
  const status = first.result as proto.ConnectorPairResult;
  assert.equal(status.status, "approved");
  assert.ok(status.request_id && status.expires_at);
  assert.deepEqual(replay.result, status);
  assert.equal((await pending()).length, 0);
  assert.equal((await db.listDeviceKeys(owner)).length, 1);
  const granted = await db.getDeviceKeyByHash(hashDeviceKey(request.claim_key));
  assert.equal(granted?.owner_id, owner);
  assert.equal(granted?.connector_id, connector);
  assert.ok((await pair({ ...request, claim_key: key() })).error);
  assert.ok((await pair({ ...request, connector_id: connector + "-other" })).error);
  await restart();
  assert.deepEqual((await pair({ claim_key: request.claim_key })).result, status);
  assert.ok((await hello(request.claim_key, connector + "-other")).error);
  assert.equal((await hello(request.claim_key)).error, undefined);
  assert.equal((await userRPC("device_key.revoke", { id: granted!.id }, owner)).error, undefined);
  assert.equal(((await pair({ claim_key: request.claim_key })).result as proto.ConnectorPairResult).status, "revoked");
  assert.ok((await hello(request.claim_key)).error);

  const otherCode = (await userRPC("pairing.create", {}, admin)).result as proto.PairingCodeCreateResult;
  const otherKey = key();
  const other = await pair({ code: otherCode.code, claim_key: otherKey, auto_approve_access: true, owner_id: owner });
  assert.equal((other.result as proto.ConnectorPairResult).status, "pending");
  assert.equal((await pending())[0]?.owner_id, admin);
  assert.equal(await db.getDeviceKeyByHash(hashDeviceKey(otherKey)), undefined);
  await db.setUserDisabled(owner, true);
  const blockedKey = key();
  assert.ok((await pair({ connector_id: connector + "-disabled", code: disabledCode.code, claim_key: blockedKey })).error);
  assert.equal(await db.getDeviceKeyByHash(hashDeviceKey(blockedKey)), undefined);
});

test("offline pairing survives gateway restart, returns only status, and simultaneous approvals issue one bound key", options, async t => {
  const { code, pair, pending, userRPC, connector, db, owner, restart, hello, rpc } = await setup(t);
  const request = { code: (await code()).code, claim_key: key(), platform: { os: "linux", arch: "x64", hostname: "终端甲" } };
  const [first, replay] = await Promise.all([pair(request), pair(request)]);
  assert.equal(first.error, undefined); assert.deepEqual(replay.result, first.result);
  const status = first.result as proto.ConnectorPairResult;
  assert.ok(status.request_id && status.expires_at && status.status === "pending");
  assert.equal(await db.getDeviceKeyByHash(hashDeviceKey(request.claim_key)), undefined);
  assert.ok((await hello(request.claim_key)).error, "pending key cannot authenticate");
  await restart();
  const list = await pending();
  assert.equal(list.length, 1);
  const row = list[0];
  assert.equal(row.request_id, status.request_id);
  assert.equal(row.owner_id, owner);
  assert.equal(row.asynchronous, true);
  assert.equal(row.platform?.hostname, "终端甲");
  for (const secret of [request.code, request.claim_key, hashDeviceKey(request.claim_key)]) {
    assert.ok(!JSON.stringify([first, replay, list]).includes(secret));
  }
  const decision = { connector_id: connector, request_id: status.request_id };
  assert.equal((await userRPC("connector.approve", decision, owner)).error?.code, proto.ERR_UNAUTHORIZED);
  assert.ok((await userRPC("connector.approve", { connector_id: connector })).error);
  assert.ok((await userRPC("connector.approve", { ...decision, request_id: randomUUID() })).error);
  assert.ok((await userRPC("connector.approve", { ...decision, connector_id: "elsewhere" })).error);
  const responses = await Promise.all([userRPC("connector.approve", decision), userRPC("connector.approve", decision)]);
  assert.equal(responses.filter(r => !!r.result).length, 1);
  assert.equal(responses.filter(r => !!r.error).length, 1);
  assert.equal((await db.listDeviceKeys(owner)).length, 1);
  const granted = await db.getDeviceKeyByHash(hashDeviceKey(request.claim_key));
  assert.equal(granted?.connector_id, connector);
  assert.equal(granted?.owner_id, owner);
  assert.equal((await pending()).length, 0);
  await restart();
  const approved = await pair({ claim_key: request.claim_key });
  assert.deepEqual(approved.result, { ...status, status: "approved" });
  assert.ok((await hello(request.claim_key, "other-connector")).error);
  assert.equal((await hello(request.claim_key)).error, undefined);
  assert.ok((await rpc("/ws/agent", "system.register", { agent_id: "foreign", capabilities: [] }, request.claim_key)).error);
  assert.equal((await userRPC("device_key.revoke", { id: granted!.id }, owner)).error, undefined);
  assert.equal((await db.listDeviceKeys(owner))[0].disabled, 1);
  assert.equal(((await pair({ claim_key: request.claim_key })).result as proto.ConnectorPairResult).status, "revoked");
  assert.ok((await hello(request.claim_key)).error);
});

test("pairing reservations cannot be hijacked by the legacy path or another claim, cancelled or rejected codes cannot be replayed", options, async t => {
  const { code, pair, connector, pending, userRPC, owner, db } = await setup(t);
  const firstCode = await code(), first = { code: firstCode.code, claim_key: key() };
  const submitted = (await pair(first)).result as proto.ConnectorPairResult;
  assert.equal(submitted.status, "pending");
  const otherCode = await code();
  for (const bad of [{ code: first.code }, { code: first.code, connector_id: "other" }, { ...first, claim_key: key() },
    { ...first, connector_id: "other" }, { ...first, code: otherCode.code }, { claim_key: key() },
    { claim_key: first.claim_key, connector_id: "other" }, { code: otherCode.code, claim_key: key() },
    { code: otherCode.code, claim_key: "short" }, { code: otherCode.code, claim_key: key(), connector_id: "x".repeat(129) }]) {
    assert.equal((await pair(bad)).error?.code, proto.ERR_INVALID_PARAMS);
  }
  assert.equal((await pending()).length, 1);
  assert.equal(((await pair({ claim_key: first.claim_key, cancel: true })).result as proto.ConnectorPairResult).status, "cancelled");
  assert.ok((await userRPC("connector.approve", { connector_id: connector, request_id: submitted.request_id })).error);
  assert.ok((await pair({ code: first.code, claim_key: key() })).error);
  const replacement = { code: otherCode.code, claim_key: key() };
  const newStatus = (await pair(replacement)).result as proto.ConnectorPairResult;
  assert.notEqual(newStatus.request_id, submitted.request_id);
  assert.ok((await userRPC("connector.approve", { connector_id: connector, request_id: submitted.request_id })).error);
  assert.equal((await userRPC("connector.reject", { connector_id: connector, request_id: newStatus.request_id })).error, undefined);
  assert.equal(((await pair(replacement)).result as proto.ConnectorPairResult).status, "rejected");
  assert.equal((await db.listDeviceKeys(owner)).length, 0);
  assert.equal((await pending()).length, 0);
});

test("async approval rechecks expiry, revocation, and account state even after the device goes offline", options, async t => {
  const { code, pair, pending, userRPC, connector, db, owner } = await setup(t);
  for (const loss of ["expiry", "revoked", "disabled"]) {
    const c = await code(), claim_key = key();
    const accepted = (await pair({ code: c.code, claim_key })).result as proto.ConnectorPairResult;
    assert.equal(accepted.status, "pending");
    if (loss === "expiry") {
      await db.withTransaction(async conn => {
        await conn.query("UPDATE connector_pair_requests SET expires_at = 1 WHERE id = ?", [accepted.request_id]);
        await conn.query("UPDATE pairing_codes SET expires_at = 1 WHERE id = ?", [c.id]);
      });
    } else if (loss === "revoked") {
      assert.equal((await userRPC("pairing.delete", { id: c.id }, owner)).error, undefined);
    } else {
      await db.setUserDisabled(owner, true);
      await db.setUserDisabled(owner, false);
    }
    assert.equal((await pending()).length, 0);
    assert.ok((await userRPC("connector.approve", { connector_id: connector, request_id: accepted.request_id })).error);
    assert.equal(((await pair({ claim_key })).result as proto.ConnectorPairResult).status, loss === "expiry" ? "expired" : "revoked");
    assert.equal(await db.getDeviceKeyByHash(hashDeviceKey(claim_key)), undefined);
  }
});
