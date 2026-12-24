// Device-only RPC. Keep the sender derived from the registered socket. No
// virtual browser, user session, or fallback to the account's notification bus.
import * as proto from "../protocol.ts";
import { logger } from "../util.ts";
import { type Hub, sendError, sendMsg } from "./hub.ts";
import type { AgentConn } from "./types.ts";
import { peerDirectory, PeerError, sourcePeer } from "./peer-access.ts";
import { handlePeerMessage } from "./peer-messages.ts";
import { handlePeerProgress, handlePeerTask } from "./peer-tasks.ts";

export async function peerRequest(hub: Hub, conn: AgentConn, msg: proto.Message): Promise<void> {
  try {
    if (typeof msg.id !== "string" || !msg.id || msg.id.length > 128) throw new PeerError("请提供请求 ID");
    if (!hub.db) throw new PeerError("通信存储不可用", proto.ERR_INTERNAL_ERROR);
    const source = await sourcePeer(hub, hub.db, conn);
    const p = msg.params ?? {};
    if (typeof p !== "object" || Array.isArray(p)) throw new PeerError("无效的请求参数");
    const result = msg.method === proto.METHOD_PEER_DIRECTORY
      ? await peerDirectory(hub, hub.db, source, p as Record<string, unknown>)
      : msg.method?.startsWith("agent.message.")
        ? await handlePeerMessage(hub, hub.db, source, msg)
        : await handlePeerTask(hub, hub.db, source, msg);
    sendMsg(conn.ws, proto.newResponse(msg.id, result));
  } catch (e) {
    if (e instanceof PeerError) sendError(conn.ws, msg.id, e.code, e.message);
    else {
      logger.error("agent communication RPC failed", {method:msg.method, agent_id: conn.id, errno:(e as {errno?:number}).errno});
      sendError(conn.ws, msg.id, proto.ERR_INTERNAL_ERROR, "智能体通信请求失败");
    }
  }
}

// Preserve frame order even if asynchronous authorization or storage for an
// earlier chunk is slower. Bound the queue before parsing the next WS batch.
type Queue = {tail: Promise<void>; bytes: number; paused: boolean};
const queues = new WeakMap<AgentConn, Queue>();
export function peerProgress(hub: Hub, conn: AgentConn, value: proto.ProgressValue, bytes: number) {
  if (!hub.db || !conn.peerIdentity || !conn.id || value.agent_id !== conn.id || hub.getAgent(conn.id)?.ws !== conn.ws) return;
  const db = hub.db;
  const queue = queues.get(conn) ?? {tail:Promise.resolve(), bytes:0, paused:false};
  queues.set(conn,queue);
  queue.bytes += bytes;
  if (!queue.paused && queue.bytes > 512 * 1024) {
    queue.paused = true;
    conn.ws.pause();
  }
  queue.tail = queue.tail.then(async () => {
    const sender = await sourcePeer(hub, db, conn);
    await handlePeerProgress(hub, db, sender, value);
  }).catch(e => {
    if (!(e instanceof PeerError)) logger.warn("agent progress unavailable", {agent_id:conn.id});
  }).finally(() => {
    queue.bytes -= bytes;
    if (queue.paused && queue.bytes < 128 * 1024) {
      queue.paused = false;
      if (conn.ws.readyState === 1) conn.ws.resume();
    }
    if (!queue.bytes) queues.delete(conn);
  });
}
