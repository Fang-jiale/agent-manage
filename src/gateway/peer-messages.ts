import type { PoolConnection } from "mysql2/promise";
import type { Db } from "../db.ts";
import { lockPeerParents } from "../peer-schema.ts";
import * as proto from "../protocol.ts";
import { RateLimiter } from "../ratelimit.ts";
import { logger } from "../util.ts";
import type { Hub } from "./hub.ts";
import { notifyPeer, PeerError, peerTarget, visiblePeers, type Peer } from "./peer-access.ts";

// The pair consists of endpoint incarnations. A recycled public agent ID must
// never recover its previous owner's messages, deduplication keys or cursors.
const sendLimiter = new RateLimiter(120, 60_000);
const allowed = new Map<string, string[]>([
  [proto.METHOD_PEER_MESSAGE_SEND, ["target_agent_id", "client_message_id", "text", "correlation_id"]],
  [proto.METHOD_PEER_MESSAGE_HISTORY, ["peer_agent_id", "before_id", "after_id", "limit"]],
  [proto.METHOD_PEER_MESSAGE_READ, ["peer_agent_id", "through_id"]],
  [proto.METHOD_PEER_MESSAGE_LIST, ["limit", "offset"]],
]);

function validID(id: unknown): id is string {
  return typeof id === "string" && /^[1-9][0-9]{0,19}$/.test(id) && BigInt(id) <= 18446744073709551615n;
}

function pageSize(size: unknown, max: number) {
  if (size === undefined) return max / 2;
  if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 1 || size > max) {
    throw new PeerError("分页大小无效");
  }
  return size;
}

type Side = "a" | "b";
type Row = {
  id: string;
  sender_side: Side;
  client_message_id: string;
  correlation_id: string | null;
  text: string;
  created_at: number;
};
const projection = "CAST(id AS CHAR) AS id, sender_side, client_message_id, correlation_id, body AS text, created_at";

function publicMessage(row: Row, source: Peer, peer: Peer) {
  const outgoing = row.sender_side === (source.identity < peer.identity ? "a" : "b");
  return {
    id: row.id,
    sender_agent_id: outgoing ? source.agent_id : peer.agent_id,
    recipient_agent_id: outgoing ? peer.agent_id : source.agent_id,
    client_message_id: row.client_message_id,
    text: row.text,
    ...(row.correlation_id ? { correlation_id: row.correlation_id } : {}),
    created_at: row.created_at,
  };
}

async function list(hub: Hub, db: Db, source: Peer, limit: number, offset: number) {
  // Apply the same access check to previews, counts and pagination. An
  // unpublished peer must not leave an unread badge or a gap in the page.
  const visible = (await visiblePeers(hub, db, source)).map(p => p.identity);
  if (!visible.length) return { conversations: [], total: 0, total_unread: 0 };
  return db.withTransaction(async conn => {
    const from = `FROM agent_message_threads t JOIN agent_endpoints e
      ON e.identity = IF(t.endpoint_a = ?, t.endpoint_b, t.endpoint_a)
      WHERE (t.endpoint_a = ? OR t.endpoint_b = ?) AND e.identity IN (?) AND t.last_message_id > 0`;
    const unread = "IF(t.endpoint_a = ?, t.unread_a, t.unread_b)";
    const args = [source.identity, source.identity, source.identity, source.identity, visible];
    const [counts] = await conn.query(`SELECT COUNT(*) AS total, SUM(${unread}) AS total_unread ${from}`, args);
    const count = (counts as { total: number; total_unread: string | null }[])[0];
    const [conversations] = await conn.query(`SELECT page.peer_agent_id, CAST(page.last_message_id AS CHAR) AS last_message_id,
      LEFT(m.body, 96) AS preview, m.created_at AS updated_at, page.unread_count
      FROM (SELECT e.agent_id AS peer_agent_id, t.last_message_id, ${unread} AS unread_count ${from}
        ORDER BY t.last_message_id DESC LIMIT ? OFFSET ?) page
      JOIN agent_peer_messages m ON m.id = page.last_message_id ORDER BY page.last_message_id DESC`,
      [...args, limit, offset]);
    return { conversations, total: count.total, total_unread: Number(count.total_unread) };
  });
}

// Lock the canonical pair before allocating a message ID or moving a cursor.
// Opposite first sends and concurrent retries then serialize across gateways.
async function thread(conn: PoolConnection, source: Peer, peer: Peer, operation: "send" | "history" | "read") {
  if (operation !== "history" && !await lockPeerParents(conn, source, peer)) {
    throw new PeerError("智能体身份已失效", proto.ERR_UNAUTHORIZED);
  }
  const side: Side = source.identity < peer.identity ? "a" : "b";
  const pair = side === "a" ? [source.identity, peer.identity] : [peer.identity, source.identity];
  if (operation === "send") {
    await conn.query("INSERT INTO agent_message_threads (endpoint_a, endpoint_b) VALUES (?, ?) ON DUPLICATE KEY UPDATE id = id", pair);
  }
  const [rows] = await conn.query(`SELECT CAST(id AS CHAR) AS id, CAST(read_${side} AS CHAR) AS cursor_id,
      unread_${side} AS unread_count FROM agent_message_threads WHERE endpoint_a = ? AND endpoint_b = ?` +
      (operation === "history" ? "" : " FOR UPDATE"), pair);
  const row = (rows as { id: string; cursor_id: string; unread_count: number }[])[0];
  return row && { ...row, side, other: side === "a" ? "b" : "a" };
}

async function send(db: Db, source: Peer, peer: Peer, text: string, clientID: string, correlation: string | null) {
  return db.withTransaction(async conn => {
    const t = await thread(conn, source, peer, "send");
    const [existing] = await conn.query(`SELECT ${projection} FROM agent_peer_messages
      WHERE thread_id = CAST(? AS UNSIGNED) AND sender_side = ? AND client_message_id = ?`, [t.id, t.side, clientID]);
    const prior = (existing as Row[])[0];
    if (prior) {
      if (prior.text !== text || prior.correlation_id !== correlation) throw new PeerError("消息标识已用于其他内容");
      return { message: publicMessage(prior, source, peer), duplicate: true };
    }
    const now = Date.now();
    await conn.query(`INSERT INTO agent_peer_messages (thread_id, sender_side, client_message_id, correlation_id, body, created_at)
      VALUES (CAST(? AS UNSIGNED), ?, ?, ?, ?, ?)`, [t.id, t.side, clientID, correlation, text, now]);
    await conn.query(`UPDATE agent_message_threads SET last_message_id = LAST_INSERT_ID(), unread_${t.other} = unread_${t.other} + 1
      WHERE id = CAST(? AS UNSIGNED)`, [t.id]);
    const [ids] = await conn.query("SELECT CAST(LAST_INSERT_ID() AS CHAR) AS id");
    const id = (ids as { id: string }[])[0].id;
    return { message: publicMessage({ id, sender_side: t.side, client_message_id: clientID,
      correlation_id: correlation, text, created_at: now }, source, peer), duplicate: false };
  });
}

async function history(db: Db, source: Peer, peer: Peer, limit: number, before?: string, after?: string) {
  return db.withTransaction(async conn => {
    const t = await thread(conn, source, peer, "history");
    if (!t) return { messages: [], has_more: false };
    const cursor = after || before;
    // Read forward after a disconnect so a backlog larger than one page never
    // skips intermediate messages. The wire order is always oldest to newest.
    const [result] = await conn.query(`SELECT ${projection} FROM agent_peer_messages WHERE thread_id = CAST(? AS UNSIGNED)` +
      (cursor ? ` AND id ${after ? ">" : "<"} CAST(? AS UNSIGNED)` : "") +
      (after ? " ORDER BY agent_peer_messages.id ASC LIMIT ?" : " ORDER BY agent_peer_messages.id DESC LIMIT ?"),
      [t.id, ...(cursor ? [cursor] : []), limit + 1]);
    const rows = result as Row[];
    const page = rows.slice(0, limit);
    if (!after) page.reverse();
    return { messages: page.map(row => publicMessage(row, source, peer)), has_more: rows.length > limit };
  });
}

async function read(db: Db, source: Peer, peer: Peer, through: string) {
  return db.withTransaction(async conn => {
    const t = await thread(conn, source, peer, "read");
    if (!t) throw new PeerError("找不到该会话的消息");
    const [owned] = await conn.query(`SELECT 1 FROM agent_peer_messages
      WHERE thread_id = CAST(? AS UNSIGNED) AND id = CAST(? AS UNSIGNED)`, [t.id, through]);
    if (!(owned as unknown[]).length) throw new PeerError("找不到该会话的消息");
    if (BigInt(through) <= BigInt(t.cursor_id)) return { unread_count: t.unread_count };
    const [counts] = await conn.query(`SELECT COUNT(*) AS n FROM agent_peer_messages
      WHERE thread_id = CAST(? AS UNSIGNED) AND sender_side = ? AND id > CAST(? AS UNSIGNED)`, [t.id, t.other, through]);
    const unread = (counts as { n: number }[])[0].n;
    await conn.query(`UPDATE agent_message_threads SET read_${t.side} = CAST(? AS UNSIGNED), unread_${t.side} = ?
      WHERE id = CAST(? AS UNSIGNED)`, [through, unread, t.id]);
    return { unread_count: unread };
  });
}

export async function handlePeerMessage(hub: Hub, db: Db, source: Peer, msg: proto.Message): Promise<unknown> {
  const fields = allowed.get(msg.method ?? "");
  const p = proto.decodeParams<Record<string, unknown>>(msg);
  if (!fields || msg.params === null || typeof p !== "object" || Array.isArray(p) || Object.keys(p).some(k => !fields.includes(k))) {
    throw new PeerError("智能体消息参数无效");
  }
  if (msg.method === proto.METHOD_PEER_MESSAGE_LIST) {
    const offset = p.offset === undefined ? 0 : p.offset;
    if (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0) throw new PeerError("分页起点无效");
    return list(hub, db, source, pageSize(p.limit, 200), offset);
  }
  const target = msg.method === proto.METHOD_PEER_MESSAGE_SEND ? p.target_agent_id : p.peer_agent_id;
  if (typeof target !== "string" || !target.trim() || target.length > 128 || target === source.agent_id) {
    throw new PeerError("请选择另一位智能体");
  }
  if (msg.method === proto.METHOD_PEER_MESSAGE_HISTORY) {
    const { before_id, after_id } = p;
    if ((before_id !== undefined && !validID(before_id)) || (after_id !== undefined && !validID(after_id)) ||
        (before_id !== undefined && after_id !== undefined)) throw new PeerError("历史消息游标无效");
    const limit = pageSize(p.limit, 100);
    return history(db, source, await peerTarget(hub, db, source, target), limit, before_id, after_id);
  }
  if (msg.method === proto.METHOD_PEER_MESSAGE_READ) {
    if (!validID(p.through_id)) throw new PeerError("已读消息标识无效");
    return read(db, source, await peerTarget(hub, db, source, target), p.through_id);
  }
  const { text, client_message_id: clientID, correlation_id: correlation } = p;
  if (typeof text !== "string" || !text.trim() || text.length > 4000 || /[\uD800-\uDFFF]/u.test(text)) {
    throw new PeerError("请输入 1 至 4000 个有效字符");
  }
  if (typeof clientID !== "string" || !/^[a-zA-Z0-9._:-]{1,64}$/.test(clientID)) throw new PeerError("消息标识无效");
  if (correlation !== undefined && (typeof correlation !== "string" || !/^[a-zA-Z0-9._:-]{1,128}$/.test(correlation))) {
    throw new PeerError("关联标识无效");
  }
  if (!sendLimiter.allow(source.identity)) throw new PeerError("消息发送过于频繁，请稍后再试", proto.ERR_RATE_LIMITED);
  const peer = await peerTarget(hub, db, source, target);
  const result = await send(db, source, peer, text, clientID, correlation ?? null);
  // A failed best-effort push cannot undo a committed message. The recipient
  // can always recover it through list/history when it reconnects.
  if (!result.duplicate) {
    await notifyPeer(hub, peer, proto.METHOD_PEER_MESSAGE_RECEIVED, { message: result.message })
      .catch(() => logger.warn("agent message notification unavailable"));
  }
  return result;
}
