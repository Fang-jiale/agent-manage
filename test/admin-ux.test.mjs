import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const source = fs.readFileSync(new URL('../static/admin.html', import.meta.url), 'utf8');
function section(start, end) {
    const first = source.indexOf(start);
    const last = source.indexOf(end, first);
    assert.ok(first >= 0 && last > first, 'admin script section exists');
    return source.slice(first, last);
}

test('pairing lifetime preserves custom seconds and rejects partially numeric values', () => {
    const context = vm.createContext({});
    vm.runInContext(section('function pairingTtlParams(', 'function updatePairingExpiry('), context);
    const params = value => JSON.parse(JSON.stringify(context.pairingTtlParams(value)));
    assert.deepEqual(params('600'), { ttl_seconds: 600 });
    assert.deepEqual(params(' 37 '), { ttl_seconds: 37 });
    assert.deepEqual(params(''), {});
    for (const value of ['0', '-1', '1.5', '600seconds', '1e3', '9007199254740992']) {
        assert.throws(() => params(value), /正整数秒数/);
    }
});

test('pairing expiry follows returned deadline and changes to expired at that deadline', () => {
    const context = vm.createContext({});
    vm.runInContext(section('function pairingTtlParams(', 'function updatePairingExpiry('), context);
    const now = Date.UTC(2026, 9, 21, 10);
    assert.match(context.pairingExpiryText(now + 87 * 60000, now), /剩余 1 小时 27 分钟/);
    assert.match(context.pairingExpiryText(now + 60000, now), /剩余 1 分钟/);
    assert.match(context.pairingExpiryText(now, now), /已过期/);
    assert.match(context.pairingExpiryText(undefined, now), /未返回有效期/);
});

test('connect wizard generates with its selected lifetime independently of custom key-page input', () => {
    const elements = new Map();
    for (const id of ['connectOrganization', 'copyOrganization', 'connectGenerateCode', 'connectViewDevices', 'connectPairLifetime']) elements.set(id, {});
    elements.get('connectPairLifetime').value = '600';
    const lifetimes = [];
    const context = vm.createContext({
        document: { getElementById: id => elements.get(id) },
        location: { origin: 'https://organization.test:8443' },
        els: { adminPairTtl: { value: '604800' } },
        createPairingCode: value => lifetimes.push(value)
    });
    vm.runInContext(section("document.getElementById('connectOrganization').textContent", 'const availableTabs ='), context);
    elements.get('connectGenerateCode').onclick();
    assert.deepEqual(lifetimes, ['600']);
});

test('deleting a user requires the exact username and cancellation never confirms', async () => {
    const elements = new Map();
    const element = id => {
        if (!elements.has(id)) elements.set(id, {
            value: '', disabled: false, listeners: {},
            addEventListener(name, handler) { this.listeners[name] = handler; },
            showModal() { this.open = true; },
            close() { this.open = false; this.listeners.close?.(); }
        });
        return elements.get(id);
    };
    const context = vm.createContext({ document: { getElementById: element } });
    vm.runInContext(section('const deleteUserDialog =', 'const usersState ='), context);
    let restored = 0;
    const invoker = { isConnected: true, disabled: false, focus: () => { restored++; } };
    const pending = context.askDeleteUser('Case Sensitive 用户', invoker);
    const input = element('deleteUserConfirmation');
    const submit = element('deleteUserSubmit');
    assert.equal(submit.disabled, true);
    input.value = 'case sensitive 用户'; input.oninput();
    element('deleteUserForm').onsubmit({ preventDefault() {} });
    assert.equal(submit.disabled, true);
    assert.equal(element('deleteUserDialog').open, true);
    input.value = 'Case Sensitive 用户'; input.oninput();
    assert.equal(submit.disabled, false);
    element('deleteUserForm').onsubmit({ preventDefault() {} });
    assert.equal(await pending, true);
    const canceled = context.askDeleteUser('Another 用户', invoker);
    element('deleteUserCancel').onclick();
    assert.equal(await canceled, false);
    assert.equal(input.value, '');
    assert.equal(submit.disabled, true);
    assert.equal(restored, 2, 'both submit and cancellation restore the exact invoking button');
});

test('disable cancellation preserves the invoking control without reloading rows; confirmed changes reload', async () => {
    const row = {};
    let focused = null, reloads = 0;
    const button = { dataset: { act: 'toggle', id: 'other', disabled: '0' }, disabled: false, isConnected: true,
        closest: () => row, focus: () => { focused = button; } };
    const calls = [], confirmations = [];
    let allow = false;
    const els = {
        adminUserEmpty: { style: {} }, adminUserRows: { querySelectorAll: () => [button], rows: [row] },
        adminPageUsers: { classList: { contains: () => true } },
        adminUserPagerInfo: {}, adminUserPrev: {}, adminUserNext: {}
    };
    const context = vm.createContext({
        els, me: { id: 'self' }, usersState: { total: 1, page: 0, limit: 20 },
        document: { activeElement: {}, body: {} },
        escapeHtml: String, escapeAttr: String, formatTime: () => '', relativeTime: () => '',
        confirmModal: async (...args) => { confirmations.push(args); return allow; },
        rpcCall: async (...args) => calls.push(args), showToast() {}, loadUsers() { reloads++; }
    });
    vm.runInContext(section('function renderUsers(', '/* ---------- 智能体管理 ---------- */'), context);
    context.renderUsers([{ id: 'other', name: '研发成员', role: 'user', disabled: false }]);
    await button.onclick();
    assert.equal(calls.length, 0);
    assert.match(confirmations[0][1], /研发成员.*立即断开.*重新启用/);
    assert.equal(confirmations[0][3], button);
    assert.equal(button.disabled, false);
    assert.equal(reloads, 0);
    assert.equal(focused, button);
    allow = true;
    await button.onclick();
    assert.equal(calls.length, 1);
    assert.equal(calls[0][0], 'user.disable');
    assert.equal(calls[0][1].disabled, true);
    assert.equal(reloads, 1);
    button.dataset.disabled = '1';
    await button.onclick();
    assert.equal(confirmations.length, 2);
    assert.equal(calls[1][1].disabled, false);
});

test('after user rows refresh, focus follows the same action or a surviving neighboring row', () => {
    let focused = null;
    const control = (id, act) => ({ dataset: { id, act }, focus() { focused = this; } });
    const originalAction = control('member', 'toggle');
    const neighbor = control('next-member', 'role');
    const search = { focus() { focused = this; } };
    const tbody = { querySelectorAll: () => [originalAction, neighbor], rows: [{ querySelector: () => neighbor }] };
    let active = true;
    const context = vm.createContext({ els: { adminUserRows: tbody, adminUserSearch: search,
        adminPageUsers: { classList: { contains: () => active } } } });
    vm.runInContext(section('function restoreUserActionFocus(', 'function renderUsers('), context);
    context.restoreUserActionFocus({ id: 'member', act: 'toggle', rowIndex: 0 });
    assert.equal(focused, originalAction);
    context.restoreUserActionFocus({ id: 'deleted-member', act: 'delete', rowIndex: 4 });
    assert.equal(focused, neighbor);
    tbody.rows = [];
    context.restoreUserActionFocus({ id: 'deleted-member', act: 'delete', rowIndex: 0 });
    assert.equal(focused, search);
    active = false; focused = null;
    context.restoreUserActionFocus({ id: 'member', act: 'toggle', rowIndex: 0 });
    assert.equal(focused, null, 'a response does not move focus from another admin page');
});
