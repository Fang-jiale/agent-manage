import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import mysql from 'mysql2/promise';
import { removeLegacyForeignKeys } from '../scripts/remove-legacy-fks.mjs';

const script = fileURLToPath(new URL('../scripts/remove-legacy-fks.mjs', import.meta.url));
const schema = 'local`db';
const base = { child_db: schema, child: 'direct_threads', fk: 'renamed`key', pos: 1, col: 'user_a',
    parent_db: schema, parent: 'users', ref_col: 'id', on_delete: 'CASCADE', on_update: 'RESTRICT' };

function fixture(extra = [], failure = '') {
    const statements = [], log = [];
    let keys = [base, ...extra], altered = false, reads = 0;
    const db = {
        async query(sql) {
            statements.push(sql);
            if (sql.startsWith('SELECT DATABASE')) return [[{ schema }]];
            if (sql.startsWith('SELECT GET_LOCK')) return [[{ acquired: failure === 'lock' ? 0 : 1 }]];
            if (sql.startsWith('SELECT RELEASE_LOCK')) return [[]];
            if (sql.includes('INFORMATION_SCHEMA.KEY_COLUMN_USAGE')) {
                if (failure === 'race' && reads++) return [[]];
                return [keys];
            }
            if (sql.startsWith('SELECT CAST(COUNT')) return [[{ n: altered && failure === 'count' ? '2' : '1' }]];
            if (sql.includes('INFORMATION_SCHEMA.STATISTICS')) {
                return [[{ tbl: 'direct_threads', idx: 'PRIMARY' }, { tbl: 'users', idx: 'PRIMARY' },
                    { tbl: 'direct_threads', idx: altered && failure === 'index' ? 'wrong' : 'idx_threads' }]];
            }
            if (sql.startsWith('ALTER TABLE')) {
                altered = true;
                if (failure !== 'residual') keys = failure === 'unrelated' ? [] : extra;
                return [[]];
            }
            assert.fail('unexpected query');
        }
    };
    return { statements, log, run: apply => removeLegacyForeignKeys(db, { apply, report: item => log.push(item) }) };
}

test('dry run only reads metadata and counts; apply quotes names and preserves unrelated relationships', async () => {
    const others = [
        { ...base, fk: 'composite' }, { ...base, fk: 'composite', pos: 2, col: 'partner', ref_col: 'external_id' },
        { ...base, fk: 'cross', parent_db: 'another' },
        { ...base, fk: 'renamed_child', child: 'old_direct_threads' },
        { ...base, fk: 'new_col', col: 'new_user_a' },
        { ...base, fk: 'different', parent: 'accounts' },
        { ...base, fk: 'alternate', ref_col: 'account_id' },
        { ...base, fk: 'restrict', on_delete: 'RESTRICT' },
        { ...base, fk: 'extra_semantics', on_update: 'CASCADE' }
    ];
    const dry = fixture(others);
    await dry.run();
    assert.equal(dry.log[0].matched, 1);
    assert.equal(dry.log[0].preserved, 8);
    assert.ok(dry.statements.every(s => s.startsWith('SELECT') && !s.includes('LOCK(')));
    const execute = fixture(others);
    await execute.run(true);
    assert.deepEqual(execute.statements.filter(s => s.startsWith('ALTER')),
        ['ALTER TABLE `local``db`.`direct_threads` DROP FOREIGN KEY `renamed``key`']);
    assert.deepEqual(execute.log.at(-1), { verified: true, removed: 1, remaining: 0 });
});

test('ambiguous or incomplete metadata, conflicting migration or schema drift prevents DDL', async () => {
    for (const f of [fixture([{ ...base, fk: 'same' }]), fixture([{ ...base, fk: 'missing', pos: 2 }]),
        fixture([{ ...base, fk: 'no-rule', on_delete: null }]), fixture([], 'lock'), fixture([], 'race')]) {
        await assert.rejects(f.run(true));
        assert.ok(!f.statements.some(s => s.startsWith('ALTER')));
    }
});

test('verification errors on changed counts, indexes, missing unrelated keys or residual target keys', async () => {
    for (const reason of ['count', 'index', 'unrelated', 'residual']) {
        const f = fixture([{ ...base, fk: 'outside', col: 'outside' }], reason);
        await assert.rejects(f.run(true));
        assert.ok(f.statements.at(-1).includes('RELEASE_LOCK'));
        assert.ok(!f.log.some(item => item.verified));
    }
});

function cli(url, args = []) {
    const env = { ...process.env, AGENT_MANAGE_DATABASE_URL: 'mysql://ignored:never-used@127.0.0.1:1/ignored' };
    delete env.YWM_MIGRATION_DATABASE_URL;
    if (url) env.YWM_MIGRATION_DATABASE_URL = url;
    return spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', timeout: 20_000, env });
}

test('CLI rejects unknown flags, malformed URLs and debug options without disclosing credentials', () => {
    const raw = 'mysql://qa-name:secret-value@127.0.0.1:1/sample';
    for (const [url, args] of [[undefined, []], [raw, ['--APPLY']], [raw, ['--apply', '--apply']],
        [raw + '?debug=true', []], ['not a url secret-value', []], [raw, []]]) {
        const result = cli(url, args);
        assert.equal(result.status, 1);
        assert.doesNotMatch(result.stdout + result.stderr, /qa-name|secret-value|never-used|mysql:\/\//);
    }
});

// Opt in only for an empty disposable local test database. The operator's
// YWM_MIGRATION_DATABASE_URL is never used as a fixture or passed through.
const testURL = process.env.YWM_FK_TEST_DATABASE_URL ||
    (process.env.YWM_TEST_LEGACY_FKS === '1' ? process.env.AGENT_MANAGE_TEST_DATABASE_URL : '');
test('real MySQL preserves rows, indexes and custom FKs, removes all 15 historic links and reruns cleanly',
    { skip: !testURL }, async () => {
        const url = new URL(testURL);
        assert.equal(url.protocol, 'mysql:');
        assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname));
        assert.ok(!url.search && /^\/ywm_(?:people|fk_test)_[a-zA-Z0-9_]+$/.test(url.pathname));
        const db = await mysql.createConnection(testURL);
        try {
            const [existing] = await db.query('SHOW TABLES');
            assert.equal(existing.length, 0, 'use a fresh, empty scratch database');
            const tables = [
                ['users', 'tenant INT DEFAULT 1, UNIQUE KEY user_tenant(id,tenant)'],
                ['agents', 'name VARCHAR(64)'],
                ['direct_threads', 'user_a INT DEFAULT 1, user_b INT DEFAULT 1, tenant INT DEFAULT 1, ' +
                    'CONSTRAINT `odd``name` FOREIGN KEY (user_a) REFERENCES users(id) ON DELETE CASCADE, ' +
                    'FOREIGN KEY (user_b) REFERENCES users(id) ON DELETE CASCADE, ' +
                    'FOREIGN KEY (user_a,tenant) REFERENCES users(id,tenant) ON DELETE CASCADE'],
                ['direct_messages', 'thread_id INT DEFAULT 1, FOREIGN KEY (thread_id) REFERENCES direct_threads(id) ON DELETE CASCADE'],
                ['organization_directory', 'user_id INT DEFAULT 1, owner_id INT DEFAULT 1, agent_id INT DEFAULT 1, ' +
                    'FOREIGN KEY (owner_id) REFERENCES users(id) ON DELETE CASCADE, ' +
                    'FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE, ' +
                    'FOREIGN KEY (agent_id) REFERENCES agents(id) ON DELETE CASCADE'],
                ['connector_pair_requests', 'owner_id INT DEFAULT 1, FOREIGN KEY (owner_id) REFERENCES users(id) ON DELETE CASCADE'],
                ['agent_endpoints', '`identity` INT UNIQUE DEFAULT 1, agent_id INT DEFAULT 1, owner_id INT DEFAULT 1, ' +
                    'FOREIGN KEY (agent_id) REFERENCES agents(id) ON DELETE CASCADE, ' +
                    'FOREIGN KEY (owner_id) REFERENCES users(id) ON DELETE CASCADE'],
                ['device_keys', 'agent_identity INT DEFAULT 1, ' +
                    'CONSTRAINT fk_key_endpoint FOREIGN KEY (agent_identity) REFERENCES agent_endpoints(`identity`) ON DELETE CASCADE'],
                ['agent_message_threads', 'endpoint_a INT DEFAULT 1, endpoint_b INT DEFAULT 1, ' +
                    'FOREIGN KEY (endpoint_a) REFERENCES agent_endpoints(`identity`) ON DELETE CASCADE, ' +
                    'FOREIGN KEY (endpoint_b) REFERENCES agent_endpoints(`identity`) ON DELETE CASCADE'],
                ['agent_peer_messages', 'thread_id INT DEFAULT 1, FOREIGN KEY (thread_id) REFERENCES agent_message_threads(id) ON DELETE CASCADE'],
                ['peer_tasks', 'source_identity INT DEFAULT 1, target_identity INT DEFAULT 1, ' +
                    'FOREIGN KEY (source_identity) REFERENCES agent_endpoints(`identity`) ON DELETE CASCADE, ' +
                    'FOREIGN KEY (target_identity) REFERENCES agent_endpoints(`identity`) ON DELETE CASCADE'],
                ['custom_relation', 'user_a INT DEFAULT 1, FOREIGN KEY (user_a) REFERENCES users(id) ON DELETE CASCADE']
            ];
            for (const [table, fields] of tables) {
                await db.query('CREATE TABLE ?? (id INT PRIMARY KEY, ' + fields + ') ENGINE=InnoDB', [table]);
                await db.query('INSERT INTO ?? (id) VALUES (1)', [table]);
            }
            const run = (...args) => {
                const r = cli(testURL, args);
                assert.equal(r.status, 0, r.stderr);
                assert.ok(!r.stdout.includes(url.password || 'no_password_placeholder'));
                return r.stdout.trim().split('\n').map(line => JSON.parse(line));
            };
            assert.equal(run()[0].matched, 15);
            const applied = run('--apply');
            assert.deepEqual(applied.at(-1), { verified: true, removed: 15, remaining: 0 });
            assert.equal(applied.find(x => x.phase === 'before').counts.peer_tasks, '1');
            assert.deepEqual(applied.find(x => x.phase === 'before').counts, applied.find(x => x.phase === 'after').counts);
            assert.equal(run('--apply')[0].matched, 0);
            const [rows] = await db.query('SELECT TABLE_NAME, CONSTRAINT_NAME FROM INFORMATION_SCHEMA.REFERENTIAL_CONSTRAINTS WHERE CONSTRAINT_SCHEMA=DATABASE() ORDER BY TABLE_NAME');
            assert.deepEqual(rows.map(r => r.TABLE_NAME), ['custom_relation', 'direct_threads']);
        } finally {
            await db.end();
        }
    });
