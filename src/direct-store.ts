// Private human conversations are independent of agent sessions and tasks.
// One canonical user pair owns one transcript and two independent read cursors.
import type { PoolConnection } from "mysql2/promise";
import type { Db } from "./db.ts";

export const DIRECT_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS direct_threads (
    id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    user_a VARCHAR(64) NOT NULL,
    user_b VARCHAR(64) NOT NULL,
    read_a BIGINT UNSIGNED NOT NULL DEFAULT 0,
    read_b BIGINT UNSIGNED NOT NULL DEFAULT 0,
    unread_a BIGINT UNSIGNED NOT NULL DEFAULT 0,
    unread_b BIGINT UNSIGNED NOT NULL DEFAULT 0,
    last_message_id BIGINT UNSIGNED NOT NULL DEFAULT 0,
    UNIQUE KEY direct_user_pair (user_a, user_b),
    KEY direct_a_recent (user_a, last_message_id),
    KEY direct_b_recent (user_b, last_message_id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE IF NOT EXISTS direct_messages (
    id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    thread_id BIGINT UNSIGNED NOT NULL,
    sender_id VARCHAR(64) NOT NULL,
    client_message_id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    body TEXT NOT NULL,
    created_at BIGINT NOT NULL,
    UNIQUE KEY direct_retry (thread_id, sender_id, client_message_id),
    KEY direct_history (thread_id, id),
    KEY direct_unread (thread_id, sender_id, id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
];

export class DirectAccessError extends Error {}
export class DirectInputError extends Error {}

interface DirectRow {
  id: string;
  sender_id: string;
  client_message_id: string;
  text: string;
  created_at: number;
}

interface DirectConversation {
  peer_id: string;
  last_message_id: string;
  preview: string;
  updated_at: number;
  unread_count: number;
}

// Resolve recipients only against active login accounts. In particular the
// human directory's employee numbers and digital identities are not user IDs.
// Exact string comparison avoids aliases from MySQL's case-insensitive user PK.
async function checkUsers(conn: PoolConnection, ids: string[], lock = false): Promise<void> {
  const [rows] = await conn.query(
    "SELECT id FROM users WHERE id IN (?) AND disabled = 0" + (lock ? " ORDER BY id LOCK IN SHARE MODE" : ""), [ids]);
  const active = new Set((rows as { id: string }[]).map(row => row.id));
  if (active.size !== ids.length || ids.some(id => !id || !active.has(id))) {
    throw new DirectAccessError("该用户不存在或已停用");
  }
}

const projection = "CAST(id AS CHAR) AS id, sender_id, client_message_id, body AS text, created_at";
function messageOf(row: DirectRow, actor: string, peer: string) {
  return { ...row, recipient_id: row.sender_id === actor ? peer : actor };
}

export function listDirect(db: Db, actor: string, limit: number, offset: number) {
  return db.withTransaction(async conn => {
    await checkUsers(conn, [actor]);
    // Both reads use the same snapshot. Only join message bodies for the page
    // being displayed, never scan an entire transcript to calculate unread.
    const from = `FROM direct_threads t
      JOIN users peer ON peer.id = IF(t.user_a = ?, t.user_b, t.user_a) AND peer.disabled = 0
      WHERE (t.user_a = ? OR t.user_b = ?) AND t.last_message_id > 0`;
    const unread = "IF(t.user_a = ?, t.unread_a, t.unread_b)";
    const [counts] = await conn.query(`SELECT COUNT(*) AS total, COALESCE(SUM(${unread}), 0) AS total_unread ${from}`,
      [actor, actor, actor, actor]);
    const count = (counts as { total: number; total_unread: string | number }[])[0];
    const [rows] = await conn.query(`SELECT page.peer_id, CAST(page.last_message_id AS CHAR) AS last_message_id,
        LEFT(m.body, 96) AS preview, m.created_at AS updated_at, page.unread_count
      FROM (SELECT peer.id AS peer_id, t.last_message_id, ${unread} AS unread_count ${from}
        ORDER BY t.last_message_id DESC LIMIT ? OFFSET ?) page
      JOIN direct_messages m ON m.id = page.last_message_id
      ORDER BY page.last_message_id DESC`, [actor, actor, actor, actor, limit, offset]);
    return { conversations: rows as DirectConversation[], total: count.total, total_unread: Number(count.total_unread) };
  });
}

// Lock both accounts before the thread on writes. Deletion takes the user's
// exclusive lock before cleaning up threads, so no orphan can be inserted.
async function findThread(conn: PoolConnection, actor: string, peer: string, mode: "read" | "send" | "history") {
  const pair = actor < peer ? [actor, peer] : [peer, actor];
  await checkUsers(conn, pair, mode !== "history");
  if (mode === "send") {
    await conn.query("INSERT INTO direct_threads (user_a, user_b) VALUES (?, ?) ON DUPLICATE KEY UPDATE id = id", pair);
  }
  const [rows] = await conn.query(`SELECT CAST(id AS CHAR) AS id, CAST(read_a AS CHAR) AS read_a,
      CAST(read_b AS CHAR) AS read_b, unread_a, unread_b FROM direct_threads WHERE user_a = ? AND user_b = ?` +
    (mode === "history" ? "" : " FOR UPDATE"), pair);
  return (rows as { id: string; read_a: string; read_b: string; unread_a: number; unread_b: number }[])[0];
}

export function directHistory(db: Db, actor: string, peer: string, limit: number, beforeID?: string, afterID?: string) {
  return db.withTransaction(async conn => {
    const thread = await findThread(conn, actor, peer, "history");
    if (!thread) return { messages: [], has_more: false };
    // A reconnect can have more than one page of new arrivals. Read forward
    // from the caller's last message, so no middle page gets silently skipped.
    const cursor = afterID || beforeID;
    const [rows] = await conn.query(`SELECT ${projection} FROM direct_messages WHERE thread_id = CAST(? AS UNSIGNED)` +
      (cursor ? ` AND id ${afterID ? ">" : "<"} CAST(? AS UNSIGNED)` : "") +
      (afterID ? " ORDER BY direct_messages.id ASC LIMIT ?" : " ORDER BY direct_messages.id DESC LIMIT ?"),
      [thread.id, ...(cursor ? [cursor] : []), limit + 1]);
    const page = rows as DirectRow[];
    const selected = page.slice(0, limit);
    if (!afterID) selected.reverse();
    return { messages: selected.map(row => messageOf(row, actor, peer)), has_more: page.length > limit };
  });
}

export function sendDirect(db: Db, actor: string, peer: string, text: string, clientID: string) {
  return db.withTransaction(async conn => {
    const thread = await findThread(conn, actor, peer, "send");
    const [existing] = await conn.query(`SELECT ${projection} FROM direct_messages
      WHERE thread_id = CAST(? AS UNSIGNED) AND sender_id = ? AND client_message_id = ?`,
      [thread.id, actor, clientID]);
    const prior = (existing as DirectRow[])[0];
    if (prior) {
      if (prior.text !== text) throw new DirectInputError("消息标识已用于其他内容");
      return { message: messageOf(prior, actor, peer), duplicate: true };
    }
    const now = Date.now();
    await conn.query(`INSERT INTO direct_messages (thread_id, sender_id, client_message_id, body, created_at)
      VALUES (CAST(? AS UNSIGNED), ?, ?, ?, ?)`, [thread.id, actor, clientID, text, now]);
    // Keep BIGINT identifiers exact through SQL, JSON and the browser.
    const [ids] = await conn.query("SELECT CAST(LAST_INSERT_ID() AS CHAR) AS id");
    const id = (ids as { id: string }[])[0].id;
    const counter = actor < peer ? "unread_b" : "unread_a";
    await conn.query(`UPDATE direct_threads SET last_message_id = LAST_INSERT_ID(), ${counter} = ${counter} + 1
      WHERE id = CAST(? AS UNSIGNED)`, [thread.id]);
    return { message: { id, sender_id: actor, recipient_id: peer, client_message_id: clientID, text, created_at: now }, duplicate: false };
  });
}

export function readDirect(db: Db, actor: string, peer: string, throughID: string) {
  return db.withTransaction(async conn => {
    const thread = await findThread(conn, actor, peer, "read");
    if (!thread) throw new DirectInputError("找不到该对话的消息");
    const side = actor < peer ? "a" : "b";
    const [owned] = await conn.query(
      "SELECT id FROM direct_messages WHERE thread_id = CAST(? AS UNSIGNED) AND id = CAST(? AS UNSIGNED)",
      [thread.id, throughID]);
    if (!(owned as unknown[]).length) throw new DirectInputError("找不到该对话的消息");
    if (BigInt(throughID) <= BigInt(thread[`read_${side}`])) {
      return { unread_count: thread[`unread_${side}`], changed: false };
    }
    // A message arriving between history fetch and acknowledgement must remain
    // unread. Never clear the whole conversation just because it was opened.
    const [rows] = await conn.query(`SELECT COUNT(*) AS n FROM direct_messages
      WHERE thread_id = CAST(? AS UNSIGNED) AND sender_id = ? AND id > CAST(? AS UNSIGNED)`,
      [thread.id, peer, throughID]);
    const unread = (rows as { n: number }[])[0].n;
    await conn.query(`UPDATE direct_threads SET read_${side} = CAST(? AS UNSIGNED), unread_${side} = ?
      WHERE id = CAST(? AS UNSIGNED)`, [throughID, unread, thread.id]);
    return { unread_count: unread, changed: unread !== thread[`unread_${side}`] };
  });
}
