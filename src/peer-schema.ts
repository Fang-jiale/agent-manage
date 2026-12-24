import type { PoolConnection } from "mysql2/promise";

// Endpoint generations bind rotating device keys to an instance, never to the display name.
export const PEER_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS agent_endpoints (
    identity VARCHAR(64) PRIMARY KEY,
    agent_id VARCHAR(128) NOT NULL UNIQUE,
    owner_id VARCHAR(64) NOT NULL,
    KEY idx_endpoint_owner (owner_id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `ALTER TABLE device_keys ADD COLUMN agent_identity VARCHAR(64) NULL`,
  `CREATE TABLE IF NOT EXISTS agent_message_threads (
    id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    endpoint_a VARCHAR(64) NOT NULL,
    endpoint_b VARCHAR(64) NOT NULL,
    read_a BIGINT UNSIGNED NOT NULL DEFAULT 0,
    read_b BIGINT UNSIGNED NOT NULL DEFAULT 0,
    unread_a BIGINT UNSIGNED NOT NULL DEFAULT 0,
    unread_b BIGINT UNSIGNED NOT NULL DEFAULT 0,
    last_message_id BIGINT UNSIGNED NOT NULL DEFAULT 0,
    UNIQUE KEY peer_pair (endpoint_a, endpoint_b),
    KEY peer_a_recent (endpoint_a, last_message_id),
    KEY peer_b_recent (endpoint_b, last_message_id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE IF NOT EXISTS agent_peer_messages (
    id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    thread_id BIGINT UNSIGNED NOT NULL,
    sender_side ENUM('a', 'b') NOT NULL,
    client_message_id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    correlation_id VARCHAR(128) CHARACTER SET ascii COLLATE ascii_bin NULL,
    body TEXT NOT NULL,
    created_at BIGINT NOT NULL,
    UNIQUE KEY peer_retry (thread_id, sender_side, client_message_id),
    KEY peer_history (thread_id, id),
    KEY peer_unread (thread_id, sender_side, id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE IF NOT EXISTS peer_tasks (
    task_id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
    session_id VARCHAR(96) NOT NULL,
    source_identity VARCHAR(64) NOT NULL,
    target_identity VARCHAR(64) NOT NULL,
    source_agent_id VARCHAR(128) NOT NULL,
    target_agent_id VARCHAR(128) NOT NULL,
    client_task_id VARCHAR(128) COLLATE utf8mb4_bin NOT NULL,
    request_hash CHAR(64) CHARACTER SET ascii NOT NULL,
    correlation_id VARCHAR(128) NULL,
    thread_id VARCHAR(128) NULL,
    status ENUM('running','completed','failed','cancelled','timeout') NOT NULL,
    result_text MEDIUMTEXT NOT NULL,
    truncated TINYINT(1) NOT NULL DEFAULT 0,
    error TEXT NULL,
    created_at BIGINT NOT NULL,
    expires_at BIGINT NOT NULL,
    ended_at BIGINT NULL,
    UNIQUE KEY peer_task_retry (source_identity, client_task_id),
    KEY peer_task_expiry (status, expires_at),
    KEY peer_task_target (target_identity)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
];

type Endpoint = { identity: string; agent_id: string; owner_id: string };

// Routing happens before the write transaction. Recheck both endpoints with
// current locking reads: user → agent → endpoint → thread/task. A concurrent
// removal either waits to clean up this write or invalidates the stale route.
export async function lockPeerParents(conn: PoolConnection, source: Endpoint, target: Endpoint): Promise<boolean> {
  if (source.identity === target.identity || source.agent_id === target.agent_id) return false;
  const peers = [source, target];
  const owners = [...new Set(peers.map(p => p.owner_id))].sort();
  const [accounts] = await conn.query(
    "SELECT id FROM users WHERE id IN (?) AND disabled = 0 ORDER BY id LOCK IN SHARE MODE", [owners]);
  const active = new Set((accounts as { id: string }[]).map(u => u.id));
  if (!owners.every(id => active.has(id))) return false;

  const [agents] = await conn.query(`SELECT id, owner_id FROM agents
    WHERE id IN (?) AND approval_status = 'approved' AND connector_id IS NULL ORDER BY id LOCK IN SHARE MODE`,
    [peers.map(p => p.agent_id).sort()]);
  const instances = agents as { id: string; owner_id: string }[];
  if (!peers.every(p => instances.some(a => a.id === p.agent_id && a.owner_id === p.owner_id))) return false;

  const [endpoints] = await conn.query(`SELECT identity, agent_id, owner_id FROM agent_endpoints
    WHERE identity IN (?) ORDER BY identity LOCK IN SHARE MODE`, [peers.map(p => p.identity).sort()]);
  // Compare exact strings as SQL's default collation accepts case aliases.
  return peers.every(p => (endpoints as Endpoint[]).some(e =>
    e.identity === p.identity && e.agent_id === p.agent_id && e.owner_id === p.owner_id));
}
