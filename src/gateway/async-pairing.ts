// Both generations reserve the same one-use code and connector slot. An
// asynchronous client holds its random credential locally from the start.
// The database never receives plaintext and approval materializes exactly one
// device key (with the request ID), not a second secret for later delivery.
import { randomUUID } from "node:crypto";
import type { PoolConnection } from "mysql2/promise";
import type { Db, DbPairingCode } from "../db.ts";
import type { PlatformInfo } from "../protocol.ts";

export class PairingError extends Error {}
type PairStatus = "pending" | "approved" | "expired" | "revoked" | "rejected" | "cancelled";
interface Reservation {
  id: string;
  code_id: string;
  owner_id: string;
  connector_id: string;
  claim_hash: string | null;
  status: PairStatus;
  paired_at: number;
  expires_at: number;
}
interface PairInput {
  codeHash?: string;
  claimHash?: string;
  legacyKeyHash?: string;
  connectorID: string;
  platform?: PlatformInfo;
  version?: string;
  ip?: string;
  cancel?: boolean;
}
interface ClaimRow extends Reservation {
  code_hash: string | null;
  used_at: number | null;
  code_expires_at: number;
  disabled: number;
  key_active: number;
}

const INVALID = "无效、过期或已占用的配对申请";
const CLAIM_SQL = `SELECT p.id, p.code_id, p.owner_id, p.connector_id, p.status, p.paired_at,
    p.expires_at, c.code_hash, c.used_at, c.expires_at AS code_expires_at, u.disabled, k.id IS NOT NULL AS key_active
  FROM connector_pair_requests p
  JOIN users u ON u.id = p.owner_id
  LEFT JOIN pairing_codes c ON c.id = p.code_id AND c.owner_id = p.owner_id
  LEFT JOIN device_keys k ON k.id = p.id AND k.owner_id = p.owner_id
    AND k.key_hash = p.claim_hash AND k.disabled = 0
  WHERE p.claim_hash = ?`;

// No timestamp writes while an offline client checks its pending request.
function statusOf(row: ClaimRow, input: PairInput): PairStatus {
  if (row.connector_id !== input.connectorID || (input.codeHash && row.code_hash !== input.codeHash)) {
    throw new PairingError(INVALID);
  }
  if (row.disabled || (row.status === "approved" && !row.key_active)) return "revoked";
  if (row.status !== "pending") return row.status;
  if (!row.code_hash || row.used_at !== row.paired_at) return "revoked";
  return Math.min(row.expires_at, row.code_expires_at) <= Date.now() ? "expired" : "pending";
}

async function readClaim(conn: PoolConnection, input: PairInput, lock = false) {
  const [rows] = await conn.query(CLAIM_SQL + (lock ? " FOR UPDATE" : ""), [input.claimHash]);
  const row = (rows as ClaimRow[])[0];
  if (!row) return;
  const status = statusOf(row, input);
  if (status !== "pending" || !input.cancel) return { ...row, status };
  await conn.query("UPDATE connector_pair_requests SET status = 'cancelled', reserved_connector = NULL WHERE id = ? AND status = 'pending'", [row.id]);
  return { ...row, status: "cancelled" as const };
}

async function ownsAssignments(conn: PoolConnection, connectorID: string, ownerID: string): Promise<boolean> {
  const [rows] = await conn.query("SELECT owner_id FROM agents WHERE connector_id = ? AND owner_id <> ? LIMIT 1", [connectorID, ownerID]);
  return (rows as unknown[]).length === 0;
}

/** A known connector cannot be taken over by presenting a different owner's
 * credential. Bound keys must also match the connector to which they belong. */
export async function connectorAccess(db: Db, ownerID: string, connectorID: string, deviceKeyID?: string): Promise<boolean> {
  if (typeof connectorID !== "string" || !connectorID.trim() || connectorID.length > 128) return false;
  return db.withTransaction(async conn => {
    const [rows] = await conn.query(
      "SELECT id, owner_id, connector_id FROM connector_pair_requests WHERE reserved_connector = ? AND status = 'approved'", [connectorID]);
    const reservation = (rows as Reservation[])[0];
    if (reservation && (reservation.owner_id !== ownerID || reservation.connector_id !== connectorID || reservation.id !== deviceKeyID)) return false;
    if (deviceKeyID) {
      const [keys] = await conn.query("SELECT connector_id FROM device_keys WHERE id = ? AND owner_id = ? AND disabled = 0", [deviceKeyID, ownerID]);
      const key = (keys as { connector_id: string | null }[])[0];
      if (!key || (key.connector_id && (key.connector_id !== connectorID || !reservation))) return false;
    }
    return ownsAssignments(conn, connectorID, ownerID);
  });
}

async function insertBoundKey(conn: PoolConnection, id: string, ownerID: string, connectorID: string, hash: string, now: number) {
  await conn.query(`INSERT INTO device_keys(id, owner_id, name, key_hash, connector_id, created_at)
    VALUES (?, ?, ?, ?, ?, ?)`, [id, ownerID, ("connector:" + connectorID).slice(0, 128), hash, connectorID, now]);
}

export async function submitPairing(db: Db, input: PairInput) {
  try {
    return await db.withTransaction(async conn => {
      if (input.claimHash) {
        const current = await readClaim(conn, input, !!input.cancel);
        if (current) return current;
      }
      if (!input.codeHash || input.cancel) throw new PairingError(INVALID);
      const [codes] = await conn.query(
        "SELECT c.*, u.auto_approve_access FROM pairing_codes c JOIN users u ON u.id = c.owner_id AND u.disabled = 0 WHERE c.code_hash = ? FOR UPDATE",
        [input.codeHash]);
      const code = (codes as (DbPairingCode & { auto_approve_access: number })[])[0];
      // A first frame can be retried concurrently on different gateways.
      // Re-read after the code lock, including a request committed while waiting.
      if (input.claimHash && code?.used_at != null) {
        const current = await readClaim(conn, input, true);
        if (current) return current;
      }
      if (!code || code.used_at !== null || code.expires_at <= Date.now()) throw new PairingError(INVALID);
      if (!await ownsAssignments(conn, input.connectorID, code.owner_id)) throw new PairingError(INVALID);
      if (input.claimHash) {
        const [keys] = await conn.query("SELECT id FROM device_keys WHERE key_hash = ?", [input.claimHash]);
        if ((keys as unknown[]).length) throw new PairingError(INVALID);
      }
      const now = Date.now();
      // Reclaim an expired connector slot lazily. Keep the old request so its
      // claimant can discover expiry after the next gateway or client restart.
      await conn.query(`UPDATE connector_pair_requests SET status = 'expired', reserved_connector = NULL
        WHERE reserved_connector = ? AND status = 'pending' AND expires_at <= ?`, [input.connectorID, now]);
      if (!input.claimHash) {
        // The old protocol relies on a live socket. A reconnect can replace
        // only its own legacy reservation, never a durable asynchronous one.
        await conn.query(`DELETE FROM connector_pair_requests WHERE code_id = ? AND connector_id = ?
          AND claim_hash IS NULL AND status = 'pending'`, [code.id, input.connectorID]);
      }
      const id = randomUUID();
      // Read the policy from the locked code owner. A client cannot opt in.
      // Approval, code consumption and the bound key commit together.
      const status = code.auto_approve_access === 1 ? "approved" as const : "pending" as const;
      await conn.query(`INSERT INTO connector_pair_requests
        (id, code_id, owner_id, connector_id, reserved_connector, claim_hash, status, paired_at, expires_at, platform, version, ip)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, [id, code.id, code.owner_id, input.connectorID, input.connectorID,
        input.claimHash ?? null, status, now, code.expires_at, input.platform ? JSON.stringify(input.platform) : null,
        input.version ?? null, input.ip ?? null]);
      if (status === "approved") {
        const hash = input.claimHash ?? input.legacyKeyHash;
        if (!hash) throw new PairingError(INVALID);
        await insertBoundKey(conn, id, code.owner_id, input.connectorID, hash, now);
      }
      // Mark an async code used at submission so even pre-upgrade gateways
      // cannot issue a credential for it before the administrator decides.
      if (input.claimHash || status === "approved") await conn.query("UPDATE pairing_codes SET used_at = ? WHERE id = ?", [now, code.id]);
      return { id, owner_id: code.owner_id, code_id: code.id, connector_id: input.connectorID, paired_at: now,
        expires_at: code.expires_at, status };
    });
  } catch (error) {
    if ((error as { errno?: number })?.errno === 1062) throw new PairingError(INVALID);
    throw error;
  }
}

export async function releaseLegacyPairing(db: Db, requestID: string) {
  await db.withTransaction(async conn => {
    await conn.query("DELETE FROM connector_pair_requests WHERE id = ? AND claim_hash IS NULL AND status = 'pending'", [requestID]);
  });
}

export async function listPendingPairings(db: Db) {
  return db.withTransaction(async conn => {
    const [rows] = await conn.query(`SELECT p.id AS request_id, p.connector_id, p.code_id, p.owner_id, p.platform,
        p.version, p.ip, p.paired_at, p.expires_at, p.claim_hash IS NOT NULL AS asynchronous
      FROM connector_pair_requests p JOIN users u ON u.id = p.owner_id AND u.disabled = 0
      JOIN pairing_codes c ON c.id = p.code_id AND c.owner_id = p.owner_id
      WHERE p.status = 'pending' AND p.expires_at > ? AND c.expires_at > ?
        AND ((p.claim_hash IS NULL AND c.used_at IS NULL) OR (p.claim_hash IS NOT NULL AND c.used_at = p.paired_at))
      ORDER BY p.paired_at ASC, p.id`, [Date.now(), Date.now()]);
    return (rows as (Omit<Reservation, "claim_hash" | "status" | "id"> & { request_id: string; asynchronous: number;
      platform: string | null; version: string | null; ip: string | null })[]).map(row => ({
      ...row, asynchronous: !!row.asynchronous, version: row.version ?? undefined, ip: row.ip ?? undefined,
      platform: row.platform ? JSON.parse(row.platform) as PlatformInfo : undefined,
    }));
  });
}

export async function decidePairing(db: Db, actor: string, connectorID: string, requestID: string, approve: boolean,
  legacy?: { hash: string; isOpen: () => boolean }) {
  await db.withTransaction(async conn => {
    const [actors] = await conn.query("SELECT id FROM users WHERE id = ? AND disabled = 0 AND role = 'admin' FOR UPDATE", [actor]);
    if ((actors as { id: string }[])[0]?.id !== actor) throw new PairingError("管理员权限已失效");
    const [rows] = await conn.query(`SELECT p.id, p.code_id, p.owner_id, p.connector_id, p.claim_hash, p.status, p.paired_at, p.expires_at,
        c.used_at, c.expires_at AS code_expires_at FROM connector_pair_requests p
      JOIN pairing_codes c ON c.id = p.code_id AND c.owner_id = p.owner_id
      JOIN users u ON u.id = p.owner_id AND u.disabled = 0
      WHERE p.id = ? FOR UPDATE`, [requestID]);
    const row = (rows as (Reservation & { used_at: number | null; code_expires_at: number })[])[0];
    const now = Date.now();
    if (!row || row.id !== requestID || row.connector_id !== connectorID || row.status !== "pending"
        || row.expires_at <= now || row.code_expires_at <= now || (!!legacy !== !row.claim_hash)
        || (legacy ? !legacy.isOpen() || row.used_at !== null : row.used_at !== row.paired_at)) {
      throw new PairingError("申请已失效、已处理或已过期，请刷新待接入列表");
    }
    if (!approve) {
      if (legacy) await conn.query("DELETE FROM connector_pair_requests WHERE id = ?", [requestID]);
      else await conn.query("UPDATE connector_pair_requests SET status = 'rejected', reserved_connector = NULL WHERE id = ?", [requestID]);
      return;
    }
    if (!await ownsAssignments(conn, connectorID, row.owner_id)) throw new PairingError(INVALID);
    const hash = legacy ? legacy.hash : row.claim_hash;
    if (!hash) throw new PairingError(INVALID);
    await insertBoundKey(conn, requestID, row.owner_id, connectorID, hash, now);
    if (legacy) await conn.query("UPDATE pairing_codes SET used_at = ? WHERE id = ?", [now, row.code_id]);
    await conn.query("UPDATE connector_pair_requests SET status = 'approved' WHERE id = ?", [requestID]);
  });
}
