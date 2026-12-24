import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decodeSessionCache, cacheReplacer, mergeRemoteSession, reconcileHistory } from '../static/session-sync.js';

const user = (id, taskId, createdAt, extra = {}) => ({ id, role: 'user', taskId, createdAt, text: id, ...extra });
const assistant = (id, taskId, createdAt, extra = {}) => ({ id, role: 'assistant', taskId, createdAt,
    chunks: [{ type: 'text', text: id }], done: false, ...extra });
const ids = messages => messages.map(message => message.id);

test('session cache accepts object, JSON and legacy double JSON without mutating the source', () => {
    const cached = { one: { id: 'one', agentId: 'agent-a', updatedAt: 123,
        messages: [user('u1', 'task', 1), assistant('a1', 'task', 2)] } };
    const snapshot = structuredClone(cached);
    for (const value of [cached, JSON.stringify(cached), JSON.stringify(JSON.stringify(cached))]) {
        assert.deepEqual(decodeSessionCache(value), cached);
    }
    assert.deepEqual(cached, snapshot);
});

test('damaged cache entries and unsafe map keys cannot become sessions or crash message rendering', () => {
    for (const value of [null, [], 1, 'broken JSON', 'null', '[]', JSON.stringify(JSON.stringify(JSON.stringify({})))]) {
        assert.deepEqual(decodeSessionCache(value), {});
    }
    const cached = JSON.parse('{"__proto__":{"id":"__proto__","messages":[]}}');
    Object.assign(cached, {
        wrong: { id: 'another-id', messages: [] }, missing: { id: 'missing' },
        one: { id: 'one', messages: [null, 'invalid', { id: 'sys', role: 'system' },
            { id: 'reply', role: 'assistant' }] }
    });
    assert.deepEqual(decodeSessionCache(cached), {
        one: { id: 'one', messages: [{ id: 'reply', role: 'assistant', chunks: [] }] }
    });
    assert.equal({}.messages, undefined);
});

test('cache serialization removes large inline data once while retaining URLs, short data and message text', () => {
    const cached = { one: { id: 'one', messages: [], attachment: { data: 'x'.repeat(4097),
        dataUrl: 'x'.repeat(4097), url: '/attachment/one', text: 'x'.repeat(5000) },
    icon: { data: 'x'.repeat(4096) } } };
    const encoded = JSON.stringify(cached, cacheReplacer);
    assert.equal(typeof JSON.parse(encoded), 'object');
    const decoded = decodeSessionCache(encoded);
    assert.deepEqual(decoded.one.attachment, { url: '/attachment/one', text: 'x'.repeat(5000) });
    assert.equal(decoded.one.icon.data.length, 4096);
    assert.equal(cached.one.attachment.data.length, 4097);
});

test('directory metadata updates preserve the live entity and clear stale counts, directory and preview', () => {
    const messages = [assistant('live', 'task', 1)];
    const existing = { id: 'one', agentId: 'old-agent', title: 'old', workdir: '/old',
        messageCount: 4, preview: 'old text', messages, pinned: true, hasUnread: true };
    const merged = mergeRemoteSession('agent-a', { id: 'one', title: 'renamed', workdir: null,
        created_at: 5, updated_at: 6, message_count: 0, preview: '' }, existing);
    assert.strictEqual(merged, existing);
    assert.strictEqual(merged.messages, messages);
    assert.deepEqual(merged, { id: 'one', agentId: 'agent-a', title: 'renamed', workdir: null,
        createdAt: 5, updatedAt: 6, messageCount: 0, preview: '', messages, pinned: true, hasUnread: true });
    const fresh = mergeRemoteSession('agent-a', { id: 'new', title: 'new', message_count: 2 });
    assert.deepEqual(fresh.messages, []);
    assert.equal(fresh.pinned, false);
    assert.equal(fresh.hasUnread, false);
});

test('server user and final assistant replace optimistic messages for the same task without duplicates', () => {
    const local = [user('local-user', 'task', 1), assistant('local-reply', 'task', 2)];
    const stored = [user('stored-user', 'task', 1), assistant('stored-reply', 'task', 2, { done: true })];
    const original = structuredClone({ local, stored });
    const result = reconcileHistory(local, stored, { total: 2, activeTaskIds: new Set(['task']),
        optimisticTaskIds: new Set(['task']), advancedTaskIds: new Set(['task']) });
    assert.deepEqual(ids(result), ['stored-user', 'stored-reply']);
    assert.ok(result.every(message => message.__server));
    assert.deepEqual({ local, stored }, original);
});

test('an old history response cannot erase optimistic user or assistant messages but drops unrelated stale rows', () => {
    const local = [user('stale', 'old-task', 0), user('new-user', 'new-task', 1), assistant('new-reply', 'new-task', 2)];
    const optimistic = new Set(['new-task']);
    const result = reconcileHistory(local, [], { total: 0, optimisticTaskIds: optimistic });
    assert.deepEqual(ids(result), ['new-user', 'new-reply']);
    assert.deepEqual([...optimistic], ['new-task']);
});

test('active task IDs preserve local live messages even when the history page has not recorded them', () => {
    const local = [user('new-user', 'active', 1), assistant('reply', 'active', 2)];
    assert.deepEqual(ids(reconcileHistory(local, [], { activeTaskIds: new Set(['active']) })), ['new-user', 'reply']);
    assert.deepEqual(reconcileHistory(local, [], {}), []);
});

test('active snapshots replace an older stream while post-request local chunks take priority', () => {
    const local = [assistant('local', 'task', 1, { chunks: [{ type: 'text', text: 'newer local' }] })];
    const active = [assistant('snapshot', 'task', 1, { chunks: [{ type: 'text', text: 'server snapshot' }] })];
    const options = { activeMessages: active, activeTaskIds: new Set(['task']) };
    assert.deepEqual(ids(reconcileHistory(local, [], options)), ['snapshot']);
    assert.deepEqual(ids(reconcileHistory(local, [], { ...options, advancedTaskIds: new Set(['task']) })), ['local']);
    assert.deepEqual(ids(reconcileHistory(local, [], { activeMessages: active,
        advancedTaskIds: new Set(['task']) })), ['local']);
    const done = assistant('finished', 'task', 3, { done: true });
    assert.deepEqual(ids(reconcileHistory(local, [done], { ...options, total: 1,
        advancedTaskIds: new Set(['task']) })), ['finished']);
});

test('a matching history page preserves only older confirmed messages and removes unconfirmed or newer stale rows', () => {
    const local = [user('older', 'one', 1, { __server: true }), user('unconfirmed', 'ghost', 2),
        assistant('overlap', 'two', 3, { __server: true, done: true }),
        assistant('stale-newer', 'three', 9, { __server: true, done: true })];
    const stored = [assistant('overlap', 'two', 3, { done: true }), user('latest', 'four', 4)];
    assert.deepEqual(ids(reconcileHistory(local, stored, { total: 4 })), ['older', 'overlap', 'latest']);
    assert.deepEqual(ids(reconcileHistory(local, stored, { total: 4, preserveOlder: false })), ['overlap', 'latest']);
});

test('history without overlap or with fewer confirmed rows cannot resurrect older cached messages', () => {
    const local = [user('older', 'one', 1, { __server: true }),
        assistant('overlap', 'two', 3, { __server: true, done: true })];
    assert.deepEqual(ids(reconcileHistory(local, [user('unrelated', 'three', 4)], { total: 10 })), ['unrelated']);
    assert.deepEqual(ids(reconcileHistory(local, [assistant('overlap', 'two', 3, { done: true })], { total: 1 })), ['overlap']);
});

test('a cleared server snapshot discards confirmed cache and completed tasks even with preserveOlder enabled', () => {
    const local = [user('old-user', 'old', 1, { __server: true }),
        assistant('old-reply', 'old', 2, { done: true, __server: true })];
    assert.deepEqual(reconcileHistory(local, [], { total: 0 }), []);
});

test('messages deduplicate by ID as well as role and task, and remain chronological with user before reply', () => {
    const local = [assistant('local-reply', 'active', 5), user('shared', 'active', 5)];
    const active = [assistant('snapshot-reply', 'active', 5), user('shared', 'other-task', 5)];
    const result = reconcileHistory(local, [user('first', 'first-task', 1)], {
        total: 1, activeMessages: active, activeTaskIds: new Set(['active'])
    });
    assert.deepEqual(ids(result), ['first', 'shared', 'snapshot-reply']);
});
