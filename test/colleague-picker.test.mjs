import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createAppTab, SharedStorage, CORE_KEY, seedAccount, localSession } from './fixtures/app-sync-harness.mjs';

function pickerStorage() {
    const storage = new SharedStorage();
    const session = localSession();
    session.messages = [{ id: 'history-user', role: 'user', text: 'Keep the real history', done: true, createdAt: Date.now() }];
    seedAccount(storage, { 'agent-a': { s1: session } });
    const core = JSON.parse(storage.values.get(CORE_KEY));
    core.agents['agent-b'] = { id: 'agent-b', name: 'Another real agent', online: true };
    storage.seed(CORE_KEY, core);
    return storage;
}

async function pickerTab(t, storage = pickerStorage()) {
    const tab = await createAppTab({ storage });
    t.after(() => tab.close());
    for (const agent of Object.values(tab.app.state.agents)) {
        agent.owner = tab.app.state.user.id;
        tab.app.read('registeredAgents').set(agent.id, { id: agent.id, owner_id: tab.app.state.user.id });
    }
    tab.app.run('agentRegistryReady = true');
    return tab;
}

const selectedPreset = html => html.match(/\bdata-preset="([^"]+)"/)?.[1];

function avatarNode(agentId, size = 30) {
    let html = '', writes = 0;
    return {
        dataset: { agentAvatar: agentId, avatarSize: String(size) },
        get innerHTML() { return html; },
        set innerHTML(value) { html = value; writes++; },
        get writes() { return writes; }
    };
}

function mountAvatarNodes(tab, nodes) {
    const query = tab.document.querySelectorAll;
    tab.document.querySelectorAll = selector => selector === '[data-agent-avatar]' ? nodes : query(selector);
    tab.app.call('refreshAgentAvatars');
    tab.renders.length = 0;
    const input = tab.elements.get('messageInput');
    input.value = 'Do not lose this unfinished reply';
    input.focus();
    const body = tab.elements.get('messages');
    body.scrollTop = 345;
    const originalBody = '<div class="interaction-card"><input value="Unsent confirmation"></div>';
    Object.defineProperty(body, 'innerHTML', {
        configurable: true,
        get: () => originalBody,
        set() { throw Error('An avatar update must not replace the message body'); }
    });
    return { input, body, originalBody };
}

function enableMessageToolbarQueries(tab) {
    const create = tab.document.createElement;
    tab.document.createElement = tag => {
        const element = create(tag);
        const children = new Map();
        const query = element.querySelector.bind(element);
        element.querySelector = selector => {
            const action = selector.match(/^\[data-act="([^"]+)"\]$/)?.[1];
            if (!action || !element.innerHTML.includes('data-act="' + action + '"')) return query(selector);
            if (!children.has(action)) children.set(action, create('button'));
            return children.get(action);
        };
        return element;
    };
}

test('real colleague picker changes only the local appearance without touching identity, task, history or RPCs', async t => {
    const tab = await pickerTab(t);
    tab.app.read('pendingTasks').set('real-task', { taskId: 'real-task', agentId: 'agent-a', sessionId: 's1', done: false });
    tab.app.read('globalTaskSummaries').set('real-task', { task_id: 'real-task', agent_id: 'agent-a', session_id: 's1', status: 'running' });
    const beforeState = structuredClone(tab.app.state);
    const beforeTasks = structuredClone([...tab.app.read('pendingTasks')]);
    const beforeSummaries = structuredClone([...tab.app.read('globalTaskSummaries')]);
    const agentReference = tab.app.state.agents['agent-a'];
    const sessionReference = tab.app.state.sessions['agent-a'].s1;
    const coreBefore = tab.storage.values.get(CORE_KEY);
    assert.equal(tab.app.call('setColleaguePreset', 'agent-a', 'chibi-12'), true);
    assert.equal(tab.app.call('getColleaguePreset', 'agent-a'), 'chibi-12');
    assert.deepEqual(structuredClone(tab.app.state), beforeState);
    assert.deepEqual(structuredClone([...tab.app.read('pendingTasks')]), beforeTasks);
    assert.deepEqual(structuredClone([...tab.app.read('globalTaskSummaries')]), beforeSummaries);
    assert.strictEqual(tab.app.state.agents['agent-a'], agentReference);
    assert.strictEqual(tab.app.state.sessions['agent-a'].s1, sessionReference);
    assert.equal(tab.storage.values.get(CORE_KEY), coreBefore);
    assert.equal(tab.requestLog.length, 0);
});

test('real colleague picker isolates preferences by both account and agent and restores them after reload', async t => {
    const storage = pickerStorage();
    const aliceCore = storage.values.get(CORE_KEY);
    const alice = await pickerTab(t, storage);
    alice.app.call('setColleaguePreset', 'agent-a', 'chibi-03');
    alice.app.call('setColleaguePreset', 'agent-b', 'chibi-08');
    const reloaded = await pickerTab(t, storage);
    assert.equal(reloaded.app.call('getColleaguePreset', 'agent-a'), 'chibi-03');
    assert.equal(reloaded.app.call('getColleaguePreset', 'agent-b'), 'chibi-08');
    const core = JSON.parse(storage.values.get(CORE_KEY));
    storage.seed(CORE_KEY, { ...core, token: 'bob-token', user: { id: 'bob', name: 'Bob', role: 'user' } });
    const bob = await pickerTab(t, storage);
    assert.equal(bob.app.call('getColleaguePreset', 'agent-a'), null);
    assert.equal(bob.app.call('getColleaguePreset', 'agent-b'), null);
    bob.app.call('setColleaguePreset', 'agent-a', 'chibi-11');
    assert.equal(bob.app.call('getColleaguePreset', 'agent-a'), 'chibi-11');
    storage.seed(CORE_KEY, aliceCore);
    const aliceAgain = await pickerTab(t, storage);
    assert.equal(aliceAgain.app.call('getColleaguePreset', 'agent-a'), 'chibi-03');
    assert.equal(aliceAgain.app.call('getColleaguePreset', 'agent-b'), 'chibi-08');
});

test('real colleague picker rejects invalid IDs and explicit foreign owners while accepting legacy own-scoped visible records', async t => {
    const tab = await pickerTab(t);
    tab.app.call('setColleaguePreset', 'agent-a', 'chibi-02');
    for (const invalid of ['', 'chibi-99', 'https://untrusted.invalid/avatar.webp', {}, undefined]) {
        assert.equal(tab.app.call('setColleaguePreset', 'agent-a', invalid), false);
        assert.equal(tab.app.call('getColleaguePreset', 'agent-a'), 'chibi-02');
    }
    tab.app.state.agents.foreign = { id: 'foreign', name: 'Not Alice\'s agent', owner: 'bob' };
    tab.app.read('registeredAgents').set('foreign', { id: 'foreign', owner_id: 'bob' });
    tab.app.state.agents.foreignRaw = { id: 'foreignRaw', name: 'Foreign raw registry row', owner_id: 'bob' };
    tab.app.state.agents['group:team'] = { id: 'group:team', owner: 'alice' };
    for (const unavailable of ['missing', 'foreign', 'foreignRaw', 'group:team', '__proto__', 'constructor']) {
        assert.equal(tab.app.call('setColleaguePreset', unavailable, 'chibi-04'), false,
            'a local preference must target a visible agent and cannot target an explicit foreign owner: ' + unavailable);
    }
    tab.app.state.agents['legacy-visible'] = { id: 'legacy-visible', name: 'Visible own-scoped legacy agent' };
    assert.equal(tab.app.call('setColleaguePreset', 'legacy-visible', 'chibi-06'), true);
    assert.equal(tab.app.call('getColleaguePreset', 'legacy-visible'), 'chibi-06');
    assert.equal(tab.requestLog.length, 0);
});

test('real colleague picker restores stable defaults and ignores corrupt stored preset IDs', async t => {
    const storage = pickerStorage();
    const tab = await pickerTab(t, storage);
    const agent = tab.app.state.agents['agent-a'];
    const defaultId = tab.app.call('presetForAgent', agent).id;
    const chosen = defaultId === 'chibi-12' ? 'chibi-01' : 'chibi-12';
    assert.equal(tab.app.call('setColleaguePreset', 'agent-a', chosen), true);
    assert.equal(selectedPreset(tab.app.call('colleaguePortrait', agent)), chosen);
    assert.equal(tab.app.call('setColleaguePreset', 'agent-a', null), true);
    assert.equal(tab.app.call('getColleaguePreset', 'agent-a'), null);
    assert.equal(selectedPreset(tab.app.call('colleaguePortrait', agent)), defaultId);
    const key = tab.app.call('presetStorageKey', 'alice');
    storage.seed(key, { 'agent-a': 'not-a-local-preset', 'agent-b': 'chibi-05' });
    const reloaded = await pickerTab(t, storage);
    assert.equal(reloaded.app.call('getColleaguePreset', 'agent-a'), null);
    assert.equal(selectedPreset(reloaded.app.call('colleaguePortrait', reloaded.app.state.agents['agent-a'])), defaultId);
    assert.equal(reloaded.app.call('getColleaguePreset', 'agent-b'), 'chibi-05');
});

test('real colleague portrait wrapper uses the selected appearance across poses but lets explicit previews override it', async t => {
    const tab = await pickerTab(t);
    const agent = tab.app.state.agents['agent-a'];
    tab.app.call('setColleaguePreset', agent.id, 'chibi-09');
    for (const [pose, status] of [['neutral', 'idle'], ['working', 'working'], ['raised', 'waiting']]) {
        assert.equal(selectedPreset(tab.app.call('colleaguePortrait', agent,
            { pose, status, presence: 'online', name: agent.name }, { size: 72 })), 'chibi-09');
    }
    const presets = tab.app.call('colleaguePresets');
    const previewIds = presets.map(preset => selectedPreset(tab.app.call('colleaguePortrait', agent,
        { pose: 'neutral', status: 'idle', presence: 'online' }, { size: 56, preset: preset.id })));
    assert.deepEqual(previewIds, presets.map(preset => preset.id));
    assert.equal(new Set(previewIds).size, 12, 'the 12 thumbnails must not collapse to the currently selected character');
    tab.app.call('setWorkspaceView', 'home');
    tab.realPresentation.get('renderDashboard')();
    assert.equal(selectedPreset(tab.elements.get('homeRecipientPortrait').innerHTML), 'chibi-09');
    const ownCard = tab.elements.get('dashRecent').innerHTML.match(/<button\b[^>]*data-team-agent="agent-a"[\s\S]*?<\/button>/)?.[0];
    assert.equal(selectedPreset(ownCard || ''), 'chibi-09');
    assert.equal(selectedPreset(tab.elements.get('dashSessions').innerHTML), 'chibi-09');
    assert.equal(selectedPreset(tab.app.call('summaryItemHtml', { task_id: 'waiting', session_id: 's1',
        agent_id: 'agent-a', status: 'waiting', waiting_count: 1, created_at: Date.now() })), 'chibi-09');
    tab.app.run("drawerAgentId = 'agent-a'; drawerTab = 'profile'");
    tab.app.call('renderAgentDrawer');
    assert.equal(selectedPreset(tab.elements.get('drawerBody').innerHTML), 'chibi-09', 'the workstation hero uses the same selected appearance');
});

test('real colleague picker exposes twelve radio options, six male and six female, with distinct previews and one selected option', async t => {
    const tab = await pickerTab(t);
    const agent = tab.app.state.agents['agent-a'];
    tab.app.call('setColleaguePreset', agent.id, 'chibi-07');
    tab.app.run("drawerPresetFilter = 'all'");
    const html = tab.app.call('presetPickerHtml', agent);
    const options = [...html.matchAll(/<input\b[^>]*name="wsPreset"[^>]*value="([^"]+)"[^>]*>/g)];
    assert.equal(options.length, 12);
    assert.equal(options.filter(option => / checked\b/.test(option[0])).length, 1);
    assert.match(options.find(option => / checked\b/.test(option[0]))[0], /value="chibi-07"/);
    const previews = [...html.matchAll(/\bdata-preset="([^"]+)"/g)].map(match => match[1]);
    assert.equal(new Set(previews).size, 12);
    assert.deepEqual(new Set(previews), new Set(options.map(option => option[1])));
    const presets = tab.app.call('colleaguePresets');
    for (const gender of ['male', 'female']) {
        tab.app.run('drawerPresetFilter = ' + JSON.stringify(gender));
        const filtered = tab.app.call('presetPickerHtml', agent);
        const ids = [...filtered.matchAll(/<input\b[^>]*name="wsPreset"[^>]*value="([^"]+)"/g)].map(match => match[1]);
        assert.equal(ids.length, 6);
        assert.deepEqual(new Set(ids), new Set(presets.filter(preset => preset.gender === gender).map(preset => preset.id)));
    }
});

test('real avatar entry points share the selected head portrait rather than the brand image, including retired history identities', async t => {
    const tab = await pickerTab(t);
    const agent = tab.app.state.agents['agent-a'];
    Object.assign(agent, { brandName: 'Reported product', logo_url: '/uploads/brand-logo.svg' });
    tab.app.call('setColleaguePreset', agent.id, 'chibi-08');
    const direct = tab.app.call('agentAvatarInner', agent);
    assert.match(direct, /^<span class="agent-character" aria-hidden="true"/,
        'avatars next to an existing name do not repeat the identity to screen readers');
    const standalone = tab.app.call('agentAvatarInner', agent, { decorative: false });
    assert.doesNotMatch(standalone.match(/^<span[^>]*>/)[0], /aria-hidden/);
    assert.match(standalone, /aria-label="Real agent A，智能体头像"|aria-label="[^"]+，智能体头像"/);
    const target = tab.app.call('targetAvatarHtml', agent.id);
    enableMessageToolbarQueries(tab);
    const message = { id: 'real-reply', role: 'assistant', agentId: agent.id, taskId: 'task-1',
        chunks: [{ type: 'text', text: 'Visible reply text' }], done: true, createdAt: Date.now() };
    const rendered = tab.app.call('renderMessage', message, { messages: [message] });
    assert.match(rendered.children[1].children[1].innerHTML, /Visible reply text/);
    for (const html of [direct, target, rendered.children[0].innerHTML]) {
        assert.equal(selectedPreset(html), 'chibi-08');
        assert.match(html, /data-framing="avatar"/);
        assert.match(html, /data-pose="neutral"/);
        assert.match(html, /data-agent-avatar="agent-a"/);
        assert.doesNotMatch(html, /<img\b|brand-logo\.svg/);
    }
    tab.app.call('openGroupModal', null);
    const members = tab.elements.get('groupMemberList').innerHTML;
    const memberAvatar = members.slice(members.indexOf('data-agent-avatar="agent-a"'));
    assert.equal(selectedPreset(memberAvatar), 'chibi-08');
    assert.match(memberAvatar, /data-framing="avatar"/);
    for (const historicalId of ['retired-agent-42', 'retired-agent-73', undefined]) {
        const historical = { ...message, id: 'history-' + historicalId, agentId: historicalId };
        const node = tab.app.call('renderMessage', historical, { messages: [historical] });
        const identity = historicalId || 'agent-unassigned';
        const expected = tab.app.call('presetForAgent', { id: identity }).id;
        assert.equal(selectedPreset(node.children[0].innerHTML), expected);
        assert.equal(selectedPreset(tab.app.call('agentAvatarInner', undefined, { agentId: historicalId })), expected);
        assert.match(node.children[0].innerHTML, new RegExp('data-agent-avatar="' + identity + '"'));
    }
});

test('real avatar refresh targets one agent, skips unchanged markup and preserves chat body, input and focus through set and reset', async t => {
    const tab = await pickerTab(t);
    tab.app.call('setWorkspaceView', 'chat');
    const nodes = [avatarNode('agent-a', 30), avatarNode('agent-a', 32), avatarNode('agent-b', 24)];
    const guarded = mountAvatarNodes(tab, nodes);
    const otherHtml = nodes[2].innerHTML;
    const otherWrites = nodes[2].writes;
    tab.app.call('setColleaguePreset', 'agent-a', 'chibi-10');
    for (const node of nodes.slice(0, 2)) assert.equal(selectedPreset(node.innerHTML), 'chibi-10');
    assert.equal(nodes[2].innerHTML, otherHtml);
    assert.equal(nodes[2].writes, otherWrites);
    const writes = nodes.map(node => node.writes);
    tab.app.call('refreshAgentAvatars', 'agent-a');
    assert.deepEqual(nodes.map(node => node.writes), writes, 'repeated refreshes do not replace identical markup');
    tab.app.call('setColleaguePreset', 'agent-a', null);
    const fallback = tab.app.call('presetForAgent', tab.app.state.agents['agent-a']).id;
    for (const node of nodes.slice(0, 2)) assert.equal(selectedPreset(node.innerHTML), fallback);
    assert.equal(nodes[2].writes, otherWrites);
    assert.equal(guarded.body.innerHTML, guarded.originalBody);
    assert.equal(guarded.body.scrollTop, 345);
    assert.equal(guarded.input.value, 'Do not lose this unfinished reply');
    assert.strictEqual(tab.document.activeElement, guarded.input);
    assert.equal(tab.renders.some(render => render.name === 'renderChat'), false);
    assert.equal(tab.requestLog.length, 0);
});

test('real avatar preferences synchronize already displayed chat avatars between same-account tabs without repainting unrelated agents', async t => {
    const storage = pickerStorage();
    const first = await pickerTab(t, storage);
    const second = await pickerTab(t, storage);
    first.app.call('setWorkspaceView', 'chat');
    second.app.call('setWorkspaceView', 'chat');
    const firstNodes = [avatarNode('agent-a'), avatarNode('agent-b')];
    const secondNodes = [avatarNode('agent-a'), avatarNode('agent-b')];
    mountAvatarNodes(first, firstNodes);
    const guarded = mountAvatarNodes(second, secondNodes);
    const otherWrites = secondNodes[1].writes;
    first.app.call('setColleaguePreset', 'agent-a', 'chibi-04');
    await second.flushStorage();
    assert.equal(selectedPreset(firstNodes[0].innerHTML), 'chibi-04');
    assert.equal(selectedPreset(secondNodes[0].innerHTML), 'chibi-04');
    assert.equal(secondNodes[1].writes, otherWrites);
    const writes = secondNodes.map(node => node.writes);
    second.window.dispatchEvent({ type: 'storage', key: second.app.call('presetStorageKey', 'bob') });
    assert.deepEqual(secondNodes.map(node => node.writes), writes, 'another account\'s preference event is ignored');
    first.app.call('setColleaguePreset', 'agent-a', null);
    await second.flushStorage();
    assert.equal(selectedPreset(secondNodes[0].innerHTML), second.app.call('presetForAgent', second.app.state.agents['agent-a']).id);
    assert.equal(secondNodes[1].writes, otherWrites);
    assert.equal(guarded.input.value, 'Do not lose this unfinished reply');
    assert.equal(guarded.body.innerHTML, guarded.originalBody);
    assert.equal(guarded.body.scrollTop, 345);
    assert.equal(first.renders.some(render => render.name === 'renderChat'), false);
    assert.equal(second.renders.some(render => render.name === 'renderChat'), false);
});

test('real brand badges use reported metadata safely and explicit null updates remove obsolete brand identity', async t => {
    const tab = await pickerTab(t);
    const reported = { id: 'agent-a', name: 'Real instance', brandName: 'Product & "Lab" <Beta>', logo_url: '/uploads/logo.svg?v=1&theme=dark' };
    const badge = tab.app.call('agentBrandHtml', reported);
    assert.match(badge, /class="agent-brand-badge"/);
    assert.match(badge, /Product &amp; &quot;Lab&quot; &lt;Beta&gt;/);
    assert.match(badge, /src="\/uploads\/logo\.svg\?v=1&amp;theme=dark"/);
    const compact = tab.app.call('agentBrandHtml', reported, { compact: true });
    assert.match(compact, /is-compact/);
    assert.match(compact, /aria-label="品牌：Product &amp;/);
    for (const logo_url of ['javascript:alert(1)', 'data:image/svg+xml,<svg onload=alert(1)>',
        '//untrusted.invalid/brand.svg', 'ftp://untrusted.invalid/brand.svg', 'blob:untrusted']) {
        assert.doesNotMatch(tab.app.call('agentBrandHtml', { ...reported, logo_url }), /<img\b/);
    }
    const malicious = tab.app.call('agentBrandHtml', { brand_name: '"><script>alert(1)</script>',
        logo_url: '/uploads/logo.svg" onerror="alert(1)' });
    assert.match(malicious, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
    assert.doesNotMatch(malicious, /<script\b|\sonerror="|\sonclick="/);
    assert.equal(tab.app.call('agentBrandHtml', { id: 'agent-a', name: 'Real instance' }), '');
    const existing = { brandId: 'old-product', brandName: 'Old product', logo_url: '/old-logo.svg' };
    const partial = tab.app.call('agentFromInfo', { id: 'agent-a', status: 'online' }, existing);
    assert.equal(partial.logo_url, existing.logo_url, 'omitted fields preserve known metadata');
    const cleared = tab.app.call('agentFromInfo', { id: 'agent-a', status: 'online', brand_id: null, brand_name: null, logo_url: null }, existing);
    assert.equal(cleared.brandId, null);
    assert.equal(cleared.brandName, null);
    assert.equal(cleared.logo_url, null);
    assert.equal(tab.app.call('agentBrandHtml', cleared), '');
});
