import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createAppTab, SharedStorage, seedAccount, localSession } from './fixtures/app-sync-harness.mjs';

async function emptyWorkspace(t) {
    const storage = new SharedStorage(); seedAccount(storage);
    const tab = await createAppTab({ storage }); t.after(() => tab.close());
    tab.app.replace('renderMessage', () => tab.document.createElement('div'));
    tab.app.state.currentSessionId = null;
    return tab;
}

test('browsing a zero-history agent opens a local draft without creating a server session', async t => {
    const tab = await emptyWorkspace(t);
    tab.app.call('selectAgent', 'agent-a');
    tab.respond(tab.take('session.list'), { sessions: [] }); await tab.settle();
    assert.equal(tab.app.state.currentSessionId, null);
    assert.equal(tab.app.call('conversationView').isDraft, true);
    assert.equal(tab.requestLog.some(r => r.method === 'session.create'), false);
    assert.equal(Object.keys(tab.app.state.sessions['agent-a']).length, 0);
});

test('late server history does not replace a local draft that already contains edits or attachments', async t => {
    const tab = await emptyWorkspace(t);
    tab.app.call('selectAgent', 'agent-a');
    tab.app.call('syncComposer'); await tab.settle();
    tab.document.getElementById('messageInput').value = 'typed while history is loading';
    tab.app.run("composerFiles = [{name:'notes.txt',dataUrl:'data:text/plain;base64,YQ==',mime:'text/plain',size:1}];");
    tab.respond(tab.take('session.list'), { sessions: [{ id: 'older', agent_id: 'agent-a', title: 'Old history', message_count: 2 }] });
    await tab.settle();
    assert.equal(tab.app.state.currentSessionId, null);
    assert.equal(tab.document.getElementById('messageInput').value, 'typed while history is loading');
    assert.equal(tab.app.read('composerFiles.length'), 1);
    assert.equal(tab.requestLog.some(r => r.method === 'session.create'), false);
});

test('new conversation returns to the local draft without eager server creation', async t => {
    const storage = new SharedStorage(); seedAccount(storage, { 'agent-a': { s1: localSession() } });
    const tab = await createAppTab({ storage }); t.after(() => tab.close());
    await tab.app.call('newSession');
    assert.equal(tab.app.state.currentSessionId, null);
    assert.equal(tab.app.call('conversationView').isDraft, true);
    assert.equal(tab.requestLog.some(r => r.method === 'session.create'), false);
});

test('a saved unsent draft is explicitly discoverable from history and the command palette', async t => {
    const storage = new SharedStorage(); seedAccount(storage, { 'agent-a': { s1: localSession() } });
    const tab = await createAppTab({ storage }); t.after(() => tab.close());
    tab.app.run("drafts.write(draftKey(state.user.id, 'agent-a', 'draft'), {text:'unsent work',files:[],workdir:'/project'});");
    tab.app.replace('renderSessionItem', () => tab.document.createElement('div'));
    tab.realPresentation.get('renderSessionMenu')();
    assert.match(tab.document.getElementById('sessionMenuNew').textContent, /继续未发送草稿/);
    const labels = tab.app.call('buildPaletteItems', '').flatMap(([, items]) => items.map(i => i.label));
    assert.equal(labels.includes('继续未发送草稿'), true);
});

test('new draft focuses the composer after asynchronous draft restoration completes', async t => {
    const storage = new SharedStorage(); seedAccount(storage, { 'agent-a': { s1: localSession() } });
    const tab = await createAppTab({ storage }); t.after(() => tab.close());
    let focused = 0;
    tab.document.getElementById('messageInput').focus = () => { focused++; };
    await tab.app.call('newSession');
    tab.app.call('syncComposer'); await tab.settle();
    assert.equal(focused, 1);
    assert.equal(tab.app.read('draftLoading'), false);
});

test('reopening the already loaded draft focuses after overlay restoration has finished', async t => {
    const tab = await emptyWorkspace(t);
    tab.app.call('syncComposer'); await tab.settle();
    tab.document.getElementById('messageInput').value = 'existing draft';
    let focused = 0;
    tab.document.getElementById('messageInput').focus = () => { focused++; };
    await tab.app.call('newSession');
    assert.equal(focused, 0);
    await tab.advance(0);
    assert.equal(focused, 1);
});

test('a directory-only draft remains discoverable after switching back to server history', async t => {
    const tab = await emptyWorkspace(t);
    tab.app.call('syncComposer'); await tab.settle();
    tab.app.call('conversationView').workdir = '/project-only';
    tab.app.state.sessions['agent-a'] = { s1: localSession() };
    tab.app.state.currentSessionId = 's1';
    tab.app.call('syncComposer'); await tab.settle();
    assert.equal(tab.app.call('hasUnsentDraft'), true);
});

test('discarding a local draft needs confirmation and clears only its text, files and directory', async t => {
    const tab = await emptyWorkspace(t);
    tab.app.call('syncComposer'); await tab.settle();
    tab.app.call('conversationView').workdir = '/project';
    tab.document.getElementById('messageInput').value = 'unsent';
    tab.app.call('saveComposer');
    tab.app.replace('confirmModal', async () => false);
    await tab.app.call('discardLocalDraft');
    assert.equal(tab.document.getElementById('messageInput').value, 'unsent');
    tab.app.replace('confirmModal', async () => true);
    await tab.app.call('discardLocalDraft');
    assert.equal(tab.document.getElementById('messageInput').value, '');
    assert.equal(tab.app.call('conversationView').workdir, null);
    assert.equal(tab.app.call('hasUnsentDraft'), false);
    assert.equal(tab.requestLog.some(r => r.method === 'session.delete'), false);
});

test('first send creates one real session, binds its directory, then dispatches the captured draft', async t => {
    const tab = await emptyWorkspace(t);
    let dispatched;
    tab.app.replace('dispatchTask', async (session, text) => { dispatched = { session, text }; });
    tab.app.run("conversationView().workdir = '/project'; composerKey = currentDraftKey(); draftLoading = false;");
    tab.document.getElementById('messageInput').value = 'review this project';
    const sending = tab.app.call('sendMessage'); await tab.settle();
    const create = tab.take('session.create');
    tab.respond(create, { id: 'real-1', agent_id: 'agent-a', title: 'new', message_count: 0, created_at: 1, updated_at: 1 });
    await tab.settle();
    const bind = tab.take('session.set_workdir');
    assert.equal(bind.params.id, 'real-1'); assert.equal(bind.params.workdir, '/project');
    assert.equal(dispatched, undefined, 'task must wait for directory binding');
    tab.respond(bind, {}); await sending;
    assert.equal(dispatched.session.id, 'real-1'); assert.equal(dispatched.text, 'review this project');
    assert.equal(dispatched.session.workdir, '/project');
    assert.equal(tab.app.state.currentSessionId, 'real-1');
    assert.equal(tab.requestLog.filter(r => r.method === 'session.create').length, 1);
    assert.equal(tab.document.getElementById('messageInput').value, '');
});

test('failed first-send directory binding retains the draft and retries binding without creating again', async t => {
    const tab = await emptyWorkspace(t);
    let dispatched = 0;
    tab.app.replace('dispatchTask', async () => { dispatched++; });
    tab.app.run("conversationView().workdir = '/project'; composerKey = currentDraftKey(); draftLoading = false;");
    tab.document.getElementById('messageInput').value = 'keep this draft';
    const first = tab.app.call('sendMessage'); await tab.settle();
    tab.respond(tab.take('session.create'), { id: 'real-1', agent_id: 'agent-a', title: 'new', message_count: 0 });
    await tab.settle();
    tab.respond(tab.take('session.set_workdir'), undefined, { code: -32000, message: 'temporary failure' });
    await first;
    assert.equal(dispatched, 0); assert.equal(tab.document.getElementById('messageInput').value, 'keep this draft');
    const second = tab.app.call('sendMessage'); await tab.settle();
    tab.respond(tab.take('session.set_workdir'), {}); await second;
    assert.equal(dispatched, 1);
    assert.equal(tab.requestLog.filter(r => r.method === 'session.create').length, 1);
});

test('offline send is disabled while draft editing remains available and idle stop is hidden', async t => {
    const tab = await emptyWorkspace(t);
    tab.app.replace('syncComposer', () => {});
    tab.app.state.agents['agent-a'].online = false;
    tab.document.getElementById('messageInput').value = 'draft';
    tab.realPresentation.get('updateInputState')();
    assert.equal(tab.document.getElementById('messageInput').disabled, false);
    assert.equal(tab.document.getElementById('sendBtn').disabled, true);
    assert.equal(tab.document.getElementById('stopBtn').hidden, true);
    assert.equal(tab.document.getElementById('agentAvailability').hidden, false);
    tab.app.state.agents['agent-a'].online = true;
    tab.realPresentation.get('updateInputState')();
    assert.equal(tab.document.getElementById('sendBtn').disabled, false);
    assert.equal(tab.document.getElementById('agentAvailability').hidden, true);
});

test('switching local drafts preserves the outgoing working directory and text', async t => {
    const tab = await emptyWorkspace(t);
    tab.app.state.agents['agent-b'] = { id: 'agent-b', online: true };
    tab.app.call('syncComposer'); await tab.settle();
    tab.app.call('conversationView').workdir = '/project-a';
    tab.document.getElementById('messageInput').value = 'draft a';
    tab.app.state.currentAgentId = 'agent-b';
    tab.app.call('syncComposer'); await tab.settle();
    tab.app.call('conversationView').workdir = '/project-b';
    tab.document.getElementById('messageInput').value = 'draft b';
    tab.app.state.currentAgentId = 'agent-a';
    tab.app.call('syncComposer'); await tab.settle();
    assert.equal(tab.document.getElementById('messageInput').value, 'draft a');
    assert.equal(tab.app.call('conversationView').workdir, '/project-a');
    tab.app.state.currentAgentId = 'agent-b';
    tab.app.call('syncComposer'); await tab.settle();
    assert.equal(tab.app.call('conversationView').workdir, '/project-b');
});

test('manually correcting a failed first-send directory replaces the pending directory', async t => {
    const storage = new SharedStorage();
    const session = localSession(); session.pendingWorkdir = '/old';
    seedAccount(storage, { 'agent-a': { s1: session } });
    const tab = await createAppTab({ storage }); t.after(() => tab.close());
    tab.app.call('openWorkdirModal');
    assert.equal(tab.document.getElementById('workdirInput').value, '/old');
    tab.document.getElementById('workdirInput').value = '/new';
    const saving = tab.app.call('saveSessionWorkdir', false);
    tab.respond(tab.take('session.set_workdir'), {}); await saving;
    assert.equal(tab.app.call('getCurrentSession').workdir, '/new');
    assert.equal(tab.app.call('getCurrentSession').pendingWorkdir, undefined);
});

test('agent links override a cached different selection only after the authorized agent list arrives', async t => {
    const tab = await emptyWorkspace(t);
    tab.app.run("pendingAgentLink = 'agent-b';");
    tab.app.call('handleAgentList', { agents: [{ id: 'agent-a', online: true }, { id: 'agent-b', online: false }] });
    assert.equal(tab.app.state.currentAgentId, 'agent-b');
    assert.equal(tab.app.state.currentSessionId, null);
    assert.equal(tab.app.read('pendingAgentLink'), null);
    tab.respond(tab.take('session.list'), { sessions: [] }); await tab.settle();
    assert.equal(tab.requestLog.some(r => r.method === 'session.create'), false);
});

test('new groups retain an explicit first-session path before their first message', async t => {
    const tab = await emptyWorkspace(t);
    tab.app.state.groups.g1 = { id: 'g1', name: 'Review', agentIds: ['agent-a'] };
    tab.app.call('selectAgent', 'group:g1');
    tab.respond(tab.take('session.list'), { sessions: [] }); await tab.settle();
    const create = tab.take('session.create');
    assert.equal(create.params.agent_id, 'group:g1');
    tab.respond(create, { id: 'group-session', agent_id: 'group:g1', title: 'Review', message_count: 0 });
    await tab.settle();
    assert.equal(tab.app.state.currentSessionId, 'group-session');
    assert.equal(tab.app.call('getCurrentSession').agentId, 'group:g1');
});

test('agent link intent survives an external SSO redirect and is removed when consumed', async t => {
    const tab = await emptyWorkspace(t);
    tab.app.run("location.search = '?agent=agent-a';");
    assert.equal(tab.app.call('requestedAgentLink'), 'agent-a');
    tab.app.run("location.search = '';");
    assert.equal(tab.app.call('requestedAgentLink'), 'agent-a', 'SSO callback root restores the tab-scoped target');
    tab.app.run("pendingAgentLink = requestedAgentLink();");
    tab.app.call('handleAgentList', { agents: [{ id: 'agent-a', online: true }] });
    assert.equal(tab.app.read("sessionStorage.getItem('ywmRequestedAgent')"), null);
    tab.respond(tab.take('session.list'), { sessions: [] }); await tab.settle();
});

test('a cold workspace discovers offline agents from its owner registry and preserves them across live-list broadcasts', async t => {
    const tab = await emptyWorkspace(t);
    tab.app.run("pendingAgentLink = 'agent-a';");
    tab.app.call('handleAgentList', { agents: [] });
    assert.equal(tab.app.read('pendingAgentLink'), 'agent-a', 'offline link must wait for the persistent registry');
    const sync = tab.app.call('syncAgentRegistry');
    const request = tab.take('agent.list');
    assert.equal(request.params.owner_id, 'alice');
    tab.respond(request, { agents: [{ id: 'agent-a', name: 'Offline agent', status: 'offline', online: false, last_seen: 1000 }], total: 1 });
    await sync; await tab.settle();
    assert.equal(tab.app.state.currentAgentId, 'agent-a');
    assert.equal(tab.app.state.agents['agent-a'].online, false);
    assert.equal(tab.app.state.agents['agent-a'].lastHeartbeat, 1000);
    tab.respond(tab.take('session.list'), { sessions: [] }); await tab.settle();
    tab.app.call('handleAgentList', { agents: [{ id: 'agent-b', status: 'online' }] });
    assert.equal(tab.app.state.agents['agent-a'].online, false);
    assert.equal(tab.app.state.agents['agent-b'].online, true);
    assert.equal(tab.requestLog.some(r => r.method === 'session.create'), false);
});

test('unknown or inherited object names in agent links never open a different cached conversation', async t => {
    const tab = await emptyWorkspace(t);
    tab.app.run("pendingAgentLink = 'constructor'; agentRegistryReady = true;");
    tab.app.call('handleAgentList', { agents: [{ id: 'agent-a', status: 'online' }] });
    assert.equal(tab.app.state.currentAgentId, null);
    assert.equal(tab.app.state.currentSessionId, null);
    assert.equal(tab.app.read('pendingAgentLink'), null);
});

test('dashboard palette hides session commands and prioritizes available agent targets', async t => {
    const tab = await emptyWorkspace(t);
    tab.app.state.currentAgentId = null;
    const groups = tab.app.call('buildPaletteItems', '');
    const labels = groups.flatMap(([, items]) => items.map(i => i.label));
    assert.equal(labels.includes('导出当前会话'), false);
    assert.equal(labels.includes('搜索当前会话'), false);
    assert.equal(groups[0][0], '智能体');
    assert.equal(labels.includes('接入设备'), true);
});
