import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDirectChat } from '../static/direct-chat.js';

// Only the DOM operations used by the component. No evaluation of transcript
// markup: contact/message strings must be written with textContent.
class Element extends EventTarget {
    children = [];
    dataset = {};
    style = {};
    value = '';
    hidden = false;
    textContent = '';
    scrollTop = 0;
    scrollHeight = 100;
    clientHeight = 100;
    setAttribute(key, value) { this[key] = value; }
    append(...items) { this.children.push(...items); }
    prepend(...items) { this.children.unshift(...items); }
    replaceChildren(...items) { this.children = items; }
    focus() { this.focused = true; }
    emit(type, options = {}) {
        this.dispatchEvent(Object.assign(new Event(type, { cancelable: true }), options));
    }
    type(text) { this.value = text; this.emit('input'); }
}

const settle = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
const makeMessage = (id, sender = 'bob', text = '消息' + id) => ({
    id: String(id), sender_id: sender, recipient_id: sender === 'bob' ? 'alice' : 'bob',
    text, client_message_id: 'message-' + id, created_at: Date.now()
});
const list = (id, unread = 1) => ({
    conversations: [{ peer_id: 'bob', last_message_id: String(id), unread_count: unread }],
    total_unread: unread, total: 1,
});
const page = (messages, has_more = false) => ({ messages, has_more });
const untilTimer = () => new Promise(resolve => setTimeout(resolve, 110));

function fixture(t) {
    const elements = new Map(), storage = new Map(), requests = [], events = [];
    const doc = new Element();
    const get = name => {
        if (!elements.has(name)) elements.set(name, new Element());
        return elements.get(name);
    };
    doc.getElementById = get;
    doc.createElement = () => new Element();
    doc.defaultView = { sessionStorage: {
        getItem: key => storage.get(key), setItem: (key, text) => storage.set(key, text),
        removeItem: key => storage.delete(key)
    } };
    const people = new Map(['alice', 'bob', 'carol'].map(id => [id, { id, display_name: id, kind: 'human' }]));
    const info = { owner: 'alice', connected: true, key: 'enter' };
    const chat = createDirectChat({
        rpc: (method, params) => new Promise((resolve, reject) => requests.push({ method, params, resolve, reject })),
        onOpen: id => events.push('opened-' + id), onExit: () => events.push('exit'),
        onList: () => events.push('list'), onMenu: () => events.push('menu'),
        currentUser: () => ({ id: info.owner, name: info.owner }), online: () => info.connected,
        person: id => people.get(id), sendWith: () => info.key,
    });
    chat.mount(doc);
    t.after(() => chat.reset());
    function take(method) {
        const index = requests.findIndex(r => r.method === method);
        assert.ok(index !== -1, 'expected ' + method + ', saw ' + requests.map(r => r.method).join(','));
        return requests.splice(index, 1)[0];
    }
    const ids = () => get('dmMessages').children.map(row => row.dataset.messageId);
    return { chat, get, take, doc, requests, events, storage, ids, info, people };
}

test('human chat renders actual names and literal text, keeps independent offline drafts and never opens an agent task', async t => {
    const { chat, get, take, requests, events, people, info } = fixture(t);
    people.set('bot', { kind: 'digital', display_name: '值班' });
    people.get('bob').display_name = '张三';
    assert.equal(chat.open('alice'), false);
    assert.equal(chat.open('bot'), false);
    assert.equal(chat.open('bob'), true);
    assert.equal(get('dmAvatar').textContent, '张三');
    assert.deepEqual(events.slice(-2), ['opened-bob', 'list']);
    take('direct.history').resolve(page([makeMessage(1, 'bob', '<b>原文</b>')]));
    await settle();
    const bubble = get('dmMessages').children[0].children[1].children[1];
    assert.equal(bubble.textContent, '<b>原文</b>');
    assert.equal(bubble.innerHTML, undefined);
    take('direct.read').resolve({ unread_count: 0 });
    get('dmInput').type('只给张三');
    info.connected = false;
    chat.connectionChanged();
    assert.equal(get('dmSend').disabled, true);
    chat.open('carol');
    assert.equal(get('dmInput').value, '');
    get('dmInput').type('只给 carol');
    chat.open('bob');
    assert.equal(get('dmInput').value, '只给张三');
    get('dmInput').emit('keydown', { key: 'Enter' });
    assert.equal(requests.length, 0);
    get('dmMenu').emit('click');
    get('dmBack').emit('click');
    assert.deepEqual(events.slice(-3), ['menu', 'exit', 'list']);
    assert.equal(get('directPane').hidden, true);
    assert.equal(get('dmInput').value, '');
    assert.equal(get('dmMessages').children.length, 0);
});

test('uncertain sends reuse the same client ID and delayed replies cannot erase drafts in another thread', async t => {
    const { chat, get, take, requests, info } = fixture(t);
    chat.open('bob');
    take('direct.history').resolve(page([]));
    await settle();
    const input = get('dmInput');
    input.type('第一封');
    info.key = 'cmd-enter';
    input.emit('keydown', { key: 'Enter', isComposing: true, metaKey: true });
    input.emit('keydown', { key: 'Enter' });
    input.emit('keydown', { key: 'Enter', shiftKey: true });
    assert.equal(requests.length, 0);
    input.emit('keydown', { key: 'Enter', ctrlKey: true });
    get('dmSend').emit('click');
    const first = take('direct.send');
    assert.equal(requests.length, 0);
    assert.equal(first.params.text, '第一封');
    assert.equal(first.params.peer_id, 'bob');
    assert.ok(first.params.client_message_id);
    first.reject(new Error('timeout'));
    await settle();
    assert.equal(input.value, '第一封');
    assert.equal(get('dmSendError').hidden, false);
    get('dmSend').emit('click');
    const retry = take('direct.send');
    assert.deepEqual(retry.params, first.params);
    chat.open('carol');
    take('direct.history').resolve(page([]));
    input.type('第二封');
    retry.resolve({ duplicate: true });
    await settle();
    assert.equal(input.value, '第二封');
    chat.open('bob');
    assert.equal(input.value, '');
    chat.open('carol');
    assert.equal(input.value, '第二封');
});

test('history keeps earlier pages, catches up with forward cursors and only marks read when visible at the bottom', async t => {
    const { chat, get, take, requests, doc, ids } = fixture(t);
    doc.hidden = true;
    chat.open('bob');
    take('direct.history').resolve(page([makeMessage(3), makeMessage(4)], true));
    await settle();
    assert.equal(requests.length, 0, 'hidden tabs cannot mark messages as read');
    get('dmOlder').emit('click');
    const earlier = take('direct.history');
    assert.equal(earlier.params.before_id, '3');
    earlier.resolve(page([makeMessage(1), makeMessage(2)]));
    await settle();
    assert.deepEqual(ids(), ['1', '2', '3', '4']);
    assert.equal(get('dmOlder').hidden, true);
    const scroll = get('dmScroll');
    scroll.scrollHeight = 900; scroll.scrollTop = 0;
    doc.hidden = false;
    const syncing = chat.sync();
    take('direct.list').resolve(list(7, 7));
    await settle();
    const first = take('direct.history');
    assert.equal(first.params.after_id, '4');
    first.resolve(page([makeMessage(5), makeMessage(6)], true));
    await settle();
    const second = take('direct.history');
    assert.equal(second.params.after_id, '6');
    second.resolve(page([makeMessage(7)]));
    await syncing;
    assert.deepEqual(ids(), ['1', '2', '3', '4', '5', '6', '7']);
    assert.equal(get('dmLatest').hidden, false);
    assert.equal(chat.totalUnread, 7);
    assert.equal(requests.length, 0, 'do not mark messages while reviewing older history');
    get('dmLatest').emit('click');
    const read = take('direct.read');
    assert.deepEqual(read.params, { peer_id: 'bob', through_id: '7' });
    read.resolve({ unread_count: 0 });
    await settle();
    assert.equal(chat.totalUnread, 0);
    for (let i = 0; i < 40; i++) chat.changed('bob');
    await untilTimer();
    assert.equal(requests.length, 1);
    take('direct.list').resolve(list(7, 0));
    await settle();
    assert.equal(requests.length, 0, 'read receipts and duplicate notifications do not redownload history');
});

test('an account change erases draft storage and discards late transcript and list responses', async t => {
    const { chat, get, take, storage, info, ids } = fixture(t);
    chat.open('bob');
    get('dmInput').type('私聊草稿');
    assert.equal(storage.size, 1);
    const oldHistory = take('direct.history');
    const oldSync = chat.sync();
    const oldList = take('direct.list');
    info.owner = 'carol';
    chat.reset();
    assert.equal(storage.size, 0);
    chat.open('bob');
    take('direct.history').resolve(page([]));
    oldHistory.resolve(page([makeMessage(1)]));
    oldList.resolve(list(1, 1));
    await oldSync;
    assert.equal(chat.totalUnread, 0);
    assert.deepEqual(ids(), []);
    assert.equal(get('dmInput').value, '');
});

test('failed history is retryable, concurrent list refreshes share errors, and removing a contact clears the displayed chat', async t => {
    const { chat, get, take, requests, people, ids, storage } = fixture(t);
    chat.open('bob');
    take('direct.history').reject(new Error('temporary'));
    await settle();
    assert.equal(get('dmRetry').hidden, false);
    const p1 = chat.sync(), p2 = chat.sync();
    assert.equal(requests.length, 1);
    take('direct.list').reject(new Error('temporary'));
    await Promise.all([p1, p2]);
    get('dmRetry').emit('click');
    take('direct.list').resolve(list(9, 0));
    await settle();
    take('direct.history').resolve(page([makeMessage(9, 'alice')]));
    await settle();
    assert.deepEqual(ids(), ['9']);
    assert.equal(get('dmNotice').hidden, true);
    get('dmInput').type('草稿');
    people.delete('bob');
    chat.directoryChanged();
    assert.equal(chat.conversations.length, 0);
    assert.equal(get('dmSend').disabled, true);
    assert.equal(get('dmInput').value, '');
    assert.equal(storage.size, 0);
    assert.deepEqual(ids(), []);
});
