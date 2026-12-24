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
    return {ws,frames,send,event,request,ok,authResult};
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
