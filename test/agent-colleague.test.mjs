import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { colleagueView, colleaguePortrait, presetForAgent, colleaguePresets } from '../static/agent-colleague.js';

const agent = (overrides = {}) => ({ id: 'agent-a', name: '代码助手', online: true,
    platform: { hostname: '研发终端-07', os: 'Linux', arch: 'arm64' }, ...overrides });
const task = (overrides = {}) => ({ taskId: 'task-a', agentId: 'agent-a', done: false, startTime: 100, ...overrides });
const sprite = html => html.match(/<span class="portrait-svg portrait-sprite"[^>]*><\/span>/)?.[0];

test('real nickname, instance name, product and identity are used without inventing a person or editing the source', () => {
    const source = agent({ nickname: '我的审阅助手', brandName: 'Code Product' });
    const before = structuredClone(source);
    assert.equal(colleagueView(source).name, '我的审阅助手');
    assert.equal(colleagueView(agent({ name: '用户自己取的名字' })).name, '用户自己取的名字');
    assert.equal(colleagueView(agent({ nickname: '  ', name: '', brandName: '真实产品名' })).name, '真实产品名');
    assert.equal(colleagueView({ id: 'instance-42' }).name, 'instance-42');
    assert.equal(colleagueView(null).name, '智能体');
    assert.deepEqual(source, before);
});

test('role is derived only from reported product and capabilities, and device remains distinguishable', () => {
    const source = agent({ brandName: '内部助手', capabilities: [
        { type: 'chat', name: '代码审阅' }, { type: 'chat', name: '代码审阅' },
        { type: 'command', name: '/model', description: '模型开关' },
        { type: 'search', description: '内部检索' }, '文档整理',
    ] });
    const view = colleagueView(source);
    assert.equal(view.role, '内部助手 · 代码审阅 · 内部检索 · 文档整理');
    assert.equal(view.device, '研发终端-07 · Linux · arm64');
    assert.equal(colleagueView({ id: 'server-2', name: '第二个实例', platform: { os: 'Linux', arch: 'x64' } }).device,
        'server-2 · Linux · x64');
    assert.equal(colleagueView({ id: 'server-3', name: '原始实例名' }).role, '原始实例名');
    assert.equal(colleagueView({ id: 'server-3' }).device, 'server-3');
    assert.equal(colleagueView(agent({ platform: '{bad JSON' })).device, 'agent-a');
    assert.equal(colleagueView(agent({ platform: JSON.stringify({ hostname: '远端工作站' }) })).device, '远端工作站');
});

test('online idle, a real running task, and a real waiting request select the three factual poses', () => {
    assert.deepEqual([colleagueView(agent()).status, colleagueView(agent()).pose], ['idle', 'neutral']);
    const running = colleagueView(agent(), { tasks: [task()] });
    assert.deepEqual([running.status, running.label, running.pose, running.taskCount], ['working', '正在工作', 'working', 1]);
    const waiting = colleagueView(agent(), { tasks: [task({ waitingForInput: true })] });
    assert.deepEqual([waiting.status, waiting.label, waiting.pose, waiting.waitingCount], ['waiting', '等你确认', 'raised', 1]);
    assert.equal(waiting.task.taskId, 'task-a');
    assert.equal(waiting.presence, 'online');
});

test('busy status alone, an unrelated task, and queued work do not fabricate an executing pose', () => {
    const busy = colleagueView(agent({ busy: true }));
    assert.deepEqual([busy.status, busy.pose, busy.task], ['busy', 'neutral', null]);
    const unrelated = colleagueView(agent(), { tasks: [task({ agentId: 'agent-b' })] });
    assert.deepEqual([unrelated.status, unrelated.pose, unrelated.taskCount], ['idle', 'neutral', 0]);
    assert.equal(colleagueView(agent(), { tasks: [task({ status: 'queued' })] }).pose, 'neutral');
    assert.equal(colleagueView(agent(), { tasks: [{ taskId: 'missing-state', agentId: 'agent-a' }] }).pose, 'neutral');
    assert.equal(colleagueView(agent(), { tasks: [{ agentId: 'agent-a', done: false }] }).pose, 'neutral');
});

test('waiting tasks take priority across conversations with deterministic oldest-first ordering and unique counts', () => {
    const tasks = [task({ taskId: 'run', startTime: 1 }),
        task({ taskId: 'later', sessionId: 'other', waitingForInput: true, startTime: 200 }),
        task({ taskId: 'first', waitingForInput: true, startTime: 20 })];
    const original = structuredClone(tasks);
    const view = colleagueView(agent(), { tasks: [...tasks, tasks[2]] });
    assert.equal(view.task.taskId, 'first');
    assert.equal(view.waitingCount, 2);
    assert.equal(view.taskCount, 3);
    assert.deepEqual(tasks, original);
    assert.equal(colleagueView(agent(), { tasks: [tasks[1], tasks[0], tasks[2]] }).task.taskId, 'first');
});

test('raw server tasks and attributed group tasks map to their actual executor, never the owning group', () => {
    const raw = { task_id: 'raw-task', agent_id: 'agent-a', session_id: 'session-a', status: 'waiting', created_at: 5 };
    assert.equal(colleagueView(agent(), { tasks: [raw] }).pose, 'raised');
    const group = task({ agentId: 'group:team-a', targetAgentId: 'agent-a' });
    assert.equal(colleagueView(agent(), { tasks: [group] }).pose, 'working');
    assert.equal(colleagueView(agent(), { tasks: [task({ agentId: 'group:team-a' })] }).pose, 'neutral');
    assert.equal(colleagueView(agent({ id: 'agent-b' }), { tasks: [group] }).taskCount, 0);
});

test('offline, unsynchronized registry and reconnecting transport are explicit and suppress live poses', () => {
    const tasks = [task({ waitingForInput: true })];
    const offline = colleagueView(agent({ online: false }), { tasks });
    assert.deepEqual([offline.status, offline.presence, offline.pose, offline.stale], ['offline', 'offline', 'neutral', false]);
    const unknown = colleagueView(agent(), { tasks, synced: false });
    assert.deepEqual([unknown.status, unknown.presence, unknown.pose, unknown.stale], ['unknown', 'unknown', 'neutral', true]);
    const reconnecting = colleagueView(agent(), { tasks, connected: false });
    assert.deepEqual([reconnecting.status, reconnecting.presence, reconnecting.pose, reconnecting.stale],
        ['reconnecting', 'reconnecting', 'neutral', true]);
    assert.equal(colleagueView({ id: 'unknown-agent' }).status, 'unknown');
    assert.equal(colleagueView({ id: 'online-agent', status: 'online' }).status, 'idle');
    assert.equal(colleagueView({ id: 'offline-agent', status: 'offline' }).status, 'offline');
    assert.equal(colleagueView({ id: 'reconnecting-agent', status: 'reconnecting' }).status, 'reconnecting');
});

test('terminal task facts override leftover waiting flags and duplicate active records in either order', () => {
    const active = task({ waitingForInput: true });
    for (const status of ['completed', 'failed', 'cancelled', 'timeout']) {
        const terminal = task({ status, waitingForInput: true });
        for (const tasks of [[active, terminal], [terminal, active]]) {
            const view = colleagueView(agent(), { tasks });
            assert.deepEqual([view.pose, view.taskCount, view.waitingCount], ['neutral', 0, 0]);
        }
    }
    assert.equal(colleagueView(agent(), { tasks: [task({ done: true, waitingForInput: true })] }).pose, 'neutral');
});

test('a failure changes neither facial expression nor appearance when the colleague is otherwise idle', () => {
    const idle = colleaguePortrait(agent(), colleagueView(agent()));
    const failure = colleaguePortrait(agent(), colleagueView(agent(), { tasks: [task({ done: true, status: 'failed' })] }));
    assert.equal(sprite(idle), sprite(failure));
    assert.equal(idle, failure);
});

test('appearance is tied only to stable instance identity across rename, products, devices and reconnects', () => {
    const original = agent();
    const changed = agent({ name: '已改名', nickname: '我的名字', brandName: '别的产品',
        platform: { hostname: '重连后的设备名' }, capabilities: ['不同能力'] });
    assert.equal(sprite(colleaguePortrait(original, colleagueView(original))),
        sprite(colleaguePortrait(changed, colleagueView(changed, { connected: false }))));
    assert.equal(colleaguePortrait(original).match(/data-look="([a-f0-9]+)"/)[1],
        colleaguePortrait(changed).match(/data-look="([a-f0-9]+)"/)[1]);
    const people = ['agent-a', 'agent-b', 'agent-c', 'agent-d'].map(id => sprite(colleaguePortrait(agent({ id }))));
    assert.ok(new Set(people).size > 1);
    assert.equal(sprite(colleaguePortrait({ name: '未配身份一' })), sprite(colleaguePortrait({ name: '未配身份二' })));
});

test('all three poses use local cartoon sprite rows and provide a readable accessible wrapper', () => {
    const views = [colleagueView(agent()), colleagueView(agent(), { tasks: [task()] }),
        colleagueView(agent(), { tasks: [task({ waitingForInput: true })] })];
    const portraits = views.map(view => colleaguePortrait(agent(), view, { size: 96 }));
    assert.equal(new Set(portraits.map(sprite)).size, 3);
    for (const [index, html] of portraits.entries()) {
        assert.match(html, /role="img"/);
        assert.match(html, /aria-label="代码助手，智能体，/);
        assert.match(html, /class="portrait-svg portrait-sprite"/);
        assert.match(html, /background-size:300% 300%/);
        assert.match(html, new RegExp(`background-position:[0-9]+% ${index * 50}%`));
        assert.doesNotMatch(html, /<svg\b/);
        assert.match(html, new RegExp(`data-pose="${views[index].pose}"`));
        assert.match(html, /--colleague-size:96px/);
        assert.doesNotMatch(html, /<(?:image|foreignObject|script|animate|animateTransform)\b|(?:href|onload|onerror)=/i);
    }
});

test('each selectable character uses only its manifest sheet and column for all three factual poses', () => {
    const views = [colleagueView(agent()), colleagueView(agent(), { tasks: [task()] }),
        colleagueView(agent(), { tasks: [task({ waitingForInput: true })] })];
    for (const preset of colleaguePresets()) {
        for (const [row, view] of views.entries()) {
            const html = colleaguePortrait(agent(), view, { size: 64, preset: preset.id });
            assert.match(html, new RegExp(`data-preset="${preset.id}"`));
            assert.ok(html.includes(`background-image:url(${preset.sheet})`));
            assert.ok(html.includes(`background-position:${preset.column * 50}% ${row * 50}%`));
            assert.ok(html.includes('background-size:300% 300%'));
            assert.equal(presetForAgent(agent(), preset.id).id, preset.id);
        }
    }
});

test('avatars share every preset identity and sheet with portraits but always show the neutral row', () => {
    const source = agent();
    const views = [colleagueView(source), colleagueView(source, { tasks: [task()] }),
        colleagueView(source, { tasks: [task({ waitingForInput: true })] })];
    for (const preset of colleaguePresets()) {
        const neutral = colleaguePortrait(source, views[0], { preset: preset.id });
        for (const [row, view] of views.entries()) {
            const portrait = colleaguePortrait(source, view, { preset: preset.id, size: 48 });
            const avatar = colleaguePortrait(source, view, { preset: preset.id, size: 48, framing: 'avatar' });
            for (const html of [portrait, avatar]) {
                assert.ok(html.includes(`data-preset="${preset.id}"`));
                assert.ok(html.includes(`background-image:url(${preset.sheet})`));
            }
            assert.equal(sprite(avatar), sprite(neutral));
            assert.ok(portrait.includes(`background-position:${preset.column * 50}% ${row * 50}%`));
            assert.match(avatar, /class="colleague-portrait colleague-avatar /);
            assert.match(avatar, /data-framing="avatar"/);
            assert.match(avatar, /data-pose="neutral"/);
            assert.match(avatar, new RegExp(`status-${view.status} pose-neutral presence-${view.presence}`));
        }
    }
    assert.equal(presetForAgent(source).id, colleaguePortrait(source, views[1], { framing: 'avatar' }).match(/data-preset="([^"]+)"/)[1]);
});

test('portrait framing stays the default and only the exact avatar option changes it', () => {
    const source = agent();
    const view = colleagueView(source, { tasks: [task()] });
    const expected = colleaguePortrait(source, view);
    assert.match(expected, /data-framing="portrait"/);
    assert.match(expected, /pose-working/);
    assert.doesNotMatch(expected, /colleague-avatar/);
    for (const framing of [undefined, null, 'portrait', 'AVATAR', ' avatar ', 'avatar" onclick="alert(1)',
        'avatar);background:url(https://untrusted.invalid)', {}, ['avatar'], 1, Symbol('avatar')]) {
        assert.equal(colleaguePortrait(source, view, { framing }), expected);
    }
});

test('avatar labels retain real names and safe dimensions without embedding caller markup or CSS', () => {
    const source = agent({ nickname: '我的 "审阅助手" <一号>', logo_url: 'https://untrusted.invalid/face.webp' });
    const view = colleagueView(source, { tasks: [task({ waitingForInput: true })] });
    const html = colleaguePortrait(source, { ...view, label: '\"><img src=x onerror=alert(1)>' }, {
        framing: 'avatar', size: '64px;background:url(https://untrusted.invalid)',
        preset: 'chibi-01);background:url(https://untrusted.invalid)',
    });
    assert.match(html, /aria-label="我的 &quot;审阅助手&quot; &lt;一号&gt;，智能体头像"/);
    assert.doesNotMatch(html, /img src=x|等你确认|在线待命/,
        'a static identity avatar leaves live status to the surrounding task text');
    assert.match(html, /--colleague-size:72px/);
    assert.match(html, /data-framing="avatar"/);
    assert.doesNotMatch(html, /<img\b|https:\/\/untrusted|\bonerror="|\bonclick="/);
    for (const [size, expected] of [[-1, 24], [33.6, 34], [99999, 240], [NaN, 72], [Infinity, 72]]) {
        assert.ok(colleaguePortrait(source, view, { framing: 'avatar', size }).includes(`--colleague-size:${expected}px`));
    }
});

test('character gender and appearance choices do not assign abilities, names or task state', () => {
    const source = agent({ brandName: '实际产品', capabilities: [{ type: 'chat', name: '代码审阅' }] });
    const tasks = [task({ waitingForInput: true })];
    const expected = colleagueView(source, { tasks });
    for (const preset of colleaguePresets()) {
        const view = colleagueView({ ...source, gender: preset.gender, avatarPreset: preset.id }, { tasks });
        assert.deepEqual(view, expected);
        const html = colleaguePortrait(source, view, { preset: preset.id });
        assert.ok(html.includes(`data-preset="${preset.id}"`));
        assert.match(html, /aria-label="代码助手，智能体，等你确认"/);
        assert.doesNotMatch(html, /data-gender|gender-|male|female/);
    }
});

test('invalid preset IDs and invalid poses fall back without embedding caller CSS, URLs or manifest objects', () => {
    const expected = presetForAgent(agent());
    const bad = ['__proto__', 'constructor', '../avatar.webp', '/static/avatar-chibi-v1-01.webp',
        'https://untrusted.invalid/a.webp', 'chibi-99', 'chibi-01" onclick="alert(1)',
        { id: 'chibi-01', sheet: 'https://untrusted.invalid/a.webp' }, null, 1, ['chibi-01']];
    for (const preset of bad) {
        const html = colleaguePortrait(agent(), { ...colleagueView(agent()), pose: 'raised);color:red' }, { preset });
        assert.ok(html.includes(`data-preset="${expected.id}"`));
        assert.ok(html.includes(`background-image:url(${expected.sheet})`));
        assert.ok(html.includes(`background-position:${expected.column * 50}% 0%`));
        assert.match(html, /data-pose="neutral"/);
        assert.doesNotMatch(html, /untrusted|onclick|color:red|\.\.\//);
    }
    assert.doesNotThrow(() => colleaguePortrait(null, null, null));
});

test('portrait markup escapes untrusted labels and rejects injected poses, classes, appearance and size values', () => {
    const source = agent({ id: '\"><script>alert(1)</script>', name: '\" onerror=alert(1) <img src=x>',
        logo_url: 'https://untrusted.invalid/avatar.svg', look: { hair: '\" onload=alert(2)' } });
    const view = colleagueView(source);
    const html = colleaguePortrait(source, { ...view, label: '\"><svg onload=alert(3)>',
        status: 'working\" onload=alert(4)', pose: 'raised\" onclick=alert(5)', presence: 'online\" autofocus' },
    { size: '99px;background:url(https://untrusted.invalid)', preset: 'chibi-01);background:url(https://untrusted.invalid)' });
    assert.match(html, /&quot; onerror=alert\(1\) &lt;img src=x&gt;/);
    assert.match(html, /status-unknown pose-neutral presence-unknown/);
    assert.match(html, /--colleague-size:72px/);
    assert.doesNotMatch(html, /<script\b|<img\b|<svg onload|https:\/\/untrusted|\bonclick="|\bonerror="|\bonload="/i);
    assert.match(colleaguePortrait(agent(), undefined, { size: -1 }), /--colleague-size:24px/);
    assert.match(colleaguePortrait(agent(), undefined, { size: 99999 }), /--colleague-size:240px/);
    assert.match(colleaguePortrait(agent(), undefined, { size: NaN }), /--colleague-size:72px/);
});

test('the module has no prototype scheduler, browser globals, timers, storage or external asset access', async () => {
    const source = await readFile(new URL('../static/agent-colleague.js', import.meta.url), 'utf8');
    assert.doesNotMatch(source, /\b(?:window|document|localStorage|sessionStorage|indexedDB|fetch|XMLHttpRequest|setInterval|setTimeout|requestAnimationFrame)\s*[.(]/);
    assert.doesNotMatch(source, /\b(?:scriptFor|initialState|startTask|schedule|simTime|YWPeople)\s*[=(]/);
});
