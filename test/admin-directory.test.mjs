import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createAdminDirectory, departmentPaths, directoryProfile, filterDirectory } from '../static/admin-directory.js';

const members = [
    { id: 'alice', kind: 'human', employee_id: 'EMP01', display_name: '张一', department: '总部/科技部/开发组', position: '工程师' },
    { id: 'bot', kind: 'digital', employee_id: 'AI01', display_name: '值班助手', department: '总部/科技部', position: '值班' },
    { id: 'bob', kind: 'human', employee_id: 'EMP02', display_name: '张二', department: '总部/科技部二组', position: '主管' },
];

test('directory includes implicit parent departments and only matches actual descendants', () => {
    assert.deepEqual(new Set(departmentPaths(members)), new Set(['总部', '总部/科技部', '总部/科技部/开发组', '总部/科技部二组']));
    assert.deepEqual(filterDirectory(members, { query: '', department: '总部/科技部' }).map(e => e.id), ['alice', 'bot']);
    assert.deepEqual(filterDirectory(members, { query: '科技部 ＡＩ０１', kind: 'digital' }).map(e => e.id), ['bot']);
    assert.deepEqual(filterDirectory(members, { query: 'EMP01', kind: 'digital' }), []);
});

test('admin editing preserves federated employee IDs and rejects invalid paths or unselected agents', () => {
    const form = { employeeID: 'D-001', displayName: '  服务台 ', department: ' 总部 / 运维 ', position: ' 支持 ' };
    const result = directoryProfile({ ...members[0], employee_id_locked: true }, form);
    assert.deepEqual(result, { kind: 'human', id: 'alice', employee_id: 'EMP01', display_name: '服务台', department: '总部/运维', position: '支持' });
    assert.throws(() => directoryProfile({ kind: 'digital' }, form), /请选择/);
    assert.throws(() => directoryProfile(members[1], { ...form, employeeID: '工号' }), /编号/);
    for (const department of ['总部//运维', '一级/ ', '1/2/3/4/5/6/7/8/9']) {
        assert.throws(() => directoryProfile(members[1], { ...form, department }), /路径/);
    }
});

// Exercise the actual controller, including notifications received during an edit.
function fixture(t) {
    const controls = new Map();
    const element = () => ({
        dataset: {}, value: '', children: [], textContent: '', isConnected: true,
        append(...children) { this.children.push(...children); },
        replaceChildren(...children) { this.children = children; },
        setAttribute() {}, removeAttribute() {}, contains() { return false; }, focus() {}, reset() {},
        showModal() { this.open = true; }, close() { this.open = false; this.onclose?.(); },
    });
    const el = key => {
        if (!controls.has(key)) controls.set(key, element());
        return controls.get(key);
    };
    const original = globalThis.document;
    globalThis.document = { getElementById: id => el(id.slice('directory'.length)), createElement: element };
    t.after(() => { if (original) globalThis.document = original; else delete globalThis.document; });
    const writes = [];
    const data = { entries: [members[1]], candidates: [{ id: 'srv', name: '服务端智能体' }] };
    const controller = createAdminDirectory({
        isActive: () => true, showToast() {}, confirmModal: async () => false,
        rpcCall: async (method, params) => {
            if (method === 'directory.list') return structuredClone(data);
            writes.push({ method, params }); return { status: 'ok' };
        },
    });
    const submit = () => el('Form').onsubmit({ preventDefault() {} });
    return { controller, el, writes, data, submit };
}

test('a remote directory withdrawal preserves an open draft but cannot silently republish a digital employee', async t => {
    const { controller, el, writes, data, submit } = fixture(t);
    await controller.refresh();
    const actions = el('Rows').children[0].children.at(-1).children[0].children;
    await actions[1].onclick();
    assert.equal(writes.length, 0, 'cancelling withdrawal makes no request');
    actions[0].onclick();
    el('DisplayName').value = '未提交的名称';
    data.entries = [];
    await controller.refresh();
    assert.equal(el('DisplayName').value, '未提交的名称');
    await submit();
    assert.equal(writes.length, 0);
    assert.match(el('Error').textContent, /变更或撤回/);
    assert.equal(el('Editor').open, true);
});

test('only an explicitly selected server candidate is published to the organization', async t => {
    const { controller, el, writes, submit } = fixture(t);
    await controller.refresh();
    el('Publish').onclick();
    el('Agent').value = 'personal';
    el('EmployeeID').value = 'D-007';
    el('DisplayName').value = '测试服务';
    await submit();
    assert.equal(writes.length, 0);
    el('Agent').value = 'srv';
    await submit();
    assert.deepEqual(writes, [{ method: 'directory.set', params: { kind: 'digital', id: 'srv',
        employee_id: 'D-007', display_name: '测试服务', department: '', position: '' } }]);
});
