import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const html = fs.readFileSync(new URL('../static/admin.html', import.meta.url), 'utf8');
function section(start, end) {
    const a = html.indexOf(start), b = html.indexOf(end, a);
    assert.ok(a >= 0 && b > a);
    return html.slice(a, b);
}
function fixture(reply, { isAdmin = false, protocol = 'https:', host = 'access.invalid:8443' } = {}) {
    const els = {}, calls = [], messages = [], confirmations = [], copied = [];
    for (const [, id] of html.matchAll(/\bid="((?:adminKey|adminCreateKey|adminNewKey|key)[^"]+)"/g)) {
        els[id] = {
            value: '', style: {}, checked: false, disabled: false, hidden: false,
            addEventListener(name, fn) { this[name] = fn; }, querySelectorAll() { return []; },
            classList: { add() {}, remove() {}, toggle() {} },
            setAttribute(name, value) { this[name] = value; }
        };
    }
    const escape = text => String(text).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('"', '&quot;');
    const context = vm.createContext({
        els, me: { id: 'self' }, isAdmin, location: { protocol, host }, wsReady: () => true, overlayReturnFocus: new WeakMap(),
        navigator: { clipboard: { writeText: async text => copied.push(text) } }, loadPairingCodes() {},
        escapeHtml: escape, escapeAttr: escape, formatTime: String, relativeTime: String,
        showToast: text => messages.push(text),
        confirmModal: async (...args) => { confirmations.push(args); return true; },
        rpcCall: async (method, params) => {
            calls.push([method, JSON.parse(JSON.stringify(params))]);
            return await reply?.(method, params) ?? {
                'device_key.create': { key: 'TEST_ONLY', agent_id: params.agent_id, approval_status: 'pending' },
                'device_key.list': { keys: [] },
                'agent.list': { agents: [], total: 0 }, 'brand.list': { brands: [] }
            }[method];
        }
    });
    vm.runInContext(section('let keyOwnerID =', '/* ---------- 配对码 ---------- */') +
        section("els.adminKeyOwner.addEventListener('change'", 'async function createPairingCode('), context);
    els.adminNewKeyName.value = '  值班  ';
    return {
        context, els, calls, messages, confirmations, copied,
        bind: () => context.loadKeyOptions(),
        legacy: () => els.adminKeyLegacyForm.submit({ preventDefault() {} }),
        target: value => { els.adminKeyTarget.value = value; els.adminKeyTarget.change(); },
        submit: () => els.adminKeyForm.submit({ preventDefault() {} })
    };
}

test('scoped credentials are the default; only the explicit legacy entry can send unbound parameters', async () => {
    const f = fixture();
    assert.match(html, /id="adminKeyAgentTab" aria-pressed="true"/);
    assert.equal(f.els.adminKeyOwnerField.hidden, true);
    f.els.adminKeyLegacyName.value = '  旧版设备 ';
    await f.legacy();
    assert.ok(!f.calls.length);
    await f.els.adminKeyDeviceTab.click();
    assert.equal(f.els.keyAgentPanel.hidden, true);
    assert.equal(f.els.keyDevicePanel.hidden, false);
    await f.legacy();
    assert.ok(!f.calls.some(([m]) => m === 'device_key.create'));
    f.els.adminKeyLegacy.open = true;
    await f.legacy();
    assert.deepEqual(f.calls.find(([m]) => m === 'device_key.create')[1], { name: '旧版设备' });
    assert.equal(f.els.keyCreatedAgent.hidden, true);
    assert.equal(f.els.keyCreatedReference.hidden, true);
    assert.equal(f.els.keyCreatedValue.textContent, 'TEST_ONLY');
    f.els.keyCreatedOk.click();
    assert.equal(f.els.keyCreatedValue.textContent, '');
    assert.match(html, /if \(e\.key === 'Escape'\) \{\s*closeKeyCreated\(\)/);
    assert.match(html, /pagehide.*closeKeyCreated\(\).*closePairCreated\(\)/);
});

test('only approved and pending direct instances of this owner qualify, across pages; keep original brand', async () => {
    const row = { owner_id: 'self', approval_status: 'approved', brand_id: 'old' };
    const rows = [
        { ...row, id: 'eligible', name: '<Example>' },
        { ...row, id: 'managed', connector_id: 'c1' },
        { ...row, id: 'another', owner_id: 'other' },
        { ...row, id: 'refused', approval_status: 'rejected' },
        { ...row, id: 'pending', approval_status: 'pending' },
    ];
    const f = fixture((method, params) => {
        if (method === 'agent.list') return { agents: rows.slice(params.offset, params.offset + 4), total: rows.length };
        if (method === 'brand.list') return { brands: [{ id: 'b', name: '框架' }, { id: 'old', name: '原品牌' }] };
    });
    await f.bind();
    assert.deepEqual(f.calls.slice(0, 2).map(([_, p]) => [p.owner_id, p.offset]), [['self', 0], ['self', 4]]);
    assert.match(f.els.adminKeyTarget.innerHTML, /&lt;Example>.*eligible.*pending.*待审批/);
    assert.doesNotMatch(f.els.adminKeyTarget.innerHTML, /managed|another|refused|<Example>/);
    f.target('managed');
    assert.throws(() => f.context.buildKeyParams(), /可绑定/);
    f.target('+new');
    f.els.adminKeyAgentID.value = 'managed';
    assert.throws(() => f.context.buildKeyParams(), /已存在/);
    f.els.adminKeyBrand.value = 'b';
    f.target('pending');
    assert.equal(f.els.adminKeyBrandField.hidden, true);
    assert.equal(f.els.adminKeyBrandFixed.hidden, false);
    assert.equal(f.els.adminKeyBrandName.textContent, '原品牌');
    assert.equal(f.els.adminKeyBrandID.textContent, 'old');
    await f.submit();
    assert.match(f.confirmations[0][1], /pending[\s\S]*专属凭证.*替换/);
    assert.match(f.els.keyCreatedHint.textContent, /待管理员审批/);
    assert.equal(f.els.keyCreatedID.textContent, 'pending');
    assert.equal(f.els.keyCreatedBrand.textContent, '原品牌');
    assert.equal(f.els.keyCreatedBrandID.textContent, 'old');
    assert.deepEqual(f.calls.find(([m]) => m === 'device_key.create')[1], { name: '值班', agent_id: 'pending' });
});

test('new direct instance validates ASCII id and enabled brand, preserves choice on cancellation', async () => {
    const f = fixture(method => method === 'brand.list' ? { brands: [
        { id: 'b1', name: '测试' }, { id: 'b2', name: '停用', disabled: true }
    ] } : undefined);
    await f.bind();
    assert.equal(f.els.adminKeyBrandField.hidden, false);
    assert.doesNotMatch(f.els.adminKeyBrand.innerHTML, /停用/);
    for (const id of ['', '含中文', 'w x', 'a/b', 'constructor', '__proto__', 'a'.repeat(129)]) {
        f.els.adminKeyAgentID.value = id;
        assert.throws(() => f.context.buildKeyParams(), /128/);
    }
    const id = 'A._-0' + 'x'.repeat(123);
    f.els.adminKeyAgentID.value = id;
    f.els.adminKeyBrand.value = 'b2';
    assert.throws(() => f.context.buildKeyParams(), /启用的品牌/);
    f.els.adminKeyBrand.value = 'b1';
    f.context.confirmModal = async () => false;
    await f.submit();
    assert.ok(!f.calls.some(([m]) => m === 'device_key.create'));
    f.context.confirmModal = async () => true;
    await f.submit();
    assert.deepEqual(f.calls.find(([m]) => m === 'device_key.create')[1], { name: '值班', agent_id: id, brand_id: 'b1' });
    assert.equal(f.els.keyCreatedID.textContent, id);
    assert.equal(f.els.keyCreatedBrandID.textContent, 'b1');
    assert.equal(f.els.keyCreatedBrand.textContent, '测试');
});

test('owner change ignores late previous response; empty brand list needs no brand', async () => {
    const stale = Promise.withResolvers();
    const f = fixture((method, p) => method === 'agent.list' && p.owner_id === 'self' ? stale.promise : undefined, { isAdmin: true });
    assert.equal(f.els.adminKeyOwnerField.hidden, false);
    const loading = f.bind();
    f.els.adminKeyOwner.value = 'other';
    f.els.adminKeyOwner.change();
    await new Promise(resolve => setImmediate(resolve));
    stale.resolve({ agents: [{ id: 'wrong', owner_id: 'self', approval_status: 'approved' }], total: 1 });
    await loading;
    assert.doesNotMatch(f.els.adminKeyTarget.innerHTML, /wrong/);
    assert.equal(f.els.adminKeyBrandField.hidden, true);
    assert.equal(f.els.adminNewKeyName.value, '', 'clear the previous owner’s draft');
    f.els.adminNewKeyName.value = '值班';
    f.els.adminKeyAgentID.value = 'a';
    await f.submit();
    assert.deepEqual(f.calls.find(([m]) => m === 'device_key.create')[1], { name: '值班', owner_id: 'other', agent_id: 'a' });
});

test('catalog failure cannot silently issue an ordinary key; retry handles all brands disabled', async () => {
    let attempt = 0;
    const f = fixture(method => {
        if (method !== 'brand.list') return;
        if (!attempt++) throw new Error('timeout');
        return { brands: [{ id: 'b', name: '测试', disabled: true }] };
    });
    await f.bind();
    assert.equal(f.els.adminKeyRetry.hidden, false);
    await f.submit();
    await f.els.adminKeyRetry.click();
    assert.equal(f.els.adminCreateKeyBtn.disabled, true);
    assert.match(f.els.adminKeyHint.textContent, /暂无启用/);
    assert.ok(!f.calls.some(([m]) => m === 'device_key.create'));
});

test('key rows distinguish connector, dedicated and ordinary keys and never render plaintext', () => {
    const f = fixture();
    const keys = [{ id: 'one', agent_id: 'duty', brand_id: 'b1', brand_name: '<D>' }, { id: 'two', connector_id: '<office>', disabled: true },
        { id: 'three', key: 'TEST_ONLY' }];
    f.context.renderKeys(keys);
    assert.match(f.els.adminKeyRows.innerHTML, /duty.*&lt;D>.*b1/);
    assert.doesNotMatch(f.els.adminKeyRows.innerHTML, /TEST_ONLY|<D>|连接器|通用密钥/);
    f.els.adminKeyDeviceTab.click();
    f.context.renderKeys(keys);
    assert.match(f.els.adminKeyRows.innerHTML, /连接器.*&lt;office>.*已吊销.*通用密钥/);
    assert.doesNotMatch(f.els.adminKeyRows.innerHTML, /TEST_ONLY|<office>|duty/);
});

test('a legacy server ignoring agent_id never presents an ordinary credential as a bound key', async () => {
    const f = fixture(method => method === 'device_key.create' ? { id: 'ordinary', key: 'TEST_ONLY' } : undefined);
    await f.bind();
    f.els.adminKeyAgentID.value = 'duty';
    await f.submit();
    assert.match(f.messages[0], /未确认实例绑定.*吊销/);
    assert.ok(!f.els.keyCreatedValue.textContent);
    assert.equal(f.els.adminKeyFields.disabled, false);
});

test('old unbranded instances can select an enabled brand when governance starts', async () => {
    const f = fixture(method => {
        if (method === 'agent.list') return { agents: [{ id: 'old', owner_id: 'self', approval_status: 'approved', brand_id: null }] };
        if (method === 'brand.list') return { brands: [{ id: 'ready', name: '值班' }] };
        if (method === 'device_key.create') return {
            agent_id: 'old', brand_id: 'ready', brand_name: '值班服务', key: 'TEST_ONLY', approval_status: 'approved'
        };
    });
    await f.bind();
    assert.equal(f.els.adminKeyTarget.value, '+new');
    f.target('old');
    assert.equal(f.els.adminKeyBrandField.hidden, false);
    assert.match(f.els.adminKeyHint.textContent, /补全绑定/);
    assert.throws(() => f.context.buildKeyParams(), /启用的品牌/);
    f.els.adminKeyBrand.value = 'ready';
    await f.submit();
    assert.deepEqual(f.calls.find(([m]) => m === 'device_key.create')[1], { name: '值班', agent_id: 'old', brand_id: 'ready' });
    assert.equal(f.els.keyCreatedBrand.textContent, '值班服务');
    assert.equal(f.els.keyCreatedBrandID.textContent, 'ready');
});

test('disabled and missing original brands prevent issuing a key and cannot be silently replaced', async () => {
    const f = fixture(method => {
        if (method === 'agent.list') return { agents: ['missing', 'disabled'].map(id => ({
            id, owner_id: 'self', approval_status: 'approved', brand_id: id
        })) };
        if (method === 'brand.list') return { brands: [{ id: 'another', name: '可用' }, { id: 'disabled', disabled: true }] };
    });
    await f.bind();
    for (const [id, message] of [['disabled', /已禁用/], ['missing', /已删除/]]) {
        f.target(id);
        f.els.adminKeyBrand.value = 'another';
        assert.match(f.els.adminKeyHint.textContent, message);
        assert.throws(() => f.context.buildKeyParams(), message);
        assert.equal(f.els.adminKeyBrandField.hidden, true);
        assert.equal(f.els.adminCreateKeyBtn.disabled, true);
        await f.submit();
    }
    assert.ok(!f.calls.some(([m]) => m === 'device_key.create'));
});

test('gateway address follows page protocol and port; each copy operation contains a single value', async () => {
    for (const [protocol, expected] of [['https:', 'wss:'], ['http:', 'ws:']]) {
        const host = 'org.invalid:8181', gateway = expected + '//' + host + '/ws/agent';
        const f = fixture(undefined, { protocol, host });
        assert.equal(f.els.adminKeyGateway.textContent, gateway);
        await f.els.adminKeyGatewayCopy.click();
        await f.bind();
        f.els.adminKeyAgentID.value = 'duty';
        await f.submit();
        assert.equal(f.els.keyCreatedGateway.textContent, gateway);
        assert.equal(f.els.keyCreatedReference.hidden, false);
        await f.els.keyCreatedGatewayCopy.click();
        await f.els.keyCopyBtn.click();
        f.els.keyCreatedOk.click();
        await f.els.keyCopyBtn.click();
        assert.deepEqual(f.copied, [gateway, gateway, 'TEST_ONLY']);
    }
});
