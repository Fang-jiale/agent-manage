// Native Agent identities are scoped device credentials on existing instances.
// The public agent_id is a route. The private endpoint UUID owns the inbox.
import { randomUUID } from "node:crypto";
import type { Db, DbAgent, DbAgentBrand } from "../db.ts";
import * as proto from "../protocol.ts";
import type { Hub } from "./hub.ts";
import type { AgentConn } from "./types.ts";
import { chatRequestID } from "./chat-receipts.ts";

export class PeerError extends Error {
  code: number;
  constructor(message: string, code: number = proto.ERR_INVALID_PARAMS) {
    super(message);
    this.code = code;
  }
}
export interface Peer {
  identity: string;
  agent_id: string;
  owner_id: string;
  employee_id?: string;
  display_name: string;
  department: string;
  position: string;
  online: boolean;
}

const denied = () => new PeerError("未授权的智能体通信请求", proto.ERR_UNAUTHORIZED);
const validID = (id: unknown): id is string =>
  typeof id === "string" && /^[a-zA-Z0-9_.-]{1,128}$/.test(id) && !Object.hasOwn(Object.prototype, id);

// Provisioning is an account control-plane operation. No agent-side frame can
// choose its sender, activate approval, or turn a connector into a peer.
export async function issuePeerKey(db: Db, k: {
  id: string; name: string; owner_id: string; agent_id: string; brand_id?: string; key_hash: string;
}, governance: boolean) {
  if (!validID(k.agent_id)) throw new PeerError("直连实例 ID 仅允许 1 至 128 位字母、数字、点、下划线、短横线");
  if (k.brand_id !== undefined && (typeof k.brand_id !== "string" || !k.brand_id || k.brand_id.length > 64)) {
    throw new PeerError("品牌标识无效");
  }
  // Two owners can provision different new IDs in the same InnoDB index gap.
  // Retry the entire rolled-back transaction, never just the key insert.
  for (let attempt = 0; ; attempt++) {
    try {
      return await db.withTransaction(async conn => {
        const [users] = await conn.query("SELECT id,auto_approve_access FROM users WHERE id=? AND disabled=0 FOR UPDATE", [k.owner_id]);
        const owner = (users as { id: string; auto_approve_access: number }[])[0];
        if (!owner || owner.id !== k.owner_id) throw denied();
        const [agents] = await conn.query("SELECT * FROM agents WHERE id=? FOR UPDATE", [k.agent_id]);
        const row = (agents as DbAgent[])[0];
        if (row && (row.id !== k.agent_id || row.owner_id !== owner.id || row.connector_id || row.approval_status === "rejected")) throw denied();
        const brandID = row?.brand_id ?? k.brand_id ?? null;
        if (row?.brand_id && k.brand_id && row.brand_id !== k.brand_id) throw new PeerError("实例与品牌不匹配");
        if (governance && !brandID) throw new PeerError("请指定启用的品牌");
        let brand: DbAgentBrand | undefined;
        if (brandID) {
          const [brands] = await conn.query("SELECT id,name FROM agent_brands WHERE id=? AND disabled=0 LOCK IN SHARE MODE", [brandID]);
          brand = (brands as DbAgentBrand[])[0];
          if (!brand || brand.id !== brandID) throw new PeerError("品牌无效或已停用");
        }
        const now = Date.now();
        const approval = row?.approval_status ?? (!governance || owner.auto_approve_access === 1 ? "approved" : "pending");
        if (!row) {
          await conn.query(`INSERT INTO agents (id,owner_id,name,status,first_seen,last_seen,brand_id,approval_status)
            VALUES (?,?,?,'offline',?,?,?,?)`,
            [k.agent_id, owner.id, brand?.name ?? k.agent_id, now, now, brandID, approval]);
        } else if (!row.brand_id && brandID) {
          await conn.query("UPDATE agents SET brand_id=? WHERE id=?", [brandID, row.id]);
        }
        const [endpoints] = await conn.query("SELECT identity,owner_id FROM agent_endpoints WHERE agent_id=? FOR UPDATE", [k.agent_id]);
        const prior = (endpoints as { identity: string; owner_id: string }[])[0];
        if (prior && prior.owner_id !== owner.id) throw denied();
        const identity = prior?.identity ?? randomUUID();
        if (!prior) await conn.query("INSERT INTO agent_endpoints(identity,agent_id,owner_id) VALUES(?,?,?)", [identity,k.agent_id,owner.id]);
        await conn.query("INSERT INTO device_keys(id,owner_id,name,key_hash,created_at,agent_identity) VALUES(?,?,?,?,?,?)",
          [k.id, owner.id, k.name, k.key_hash, now, identity]);
        return { agent_id: k.agent_id, approval_status: approval, identity,
          brand_id: brandID, brand_name: brand?.name ?? null };
      });
    } catch (error) {
      const errno = (error as { errno?: number })?.errno;
      if (errno === 1062) throw new PeerError("该实例正在绑定，请重试");
      if (errno !== 1213 && errno !== 1205) throw error;
      if (attempt >= 3) throw new PeerError("绑定繁忙，请重试", proto.ERR_INTERNAL_ERROR);
      await new Promise(resolve => setTimeout(resolve, (5 + Math.random() * 20) * (attempt + 1)));
    }
  }
}

export async function resolvePeerCredential(
  db: Db, keyID: string, identity: string, ownerID: string,
): Promise<proto.BoundAgentProfile | undefined> {
  const row = await db.boundAgentProfile(keyID, identity, ownerID);
  if (!row) return;
  let capabilities: proto.Capability[] = [];
  try {
    const list = JSON.parse(row.capabilities ?? "[]");
    if (Array.isArray(list)) capabilities = list;
  } catch { /* Bad capability data must not invalidate a valid identity. */ }
  return { agent_id: row.agent_id, name: row.name, approval_status: row.approval_status,
    brand_id: row.brand_id, brand_name: row.brand_name, capabilities };
}

type Profile = Awaited<ReturnType<Db["peerProfiles"]>>[number];
function peer(row: Profile, online: boolean): Peer {
  return { ...row, employee_id: row.employee_id ?? undefined, online };
}
function live(a: AgentConn | undefined, identity: string): boolean {
  return !!a && a.ws.readyState === 1 && a.peerIdentity === identity && a.approval === "approved"
    && (a.status === "online" || a.status === "busy");
}

export async function sourcePeer(hub: Hub, db: Db, conn: AgentConn): Promise<Peer> {
  const { id, peerIdentity, deviceKeyID } = conn;
  const registered = hub.getAgent(id);
  if (!peerIdentity || !deviceKeyID || !id || conn.connectorID ||
      !live(registered, peerIdentity) || registered?.ws !== conn.ws) throw denied();
  const [row] = await db.peerProfiles({id, keyID: deviceKeyID});
  if (row?.identity !== peerIdentity || row.owner_id !== conn.ownerID || row.agent_id !== id ||
      hub.getAgent(id)?.ws !== conn.ws || conn.ws.readyState !== 1) throw denied();
  return peer(row, true);
}

export async function findPeer(hub: Hub, db: Db, agentID: string): Promise<Peer | undefined> {
  if (!validID(agentID)) return;
  const [row] = await db.peerProfiles({id: agentID});
  if (!row || row.agent_id !== agentID) return;
  if (live(hub.getAgent(agentID), row.identity)) return peer(row, true);
  const reg = await hub.bus?.getAgent(agentID);
  return peer(row, reg?.peer_identity === row.identity && reg.approval_status === "approved" &&
    (reg.status === "online" || reg.status === "busy"));
}

// Cross-owner communication requires BOTH sides to be public digital employees.
// Receiving a message must never expose a private agent to another account.
export async function peerTarget(hub: Hub, db: Db, source: Peer, targetID: string): Promise<Peer> {
  if (!validID(targetID) || targetID === source.agent_id) throw new PeerError("请选择另一位智能体");
  const target = await findPeer(hub, db, targetID);
  if (!target || (target.owner_id !== source.owner_id && !(target.employee_id && source.employee_id))) throw denied();
  return target;
}

export async function visiblePeers(hub: Hub, db: Db, source: Peer): Promise<Peer[]> {
  const rows = await db.peerProfiles({scope: source});
  const remote = new Map((await hub.bus?.listAgents() ?? []).map(a => [a.id,a]));
  return rows.filter(row => row.identity !== source.identity).map(row => {
    const reg = remote.get(row.agent_id);
    return peer(row, live(hub.getAgent(row.agent_id),row.identity) ||
      (reg?.peer_identity === row.identity && reg.approval_status === "approved" && (reg.status === "online" || reg.status === "busy")));
  });
}

export async function peerDirectory(hub: Hub, db: Db, source: Peer, p: Record<string, unknown>) {
  const {agent_id, employee_id, query, limit = 100, offset = 0} = p;
  if (Object.keys(p).some(k => !["agent_id","employee_id","query","limit","offset"].includes(k))
      || [agent_id,employee_id,query].some(v => v !== undefined && (typeof v !== "string" || v.length > 128))
      || typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 1 || limit > 200
      || typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0) throw new PeerError("通讯录参数无效");
  const q = String(query ?? "").trim().toLowerCase();
  const all = (await visiblePeers(hub, db, source)).filter(a =>
    (agent_id === undefined || a.agent_id === agent_id) && (employee_id === undefined || a.employee_id === employee_id) &&
    (!q || [a.agent_id, a.employee_id, a.display_name, a.department, a.position].some(v => v?.toLowerCase().includes(q))))
    .sort((a,b) => a.agent_id < b.agent_id ? -1 : a.agent_id > b.agent_id ? 1 : 0);
  return {entries: all.slice(offset,offset+limit).map(({identity,owner_id,...entry}) =>
    ({...entry,kind:entry.employee_id ? "digital" : "private"})), total: all.length};
}

// The Redis route carries the generation outside the wire payload. An old
// notification must never reach a new endpoint even if public IDs are reused.
export function deliverPeer(hub: Hub, id: string, identity: string, msg: proto.Message): boolean {
  const a = hub.getAgent(id);
  if (!a || !live(a,identity)) return false;
  // Negotiate at the last hop. Only this gateway owns the live socket, even
  // when the task was created on a different instance.
  if (a.unifiedChat && msg.method === proto.METHOD_AGENT_CHAT) {
    const p = proto.decodeParams<proto.AgentChatParams>(msg);
    const sender = p.metadata?.sender as Omit<Extract<proto.ChatSender, { kind: "agent" }>, "id">;
    if (sender?.kind !== "agent" || !sender.agent_id || p.agent_id !== id || !p.task_id?.startsWith("peer-")) return false;
    const requestID = chatRequestID();
    if (!hub.chatReceipts.track(requestID, p.task_id, a, true)) return false;
    const request = proto.newRequest(requestID, msg.method, {
      ...p, metadata: { ...p.metadata, sender: { ...sender, id: sender.agent_id } satisfies proto.ChatSender },
    });
    if (hub.trySend(a.ws, request)) return true;
    hub.chatReceipts.cancel(p.task_id, a);
    return false;
  }
  if (a.unifiedChat && msg.method === proto.METHOD_AGENT_CANCEL) {
    hub.chatReceipts.cancel(proto.decodeParams<proto.AgentCancelParams>(msg).task_id, a);
  }
  return hub.trySend(a.ws,msg);
}

export async function notifyPeer(hub: Hub, target: Peer, method: string, params: unknown): Promise<void> {
  const msg = proto.newNotification(method,params);
  if (deliverPeer(hub,target.agent_id,target.identity,msg)) return;
  if (hub.bus) {
    const remote = await hub.bus.getAgent(target.agent_id);
    if (remote?.peer_identity === target.identity && remote.instance_id !== hub.bus.instanceID) {
      await hub.bus.sendToPeer(remote.instance_id,target.agent_id,target.identity,msg);
      return;
    }
  }
  if (method === proto.METHOD_AGENT_CHAT) throw new PeerError("目标智能体当前不可用",proto.ERR_AGENT_NOT_FOUND);
}
