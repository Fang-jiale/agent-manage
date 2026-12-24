import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createAppTab, SharedStorage, seedAccount, localSession } from './fixtures/app-sync-harness.mjs';

function storageWithSessions(...ids) {
    const storage = new SharedStorage();
    seedAccount(storage, { 'agent-a': Object.fromEntries(ids.map(id => [id, localSession(id)])) });
    return storage;
}

function remoteSession(id, historyVersion = 1) {
    return { id, agent_id: 'agent-a', title: id, created_at: Date.now(), updated_at: Date.now(),
        message_count: 1, history_version: historyVersion };
}

async function loadSnapshot(tab, id, version = 1) {
    const session = tab.app.state.sessions['agent-a'][id];
    const loading = tab.app.call('loadMessages', session);
    const request = tab.take('message.list');
    assert.equal(request.params.session_id, id);
    tab.respond(request, { messages: [{ id: id + '-body', role: 'user', task_id: id + '-task',
        content: { text: 'body for ' + id }, created_at: 1 }], total: 1, history_version: version, active_tasks: [] });
    await loading;
    return session;
}

async function finishDirectoryRefresh(tab) {
    const directory = tab.take('session.list');
    tab.respond(directory, { sessions: [remoteSession('s1')], version: 'directory-1' });
    await tab.settle();
    const history = tab.take('message.list');
    tab.respond(history, { messages: [], total: 0, history_version: 1, active_tasks: [] });
    await tab.settle();
}

test('UI load: 100 identical session changes coalesce into one targeted metadata and history request', async t => {
    const tab = await createAppTab({ storage: storageWithSessions('s1', 's2') }); t.after(() => tab.close());
    await loadSnapshot(tab, 's1');
    tab.requestLog.length = 0;
    for (let i = 0; i < 100; i++) {
        tab.app.call('handleMessage', { method: 'session.changed', params: { session_id: 's1', agent_id: 'agent-a' } });
    }
    await tab.advance(80);
    assert.equal(tab.requests.filter(request => request.method === 'session.info').length, 1);
    assert.equal(tab.requests.some(request => request.method === 'session.list'), false);
    const info = tab.take('session.info');
    assert.equal(info.params.id, 's1');
    tab.respond(info, { session: remoteSession('s1', 2) });
    await tab.settle();
    const history = tab.take('message.list');
    assert.equal(history.params.session_id, 's1');
    tab.respond(history, { messages: [], total: 0, history_version: 2, active_tasks: [] });
    await tab.settle();
    await tab.advance(80);
    assert.deepEqual(tab.requestLog.map(request => request.method), ['session.info', 'message.list']);
});

test('UI load: a change to an opened background conversation never refreshes the selected conversation', async t => {
    const tab = await createAppTab({ storage: storageWithSessions('s1', 's2') }); t.after(() => tab.close());
    await loadSnapshot(tab, 's1');
    const background = await loadSnapshot(tab, 's2');
    tab.requestLog.length = 0;
    tab.app.call('handleMessage', { method: 'session.changed', params: { session_id: 's2', agent_id: 'agent-a' } });
    await tab.advance(80);
    const info = tab.take('session.info');
    assert.equal(info.params.id, 's2');
    tab.respond(info, { session: remoteSession('s2', 2) });
    await tab.settle();
    const history = tab.take('message.list');
    assert.equal(history.params.session_id, 's2');
    tab.respond(history, { messages: [{ id: 'updated-s2', role: 'user',
        content: { text: 'updated background' }, created_at: 2 }], total: 1, history_version: 2, active_tasks: [] });
    await tab.settle();
    assert.equal(background.messages[0].text, 'updated background');
    assert.equal(tab.app.state.currentSessionId, 's1');
    assert.equal(tab.app.state.sessions['agent-a'].s1.messages[0].text, 'body for s1');
    assert.equal(tab.requestLog.some(request => request.method === 'session.list' || request.params?.session_id === 's1'), false);
});

test('UI load: unknown conversation changes discover metadata without eagerly loading unopened history', async t => {
    const tab = await createAppTab({ storage: storageWithSessions('s1') }); t.after(() => tab.close());
    tab.app.call('handleMessage', { method: 'session.changed', params: { session_id: 's2', agent_id: 'agent-a' } });
    await tab.advance(80);
    const info = tab.take('session.info');
    assert.equal(info.params.id, 's2');
    tab.respond(info, { session: remoteSession('s2', 7) });
    await tab.settle();
    assert.equal(tab.app.state.sessions['agent-a'].s2.title, 's2');
    assert.equal(tab.app.state.sessions['agent-a'].s2.messageCount, 1);
    assert.equal(tab.app.state.currentSessionId, 's1');
    assert.deepEqual(tab.requestLog.map(request => request.method), ['session.info']);
});

test('UI load: unchanged history keeps the body and task state instead of rebuilding or clearing them', async t => {
    const tab = await createAppTab({ storage: storageWithSessions('s1') }); t.after(() => tab.close());
    const session = await loadSnapshot(tab, 's1', 7);
    const body = session.messages;
    const task = { taskId: 'task-after-snapshot', messageId: 'stream', agentId: 'agent-a', sessionId: 's1',
        done: false, accepted: true, waitingForInput: true, startTime: Date.now(), lastActivity: Date.now() };
    body.push({ id: 'stream', role: 'assistant', taskId: task.taskId, done: false, chunks: [{ type: 'text', text: 'still running' }] });
    tab.app.read('pendingTasks').set(task.taskId, task);
    tab.renders.length = 0;
    const loading = tab.app.call('loadMessages', session);
    const request = tab.take('message.list');
    assert.equal(request.params.if_version, undefined, 'local pending tasks require a full authoritative task snapshot');
    tab.respond(request, { not_modified: true, history_version: 7, total: 1 });
    await loading;
    assert.strictEqual(session.messages, body);
    assert.strictEqual(tab.app.read('pendingTasks').get(task.taskId), task);
    assert.equal(task.waitingForInput, true);
    assert.equal(session.messages[0].text, 'body for s1');
    assert.equal(session.messages[1].chunks[0].text, 'still running');
    assert.equal(tab.renders.some(render => render.name === 'renderChat'), false);
});

test('UI load: unchanged directory requests use its version and preserve live entities', async t => {
    const tab = await createAppTab({ storage: storageWithSessions('s1') }); t.after(() => tab.close());
    const session = tab.app.state.sessions['agent-a'].s1;
    const first = tab.app.call('syncAllSessions');
    tab.respond(tab.take('session.list'), { sessions: [remoteSession('s1')], version: 'directory-1' });
    await first;
    const sessions = tab.app.state.sessions;
    tab.renders.length = 0;
    const second = tab.app.call('syncAllSessions');
    const request = tab.take('session.list');
    assert.equal(request.params.if_version, 'directory-1');
    tab.respond(request, { not_modified: true, version: 'directory-1' });
    await second;
    assert.strictEqual(tab.app.state.sessions, sessions);
    assert.strictEqual(tab.app.state.sessions['agent-a'].s1, session);
    assert.equal(tab.renders.some(render => render.name === 'renderChat' || render.name === 'renderSessions'), false);
});

test('UI load: visible idle reconciliation runs every five minutes instead of every thirty seconds', async t => {
    const tab = await createAppTab({ storage: storageWithSessions('s1'), bindEvents: false }); t.after(() => tab.close());
    tab.app.replace('connect', () => {});
    tab.app.call('init');
    await tab.settle();
    await tab.advance(299_999);
    assert.equal(tab.requestLog.length, 0);
    await tab.advance(81);
    assert.equal(tab.requests.filter(request => request.method === 'session.list').length, 1);
    await finishDirectoryRefresh(tab);
    const count = tab.requestLog.length;
    await tab.advance(299_919);
    assert.equal(tab.requestLog.length, count);
    await tab.advance(81);
    assert.equal(tab.requests.filter(request => request.method === 'session.list').length, 1);
});

test('UI load: hidden pages do not poll even across multiple idle intervals', async t => {
    const tab = await createAppTab({ storage: storageWithSessions('s1'), bindEvents: false }); t.after(() => tab.close());
    tab.app.replace('connect', () => {});
    tab.app.call('init');
    await tab.settle();
    tab.document.hidden = true;
    tab.document.visibilityState = 'hidden';
    tab.document.dispatchEvent({ type: 'visibilitychange' });
    await tab.advance(600_100);
    assert.equal(tab.requestLog.length, 0);
});

test('UI load: quick focus changes do not request a fresh directory, while a long absence does', async t => {
    const tab = await createAppTab({ storage: storageWithSessions('s1') }); t.after(() => tab.close());
    const initial = tab.app.call('refreshServerState');
    await finishDirectoryRefresh(tab);
    await initial;
    tab.requestLog.length = 0;
    tab.document.hidden = true; tab.document.visibilityState = 'hidden';
    tab.document.dispatchEvent({ type: 'visibilitychange' });
    tab.window.dispatchEvent({ type: 'blur' });
    await tab.advance(1000);
    tab.document.hidden = false; tab.document.visibilityState = 'visible';
    tab.document.dispatchEvent({ type: 'visibilitychange' });
    for (let i = 0; i < 10; i++) tab.window.dispatchEvent({ type: 'focus' });
    await tab.advance(80);
    assert.equal(tab.requestLog.length, 0);
    tab.document.hidden = true; tab.document.visibilityState = 'hidden';
    tab.document.dispatchEvent({ type: 'visibilitychange' });
    tab.window.dispatchEvent({ type: 'blur' });
    await tab.advance(31_000);
    tab.document.hidden = false; tab.document.visibilityState = 'visible';
    tab.document.dispatchEvent({ type: 'visibilitychange' });
    tab.window.dispatchEvent({ type: 'focus' });
    await tab.advance(80);
    assert.equal(tab.requests.filter(request => request.method === 'session.list').length, 1);
});

test('UI load: idle history uses if_version and not_modified does not rebuild the body', async t => {
    const tab = await createAppTab({ storage: storageWithSessions('s1') }); t.after(() => tab.close());
    const session = await loadSnapshot(tab, 's1', 7);
    const body = session.messages;
    tab.renders.length = 0;
    const loading = tab.app.call('loadMessages', session);
    const request = tab.take('message.list');
    assert.equal(request.params.if_version, 7);
    tab.respond(request, { not_modified: true, history_version: 7, total: 1 });
    await loading;
    assert.strictEqual(session.messages, body);
    assert.equal(tab.renders.some(render => render.name === 'renderChat'), false);
});

test('UI load: unchanged metadata with no active tasks skips the redundant history request', async t => {
    const tab = await createAppTab({ storage: storageWithSessions('s1') }); t.after(() => tab.close());
    const session = await loadSnapshot(tab, 's1', 7);
    session.remoteHistoryVersion = 7;
    tab.requestLog.length = 0;
    tab.app.call('handleMessage', { method: 'session.changed', params: { session_id: 's1', agent_id: 'agent-a' } });
    await tab.advance(80);
    const request = tab.take('session.info');
    assert.equal(request.params.if_version, 7);
    tab.respond(request, { not_modified: true, history_version: 7, has_active_tasks: false });
    await tab.settle();
    assert.deepEqual(tab.requestLog.map(item => item.method), ['session.info']);
    assert.equal(session.messages[0].text, 'body for s1');
});

test('UI load: recovered local pending tasks force a full snapshot even when metadata version is unchanged', async t => {
    const tab = await createAppTab({ storage: storageWithSessions('s1') }); t.after(() => tab.close());
    const session = await loadSnapshot(tab, 's1', 7);
    session.remoteHistoryVersion = 7;
    session.messages.push({ id: 'ghost-run', role: 'assistant', taskId: 'gone-after-restart',
        chunks: [], done: false, createdAt: 2 });
    tab.app.read('pendingTasks').set('gone-after-restart', { taskId: 'gone-after-restart', messageId: 'ghost-run',
        agentId: 'agent-a', sessionId: 's1', done: false, accepted: true, recovered: true });
    tab.requestLog.length = 0;
    tab.app.call('handleMessage', { method: 'session.changed', params: { session_id: 's1', agent_id: 'agent-a' } });
    await tab.advance(80);
    tab.respond(tab.take('session.info'), { not_modified: true, history_version: 7, has_active_tasks: false });
    await tab.settle();
    const history = tab.take('message.list');
    assert.equal(history.params.if_version, undefined);
    tab.respond(history, { messages: [{ id: 's1-body', role: 'user', task_id: 's1-task',
        content: { text: 'body for s1' }, created_at: 1 }], total: 1, history_version: 7, active_tasks: [] });
    await tab.settle();
    assert.equal(tab.app.read("pendingTasks.has('gone-after-restart')"), false);
    assert.equal(session.messages.some(message => message.id === 'ghost-run'), false);
});

test('UI load: successful metadata retry for an unopened conversation clears its failure and focus pressure', async t => {
    const tab = await createAppTab({ storage: storageWithSessions('s1') }); t.after(() => tab.close());
    const notify = () => tab.app.call('handleMessage', { method: 'session.changed', params: { session_id: 's2', agent_id: 'agent-a' } });
    notify();
    await tab.advance(80);
    tab.respond(tab.take('session.info'), undefined, { code: -32603, message: 'temporary metadata storage error' });
    await tab.settle();
    assert.equal(tab.app.read("sessionInfoFailures.has('s2')"), true);
    assert.equal(tab.app.read("sessionSyncFailures.has('s2')"), true);
    notify();
    await tab.advance(80);
    tab.respond(tab.take('session.info'), { session: remoteSession('s2', 1), has_active_tasks: false });
    await tab.settle();
    assert.equal(tab.app.read("sessionInfoFailures.has('s2')"), false);
    assert.equal(tab.app.read("sessionSyncFailures.has('s2')"), false);
    assert.equal(tab.elements.get('connectionBanner').hidden, true);
    tab.requestLog.length = 0;
    tab.window.dispatchEvent({ type: 'focus' });
    await tab.advance(80);
    assert.equal(tab.requestLog.length, 0, 'a recovered metadata error must not force an immediate full refresh');
});

test('UI load: simultaneous background history refreshes share one in-flight request', async t => {
    const tab = await createAppTab({ storage: storageWithSessions('s1') }); t.after(() => tab.close());
    const session = tab.app.state.sessions['agent-a'].s1;
    const first = tab.app.call('syncSessionFromServer', session);
    const second = tab.app.call('syncSessionFromServer', session);
    assert.equal(tab.requests.filter(request => request.method === 'message.list').length, 1);
    tab.respond(tab.take('message.list'), { messages: [], total: 0, history_version: 1, active_tasks: [] });
    await Promise.all([first, second]);
    assert.equal(tab.requestLog.filter(request => request.method === 'message.list').length, 1);
});
