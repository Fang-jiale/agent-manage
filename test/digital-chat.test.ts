import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { WebSocket } from "ws";
import { Db } from "../src/db.ts";
import { signJwt } from "../src/auth.ts";
import { createGatewayServer, loadGatewayConfig } from "../src/gateway.ts";
import * as rpc from "../src/protocol.ts";

// Keep all observed frames: a late notification received while waiting for an
// RPC response must still count as a disclosure to the wrong browser.
async function connect(url: string) {
  const ws = new WebSocket(url);
  const frames: rpc.Message[] = [];
  ws.on("message", bytes => { frames.push(JSON.parse(bytes.toString())); });
  await once(ws, "open");
  function send(msg: rpc.Message) { ws.send(JSON.stringify(msg)); }
  function next(match: (frame: rpc.Message) => boolean, label: string) {
    return new Promise<rpc.Message>((resolve, reject) => {
      const timer = setTimeout(() => { ws.off("message", check); reject(Error("timeout waiting for " + label)); }, 5000);
      function check() {
        const frame = frames.find(match);
        if (!frame) return;
        ws.off("message", check); clearTimeout(timer); resolve(frame);
      }
      ws.on("message", check); check();
    });
  }
  function request(method: string, params: object = {}) {
    const id = randomUUID();
    send(rpc.newRequest(id, method, params));
    return next(frame => frame.id === id, method);
  }
  async function result<T>(method: string, params: object = {}) {
    const response = await request(method, params);
    assert.equal(response.error, undefined, method + ": " + JSON.stringify(response.error));
    return response.result as T;
  }
  const event = (method: string, taskID: string, type?: string) => next(frame => {
    const p = frame.params as { task_id?: string; type?: string } | undefined;
    return frame.method === method && p?.task_id === taskID && (!type || type === p.type);
  }, method);
  return { ws, send, request, result, frames, event };
}

test("a published employee is discoverable by everyone but each caller owns a private transcript, progress and decisions", {
  skip: process.env.AGENT_MANAGE_TEST_DATABASE_URL ? false : "requires an isolated MySQL database",
}, async t => {
  const db = new Db(process.env.AGENT_MANAGE_TEST_DATABASE_URL!);
  await db.init();
  const suffix = randomUUID(), hostID = "host-" + suffix, aliceID = "alice-" + suffix, bobID = "bob-" + suffix;
  const agentID = "digital-" + suffix, connectorID = "org-connector-" + suffix, brandID = randomUUID();
  for (const id of [hostID, aliceID, bobID]) await db.createUser({ id, name: id, role: id === hostID ? "admin" : "user", password_hash: "unused" });
  await db.createBrand({ id: brandID, name: "brand-" + suffix, conn_type: "stdio", capabilities: "[]", launch_cmd: "private-command",
    description: "", endpoint: null, logo_url: null });
  await db.assignAgent({ id: agentID, owner_id: hostID, name: "private-instance", connector_id: connectorID, brand_id: brandID });
  const jwtSecret = randomUUID();
  const { server, wss } = await createGatewayServer({ ...loadGatewayConfig(), jwtSecret, redisURL: "",
    oidcIssuer: "", aamServer: "", s3Endpoint: "" }, path.resolve("static/index.html"), db);
  t.after(async () => {
    for (const socket of wss.clients) socket.terminate();
    await new Promise<void>(resolve => server.close(() => resolve()));
    for (const id of [hostID, aliceID, bobID]) await db.deleteUserCompletely(id);
    await db.deleteBrand(brandID); await db.close();
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const base = "ws://127.0.0.1:" + (server.address() as AddressInfo).port;
  const token = (id: string) => signJwt({ sub: id, name: id }, jwtSecret, 60_000);
  const browser = (id: string) => connect(base + "/ws/admin?scope=own&token=" + token(id));
  const [agent, host, alice, bob] = await Promise.all([
    connect(base + "/ws/agent?token=" + token(hostID)), browser(hostID), browser(aliceID), browser(bobID),
  ]);
  await agent.result("connector.hello", { connector_id: connectorID });
  await agent.result("system.register", { agent_id: agentID, brand_id: brandID, capabilities: [],
    platform: { os: "linux", arch: "x64", hostname: "host-private-pc" } });
  const list = async (actor: typeof alice) => (await actor.result<{ entries: { id: string; kind: string; online?: boolean }[] }>("directory.list"))
    .entries.find(entry => entry.kind === "digital" && entry.id === agentID);
  assert.equal(await list(alice), undefined);
  assert.equal((await alice.request("session.create", { agent_id: agentID })).error?.code, rpc.ERR_UNAUTHORIZED);
  const profile = { kind: "digital", id: agentID, employee_id: "D-" + suffix, display_name: "值班助手", department: "技术中心/值班室", position: "值班" };
  await host.result("directory.set", profile);
  for (const actor of [host, alice, bob]) assert.deepEqual(await list(actor), { ...profile, online: true });
  const session = async (actor: typeof alice) => (await actor.result<{ id: string }>("session.create", { agent_id: agentID })).id;
  const [aliceSession, bobSession, hostSession] = await Promise.all([session(alice), session(bob), session(host)]);
  assert.equal(new Set([aliceSession, bobSession, hostSession]).size, 3);
  assert.ok((await alice.request("session.create", { agent_id: agentID, workdir: "/other" })).error);
  assert.ok((await bob.request("session.create", { agent_id: agentID, id: aliceSession })).error);
  assert.ok((await bob.request("session.set_workdir", { id: bobSession, workdir: "/other" })).error);
  assert.ok((await host.request("session.create", { agent_id: agentID, workdir: "/private" })).error);
  assert.ok((await host.request("session.set_workdir", { id: hostSession, workdir: "/private" })).error);
  agent.send(rpc.newNotification(rpc.METHOD_CAPABILITIES_UPDATED, {
    agent_id: agentID, session_id: aliceSession, capabilities: [{ type: "command", name: "Alice private command" }],
  }));

  const taskID = randomUUID();
  const common = { task_id: taskID, session_id: aliceSession, agent_id: agentID, type: "chat", content: "Alice private message" };
  for (const bad of [{ context_id: "other" }, { metadata: { command: "test" } }, { metadata: { workdir: "/other" } },
    { session_id: bobSession }, { type: "command" }, { session_id: undefined }]) {
    assert.ok((await alice.request("task.create", { ...common, ...bad })).error);
  }
  assert.ok(!agent.frames.some(frame => frame.method === "agent.chat"), "invalid cross-owner commands never reach the service");
  async function dispatch(actor: typeof alice, id: string, params: typeof common) {
    const created = actor.result("task.create", { ...params, metadata: { sender: { id: "spoofed" } } });
    const message = await agent.event("agent.chat", params.task_id);
    const request = rpc.decodeParams<rpc.AgentChatParams>(message);
    assert.equal(request.session_id, params.session_id);
    assert.equal(request.content, params.content);
    const person = (await db.directoryUser(id))!;
    assert.deepEqual(request.metadata?.sender, { id, employee_id: person.employee_id, display_name: person.display_name });
    agent.send(rpc.newResponse(message.id!, { status: "accepted", task_id: params.task_id }));
    await created;
  }
  await dispatch(alice, aliceID, common);
  const bobTask = randomUUID(), hostTask = randomUUID();
  await dispatch(bob, bobID, { ...common, task_id: bobTask, session_id: bobSession, content: "Bob private message" });
  await dispatch(host, hostID, { ...common, task_id: hostTask, session_id: hostSession, content: "Host private message" });
  const confirmID = randomUUID();
  agent.send(rpc.newNotification("$/progress", { token: taskID, value: { kind: rpc.PROGRESS_KIND_REPORT,
    type: "confirm_required", task_id: taskID, agent_id: agentID, confirm_id: confirmID, content: rpc.textContent("Alice private confirmation") } }));
  const confirm = await alice.event("admin.task.progress", taskID, "confirm_required");
  assert.equal(rpc.decodeParams<rpc.AdminProgressParams>(confirm).confirm_id, confirmID);
  const response = { task_id: taskID, session_id: aliceSession, agent_id: agentID, confirm_id: confirmID, response: { decision: "allow" } };
  for (const actor of [bob, host]) {
    assert.ok((await actor.request("message.list", { session_id: aliceSession })).error);
    assert.equal((await actor.request("task.respond", response)).error?.code, rpc.ERR_UNAUTHORIZED);
    assert.equal((await actor.request("task.cancel", { task_id: taskID, agent_id: agentID })).error?.code, rpc.ERR_UNAUTHORIZED);
    const summary = await actor.result<rpc.TaskListResult>("task.list");
    assert.equal(summary.tasks.length, 1);
    assert.equal(summary.tasks[0].task_id, actor === bob ? bobTask : hostTask);
    assert.ok(!JSON.stringify(actor.frames).includes(confirmID));
  }
  assert.ok(!agent.frames.some(frame => frame.method === "agent.cancel" || frame.method === "agent.respond"));
  const answered = alice.result("task.respond", response);
  const forwarded = await agent.event("agent.respond", taskID);
  assert.equal(rpc.decodeParams<rpc.AgentRespondParams>(forwarded).confirm_id, confirmID);
  agent.send(rpc.newResponse(forwarded.id!, { status: "accepted" }));
  await answered;
  for (const [id, actor, text] of [[taskID, alice, "Alice private reply"], [bobTask, bob, "Bob private reply"],
    [hostTask, host, "Host private reply"]] as const) {
    agent.send(rpc.newNotification("$/progress", { token: id, value: { kind: rpc.PROGRESS_KIND_END,
      type: "text", agent_id: agentID, task_id: id, content: rpc.textContent(text), done: true } }));
    await actor.event("admin.task.progress", id, "text");
  }
  await host.result("directory.remove", { kind: "digital", id: agentID });
  assert.equal(await list(alice), undefined);
  assert.equal((await alice.request("task.create", { ...common, task_id: randomUUID() })).error?.code, rpc.ERR_UNAUTHORIZED);
  assert.equal((await alice.request("session.create", { agent_id: agentID })).error?.code, rpc.ERR_UNAUTHORIZED);
  for (const [actor, sessionID, ownName, others] of [[alice, aliceSession, "Alice", ["Bob", "Host"]],
    [bob, bobSession, "Bob", ["Alice", "Host"]], [host, hostSession, "Host", ["Alice", "Bob"]]] as const) {
    const history = await actor.result<rpc.MessageListResult>("message.list", { session_id: sessionID });
    assert.equal(history.messages.length, 2);
    assert.equal(history.active_tasks.length, 0);
    assert.ok(JSON.stringify(history.messages).includes(ownName + " private reply"));
    for (const name of others) assert.ok(!JSON.stringify(actor.frames).includes(name + " private"),
      "a caller's stream and confirmations never reach the host's browser or another caller");
  }
});
