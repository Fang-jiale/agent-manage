import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { spawn, type ChildProcess } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { WebSocket } from "ws";
import { Db } from "../src/db.ts";
import { signJwt } from "../src/auth.ts";
import { createGatewayServer, loadGatewayConfig } from "../src/gateway.ts";
import * as proto from "../src/protocol.ts";

const url = process.env.AGENT_MANAGE_TEST_DATABASE_URL;
const redis = process.env.AGENT_MANAGE_TEST_REDIS_URL;

async function fixture(t: TestContext, distributed: boolean) {
  const db = new Db(url!);
  await db.init();
  const prefix = randomUUID(), secret = randomUUID(), brand = randomUUID();
  const gateways: Awaited<ReturnType<typeof createGatewayServer>>[] = [];
  const users: string[] = [];
  const sockets = new Set<WebSocket>();
  t.after(async () => {
    await Promise.all([...sockets].map(async ws => {
      if (ws.readyState === WebSocket.CLOSED) return;
      const closed = once(ws,"close");
      ws.terminate();
      await closed;
    }));
    await delay(80);
    for (const {hub,server,bus} of gateways) {
      hub.shutdown();
      await new Promise<void>(r => server.close(() => r()));
      await bus?.stop();
    }
    for (const owner of users) await db.deleteUserCompletely(owner);
    await db.deleteBrand(brand);
    await delay(30);
    await db.close();
  });
  async function launch() {
    const gw = await createGatewayServer({
      ...loadGatewayConfig(), jwtSecret: secret, redisPrefix: prefix, redisURL: distributed ? redis! : "",
      instanceID: randomUUID(), oidcIssuer: "", aamServer: "", s3Endpoint: "",
    }, path.resolve("static/index.html"), db);
    gateways.push(gw);
    gw.server.listen(0,"127.0.0.1");
    await once(gw.server,"listening");
    return "ws://127.0.0.1:" + (gw.server.address() as AddressInfo).port;
  }
  async function user(role: string, auto: boolean) {
    const id = randomUUID();
    await db.createUser({id, name:id, password_hash:"unused", role});
    users.push(id);
    if (auto) await db.withTransaction(async c => {
      await c.query("UPDATE users SET auto_approve_access=1 WHERE id=?", [id]);
    });
    return id;
  }
  const owner = await user("user", true);
  const host = await user("admin", false);
  const host2 = await user("admin", true);
  await db.createBrand({id:brand, name:brand, conn_type:"ws", endpoint:null, launch_cmd:null, description:"", logo_url:null, capabilities:"[]"});
  const base = await launch(), second = distributed ? await launch() : base;
  async function dial(addr: string, auth: object, route="/ws/agent") {
    const ws = new WebSocket(addr+route);
    sockets.add(ws);
    const frames: proto.Message[] = [];
    ws.on("message", b => frames.push(JSON.parse(b.toString())));
    await once(ws,"open");
    const send = (m: proto.Message) => ws.send(JSON.stringify(m));
    async function find(predicate: (m: proto.Message) => boolean) {
      for (let i=0; i<200; i++) {
        const m=frames.find(predicate);
        if (m) return m;
        await delay(15);
      }
      throw Error("Missing frame after "+frames.map(m=>m.method ?? m.error?.code ?? "reply").join(","));
    }
    async function request(method: string, p: object = {}) {
      const id = randomUUID();
      send(proto.newRequest(id,method,p));
      return find(m => m.id===id);
    }
    async function ok<T=unknown>(method: string,p: object={}) {
      const m=await request(method,p);
      assert.equal(m.error,undefined,method+" "+JSON.stringify(m.error));
      return m.result as T;
    }
    const event = (method:string,taskID?:string) => find(m=>m.method===method &&
      (!taskID || (m.params as {task_id?:string}).task_id===taskID));
    const authResult = await ok<proto.AuthResult>("auth",auth);
    return {ws,frames,send,event,request,ok,find,authResult};
  }
  const jwt = (id:string) => signJwt({sub:id,name:id},secret,60000);
  const consoleFor=(id:string)=>dial(base,{token:jwt(id)},"/ws/admin?scope=own");
  const operator=await consoleFor(host), account=await consoleFor(owner);
  const issue = async (agent_id:string, owner_id=owner) => {
    const k=await operator.ok<proto.DeviceKeyCreateResult>("device_key.create",{agent_id,name:agent_id,brand_id:brand,owner_id});
    assert.equal(k.agent_id,agent_id);
    return k;
  };
  const agent=async (id:string,k:proto.DeviceKeyCreateResult,addr=base) => {
    const s=await dial(addr,{key:k.key});
    await s.ok("system.register",{agent_id:id,brand_id:brand,capabilities:[]});
    return s;
  };
  const publish=(id:string)=>operator.ok("directory.set",{kind:"digital",id,employee_id:"E-"+id,display_name:"Role "+id,department:"Operations/"+id});
  return {owner,host,host2,account,operator,brand,jwt,base,second,issue,agent,dial,publish};
}

type Page={entries:{agent_id:string;online:boolean;employee_id?:string}[]};
type Receipt={task_id:string;session_id:string;duplicate:boolean;status:string};
type Device=Awaited<ReturnType<Awaited<ReturnType<typeof fixture>>["agent"]>>;
const unique=()=>randomUUID().slice(0,12);

type ChatDelivery = {
  task_id: string; session_id: string; agent_id: string; type: string; content: string;
  metadata?: {
    sender?: {kind?: string; id?: string; agent_id?: string; employee_id?: string};
    client_message_id?: string; client_task_id?: string;
  };
};

async function onlinePeer(caller: Device, agent_id: string) {
  for (let i = 0; i < 80; i++) {
    const page = await caller.ok<Page>("agent.directory.list", {agent_id});
    if (page.entries.some(a => a.agent_id === agent_id && a.online)) return;
    await delay(20);
  }
  assert.fail("Peer did not register in the gateway directory");
}

function complete(receiver: Device, task: ChatDelivery, text: string) {
  const {agent_id, task_id, session_id} = task;
  receiver.send(proto.newNotification("$/progress", {token: task_id, value: {
    agent_id, task_id, session_id, kind: "end", type: "text", content: proto.textContent(text), done: true,
  }}));
}

function requestID(frame: proto.Message) {
  assert.ok(typeof frame.id === "string" && frame.id.trim(), "negotiated agent.chat needs a non-empty request ID");
  return frame.id;
}

for (const distributed of [false, true]) {
  test("unified_chat_v1 serves humans and peers with separate authenticated senders and receipts" +
    (distributed ? " across two gateways" : ""), {skip: !url || (distributed && !redis)}, async t => {
      const f = await fixture(t, distributed);
      const [a, b, c] = [unique(), unique(), unique()];
      const [ka, kb, kc] = await Promise.all([a, b, c].map(id => f.issue(id, f.host2)));
      const owner = await f.dial(f.base, {token: f.jwt(f.host2)}, "/ws/admin?scope=own");
      const sender = await f.agent(a, ka); // The sending Agent has not opted in.
      const receiver = await f.dial(f.second, {key: kb.key});
      const other = await f.agent(c, kc, f.second);
      const features = ["unified_chat_v1"];
      const registration = await receiver.ok<{protocol_features?: string[]}>("system.register", {protocol_features: features});
      assert.deepEqual(registration.protocol_features, features);
      await onlinePeer(sender, b);

      async function workbench(user: Device, userID: string, shouldReject = false) {
        const {id: session_id} = await user.ok<{id:string}>("session.create", {agent_id: b});
        const task_id = unique(), rpcID = unique(), client_message_id = unique();
        user.send(proto.newRequest(rpcID, "task.create", {
          agent_id: b, task_id, session_id, type: "chat", content: "检查工单",
          metadata: {client_message_id, sender: {kind: "agent", id: a, agent_id: a}},
        }));
        const frame = await receiver.event("agent.chat", task_id);
        const id = requestID(frame);
        const chat = proto.decodeParams<ChatDelivery>(frame);
        assert.equal(chat.agent_id, b);
        assert.equal(chat.session_id, session_id);
        assert.equal(chat.metadata?.client_message_id, client_message_id);
        assert.equal(chat.metadata?.sender?.kind, "human");
        assert.equal(chat.metadata.sender.id, userID);
        assert.equal(chat.metadata.sender.agent_id, undefined);
        if (shouldReject) {
          receiver.send(proto.newErrorResponse(id, -32602, "workbench request rejected"));
          const failure = await user.find(m => m.id === rpcID);
          assert.equal(failure.error?.code, -32602);
        } else {
          receiver.send(proto.newResponse(id, {task_id, status: "accepted"}));
          const ack = await user.find(m => m.id === rpcID);
          assert.deepEqual(ack.result, {task_id, status:"accepted"});
          complete(receiver, chat, "workbench-only reply");
          const done = await user.find(m => m.method === "admin.task.progress" &&
            (m.params as proto.AdminProgressParams).task_id === task_id && !!(m.params as proto.AdminProgressParams).done);
          assert.equal(proto.decodeParams<proto.AdminProgressParams>(done).session_id, session_id);
        }
        return task_id;
      }

      const privateID = await workbench(owner, f.host2);
      assert.equal((await f.account.request("session.create", {agent_id: b})).error?.code, -32004);
      await f.publish(b);
      const humanID = await workbench(f.account, f.owner);
      const rejectedHumanID = await workbench(f.account, f.owner, true);

      async function submitPeer() {
        const client_task_id = unique();
        const ticket = await sender.ok<Receipt>("agent.task.create", {target_agent_id:b, client_task_id, content:"检查工单"});
        assert.equal(ticket.status, "running");
        const frame = await receiver.event("agent.chat", ticket.task_id);
        const id = requestID(frame);
        const chat = proto.decodeParams<ChatDelivery>(frame);
        assert.equal(chat.metadata?.sender?.kind, "agent");
        assert.equal(chat.metadata.sender.id, a);
        assert.equal(chat.metadata.sender.agent_id, a);
        assert.equal(chat.metadata.client_task_id, client_task_id);
        assert.equal(chat.agent_id, b);
        assert.equal(chat.session_id, ticket.session_id);
        return {id, chat, task_id:ticket.task_id};
      }

      const ok = await submitPeer();
      other.send(proto.newErrorResponse(ok.id, -32602, "wrong receiver"));
      await other.ok("agent.directory.list"); // Same target gateway, different registered socket.
      receiver.send(proto.newResponse(ok.id, {task_id:ok.task_id, status:"accepted"}));
      const begin = (await sender.event("agent.task.progress", ok.task_id)).params as Record<string,unknown>;
      assert.equal(begin.kind, "begin");
      assert.equal(begin.type, "accepted");
      assert.equal(begin.status, "running");
      assert.equal(begin.done, false);
      complete(receiver, ok.chat, "peer-only reply");
      const end = (await sender.event("agent.task.result", ok.task_id)).params as {status:string; text:string};
      assert.deepEqual([end.status, end.text], ["completed", "peer-only reply"]);

      const rejected = await submitPeer();
      receiver.send(proto.newErrorResponse(rejected.id, -32602, "peer request rejected"));
      const failed = (await sender.event("agent.task.result", rejected.task_id)).params as {status:string; done:boolean};
      assert.equal(failed.status, "failed");
      assert.equal(failed.done, true);
      complete(receiver, rejected.chat, "stale completion");
      const stored = await sender.ok<{status:string; text:string}>("agent.task.get", {task_id:rejected.task_id});
      assert.equal(stored.status, "failed");
      assert.ok(!stored.text.includes("stale completion"));
      const malformed = await submitPeer();
      complete(receiver, malformed.chat, "premature");
      receiver.send(proto.newResponse(malformed.id, {task_id:ok.task_id, status:"accepted"}));
      const invalid = await sender.event("agent.task.result", malformed.task_id);
      assert.equal((invalid.params as {status:string}).status, "failed");
      assert.equal((invalid.params as {text:string}).text, "");
      assert.ok(!sender.frames.some(m => m.method === "agent.task.progress" &&
        (m.params as {task_id:string}).task_id === malformed.task_id));
      for (const user of [f.account, owner, f.operator]) {
        assert.ok(!JSON.stringify(user.frames).includes(ok.task_id));
        assert.ok(!JSON.stringify(user.frames).includes(rejected.task_id));
      }
      for (const task of [privateID, humanID, rejectedHumanID]) assert.ok(!JSON.stringify(sender.frames).includes(task));
      assert.ok(!JSON.stringify(owner.frames).includes(humanID));
      assert.ok(!JSON.stringify(f.account.frames).includes(privateID));
      assert.ok(!JSON.stringify(other.frames).includes("peer-only reply"));
    });
}

test("unified_chat_v1 isolates simultaneous workbench calls with the same client RPC ID",
  {skip: !url}, async t => {
    const f = await fixture(t, false);
    const b = unique(), c = unique(), rpcID = "request-1";
    const receiver = await f.dial(f.base, {key: (await f.issue(b, f.host2)).key});
    await receiver.ok("system.register", {protocol_features: ["unified_chat_v1"]});
    const other = await f.agent(c, await f.issue(c, f.host2));
    await f.publish(b);

    const calls = await Promise.all([f.account, f.operator].map(async user => {
      const {id: session_id} = await user.ok<{id:string}>("session.create", {agent_id:b});
      const task_id = unique();
      user.send(proto.newRequest(rpcID, "task.create", {
        agent_id:b, session_id, task_id, type:"chat", content:"检查进度",
      }));
      const delivery = await receiver.event("agent.chat", task_id);
      return {user, task_id, id:requestID(delivery), chat:proto.decodeParams<ChatDelivery>(delivery)};
    }));
    assert.notEqual(calls[0].id, calls[1].id);
    other.send(proto.newErrorResponse(calls[0].id, -32602, "wrong socket"));
    await other.ok("agent.directory.list");
    for (const {id, task_id} of [...calls].reverse()) {
      receiver.send(proto.newResponse(id, {task_id, status:"accepted"}));
    }
    for (const {user, task_id, chat} of calls) {
      const ack = await user.find(m => m.id === rpcID);
      assert.deepEqual(ack.result, {task_id, status:"accepted"});
      complete(receiver, chat, "OK");
      await user.event("admin.task.progress", task_id);
      assert.equal(user.frames.filter(m => m.id === rpcID).length, 1);
    }
  });

test("unified_chat_v1 cancellation before acceptance survives late replies and completion",
  {skip: !url}, async t => {
    const f = await fixture(t, false);
    const a = unique(), b = unique();
    const sender = await f.agent(a, await f.issue(a));
    const receiver = await f.dial(f.base, {key:(await f.issue(b)).key});
    await receiver.ok("system.register", {protocol_features:["unified_chat_v1"]});
    const {task_id} = await sender.ok<Receipt>("agent.task.create", {
      target_agent_id:b, client_task_id:unique(), content:"取消测试",
    });
    const frame = await receiver.event("agent.chat", task_id);
    await sender.ok("agent.task.cancel", {task_id});
    await receiver.event("agent.cancel", task_id);
    await sender.event("agent.task.result", task_id);
    receiver.send(proto.newResponse(requestID(frame), {task_id, status:"accepted"}));
    receiver.send(proto.newErrorResponse(requestID(frame), -32602, "late rejection"));
    complete(receiver, proto.decodeParams<ChatDelivery>(frame), "late reply");
    await receiver.ok("agent.directory.list");
    const stored = await sender.ok<{status:string; text:string}>("agent.task.get", {task_id});
    assert.equal(stored.status, "cancelled");
    assert.equal(stored.text, "");
    const events = sender.frames.filter(m => (m.params as {task_id?:string})?.task_id === task_id);
    assert.deepEqual(events.map(m => m.method), ["agent.task.result"]);
  });

test("unified_chat_v1 settles pending workbench cancellation and peer disconnect without waiting for expiry",
  {skip: !url}, async t => {
    const f = await fixture(t, false);
    const a = unique(), b = unique();
    const sender = await f.agent(a, await f.issue(a));
    const receiver = await f.dial(f.base, {key:(await f.issue(b)).key});
    await receiver.ok("system.register", {protocol_features:["unified_chat_v1"]});
    const {id:session_id} = await f.account.ok<{id:string}>("session.create",{agent_id:b});
    const task_id = unique(), rpc = unique();
    f.account.send(proto.newRequest(rpc,"task.create",{agent_id:b,task_id,session_id,type:"chat",content:"check"}));
    const chat = await receiver.event("agent.chat",task_id);
    await f.account.ok("task.cancel", {agent_id:b, task_id, session_id});
    await receiver.event("agent.cancel", task_id);
    const rejected = await f.account.find(m => m.id === rpc);
    assert.equal(rejected.error?.code, proto.ERR_TASK_CANCELLED);
    receiver.send(proto.newResponse(requestID(chat), {task_id, status:"accepted"}));
    const pending = await sender.ok<Receipt>("agent.task.create", {
      target_agent_id:b, client_task_id:unique(), content:"disconnect",
    });
    await receiver.event("agent.chat", pending.task_id);
    receiver.ws.close();
    const failed = await sender.event("agent.task.result", pending.task_id);
    assert.equal((failed.params as {status:string}).status, "failed");
    assert.equal(f.account.frames.filter(m => m.id === rpc).length, 1);
  });

test("unified_chat_v1 negotiation resets on re-registration and preserves the legacy workbench and peer wire shapes",
  {skip: !url}, async t => {
    const f = await fixture(t, false);
    const a = unique(), b = unique();
    const sender = await f.agent(a, await f.issue(a));
    const receiver = await f.dial(f.base, {key:(await f.issue(b)).key});
    await receiver.ok("system.register", {protocol_features:["unified_chat_v1"]});
    const registration = await receiver.ok<{protocol_features?:string[]}>("system.register");
    assert.ok(!registration.protocol_features?.includes("unified_chat_v1"));

    const ticket = await sender.ok<Receipt>("agent.task.create", {target_agent_id:b, client_task_id:unique(), content:"legacy"});
    const frame = await receiver.event("agent.chat", ticket.task_id);
    assert.equal(frame.id, undefined);
    const chat = proto.decodeParams<ChatDelivery>(frame);
    assert.equal(chat.metadata?.sender?.agent_id, a);
    complete(receiver, chat, "legacy done");
    await sender.event("agent.task.result", ticket.task_id);

    const {id:session_id} = await f.account.ok<{id:string}>("session.create",{agent_id:b});
    const task_id=unique(), id=unique();
    f.account.send(proto.newRequest(id,"task.create",{agent_id:b,task_id,session_id,type:"chat",content:"legacy chat"}));
    const human = await receiver.event("agent.chat",task_id);
    const request = proto.decodeParams<ChatDelivery>(human);
    assert.equal(request.metadata?.sender, undefined);
    receiver.send(proto.newResponse(requestID(human),{task_id,status:"accepted"}));
    assert.ok((await f.account.find(m => m.id===id)).result);
    complete(receiver,request,"legacy human reply");
    await f.account.event("admin.task.progress",task_id);
  });

test("only a dedicated credential discovers its own profile; empty registration and explicit legacy registration agree",
  {skip:!url}, async t=>{
    const f=await fixture(t,false);
    const agent_id=unique();
    const name="岗位品牌-"+unique();
    const capabilities=[{type:"chat",name:"值班"}];
    await f.operator.ok("brand.update",{id:f.brand,name,conn_type:"ws",capabilities,
      endpoint:"ws://localhost:9002",launch_cmd:"internal-command"});
    const k=await f.account.ok<proto.DeviceKeyCreateResult>("device_key.create",{name:"local nickname",agent_id,brand_id:f.brand});
    assert.equal(k.brand_id,f.brand);
    assert.equal(k.brand_name,name);
    const entry=(await f.account.ok<proto.DeviceKeyListResult>("device_key.list")).keys.find(i=>i.id===k.id);
    assert.equal(entry?.brand_id,f.brand);
    assert.equal(entry?.brand_name,name);
    assert.equal(entry?.agent_id,agent_id);
    assert.ok(!JSON.stringify(entry).includes(k.key));
    const a=await f.dial(f.base,{key:k.key});
    assert.deepEqual(a.authResult,{status:"ok",agent_id,name,brand_id:f.brand,brand_name:name,
      capabilities,approval_status:"approved"});
    assert.equal((await a.request("agent.directory.list")).error?.code,-32004);
    assert.equal((await a.request("brand.list")).error?.code,-32004);
    const r=await a.ok<proto.RegisterResult>("system.register",{});
    assert.equal(r.status,"ok");
    await a.ok("agent.directory.list");
    assert.equal((await a.request("brand.list")).error?.code,-32004);
    const wrong=await f.dial(f.base,{key:k.key});
    assert.equal((await wrong.request("system.register",{brand_id:randomUUID()})).error?.code,-32004);
    const forged=await f.dial(f.base,{key:k.key});
    assert.equal((await forged.request("system.register",{agent_id:""})).error?.code,-32004);
    await a.ok("agent.directory.list"); // a rejected attempt cannot displace the live socket.
    const explicit=await f.agent(agent_id,k);
    await explicit.ok("agent.directory.list");
    const generic=await f.account.ok<proto.DeviceKeyCreateResult>("device_key.create",{name:"legacy"});
    const ordinary=await f.dial(f.base,{key:generic.key});
    assert.deepEqual(ordinary.authResult,{status:"ok"});
    assert.deepEqual(f.account.authResult,{status:"ok"});
    assert.equal((await ordinary.request("system.register",{})).error?.code,-32602);
  });

test("registration rechecks revocation and disabled brands even after successful profile discovery",
  {skip:!url}, async t=>{
    const f=await fixture(t,false);
    const a=await f.issue(unique());
    const b=await f.issue(unique());
    const authorized=await f.dial(f.base,{key:a.key});
    const waiting=await f.dial(f.base,{key:b.key});
    await f.account.ok("device_key.revoke",{id:a.id});
    assert.equal((await authorized.request("system.register",{})).error?.code,-32004);
    await f.operator.ok("brand.update",{id:f.brand,name:f.brand,conn_type:"ws",disabled:true});
    assert.equal((await waiting.request("system.register",{})).error?.code,-32004);
    await assert.rejects(f.dial(f.base,{key:b.key}),/invalid credentials/);
  });

test("only a registered scoped key may act, approval and both sides' publication are enforced", { skip:!url },async t=>{
  const f=await fixture(t,false);
  const [x,y]=[unique(),unique()];
  const [kx,ky]=await Promise.all([f.issue(x,f.host),f.issue(y,f.host2)]);
  assert.equal(kx.approval_status,"pending");
  assert.equal(ky.approval_status,"approved");
  const raw=await f.dial(f.base,{key:kx.key});
  assert.ok("approval_status" in raw.authResult && raw.authResult.approval_status === "pending");
  assert.equal((await raw.request("agent.directory.list")).error?.code,-32004);
  assert.equal((await raw.request("connector.hello",{connector_id:x})).error?.code,-32004);
  assert.equal((await raw.request("system.register",{agent_id:y,brand_id:f.brand})).error?.code,-32004);
  const jwt=await f.dial(f.base,{token:f.jwt(f.host)});
  assert.equal((await jwt.request("system.register",{agent_id:x,brand_id:f.brand})).error?.code,-32004);
  const a=await f.agent(x,kx), b=await f.agent(y,ky);
  assert.equal((await a.request("agent.directory.list")).error?.code,-32004);
  await f.operator.ok("agent.approve",{agent_id:x});
  await f.publish(y);
  const send={target_agent_id:y,text:"check",client_message_id:"a1"};
  assert.equal((await a.request("agent.message.send",send)).error?.code,-32004);
  assert.deepEqual((await b.ok<Page>("agent.directory.list")).entries,[]);
  await f.publish(x);
  const page=await a.ok<Page>("agent.directory.list",{employee_id:"E-"+y});
  assert.equal(page.entries[0].agent_id,y);
  assert.equal(/owner_id|identity|hostname|device_key/.test(JSON.stringify(page)),false);
  assert.equal((await a.request("agent.message.send",{...send,sender_agent_id:y})).error?.code,-32602);
  await a.ok("agent.message.send",send);
  const arrival=(await b.event("agent.message.received")).params as {message:{sender_agent_id:string}};
  assert.equal(arrival.message.sender_agent_id,x);
  await f.operator.ok("directory.remove",{kind:"digital",id:x});
  assert.equal((await b.request("agent.message.history",{peer_agent_id:x})).error?.code,-32004);
  assert.equal((await b.request("agent.task.create",{target_agent_id:x,content:"no",client_task_id:"no"})).error?.code,-32004);
  const closed=once(a.ws,"close");
  await f.operator.ok("device_key.revoke",{id:kx.id});
  assert.equal((await closed)[0],4001);
});

for (const distributed of [false,true]) {
  test("A contacts B/C and B calls D using only device keys, without a user or group" + (distributed ? " across two gateways":""),{
    skip:!url || (distributed && !redis),
  },async t=>{
    const f=await fixture(t,distributed);
    const [a,b,c,d]=[unique(),unique(),unique(),unique()];
    const [ka,kb,kc,kd]=await Promise.all([a,b,c,d].map(id=>f.issue(id)));
    const A=await f.agent(a,ka), B=await f.agent(b,kb,f.second), C=await f.agent(c,kc), D=await f.agent(d,kd);
    const rpc="agent.task.create", corr="INC-42";
    const make=(target_agent_id:string)=>({target_agent_id,content:"diagnose",client_task_id:corr+"-"+target_agent_id,correlation_id:corr});
    const assertOnline=async()=>{
      for(let i=0;i<80;i++){
        if((await A.ok<Page>("agent.directory.list")).entries.filter(x=>x.online).length===3)return;
        await delay(20);
      }
      assert.fail("directory registration timeout");
    };
    await assertOnline();
    const [ab,ac]=await Promise.all([A.ok<Receipt>(rpc,make(b)),A.ok<Receipt>(rpc,make(c))]);
    assert.equal((await A.ok<Receipt>(rpc,make(b))).duplicate,true);
    assert.equal((await A.request(rpc,{...make(b),content:"changed"})).error?.code,-32602);
    const input=(await B.event("agent.chat",ab.task_id)).params as {metadata:{sender:{kind:string;agent_id:string};correlation_id:string}};
    assert.equal(input.metadata.sender.kind,"agent");
    assert.equal(input.metadata.sender.agent_id,a);
    assert.equal(input.metadata.correlation_id,corr);
    assert.equal((await C.request("agent.task.get",{task_id:ab.task_id})).error?.code,-32004);
    await C.event("agent.chat",ac.task_id);
    const bd=await B.ok<Receipt>(rpc,make(d));
    await D.event("agent.chat",bd.task_id);
    const reply=(dev: Device,id:string,r:Receipt,text:string,done=true)=>dev.send(proto.newNotification("$/progress",{
      token:r.task_id,value:{kind:done?"end":"report",agent_id:id,task_id:r.task_id,session_id:r.session_id,
        type:"text",content:proto.textContent(text),done}
    }));
    reply(C,c,ab,"forged");
    reply(D,d,bd,"checked");
    await B.event("agent.task.result",bd.task_id);
    reply(B,b,ab,"progress",false);
    reply(B,b,ab,"complete");
    reply(C,c,ac,"changed");
    await A.event("agent.task.progress",ab.task_id);
    const done=await A.event("agent.task.result",ab.task_id);
    assert.equal((done.params as {text:string}).text,"progresscomplete");
    await A.event("agent.task.result",ac.task_id);
    assert.equal(B.frames.filter(m=>m.method==="agent.chat").length,1);
    assert.ok(!JSON.stringify(f.account.frames).includes(ab.task_id));
    assert.equal((await f.account.ok<{tasks:unknown[]}>("task.list")).tasks.length,0);
    assert.equal((await f.account.ok<{sessions:unknown[]}>("session.list")).sessions.length,0);
    const stopped=once(A.ws,"close");A.ws.close();await stopped;
    await delay(100);
    const m={target_agent_id:a,client_message_id:"after",text:"offline"};
    await B.ok("agent.message.send",m);
    const newKey=await f.issue(a);
    const again=await f.agent(a,newKey);
    const hist=await again.ok<{messages:{text:string}[]}>("agent.message.history",{peer_agent_id:b});
    assert.deepEqual(hist.messages.map(r=>r.text),["offline"]);
    const recovered=await again.ok<{text:string}>("agent.task.get",{client_task_id:make(b).client_task_id});
    assert.equal(recovered.text,"progresscomplete");
    assert.equal((await B.ok<{duplicate:boolean}>("agent.message.send",m)).duplicate,true);
    assert.equal((await again.ok<{total_unread:number}>("agent.message.list")).total_unread,1);
    await again.ok("agent.message.read",{peer_agent_id:b,through_id:(await again.ok<{conversations:{last_message_id:string}[]}>("agent.message.list")).conversations[0].last_message_id});
  });
}

test("four standalone example processes use scoped keys and can recover an inspection without dispatching it twice",
  { skip:!url, timeout:30000 }, async t => {
    const children = new Set<ChildProcess>();
    const f = await fixture(t,false);
    const names = [unique(),unique(),unique(),unique()];
    const [a,b,c,d] = names;
    const keys = new Map(await Promise.all(names.map(async id => [id, (await f.issue(id)).key] as const)));
    const launch = (id:string, options: Record<string,string>={}) => {
      const child = spawn(process.execPath, ["examples/native-employee.mjs"], {
        env: {YWM_GATEWAY:f.base+"/ws/agent", YWM_DEVICE_KEY:keys.get(id)!, ...options},
        stdio: ["ignore","pipe","pipe"],
      });
      children.add(child);
      let output = "";
      child.stdout.on("data",b=>{output+=b.toString()});
      child.stderr.on("data",b=>{output+=b.toString()});
      const status = once(child,"exit").then(([code])=>{children.delete(child);return code});
      return {output:()=>output,status};
    };
    try {
      const workers = [launch(d),launch(c),launch(b,{YWM_HELPER:d})];
      for (let i=0;i<120 && !workers.every(w=>w.output().includes("已注册"));i++) await delay(40);
      for (const w of workers) assert.match(w.output(),/已注册/);
      const run = () => launch(a,{YWM_TARGETS:[b,c].join(","),YWM_CASE_ID:"INC-42"});
      const first = run();
      assert.equal(await first.status,0,first.output());
      assert.match(first.output(),/辅助检查已完成/);
      assert.ok(first.output().includes(c+" 已就绪"));
      assert.ok(workers[2].output().includes(d+" 已就绪"));
      const retry = run();
      assert.equal(await retry.status,0,retry.output());
      assert.equal((retry.output().match(/agent\.task\.get/g) ?? []).length,2);
      assert.ok(![...keys.values()].some(k=>first.output().includes(k)));
    } finally {
      await Promise.all([...children].map(async child => {
        const exited = once(child,"exit");
        child.kill();
        await exited;
      }));
    }
  });

test("the same native employee handles workbench chat (owner and published) and peer notifications independently",
  {skip: !url, timeout: 20000}, async t => {
    const f = await fixture(t, false);
    const id = unique(), peerID = unique();
    const receiver = await f.issue(id, f.host2);
    const peer = await f.agent(peerID, await f.issue(peerID, f.host2));
    const owner = await f.dial(f.base, {token: f.jwt(f.host2)}, "/ws/admin?scope=own");
    const child = spawn(process.execPath, ["examples/native-employee.mjs"], {
      env: {YWM_GATEWAY: f.base + "/ws/agent", YWM_DEVICE_KEY: receiver.key, YWM_HELPER: "offline-helper"},
      stdio: ["ignore", "pipe", "pipe"]
    });
    let output = "";
    child.stdout.on("data", b => { output += b.toString(); });
    child.stderr.on("data", b => { output += b.toString(); });
    try {
      for (let i = 0; i < 100 && !output.includes("已注册"); i++) await delay(30);
      assert.match(output, /已注册/);
      async function chat(user: Device, content: string) {
        const {id: session_id} = await user.ok<{id: string}>("session.create", {agent_id: id, title: "Web"});
        const task_id = unique();
        const accepted = await user.ok("task.create", {
          agent_id: id, task_id, session_id, type: "chat", content,
          metadata: {client_message_id: unique(), sender: {kind: "agent", agent_id: peerID}}
        });
        assert.deepEqual(accepted, {status: "accepted", task_id});
        const end = await user.event("admin.task.progress", task_id);
        assert.equal((end.params as proto.AdminProgressParams).session_id, session_id);
        for (let i = 0; i < 100; i++) {
          const history = await user.ok<proto.MessageListResult>("message.list", {session_id});
          const reply = history.messages.find(m => m.role === "assistant" && m.task_id === task_id);
          if (reply) {
            assert.equal((reply.content as {status:string}).status, "completed");
            assert.ok(JSON.stringify(reply.content).includes("已收到工作台消息"));
            return task_id;
          }
          await delay(25);
        }
        assert.fail("No persisted workbench reply");
      }
      await chat(owner, "你好");
      await f.publish(id);
      const [webTask, ticket] = await Promise.all([
        chat(f.account, "请确认岗位就绪状态（演示）"),
        peer.ok<Receipt>("agent.task.create", {target_agent_id: id, client_task_id: unique(), content: "peer check"})
      ]);
      const result = (await peer.event("agent.task.result", ticket.task_id)).params as {status:string;text:string};
      assert.equal(result.status, "completed");
      assert.equal(result.text, id + " 已就绪");
      assert.ok(!JSON.stringify(peer.frames).includes(webTask));
      assert.ok(!JSON.stringify(f.account.frames).includes(ticket.task_id));
      assert.ok(!output.includes("请确认岗位就绪状态"));
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        const exit = once(child, "exit");
        child.kill();
        await exit;
      }
    }
  });
