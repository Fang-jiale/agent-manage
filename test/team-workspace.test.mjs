import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { createAppTab, SharedStorage, CORE_KEY, seedAccount, localSession } from './fixtures/app-sync-harness.mjs';

function workspaceStorage() {
    const storage = new SharedStorage();
    seedAccount(storage, { 'agent-a': { s1: localSession() } });
    const core = JSON.parse(storage.values.get(CORE_KEY));
    core.agents['agent-b'] = { id: 'agent-b', name: 'Second agent', online: true };
    storage.seed(CORE_KEY, core);
    return storage;
}

async function workspaceTab(t, { composer = false } = {}) {
    const tab = await createAppTab({ storage: workspaceStorage() });
    t.after(() => tab.close());
    if (composer) {
        // Retain the real renderer and input-state handler: these move the
        // unique composer and run the real draft store on view transitions.
        for (const name of ['renderChat', 'updateInputState']) tab.app.replace(name, tab.realPresentation.get(name));
        // The harness does not parse toolbar HTML; message state/dispatch stays
        // real, while the leaf message view supplies an inert DOM container.
        tab.app.replace('renderMessage', () => tab.document.createElement('div'));
        tab.app.call('renderChat');
        await tab.settle();
    }
    return tab;
}

const summary = (taskId = 'waiting-task', sessionId = 'unopened') => ({ task_id: taskId, session_id: sessionId,
    agent_id: 'agent-a', created_at: Date.now(), updated_at: Date.now(), status: 'waiting', waiting_count: 1 });

async function preview(t) {
    const child = spawn(process.execPath, ['test/fixtures/ui-preview.mjs'], {
        cwd: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'),
        env: { ...process.env, UI_PREVIEW_PORT: '0', UI_PREVIEW_TASK_DELAY: '30' },
        stdio: ['ignore', 'pipe', 'pipe', 'ipc']
    });
    let diagnostics = '';
    child.stdout.on('data', chunk => { diagnostics = (diagnostics + chunk).slice(-4000); });
    child.stderr.on('data', chunk => { diagnostics = (diagnostics + chunk).slice(-4000); });
    t.after(async () => {
        if (child.exitCode !== null) return;
        const exited = once(child, 'exit');
        child.kill('SIGTERM');
        const fallback = setTimeout(() => child.kill('SIGKILL'), 2000);
        await exited;
        clearTimeout(fallback);
    });
    const ready = await Promise.race([
        once(child, 'message').then(([message]) => message),
        once(child, 'exit').then(() => { throw Error('Preview exited before ready: ' + diagnostics); })
    ]);
    return 'http://127.0.0.1:' + ready.port;
}

async function connect(t, base, token) {
    const socket = new WebSocket(base.replace(/^http/, 'ws') + '/ws/admin?scope=own');
    const notifications = [], pending = new Map(); let sequence = 0;
    socket.on('message', raw => {
        const message = JSON.parse(raw);
        if (message.id && pending.has(message.id)) {
            const { resolve, timer } = pending.get(message.id); pending.delete(message.id); clearTimeout(timer); resolve(message);
        } else notifications.push(message);
    });
    await once(socket, 'open');
    t.after(() => { for (const { timer } of pending.values()) clearTimeout(timer); socket.terminate(); });
    const request = (method, params = {}) => new Promise((resolve, reject) => {
        const id = 'test-' + ++sequence;
        const timer = setTimeout(() => { pending.delete(id); reject(Error(method + ' fixture timeout')); }, 2000);
        pending.set(id, { resolve, timer }); socket.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
    });
    const rpc = async (method, params = {}) => { const message = await request(method, params); assert.equal(message.error, undefined, method + ': ' + JSON.stringify(message.error)); return message.result; };
    const wait = async predicate => {
        const until = Date.now() + 2000;
        while (Date.now() < until) {
            const found = notifications.find(predicate); if (found) return found;
            await new Promise(resolve => setTimeout(resolve, 5));
        }
        throw Error('Fixture notification did not arrive');
    };
    await rpc('auth', { token });
    return { request, rpc, wait, notifications };
}

test('isolated production UI fixture lists unopened waiting tasks by owner and uses real message confirmations', async t => {
    const base = await preview(t);
    const html = await (await fetch(base + '/')).text();
    assert.match(html, /\/static\/app\.js/);
    assert.doesNotMatch(html, /prototypes\/agent-twin/);
    assert.match(html, /id="fixtureDemoLabel"[^>]*>隔离演示数据，不接真实网关/);
    assert.equal((await fetch(base + '/static/composer.js')).status, 200);
    assert.equal((await fetch(base + '/static/agent-colleague.js')).status, 200);
    const demo = await connect(t, base, 'ui-fixture-token');
    const reviewer = await connect(t, base, 'ui-reviewer-token');
    const summary = await demo.rpc('task.list');
    assert.deepEqual(summary.counts, { running: 1, waiting: 1 });
    assert.equal(summary.tasks.some(task => task.session_id === 's2' && task.status === 'waiting'), true);
    assert.equal(summary.tasks.some(task => task.task_id === 'reviewer-waiting'), false);
    assert.equal(summary.tasks.some(task => 'content' in task || 'owner' in task || 'confirm_id' in task), false);
    const privateSummary = await reviewer.rpc('task.list');
    assert.deepEqual(privateSummary.tasks.map(task => task.task_id), ['reviewer-waiting']);
    const unchanged = await demo.rpc('task.list', { if_version: summary.version });
    assert.equal(unchanged.not_modified, true);
    assert.deepEqual(unchanged.tasks, []);
    assert.deepEqual(unchanged.counts, summary.counts);
    assert.ok((await demo.request('message.list', { session_id: 'reviewer-session' })).error);
    const history = await demo.rpc('message.list', { session_id: 's2' });
    const waiting = history.active_tasks.find(task => task.task_id === 'fixture-waiting');
    const confirmation = waiting.content.chunks.find(chunk => chunk.confirm_id);
    const accepted = await demo.rpc('task.respond', { task_id: waiting.task_id, session_id: 's2', agent_id: 'testing',
        confirm_id: confirmation.confirm_id, response: { decision: 'allow' } });
    assert.equal(accepted.status, 'accepted');
    await demo.wait(message => message.method === 'task.changed' && message.params.task_id === waiting.task_id && message.params.removed);
    const completed = await demo.rpc('message.list', { session_id: 's2' });
    const final = completed.messages.find(message => message.role === 'assistant' && message.task_id === waiting.task_id);
    assert.equal(final.content.chunks.find(chunk => chunk.confirm_id).answered, true);
    assert.deepEqual(final.content.chunks.find(chunk => chunk.confirm_id).answer, { decision: 'allow' });
    assert.deepEqual((await demo.rpc('task.list')).counts, { running: 1, waiting: 0 });
});

test('isolated production UI fixture persists first-send messages and simulates create, waiting, cancel and task-list paging', async t => {
    const base = await preview(t);
    const demo = await connect(t, base, 'ui-fixture-token');
    const listed = await demo.rpc('agent.list');
    assert.equal(listed.agents.filter(agent => agent.owner_id === 'demo').length, 6);
    const sameProduct = listed.agents.filter(agent => agent.owner_id === 'demo' && agent.brand_id === 'code');
    assert.equal(sameProduct.length, 2);
    assert.notEqual(sameProduct[0].platform.hostname, sameProduct[1].platform.hostname);
    assert.equal(listed.agents.some(agent => !agent.online), true);
    const firstPage = await demo.rpc('task.list', { limit: 1 });
    assert.equal(firstPage.tasks.length, 1);
    assert.ok(firstPage.next_cursor);
    const secondPage = await demo.rpc('task.list', { limit: 1, cursor: firstPage.next_cursor });
    assert.equal(secondPage.tasks.length, 1);
    assert.notEqual(firstPage.tasks[0].task_id, secondPage.tasks[0].task_id);
    for (const params of [{ owner_id: 'reviewer' }, { limit: 0 }, { limit: 201 }, { limit: 1.5 },
        { cursor: firstPage.next_cursor, if_version: firstPage.version }]) {
        assert.equal((await demo.request('task.list', params)).error.code, -32602);
    }
    const session = await demo.rpc('session.create', { agent_id: 'analysis', title: '本地生命周期检查' });
    const accepted = await demo.rpc('task.create', { task_id: 'new-fixture-task', session_id: session.id,
        agent_id: 'analysis', type: 'chat', content: '这项检查需要确认', metadata: { client_message_id: 'client-user-id' } });
    assert.equal(accepted.status, 'accepted');
    await demo.wait(message => message.method === 'admin.task.progress' && message.params.task_id === 'new-fixture-task' && message.params.type === 'confirm_required');
    const active = await demo.rpc('message.list', { session_id: session.id });
    assert.equal(active.messages[0].id, 'client-user-id');
    assert.equal(active.active_tasks[0].status, 'waiting');
    assert.equal((await demo.request('task.list', { cursor: firstPage.next_cursor })).error.data.reason,
        'cursor_expired', 'a cursor cannot silently cross versions');
    const cancelling = await demo.rpc('task.cancel', { task_id: 'new-fixture-task', session_id: session.id, agent_id: 'analysis' });
    assert.equal(cancelling.status, 'cancelling');
    await demo.wait(message => message.method === 'task.changed' && message.params.task_id === 'new-fixture-task' && message.params.removed);
    const completed = await demo.rpc('message.list', { session_id: session.id });
    assert.equal(completed.active_tasks.length, 0);
    assert.match(completed.messages.find(message => message.role === 'assistant').content.error, /已取消/);
    const cache = await demo.rpc('message.list', { session_id: session.id, if_version: completed.history_version });
    assert.equal(cache.not_modified, true);
});

test('real team workspace returns home to a local draft and keeps the previous conversation draft', async t => {
    const tab = await workspaceTab(t, { composer: true });
    const input = tab.elements.get('messageInput');
    input.value = 'Unsent reply for the existing conversation';
    const originalInput = input;
    tab.app.call('goHome');
    await tab.settle();
    assert.equal(tab.app.read('workspaceView'), 'home');
    assert.equal(tab.app.state.currentSessionId, null);
    assert.equal(tab.app.call('conversationView').isDraft, true);
    assert.deepEqual(JSON.parse(tab.app.read('composerKey')), ['alice', 'agent-a', 'draft']);
    assert.equal(input.value, '');
    assert.equal((await tab.app.read('drafts').read(JSON.stringify(['alice', 'agent-a', 's1']))).text,
        'Unsent reply for the existing conversation');
    assert.strictEqual(tab.elements.get('messageInput'), originalInput);
    assert.strictEqual(tab.elements.get('inputArea').parentNode, tab.elements.get('homeComposerSlot'));
    assert.equal(tab.requestLog.some(request => request.method === 'session.create' || request.method === 'task.create'), false);
});

test('real team workspace switches recipients at home without creating sessions and preserves per-recipient drafts and focus', async t => {
    const tab = await workspaceTab(t, { composer: true });
    tab.app.call('selectHomeRecipient', 'agent-a');
    await tab.settle();
    tab.elements.get('messageInput').value = 'Draft for A';
    tab.app.call('selectHomeRecipient', 'agent-b');
    await tab.settle();
    await tab.advance(0);
    assert.equal(tab.app.read('workspaceView'), 'home');
    assert.equal(tab.app.state.currentAgentId, 'agent-b');
    assert.equal(tab.app.state.currentSessionId, null);
    assert.equal(tab.elements.get('messageInput').value, '');
    assert.strictEqual(tab.document.activeElement, tab.elements.get('messageInput'));
    tab.elements.get('messageInput').value = 'Draft for B';
    tab.app.call('selectHomeRecipient', 'agent-a');
    await tab.settle();
    assert.equal(tab.elements.get('messageInput').value, 'Draft for A');
    tab.app.call('selectHomeRecipient', 'agent-b');
    await tab.settle();
    assert.equal(tab.elements.get('messageInput').value, 'Draft for B');
    assert.equal(tab.requestLog.some(request => request.method === 'session.create' || request.method === 'task.create'), false);
});

test('real team workspace first send creates one fresh session and never continues the previous conversation', async t => {
    const tab = await workspaceTab(t, { composer: true });
    const old = tab.app.state.sessions['agent-a'].s1;
    tab.elements.get('messageInput').value = 'Keep this old-session reply';
    tab.app.call('goHome');
    await tab.settle();
    tab.elements.get('messageInput').value = 'A new task from home';
    const sending = tab.app.call('sendMessage');
    const repeated = tab.app.call('sendMessage');
    assert.equal(tab.requests.filter(request => request.method === 'session.create').length, 1);
    const create = tab.take('session.create');
    assert.equal(create.params.agent_id, 'agent-a');
    tab.respond(create, { id: 'fresh-session', agent_id: 'agent-a', title: create.params.title,
        created_at: Date.now(), updated_at: Date.now(), message_count: 0, history_version: 1 });
    await tab.settle();
    if (tab.requests.some(request => request.method === 'session.rename')) tab.respond(tab.take('session.rename'), { status: 'ok' });
    await Promise.all([sending, repeated]);
    const task = tab.take('task.create');
    assert.equal(task.params.session_id, 'fresh-session');
    assert.equal(task.params.content, 'A new task from home');
    assert.equal(tab.app.state.currentSessionId, 'fresh-session');
    assert.equal(tab.app.read('workspaceView'), 'chat');
    assert.strictEqual(tab.elements.get('inputArea').parentNode, tab.elements.get('mainPane'));
    assert.equal(old.messages.length, 0);
    assert.equal((await tab.app.read('drafts').read(JSON.stringify(['alice', 'agent-a', 's1']))).text, 'Keep this old-session reply');
    assert.equal(tab.requestLog.filter(request => request.method === 'session.create').length, 1);
    assert.equal(tab.requestLog.filter(request => request.method === 'task.create').length, 1);
});

test('real team workspace discovers global waiting tasks without opening or loading their conversations', async t => {
    const tab = await workspaceTab(t);
    tab.app.call('setWorkspaceView', 'home');
    const syncing = tab.app.call('syncTaskSummaries');
    const request = tab.take('task.list');
    assert.deepEqual(structuredClone(request.params), { status: 'active', limit: 200 });
    tab.respond(request, { tasks: [summary()], counts: { running: 0, waiting: 1 }, version: 'tasks-1' });
    await syncing;
    assert.equal(tab.app.read("globalTaskSummaries.get('waiting-task').session_id"), 'unopened');
    assert.equal(tab.app.call('findSession', 'unopened'), null);
    assert.equal(tab.requestLog.some(request => request.method === 'message.list' || request.method === 'task.respond'), false);
    const unchanged = tab.app.call('syncTaskSummaries');
    const next = tab.take('task.list');
    assert.equal(next.params.if_version, 'tasks-1');
    tab.respond(next, { tasks: [], counts: { running: 0, waiting: 1 }, version: 'tasks-1', not_modified: true });
    await unchanged;
    assert.equal(tab.app.read('globalTaskSummaries.size'), 1);
});

test('real team workspace coalesces task change bursts without reading task bodies', async t => {
    const tab = await workspaceTab(t);
    for (let i = 0; i < 100; i++) tab.app.call('handleMessage', { method: 'task.changed', params: { task_id: 'waiting-task', session_id: 'unopened' } });
    await tab.advance(80);
    assert.equal(tab.requests.filter(request => request.method === 'task.list').length, 1);
    tab.respond(tab.take('task.list'), { tasks: [summary()], counts: { running: 0, waiting: 1 }, version: 'tasks-1' });
    await tab.settle();
    assert.deepEqual(tab.requestLog.map(request => request.method), ['task.list']);
});

test('real team workspace opens the real confirmation conversation before any approval is sent', async t => {
    const tab = await workspaceTab(t, { composer: true });
    tab.app.call('goHome');
    await tab.settle();
    tab.app.read('globalTaskSummaries').set('waiting-task', summary());
    const opening = tab.app.call('openTaskSummary', 'waiting-task');
    const listing = tab.take('session.list');
    const original = tab.app.state.sessions['agent-a'].s1;
    tab.respond(listing, { sessions: [original, { id: 'unopened', agent_id: 'agent-a', title: 'Waiting elsewhere',
        created_at: Date.now(), updated_at: Date.now(), message_count: 0, history_version: 1 }] });
    await opening;
    await tab.settle();
    assert.equal(tab.app.read('workspaceView'), 'chat');
    assert.equal(tab.app.state.currentSessionId, 'unopened');
    const history = tab.take('message.list');
    assert.equal(history.params.session_id, 'unopened');
    tab.respond(history, { messages: [], total: 0, history_version: 1, active_tasks: [{ ...summary(),
        content: { chunks: [{ type: 'confirm_required', confirm_id: 'real-confirmation', content: 'Continue the real task?' }] } }] });
    await tab.settle();
    const response = tab.app.state.sessions['agent-a'].unopened.messages[0];
    assert.equal(response.chunks[0].confirmId, 'real-confirmation');
    assert.match(tab.app.call('renderChunks', response.chunks, response), /data-confirm-id="real-confirmation"/);
    assert.equal(tab.requestLog.some(request => request.method === 'task.respond' || request.method === 'task.cancel'), false);
});

test('real team workspace restarts an expired task cursor without committing partial summaries', async t => {
    const tab = await workspaceTab(t);
    tab.app.read('globalTaskSummaries').set('previous', summary('previous', 's1'));
    const syncing = tab.app.call('syncTaskSummaries');
    tab.respond(tab.take('task.list'), { tasks: [summary('partial')], counts: { running: 0, waiting: 2 }, version: 'old-version', next_cursor: 'old-cursor' });
    await tab.settle();
    assert.equal(tab.app.read("globalTaskSummaries.has('partial')"), false);
    const page = tab.take('task.list');
    assert.equal(page.params.cursor, 'old-cursor');
    tab.respond(page, undefined, { code: -32602, message: 'cursor expired', data: { reason: 'cursor_expired' } });
    await tab.settle();
    const restarted = tab.take('task.list');
    assert.equal(restarted.params.cursor, undefined);
    assert.equal(restarted.params.if_version, undefined);
    tab.respond(restarted, { tasks: [summary('fresh')], counts: { running: 0, waiting: 1 }, version: 'new-version' });
    await syncing;
    assert.deepEqual([...tab.app.read('globalTaskSummaries').keys()], ['fresh']);
});

test('real team workspace discards old-account task-list pages and clears all global summaries', async t => {
    const tab = await workspaceTab(t);
    tab.app.read('globalTaskSummaries').set('alice-task', summary('alice-task', 's1'));
    const syncing = tab.app.call('syncTaskSummaries');
    tab.respond(tab.take('task.list'), { tasks: [summary('private-page-one')], counts: { running: 0, waiting: 2 }, version: 'alice-version', next_cursor: 'private-cursor' });
    await tab.settle();
    const oldPage = tab.take('task.list');
    const core = JSON.parse(tab.storage.values.get(CORE_KEY));
    tab.storage.seed(CORE_KEY, { ...core, token: 'bob-token', user: { id: 'bob', name: 'Bob' }, currentAgentId: null, currentSessionId: null });
    tab.window.dispatchEvent({ type: 'storage', key: CORE_KEY });
    await tab.settle();
    assert.equal(tab.app.state.user.id, 'bob');
    assert.equal(tab.app.read('globalTaskSummaries.size'), 0);
    tab.respond(oldPage, { tasks: [summary('private-page-two')], counts: { running: 0, waiting: 2 }, version: 'alice-version' });
    await syncing;
    assert.equal(tab.app.read('globalTaskSummaries.size'), 0);
    assert.equal(tab.app.read('taskSummaryVersion'), '');
});
