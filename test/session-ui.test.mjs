import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    createAppTab, SharedStorage, CORE_KEY, SESSION_PREFIX, seedAccount, localSession
} from './fixtures/app-sync-harness.mjs';

function accountWithSessions(...sessions) {
    const storage = new SharedStorage();
    seedAccount(storage, { 'agent-a': Object.fromEntries(sessions.map(session => [session.id, session])) });
    return storage;
}

test('real UI cache: saved messages survive a fresh page and use one JSON encoding', async t => {
    const session = localSession();
    session.messages = [{ id: 'u1', role: 'user', text: 'persist me', done: true, createdAt: Date.now() }];
    const storage = accountWithSessions(session);
    const first = await createAppTab({ storage }); t.after(() => first.close());
    first.app.call('saveState');
    const targetCaches = [...storage.values].filter(([key]) => key.startsWith(SESSION_PREFIX) && key.endsWith('agent-a'));
    assert.equal(targetCaches.length, 1, 'exactly one current-account cache should be kept for the target');
    const encoded = targetCaches[0][1];
    assert.equal(typeof JSON.parse(encoded), 'object', 'session cache should be encoded exactly once');
    const reloaded = await createAppTab({ storage }); t.after(() => reloaded.close());
    assert.equal(reloaded.app.state.sessions['agent-a'].s1.messages[0].text, 'persist me');
});

test('real UI cache: switching accounts cannot load the preceding account history', async t => {
    const session = localSession();
    session.messages = [{ id: 'private', role: 'user', text: 'Alice private history', done: true, createdAt: Date.now() }];
    const storage = accountWithSessions(session);
    const alice = await createAppTab({ storage }); t.after(() => alice.close());
    alice.app.call('saveState');
    const core = JSON.parse(storage.values.get(CORE_KEY));
    storage.seed(CORE_KEY, { ...core, token: 'bob-token', user: { id: 'bob', name: 'Bob', role: 'user' },
        currentAgentId: null, currentSessionId: null });
    const bob = await createAppTab({ storage }); t.after(() => bob.close());
    const loadedMessages = Object.values(bob.app.state.sessions).flatMap(sessions =>
        Object.values(sessions).flatMap(item => item.messages));
    assert.equal(loadedMessages.some(message => message.id === 'private'), false);
});

test('real UI cache: a previous double-encoded session cache is recovered on refresh', async t => {
    const session = localSession();
    session.messages = [{ id: 'u1', role: 'user', text: 'legacy cache', done: true, createdAt: Date.now() }];
    const storage = accountWithSessions();
    storage.seed(SESSION_PREFIX + 'agent-a', JSON.stringify(JSON.stringify({ s1: session })));
    const tab = await createAppTab({ storage }); t.after(() => tab.close());
    assert.equal(tab.app.state.sessions['agent-a'].s1?.messages[0]?.text, 'legacy cache');
});

test('real UI storage event: another tab saving state does not take over the current conversation', async t => {
    const storage = accountWithSessions(localSession('s1'), localSession('s2'));
    const first = await createAppTab({ storage }); t.after(() => first.close());
    const second = await createAppTab({ storage }); t.after(() => second.close());
    second.app.state.currentSessionId = 's2';
    first.app.state.currentSessionId = 's1';
    first.app.call('saveState');
    await second.flushStorage();
    assert.equal(second.app.state.currentAgentId, 'agent-a');
    assert.equal(second.app.state.currentSessionId, 's2', 'view selection belongs to this tab');
});

test('real UI session reconciliation keeps the live object used by an in-flight message request', async t => {
    const storage = accountWithSessions(localSession());
    const tab = await createAppTab({ storage }); t.after(() => tab.close());
    const liveSession = tab.app.state.sessions['agent-a'].s1;
    const sync = tab.app.call('syncAllSessions');
    tab.respond(tab.take('session.list'), { sessions: [{ id: 's1', agent_id: 'agent-a', title: 'server title',
        created_at: liveSession.createdAt, updated_at: Date.now(), message_count: 1 }] });
    await sync;
    assert.strictEqual(tab.app.state.sessions['agent-a'].s1, liveSession,
        'list refresh must not detach a message request from the live session');
    assert.equal(liveSession.title, 'server title');
});

test('real UI message reconciliation ignores an older response arriving after a newer snapshot', async t => {
    const storage = accountWithSessions(localSession());
    const tab = await createAppTab({ storage }); t.after(() => tab.close());
    const session = tab.app.state.sessions['agent-a'].s1;
    const first = tab.app.call('loadMessages', session);
    const oldRequest = tab.take('message.list');
    const second = tab.app.call('loadMessages', session);
    const newRequest = tab.take('message.list');
    tab.respond(newRequest, { messages: [{ id: 'new', role: 'user', content: { text: 'new snapshot' }, created_at: 2 }], total: 1 });
    await second;
    tab.respond(oldRequest, { messages: [{ id: 'old', role: 'user', content: { text: 'stale snapshot' }, created_at: 1 }], total: 1 });
    await first;
    assert.equal(session.messages.length, 1);
    assert.equal(session.messages[0].id, 'new');
    assert.equal(session.messages[0].text, 'new snapshot');
});

test('real UI delete: a delayed session list cannot resurrect a confirmed deletion', async t => {
    const storage = accountWithSessions(localSession());
    const tab = await createAppTab({ storage }); t.after(() => tab.close());
    const session = tab.app.state.sessions['agent-a'].s1;
    const oldList = tab.app.call('syncAllSessions');
    const oldRequest = tab.take('session.list');
    const deletion = tab.app.call('deleteSession', session);
    await tab.settle();
    tab.respond(tab.take('session.delete'), {});
    await deletion;
    tab.respond(oldRequest, { sessions: [{ id: 's1', agent_id: 'agent-a', title: 'deleted',
        created_at: session.createdAt, updated_at: session.updatedAt, message_count: 0 }] });
    await oldList;
    assert.equal(tab.app.state.sessions['agent-a']?.s1, undefined);
    assert.equal(tab.app.state.currentSessionId, null);
});

test('real UI delete: an old message response cannot mark a removed session as loaded again', async t => {
    const storage = accountWithSessions(localSession());
    const tab = await createAppTab({ storage }); t.after(() => tab.close());
    const session = tab.app.state.sessions['agent-a'].s1;
    const loading = tab.app.call('loadMessages', session);
    const oldRequest = tab.take('message.list');
    const deletion = tab.app.call('deleteSession', session);
    await tab.settle();
    tab.respond(tab.take('session.delete'), {});
    await deletion;
    tab.respond(oldRequest, { messages: [{ id: 'old', role: 'user', content: { text: 'deleted history' }, created_at: 1 }], total: 1 });
    await loading;
    assert.equal(tab.app.state.sessions['agent-a']?.s1, undefined);
    assert.equal(tab.app.read("loadedSessions.has('s1')"), false);
    assert.equal(storage.values.has(SESSION_PREFIX + 'agent-a'), false);
});

test('real UI clear: server persistence is required and failure leaves the history intact', async t => {
    const session = localSession();
    session.messages = [{ id: 'u1', role: 'user', text: 'keep if clear fails', done: true, createdAt: Date.now() }];
    const tab = await createAppTab({ storage: accountWithSessions(session) }); t.after(() => tab.close());
    const clearing = tab.app.call('clearCurrentSession');
    await tab.settle();
    const request = tab.take('session.clear');
    assert.equal(request.params.id, 's1');
    tab.respond(request, undefined, { code: -32000, message: 'database temporarily unavailable' });
    await clearing;
    assert.equal(tab.app.state.sessions['agent-a'].s1.messages[0].text, 'keep if clear fails');
});

test('real UI clear: an older message snapshot cannot put cleared history back', async t => {
    const session = localSession();
    session.messages = [{ id: 'u1', role: 'user', text: 'old history', done: true, createdAt: Date.now() }];
    const tab = await createAppTab({ storage: accountWithSessions(session) }); t.after(() => tab.close());
    const live = tab.app.state.sessions['agent-a'].s1;
    const loading = tab.app.call('loadMessages', live);
    const oldRequest = tab.take('message.list');
    const clearing = tab.app.call('clearCurrentSession');
    await tab.settle();
    tab.respond(tab.take('session.clear'), {});
    await clearing;
    tab.respond(oldRequest, { messages: [{ id: 'u1', role: 'user', content: { text: 'old history' }, created_at: 1 }], total: 1 });
    await loading;
    assert.equal(live.messages.length, 0);
    assert.equal(live.messageCount, 0);
});

test('real UI task snapshot: a fresh page recovers a running task and then the persisted final response', async t => {
    const tab = await createAppTab({ storage: accountWithSessions(localSession()) }); t.after(() => tab.close());
    const session = tab.app.state.sessions['agent-a'].s1;
    const first = tab.app.call('loadMessages', session);
    tab.respond(tab.take('message.list'), { messages: [], total: 0, active_tasks: [{
        task_id: 'task-1', session_id: 's1', agent_id: 'agent-a', created_at: Date.now() - 2000,
        status: 'running', content: { chunks: [{ type: 'text', content: 'partial response' }] }
    }] });
    await first;
    assert.equal(tab.app.read("pendingTasks.get('task-1')?.done"), false);
    const partial = session.messages.find(message => message.taskId === 'task-1');
    assert.equal(partial?.done, false);
    assert.equal(partial?.chunks[0]?.text, 'partial response');
    const completion = tab.app.call('syncSessionFromServer', session);
    tab.respond(tab.take('message.list'), { messages: [{ id: 'server-answer', role: 'assistant',
        agent_id: 'agent-a', task_id: 'task-1', created_at: Date.now(),
        content: { chunks: [{ type: 'text', content: 'complete response, including missed chunks' }] }
    }], total: 1, active_tasks: [] });
    await completion;
    assert.equal(tab.app.read("pendingTasks.has('task-1')"), false);
    assert.equal(session.messages.length, 1, 'the live placeholder is replaced, not duplicated');
    assert.equal(session.messages[0].id, 'server-answer');
    assert.equal(session.messages[0].done, true);
    assert.equal(session.messages[0].chunks[0].text, 'complete response, including missed chunks');
});

test('real UI task snapshot: waiting interaction is restored without a cached pending-task ID', async t => {
    const tab = await createAppTab({ storage: accountWithSessions(localSession()) }); t.after(() => tab.close());
    const session = tab.app.state.sessions['agent-a'].s1;
    const loading = tab.app.call('loadMessages', session);
    tab.respond(tab.take('message.list'), { messages: [], total: 0, active_tasks: [{
        task_id: 'confirm-task', session_id: 's1', agent_id: 'agent-a', created_at: Date.now(),
        status: 'waiting', content: { chunks: [{ type: 'confirm_required', confirm_id: 'approval-1', content: 'Allow this action?' }] }
    }] });
    await loading;
    assert.equal(tab.app.read("pendingTasks.get('confirm-task')?.waitingForInput"), true);
    assert.equal(tab.app.read('hasActiveTask()'), true);
    assert.equal(session.messages[0]?.chunks[0]?.confirmId, 'approval-1');
});

test('real UI reconnect: authenticate, reconcile the directory, then fetch the live current session', async t => {
    const tab = await createAppTab({ storage: accountWithSessions(localSession()) }); t.after(() => tab.close());
    const original = tab.app.state.sessions['agent-a'].s1;
    tab.app.run('ws = null; wsConnected = false');
    tab.app.call('connect');
    const socket = tab.sockets.at(-1);
    socket.onopen();
    const authenticate = tab.take('auth');
    socket.receive({ jsonrpc: '2.0', id: authenticate.id, result: {} });
    await tab.settle();
    assert.equal(tab.requests.some(request => request.method === 'session.list'), false,
        'group hydration must finish before directory reconciliation');
    const groups = tab.take('group.list');
    socket.receive({ jsonrpc: '2.0', id: groups.id, result: { groups: [] } });
    await tab.settle();
    assert.equal(tab.requests.some(request => request.method === 'message.list'), false,
        'message fetch must wait for the session directory');
    const directory = tab.take('session.list');
    socket.receive({ jsonrpc: '2.0', id: directory.id, result: { sessions: [{ id: 's1', agent_id: 'agent-a',
        title: 'server session', created_at: original.createdAt, updated_at: Date.now(), message_count: 1 }] } });
    await tab.settle();
    assert.equal(tab.requests.filter(request => request.method === 'session.list').length, 0,
        'the selected agent does not start a racing second directory request');
    const messages = tab.take('message.list');
    assert.equal(messages.params.session_id, 's1');
    socket.receive({ jsonrpc: '2.0', id: messages.id, result: { messages: [{ id: 'latest', role: 'user',
        content: { text: 'latest server history' }, created_at: Date.now() }], total: 1, active_tasks: [] } });
    await tab.settle();
    const live = tab.app.state.sessions['agent-a'].s1;
    assert.strictEqual(live, original);
    assert.equal(live.messages[0]?.text, 'latest server history');
});

test('real UI streaming race: an older active-task snapshot cannot revive a task already completed locally', async t => {
    const tab = await createAppTab({ storage: accountWithSessions(localSession()) }); t.after(() => tab.close());
    const session = tab.app.state.sessions['agent-a'].s1;
    const active = { task_id: 'task-1', session_id: 's1', agent_id: 'agent-a',
        created_at: Date.now(), status: 'running', content: { chunks: [{ type: 'text', content: 'begin ' }] } };
    const initial = tab.app.call('loadMessages', session);
    tab.respond(tab.take('message.list'), { messages: [], total: 0, active_tasks: [active] });
    await initial;
    const older = tab.app.call('loadMessages', session);
    const olderRequest = tab.take('message.list');
    tab.app.call('handleTaskProgress', { task_id: 'task-1', session_id: 's1', agent_id: 'agent-a',
        type: 'text', content: 'finished', done: true });
    assert.equal(tab.app.read("pendingTasks.has('task-1')"), false);
    tab.respond(olderRequest, { messages: [], total: 0, active_tasks: [active] });
    await older;
    assert.equal(tab.app.read("pendingTasks.has('task-1')"), false, 'a stale snapshot cannot restart a completed task');
    const response = session.messages.find(message => message.taskId === 'task-1');
    assert.equal(response?.done, true);
    assert.match(response?.chunks.map(chunk => chunk.text).join(''), /finished/);
});

test('real UI stop: cancel only the selected conversation and retain running state when cancellation fails', async t => {
    const first = localSession('s1'), other = localSession('s2');
    for (const [session, id] of [[first, 'task-current'], [other, 'task-other']]) {
        session.messages = [{ id: 'message-' + id, role: 'assistant', taskId: id,
            chunks: [], done: false, createdAt: Date.now() }];
    }
    const tab = await createAppTab({ storage: accountWithSessions(first, other) }); t.after(() => tab.close());
    const tasks = tab.app.read('pendingTasks');
    for (const [sessionId, taskId] of [['s1', 'task-current'], ['s2', 'task-other']]) {
        tasks.set(taskId, { taskId, messageId: 'message-' + taskId, agentId: 'agent-a', sessionId,
            done: false, accepted: true, startTime: Date.now(), lastActivity: Date.now() });
    }
    const stopping = tab.app.call('stopCurrentTask');
    const request = tab.take('task.cancel');
    assert.deepEqual(structuredClone(request.params), { task_id: 'task-current', session_id: 's1', agent_id: 'agent-a' });
    assert.equal(tab.requests.some(item => item.method === 'task.cancel'), false, 'other conversation is not cancelled');
    tab.respond(request, undefined, { code: -32000, message: 'agent not reachable' });
    await stopping;
    for (const taskId of ['task-current', 'task-other']) assert.equal(tasks.get(taskId)?.done, false);
    assert.equal(tasks.get('task-current').cancelling, false);
    assert.equal(tab.app.state.sessions['agent-a'].s1.messages[0].done, false);
    assert.equal(tab.app.state.sessions['agent-a'].s2.messages[0].done, false);
});

test('real UI page init: cached running and waiting messages are recovered without being labelled failed', async t => {
    const session = localSession();
    session.messages = [{ id: 'cached-active', role: 'assistant', taskId: 'task-1', done: false,
        createdAt: Date.now() - 1000, chunks: [{ type: 'confirm_required', text: 'Continue?', confirmId: 'c1' }] }];
    const tab = await createAppTab({ storage: accountWithSessions(session), bindEvents: false }); t.after(() => tab.close());
    tab.app.replace('connect', () => {});
    tab.app.call('init');
    await tab.settle();
    const recovered = tab.app.read("pendingTasks.get('task-1')");
    assert.equal(recovered?.done, false);
    assert.equal(recovered?.recovered, true);
    assert.equal(recovered?.waitingForInput, true);
    const message = tab.app.state.sessions['agent-a'].s1.messages[0];
    assert.equal(message.done, false);
    assert.equal(message.errorText, undefined);
});

test('real UI streaming race: a chunk received during a snapshot is retained exactly once', async t => {
    const tab = await createAppTab({ storage: accountWithSessions(localSession()) }); t.after(() => tab.close());
    const session = tab.app.state.sessions['agent-a'].s1;
    const active = { task_id: 'task-1', session_id: 's1', agent_id: 'agent-a', created_at: Date.now(),
        status: 'running', content: { chunks: [{ type: 'text', content: 'begin ' }] } };
    const initial = tab.app.call('loadMessages', session);
    tab.respond(tab.take('message.list'), { messages: [], total: 0, active_tasks: [active] });
    await initial;
    const snapshot = tab.app.call('loadMessages', session);
    const request = tab.take('message.list');
    tab.app.call('handleTaskProgress', { task_id: 'task-1', session_id: 's1', agent_id: 'agent-a',
        type: 'text', content: 'streamed tail', done: false });
    tab.respond(request, { messages: [], total: 0, active_tasks: [active] });
    await snapshot;
    assert.equal(session.messages.length, 1);
    assert.equal(session.messages[0].chunks.map(chunk => chunk.text).join(''), 'begin streamed tail');
    assert.equal(session.messages[0].done, false);
    assert.equal(tab.app.read("pendingTasks.get('task-1')?.done"), false);
});

test('real UI server change: an unknown conversation is discovered without loading its unopened history or taking selection', async t => {
    const tab = await createAppTab({ storage: accountWithSessions(localSession()) }); t.after(() => tab.close());
    tab.app.call('handleMessage', { method: 'session.changed', params: { session_id: 's2', agent_id: 'agent-a' } });
    await tab.advance(80);
    const info = tab.take('session.info');
    assert.equal(info.params.id, 's2');
    tab.respond(info, { session: { id: 's2', agent_id: 'agent-a', title: 'From another tab',
        created_at: Date.now(), updated_at: Date.now(), message_count: 1, history_version: 1 } });
    await tab.settle();
    assert.equal(tab.app.state.sessions['agent-a'].s2.title, 'From another tab');
    assert.equal(tab.app.state.sessions['agent-a'].s2.messageCount, 1);
    assert.equal(tab.app.state.sessions['agent-a'].s2.messages.length, 0);
    assert.equal(tab.app.state.currentSessionId, 's1');
    assert.equal(tab.requests.some(request => request.method === 'session.list' || request.method === 'message.list'), false);
});

test('real UI account race: a previous account message snapshot is discarded after a storage login change', async t => {
    const storage = accountWithSessions(localSession());
    const tab = await createAppTab({ storage }); t.after(() => tab.close());
    const aliceSession = tab.app.state.sessions['agent-a'].s1;
    const snapshot = tab.app.call('loadMessages', aliceSession).catch(() => {});
    const oldRequest = tab.take('message.list');
    const core = JSON.parse(storage.values.get(CORE_KEY));
    storage.seed(CORE_KEY, { ...core, token: 'bob-token', user: { id: 'bob', name: 'Bob' },
        currentAgentId: null, currentSessionId: null });
    tab.window.dispatchEvent({ type: 'storage', key: CORE_KEY });
    await tab.settle();
    assert.equal(tab.app.state.user.id, 'bob');
    tab.respond(oldRequest, { messages: [{ id: 'private-alice', role: 'user',
        content: { text: 'Alice response arriving late' }, created_at: Date.now() }], total: 1, active_tasks: [] });
    await snapshot;
    const messages = Object.values(tab.app.state.sessions).flatMap(sessions => Object.values(sessions)
        .flatMap(session => session.messages));
    assert.equal(messages.some(message => message.id === 'private-alice'), false);
    assert.equal(aliceSession.messages.some(message => message.id === 'private-alice'), false);
});

function richStoredChunks() {
    return [
        { type: 'text', content: 'A complete ' },
        { type: 'text', content: [{ type: 'text', text: 'paragraph.' }] },
        { type: 'result', name: 'Report', content: [
            { type: 'text', text: 'Generated report' },
            { type: 'image', mimeType: 'image/png', data: 'aW1hZ2U=' },
            { type: 'resource', resource: { uri: 'fixture:///report.csv', mimeType: 'text/csv', text: 'name,value\nAlpha,42' } }
        ] },
        { type: 'prompt_required', prompt_id: 'pick-options', content: 'Select report sections',
            options: ['Summary', 'Details'], multi: true, allow_free_text: true,
            answered: true, answer: ['Summary', 'Details'] },
        { type: 'confirm_required', confirm_id: 'cancelled-confirm', content: 'Continue?',
            cancelled: true, reason: 'task_cancelled' }
    ];
}

function assertRichReply(tab, message) {
    assert.equal(message.chunks.length, 4, 'consecutive text packets have the same grouping after refresh as while streaming');
    assert.equal(message.chunks[0].text, 'A complete paragraph.');
    const result = message.chunks[1];
    assert.equal(result.name, 'Report');
    assert.equal(result.items.length, 3);
    assert.equal(result.items[1].data, 'aW1hZ2U=');
    assert.equal(result.items[1].mimeType, 'image/png');
    assert.equal(result.items[2].resource.uri, 'fixture:///report.csv');
    assert.equal(result.items[2].resource.text, 'name,value\nAlpha,42');
    const prompt = message.chunks[2];
    assert.equal(prompt.promptId, 'pick-options');
    assert.deepEqual(structuredClone(prompt.options), ['Summary', 'Details']);
    assert.equal(prompt.multi, true);
    assert.equal(prompt.allowFreeText, true);
    assert.equal(prompt.answered, true);
    assert.deepEqual(structuredClone(prompt.answer), ['Summary', 'Details']);
    assert.equal(message.chunks[3].cancelled, true);
    assert.equal(message.chunks[3].reason, 'task_cancelled');
    const html = tab.app.call('renderChunks', message.chunks, message);
    assert.match(html, /data:image\/png;base64,aW1hZ2U=/, 'the restored image is rendered');
    assert.match(html, /csv-table/, 'the restored resource still renders as its CSV table');
    assert.match(html, /data-multi="1"/);
    assert.match(html, /data-allow-free="1"/);
    assert.match(html, /已回复：Summary、Details/);
    assert.match(html, /已撤销：任务取消/);
}

test('real UI restored history preserves rich results, answered prompts and streamed paragraph grouping', async t => {
    const tab = await createAppTab({ storage: accountWithSessions(localSession()) }); t.after(() => tab.close());
    const session = tab.app.state.sessions['agent-a'].s1;
    const loading = tab.app.call('loadMessages', session);
    tab.respond(tab.take('message.list'), { messages: [{ id: 'rich-history', role: 'assistant',
        task_id: 'rich-task', agent_id: 'agent-a', created_at: Date.now(), content: { chunks: richStoredChunks() }
    }], total: 1, active_tasks: [] });
    await loading;
    assert.equal(session.messages[0].done, true);
    assertRichReply(tab, session.messages[0]);
});

test('real UI active snapshot preserves images, resources and prior answered interactions during refresh', async t => {
    const tab = await createAppTab({ storage: accountWithSessions(localSession()) }); t.after(() => tab.close());
    const session = tab.app.state.sessions['agent-a'].s1;
    const loading = tab.app.call('loadMessages', session);
    tab.respond(tab.take('message.list'), { messages: [], total: 0, active_tasks: [{
        task_id: 'rich-task', session_id: 's1', agent_id: 'agent-a', created_at: Date.now(), status: 'running',
        content: { chunks: richStoredChunks() }
    }] });
    await loading;
    assert.equal(session.messages[0].done, false);
    assertRichReply(tab, session.messages[0]);
});

test('real UI failed history restores error and duration and reports the last task as unsuccessful', async t => {
    const tab = await createAppTab({ storage: accountWithSessions(localSession()) }); t.after(() => tab.close());
    const session = tab.app.state.sessions['agent-a'].s1;
    const loading = tab.app.call('loadMessages', session);
    tab.respond(tab.take('message.list'), { messages: [{ id: 'failed-history', role: 'assistant',
        task_id: 'failed-task', agent_id: 'agent-a', created_at: Date.now(),
        content: { chunks: [{ type: 'text', content: 'Partial output' }], error: 'upstream timeout', duration_ms: 4200 }
    }], total: 1, active_tasks: [] });
    await loading;
    const message = session.messages[0];
    assert.equal(message.done, true);
    assert.equal(message.errorText, 'upstream timeout');
    assert.equal(message.durationMs, 4200);
    assert.equal(tab.app.call('isFailedMessage', message), true);
    tab.realPresentation.get('renderTaskStatus')();
    const status = tab.elements.get('taskStatus');
    assert.match(status.children[0].textContent, /上次任务未成功/);
    assert.doesNotMatch(status.children[0].textContent, /上次任务已完成/);
});

test('real UI authoritative snapshot removes an old cached optimistic ghost with no server task', async t => {
    const session = localSession();
    session.messages = [{ id: 'abandoned-user', role: 'user', taskId: 'gone-task', text: 'ghost submission',
        __optimistic: true, createdAt: Date.now(), done: true }];
    const tab = await createAppTab({ storage: accountWithSessions(session) }); t.after(() => tab.close());
    const live = tab.app.state.sessions['agent-a'].s1;
    assert.equal(live.messages.length, 1, 'the fixture really starts with the legacy cached flag');
    const loading = tab.app.call('loadMessages', live);
    tab.respond(tab.take('message.list'), { messages: [], total: 0, active_tasks: [] });
    await loading;
    assert.equal(live.messages.length, 0);
    assert.equal(tab.app.read('pendingTasks.size'), 0);
});


test('real UI storage outage keeps the last history and shows a persistent sync notice until recovery', async t => {
    const initial = localSession();
    initial.messages = [{ id: 'kept', role: 'user', text: 'keep this', __server: true, createdAt: 1 }];
    const tab = await createAppTab({ storage: accountWithSessions(initial) }); t.after(() => tab.close());
    const session = tab.app.state.sessions['agent-a'].s1;
    const sync = tab.app.call('syncSessionFromServer', session);
    tab.respond(tab.take('message.list'), undefined, { code: -32603, message: 'storage error' });
    await sync;
    assert.equal(session.messages[0].text, 'keep this');
    assert.equal(tab.elements.get('connectionBanner').hidden, false);
    assert.match(tab.elements.get('connectionBanner').textContent, /未能与服务器同步/);
    const recovery = tab.app.call('syncSessionFromServer', session);
    tab.respond(tab.take('message.list'), { messages: [{ id: 'kept', role: 'user', content: { text: 'keep this' }, created_at: 1 }], total: 1, active_tasks: [] });
    await recovery;
    assert.equal(tab.elements.get('connectionBanner').hidden, true);
});
