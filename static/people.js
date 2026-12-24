// A directory identity is always keyed by kind and immutable ID. A person's
// login ID and a service agent's registration ID can be the same string.
export function identityBadge(kind) {
    const text = { human: '真人', digital: '数字员工', private: '仅自己', unavailable: '不可用' };
    return Object.hasOwn(text, kind)
        ? '<span class="identity-badge is-' + kind + '">' + text[kind] + '</span>' : '';
}

export function humanInitials(name) {
    const value = String(name || '').trim();
    return /^[a-z]/i.test(value) ? value[0].toUpperCase() : Array.from(value).slice(-2).join('') || '人';
}

export function matchesPerson(entry, query) {
    const norm = value => String(value || '').normalize('NFKC').toLowerCase();
    const haystack = norm([entry.display_name, entry.employee_id, entry.department, entry.position].join(' '));
    return norm(query).trim().split(/\s+/).every(part => haystack.includes(part));
}

export function departmentTree(entries, query = '', kind = 'all') {
    const branch = name => ({ name, children: new Map(), members: [], count: 0 });
    const root = branch('');
    for (const entry of entries) {
        if ((kind !== 'all' && entry.kind !== kind) || !matchesPerson(entry, query)) continue;
        let current = root;
        current.count++;
        for (const part of (entry.department || '未分配部门').split('/')) {
            if (!current.children.has(part)) current.children.set(part, branch(part));
            current = current.children.get(part);
            current.count++;
        }
        current.members.push(entry);
    }
    return root;
}

export function createPeopleDirectory({ rpc, owner, online, onChange, openHuman, openDigital, escapeHtml, escapeAttr, avatar }) {
    let humans = new Map(), digital = new Map(), filter = 'all', loaded = false;
    let epoch = 0, request = null, pending = false, error = '', presence = null;
    let doc;
    const collapsed = new Set();
    const byId = id => doc.getElementById(id);
    const label = entry => entry.display_name || entry.employee_id;
    const detail = entry => [entry.employee_id, entry.position].filter(Boolean).join(' · ');
    function member(entry, me = false) {
        const face = entry.kind === 'human'
            ? '<span class="people-avatar is-human" aria-hidden="true">' + escapeHtml(humanInitials(label(entry))) + '</span>'
            : '<span class="people-bot">' + avatar(entry.id) + '</span>';
        const attrs = ' data-contact="' + escapeAttr(entry.id) + '" data-person-kind="' + entry.kind + '"';
        const onlineState = entry.kind === 'digital' ? '<span class="directory-presence' +
            (entry.online ? ' online' : '') + '">' + (entry.online ? '在线' : '离线') + '</span>' : '';
        return (me ? '<div class="directory-self">' : '<button type="button" class="directory-member"' + attrs + '>') +
            face + '<span class="directory-info"><span class="directory-name"><strong>' + escapeHtml(label(entry)) +
            '</strong>' + (me ? '<span class="identity-badge is-human">我</span>' : identityBadge(entry.kind)) +
            '</span><span class="directory-detail">' + escapeHtml(detail(entry)) + '</span>' +
            (me && entry.department ? '<span class="directory-detail">' + escapeHtml(entry.department) + '</span>' : '') +
            '</span>' + onlineState + (me ? '</div>' : '</button>');
    }
    function render() {
        if (!doc) return;
        const self = humans.get(owner());
        byId('directoryMe').innerHTML = self ? member(self, true) : '';
        const query = byId('directorySearch').value.trim();
        const contacts = [...humans.values()].filter(p => p.id !== owner()).concat([...digital.values()]);
        const root = departmentTree(contacts, query, filter);
        byId('directoryKinds').querySelectorAll('button').forEach(button =>
            button.setAttribute('aria-pressed', String(button.dataset.kind === filter)));
        byId('directoryRefresh').disabled = !!request || !online();
        byId('directoryStatus').textContent = !online() ? '连接后更新通讯录' : error ||
            (!loaded ? '正在读取通讯录…' : root.count ? root.count + ' 位联系人' :
                query || filter !== 'all' ? '没有匹配的联系人' : '暂无其他员工');
        const tree = byId('directoryTree');
        const focused = tree.contains(doc.activeElement) ? doc.activeElement.dataset : null;
        function childrenOf(node, path) {
            return [...node.children.values()].sort((a, b) => a.name.localeCompare(b.name, 'zh')).map(child => {
                const id = path + '/' + child.name;
                return '<details class="directory-branch" data-dept="' + escapeAttr(id) + '"' +
                    (query || !collapsed.has(id) ? ' open' : '') + '><summary data-heading="' + escapeAttr(id) + '">' +
                    escapeHtml(child.name) + ' <span>' + child.count + '</span></summary>' +
                    child.members.map(entry => member(entry)).join('') + childrenOf(child, id) + '</details>';
            }).join('');
        }
        tree.innerHTML = childrenOf(root, '');
        if (focused) [...tree.querySelectorAll('button,summary')].find(n => focused.contact
            ? n.dataset.contact === focused.contact && n.dataset.personKind === focused.personKind
            : focused.heading && n.dataset.heading === focused.heading)?.focus({ preventScroll: true });
    }
    function mount(documentRef) {
        doc = documentRef;
        byId('directorySearch').addEventListener('input', render);
        byId('directoryRefresh').addEventListener('click', sync);
        byId('directoryKinds').addEventListener('click', e => {
            const kind = e.target.closest('button')?.dataset.kind;
            if (['all', 'human', 'digital'].includes(kind)) { filter = kind; render(); }
        });
        byId('directoryTree').addEventListener('toggle', e => {
            const el = e.target;
            if (!el.isConnected || !el.dataset.dept || byId('directorySearch').value.trim()) return;
            if (el.open) collapsed.delete(el.dataset.dept); else collapsed.add(el.dataset.dept);
        }, true);
        byId('directoryTree').addEventListener('click', e => {
            const target = e.target.closest('[data-contact]')?.dataset;
            if (!target) return;
            if (target.personKind === 'human' && humans.has(target.contact)) openHuman(target.contact);
            if (target.personKind === 'digital' && digital.has(target.contact)) openDigital(target.contact);
        });
        render();
    }
    function reset() {
        epoch++; humans.clear(); digital.clear(); loaded = pending = false;
        request = presence = null; filter = 'all'; error = ''; collapsed.clear();
        if (doc) { byId('directorySearch').value = ''; render(); }
    }
    async function sync() {
        if (!online() || !owner()) { render(); return; }
        if (request) { pending = true; return; }
        const current = ++epoch, id = owner();
        request = current; error = ''; render();
        try {
            const result = await rpc('directory.list', {});
            if (current !== epoch || id !== owner() || !online()) return;
            if (!Array.isArray(result.entries)) throw Error('invalid directory');
            const entries = result.entries;
            humans = new Map(entries.filter(e => e.kind === 'human').map(e => [e.id, e]));
            digital = new Map(entries.filter(e => e.kind === 'digital').map(e => [e.id,
                presence ? { ...e, online: presence.has(e.id) } : e]));
            loaded = true;
            onChange(true);
        } catch {
            if (current === epoch && id === owner()) error = '通讯录更新失败，请刷新重试';
        } finally {
            if (current === epoch) {
                request = presence = null; render();
                if (pending) { pending = false; void sync(); }
            }
        }
    }
    function updatePresence(ids) {
        if (!Array.isArray(ids)) return;
        const onlineIDs = new Set(ids);
        if (request) presence = onlineIDs;
        let changed = false;
        for (const entry of digital.values()) {
            const now = onlineIDs.has(entry.id);
            if (now !== entry.online) { entry.online = now; changed = true; }
        }
        if (changed) { onChange(false); render(); }
    }
    return { mount, reset, sync, render, updatePresence, human: id => humans.get(id),
        digital: id => digital.get(id), get digitalEntries() { return digital.values(); },
        get ready() { return loaded; } };
}
