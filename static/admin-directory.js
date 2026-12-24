// The directory belongs to the authenticated administrator's gateway session.
// Only the server identifies which agents are eligible for organization-wide use.
const PAGE_SIZE = 30;
const UNASSIGNED = '/';
const byName = new Intl.Collator('zh', { numeric: true, sensitivity: 'base' });

export function departmentPaths(entries) {
    const paths = new Set();
    for (const member of entries) {
        if (!member.department) continue;
        let path = '';
        for (const segment of member.department.split('/')) {
            path = path ? path + '/' + segment : segment;
            paths.add(path);
        }
    }
    return [...paths].sort(byName.compare);
}

export function filterDirectory(entries, { query, kind, department }) {
    const normalize = value => value.normalize('NFKC').toLowerCase();
    const words = normalize(query).trim().split(/\s+/).filter(Boolean);
    return entries.filter(entry => {
        if (kind && entry.kind !== kind) return false;
        const path = entry.department || '';
        if (department === UNASSIGNED ? !!path : department && path !== department && !path.startsWith(department + '/')) return false;
        if (!words.length) return true;
        const haystack = normalize([entry.display_name, entry.employee_id, entry.id, path, entry.position].join(' '));
        return words.every(word => haystack.includes(word));
    });
}

export function directoryProfile(member, values) {
    const employeeID = member.employee_id_locked ? member.employee_id : values.employeeID.trim();
    if (!member.id) throw new Error('请选择要发布的服务端智能体。');
    const name = values.displayName.trim(), position = values.position.trim();
    if (!name || name.length > 128) throw new Error('请输入不超过 128 个字符的显示名称。');
    if (!member.employee_id_locked && !/^[A-Za-z0-9._-]{1,64}$/.test(employeeID)) {
        throw new Error('员工编号限 1 到 64 位英文字母、数字、点、下划线或短横线。');
    }
    const raw = values.department.trim();
    const segments = raw ? raw.split('/').map(s => s.trim()) : [];
    if (segments.some(s => !s || s.length > 64) || segments.length > 8 || segments.join('/').length > 255) {
        throw new Error('部门路径用 / 分隔，最多 8 层，每层 1 到 64 个字符。');
    }
    if (position.length > 64) throw new Error('岗位名称不能超过 64 个字符。');
    return { kind: member.kind, id: member.id, display_name: name, employee_id: employeeID,
        department: segments.join('/'), position };
}

function node(tag, text, className) {
    const element = document.createElement(tag);
    if (text != null) element.textContent = text;
    if (className) element.className = className;
    return element;
}

function option(label, value) {
    const el = node('option', label);
    el.value = value;
    return el;
}

function identityCell(entry) {
    const digital = entry.kind === 'digital';
    const name = entry.display_name || entry.employee_id;
    const avatar = node('span', digital ? 'AI' : Array.from(name)[0], 'directory-avatar');
    avatar.setAttribute('aria-hidden', 'true');
    const identity = node('div', null, 'directory-identity ' + (digital ? 'is-digital' : 'is-human'));
    const details = node('div');
    const label = node('div', null, 'directory-name');
    label.append(node('span', name, 'cell-main'), node('span', digital ? '数字员工' : '真人员工', 'directory-tag'));
    details.append(label, node('div', (digital ? 'Agent ID ' : '用户 ID ') + entry.id, 'cell-sub'));
    identity.append(avatar, details);
    const cell = node('td');
    cell.append(identity);
    return cell;
}

export function createAdminDirectory({ rpcCall, showToast, confirmModal, isActive }) {
    const ui = {};
    for (const key of ['Publish', 'Query', 'Kind', 'Department', 'Reset', 'Refresh', 'Status', 'Rows', 'Empty',
        'Pager', 'PageInfo', 'Prev', 'Next', 'Editor', 'EditorTitle', 'Scope', 'Form', 'AgentField', 'Agent',
        'MemberRef', 'DisplayName', 'EmployeeID', 'EmployeeHint', 'Path', 'Paths', 'Position', 'Error', 'Cancel', 'Save']) {
        ui[key] = document.getElementById('directory' + key);
    }
    let entries = [], candidates = [], paths = [], page = 0, editing = null, saving = false;
    let refreshTimer, generation = 0, loadError = '';
    function unchanged(member) {
        const latest = entries.find(e => e.kind === member.kind && e.id === member.id);
        return latest && ['employee_id', 'display_name', 'department', 'position'].every(key => latest[key] === member[key]);
    }
    function render() {
        const filters = { query: ui.Query.value, kind: ui.Kind.value, department: ui.Department.value };
        const matches = filterDirectory(entries, filters);
        const pages = Math.max(1, Math.ceil(matches.length / PAGE_SIZE));
        page = Math.min(Math.max(0, page), pages - 1);
        const filtered = !!(filters.query || filters.kind || filters.department);
        ui.Reset.hidden = !filtered;
        const digital = entries.filter(e => e.kind === 'digital').length;
        ui.Status.textContent = loadError || ('真人员工 ' + (entries.length - digital) + ' 人，数字员工 ' + digital + ' 位' +
            (filtered ? '，匹配 ' + matches.length + ' 位' : ''));
        ui.Empty.hidden = !!matches.length || !!loadError;
        ui.Empty.textContent = filtered ? '没有匹配的员工，请更换条件或清除筛选。' : '还没有已启用的员工。';
        ui.Pager.hidden = pages <= 1;
        ui.PageInfo.textContent = '第 ' + (page + 1) + ' / ' + pages + ' 页';
        ui.Prev.disabled = page <= 0;
        ui.Next.disabled = page + 1 >= pages;
        const focused = ui.Rows.contains(document.activeElement) ? document.activeElement.dataset.key : '';
        const visible = matches.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE);
        ui.Rows.replaceChildren(...visible.map(entry => {
            const row = node('tr'), actions = node('div', null, 'row-actions');
            const edit = node('button', '编辑档案', 'row-primary');
            edit.dataset.key = 'edit:' + entry.kind + ':' + entry.id;
            edit.setAttribute('aria-label', '编辑档案 ' + entry.display_name);
            edit.onclick = () => openEditor(entry);
            actions.append(edit);
            if (entry.kind === 'digital') {
                const withdraw = node('button', '撤回发布', 'danger');
                withdraw.dataset.key = 'withdraw:' + entry.id;
                withdraw.setAttribute('aria-label', '撤回发布 ' + entry.display_name);
                withdraw.onclick = () => remove(entry, withdraw);
                actions.append(withdraw);
            }
            const cell = node('td');
            cell.append(actions);
            row.append(identityCell(entry), node('td', entry.employee_id), node('td', entry.department || '未分配'),
                node('td', entry.position || '未设置'), cell);
            return row;
        }));
        if (focused && isActive()) {
            const target = [...ui.Rows.querySelectorAll('button')].find(b => b.dataset.key === focused);
            (target || ui.Query).focus({ preventScroll: true });
        }
    }

    function scheduleRefresh() {
        if (refreshTimer || !isActive()) return;
        refreshTimer = setTimeout(() => { refreshTimer = null; void refresh(); }, 250);
    }

    async function refresh() {
        if (!isActive()) return;
        clearTimeout(refreshTimer); refreshTimer = null;
        const request = ++generation;
        ui.Refresh.disabled = true;
        ui.Rows.setAttribute('aria-busy', 'true');
        try {
            const result = await rpcCall('directory.list', { include_candidates: true });
            if (request !== generation || !isActive()) return;
            if (!Array.isArray(result.entries) || !Array.isArray(result.candidates)) throw new Error('未收到完整通讯录');
            entries = result.entries.slice().sort((a, b) => byName.compare(a.department || '', b.department || '') ||
                byName.compare(a.display_name, b.display_name) || byName.compare(a.employee_id, b.employee_id));
            candidates = result.candidates;
            paths = departmentPaths(entries);
            loadError = '';
            const selected = ui.Department.value;
            ui.Department.replaceChildren(option('全部部门', ''), option('未分配部门', UNASSIGNED),
                ...paths.map(path => option(path, path)));
            ui.Department.value = selected === UNASSIGNED || paths.includes(selected) ? selected : '';
            ui.Publish.disabled = false;
            // An update from another tab may redraw rows, never the form being edited.
            render();
        } catch (error) {
            if (request !== generation || !isActive()) return;
            loadError = '通讯录读取失败' + (entries.length ? '，当前显示上次结果' : '') + '，请刷新重试。';
            ui.Status.textContent = loadError;
            ui.Empty.hidden = true;
            ui.Publish.disabled = true;
        } finally {
            if (request === generation) {
                ui.Rows.removeAttribute('aria-busy');
                ui.Refresh.disabled = false;
            }
        }
    }

    function openEditor(entry) {
        if (!isActive() || saving || ui.Editor.open) return;
        const publishing = !entry;
        const digital = publishing || entry.kind === 'digital';
        if (publishing && !candidates.length) {
            showToast('没有可发布的智能体。请先在智能体管理中确认实例已审批、归属管理员且尚未发布。', 'info', 5500);
            return;
        }
        editing = entry || { kind: 'digital', id: '' };
        ui.Form.reset();
        ui.EditorTitle.textContent = publishing ? '发布数字员工' : digital ? '编辑数字员工' : '编辑员工档案';
        ui.Scope.textContent = digital
            ? '发布后，组织内所有用户都能找到这位数字员工并发起对话。每个人的对话记录相互独立。'
            : '显示名称、员工编号、部门和岗位会展示在通讯录中。修改档案不会更改登录账号。';
        ui.AgentField.hidden = !publishing;
        ui.Agent.disabled = !publishing;
        ui.Agent.required = publishing;
        ui.Agent.replaceChildren(option('选择要发布的智能体', ''),
            ...(publishing ? candidates.map(a => {
                const item = option(a.name + '（' + a.id + '）', a.id);
                item.dataset.name = a.name;
                return item;
            }) : []));
        ui.MemberRef.hidden = publishing;
        ui.MemberRef.textContent = publishing ? '' : (digital ? 'Agent ID ' : '用户 ID ') + entry.id;
        ui.DisplayName.value = entry?.display_name || '';
        ui.EmployeeID.value = entry?.employee_id || '';
        ui.EmployeeID.readOnly = !!entry?.employee_id_locked;
        ui.EmployeeHint.textContent = ui.EmployeeID.readOnly
            ? '工号由统一认证提供，不能在这里更改。'
            : '请使用唯一编号，可包含字母、数字、点、下划线或短横线。';
        ui.Path.value = entry?.department || '';
        ui.Paths.replaceChildren(...paths.map(path => option(path, path)));
        ui.Position.value = entry?.position || '';
        ui.Error.hidden = true;
        ui.Save.textContent = publishing ? '发布到全员通讯录' : '保存';
        ui.Editor.showModal();
        (publishing ? ui.Agent : ui.DisplayName).focus();
    }

    ui.Agent.onchange = () => {
        if (!editing || editing.id) return;
        const previous = ui.DisplayName.dataset.suggested || '';
        const suggested = ui.Agent.selectedIndex > 0 ? ui.Agent.selectedOptions[0].dataset.name : '';
        if (!ui.DisplayName.value.trim() || ui.DisplayName.value === previous) ui.DisplayName.value = suggested || '';
        ui.DisplayName.dataset.suggested = suggested || '';
    };
    ui.Cancel.onclick = () => ui.Editor.close();
    ui.Editor.oncancel = event => { if (saving) event.preventDefault(); };
    ui.Editor.onclose = () => { editing = null; ui.Form.reset(); delete ui.DisplayName.dataset.suggested; };
    ui.Form.onsubmit = async event => {
        event.preventDefault();
        if (!editing || saving) return;
        if (!isActive()) {
            ui.Error.textContent = '连接尚未恢复，请稍后重试。';
            ui.Error.hidden = false;
            return;
        }
        const publishing = !editing.id;
        saving = true;
        ui.Save.disabled = ui.Cancel.disabled = true;
        ui.Error.hidden = true;
        try {
            const member = publishing ? { kind: 'digital', id: ui.Agent.value } : editing;
            const payload = directoryProfile(member, { displayName: ui.DisplayName.value, employeeID: ui.EmployeeID.value,
                department: ui.Path.value, position: ui.Position.value });
            if (publishing && !candidates.some(a => a.id === payload.id)) throw new Error('该智能体已不可发布，请重新选择。');
            if (!publishing && !unchanged(member)) throw new Error('档案已变更或撤回，请保留修改内容，关闭后重新打开。');
            await rpcCall('directory.set', payload);
            ui.Editor.close();
            showToast(publishing ? '数字员工已发布' : '员工档案已保存', 'success');
            await refresh();
        } catch (error) {
            ui.Error.textContent = '保存失败，' + (error.message || error);
            ui.Error.hidden = false;
        } finally {
            saving = false;
            ui.Save.disabled = ui.Cancel.disabled = false;
        }
    };
    async function remove(entry, button) {
        if (!isActive() || button.disabled) return;
        const confirmed = await confirmModal('撤回数字员工', '撤回「' + entry.display_name + '」（' + entry.employee_id +
            '）后，该智能体将从全员通讯录移除，其他员工不能再通过通讯录调用它。原智能体仍保留。', '撤回发布', button);
        if (!confirmed || !isActive()) return;
        if (!unchanged(entry)) { showToast('档案已变更，请核对后重新操作。', 'warning'); return; }
        button.disabled = true;
        try {
            await rpcCall('directory.remove', { kind: 'digital', id: entry.id });
            showToast('已撤回数字员工', 'success');
            await refresh();
        } catch (error) {
            showToast('撤回失败，' + (error.message || error), 'error');
        } finally {
            if (button.isConnected) button.disabled = false;
        }
    }
    ui.Publish.onclick = () => openEditor(null);
    ui.Query.oninput = ui.Kind.onchange = ui.Department.onchange = () => { page = 0; render(); };
    ui.Reset.onclick = () => { page = 0; ui.Query.value = ui.Kind.value = ui.Department.value = ''; render(); ui.Query.focus(); };
    ui.Prev.onclick = () => { page--; render(); };
    ui.Next.onclick = () => { page++; render(); };
    return { refresh, scheduleRefresh };
}
