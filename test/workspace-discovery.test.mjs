import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createAppTab, SharedStorage, CORE_KEY, seedAccount, localSession } from './fixtures/app-sync-harness.mjs';

function discoveryStorage() {
    const storage = new SharedStorage();
    seedAccount(storage, { 'agent-a': { s1: localSession() } });
    const core = JSON.parse(storage.values.get(CORE_KEY));
    core.agents['agent-a'] = { id: 'agent-a', name: 'Research Agent', nickname: '账务审阅', owner: 'alice',
        brandName: 'Finance Toolkit', online: true, status: 'online',
        platform: { hostname: 'finance-host-07', os: 'Linux', arch: 'arm64' },
        capabilities: [{ type: 'chat', name: 'SQL reconciliation', description: '核对账务明细' }] };
    core.agents['agent-b'] = { id: 'agent-b', name: 'Finance writer', owner: 'alice', brandName: 'Finance Toolkit',
        online: false, status: 'offline', platform: { hostname: 'finance-host-08', os: 'Windows', arch: 'x64' },
        capabilities: [{ type: 'chat', name: '文档整理' }] };
    storage.seed(CORE_KEY, core);
    return storage;
}

async function discoveryTab(t) {
    const tab = await createAppTab({ storage: discoveryStorage() });
    t.after(() => tab.close());
    tab.app.run("agentRegistryReady = true; workspaceView = 'home'");
    return tab;
}

function renderHome(tab) { tab.realPresentation.get('renderDashboard')(); }

function taskRows(status, count) {
    return Array.from({ length: count }, (_, index) => ({ task_id: status + '-' + index,
        session_id: 's1', agent_id: 'agent-a', status, waiting_count: status === 'waiting' ? 1 : 0,
        created_at: Date.now() - index * 1000, updated_at: Date.now() - index * 1000 }));
}

function visibleTaskIds(html) { return [...html.matchAll(/\bdata-summary-task="([^"]+)"/g)].map(match => match[1]); }

function clickHome(tab, attributes) {
    const button = tab.document.createElement('button');
    button.dataset = attributes;
    button.closest = selector => selector === 'button' ? button : null;
    const home = tab.elements.get('emptyState');
    home.appendChild(button);
    home.dispatchEvent({ type: 'click', target: button });
}

test('workspace discovery matches normalized multi-word queries across names, product, terminal and capabilities without changing records', async t => {
    const tab = await discoveryTab(t);
    const agents = Object.values(tab.app.state.agents);
    const before = structuredClone(agents);
    const views = new Map(agents.map(agent => [agent.id, tab.app.call('colleagueView', agent, { connected: true, synced: true })]));
    for (const query of ['账务 核对', 'ＦＩＮＡＮＣＥ　ＨＯＳＴ－０７　ＳＱＬ', 'toolkit LINUX', 'research reconciliation']) {
        const filtered = tab.app.call('filterHomeAgents', agents, views, query, 'all');
        assert.deepEqual([...filtered].map(agent => agent.id), ['agent-a'], query);
        assert.strictEqual(filtered[0], agents[0]);
    }
    assert.deepEqual([...tab.app.call('filterHomeAgents', agents, views, 'Finance host-99', 'all')], [],
        'all query words must match the same agent');
    assert.deepEqual(structuredClone(agents), before);
    assert.equal(tab.requestLog.length, 0);
});

test('workspace status filters use factual presence and task state, including busy and unknown records', async t => {
    const tab = await discoveryTab(t);
    const agents = [
        { id: 'idle', online: true, status: 'online' },
        { id: 'running', online: true, status: 'online' },
        { id: 'waiting', online: true, status: 'online' },
        { id: 'busy', online: true, status: 'busy', busy: true },
        { id: 'offline', online: false, status: 'offline' },
        { id: 'unknown', online: true, presence: 'unknown' },
        { id: 'reconnecting', online: false, status: 'reconnecting' }
    ];
    const tasks = [{ task_id: 'r1', agent_id: 'running', status: 'running' },
        { task_id: 'w1', agent_id: 'waiting', status: 'waiting' }];
    const views = new Map(agents.map(agent => [agent.id, tab.app.call('colleagueView', agent,
        { tasks, connected: true, synced: true })]));
    const ids = status => [...tab.app.call('filterHomeAgents', agents, views, '', status)].map(agent => agent.id);
    assert.deepEqual(ids('online'), ['idle', 'running', 'waiting', 'busy']);
    assert.deepEqual(ids('working'), ['running', 'busy']);
    assert.deepEqual(ids('waiting'), ['waiting']);
    assert.deepEqual(ids('offline'), ['offline']);
    assert.deepEqual(ids('unknown'), ['unknown', 'reconnecting']);
    assert.equal(ids('all').length, agents.length);
});

test('home search only filters cards while preserving the recipient, local draft, attachments and conversation history', async t => {
    const tab = await discoveryTab(t);
    tab.app.call('selectHomeRecipient', 'agent-a', { focus: false });
    tab.app.call('syncComposer');
    await tab.settle();
    const input = tab.elements.get('messageInput');
    input.value = 'Keep the task I have not sent';
    tab.app.run("composerFiles = [{name:'draft.txt', mime:'text/plain', dataUrl:'data:text/plain;base64,YWJj'}]");
    tab.app.call('conversationView').workdir = '/work/finance';
    tab.app.call('saveComposer');
    const sessions = structuredClone(tab.app.state.sessions);
    const composerKey = tab.app.read('composerKey');
    const files = structuredClone(tab.app.read('composerFiles'));
    tab.renders.length = 0;
    for (let index = 0; index < 50; index++) tab.app.call('setHomeAgentSearch', 'missing-terminal-' + index);
    tab.app.call('setHomeAgentStatus', 'offline');
    await tab.advance(120);
    assert.equal(tab.renders.filter(render => render.name === 'renderDashboard').length, 1);
    renderHome(tab);
    assert.match(tab.elements.get('dashRecent').innerHTML, /没有匹配的 Agent/);
    assert.match(tab.elements.get('dashRecent').innerHTML, /data-clear-agent-filters/);
    assert.equal(tab.elements.get('dashOnboarding').hidden, true);
    assert.equal(tab.elements.get('homeAgentResultCount').textContent, '找到 0 / 2 个');
    assert.match(tab.elements.get('homeRecipient').innerHTML, /value="agent-a" selected/);
    assert.match(tab.elements.get('homeRecipient').innerHTML, /value="agent-b"/);
    assert.equal(tab.app.state.currentAgentId, 'agent-a');
    assert.equal(tab.app.state.currentSessionId, null);
    assert.equal(tab.app.read('workspaceView'), 'home');
    assert.equal(tab.app.read('composerKey'), composerKey);
    assert.equal(input.value, 'Keep the task I have not sent');
    assert.deepEqual(structuredClone(tab.app.read('composerFiles')), files);
    assert.equal(tab.app.call('conversationView').workdir, '/work/finance');
    assert.deepEqual(structuredClone(tab.app.state.sessions), sessions);
    clickHome(tab, { clearAgentFilters: '' });
    renderHome(tab);
    assert.equal(tab.app.call('homeBrowseState').query, '');
    assert.equal(tab.app.call('homeBrowseState').status, 'all');
    assert.equal([...tab.elements.get('dashRecent').innerHTML.matchAll(/\bdata-team-agent=/g)].length, 2);
    assert.equal(input.value, 'Keep the task I have not sent');
    assert.equal(tab.requestLog.length, 0);
});

test('home task expansion exposes every waiting and running task independently without fetching bodies or dispatching work', async t => {
    const tab = await discoveryTab(t);
    const waiting = taskRows('waiting', 47), running = taskRows('running', 53);
    tab.app.call('applyTaskSummarySnapshot', { tasks: [...waiting, ...running],
        counts: { waiting: waiting.length, running: running.length }, version: 'complete-snapshot' });
    tab.app.replace('renderDashboard', tab.realPresentation.get('renderDashboard'));
    renderHome(tab);
    assert.equal(visibleTaskIds(tab.elements.get('dashTasks').innerHTML).length, 4);
    assert.equal(visibleTaskIds(tab.elements.get('dashOngoing').innerHTML).length, 6);
    for (const [status, id, rows] of [['waiting', 'dashTasks', waiting], ['running', 'dashOngoing', running]]) {
        for (let page = 0; page < 3; page++) {
            assert.match(tab.elements.get(id).innerHTML, /data-task-action="more"/);
            clickHome(tab, { taskList: status, taskAction: 'more' });
        }
        assert.deepEqual(new Set(visibleTaskIds(tab.elements.get(id).innerHTML)), new Set(rows.map(row => row.task_id)));
        assert.doesNotMatch(tab.elements.get(id).innerHTML, /data-task-action="more"/);
        assert.match(tab.elements.get(id).innerHTML, /data-task-action="less"/);
    }
    clickHome(tab, { taskList: 'waiting', taskAction: 'less' });
    assert.equal(visibleTaskIds(tab.elements.get('dashTasks').innerHTML).length, 4);
    assert.equal(visibleTaskIds(tab.elements.get('dashOngoing').innerHTML).length, running.length);
    clickHome(tab, { taskList: 'running', taskAction: 'less' });
    assert.equal(visibleTaskIds(tab.elements.get('dashOngoing').innerHTML).length, 6);
    assert.equal(tab.app.read('globalTaskSummaries.size'), waiting.length + running.length);
    assert.equal(tab.app.state.currentAgentId, 'agent-a');
    assert.equal(tab.app.state.currentSessionId, 's1');
    assert.equal(tab.requestLog.length, 0, 'expansion is a local view of the already complete metadata snapshot');
});

test('registry loading, failure and recovery stay distinct from genuine first-use onboarding and share an in-flight request', async t => {
    const tab = await discoveryTab(t);
    tab.app.state.agents = {};
    tab.app.run('registeredAgents.clear(); liveAgentList = []; agentRegistryReady = false');
    const initial = tab.app.call('syncAgentRegistry');
    const duplicate = tab.app.call('syncAgentRegistry');
    assert.equal(tab.requests.filter(request => request.method === 'agent.list').length, 1);
    renderHome(tab);
    assert.equal(tab.elements.get('dashOnboarding').hidden, true);
    assert.match(tab.elements.get('dashDescription').textContent, /正在读取/);
    tab.respond(tab.take('agent.list'), undefined, { code: -32603, message: 'temporary registry outage' });
    await Promise.all([initial, duplicate]);
    renderHome(tab);
    assert.equal(tab.elements.get('dashOnboarding').hidden, true);
    assert.equal(tab.elements.get('homeAgentRegistryNote').hidden, false);
    assert.match(tab.elements.get('homeAgentRegistryMessage').textContent, /Agent 列表读取失败/);
    assert.match(tab.elements.get('dashDescription').textContent, /无法读取/);
    assert.equal(tab.app.read('agentRegistryRequest'), null);
    clickHome(tab, { retryAgentRegistry: '' });
    const retry = tab.take('agent.list');
    assert.equal(retry.params.owner_id, 'alice');
    tab.respond(retry, { agents: [{ id: 'restored', name: 'Restored offline agent', owner_id: 'alice', status: 'offline' }], total: 1 });
    await tab.settle();
    renderHome(tab);
    assert.equal(tab.app.read('agentRegistryError'), '');
    assert.equal(tab.app.state.agents.restored.online, false);
    assert.match(tab.elements.get('dashRecent').innerHTML, /data-team-agent="restored"/);
    assert.equal(tab.elements.get('homeAgentRegistryNote').hidden, true);
    const empty = await discoveryTab(t);
    empty.app.state.agents = {};
    empty.app.run('registeredAgents.clear(); liveAgentList = []; agentRegistryReady = false');
    const emptyRead = empty.app.call('syncAgentRegistry');
    empty.respond(empty.take('agent.list'), { agents: [], total: 0 });
    await emptyRead;
    renderHome(empty);
    assert.equal(empty.elements.get('dashOnboarding').hidden, false);
    assert.match(empty.elements.get('dashDescription').textContent, /先接入一台设备/);
});

test('initial task-list failure has an actionable retry and recovery clears the error instead of leaving an endless loading state', async t => {
    const tab = await discoveryTab(t);
    const reading = tab.app.call('syncTaskSummaries');
    tab.respond(tab.take('task.list'), undefined, { code: -32603, message: 'temporary task storage outage' });
    await reading;
    renderHome(tab);
    assert.equal(tab.elements.get('homeSyncRetry').hidden, false);
    for (const id of ['dashTasks', 'dashOngoing']) {
        assert.match(tab.elements.get(id).innerHTML, /data-retry-task-summary/);
        assert.doesNotMatch(tab.elements.get(id).innerHTML, /正在同步|尚未同步/);
    }
    clickHome(tab, { retryTaskSummary: '' });
    await tab.advance(80);
    assert.equal(tab.requests.filter(request => request.method === 'task.list').length, 1);
    tab.respond(tab.take('task.list'), { tasks: [], counts: { running: 0, waiting: 0 }, version: 'recovered' });
    await tab.settle();
    renderHome(tab);
    assert.equal(tab.elements.get('homeSyncRetry').hidden, true);
    assert.equal(tab.elements.get('homeSyncNote').hidden, true);
    assert.match(tab.elements.get('dashTasks').innerHTML, /目前没有等待你确认的事/);
    assert.match(tab.elements.get('dashOngoing').innerHTML, /没有运行中的任务/);
    tab.app.call('applyTaskSummarySnapshot', { tasks: taskRows('waiting', 1), counts: { running: 0, waiting: 1 }, version: 'cached' });
    const cached = tab.app.read("globalTaskSummaries.get('waiting-0')");
    const outage = tab.app.call('syncTaskSummaries');
    tab.respond(tab.take('task.list'), undefined, { code: -32603, message: 'later outage' });
    await outage;
    renderHome(tab);
    assert.strictEqual(tab.app.read("globalTaskSummaries.get('waiting-0')"), cached);
    assert.match(tab.elements.get('dashTasks').innerHTML, /data-summary-task="waiting-0"/);
    assert.equal(tab.elements.get('homeSyncRetry').hidden, false);
});

test('account changes reset browsing and expansion state and discard a late registry response from the previous owner', async t => {
    const tab = await discoveryTab(t);
    tab.app.call('setHomeAgentSearch', 'x'.repeat(300));
    assert.equal(tab.app.call('homeBrowseState').query.length, 160);
    assert.equal(tab.app.call('setHomeAgentSearch', {}), false);
    tab.app.call('setHomeAgentSearch', 'Finance Toolkit');
    tab.app.call('setHomeAgentStatus', 'waiting');
    assert.equal(tab.app.call('setHomeAgentStatus', 'completed'), false);
    tab.app.call('setHomeTaskLimit', 'waiting', 'more');
    tab.app.call('setHomeTaskLimit', 'running', 'more');
    const reading = tab.app.call('syncAgentRegistry');
    const oldRequest = tab.take('agent.list');
    const core = JSON.parse(tab.storage.values.get(CORE_KEY));
    tab.storage.seed(CORE_KEY, { ...core, token: 'bob-token', user: { id: 'bob', name: 'Bob', role: 'user' },
        agents: {}, currentAgentId: null, currentSessionId: null });
    tab.window.dispatchEvent({ type: 'storage', key: CORE_KEY });
    await tab.settle();
    assert.equal(tab.app.state.user.id, 'bob');
    const browse = tab.app.call('homeBrowseState');
    assert.equal(browse.query, '');
    assert.equal(browse.status, 'all');
    assert.equal(browse.waitingLimit, 4);
    assert.equal(browse.runningLimit, 6);
    tab.respond(oldRequest, { agents: [{ id: 'alice-private', name: 'Private old agent', owner_id: 'alice', status: 'online' }], total: 1 });
    await reading;
    assert.equal(tab.app.state.agents['alice-private'], undefined);
    assert.equal(tab.app.read("registeredAgents.has('alice-private')"), false);
    assert.equal(tab.app.read('agentRegistryError'), '');
    assert.equal(tab.app.read('agentRegistryRequest'), null);
});
