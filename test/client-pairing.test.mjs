import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { randomUUID, randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { WebSocketServer, WebSocket } from 'ws';

test('approval and rejection target the displayed pairing request, even when a connector ID was reused', async () => {
    const html = await fs.readFile(new URL('../static/admin.html', import.meta.url), 'utf8');
    const script = html.slice(html.indexOf('function renderPendingConnectors('), html.indexOf('/* ---------- 品牌管理 ---------- */'));
    const requests = [], elements = { pendingConnBlock: { style: {} }, pendingConnCount: {}, navAgentsPending: { style: {} } };
    let buttons = [];
    elements.pendingConnRows = {
        set innerHTML(value) {
            buttons = [...value.matchAll(/data-act="(approve|reject)" data-id="([^"]+)" data-request="([^"]*)"/g)].map(([, act, id, request]) =>
                ({ dataset: { act, id, request }, disabled: false, closest: () => ({ querySelectorAll: () => buttons }) }));
        },
        querySelectorAll: () => buttons
    };
    const context = vm.createContext({
        els: elements, document: { getElementById: () => ({}) }, userNameOf: String, escapeHtml: String, escapeAttr: String,
        showToast() {}, loadPendingConnectors() {}, confirmModal: async () => true,
        rpcCall: async (method, params) => requests.push({ method, params: structuredClone(params) }),
    });
    vm.runInContext(script, context);
    context.renderPendingConnectors([{ connector_id: 'pc', request_id: 'application-old', asynchronous: true }]);
    const old = buttons;
    context.renderPendingConnectors([{ connector_id: 'pc', request_id: 'application-new', asynchronous: true }]);
    await old[0].onclick();
    await buttons[1].onclick();
    context.renderPendingConnectors([{ connector_id: 'live-legacy' }]);
    await buttons[0].onclick();
    assert.deepEqual(requests, [
        { method: 'connector.approve', params: { connector_id: 'pc', request_id: 'application-old' } },
        { method: 'connector.reject', params: { connector_id: 'pc', request_id: 'application-new' } },
        { method: 'connector.approve', params: { connector_id: 'live-legacy' } },
    ]);
});

async function until(check) {
    const deadline = Date.now() + 6000;
    do {
        const value = await check();
        if (value) return value;
        await new Promise(resolve => setTimeout(resolve, 25));
    } while (Date.now() < deadline);
    throw Error('Timed out waiting for pairing state');
}

async function clientProcess(t, gateway) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ywm-pair-client-'));
    const file = path.join(dir, 'connector.json');
    const headers = { 'x-ywm-client-token': 'desktop-test', 'Content-Type': 'application/json' };
    const f = { dir, file, gateway, code: 'one-time-secret-123', status: 'pending',
        requests: [], auth: [], logs: '', urls: [], expires_at: Date.now() + 3600000 };
    f.start = async (args = []) => {
        const child = f.child = spawn(process.execPath, ['src/client.ts', '-ui-addr', '127.0.0.1:0', '-config', file,
            '-products-dir', path.join(dir, 'products'), ...args],
        { cwd: path.resolve(import.meta.dirname, '..'), stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
            env: { ...process.env, AGENT_MANAGE_UI_TOKEN: 'desktop-test', AGENT_MANAGE_PAIR_CODE: '', AGENT_MANAGE_TOKEN: '',
                AGENT_MANAGE_DEVICE_KEY: '', AGENT_MANAGE_AGENT_ID: '', AGENT_MANAGE_CONNECTOR_ID: '', AGENT_MANAGE_GATEWAY: '' } });
        for (const file of [child.stdout, child.stderr]) file.on('data', bytes => { f.logs += bytes; });
        const ready = await Promise.race([once(child, 'message').then(([m]) => m), once(child, 'exit').then(() => { throw Error('Client exited before startup'); })]);
        f.base = 'http://127.0.0.1:' + ready.port;
    };
    f.stop = async () => {
        if (f.child?.exitCode === null && f.child.signalCode === null) {
            const exited = once(f.child, 'exit');
            f.child.kill('SIGKILL');
            await exited;
        }
        f.child = null;
    };
    f.post = (endpoint, body = {}) => fetch(f.base + endpoint, { method: 'POST', headers, body: JSON.stringify(body) });
    f.state = async () => (await fetch(f.base + '/api/state', { headers })).json();
    f.wait = condition => until(async () => { const s = await f.state(); return condition(s) && s; });
    f.submit = async () => {
        const response = await f.post('/api/pair', { gateway, code: f.code, connector_id: 'pc' });
        assert.equal(response.status, 202);
    };
    f.assertPrivate = async () => {
        const pendingKey = f.requests[0].claim_key;
        const state = JSON.stringify(await f.state());
        const activities = await (await fetch(f.base + '/api/activities', { headers })).text();
        for (const evidence of [f.logs, f.urls.join(' '), state, activities]) {
            assert.ok(!evidence.includes(f.code), 'code must stay out of UI state, activity history and logs');
            assert.ok(!evidence.includes(pendingKey), 'credential must stay out of UI state, activity history and URLs');
        }
    };
    t.after(async () => {
        await f.stop();
        await fs.rm(dir, { recursive: true, force: true });
    });
    return f;
}

async function fixture(t) {
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await once(server, 'listening');
    const f = await clientProcess(t, 'http://127.0.0.1:' + server.address().port + '/team/');
    server.on('connection', (ws, req) => {
        f.urls.push(req.url);
        ws.on('message', raw => {
            const msg = JSON.parse(raw);
            let result = { status: 'ok' };
            if (msg.method === 'connector.pair') {
                f.requests.push(msg.params);
                if (f.dropFirst && f.requests.length === 1) { ws.terminate(); return; }
                if (f.rejectCode) {
                    ws.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32602,
                        message: 'Rejected ' + msg.params.code + ' ' + msg.params.claim_key } }));
                    return;
                }
                if (msg.params.cancel && f.status === 'pending') f.status = 'cancelled';
                result = { status: f.status, request_id: 'request-01', expires_at: f.expires_at };
            } else if (msg.method === 'auth') f.auth.push(msg.params);
            if (msg.id) ws.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }));
        });
    });
    t.after(async () => {
        for (const socket of server.clients) socket.terminate();
        await new Promise(resolve => server.close(resolve));
    });
    return f;
}

test('real client resumes a MySQL-backed offline approval after both gateway and client restart', {
    timeout: 30000, skip: !process.env.AGENT_MANAGE_TEST_DATABASE_URL && 'requires an isolated test database'
}, async t => {
    const { Db } = await import('../src/db.ts');
    const { createGatewayServer, loadGatewayConfig } = await import('../src/gateway.ts');
    const { signJwt } = await import('../src/auth.ts');
    const db = new Db(process.env.AGENT_MANAGE_TEST_DATABASE_URL);
    const admin = 'adm-' + randomUUID(), owner = 'usr-' + randomUUID(), connector = 'pc-' + randomUUID();
    const secret = randomBytes(32).toString('hex');
    let gateway, port = 0;
    async function launch() {
        const config = { ...loadGatewayConfig(), jwtSecret: secret, redisURL: '', s3Endpoint: '', oidcIssuer: '', aamServer: '' };
        gateway = await createGatewayServer(config, path.resolve('static/index.html'), db);
        gateway.server.listen(port, '127.0.0.1');
        await once(gateway.server, 'listening');
        port = gateway.server.address().port;
    }
    async function stop() {
        if (!gateway) return;
        for (const ws of gateway.wss.clients) ws.terminate();
        await new Promise(resolve => gateway.server.close(resolve));
        gateway = undefined;
    }
    const rpc = async (who, method, params) => {
        const socket = new WebSocket('ws://127.0.0.1:' + port + '/ws/admin');
        await once(socket, 'open');
        async function exchange(method, params) {
            const id = randomUUID();
            return new Promise((resolve, reject) => {
                const timer = setTimeout(() => reject(new Error('Timeout waiting for ' + method)), 4000);
                socket.on('message', raw => {
                    const msg = JSON.parse(raw);
                    if (msg.id !== id) return;
                    clearTimeout(timer);
                    if (msg.error) reject(new Error(method + ' failed ' + msg.error.code));
                    else resolve(msg.result);
                });
                socket.send(JSON.stringify({ jsonrpc: '2.0', method, id, params }));
            });
        }
        try {
            await exchange('auth', { token: signJwt({ sub: who, name: who }, secret, 60000) });
            return await exchange(method, params);
        } finally { socket.close(); }
    };
    await db.init();
    t.after(async () => {
        await stop();
        for (const id of [admin, owner]) await db.deleteUserCompletely(id);
        await db.close();
    });
    await db.createUser({ id: admin, name: admin, password_hash: 'unused', role: 'admin' });
    await db.createUser({ id: owner, name: owner, password_hash: 'unused' });
    await launch();
    const f = await clientProcess(t, 'http://127.0.0.1:' + port);
    const { code } = await rpc(owner, 'pairing.create', {});
    await f.start();
    assert.equal((await f.post('/api/pair', { gateway: f.gateway, code, connector_id: connector })).status, 202);
    const pending = await f.wait(s => !!s.pairing.request_id);
    const saved = await fs.readFile(f.file + '.pending', 'utf8');
    assert.ok(!saved.includes(code));
    assert.equal((await db.listDeviceKeys(owner)).length, 0);
    await f.stop();
    await stop();
    await launch();
    const pendingRows = await rpc(admin, 'connector.pending.list', {});
    const row = pendingRows.connectors.find(c => c.connector_id === connector);
    assert.equal(row.request_id, pending.pairing.request_id);
    assert.equal(row.asynchronous, true);
    assert.equal(row.owner_id, owner);
    await rpc(admin, 'connector.approve', { connector_id: connector, request_id: row.request_id });
    await f.start();
    await f.wait(s => s.configured && s.connected);
    await until(() => gateway.hub.connectors.get(connector)?.ownerID === owner);
    assert.equal((await db.listDeviceKeys(owner)).length, 1);
    const config = JSON.parse(await fs.readFile(f.file, 'utf8'));
    assert.ok(config.key === JSON.parse(saved).claim_key);
    assert.ok(!f.logs.includes(code) && !f.logs.includes(config.key));
    await assert.rejects(fs.stat(f.file + '.pending'), { code: 'ENOENT' });
    await f.stop();
});

test('client survives a process exit and remote approval, recovering the original key without the pairing code', { timeout: 20000 }, async t => {
    const f = await fixture(t);
    await f.start(); await f.submit();
    const accepted = await f.wait(s => s.pairing.status === 'pending' && !!s.pairing.retry_at);
    assert.equal(accepted.pairing.request_id, 'request-01');
    assert.equal(accepted.pairing.expires_at, f.expires_at);
    assert.equal(accepted.configured, false);
    assert.equal((await f.post('/api/pair', { code: f.code, gateway: f.gateway })).status, 409);
    const request = JSON.parse(await fs.readFile(f.file + '.pending', 'utf8'));
    assert.ok(!JSON.stringify(request).includes(f.code));
    assert.equal(request.request_id, 'request-01');
    assert.match(request.claim_key, /^amk_[0-9a-f]{64}$/);
    if (process.platform !== 'win32') assert.equal((await fs.stat(f.file + '.pending')).mode & 0o777, 0o600);
    await f.assertPrivate();
    await f.stop();
    f.status = 'approved';
    await f.start();
    await f.wait(s => s.configured && s.connected);
    const config = JSON.parse(await fs.readFile(f.file, 'utf8'));
    assert.equal(config.key, request.claim_key);
    assert.equal(config.connector_id, 'pc');
    assert.equal(config.gateway, f.gateway.replace('http:', 'ws:') + 'ws/agent');
    assert.equal(config.auth_frame_only, true);
    assert.equal(f.auth[0].key, request.claim_key);
    assert.equal(f.requests.filter(p => p.code).length, 1);
    assert.ok(f.requests.slice(1).every(p => p.claim_key === config.key && !Object.hasOwn(p, 'code')));
    if (process.platform !== 'win32') assert.equal((await fs.stat(f.file)).mode & 0o777, 0o600);
    await assert.rejects(fs.stat(f.file + '.pending'), { code: 'ENOENT' });
    await f.assertPrivate();
});

test('a lost CLI submit response retries the same key, then cancellation removes the pending file', { timeout: 15000 }, async t => {
    const f = await fixture(t);
    f.dropFirst = true;
    await f.start(['-gateway', f.gateway, '-pair', f.code, '-connector-id', 'pc']);
    await f.wait(s => s.pairing.status === 'pending' && !!s.pairing.retry_at);
    assert.equal(new Set(f.requests.map(p => p.claim_key)).size, 1);
    assert.equal(f.requests.length, 2);
    assert.equal((await f.post('/api/pair/cancel')).status, 202);
    const failed = await f.wait(s => s.pairing.status === 'failed');
    assert.match(failed.pairing.error, /已撤回/);
    assert.equal(f.requests.at(-1).cancel, true);
    assert.equal(f.requests.at(-1).code, undefined);
    await assert.rejects(fs.stat(f.file + '.pending'), { code: 'ENOENT' });
    assert.equal(f.auth.length, 0);
    await f.assertPrivate();
});

test('rejection and expiry allow a fresh application, without exposing echoed secrets', { timeout: 15000 }, async t => {
    const f = await fixture(t);
    await f.start(); f.rejectCode = true; await f.submit();
    await f.wait(s => s.pairing.status === 'failed');
    await f.assertPrivate();
    f.rejectCode = false;
    for (const [status, reason] of [['rejected', /拒绝/], ['expired', /过期/], ['revoked', /失效/]]) {
        f.status = 'pending';
        await f.submit(); await f.wait(s => s.pairing.status === 'pending' && !!s.pairing.retry_at);
        f.status = status;
        assert.equal((await f.post('/api/pair', { resume: true })).status, 202);
        const failed = await f.wait(s => s.pairing.status === 'failed');
        assert.match(failed.pairing.error, reason);
        assert.equal(failed.configured, false);
        await assert.rejects(fs.stat(f.file + '.pending'), { code: 'ENOENT' });
    }
    assert.equal(new Set(f.requests.filter(p => p.code).map(p => p.claim_key)).size, 4);
    assert.equal(f.auth.length, 0);
});
