import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import vm from 'node:vm';

// Run the shipped client script with a small DOM, exercising its real rendering,
// click handlers and requests. The only source change exposes the private closure
// and skips automatic polling; it does not replace application functions.
const html = await fs.readFile(new URL('../static/client.html', import.meta.url), 'utf8');
const decode = value => value.replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
const encode = value => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

class Element {
    constructor(tag = 'div', ownerDocument) {
        Object.assign(this, { tagName: tag.toLowerCase(), ownerDocument, children: [], attributes: new Map(),
            style: {}, dataset: {}, listeners: new Map(), value: '', hidden: false, disabled: false, _text: '' });
        this.classList = {
            contains: name => this.className.split(/\s+/).includes(name),
            add: name => { if (!this.classList.contains(name)) this.className += ' ' + name; },
            remove: name => { this.className = this.className.split(/\s+/).filter(item => item !== name).join(' '); },
            toggle: (name, force = !this.classList.contains(name)) => {
                this.classList[force ? 'add' : 'remove'](name); return force;
            }
        };
    }
    get id() { return this.getAttribute('id') || ''; }
    get className() { return this.getAttribute('class') || ''; }
    set className(value) { this.attributes.set('class', value); }
    get isConnected() { return this === this.ownerDocument?.body || !!this.parentElement?.isConnected; }
    setAttribute(name, value) {
        value = String(value); this.attributes.set(name, value);
        if (name.startsWith('data-')) this.dataset[name.slice(5).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase())] = value;
        if (name === 'hidden') this.hidden = true;
        if (name === 'disabled') this.disabled = true;
        if (name === 'value') this.value = value;
        if (name === 'style') value.split(';').forEach(part => {
            const [key, val] = part.split(':'); if (key?.trim()) this.style[key.trim()] = val?.trim();
        });
    }
    getAttribute(name) { return this.attributes.get(name) ?? null; }
    removeAttribute(name) { this.attributes.delete(name); }
    get textContent() { return this._text + this.children.map(child => child.textContent).join(''); }
    set textContent(value) { this._text = String(value); this.children = []; this._html = null; }
    get innerHTML() { return this._html ?? encode(this._text); }
    set innerHTML(value) {
        this._html = value; this._text = ''; this.children = [];
        const stack = [this];
        for (const token of value.match(/<[^>]*>|[^<]+/g) || []) {
            if (token.startsWith('<!--') || token.startsWith('<!')) continue;
            if (token.startsWith('</')) { if (stack.length > 1) stack.pop(); continue; }
            if (!token.startsWith('<')) { stack.at(-1)._text += decode(token); continue; }
            const match = /^<([\w-]+)([\s\S]*?)\/?\s*>$/.exec(token);
            if (!match) continue;
            const element = new Element(match[1], this.ownerDocument);
            for (const attr of match[2].matchAll(/([\w-]+)(?:="([^"]*)"|='([^']*)'|=([^\s>]+))?/g)) {
                element.setAttribute(attr[1], decode(attr[2] ?? attr[3] ?? attr[4] ?? ''));
            }
            stack.at(-1).appendChild(element);
            if (!['input', 'img', 'br', 'meta', 'link', 'hr'].includes(element.tagName)) stack.push(element);
        }
    }
    appendChild(element) { element.parentElement = this; this.children.push(element); return element; }
    remove() { if (this.parentElement) this.parentElement.children = this.parentElement.children.filter(item => item !== this); }
    contains(element) { return element === this || this.children.some(child => child.contains(element)); }
    matches(selector) {
        selector = selector.trim().split(/\s+(?![^\[]*\])/).at(-1);
        const tag = /^[\w-]+/.exec(selector)?.[0];
        if (tag && this.tagName !== tag) return false;
        for (const name of selector.matchAll(/\.([\w-]+)/g)) if (!this.classList.contains(name[1])) return false;
        for (const attr of selector.matchAll(/\[([\w-]+)(?:="?([^\]"]*)"?)?\]/g)) {
            if (this.getAttribute(attr[1]) === null || (attr[2] !== undefined && this.getAttribute(attr[1]) !== attr[2])) return false;
        }
        return true;
    }
    querySelectorAll(selector) {
        return this.children.flatMap(child => [...(child.matches(selector) ? [child] : []), ...child.querySelectorAll(selector)]);
    }
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
    closest(selector) { return this.matches(selector) ? this : this.parentElement?.closest(selector) || null; }
    addEventListener(type, listener) {
        if (!this.listeners.has(type)) this.listeners.set(type, []);
        this.listeners.get(type).push(listener);
    }
    async dispatch(type) {
        const event = { type, target: this };
        for (const listener of this.listeners.get(type) || []) await listener(event);
        return this['on' + type]?.(event);
    }
    click() { if (!this.disabled) return this.dispatch('click'); }
    focus() { this.ownerDocument.activeElement = this; }
}

async function createClient({ desktop = false } = {}) {
    const document = { hidden: false, addEventListener() {} };
    document.body = new Element('body', document);
    document.body.innerHTML = html.replace(/<style>[\s\S]*?<\/style>|<script>[\s\S]*?<\/script>/g, '');
    document.body.querySelectorAll('select').forEach(select => { select.value = select.children[0]?.getAttribute('value') || ''; });
    document.getElementById = id => document.body.querySelectorAll('[id]').find(element => element.id === id) || null;
    document.querySelectorAll = selector => document.body.querySelectorAll(selector);
    document.querySelector = selector => document.body.querySelector(selector);
    document.createElement = tag => new Element(tag, document);
    const client = { document, requests: [], opens: [], diagnostics: 0,
        state: { configured: false, connected: false, pairing: { status: 'idle' }, agents: [], products_dir: '/tmp/products' },
        products: [], activities: [], activityWarning: undefined, failures: new Map() };
    const request = async (path, opts = {}) => {
        client.requests.push({ path, method: opts.method || 'GET', body: opts.body });
        if (client.failures.has(path)) throw Error(client.failures.get(path));
        if (path === '/api/state') return structuredClone(client.state);
        if (path === '/api/product-catalog') return { products: structuredClone(client.products) };
        if (path === '/api/activities') return { activities: structuredClone(client.activities), warning: client.activityWarning };
        if (path === '/api/brands') return { brands: [] };
        return {};
    };
    const window = { addEventListener() {}, open: url => client.opens.push(url) };
    if (desktop) window.ywmDesktop = {
        request, openExternal: url => client.opens.push(url),
        diagnostics: async () => { client.diagnostics++; return true; },
        settings: async () => ({ supportsAutoStart: true, trayAvailable: true, version: 'test' })
    };
    const context = vm.createContext({ document, window, URL, console, AbortSignal, queueMicrotask,
        MutationObserver: class { observe() {} }, setInterval() {}, setTimeout() {},
        fetch: async (path, opts) => { const body = await request(path, opts); return { ok: true, json: async () => body }; } });
    let source = /<script>([\s\S]*?)<\/script>/.exec(html)[1];
    const boot = /            loadState\(\);\n            setInterval/;
    assert.match(source, boot, 'the shipped boot marker must remain instrumentable');
    source = source.replace(boot, `            globalThis.clientApp = {
                call(name, ...args) { return eval(name)(...args); },
                run(statement) { return eval(statement); },
                read(expression) { return eval(expression); }
            };
            setInterval`);
    vm.runInContext(source, context, { filename: 'static/client.html', timeout: 3000 });
    client.app = context.clientApp;
    client.el = id => document.getElementById(id);
    client.settle = async () => { for (let i = 0; i < 15; i++) await Promise.resolve(); };
    client.load = async state => {
        Object.assign(client.state, state);
        await client.app.call('loadState', true); await client.settle();
    };
    return client;
}

const agent = (id, state = 'running', brand = 'brand-a') => ({ agent_id: id, brand_id: brand, name: id,
    state, conn_type: 'http', launch_cmd: 'https://service.example.com', error: state === 'failed' ? '服务不可达' : null });
const product = (extra = {}) => ({ brand: 'knowledge', brand_id: 'brand-a', name: '知识检索', kind: 'http',
    installed_version: '1.0.0', remote_version: '2.0.0', platform_verified: true, ...extra });

test('pairing validation and API errors are visible and identify missing fields', async () => {
    const client = await createClient(); await client.load({ configured: false });
    await client.el('pairBtn').click();
    assert.equal(client.el('pairError').style.display, 'block', 'override the stylesheet display:none');
    assert.match(client.el('pairError').textContent, /组织地址和配对码/);
    assert.equal(client.el('pairGateway').getAttribute('aria-invalid'), 'true');
    assert.match(client.el('pairCode').getAttribute('aria-describedby'), /pairError/);
    assert.equal(client.document.activeElement.id, 'pairGateway');
    client.el('pairGateway').value = 'https://org.example.com/team';
    await client.el('pairGateway').dispatch('input');
    assert.equal(client.el('pairError').textContent, '请填写配对码');
    client.el('pairCode').value = 'expired'; await client.el('pairCode').dispatch('input');
    client.failures.set('/api/pair', '配对码已过期');
    await client.el('pairBtn').click();
    assert.equal(client.el('pairGateway').getAttribute('aria-invalid'), null);
    assert.equal(client.el('pairError').style.display, 'block');
    assert.match(client.el('pairError').textContent, /配对码已过期/);
    await client.app.call('loadState', true);
    assert.match(client.el('pairError').textContent, /配对码已过期/, 'polling keeps the actionable error');
});

test('pairing rejects malformed or credential-bearing URLs before POST and preserves valid ports and prefixes', async () => {
    const client = await createClient(); await client.load({ configured: false });
    client.el('pairCode').value = 'code';
    for (const address of ['agentmatrix', 'ftp://org.example.com', 'https://name:password@org.example.com']) {
        client.el('pairGateway').value = address;
        await client.el('pairBtn').click();
        assert.equal(client.el('pairError').style.display, 'block');
        assert.equal(client.el('pairGateway').getAttribute('aria-invalid'), 'true');
        assert.match(client.el('pairGateway').getAttribute('aria-describedby'), /pairError/);
        assert.equal(client.requests.some(item => item.method === 'POST'), false, address + ' must not reach the pairing API');
    }
    for (const scheme of ['http', 'https', 'ws', 'wss']) {
        const address = scheme + '://org.example.com:8443/team/prefix/';
        client.el('pairGateway').value = address;
        await client.el('pairBtn').click();
        const request = client.requests.filter(item => item.path === '/api/pair').at(-1);
        assert.equal(JSON.parse(request.body).gateway, address, 'validation must preserve the backend-supported address');
        assert.equal(client.el('pairGateway').getAttribute('aria-invalid'), null);
    }
    assert.equal(client.requests.filter(item => item.path === '/api/pair').length, 4);
});

test('pairing UI distinguishes resumable and live requests and checks status without resubmitting a code', async () => {
    const client = await createClient({ desktop: true });
    await client.load({ configured: false, gateway_base: 'https://org.example.com/team', connector_id: 'terminal-12' });
    client.el('pairCode').value = 'one-time';
    await client.load({ pairing: { status: 'pending', request_id: 'req-01', expires_at: Date.now() + 3600000, retry_at: Date.now() + 3000 } });
    assert.match(client.el('pairStage').textContent, /可以关闭客户端/);
    assert.match(client.el('pairStage').textContent, /req-01/);
    assert.equal(client.el('pairCode').value, '');
    assert.equal(client.el('pairGateway').value, 'https://org.example.com/team');
    assert.equal(client.el('pairName').value, 'terminal-12');
    assert.equal(client.el('pairBtn').disabled, true);
    assert.equal(client.el('retryPairBtn').hidden, false);
    await client.el('retryPairBtn').click();
    const posted = client.requests.filter(item => item.method === 'POST');
    assert.equal(posted.length, 1);
    assert.deepEqual(JSON.parse(posted[0].body), { resume: true });
    await client.load({ pairing: { status: 'pending' } });
    assert.equal(client.el('retryPairBtn').hidden, true);
    assert.match(client.el('pairStage').textContent, /保持客户端运行/);
    await client.load({ pairing: { status: 'failed', error: '已被拒绝，请重新申请' } });
    assert.match(client.el('pairStage').textContent, /重新申请/);
    assert.equal(client.el('pairCode').disabled, false);
    assert.equal(client.el('pairBtn').disabled, false);
});

test('failed agent offers contextual repair, starting agents cannot be retried, and chat links preserve prefixes', async () => {
    const client = await createClient();
    await client.load({ configured: true, connected: true, gateway_base: 'https://org.example.com:8443/team',
        agents: [agent('broken', 'failed'), agent('starting', 'starting'), agent('worker &/2')] });
    const broken = client.el('agentRows').querySelector('[data-item="broken"]');
    assert.equal(broken.querySelector('[data-act="retry"]').classList.contains('btn-primary'), true);
    const edit = broken.querySelector('[data-act="edit"]');
    assert.equal(edit.textContent, '修改服务地址'); await edit.click();
    assert.equal(client.el('commandTitle').textContent, '修改服务地址');
    assert.equal(client.el('cmdInput').value, 'https://service.example.com');
    assert.equal(client.el('agentRows').querySelector('[data-item="starting"]').querySelector('[data-act="retry"]'), null);
    await client.el('agentRows').querySelector('[data-item="worker &/2"]').querySelector('[data-act="chat"]').click();
    const link = new URL(client.opens[0]);
    assert.equal(link.pathname, '/team/'); assert.equal(link.port, '8443');
    assert.equal(link.searchParams.get('agent'), 'worker &/2');
});

test('product cards have one primary action and keep upgrades secondary to enablement', async () => {
    const client = await createClient(); client.products = [product(), product({ brand: 'incompatible', installed_version: null, remote_version: null, incompatible: true })];
    await client.load({ configured: true, connected: true });
    const tile = client.el('productRows').querySelector('[data-item="knowledge"]');
    assert.match(tile.textContent, /已安装 · 未启用/); assert.match(tile.textContent, /组织提供版本 2.0.0/);
    assert.equal(tile.querySelectorAll('.btn-primary').length, 1);
    assert.equal(tile.querySelector('.btn-primary').textContent, '启用智能体');
    assert.equal(tile.querySelector('details').querySelector('[data-act="install"]').textContent, '升级到 2.0.0');
    const incompatible = client.el('productRows').querySelector('[data-item="incompatible"]');
    assert.match(incompatible.textContent, /不兼容本机/);
    assert.doesNotMatch(incompatible.textContent, /未安装/);
    assert.equal(incompatible.querySelectorAll('.chip.amber').length, 1, 'show one compatibility status chip');
    assert.equal(incompatible.querySelectorAll('button').length, 0);
});

test('an older organization prerelease is described neutrally and does not offer a downgrade', async () => {
    const client = await createClient(); client.products = [product({ installed_version: '1.2.0', remote_version: '1.2.0-rc.1' })];
    await client.load({ configured: true, connected: true });
    const tile = client.el('productRows').querySelector('[data-item="knowledge"]');
    assert.match(tile.textContent, /组织提供版本 1.2.0-rc.1/);
    assert.doesNotMatch(tile.textContent, /最新版本/);
    assert.equal(tile.querySelector('[data-act="install"]'), null);
});

test('reviewing an organization default does not create a local override, while edits and clearing do', async () => {
    const client = await createClient();
    const orgAgent = { ...agent('one', 'failed'), launch_cmd_source: 'brand' };
    await client.load({ configured: true, connected: true, agents: [orgAgent] });
    client.app.call('openCmdForm', 'one', '');
    assert.equal(client.el('cmdLabel').textContent, '服务地址');
    assert.match(client.el('cmdScopeHint').textContent, /组织提供的服务地址/);
    assert.match(client.el('cmdScopeHint').textContent, /继续跟随组织更新/);
    assert.equal(client.el('cmdInput').value, orgAgent.launch_cmd);
    await client.el('cmdOk').click();
    assert.equal(client.requests.some(item => item.method === 'PUT'), false, 'unchanged effective default must remain inherited');
    client.app.call('openCmdForm', 'one', '');
    client.el('cmdInput').value = 'https://local-service.example.com';
    await client.el('cmdOk').click();
    let writes = client.requests.filter(item => item.method === 'PUT');
    assert.equal(writes.length, 1);
    assert.equal(JSON.parse(writes[0].body).launch_cmd, 'https://local-service.example.com');
    await client.load({ agents: [{ ...orgAgent, launch_cmd_source: 'override', launch_cmd: 'https://local-service.example.com' }] });
    client.app.call('openCmdForm', 'one', 'https://local-service.example.com');
    assert.match(client.el('cmdScopeHint').textContent, /本机服务地址覆盖/);
    client.el('cmdInput').value = '';
    await client.el('cmdOk').click();
    writes = client.requests.filter(item => item.method === 'PUT');
    assert.equal(writes.length, 2);
    assert.equal(JSON.parse(writes[1].body).launch_cmd, '', 'empty value clears the existing local override');
});

test('multi-instance products require choosing an agent and the brand filter is visible and removable', async () => {
    const client = await createClient(); client.products = [product({ has_instance: true })];
    await client.load({ configured: true, connected: true, gateway_base: 'https://org.example.com/team',
        agents: [agent('one'), agent('two'), agent('other', 'running', 'brand-b')] });
    const tile = client.el('productRows').querySelector('[data-item="knowledge"]');
    assert.equal(tile.querySelector('[data-act="chat"]'), null);
    await tile.querySelector('[data-act="agents"]').click();
    assert.equal(client.opens.length, 0); assert.equal(client.app.read('activePage'), 'agents');
    assert.equal(client.el('agentBrandContext').hidden, false);
    assert.match(client.el('agentBrandLabel').textContent, /知识检索/);
    assert.equal(client.el('agentRows').querySelectorAll('article').length, 2);
    await client.el('clearAgentBrand').click();
    assert.equal(client.el('agentBrandContext').hidden, true);
    assert.equal(client.el('agentRows').querySelectorAll('article').length, 3);
});

test('single-instance product chat opens that exact agent', async () => {
    const client = await createClient(); client.products = [product({ has_instance: true })];
    await client.load({ configured: true, connected: true, gateway_base: 'https://org.example.com/team/', agents: [agent('one')] });
    await client.el('productRows').querySelector('[data-act="chat"]').click();
    assert.equal(new URL(client.opens[0]).searchParams.get('agent'), 'one');
});

test('legacy failed activities offer navigation without replaying writes', async () => {
    const client = await createClient(); await client.load({});
    client.activities = [{ id: 'pair', title: '连接组织', status: 'failed', stage: '接入失败', updated_at: Date.now() },
        { id: 'install', title: '启用智能体', status: 'failed', stage: '操作失败', error: '网络不可达', updated_at: Date.now() }];
    await client.app.call('loadActivities');
    assert.doesNotMatch(client.el('activityList').textContent, /回滚|立即重试/);
    await client.el('activityList').querySelector('[data-item="pair"]').querySelector('button').click();
    assert.equal(client.app.read('activePage'), 'overview');
    await client.el('activityList').querySelector('[data-item="install"]').querySelector('[data-act="catalog"]').click();
    await client.settle(); assert.equal(client.app.read('activePage'), 'catalog');
    assert.equal(client.requests.some(item => item.method !== 'GET'), false);
});

test('connection recovery honestly checks status and reuses diagnostics without resetting credentials', async () => {
    const client = await createClient({ desktop: true });
    await client.load({ configured: true, connected: false, gateway_base: 'https://org.example.com/team' });
    assert.match(client.el('stateCard').textContent, /自动重连/); assert.match(client.el('stateCard').textContent, /代理/);
    await client.el('stateCard').querySelector('[data-recovery="check"]').click();
    await client.el('stateCard').querySelector('[data-recovery="diagnostics"]').click();
    assert.equal(client.diagnostics, 1);
    await client.el('stateCard').querySelector('[data-recovery="settings"]').click();
    assert.equal(client.app.read('activePage'), 'settings');
    assert.equal(client.requests.some(item => item.method !== 'GET'), false);
    const browser = await createClient(); await browser.load({ configured: true, connected: false });
    assert.equal(browser.el('stateCard').querySelector('[data-recovery="diagnostics"]'), null);
});

test('activity persistence warning remains alongside in-memory history and clears after recovery', async () => {
    const client = await createClient();
    client.activities = [{ id: 'memory-only', title: '启用智能体', status: 'done', stage: '操作完成', updated_at: Date.now() }];
    client.activityWarning = '活动记录暂时无法写入磁盘，重启后可能丢失；请检查磁盘空间和目录权限';
    await client.app.call('loadActivities');
    assert.equal(client.el('activityWarning').style.display, 'block');
    assert.equal(client.el('activityWarning').textContent, client.activityWarning);
    assert.match(client.el('activityList').textContent, /启用智能体/);
    await client.app.call('loadActivities');
    assert.equal(client.el('activityWarning').style.display, 'block', 'polling must keep the active warning');
    client.activityWarning = undefined;
    await client.app.call('loadActivities');
    assert.equal(client.el('activityWarning').textContent, '');
    assert.equal(client.el('activityWarning').style.display, 'none');
    assert.match(client.el('activityList').textContent, /启用智能体/);
});

test('failed removal remains visible through the next successful state poll', async () => {
    const client = await createClient(); await client.load({ configured: true, connected: true, agents: [agent('one')] });
    client.failures.set('/api/agents/one', '组织连接已断开');
    const removal = client.app.call('removeAgent', 'one', '智能体一');
    await client.el('modalOk').click(); await removal;
    await client.app.call('loadState', true);
    assert.equal(client.el('agentsError').style.display, 'block');
    assert.match(client.el('agentsError').textContent, /组织连接已断开/);
});
