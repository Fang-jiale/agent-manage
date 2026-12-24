#!/usr/bin/env node
// Standalone MySQL maintenance tool. Keep it out of the gateway entry point.
// Offline build from the repository, using the installed esbuild:
// node_modules/.bin/esbuild scripts/remove-legacy-fks.mjs --bundle --platform=node --format=esm --target=node22 --banner:js="import {createRequire} from 'node:module';const require=createRequire(import.meta.url);" --outfile=remove-legacy-fks.mjs
import { pathToFileURL } from 'node:url';
import mysql from 'mysql2/promise';

// Child table, child column, parent table, parent column. Constraint names are
// server-assigned or operator-defined and never identify a relationship.
const relations = [
    ['direct_threads', 'user_a', 'users', 'id'],
    ['direct_threads', 'user_b', 'users', 'id'],
    ['direct_messages', 'thread_id', 'direct_threads', 'id'],
    ['organization_directory', 'user_id', 'users', 'id'],
    ['organization_directory', 'agent_id', 'agents', 'id'],
    ['organization_directory', 'owner_id', 'users', 'id'],
    ['connector_pair_requests', 'owner_id', 'users', 'id'],
    ['agent_endpoints', 'agent_id', 'agents', 'id'],
    ['agent_endpoints', 'owner_id', 'users', 'id'],
    ['device_keys', 'agent_identity', 'agent_endpoints', 'identity'],
    ['agent_message_threads', 'endpoint_a', 'agent_endpoints', 'identity'],
    ['agent_message_threads', 'endpoint_b', 'agent_endpoints', 'identity'],
    ['agent_peer_messages', 'thread_id', 'agent_message_threads', 'id'],
    ['peer_tasks', 'source_identity', 'agent_endpoints', 'identity'],
    ['peer_tasks', 'target_identity', 'agent_endpoints', 'identity']
];
const known = new Set(relations.map(row => JSON.stringify(row)));
const schemas = new Set(['mysql', 'sys', 'information_schema', 'performance_schema']);
const lockName = "CONCAT('ywm-schema-', LEFT(SHA2(DATABASE(), 256), 48))";
class Stop extends Error {}
function check(condition, message) {
    if (!condition) throw new Stop(message);
}
function identifier(value) {
    check(typeof value === 'string' && value.length > 0 && !value.includes('\0'), '标识符无效');
    return '`' + value.replaceAll('`', '``') + '`';
}
const signature = rows => JSON.stringify(rows.map(row => JSON.stringify(row)).sort());

// Keep every column until the entire key is assembled. Filtering individual
// columns first could collapse a composite key into an apparent single FK.
async function foreignKeys(db, schema) {
    const [rows] = await db.query(`SELECT k.TABLE_SCHEMA AS child_db, k.TABLE_NAME AS child,
        k.CONSTRAINT_NAME AS fk, k.ORDINAL_POSITION AS pos, k.COLUMN_NAME AS col,
        k.REFERENCED_TABLE_SCHEMA AS parent_db, k.REFERENCED_TABLE_NAME AS parent,
        k.REFERENCED_COLUMN_NAME AS ref_col, r.DELETE_RULE AS on_delete, r.UPDATE_RULE AS on_update
      FROM INFORMATION_SCHEMA.KEY_COLUMN_USAGE k
      LEFT JOIN INFORMATION_SCHEMA.REFERENTIAL_CONSTRAINTS r
        ON r.CONSTRAINT_SCHEMA = k.CONSTRAINT_SCHEMA AND r.TABLE_NAME = k.TABLE_NAME
       AND r.CONSTRAINT_NAME = k.CONSTRAINT_NAME
      WHERE k.TABLE_SCHEMA = DATABASE() AND k.CONSTRAINT_SCHEMA = DATABASE()
        AND k.REFERENCED_TABLE_NAME IS NOT NULL
      ORDER BY k.TABLE_NAME, k.CONSTRAINT_NAME, k.ORDINAL_POSITION`);
    const groups = new Map();
    for (const row of rows) {
        check(row.child_db === schema && [row.fk, row.child, row.col, row.parent_db, row.parent,
            row.ref_col, row.on_delete, row.on_update].every(v => typeof v === 'string' && v), '无法完整读取外键元数据');
        const key = JSON.stringify([row.child, row.fk]);
        const group = groups.get(key) ?? [];
        check(Number(row.pos) === group.length + 1, '外键列序号不连续');
        group.push(row);
        groups.set(key, group);
    }
    return [...groups.values()];
}

function plan(groups, schema) {
    const seen = new Set();
    return groups.filter(group => {
        if (group.length !== 1) return false;
        const { child, col, parent_db, parent, ref_col, on_delete, on_update } = group[0];
        const relation = JSON.stringify([child, col, parent, ref_col]);
        if (parent_db !== schema || !known.has(relation) || on_delete !== 'CASCADE' ||
            !['RESTRICT', 'NO ACTION'].includes(on_update)) return false;
        check(!seen.has(relation), '同一已知关系存在多个约束，请人工核实');
        seen.add(relation);
        return true;
    });
}

async function snapshot(db, schema, tables) {
    const counts = {};
    for (const table of tables) {
        const [rows] = await db.query('SELECT CAST(COUNT(*) AS CHAR) AS n FROM ' + identifier(schema) + '.' + identifier(table));
        check(/^\d+$/.test(rows[0]?.n), '无法核验表记录数');
        counts[table] = String(rows[0].n);
    }
    const [indexes] = await db.query(`SELECT TABLE_NAME AS tbl, INDEX_NAME AS idx, NON_UNIQUE, SEQ_IN_INDEX,
         COLUMN_NAME, SUB_PART, COLLATION, INDEX_TYPE, NULLABLE
       FROM INFORMATION_SCHEMA.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN (?)`, [tables]);
    check(tables.every(table => indexes.some(row => row.tbl === table && row.idx === 'PRIMARY')), '索引元数据不完整');
    return { counts, indexes };
}

// DDL commits implicitly in MySQL. Always inspect a fresh plan, run with
// writers stopped, and re-read the complete set before each table change.
export async function removeLegacyForeignKeys(db, { apply = false, report = console.log } = {}) {
    check(typeof apply === 'boolean', '执行模式无效');
    const [[{ schema }]] = await db.query('SELECT DATABASE() AS `schema`');
    check(typeof schema === 'string' && schema && !schemas.has(schema.toLowerCase()), '请选择业务数据库');
    if (apply) {
        const [[lock]] = await db.query('SELECT GET_LOCK(' + lockName + ', 0) AS acquired');
        check(Number(lock.acquired) === 1, '无法取得当前库的迁移锁');
    }
    try {
        let remaining = await foreignKeys(db, schema);
        const targets = plan(remaining, schema);
        report({ mode: apply ? 'apply' : 'plan', database: schema, matched: targets.length,
            preserved: remaining.length - targets.length });
        if (!targets.length) return;
        const byTable = new Map(), tables = new Set();
        for (const [{ child, fk, col, parent, ref_col }] of targets) {
            const keys = byTable.get(child) ?? [];
            keys.push(fk);
            byTable.set(child, keys);
            tables.add(child);
            tables.add(parent);
            report({ table: child, column: col, references: [parent, ref_col], constraint: fk });
        }
        const checked = [...tables].sort();
        const before = await snapshot(db, schema, checked);
        report({ phase: 'before', counts: before.counts, indexColumns: before.indexes.length });
        if (!apply) return;
        const verify = async () => {
            const actual = await foreignKeys(db, schema);
            check(signature(actual) === signature(remaining), '外键清单与计划不符，已停止');
        };
        for (const [table, names] of byTable) {
            await verify();
            const drops = names.map(name => 'DROP FOREIGN KEY ' + identifier(name));
            await db.query('ALTER TABLE ' + identifier(schema) + '.' + identifier(table) + ' ' + drops.join(', '));
            remaining = remaining.filter(([row]) => !(row.child === table && names.includes(row.fk)));
            report({ table, removed: names.length });
        }
        const after = await snapshot(db, schema, checked);
        report({ phase: 'after', counts: after.counts, indexColumns: after.indexes.length });
        check(JSON.stringify(before.counts) === JSON.stringify(after.counts), '处理前后记录数不一致');
        check(signature(before.indexes) === signature(after.indexes), '处理前后索引不一致');
        await verify();
        check(!plan(remaining, schema).length, '仍有目标外键未移除');
        report({ verified: true, removed: targets.length, remaining: 0 });
    } finally {
        if (apply) await db.query('SELECT RELEASE_LOCK(' + lockName + ')');
    }
}

function connectionOptions() {
    const raw = process.env.YWM_MIGRATION_DATABASE_URL;
    check(raw, '请设置独立的 YWM_MIGRATION_DATABASE_URL 环境变量');
    let url;
    try { url = new URL(raw); } catch { throw new Stop('数据库地址格式无效'); }
    check(url.protocol === 'mysql:' && url.hostname && url.username && !url.hash && /^\/[^/]+$/.test(url.pathname),
        '需要包含用户名、主机和数据库名的 MySQL 地址');
    // Never pass untrusted URL flags (debug, multipleStatements, etc.) to the driver.
    check([...url.searchParams.keys()].every(key => ['ssl', 'charset'].includes(key)) &&
        ['true', null].includes(url.searchParams.get('ssl')), '数据库连接参数不受支持');
    const database = decodeURIComponent(url.pathname.slice(1));
    check(database && !/[\/\\\0]/.test(database) && !schemas.has(database.toLowerCase()), '请选择业务数据库');
    return { host: url.hostname.replace(/^\[|\]$/g, ''), port: Number(url.port || 3306),
        user: decodeURIComponent(url.username), password: decodeURIComponent(url.password),
        database, charset: url.searchParams.get('charset') || 'utf8mb4',
        ssl: url.searchParams.has('ssl') ? { rejectUnauthorized: true } : undefined,
        multipleStatements: false, debug: false, connectTimeout: 10000 };
}

async function main() {
    const args = process.argv.slice(2);
    check(!args.length || (args.length === 1 && args[0] === '--apply'), '默认只读。唯一执行参数为 --apply');
    const apply = args.length === 1;
    if (apply) console.error('MySQL DDL 会自动提交。执行前应备份并停止业务写入和其他 DDL，失败后请先重新检查只读计划。');
    const db = await mysql.createConnection(connectionOptions());
    try {
        await removeLegacyForeignKeys(db, { apply, report: value => console.log(JSON.stringify(value)) });
    } finally {
        await db.end();
    }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    main().catch(error => {
        // Never print driver exceptions, SQL, URLs, stack traces or credentials.
        const errno = Number.isInteger(error?.errno) ? ' (MySQL ' + error.errno + ')' : '';
        console.error(error instanceof Stop ? error.message : '操作未完成，请检查数据库权限、连接和迁移状态' + errno);
        process.exitCode = 1;
    });
}
