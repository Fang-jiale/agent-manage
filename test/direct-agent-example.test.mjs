import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';

const key = 'amk_' + randomUUID();
const body = 'echo-test-' + randomUUID();
const features = ['unified_chat_v1'];

async function fixture(t, override = {}, script = 'direct-agent') {
    const example = fileURLToPath(new URL(`../examples/${script}.mjs`, import.meta.url));
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await once(server, 'listening');
    const sockets = [], incoming = [];
    server.on('connection', (socket, request) => {
        const connection = { socket, url: request.url };
        sockets.push(connection);
        socket.on('message', raw => {
            const frame = JSON.parse(raw.toString());
            connection.first ??= frame;
            incoming.push(frame);
        });
    });
    const url = 'ws://127.0.0.1:' + server.address().port + '/ws/agent';
    const child = spawn(process.execPath, [example], {
        env: { YWM_GATEWAY: url, YWM_DEVICE_KEY: key, YWM_AGENT_ID: 'direct-sample',
            YWM_BRAND_ID: 'echo-brand', ...override },
        stdio: ['ignore', 'pipe', 'pipe']
    });
    let log = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', data => { log += data.toString(); });
    const done = once(child, 'close');
    t.after(async () => {
        if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL');
        await done;
        for (const { socket } of sockets) socket.terminate();
        await new Promise(resolve => server.close(resolve));
        assert.ok(!log.includes(key) && !log.includes(body), 'credentials and content must stay out of logs');
    });
    async function next(predicate) {
        for (let i = 0; i < 600; i++) {
            const idx = incoming.findIndex(predicate);
            if (idx >= 0) return incoming.splice(idx, 1)[0];
            await new Promise(resolve => setTimeout(resolve, 5));
        }
        throw Error('Expected a protocol message from the example');
    }
    const send = frame => sockets.at(-1).socket.send(JSON.stringify({ jsonrpc: '2.0', ...frame }));
    async function authorize(result) {
        const auth = await next(m => m.method === 'auth');
        assert.equal(sockets.at(-1).first, auth);
        assert.deepEqual(auth.params, { key });
        assert.equal(sockets.at(-1).url, '/ws/agent');
        send({ id: auth.id, result });
    }
    async function authenticate(protocol_features) {
        await authorize({ status: 'ok' });
        const reg = await next(m => m.method === 'system.register');
        assert.equal(reg.params.agent_id, 'direct-sample');
        assert.equal(reg.params.brand_id, 'echo-brand');
        assert.ok(reg.params.capabilities.some(c => c.type === 'chat'));
        send({ id: reg.id, result: { status: 'ok', server_time: new Date().toISOString(), protocol_features } });
    }
    return { next, send, authorize, authenticate, done, sockets, incoming, log: () => log };
}

test('standalone example authenticates first, registers, echoes plain text, handles cancel and stops on replacement', { timeout: 10_000 }, async t => {
    const { next, send, authenticate, done, sockets, incoming } = await fixture(t);
    await authenticate(features);
    const params = { agent_id: 'direct-sample', task_id: 'task1', session_id: 'sid', type: 'chat', content: body,
        metadata: { sender: { kind: 'human', id: 'user' } } };
    send({ method: 'agent.chat', id: 'chat1', params });
    assert.deepEqual((await next(m => m.id === 'chat1')).result, { task_id: 'task1', status: 'accepted' });
    const report = await next(m => m.method === '$/progress');
    assert.equal(report.params.token, 'task1');
    assert.equal(report.params.value.kind, 'report');
    const end = await next(m => m.method === '$/progress');
    assert.deepEqual(end.params.value, { agent_id: 'direct-sample', task_id: 'task1', session_id: 'sid',
        type: 'text', kind: 'end', done: true, content: [{ type: 'text', text: body }] });
    send({ id: 'respond', method: 'agent.respond', params: { task_id: 'task1', response: true } });
    assert.equal((await next(m => m.id === 'respond')).error.code, -32602);
    send({ id: 'chat2', method: 'agent.chat', params: { ...params, task_id: 'task2' } });
    await next(m => m.id === 'chat2');
    send({ id: 'cancel', method: 'agent.cancel', params: { task_id: 'task2' } });
    assert.equal((await next(m => m.id === 'cancel')).result.status, 'cancelled');
    assert.equal((await next(m => m.method === '$/progress' && m.params.value.done)).params.value.error, 'task_cancelled');
    sockets[0].socket.close(1001, 'temporary gateway restart');
    await authenticate();
    assert.equal(sockets.length, 2, 'temporary failures reconnect with a new authentication handshake');
    send({ id: 'legacy', method: 'agent.chat', params: { ...params, task_id: 'task3', metadata: undefined } });
    assert.equal((await next(m => m.id === 'legacy')).result.status, 'accepted', 'a new registration resets negotiation');
    assert.ok(!incoming.some(m => m.method === '$/progress' && m.params.value.done));
    sockets[1].socket.close(4002, 'replaced');
    assert.equal((await done)[0], 1);
    assert.equal(sockets.length, 2);
});

test('standalone example exits on a rejected auth frame and never sends credentials in a fallback URL', { timeout: 5_000 }, async t => {
    const { next, send, done, sockets, incoming } = await fixture(t);
    const auth = await next(m => m.method === 'auth');
    assert.equal(sockets[0].url, '/ws/agent');
    send({ id: auth.id, error: { code: -32004, message: body + key } });
    assert.equal((await done)[0], 1);
    assert.equal(sockets.length, 1);
    assert.deepEqual(incoming, []);
});

test('standalone example rejects connection-bound pairing credentials before opening a socket', { timeout: 5_000 }, async t => {
    const { done, sockets } = await fixture(t, { YWM_DEVICE_KEY: 'amk_' + 'b'.repeat(64) });
    assert.equal((await done)[0], 1);
    assert.equal(sockets.length, 0);
});

const twoParameters = { YWM_AGENT_ID: undefined, YWM_BRAND_ID: undefined };
const profile = {
    status: 'ok', agent_id: 'issued-01', brand_id: 'brand-01', brand_name: '示例品牌',
    name: body, capabilities: [{ type: 'chat', name: '值班查询' }], approval_status: 'approved'
};

test('native employee separates workbench acknowledgements, peer identities and cancellation', {timeout: 6000}, async t => {
    const {authorize, next, send, incoming} = await fixture(t, twoParameters, 'native-employee');
    await authorize(profile);
    const reg = await next(m => m.method === 'system.register');
    send({id: reg.id, result: {status: 'ok'}});
    const params = {
        agent_id: profile.agent_id, task_id: 'work1', session_id: 'sess1',
        type: 'chat', content: body, metadata: { client_message_id: 'message1' }
    };
    send({method: 'agent.chat', id: 'req1', params});
    assert.deepEqual((await next(() => true)).result, {status:'accepted', task_id:'work1'});
    send({method:'agent.cancel', params:{agent_id:profile.agent_id, task_id:'work1'}});
    send({method:'agent.chat', id:'req2', params:{...params, task_id:'work2',
        metadata:{sender:{id:'u1', employee_id:'E1', display_name:'Tester'}}}});
    assert.deepEqual((await next(m => m.id === 'req2')).result, {status:'accepted', task_id:'work2'});
    const end = await next(m => m.params?.value?.done);
    assert.equal(end.params.token, 'work2');
    assert.equal(end.params.value.session_id, params.session_id);
    assert.match(end.params.value.content[0].text, /已收到工作台消息/);
    send({method:'agent.chat', id:'req3', params:{...params, task_id:'work3',
        metadata:{sender:{kind:'agent',agent_id:'other'}}}});
    assert.equal((await next(m => m.id === 'req3')).error.code, -32004);
    send({method:'agent.chat', params:{...params, task_id:'peer-'+randomUUID()}});
    assert.match((await next(m => m.params?.value?.done)).params.value.error, /仅处理/);
    assert.ok(!incoming.some(m=>m.params?.value?.done || m.method==='agent.task.create'));
});

// Both examples ship as standalone files. Run each process against a real
// loopback WebSocket so a missing environment variable cannot be masked by CI.
for (const script of ['direct-agent', 'native-employee']) {
    test(script + ' negotiates unified chat and acknowledges each authorized caller before progress', { timeout: 5_000 }, async t => {
        const { authorize, next, send, incoming } = await fixture(t, { ...twoParameters, YWM_HELPER: 'helper' }, script);
        await authorize(profile);
        const reg = await next(() => true);
        assert.deepEqual(reg.params.protocol_features, features);
        // The registration result and the first requests can arrive in one WebSocket batch.
        send({ id: reg.id, result: { status: 'ok', protocol_features: features } });
        const human = { kind: 'human', id: 'user-1', display_name: '测试用户' };
        const peer = { kind: 'agent', id: 'other', agent_id: 'other', display_name: '值班' };
        const chat = (id, task_id, sender, extra = {}) => send({ method: 'agent.chat', id, params: {
            agent_id: profile.agent_id, type: 'chat', content: body, task_id, session_id: 's-' + task_id,
            metadata: { sender, correlation_id: 'test' }, ...extra
        } });
        // Even a verbatim copy of the helper trigger must stay on the human path.
        const check = '请确认岗位就绪状态（演示）';
        chat('req1', 'web1', human, { content: check });
        chat('req2', 'peer-1', peer);
        for (const [id, task_id, expected] of [
            ['req1', 'web1', script === 'direct-agent' ? check : profile.agent_id + ' 已收到工作台消息。'],
            ['req2', 'peer-1', script === 'direct-agent' ? body : profile.agent_id + ' 已就绪']
        ]) {
            const related = frame => frame.id === id || frame.params?.token === task_id;
            const ack = await next(related);
            assert.deepEqual(ack, { jsonrpc: '2.0', id, result: { status: 'accepted', task_id } });
            assert.equal((await next(related)).params.value.kind, 'report');
            const end = await next(related);
            assert.equal(end.method, '$/progress');
            assert.equal(end.params.value.task_id, task_id);
            assert.equal(end.params.value.session_id, 's-' + task_id);
            assert.equal(end.params.value.done, true);
            assert.equal(end.params.value.content[0].text, expected);
        }

        // Once negotiated, do not fall back to the legacy sender rules on a malformed frame.
        for (const sender of [undefined, { id: 'user-1' }, { ...human, agent_id: 'other' },
                { ...peer, id: 'wrong' }, { ...peer, agent_id: undefined }, { kind: 'unknown', id: 'unknown' }]) {
            const id = randomUUID();
            chat(id, randomUUID(), sender);
            assert.equal((await next(m => m.id === id)).error.code, -32004);
        }
        chat(undefined, 'peer-no-id', peer);
        chat('bad-target', 'bad-target', human, { agent_id: undefined });
        assert.equal((await next(m => m.id === 'bad-target')).error.code, -32602);
        assert.ok(incoming.every(m => m.method === 'system.status'), 'no duplicate replies, extra progress or helper calls');
    });

    test(script + ' registers from auth with gateway + key only and uses the resolved ID for progress', { timeout: 5_000 }, async t => {
        const { authorize, next, send } = await fixture(t, twoParameters, script);
        await authorize({ ...profile, extra: 'do not echo' });
        const reg = await next(() => true);
        assert.equal(reg.method, 'system.register');
        assert.deepEqual(reg.params, {
            agent_id: profile.agent_id, brand_id: profile.brand_id, name: profile.name,
            protocol_features: features,
            capabilities: profile.capabilities, platform: { os: process.platform, arch: process.arch }
        });
        send({ id: reg.id, result: { status: 'ok' } });
        const task_id = 'peer-' + randomUUID(), session_id = 'peer-' + randomUUID();
        send({ method: 'agent.chat', params: {
            agent_id: profile.agent_id, task_id, session_id, type: 'chat', content: body,
            metadata: { sender: { kind: 'agent', agent_id: 'other-02' } }
        } });
        const end = await next(frame => frame.method === '$/progress' && frame.params.value.done);
        assert.equal(end.params.token, task_id);
        assert.equal(end.params.value.agent_id, profile.agent_id);
        assert.equal(end.params.value.session_id, session_id);
        assert.equal(end.params.value.error, undefined);
        assert.equal(end.params.value.content[0].text, script === 'direct-agent' ? body : profile.agent_id + ' 已就绪');
    });

    test(script + ' accepts matching legacy settings, open mode and old gateways', { timeout: 10_000 }, async t => {
        for (const [env, auth, expectedID, expectedBrand] of [
            [{ YWM_AGENT_ID: profile.agent_id, YWM_BRAND_ID: profile.brand_id }, profile, profile.agent_id, profile.brand_id],
            [twoParameters, { ...profile, brand_id: null, brand_name: null, capabilities: [] }, profile.agent_id, undefined],
            [{}, { status: 'ok' }, 'direct-sample', 'echo-brand'],
            [{ YWM_BRAND_ID: undefined }, { status: 'ok' }, 'direct-sample', undefined]
        ]) {
            const { authorize, next, send, sockets, done } = await fixture(t, env, script);
            await authorize(auth);
            const reg = await next(() => true);
            assert.equal(reg.method, 'system.register');
            assert.equal(reg.params.agent_id, expectedID);
            assert.equal(reg.params.brand_id, expectedBrand);
            if (auth.agent_id) {
                assert.equal(reg.params.name, auth.name);
                assert.deepEqual(reg.params.capabilities, auth.capabilities);
            } else {
                assert.ok(reg.params.capabilities.some(c => c.type === 'chat'));
            }
            send({ id: reg.id, result: { status: 'ok' } });
            sockets[0].socket.close(4002, 'test ended');
            await done;
        }
    });

    test(script + ' stops before registration on mismatches or missing legacy settings without logging credentials', { timeout: 10_000 }, async t => {
        for (const [env, auth, expected] of [
            [twoParameters, { status: 'ok' }, /网关未返回实例信息.*YWM_AGENT_ID.*YWM_BRAND_ID.*请勿分享/],
            [{ ...twoParameters, YWM_AGENT_ID: 'different' }, profile, /YWM_AGENT_ID.*冲突/],
            [{ ...twoParameters, YWM_BRAND_ID: 'different' }, profile, /YWM_BRAND_ID.*冲突/],
            [{ ...twoParameters, YWM_BRAND_ID: 'different' }, { ...profile, brand_id: null }, /YWM_BRAND_ID.*冲突/]
        ]) {
            const { authorize, done, incoming, sockets, log } = await fixture(t, env, script);
            await authorize(auth);
            assert.equal((await done)[0], 1);
            assert.match(log(), expected);
            assert.equal(sockets.length, 1);
            assert.deepEqual(incoming, []);
        }
    });
}

test('native employee uses its resolved identity to prevent self-delegation', { timeout: 5_000 }, async t => {
    for (const option of ['YWM_HELPER', 'YWM_TARGETS']) {
        const { authorize, done, incoming, log } = await fixture(t, { ...twoParameters, [option]: profile.agent_id }, 'native-employee');
        await authorize(profile);
        assert.equal((await done)[0], 1);
        assert.match(log(), /不能指向当前实例/);
        assert.deepEqual(incoming, []);
    }
});

test('native caller handles acceptance and execution failure notifications before the gateway ticket', { timeout: 5_000 }, async t => {
    const { authorize, next, send, done, log } = await fixture(t, { ...twoParameters, YWM_TARGETS: 'other' }, 'native-employee');
    await authorize(profile);
    const answer = async (method, result) => send({ id: (await next(m => m.method === method)).id, result });
    await answer('system.register', { status: 'ok' }); // Sender need not opt in to receive the progress event.
    await answer('agent.directory.list', { entries: [{ agent_id: 'other', online: true }] });
    await answer('agent.message.send', { duplicate: false });
    const request = await next(m => m.method === 'agent.task.create');
    const ids = { agent_id: profile.agent_id, target_agent_id: 'other', client_task_id: request.params.client_task_id,
        task_id: 'peer-' + randomUUID(), session_id: randomUUID() };
    const accepted = { method: 'agent.task.progress', params: { ...ids, kind: 'begin', type: 'accepted', status: 'running', done: false } };
    send(accepted);
    send(accepted);
    send({ method: 'agent.task.result', params: { ...ids, status: 'failed', done: true, error: body + key } });
    send({ id: request.id, result: { task_id: ids.task_id, session_id: ids.session_id, status: 'running', duplicate: false } });
    assert.equal((await done)[0], 1);
    assert.equal(log().match(/已接单/g)?.length, 1);
    assert.match(log(), /拒绝接单或任务执行失败/);
});

test('pending native employee registers but does not dispatch configured targets', { timeout: 5_000 }, async t => {
    const { authorize, next, send, incoming, done, log } = await fixture(t, { ...twoParameters, YWM_TARGETS: 'other' }, 'native-employee');
    await authorize({ ...profile, approval_status: 'pending' });
    const reg = await next(() => true);
    assert.equal(reg.method, 'system.register');
    send({ id: reg.id, result: { status: 'ok' } });
    assert.equal((await done)[0], 1);
    assert.match(log(), /已注册.*待审批/);
    assert.deepEqual(incoming, []);
});
