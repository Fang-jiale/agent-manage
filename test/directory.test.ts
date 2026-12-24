import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Db, type DirectoryEntry } from "../src/db.ts";
import { handleDirectoryList, handleDirectoryRemove, handleDirectorySet } from "../src/gateway/directory.ts";
import type { Hub } from "../src/gateway/hub.ts";
import type { UserConn } from "../src/gateway/types.ts";
import * as proto from "../src/protocol.ts";

async function directory(t: TestContext) {
  const db = new Db(process.env.AGENT_MANAGE_TEST_DATABASE_URL!);
  await db.init();
  const key = randomUUID().slice(0, 8);
  const admin = "org-admin-" + key, user = "org-user-" + key, idp = "org-sso-" + key;
  const official = "SSO-" + key, digital = "org-bot-" + key, personal = "org-private-" + key;
  let changes = 0;
  const live = new Map<string, Record<string, unknown>>();
  t.after(async () => {
    for (const id of [admin, user, idp]) await db.deleteUserCompletely(id);
    await db.close();
  });
  await db.createUser({ id: admin, name: admin, password_hash: "unused", role: "admin" });
  await db.createUser({ id: user, name: user, password_hash: "unused" });
  await db.createUser({ id: idp, name: idp, password_hash: "unused", employee_id: official, display_name: "统一认证人员" });
  const addAgent = async (id: string, owner_id: string) => db.upsertAgent({
    id, owner_id, name: "内网实例 " + id, status: "online", last_ip: "192.0.2.1",
    capabilities: '[{"name":"internal-only"}]', platform: '{"hostname":"private-host"}',
  });
  await addAgent(digital, admin);
  await addAgent(personal, user);
  const hub = { notifyDirectoryChanged: () => { changes++; }, agentList: async () => [...live.values()] } as unknown as Hub;
  async function rpc(actor: string, method: "list" | "set" | "remove", params: object = {}) {
    const frames: proto.Message[] = [];
    const ws = { readyState: 1, bufferedAmount: 0, send: (raw: string) => frames.push(JSON.parse(raw)) };
    // Deliberately claim admin here: the server must recheck the actual account.
    const conn = { userID: actor, isAdmin: true, ws } as unknown as UserConn;
    await ({ list: handleDirectoryList, set: handleDirectorySet, remove: handleDirectoryRemove }[method])(
      hub, conn, proto.newRequest("request", "directory." + method, params), db);
    assert.equal(frames.length, 1);
    return frames[0] as { result?: { entries: DirectoryEntry[]; candidates?: { id: string; name: string }[]; status: string }; error?: { code: number; message: string } };
  }
  const profile: DirectoryEntry = {
    kind: "digital", id: digital, employee_id: "D-" + key, display_name: "值班助手", department: "技术中心/运行部", position: "值班",
  };
  return { db, admin, user, idp, official, digital, personal, profile, rpc, addAgent, live, changes: () => changes };
}

const options = { skip: process.env.AGENT_MANAGE_TEST_DATABASE_URL ? false : "requires a test MySQL database" };

test("directory provisions stable human identities, protects SSO and shares one employee ID namespace", options, async t => {
  const { db, user, idp, official, rpc, admin, profile } = await directory(t);
  const initial = await db.directoryUser(user);
  assert.match(initial!.employee_id, /^U-[A-F0-9]{12}$/);
  await db.init();
  assert.deepEqual(await db.directoryUser(user), initial);
  const sso = await db.directoryUser(idp);
  assert.equal(sso?.employee_id, official);
  assert.equal(sso?.display_name, "统一认证人员");
  assert.equal(sso?.employee_id_locked, true);
  const human = { kind: "human", id: user, display_name: "许工", employee_id: "R-" + profile.employee_id,
    department: "技术中心 / 开发部", position: "开发" };
  assert.equal((await rpc(admin, "set", human)).result?.status, "ok");
  assert.equal((await db.directoryUser(user))?.department, "技术中心/开发部");
  assert.equal(await db.getUserByEmployeeID(human.employee_id), undefined, "manual directory IDs never become login bindings");
  assert.match((await rpc(admin, "set", { ...human, id: idp })).error!.message, /统一认证工号/);
  assert.equal((await db.getUserByEmployeeID(official))?.id, idp);
  for (const employee_id of [official, human.employee_id.toLowerCase()]) {
    assert.match((await rpc(admin, "set", { ...profile, employee_id })).error!.message, /已被使用/);
  }
  assert.equal((await rpc(admin, "set", profile)).result?.status, "ok");
  assert.match((await rpc(admin, "set", { ...human, employee_id: profile.employee_id })).error!.message, /已被使用/);
  assert.equal((await db.directoryUser(user))?.employee_id, human.employee_id);
  assert.equal((await db.getDigitalEmployee(profile.id))?.employee_id, profile.employee_id);
  assert.equal(await db.getUserByEmployeeID(profile.employee_id), undefined);
  assert.equal(await db.getUserById(profile.id), undefined);
});

test("directory refuses private or pending agents and publishes only a minimal, revocable public profile", options, async t => {
  const { admin, user, rpc, db, profile, digital, personal, live, changes } = await directory(t);
  const before = await rpc(user, "list");
  assert.ok(before.result?.entries.some(row => row.id === user && row.kind === "human"));
  assert.ok(before.result?.entries.every(row => row.id !== personal && row.id !== digital));
  assert.equal((await rpc(user, "list", { include_candidates: true })).error?.code, proto.ERR_UNAUTHORIZED);
  assert.equal((await rpc(user, "set", profile)).error?.code, proto.ERR_UNAUTHORIZED);
  assert.ok((await rpc(admin, "set", { ...profile, id: personal })).error);
  for (const approval of ["pending", "rejected"] as const) {
    await db.setAgentApproval(digital, approval);
    assert.ok((await rpc(admin, "set", profile)).error);
    assert.equal((await rpc(admin, "list", { include_candidates: true })).result?.candidates?.some(row => row.id === digital), false);
  }
  await db.setAgentApproval(digital, "approved");
  const candidates = (await rpc(admin, "list", { include_candidates: true })).result?.candidates!;
  assert.ok(candidates.some(a => a.id === digital) && !candidates.some(a => a.id === personal));
  assert.equal(changes(), 0);
  assert.equal((await rpc(admin, "set", profile)).result?.status, "ok");
  live.set(digital, { id: digital, owner_id: admin, approval_status: "approved", status: "online", last_ip: "private" });
  const publicProfile = async () => (await rpc(user, "list")).result?.entries.find(x => x.id === digital);
  assert.deepEqual(await publicProfile(), { ...profile, online: true });
  live.get(digital)!.owner_id = user;
  assert.deepEqual(await publicProfile(), { ...profile, online: false });
  assert.equal((await rpc(user, "remove", { kind: "digital", id: digital })).error?.code, proto.ERR_UNAUTHORIZED);
  assert.equal((await rpc(admin, "remove", { kind: "digital", id: digital })).result?.status, "ok");
  assert.equal(await publicProfile(), undefined);
  assert.equal(changes(), 2);
  assert.equal((await db.getAgentRow(digital))?.owner_id, admin);
});

test("directory publication never revives after an account, approval, owner or agent lifetime changes", options, async t => {
  const { admin, user, rpc, db, profile, digital, addAgent } = await directory(t);
  async function publish() { assert.equal((await rpc(admin, "set", profile)).result?.status, "ok"); }
  await publish();
  await db.setAgentApproval(digital, "rejected");
  await db.setAgentApproval(digital, "approved");
  assert.equal(await db.getDigitalEmployee(digital), undefined);
  await publish();
  await db.reassignAgent(digital, user);
  await db.reassignAgent(digital, admin);
  assert.equal(await db.getDigitalEmployee(digital), undefined);
  await publish();
  await db.unassignAgent(digital);
  await addAgent(digital, admin);
  assert.equal(await db.getDigitalEmployee(digital), undefined);
  await publish();
  await db.setUserDisabled(admin, true);
  assert.equal(await db.directoryUser(admin), undefined);
  assert.equal((await rpc(admin, "list")).error?.code, proto.ERR_UNAUTHORIZED);
  await db.setUserDisabled(admin, false);
  assert.equal(await db.getDigitalEmployee(digital), undefined);
  await publish();
  await db.setUserRole(admin, "user");
  await db.setUserRole(admin, "admin");
  assert.equal(await db.getDigitalEmployee(digital), undefined);
  await publish();
  await db.deleteUserCompletely(admin);
  assert.equal(await db.getDigitalEmployee(digital), undefined);
  assert.equal(await db.directoryUser(admin), undefined);
});

test("directory rejects spoofed fields and invalid department paths without changing stored ownership", options, async t => {
  const { db, rpc, admin, user, profile, changes } = await directory(t);
  for (const change of [
    { owner_id: user }, { id: "private" }, { employee_id: "D 1" }, { display_name: " " }, { kind: "robot" },
    { department: "A/ /B" }, { department: "a/b/c/d/e/f/g/h/i" }, { department: "../x" },
    { department: { level: 1 } }, { position: "x".repeat(65) }, { display_name: "abc\nxyz" },
  ]) assert.equal((await rpc(admin, "set", { ...profile, ...change })).error?.code, proto.ERR_INVALID_PARAMS);
  assert.equal((await rpc(admin, "remove", { kind: "human", id: user })).error?.code, proto.ERR_INVALID_PARAMS);
  assert.equal((await rpc(user, "list", { owner_id: admin })).error?.code, proto.ERR_INVALID_PARAMS);
  assert.equal(await db.getDigitalEmployee(profile.id), undefined);
  assert.equal(changes(), 0);
});
