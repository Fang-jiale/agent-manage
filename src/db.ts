// MySQL 存储层：users / sessions / messages 三张表。
// 连接串：mysql://user:pass@host:3306/dbname（AGENT_MANAGE_DATABASE_URL）。

import mysql from "mysql2/promise";
import { storedPreview } from "./session-summary.ts";
import { DIRECT_SCHEMA } from "./direct-store.ts";
import { PEER_SCHEMA } from "./peer-schema.ts";

export interface DirectoryEntry {
  kind: "human" | "digital";
  id: string;
  employee_id: string;
  display_name: string;
  department: string;
  position: string;
  employee_id_locked?: boolean;
}

export interface DigitalEmployee extends DirectoryEntry {
  kind: "digital";
  owner_id: string; // Internal routing guard; never send this through directory.list.
}

export class DirectoryError extends Error {}

export interface DbUser {
  id: string;
  name: string;
  password_hash: string;
  role: string; // "admin" | "user"
  disabled: number; // 0/1
  created_at: number;
  last_login_at: number | null;
  employee_id: string | null; // 预留：统一认证工号（9 位数字）
  display_name: string | null;
}

export interface DbAgent {
  id: string;
  agent_identity?: string | null;
  owner_id: string;
  name: string;
  platform: string | null; // JSON
  capabilities: string | null; // JSON
  status: string; // online | busy | offline
  first_seen: number;
  last_seen: number;
  last_ip: string | null;
  brand_id: string | null;
  connector_id: string | null;
  approval_status: string; // approved | pending | rejected
  is_manager?: number; // 0/1，群组管理者标记（展示用）
}

export interface DbAgentBrand {
  id: string;
  name: string;
  description: string;
  logo_url: string | null;
  capabilities: string | null; // JSON
  conn_type: string; // stdio | http | ws：托管实例与本地服务的连接方式
  launch_cmd: string | null; // conn_type=stdio：本地服务启动命令
  endpoint: string | null; // conn_type=http/ws：本地服务地址
  disabled: number; // 0/1
  created_at: number;
  updated_at: number;
}

export interface DbPairingCode {
  id: string;
  owner_id: string;
  code_hash: string;
  expires_at: number;
  used_at: number | null;
  created_at: number;
}

export interface DbDeviceKey {
  id: string;
  owner_id: string;
  agent_identity?: string | null;
  agent_id?: string | null;
  brand_id?: string | null;
  brand_name?: string | null;
  connector_id?: string | null; // Set only for keys issued to a paired connector.
  name: string;
  key_hash: string;
  created_at: number;
  last_used_at: number | null;
  disabled: number; // 0/1
}

export interface DbSession {
  id: string;
  owner_id: string;
  agent_id: string; // 单 agent 会话 = agent id；群会话 = "group:<gid>"
  title: string;
  workdir: string | null; // 会话绑定的工作目录（空 = 未绑定，随实例启动目录）
  created_at: number;
  updated_at: number;
  message_count: number;
  preview: string;
  history_version: number;
  last_message_id: string | null;
  last_message_role: string | null;
  last_message_at: number | null;
}

export interface DbGroup {
  id: string;
  owner_id: string;
  name: string;
  manager_agent_id: string | null;
  created_at: number;
}

export interface DbGroupMember {
  group_id: string;
  agent_id: string;
  added_at: number;
}

export interface DbMessage {
  id: string;
  session_id: string;
  owner_id: string;
  agent_id: string;
  role: string;
  content: string; // JSON 序列化后的消息体
  task_id: string | null;
  created_at: number;
}

// 编排子任务运行记录（durable run tree）：dispatch 写入、终态更新，
// 网关重启后扫 running 行兜底终结。id = 子任务 task_id。
export interface DbOrchestrationRun {
  id: string;
  owner_id: string;
  group_id: string;
  parent_task_id: string;
  invoker_agent_id: string;
  target_agent_id: string;
  invocation_id: string | null;
  session_id: string;
  instance_id: string;
  status: string; // running | completed | failed | timeout | cancelled
  error: string | null;
  created_at: number;
  ended_at: number | null;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id VARCHAR(64) PRIMARY KEY,
  name VARCHAR(128) NOT NULL UNIQUE,
  password_hash VARCHAR(256) NOT NULL,
  role VARCHAR(16) NOT NULL DEFAULT 'user',
  disabled TINYINT(1) NOT NULL DEFAULT 0,
  created_at BIGINT NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS sessions (
  id VARCHAR(64) PRIMARY KEY,
  owner_id VARCHAR(64) NOT NULL,
  agent_id VARCHAR(128) NOT NULL,
  title VARCHAR(256) NOT NULL,
  workdir VARCHAR(512) NULL,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  message_count BIGINT NOT NULL DEFAULT 0,
  preview VARCHAR(96) NOT NULL DEFAULT '',
  history_version BIGINT NOT NULL DEFAULT 1,
  last_message_id VARCHAR(64) NULL,
  last_message_role VARCHAR(16) NULL,
  last_message_at BIGINT NULL,
  KEY idx_owner_agent (owner_id, agent_id, updated_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS messages (
  id VARCHAR(64) PRIMARY KEY,
  session_id VARCHAR(64) NOT NULL,
  owner_id VARCHAR(64) NOT NULL,
  agent_id VARCHAR(128) NOT NULL,
  role VARCHAR(16) NOT NULL,
  content MEDIUMTEXT NOT NULL,
  task_id VARCHAR(64) NULL,
  created_at BIGINT NOT NULL,
  KEY idx_session (session_id, created_at),
  KEY idx_owner (owner_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS agents (
  id VARCHAR(128) PRIMARY KEY,
  owner_id VARCHAR(64) NOT NULL,
  name VARCHAR(256) NOT NULL,
  platform TEXT NULL,
  capabilities MEDIUMTEXT NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'offline',
  first_seen BIGINT NOT NULL,
  last_seen BIGINT NOT NULL,
  last_ip VARCHAR(64) NULL,
  KEY idx_owner (owner_id, last_seen)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS device_keys (
  id VARCHAR(64) PRIMARY KEY,
  owner_id VARCHAR(64) NOT NULL,
  name VARCHAR(128) NOT NULL,
  key_hash VARCHAR(128) NOT NULL UNIQUE,
  created_at BIGINT NOT NULL,
  last_used_at BIGINT NULL,
  disabled TINYINT(1) NOT NULL DEFAULT 0,
  KEY idx_owner (owner_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS agent_brands (
  id VARCHAR(64) PRIMARY KEY,
  name VARCHAR(128) NOT NULL UNIQUE,
  description VARCHAR(512) NOT NULL DEFAULT '',
  logo_url VARCHAR(512) NULL,
  capabilities MEDIUMTEXT NULL,
  launch_cmd VARCHAR(512) NULL,
  conn_type VARCHAR(16) NOT NULL DEFAULT 'stdio',
  endpoint VARCHAR(512) NULL,
  disabled TINYINT(1) NOT NULL DEFAULT 0,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS pairing_codes (
  id VARCHAR(64) PRIMARY KEY,
  owner_id VARCHAR(64) NOT NULL,
  code_hash VARCHAR(128) NOT NULL UNIQUE,
  expires_at BIGINT NOT NULL,
  used_at BIGINT NULL,
  created_at BIGINT NOT NULL,
  KEY idx_owner (owner_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS agent_groups (
  id VARCHAR(64) PRIMARY KEY,
  owner_id VARCHAR(64) NOT NULL,
  name VARCHAR(128) NOT NULL,
  manager_agent_id VARCHAR(128) NULL,
  created_at BIGINT NOT NULL,
  KEY idx_owner (owner_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS agent_group_members (
  group_id VARCHAR(64) NOT NULL,
  agent_id VARCHAR(128) NOT NULL,
  added_at BIGINT NOT NULL,
  PRIMARY KEY (group_id, agent_id),
  KEY idx_agent (agent_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS agent_group_delegates (
  group_id VARCHAR(64) NOT NULL,
  agent_id VARCHAR(128) NOT NULL,
  added_at BIGINT NOT NULL,
  PRIMARY KEY (group_id, agent_id),
  KEY idx_agent (agent_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS agent_nicknames (
  owner_id VARCHAR(64) NOT NULL,
  agent_id VARCHAR(128) NOT NULL,
  nickname VARCHAR(256) NOT NULL,
  updated_at BIGINT NOT NULL,
  PRIMARY KEY (owner_id, agent_id),
  KEY idx_agent (agent_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS orchestration_runs (
  id VARCHAR(80) PRIMARY KEY,
  owner_id VARCHAR(64) NOT NULL,
  group_id VARCHAR(64) NOT NULL,
  parent_task_id VARCHAR(64) NOT NULL,
  invoker_agent_id VARCHAR(128) NOT NULL,
  target_agent_id VARCHAR(128) NOT NULL,
  invocation_id VARCHAR(128) NULL,
  session_id VARCHAR(64) NOT NULL DEFAULT '',
  instance_id VARCHAR(64) NOT NULL DEFAULT '',
  status VARCHAR(16) NOT NULL DEFAULT 'running',
  error TEXT NULL,
  created_at BIGINT NOT NULL,
  ended_at BIGINT NULL,
  KEY idx_owner_parent (owner_id, parent_task_id),
  KEY idx_session (session_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

${DIRECT_SCHEMA.join(";\n")};
`;

// Only this table is writable through directory.set. users.employee_id is an
// external authentication binding and is never assigned by directory admins.
// Reserve the same unique employee-number namespace for both identity kinds.
const INSERT_HUMAN_PROFILES = `
  INSERT INTO organization_directory(employee_id, user_id, display_name)
  SELECT COALESCE(NULLIF(u.employee_id, ''), CONCAT('U-', UPPER(LEFT(SHA2(u.id, 256), 12)))),
         u.id, COALESCE(NULLIF(u.display_name, ''), u.name)
  FROM users u LEFT JOIN organization_directory d ON d.user_id = u.id
  WHERE d.user_id IS NULL`;
const HUMAN_DIRECTORY = `
  SELECT 'human' AS kind, u.id, d.employee_id, d.display_name, d.department, d.position,
         (NULLIF(u.employee_id, '') IS NOT NULL) AS employee_id_locked
  FROM users u JOIN organization_directory d ON d.user_id = u.id
  WHERE u.disabled = 0`;
const DIGITAL_ELIGIBILITY = `
  JOIN users u ON u.id = a.owner_id
  LEFT JOIN agent_brands b ON b.id = a.brand_id
  WHERE u.disabled = 0 AND u.role = 'admin' AND a.approval_status = 'approved'
    AND (a.brand_id IS NULL OR b.disabled = 0)`;
const DIGITAL_DIRECTORY = `
  SELECT 'digital' AS kind, a.id, d.employee_id, d.display_name, d.department, d.position, d.owner_id
  FROM agents a JOIN organization_directory d ON d.agent_id = a.id AND d.owner_id = a.owner_id
  ${DIGITAL_ELIGIBILITY}`;

// 版本化迁移清单（init 按序应用并记账到 schema_migrations）。
// 0001~0006 为历史 ad-hoc ALTER 的收编（升级库/新库都安全：列已存在时 1060 静默）；
// 之后的新条目按序号递增，只应执行一次，失败直接抛出阻止启动。
const MIGRATIONS: { version: string; note: string; stmts: string[] }[] = [
  {
    version: "0001-users-role-disabled-login-employee",
    note: "users 角色/禁用/登录时间/工号/显示名",
    stmts: [
      "ALTER TABLE users ADD COLUMN role VARCHAR(16) NOT NULL DEFAULT 'user'",
      "ALTER TABLE users ADD COLUMN disabled TINYINT(1) NOT NULL DEFAULT 0",
      "ALTER TABLE users ADD COLUMN last_login_at BIGINT NULL",
      "ALTER TABLE users ADD COLUMN employee_id VARCHAR(16) NULL UNIQUE",
      "ALTER TABLE users ADD COLUMN display_name VARCHAR(128) NULL",
    ],
  },
  {
    version: "0002-agents-last-ip",
    note: "agents 最近上线 IP",
    stmts: ["ALTER TABLE agents ADD COLUMN last_ip VARCHAR(64) NULL"],
  },
  {
    version: "0003-agents-brand-connector-approval",
    note: "品牌治理：agents 品牌/连接器归属 + 审批状态",
    stmts: [
      "ALTER TABLE agents ADD COLUMN brand_id VARCHAR(64) NULL",
      "ALTER TABLE agents ADD COLUMN connector_id VARCHAR(128) NULL",
      "ALTER TABLE agents ADD COLUMN approval_status VARCHAR(16) NOT NULL DEFAULT 'approved'",
    ],
  },
  {
    version: "0004-brands-launch-conn-endpoint",
    note: "品牌托管实例启动命令",
    stmts: [
      "ALTER TABLE agent_brands ADD COLUMN launch_cmd VARCHAR(512) NULL",
      "ALTER TABLE agent_brands ADD COLUMN conn_type VARCHAR(16) NOT NULL DEFAULT 'stdio'",
      "ALTER TABLE agent_brands ADD COLUMN endpoint VARCHAR(512) NULL",
    ],
  },
  {
    version: "0005-agents-is-manager",
    note: "群组编排：管理者标记（展示用，权限以 agent_groups.manager_agent_id 为准）",
    stmts: ["ALTER TABLE agents ADD COLUMN is_manager TINYINT(1) NOT NULL DEFAULT 0"],
  },
  {
    version: "0006-sessions-workdir",
    note: "会话绑定工作目录",
    stmts: ["ALTER TABLE sessions ADD COLUMN workdir VARCHAR(512) NULL"],
  },
  {
    version: "0007-session-history-summary",
    note: "会话消息数量、短摘要与历史版本；一次性回填已有历史",
    stmts: [
      "ALTER TABLE sessions ADD COLUMN message_count BIGINT NOT NULL DEFAULT 0",
      "ALTER TABLE sessions ADD COLUMN preview VARCHAR(96) NOT NULL DEFAULT ''",
      "ALTER TABLE sessions ADD COLUMN history_version BIGINT NOT NULL DEFAULT 1",
      "ALTER TABLE sessions ADD COLUMN last_message_id VARCHAR(64) NULL",
      "ALTER TABLE sessions ADD COLUMN last_message_role VARCHAR(16) NULL",
      "ALTER TABLE sessions ADD COLUMN last_message_at BIGINT NULL",
    ],
  },
  {
    version: "0008-organization-directory",
    note: "组织通讯录：自动补齐真人身份，管理员明确发布数字员工",
    stmts: [
      `CREATE TABLE IF NOT EXISTS organization_directory (
        employee_id VARCHAR(64) PRIMARY KEY,
        user_id VARCHAR(64) NULL UNIQUE,
        agent_id VARCHAR(128) NULL UNIQUE,
        owner_id VARCHAR(64) NULL,
        display_name VARCHAR(128) NOT NULL,
        department VARCHAR(255) NOT NULL DEFAULT '',
        position VARCHAR(64) NOT NULL DEFAULT '',
        KEY idx_directory_owner (owner_id),
        CHECK ((user_id IS NOT NULL AND agent_id IS NULL AND owner_id IS NULL)
           OR (user_id IS NULL AND agent_id IS NOT NULL AND owner_id IS NOT NULL))
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
      INSERT_HUMAN_PROFILES,
    ],
  },
  {
    version: "0009-persistent-pairing",
    note: "持久化设备接入申请与审批结果，已配对密钥绑定连接器",
    stmts: [
      "ALTER TABLE device_keys ADD COLUMN connector_id VARCHAR(128) NULL",
      `CREATE TABLE IF NOT EXISTS connector_pair_requests (
        id VARCHAR(64) PRIMARY KEY,
        code_id VARCHAR(64) NOT NULL UNIQUE,
        owner_id VARCHAR(64) NOT NULL,
        connector_id VARCHAR(128) NOT NULL,
        reserved_connector VARCHAR(128) NULL UNIQUE,
        claim_hash CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NULL UNIQUE,
        status VARCHAR(16) NOT NULL,
        paired_at BIGINT NOT NULL,
        expires_at BIGINT NOT NULL,
        platform TEXT NULL,
        version VARCHAR(128) NULL,
        ip VARCHAR(128) NULL,
        KEY idx_pending_pairings (status, expires_at),
        KEY idx_pair_request_owner (owner_id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
    ],
  },
  {
    version: "0010-account-access-approval",
    note: "按账号配置新设备和新实例自动接入，默认人工审批",
    stmts: ["ALTER TABLE users ADD COLUMN auto_approve_access TINYINT(1) NOT NULL DEFAULT 0"],
  },
  {
    version: "0011-agent-communication",
    note: "直连实例专属密钥、数字员工收件箱与任务回执",
    stmts: PEER_SCHEMA,
  },
  {
    version: "0012-relationship-indexes",
    note: "补齐应用层关联清理使用的普通索引",
    stmts: [],
  },
];

// Reuse indexes left by earlier releases regardless of their physical names.
// A deployment interrupted after one ALTER can safely restart the migration.
async function ensureRelationshipIndexes(conn: mysql.PoolConnection) {
  const required = [
    ["organization_directory", "owner_id", "idx_directory_owner"],
    ["connector_pair_requests", "owner_id", "idx_pair_request_owner"],
    ["agent_endpoints", "owner_id", "idx_endpoint_owner"],
    ["device_keys", "agent_identity", "idx_device_identity"],
    ["peer_tasks", "target_identity", "peer_task_target"],
  ];
  const [rows] = await conn.query(`SELECT TABLE_NAME, COLUMN_NAME FROM information_schema.STATISTICS
    WHERE TABLE_SCHEMA=DATABASE() AND SEQ_IN_INDEX=1 AND SUB_PART IS NULL AND TABLE_NAME IN (?)`,
    [required.map(([table]) => table)]);
  const covered = new Set((rows as { TABLE_NAME: string; COLUMN_NAME: string }[])
    .map(row => row.TABLE_NAME + "." + row.COLUMN_NAME));
  for (const [table, column, index] of required) {
    if (!covered.has(table + "." + column)) {
      await conn.query("ALTER TABLE ?? ADD INDEX ?? (??)", [table, index, column]);
    }
  }
}

export class Db {
  private pool: mysql.Pool;

  constructor(url: string) {
    this.pool = mysql.createPool({ uri: url, connectionLimit: 10, timezone: "Z" });
  }

  // 事务助手：多语句删除/级联清理必须原子——中途失败整体回滚，不再留孤儿数据
  // （此前的"DELETE 会话再 DELETE 消息"两步分离，崩溃窗口会留永久孤儿消息行）
  async withTransaction<T>(fn: (conn: mysql.PoolConnection) => Promise<T>): Promise<T> {
    const conn = await this.pool.getConnection();
    try {
      await conn.beginTransaction();
      const result = await fn(conn);
      await conn.commit();
      return result;
    } catch (e) {
      try { await conn.rollback(); } catch { /* 连接已断 */ }
      throw e;
    } finally {
      conn.release();
    }
  }

  // 已应用迁移清单（运维排查用）
  async listMigrations(): Promise<{ version: string; applied_at: number; note: string | null }[]> {
    const [rows] = await this.pool.query(
      "SELECT version, applied_at, note FROM schema_migrations ORDER BY version ASC");
    return rows as { version: string; applied_at: number; note: string | null }[];
  }

  async init(): Promise<void> {
    for (const stmt of SCHEMA.split(";").map((s) => s.trim()).filter((s) => s !== "")) {
      await this.pool.query(stmt);
    }
    // 版本化迁移：schema_migrations 记录已应用版本，新迁移只跑一次。
    // 历史条目（0001~0006）沿用 ALTER 的 1060 幂等语义——从任意旧版本二进制升级
    // 上来的库都能安全收编进版本表；此后的新迁移应写成一次性 SQL，失败即报错。
    await this.pool.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      version VARCHAR(64) PRIMARY KEY,
      applied_at BIGINT NOT NULL,
      note VARCHAR(255) NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
    // Multiple gateway instances may start together. Keep migration bookkeeping
    // and the one-time history backfill serialized for this database only.
    const migration = await this.pool.getConnection();
    let locked = false;
    try {
      const [lockRows] = await migration.query("SELECT GET_LOCK(CONCAT('ywm-schema-', LEFT(SHA2(DATABASE(), 256), 48)), 60) AS locked");
      locked = Number((lockRows as { locked: number | null }[])[0]?.locked) === 1;
      if (!locked) throw new Error("could not acquire schema migration lock");
      const [appliedRows] = await migration.query("SELECT version FROM schema_migrations");
      const applied = new Set((appliedRows as { version: string }[]).map((r) => r.version));
      for (const m of MIGRATIONS) {
        if (applied.has(m.version)) continue;
        for (const stmt of m.stmts) {
          try {
            await migration.query(stmt);
          } catch (e) {
            if ((e as { errno?: number }).errno !== 1060) throw e; // Interrupted/fresh-schema ALTERs are retryable.
          }
        }
        if (m.version === "0007-session-history-summary") await this.backfillSessionSummaries();
        if (m.version === "0012-relationship-indexes") await ensureRelationshipIndexes(migration);
        await migration.query(
          "INSERT INTO schema_migrations (version, applied_at, note) VALUES (?, ?, ?)",
          [m.version, Date.now(), m.note],
        );
      }
    } finally {
      if (locked) await migration.query("SELECT RELEASE_LOCK(CONCAT('ywm-schema-', LEFT(SHA2(DATABASE(), 256), 48)))").catch(() => {});
      migration.release();
    }
    await this.pool.query("UPDATE users SET role = 'admin' WHERE name = 'admin' AND role <> 'admin'");
  }

  private async backfillSessionSummaries(): Promise<void> {
    let cursor = "";
    for (;;) {
      const [rows] = await this.pool.query(
        "SELECT id, owner_id FROM sessions WHERE id > ? ORDER BY id LIMIT 256", [cursor]);
      const sessions = rows as { id: string; owner_id: string }[];
      for (const session of sessions) {
        await this.withTransaction(async (conn) => {
          const [lockedRows] = await conn.query(
            "SELECT id FROM sessions WHERE id = ? AND owner_id = ? FOR UPDATE", [session.id, session.owner_id]);
          if ((lockedRows as { id: string }[]).length === 0) return;
          const [counts] = await conn.query(
            "SELECT COUNT(*) AS n FROM messages WHERE session_id = ? AND owner_id = ?", [session.id, session.owner_id]);
          const [lastRows] = await conn.query(
            "SELECT id, role, content, created_at FROM messages WHERE session_id = ? AND owner_id = ? ORDER BY created_at DESC, id DESC LIMIT 1",
            [session.id, session.owner_id]);
          const last = (lastRows as Pick<DbMessage, "id" | "role" | "content" | "created_at">[])[0];
          await conn.query(
            "UPDATE sessions SET message_count = ?, preview = ?, last_message_id = ?, last_message_role = ?, last_message_at = ? WHERE id = ? AND owner_id = ?",
            [Number((counts as { n: number }[])[0]?.n ?? 0), last ? storedPreview(last.role, last.content) : "",
              last?.id ?? null, last?.role ?? null, last?.created_at ?? null, session.id, session.owner_id]);
        });
      }
      if (sessions.length < 256) return;
      cursor = sessions[sessions.length - 1].id;
    }
  }

  async close(): Promise<void> {
    await this.pool.end();
  }

  async ping(): Promise<boolean> {
    try {
      await this.pool.query("SELECT 1");
      return true;
    } catch {
      return false;
    }
  }

  async getUserByName(name: string): Promise<DbUser | undefined> {
    const [rows] = await this.pool.query("SELECT * FROM users WHERE name = ?", [name]);
    return (rows as DbUser[])[0];
  }

  async getUserById(id: string): Promise<DbUser | undefined> {
    const [rows] = await this.pool.query("SELECT * FROM users WHERE id = ?", [id]);
    return (rows as DbUser[])[0];
  }

  async createUser(user: { id: string; name: string; password_hash: string; role?: string; employee_id?: string | null; display_name?: string | null }): Promise<void> {
    await this.withTransaction(async (conn) => {
      await conn.query(
        "INSERT INTO users (id, name, password_hash, role, created_at, employee_id, display_name) VALUES (?, ?, ?, ?, ?, ?, ?)",
        [user.id, user.name, user.password_hash, user.role ?? "user", Date.now(), user.employee_id ?? null, user.display_name ?? null],
      );
      await conn.query(INSERT_HUMAN_PROFILES + " AND u.id = ?", [user.id]);
    });
  }

  async getUserByEmployeeID(employeeID: string): Promise<DbUser | undefined> {
    const [rows] = await this.pool.query("SELECT * FROM users WHERE employee_id = ?", [employeeID]);
    return (rows as DbUser[])[0];
  }

  async listUsers(): Promise<DbUser[]> {
    const [rows] = await this.pool.query("SELECT * FROM users ORDER BY created_at ASC");
    return rows as DbUser[];
  }

  async setUserDisabled(id: string, disabled: boolean): Promise<boolean> {
    return this.withTransaction(async (conn) => {
      const [res] = await conn.query("UPDATE users SET disabled = ? WHERE id = ?", [disabled ? 1 : 0, id]);
      if (disabled) {
        await conn.query("DELETE FROM organization_directory WHERE owner_id = ?", [id]);
        await conn.query("UPDATE connector_pair_requests SET status = 'revoked', reserved_connector = NULL WHERE owner_id = ? AND status = 'pending'", [id]);
      }
      return (res as mysql.ResultSetHeader).affectedRows > 0;
    });
  }

  async setUserPassword(id: string, passwordHash: string): Promise<boolean> {
    const [res] = await this.pool.query("UPDATE users SET password_hash = ? WHERE id = ?", [passwordHash, id]);
    return (res as mysql.ResultSetHeader).affectedRows > 0;
  }

  // Account and instance writers hold a shared parent lock until their child
  // insert commits. Removal takes the same locks exclusively, from the top down.
  private async lockOwner(conn: mysql.PoolConnection, id: string): Promise<void> {
    const [rows] = await conn.query("SELECT id FROM users WHERE id=? LOCK IN SHARE MODE", [id]);
    if ((rows as {id:string}[])[0]?.id !== id) throw new Error("account unavailable");
  }

  private async detachAgentData(conn: mysql.PoolConnection, ids: string[]): Promise<void> {
    if (!ids.length) return;
    const [endpoints] = await conn.query(
      "SELECT identity FROM agent_endpoints WHERE agent_id IN (?) ORDER BY identity FOR UPDATE", [ids]);
    const identities = (endpoints as {identity:string}[]).map(row => row.identity);
    if (identities.length) {
      // Match both directions, including messages/tasks sent by another owner.
      // Join BIGINT thread IDs directly in SQL, never round-trip via JS numbers.
      await conn.query(`DELETE m FROM agent_peer_messages m
        JOIN agent_message_threads t ON t.id=m.thread_id
        WHERE t.endpoint_a IN (?) OR t.endpoint_b IN (?)`, [identities, identities]);
      await conn.query("DELETE FROM agent_message_threads WHERE endpoint_a IN (?) OR endpoint_b IN (?)",
        [identities, identities]);
      await conn.query("DELETE FROM peer_tasks WHERE source_identity IN (?) OR target_identity IN (?)",
        [identities, identities]);
      await conn.query("DELETE FROM device_keys WHERE agent_identity IN (?)", [identities]);
      await conn.query("DELETE FROM agent_endpoints WHERE identity IN (?)", [identities]);
    }
    await conn.query("DELETE FROM organization_directory WHERE agent_id IN (?)", [ids]);
    await conn.query("DELETE FROM agent_group_members WHERE agent_id IN (?)", [ids]);
    await conn.query("DELETE FROM agent_group_delegates WHERE agent_id IN (?)", [ids]);
    await conn.query("UPDATE agent_groups SET manager_agent_id=NULL WHERE manager_agent_id IN (?)", [ids]);
  }

  private async lockOwnedAgents(conn: mysql.PoolConnection, id: string): Promise<string[]> {
    const [rows] = await conn.query("SELECT id FROM agents WHERE owner_id=? ORDER BY id FOR UPDATE", [id]);
    return (rows as {id:string}[]).map(row => row.id);
  }

  // All deletion entry points use one transaction. Unlike removing a user,
  // purging owned data leaves the account, human profile and agent rows in place.
  private async clearAccount(id: string, removeAccount: boolean): Promise<void> {
    await this.withTransaction(async conn => {
      const [users] = await conn.query("SELECT id FROM users WHERE id=? FOR UPDATE", [id]);
      const user = (users as {id:string}[])[0];
      if (user && user.id !== id) throw new Error("account identity mismatch");
      if (!user && removeAccount) return;
      const agentIDs = await this.lockOwnedAgents(conn, id);
      await this.detachAgentData(conn, agentIDs);
      await conn.query(`DELETE m FROM direct_messages m JOIN direct_threads t ON t.id=m.thread_id
        WHERE t.user_a=? OR t.user_b=?`, [id,id]);
      await conn.query("DELETE FROM direct_threads WHERE user_a=? OR user_b=?", [id,id]);
      await conn.query("DELETE FROM organization_directory WHERE owner_id=?", [id]);
      await conn.query("DELETE FROM connector_pair_requests WHERE owner_id=?", [id]);
      await conn.query("DELETE FROM device_keys WHERE owner_id=?", [id]);
      await conn.query("DELETE FROM pairing_codes WHERE owner_id=?", [id]);

      // Retain the historical lookup by explicit IDs across older collations.
      const [sessions] = await conn.query("SELECT id FROM sessions WHERE owner_id=? FOR UPDATE", [id]);
      const sessionIDs = (sessions as {id:string}[]).map(s => s.id);
      if (sessionIDs.length) await conn.query("DELETE FROM messages WHERE session_id IN (?)", [sessionIDs]);
      await conn.query("DELETE FROM sessions WHERE owner_id=?", [id]);
      const [groups] = await conn.query("SELECT id FROM agent_groups WHERE owner_id=? FOR UPDATE", [id]);
      const groupIDs = (groups as {id:string}[]).map(g => g.id);
      if (groupIDs.length) {
        await conn.query("DELETE FROM agent_group_members WHERE group_id IN (?)", [groupIDs]);
        await conn.query("DELETE FROM agent_group_delegates WHERE group_id IN (?)", [groupIDs]);
      }
      await conn.query("DELETE FROM agent_groups WHERE owner_id=?", [id]);
      await conn.query("DELETE FROM agent_nicknames WHERE owner_id=?", [id]);
      if (removeAccount) {
        await conn.query("DELETE FROM organization_directory WHERE user_id=?", [id]);
        await conn.query("DELETE FROM agents WHERE owner_id=?", [id]);
        await conn.query("DELETE FROM users WHERE id=?", [id]);
      }
    });
  }

  async deleteUser(id: string): Promise<void> {
    await this.clearAccount(id, true);
  }

  async purgeUserOwnedData(id: string): Promise<void> {
    await this.clearAccount(id, false);
  }

  async deleteUserCompletely(id: string): Promise<void> {
    await this.clearAccount(id, true);
  }


  async touchLastLogin(id: string): Promise<void> {
    await this.pool.query("UPDATE users SET last_login_at = ? WHERE id = ?", [Date.now(), id]);
  }

  async setUserRole(id: string, role: string): Promise<boolean> {
    return this.withTransaction(async (conn) => {
      const [res] = await conn.query("UPDATE users SET role = ? WHERE id = ?", [role, id]);
      if (role !== "admin") await conn.query("DELETE FROM organization_directory WHERE owner_id = ?", [id]);
      return (res as mysql.ResultSetHeader).affectedRows > 0;
    });
  }

  async listUsersPaged(opts: { query?: string; limit: number; offset: number }): Promise<{ users: DbUser[]; total: number }> {
    const where = opts.query ? " WHERE name LIKE ? OR display_name LIKE ?" : "";
    const params: unknown[] = [];
    if (opts.query) params.push(`%${opts.query}%`, `%${opts.query}%`);
    const [rows] = await this.pool.query(
      `SELECT * FROM users${where} ORDER BY created_at ASC LIMIT ? OFFSET ?`,
      [...params, opts.limit, opts.offset],
    );
    const [cnt] = await this.pool.query(`SELECT COUNT(*) AS n FROM users${where}`, params);
    return { users: rows as DbUser[], total: Number((cnt as { n: number }[])[0]?.n ?? 0) };
  }

  // ---------- 组织通讯录 ----------

  async directoryUser(userID: string): Promise<DirectoryEntry | undefined> {
    const [rows] = await this.pool.query(HUMAN_DIRECTORY + " AND u.id = ?", [userID]);
    const row = (rows as DirectoryEntry[])[0];
    return row?.id === userID ? { ...row, employee_id_locked: !!row.employee_id_locked } : undefined;
  }

  async listHumanEmployees(): Promise<DirectoryEntry[]> {
    const [rows] = await this.pool.query(HUMAN_DIRECTORY + " ORDER BY d.department, d.display_name, u.id");
    return (rows as DirectoryEntry[]).map(row => ({ ...row, employee_id_locked: !!row.employee_id_locked }));
  }

  async listDigitalEmployees(): Promise<DigitalEmployee[]> {
    const [rows] = await this.pool.query(DIGITAL_DIRECTORY + " ORDER BY d.department, d.display_name, a.id");
    return rows as DigitalEmployee[];
  }

  async listDirectory(): Promise<DirectoryEntry[]> {
    const [humans, digital] = await Promise.all([this.listHumanEmployees(), this.listDigitalEmployees()]);
    return [...humans, ...digital.map(({ owner_id: _owner, ...entry }) => entry)];
  }

  async getDigitalEmployee(agentID: string): Promise<DigitalEmployee | undefined> {
    const [rows] = await this.pool.query(DIGITAL_DIRECTORY + " AND a.id = ?", [agentID]);
    const row = (rows as DigitalEmployee[])[0];
    return row?.id === agentID ? row : undefined;
  }

  async digitalEmployeeCandidates(): Promise<{ id: string; name: string }[]> {
    const [rows] = await this.pool.query(`SELECT a.id, a.name FROM agents a ${DIGITAL_ELIGIBILITY}
      AND NOT EXISTS (SELECT 1 FROM organization_directory d WHERE d.agent_id = a.id)
      ORDER BY a.name, a.id`);
    return rows as { id: string; name: string }[];
  }

  // Lock the actor and the target for the duration of publication. Revalidate
  // the actual database identity even for an already-authenticated admin socket.
  private async requireDirectoryAdmin(conn: mysql.PoolConnection, actorID: string): Promise<void> {
    const [actors] = await conn.query("SELECT id FROM users WHERE id = ? AND disabled = 0 AND role = 'admin' FOR UPDATE", [actorID]);
    if ((actors as { id: string }[])[0]?.id !== actorID) throw new DirectoryError("仅管理员可以维护组织通讯录");
  }

  async setDirectoryEntry(actorID: string, entry: DirectoryEntry): Promise<void> {
    await this.withTransaction(async (conn) => {
      await this.requireDirectoryAdmin(conn, actorID);
      const fields = [entry.employee_id, entry.display_name, entry.department, entry.position];
      if (entry.kind === "human") {
        const [people] = await conn.query("SELECT id, employee_id FROM users WHERE id = ? AND disabled = 0 FOR UPDATE", [entry.id]);
        const person = (people as Pick<DbUser, "id" | "employee_id">[])[0];
        if (person?.id !== entry.id) throw new DirectoryError("员工不存在或已停用");
        if (person.employee_id && person.employee_id !== entry.employee_id) throw new DirectoryError("统一认证工号不可修改");
        await conn.query(`UPDATE organization_directory SET employee_id = ?, display_name = ?, department = ?, position = ?
          WHERE user_id = ?`, [...fields, person.id]);
      } else {
        const [agents] = await conn.query(`SELECT a.id, a.owner_id FROM agents a ${DIGITAL_ELIGIBILITY}
          AND a.id = ? FOR UPDATE`, [entry.id]);
        const agent = (agents as Pick<DbAgent, "id" | "owner_id">[])[0];
        if (agent?.id !== entry.id) throw new DirectoryError("只能发布启用管理员名下已批准的智能体");
        const [profiles] = await conn.query("SELECT agent_id FROM organization_directory WHERE agent_id = ? FOR UPDATE", [agent.id]);
        // A duplicate employee number must fail, never update another profile.
        if ((profiles as unknown[]).length) {
          await conn.query(`UPDATE organization_directory SET employee_id = ?, display_name = ?, department = ?, position = ?
            WHERE agent_id = ? AND owner_id = ?`, [...fields, agent.id, agent.owner_id]);
        } else {
          await conn.query(`INSERT INTO organization_directory(employee_id, display_name, department, position, agent_id, owner_id)
            VALUES (?, ?, ?, ?, ?, ?)`, [...fields, agent.id, agent.owner_id]);
        }
      }
    });
  }

  async removeDigitalEmployee(actorID: string, agentID: string): Promise<boolean> {
    return this.withTransaction(async (conn) => {
      await this.requireDirectoryAdmin(conn, actorID);
      const [res] = await conn.query("DELETE FROM organization_directory WHERE agent_id = ? AND BINARY agent_id = BINARY ?", [agentID, agentID]);
      return (res as mysql.ResultSetHeader).affectedRows > 0;
    });
  }

  // ---------- agents（管理后台用持久化注册表，实时状态仍以内存/Redis 为准） ----------

  async upsertAgent(a: { id: string; owner_id: string; name: string; platform: string | null; capabilities: string | null;
    status: string; last_ip?: string | null }, source: "registry" | "new-connection" | "known-connection" = "registry"): Promise<void> {
    const now = Date.now();
    await this.withTransaction(async conn => {
      await this.lockOwner(conn, a.owner_id);
      // A delayed socket write must not resurrect a removed endpoint or take
      // back an instance which an operator transferred to another account.
      if (source === "known-connection") {
        await conn.query(`UPDATE agents SET name=?,platform=?,capabilities=?,status=?,last_seen=?,last_ip=?
          WHERE id=? AND owner_id=?`, [a.name,a.platform,a.capabilities,a.status,now,a.last_ip ?? null,a.id,a.owner_id]);
        return;
      }
      await conn.query(
        `INSERT INTO agents (id, owner_id, name, platform, capabilities, status, first_seen, last_seen, last_ip)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE name = VALUES(name), platform = VALUES(platform), capabilities = VALUES(capabilities),
           status = VALUES(status), last_seen = VALUES(last_seen), last_ip = VALUES(last_ip)`,
        [a.id, a.owner_id, a.name, a.platform, a.capabilities, a.status, now, now, a.last_ip ?? null],
      );
      const [rows] = await conn.query("SELECT owner_id FROM agents WHERE id=? FOR UPDATE", [a.id]);
      const current = (rows as {owner_id:string}[])[0];
      if (current.owner_id !== a.owner_id) {
        if (source !== "registry") throw new Error("agent owner changed");
        await this.detachAgentData(conn, [a.id]);
        await conn.query("UPDATE agents SET owner_id=? WHERE id=?", [a.owner_id,a.id]);
      }
    });
  }

  async markAgentOffline(id: string): Promise<void> {
    await this.pool.query("UPDATE agents SET status = 'offline', last_seen = ? WHERE id = ?", [Date.now(), id]);
  }

  async touchAgent(id: string, status: string): Promise<void> {
    await this.pool.query("UPDATE agents SET status = ?, last_seen = ? WHERE id = ?", [status, Date.now(), id]);
  }

  async listAgentsPaged(opts: { ownerID?: string; status?: string; query?: string; limit: number; offset: number }): Promise<{ agents: DbAgent[]; total: number }> {
    const conds: string[] = [];
    const params: unknown[] = [];
    if (opts.ownerID) { conds.push("owner_id = ?"); params.push(opts.ownerID); }
    if (opts.status) { conds.push("status = ?"); params.push(opts.status); }
    if (opts.query) { conds.push("(id LIKE ? OR name LIKE ?)"); params.push(`%${opts.query}%`, `%${opts.query}%`); }
    const where = conds.length ? " WHERE " + conds.join(" AND ") : "";
    const [rows] = await this.pool.query(
      `SELECT * FROM agents${where} ORDER BY last_seen DESC LIMIT ? OFFSET ?`,
      [...params, opts.limit, opts.offset],
    );
    const [cnt] = await this.pool.query(`SELECT COUNT(*) AS n FROM agents${where}`, params);
    return { agents: rows as DbAgent[], total: Number((cnt as { n: number }[])[0]?.n ?? 0) };
  }

  async countAgents(): Promise<number> {
    const [rows] = await this.pool.query("SELECT COUNT(*) AS n FROM agents");
    return Number((rows as { n: number }[])[0]?.n ?? 0);
  }

  async reassignAgent(id: string, newOwnerID: string): Promise<boolean> {
    return this.withTransaction(async conn => {
      await this.lockOwner(conn, newOwnerID);
      const [rows] = await conn.query("SELECT id, owner_id FROM agents WHERE id=? FOR UPDATE", [id]);
      const current = (rows as { id:string; owner_id:string }[])[0];
      if (current?.id !== id) return false;
      if (current.owner_id === newOwnerID) return true;
      await this.detachAgentData(conn, [id]);
      await conn.query("UPDATE agents SET owner_id=? WHERE id=?", [newOwnerID, id]);
      return true;
    });
  }

  async getAgentRow(id: string): Promise<DbAgent | undefined> {
    const [rows] = await this.pool.query(
      "SELECT a.*,e.identity AS agent_identity FROM agents a LEFT JOIN agent_endpoints e ON e.agent_id=a.id WHERE a.id = ?", [id]);
    return (rows as DbAgent[])[0];
  }

  // Directory data and eligibility follow the organization directory.
  // Internal owner and generation IDs must never be exposed to peers.
  async peerProfiles(opts: { id?: string; keyID?: string; scope?: { owner_id: string; employee_id?: string } }) {
    const args: string[] = [];
    let sql = `SELECT e.identity, e.agent_id, e.owner_id, d.employee_id,
      COALESCE(d.display_name, a.name) AS display_name, COALESCE(d.department, '') AS department,
      COALESCE(d.position, '') AS position
      FROM agent_endpoints e JOIN agents a ON a.id=e.agent_id AND a.owner_id=e.owner_id
      JOIN users u ON u.id=e.owner_id AND u.disabled=0
      LEFT JOIN agent_brands b ON b.id=a.brand_id
      LEFT JOIN organization_directory d ON d.agent_id=a.id AND d.owner_id=a.owner_id AND u.role='admin'
      WHERE a.approval_status='approved' AND a.connector_id IS NULL AND (a.brand_id IS NULL OR b.disabled=0)
      AND EXISTS (SELECT 1 FROM device_keys k WHERE k.agent_identity=e.identity AND k.owner_id=e.owner_id AND k.disabled=0`;
    if (opts.keyID) { sql += " AND k.id=?"; args.push(opts.keyID); }
    sql += ")";
    if (opts.id !== undefined) { sql += " AND e.agent_id=?"; args.push(opts.id); }
    if (opts.scope) {
      sql += opts.scope.employee_id ? " AND (e.owner_id=? OR d.agent_id IS NOT NULL)" : " AND e.owner_id=?";
      args.push(opts.scope.owner_id);
    }
    const [rows] = await this.pool.query(sql, args);
    return rows as Array<{ identity: string; agent_id: string; owner_id: string; employee_id: string | null;
      display_name: string; department: string; position: string }>;
  }

  // Both auth and register re-read the current binding. A successful auth
  // does not pin a revoked key or a stale brand until socket close.
  async boundAgentProfile(keyID: string, identity: string, ownerID: string) {
    const [rows] = await this.pool.query(`SELECT a.id AS agent_id, a.name, a.approval_status,
        a.brand_id, b.name AS brand_name,
        CASE WHEN a.brand_id IS NULL THEN a.capabilities ELSE b.capabilities END AS capabilities
      FROM device_keys k
      JOIN users u ON u.id = k.owner_id AND u.disabled = 0
      JOIN agent_endpoints e ON e.identity = k.agent_identity AND e.owner_id = k.owner_id
      JOIN agents a ON a.id = e.agent_id AND a.owner_id = e.owner_id
      LEFT JOIN agent_brands b ON b.id = a.brand_id
      WHERE k.id = ? AND k.agent_identity = ? AND k.owner_id = ? AND k.disabled = 0
        AND k.connector_id IS NULL AND a.connector_id IS NULL
        AND a.approval_status IN ('approved','pending')
        AND (a.brand_id IS NULL OR b.disabled = 0)`,
      [keyID, identity, ownerID]);
    return (rows as {
      agent_id: string; name: string; approval_status: "pending" | "approved";
      brand_id: string | null; brand_name: string | null; capabilities: string | null;
    }[])[0];
  }

  // ---------- agent_brands（品牌目录）与注册审批 ----------

  async countBrands(): Promise<number> {
    const [rows] = await this.pool.query("SELECT COUNT(*) AS n FROM agent_brands");
    return Number((rows as { n: number }[])[0]?.n ?? 0);
  }

  async listBrands(): Promise<DbAgentBrand[]> {
    const [rows] = await this.pool.query("SELECT * FROM agent_brands ORDER BY created_at ASC");
    return rows as DbAgentBrand[];
  }

  async getBrandById(id: string): Promise<DbAgentBrand | undefined> {
    const [rows] = await this.pool.query("SELECT * FROM agent_brands WHERE id = ?", [id]);
    return (rows as DbAgentBrand[])[0];
  }

  async getBrandByName(name: string): Promise<DbAgentBrand | undefined> {
    const [rows] = await this.pool.query("SELECT * FROM agent_brands WHERE name = ?", [name]);
    return (rows as DbAgentBrand[])[0];
  }

  async createBrand(b: { id: string; name: string; description: string; logo_url: string | null; capabilities: string | null; launch_cmd: string | null; conn_type: string; endpoint: string | null }): Promise<void> {
    const now = Date.now();
    await this.pool.query(
      "INSERT INTO agent_brands (id, name, description, logo_url, capabilities, launch_cmd, conn_type, endpoint, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      [b.id, b.name, b.description, b.logo_url, b.capabilities, b.launch_cmd, b.conn_type, b.endpoint, now, now],
    );
  }

  async updateBrand(id: string, b: { name: string; description: string; logo_url: string | null; capabilities: string | null; launch_cmd: string | null; conn_type: string; endpoint: string | null; disabled: boolean }): Promise<boolean> {
    const [res] = await this.pool.query(
      "UPDATE agent_brands SET name = ?, description = ?, logo_url = ?, capabilities = ?, launch_cmd = ?, conn_type = ?, endpoint = ?, disabled = ?, updated_at = ? WHERE id = ?",
      [b.name, b.description, b.logo_url, b.capabilities, b.launch_cmd, b.conn_type, b.endpoint, b.disabled ? 1 : 0, Date.now(), id],
    );
    return (res as mysql.ResultSetHeader).affectedRows > 0;
  }

  async deleteBrand(id: string): Promise<boolean> {
    const [res] = await this.pool.query("DELETE FROM agent_brands WHERE id = ?", [id]);
    return (res as mysql.ResultSetHeader).affectedRows > 0;
  }

  // 页面上分配 agent 实例：选 connector + 品牌，admin 决策即已批准
  async assignAgent(a: { id: string; owner_id: string; name: string; brand_id: string; connector_id: string }): Promise<void> {
    const now = Date.now();
    await this.withTransaction(async conn => {
      await this.lockOwner(conn, a.owner_id);
      await conn.query(
        `INSERT INTO agents (id, owner_id, name, platform, capabilities, status, first_seen, last_seen, brand_id, connector_id, approval_status)
         VALUES (?, ?, ?, NULL, NULL, 'offline', ?, ?, ?, ?, 'approved')`,
        [a.id, a.owner_id, a.name, now, now, a.brand_id, a.connector_id],
      );
    });
  }

  async listConnectorAgents(connectorID: string): Promise<DbAgent[]> {
    const [rows] = await this.pool.query(
      "SELECT * FROM agents WHERE connector_id = ? AND approval_status = 'approved' ORDER BY first_seen ASC", [connectorID]);
    return rows as DbAgent[];
  }

  async unassignAgent(id: string): Promise<boolean> {
    return this.withTransaction(async conn => {
      const [rows] = await conn.query("SELECT id FROM agents WHERE id=? FOR UPDATE", [id]);
      if ((rows as {id:string}[])[0]?.id !== id) return false;
      await this.detachAgentData(conn, [id]);
      await conn.query("DELETE FROM agents WHERE id=?", [id]);
      return true;
    });
  }

  async deleteAgentsByOwner(ownerID: string): Promise<void> {
    await this.withTransaction(async conn => {
      await conn.query("SELECT id FROM users WHERE id=? FOR UPDATE", [ownerID]);
      const ids = await this.lockOwnedAgents(conn, ownerID);
      await this.detachAgentData(conn, ids);
      if (ids.length) await conn.query("DELETE FROM agents WHERE owner_id=?", [ownerID]);
    });
  }

  async setAgentApproval(id: string, status: "approved" | "pending" | "rejected"): Promise<boolean> {
    return this.withTransaction(async (conn) => {
      const [res] = await conn.query("UPDATE agents SET approval_status = ? WHERE id = ?", [status, id]);
      if (status !== "approved") await conn.query("DELETE FROM organization_directory WHERE agent_id = ?", [id]);
      return (res as mysql.ResultSetHeader).affectedRows > 0;
    });
  }

  // Apply the account policy only on first registration. Never reopen a
  // rejected instance or change the decision on an existing request.
  async createRegisteredAgent(a: { id: string; owner_id: string; name: string; brand_id: string | null }) {
    return this.withTransaction(async conn => {
      const [rows] = await conn.query("SELECT auto_approve_access FROM users WHERE id = ? AND disabled = 0 FOR UPDATE", [a.owner_id]);
      const owner = (rows as { auto_approve_access: number }[])[0];
      if (!owner) return undefined;
      const approval = owner.auto_approve_access === 1 ? "approved" : "pending";
      const now = Date.now();
      await conn.query(
        `INSERT INTO agents (id, owner_id, name, platform, capabilities, status, first_seen, last_seen, brand_id, approval_status)
         VALUES (?, ?, ?, NULL, NULL, 'offline', ?, ?, ?, ?)`,
        [a.id, a.owner_id, a.name, now, now, a.brand_id, approval],
      );
      return approval;
    });
  }

  // ---------- device_keys ----------

  async createDeviceKey(k: { id: string; owner_id: string; name: string; key_hash: string }): Promise<void> {
    await this.withTransaction(async conn => {
      await this.lockOwner(conn, k.owner_id);
      await conn.query(
        "INSERT INTO device_keys (id, owner_id, name, key_hash, created_at) VALUES (?, ?, ?, ?, ?)",
        [k.id, k.owner_id, k.name, k.key_hash, Date.now()],
      );
    });
  }

  async listDeviceKeys(ownerID: string): Promise<DbDeviceKey[]> {
    const [rows] = await this.pool.query(
      `SELECT k.*,e.agent_id,a.brand_id,b.name AS brand_name FROM device_keys k
       LEFT JOIN agent_endpoints e ON e.identity=k.agent_identity AND e.owner_id=k.owner_id
       LEFT JOIN agents a ON a.id=e.agent_id AND a.owner_id=e.owner_id
       LEFT JOIN agent_brands b ON b.id=a.brand_id
       WHERE k.owner_id = ? ORDER BY k.created_at DESC`, [ownerID]);
    return rows as DbDeviceKey[];
  }

  async getDeviceKeyByHash(hash: string): Promise<DbDeviceKey | undefined> {
    const [rows] = await this.pool.query("SELECT * FROM device_keys WHERE key_hash = ?", [hash]);
    return (rows as DbDeviceKey[])[0];
  }

  async setDeviceKeyDisabled(id: string, disabled: boolean): Promise<boolean> {
    return this.withTransaction(async conn => {
      const [res] = await conn.query("UPDATE device_keys SET disabled = ? WHERE id = ?", [disabled ? 1 : 0, id]);
      if (disabled) await conn.query("UPDATE connector_pair_requests SET status = 'revoked', reserved_connector = NULL WHERE id = ? AND status = 'approved'", [id]);
      return (res as mysql.ResultSetHeader).affectedRows > 0;
    });
  }

  async touchDeviceKeyUsed(id: string): Promise<void> {
    await this.pool.query("UPDATE device_keys SET last_used_at = ? WHERE id = ?", [Date.now(), id]);
  }

  // ---------- pairing_codes（一次性接入码，owner 在生成时绑定） ----------

  async createPairingCode(c: { id: string; owner_id: string; code_hash: string; expires_at: number }): Promise<void> {
    await this.withTransaction(async conn => {
      await this.lockOwner(conn, c.owner_id);
      await conn.query(
        "INSERT INTO pairing_codes (id, owner_id, code_hash, expires_at, created_at) VALUES (?, ?, ?, ?, ?)",
        [c.id, c.owner_id, c.code_hash, c.expires_at, Date.now()],
      );
    });
  }

  async getPairingCodeByHash(hash: string): Promise<DbPairingCode | undefined> {
    const [rows] = await this.pool.query("SELECT * FROM pairing_codes WHERE code_hash = ?", [hash]);
    return (rows as DbPairingCode[])[0];
  }

  async listPairingCodes(ownerID: string): Promise<DbPairingCode[]> {
    const [rows] = await this.pool.query(
      "SELECT * FROM pairing_codes WHERE owner_id = ? ORDER BY created_at DESC", [ownerID]);
    return rows as DbPairingCode[];
  }

  async markPairingCodeUsed(id: string): Promise<void> {
    await this.pool.query("UPDATE pairing_codes SET used_at = ? WHERE id = ?", [Date.now(), id]);
  }

  async deletePairingCode(id: string): Promise<boolean> {
    return this.withTransaction(async conn => {
      const [res] = await conn.query("DELETE FROM pairing_codes WHERE id = ?", [id]);
      await conn.query("UPDATE connector_pair_requests SET status = 'revoked', reserved_connector = NULL WHERE code_id = ? AND status = 'pending'", [id]);
      return (res as mysql.ResultSetHeader).affectedRows > 0;
    });
  }

  async listSessions(ownerID: string, agentID?: string): Promise<DbSession[]> {
    const select = "SELECT s.* FROM sessions s";
    if (agentID) {
      const [rows] = await this.pool.query(
        select + " WHERE s.owner_id = ? AND s.agent_id = ? ORDER BY s.updated_at DESC",
        [ownerID, agentID],
      );
      return rows as DbSession[];
    }
    const [rows] = await this.pool.query(
      select + " WHERE s.owner_id = ? ORDER BY s.updated_at DESC",
      [ownerID],
    );
    return rows as DbSession[];
  }

  // Compatibility for older callers: return only a small preview-shaped body.
  // The directory never rereads full messages or repeats multi-MB reply bodies.
  async listLastMessages(ownerID: string): Promise<{ session_id: string; role: string; content: string }[]> {
    const [rows] = await this.pool.query(
      "SELECT id AS session_id, last_message_role AS role, preview FROM sessions WHERE owner_id = ? AND last_message_id IS NOT NULL", [ownerID],
    );
    return (rows as { session_id: string; role: string; preview: string }[]).map((row) => ({
      session_id: row.session_id,
      role: row.role,
      content: JSON.stringify(row.role === "user" ? { text: row.preview }
        : { chunks: [{ type: "text", text: row.preview }] }),
    }));
  }

  // A private adapter may announce commands before its session is saved.
  // A published adapter cannot expose another caller's session to its host.
  async canSendSessionCapabilities(ownerID: string, agentID: string, sessionID: string): Promise<boolean> {
    const [rows] = await this.pool.query(
      `SELECT 1 WHERE NOT EXISTS (SELECT 1 FROM organization_directory WHERE agent_id = ?)
       AND NOT EXISTS (SELECT 1 FROM sessions WHERE id = ? AND (owner_id <> ? OR agent_id <> ?))`,
      [agentID, sessionID, ownerID, agentID]);
    return (rows as unknown[]).length > 0;
  }

  async getSession(ownerID: string, id: string): Promise<DbSession | undefined> {
    const [rows] = await this.pool.query(
      "SELECT * FROM sessions WHERE id = ? AND owner_id = ?", [id, ownerID]);
    return (rows as DbSession[])[0];
  }

  async createSession(s: { id: string; owner_id: string; agent_id: string; title: string; workdir?: string | null }): Promise<DbSession> {
    const now = Date.now();
    await this.pool.query(
      "INSERT INTO sessions (id, owner_id, agent_id, title, workdir, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      [s.id, s.owner_id, s.agent_id, s.title, s.workdir ?? null, now, now],
    );
    return { ...s, workdir: s.workdir ?? null, created_at: now, updated_at: now,
      message_count: 0, preview: "", history_version: 1, last_message_id: null, last_message_role: null, last_message_at: null };
  }

  async renameSession(ownerID: string, id: string, title: string): Promise<boolean> {
    const [res] = await this.pool.query(
      "UPDATE sessions SET title = ?, updated_at = GREATEST(updated_at, ?), history_version = history_version + 1 WHERE id = ? AND owner_id = ? AND NOT (CAST(title AS BINARY) <=> CAST(? AS BINARY))",
      [title, Date.now(), id, ownerID, title],
    );
    return (res as mysql.ResultSetHeader).affectedRows > 0 || !!(await this.getSession(ownerID, id));
  }

  // 会话绑定/解绑工作目录（空串 = 清除）
  async setSessionWorkdir(ownerID: string, id: string, workdir: string | null): Promise<boolean> {
    const [res] = await this.pool.query(
      "UPDATE sessions SET workdir = ?, updated_at = GREATEST(updated_at, ?), history_version = history_version + 1 WHERE id = ? AND owner_id = ? AND NOT (CAST(workdir AS BINARY) <=> CAST(? AS BINARY))",
      [workdir, Date.now(), id, ownerID, workdir],
    );
    return (res as mysql.ResultSetHeader).affectedRows > 0 || !!(await this.getSession(ownerID, id));
  }

  async touchSession(id: string, updatedAt: number): Promise<void> {
    await this.pool.query("UPDATE sessions SET updated_at = ? WHERE id = ? AND updated_at < ?", [updatedAt, id, updatedAt]);
  }

  // 会话与消息同事务删除：两步分离的崩溃窗口会留永久孤儿消息行
  async deleteSession(ownerID: string, id: string): Promise<boolean> {
    return this.withTransaction(async (conn) => {
      const [res] = await conn.query(
        "DELETE FROM sessions WHERE id = ? AND owner_id = ?", [id, ownerID]);
      if ((res as mysql.ResultSetHeader).affectedRows === 0) return false;
      await conn.query("DELETE FROM messages WHERE session_id = ?", [id]);
      return true;
    });
  }

  // 保留策略用：找出更新时间早于 cutoff 的会话
  async listOldSessions(cutoffMs: number): Promise<DbSession[]> {
    const [rows] = await this.pool.query(
      "SELECT * FROM sessions WHERE updated_at < ? ORDER BY updated_at ASC LIMIT 1000", [cutoffMs]);
    return rows as DbSession[];
  }

  // before 为毫秒时间戳（游标分页：取早于该时间的 limit 条，按时间正序返回）
  async listMessages(ownerID: string, sessionID: string, limit: number, before?: number, beforeID?: string): Promise<DbMessage[]> {
    const params: unknown[] = [sessionID, ownerID];
    let sql = "SELECT * FROM (SELECT * FROM messages WHERE session_id = ? AND owner_id = ?";
    if (before !== undefined) {
      if (beforeID) {
        sql += " AND (created_at < ? OR (created_at = ? AND id < ?))";
        params.push(before, before, beforeID);
      } else {
        sql += " AND created_at < ?";
        params.push(before);
      }
    }
    sql += " ORDER BY created_at DESC, id DESC LIMIT ?) AS recent ORDER BY created_at ASC, id ASC";
    params.push(limit);
    const [rows] = await this.pool.query(sql, params);
    return rows as DbMessage[];
  }

  async appendMessage(m: Omit<DbMessage, "created_at"> & { created_at?: number }): Promise<void> {
    await this.withTransaction(async (conn) => {
      // Serialize with deletion and never create an orphan message after a late done.
      const [sessions] = await conn.query("SELECT id, last_message_at FROM sessions WHERE id = ? AND owner_id = ? FOR UPDATE", [m.session_id, m.owner_id]);
      const session = (sessions as Pick<DbSession, "id" | "last_message_at">[])[0];
      if (!session) throw new Error("session not found");
      const [existing] = await conn.query("SELECT * FROM messages WHERE id = ?", [m.id]);
      const prior = (existing as DbMessage[])[0];
      if (prior) {
        if (prior.owner_id === m.owner_id && prior.session_id === m.session_id && prior.role === m.role && prior.content === m.content) return;
        throw new Error("message id already used");
      }
      // Completion and the originating user message can share a millisecond.
      // Allocate a strictly increasing timestamp under the session row lock so
      // their chronological order cannot flip when IDs are used as a cursor.
      const lastAt = Number(session.last_message_at ?? 0);
      const createdAt = Math.max(m.created_at ?? Date.now(), lastAt + 1);
      await conn.query(
        "INSERT INTO messages (id, session_id, owner_id, agent_id, role, content, task_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        [m.id, m.session_id, m.owner_id, m.agent_id, m.role, m.content, m.task_id, createdAt],
      );
      await conn.query(
        "UPDATE sessions SET message_count = message_count + 1, preview = ?, last_message_id = ?, last_message_role = ?, last_message_at = ?, updated_at = GREATEST(updated_at, ?), history_version = history_version + 1 WHERE id = ? AND owner_id = ?",
        [storedPreview(m.role, m.content), m.id, m.role, createdAt, createdAt, m.session_id, m.owner_id],
      );
    });
  }

  async clearSessionMessages(ownerID: string, id: string): Promise<boolean> {
    return this.withTransaction(async (conn) => {
      const [rows] = await conn.query("SELECT id FROM sessions WHERE id = ? AND owner_id = ? FOR UPDATE", [id, ownerID]);
      if ((rows as { id: string }[]).length === 0) return false;
      await conn.query("DELETE FROM messages WHERE session_id = ? AND owner_id = ?", [id, ownerID]);
      await conn.query(
        "UPDATE sessions SET message_count = 0, preview = '', last_message_id = NULL, last_message_role = NULL, last_message_at = NULL, updated_at = GREATEST(updated_at, ?), history_version = history_version + 1 WHERE id = ? AND owner_id = ?",
        [Date.now(), id, ownerID]);
      return true;
    });
  }

  // 返回该会话消息总数（页面"加载更早"需要知道剩余量）
  async countMessages(ownerID: string, sessionID: string): Promise<number> {
    const [rows] = await this.pool.query(
      "SELECT message_count AS n FROM sessions WHERE id = ? AND owner_id = ?",
      [sessionID, ownerID],
    );
    return Number((rows as { n: number }[])[0]?.n ?? 0);
  }

  // ---------- agent_groups（群组多 agent 沟通） ----------

  async createGroup(g: { id: string; owner_id: string; name: string; manager_agent_id: string | null }): Promise<DbGroup> {
    const now = Date.now();
    await this.pool.query(
      "INSERT INTO agent_groups (id, owner_id, name, manager_agent_id, created_at) VALUES (?, ?, ?, ?, ?)",
      [g.id, g.owner_id, g.name, g.manager_agent_id, now],
    );
    return { ...g, created_at: now };
  }

  async getGroup(ownerID: string, id: string): Promise<DbGroup | undefined> {
    const [rows] = await this.pool.query(
      "SELECT * FROM agent_groups WHERE id = ? AND owner_id = ?", [id, ownerID]);
    return (rows as DbGroup[])[0];
  }

  async listGroups(ownerID: string): Promise<DbGroup[]> {
    const [rows] = await this.pool.query(
      "SELECT * FROM agent_groups WHERE owner_id = ? ORDER BY created_at ASC", [ownerID]);
    return rows as DbGroup[];
  }

  async renameGroup(ownerID: string, id: string, name: string): Promise<boolean> {
    const [res] = await this.pool.query(
      "UPDATE agent_groups SET name = ? WHERE id = ? AND owner_id = ?", [name, id, ownerID]);
    return (res as mysql.ResultSetHeader).affectedRows > 0;
  }

  async setGroupManager(ownerID: string, id: string, managerAgentID: string | null): Promise<boolean> {
    const [res] = await this.pool.query(
      "UPDATE agent_groups SET manager_agent_id = ? WHERE id = ? AND owner_id = ?", [managerAgentID, id, ownerID]);
    return (res as mysql.ResultSetHeader).affectedRows > 0;
  }

  // 群组与成员同事务删除（同 deleteSession 的原子性理由）
  async deleteGroup(ownerID: string, id: string): Promise<boolean> {
    return this.withTransaction(async (conn) => {
      const [res] = await conn.query(
        "DELETE FROM agent_groups WHERE id = ? AND owner_id = ?", [id, ownerID]);
      if ((res as mysql.ResultSetHeader).affectedRows === 0) return false;
      await conn.query("DELETE FROM agent_group_members WHERE group_id = ?", [id]);
      return true;
    });
  }

  async addGroupMember(groupID: string, agentID: string): Promise<void> {
    await this.pool.query(
      "INSERT IGNORE INTO agent_group_members (group_id, agent_id, added_at) VALUES (?, ?, ?)",
      [groupID, agentID, Date.now()],
    );
  }

  async removeGroupMember(groupID: string, agentID: string): Promise<boolean> {
    const [res] = await this.pool.query(
      "DELETE FROM agent_group_members WHERE group_id = ? AND agent_id = ?", [groupID, agentID]);
    return (res as mysql.ResultSetHeader).affectedRows > 0;
  }

  async listGroupMembers(groupID: string): Promise<string[]> {
    const [rows] = await this.pool.query(
      "SELECT agent_id FROM agent_group_members WHERE group_id = ? ORDER BY added_at ASC", [groupID]);
    return (rows as { agent_id: string }[]).map((r) => r.agent_id);
  }

  // Check current membership, approval and ownership in one snapshot before sending group content.
  async groupRoutes(ownerID: string, groupID: string, ids: string[]) {
    if (!ids.length) return [];
    const [rows] = await this.pool.query(
      `SELECT a.id, e.identity AS agent_identity, (g.manager_agent_id = a.id OR d.agent_id IS NOT NULL) AS can_invoke
       FROM agent_groups g JOIN agent_group_members m ON m.group_id = g.id
       JOIN agents a ON a.id = m.agent_id AND a.owner_id = g.owner_id
       JOIN users u ON u.id = g.owner_id AND u.disabled = 0
       LEFT JOIN agent_group_delegates d ON d.group_id = g.id AND d.agent_id = a.id
       LEFT JOIN agent_endpoints e ON e.agent_id = a.id
       LEFT JOIN agent_brands b ON b.id = a.brand_id
       WHERE g.id = ? AND g.owner_id = ? AND a.id IN (?) AND a.approval_status = 'approved'
         AND (a.brand_id IS NULL OR b.disabled = 0)`, [groupID, ownerID, ids]);
    return rows as { id: string; agent_identity: string | null; can_invoke: number | null }[];
  }

  // ---------- agent_group_delegates（群编排授权：管理者之外可发起 invoke 的成员） ----------

  // 整组替换（事务）：agent_ids 须为群成员（调用方校验），去重
  async setGroupDelegates(groupID: string, agentIDs: string[]): Promise<void> {
    const now = Date.now();
    const uniq = [...new Set(agentIDs)];
    await this.withTransaction(async (conn) => {
      await conn.query("DELETE FROM agent_group_delegates WHERE group_id = ?", [groupID]);
      for (const id of uniq) {
        await conn.query(
          "INSERT INTO agent_group_delegates (group_id, agent_id, added_at) VALUES (?, ?, ?)",
          [groupID, id, now]);
      }
    });
  }

  async listGroupDelegates(groupID: string): Promise<string[]> {
    const [rows] = await this.pool.query(
      "SELECT agent_id FROM agent_group_delegates WHERE group_id = ? ORDER BY added_at ASC", [groupID]);
    return (rows as { agent_id: string }[]).map((r) => r.agent_id);
  }

  async removeGroupDelegate(groupID: string, agentID: string): Promise<void> {
    await this.pool.query(
      "DELETE FROM agent_group_delegates WHERE group_id = ? AND agent_id = ?", [groupID, agentID]);
  }

  // ---------- orchestration_runs（编排子任务 durable run tree） ----------

  async createRun(r: Omit<DbOrchestrationRun, "error" | "ended_at">): Promise<void> {
    await this.pool.query(
      "INSERT INTO orchestration_runs (id, owner_id, group_id, parent_task_id, invoker_agent_id, target_agent_id, invocation_id, session_id, instance_id, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'running', ?)",
      [r.id, r.owner_id, r.group_id, r.parent_task_id, r.invoker_agent_id, r.target_agent_id, r.invocation_id ?? null, r.session_id, r.instance_id, r.created_at],
    );
  }

  // 终态只从 running 迁出（终态后到达的迟到信号不覆盖：先 cancelled 后 agent 补 done 不改成 completed）
  async finishRun(id: string, status: string, error: string | null, endedAt: number, ownerID?: string): Promise<boolean> {
    const [res] = await this.pool.query(
      "UPDATE orchestration_runs SET status = ?, error = ?, ended_at = ? WHERE id = ? AND status = 'running'" +
        (ownerID !== undefined ? " AND owner_id = ?" : ""),
      ownerID !== undefined ? [status, error, endedAt, id, ownerID] : [status, error, endedAt, id]);
    return (res as mysql.ResultSetHeader).affectedRows > 0;
  }

  // 启动恢复：本实例残留的 running（进程重启丢内存态）与孤儿 running（实例消失再也等不到终态）
  async recoverRuns(instanceID: string, staleBeforeMs: number, reason: string): Promise<number> {
    const now = Date.now();
    const [res] = await this.pool.query(
      "UPDATE orchestration_runs SET status = 'failed', error = ?, ended_at = ? WHERE status = 'running' AND (instance_id = ? OR created_at < ?)",
      [reason, now, instanceID, staleBeforeMs]);
    return (res as mysql.ResultSetHeader).affectedRows;
  }

  async listRuns(opts: { ownerID?: string; parentTaskID?: string; sessionID?: string; limit?: number }): Promise<DbOrchestrationRun[]> {
    const conds: string[] = [];
    const params: unknown[] = [];
    if (opts.ownerID) { conds.push("owner_id = ?"); params.push(opts.ownerID); }
    if (opts.parentTaskID) { conds.push("parent_task_id = ?"); params.push(opts.parentTaskID); }
    if (opts.sessionID) { conds.push("session_id = ?"); params.push(opts.sessionID); }
    const where = conds.length ? " WHERE " + conds.join(" AND ") : "";
    const [rows] = await this.pool.query(
      `SELECT * FROM orchestration_runs${where} ORDER BY created_at DESC LIMIT ?`,
      [...params, opts.limit ?? 200],
    );
    return rows as DbOrchestrationRun[];
  }

  // ---------- agent_nicknames（用户对自有 agent 的备注名，仅展示用） ----------

  async setNickname(ownerID: string, agentID: string, nickname: string | null): Promise<void> {
    if (nickname === null || nickname === "") {
      await this.pool.query("DELETE FROM agent_nicknames WHERE owner_id = ? AND agent_id = ?", [ownerID, agentID]);
      return;
    }
    await this.pool.query(
      `INSERT INTO agent_nicknames (owner_id, agent_id, nickname, updated_at) VALUES (?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE nickname = VALUES(nickname), updated_at = VALUES(updated_at)`,
      [ownerID, agentID, nickname, Date.now()],
    );
  }

  async listNicknamesForOwner(ownerID: string): Promise<Map<string, string>> {
    const [rows] = await this.pool.query(
      "SELECT agent_id, nickname FROM agent_nicknames WHERE owner_id = ?", [ownerID]);
    return new Map((rows as { agent_id: string; nickname: string }[]).map((r) => [r.agent_id, r.nickname]));
  }

  async listAllNicknames(): Promise<{ owner_id: string; agent_id: string; nickname: string }[]> {
    const [rows] = await this.pool.query("SELECT owner_id, agent_id, nickname FROM agent_nicknames");
    return rows as { owner_id: string; agent_id: string; nickname: string }[];
  }
}
