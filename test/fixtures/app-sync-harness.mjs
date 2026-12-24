// Execute the shipped UI in isolated tabs. No server, browser package or database.
// Source instrumentation only exposes the existing closure and skips page boot;
// session persistence, RPC handlers and reconciliation are always production code.
import fs from 'node:fs/promises';
import vm from 'node:vm';

export const CORE_KEY = 'agent_manage_v1';
export const SESSION_PREFIX = CORE_KEY + ':s:';

class Events {
    listeners = new Map();
    addEventListener(type, callback) {
        if (!this.listeners.has(type)) this.listeners.set(type, new Set());
        this.listeners.get(type).add(callback);
    }
    removeEventListener(type, callback) { this.listeners.get(type)?.delete(callback); }
    dispatchEvent(event) {
        event.target ||= this;
        for (const callback of this.listeners.get(event.type) || []) callback(event);
        return true;
    }
}

class Element extends Events {
    constructor(id = '', ownerDocument = null) {
        super();
        Object.assign(this, { id, value: '', innerHTML: '', textContent: '', hidden: false,
            disabled: false, style: {}, dataset: {}, children: [], scrollHeight: 100,
            scrollTop: 0, clientHeight: 100, isConnected: true, attributes: new Map(), ownerDocument });
        const classes = new Set();
        this.classList = {
            add: (...names) => names.forEach(name => classes.add(name)),
            remove: (...names) => names.forEach(name => classes.delete(name)),
            contains: name => classes.has(name),
            toggle(name, force = !classes.has(name)) {
                if (force) classes.add(name); else classes.delete(name);
                return force;
            }
        };
    }
    append(...children) {
        for (const child of children) {
            if (child.parentElement) child.parentElement.children = child.parentElement.children.filter(item => item !== child);
            child.parentElement = child.parentNode = this;
            child.isConnected = true;
            this.children.push(child);
        }
    }
    appendChild(child) { this.append(child); return child; }
    replaceChildren(...children) { this.children = children; }
    remove() { this.isConnected = false; }
    contains(element) { return this === element || this.children.includes(element); }
    querySelector() { return null; }
    querySelectorAll() { return []; }
    setAttribute(name, value) { this.attributes.set(name, value); }
    getAttribute(name) { return this.attributes.get(name) ?? null; }
    removeAttribute(name) { this.attributes.delete(name); }
    focus() { if (this.ownerDocument) this.ownerDocument.activeElement = this; }
    select() {}
    scrollIntoView() {}
    getBoundingClientRect() { return { top: 0, left: 0, height: 100, width: 100 }; }
    click() { this.dispatchEvent({ type: 'click' }); }
}

export class SharedStorage {
    values = new Map();
    tabs = new Set();
    seed(key, value) { this.values.set(key, typeof value === 'string' ? value : JSON.stringify(value)); }
    forTab(tab) {
        this.tabs.add(tab);
        const change = (key, newValue) => {
            const oldValue = this.values.get(key) ?? null;
            if (newValue === null) this.values.delete(key); else this.values.set(key, newValue);
            if (oldValue === newValue) return;
            for (const other of this.tabs) if (other !== tab) {
                other.storageEvents.push({ type: 'storage', key, oldValue, newValue });
            }
        };
        return {
            get length() { return this.keys().length; },
            keys: () => [...this.values.keys()],
            key: index => [...this.values.keys()][index] ?? null,
            getItem: key => this.values.get(key) ?? null,
            setItem: (key, value) => change(key, String(value)),
            removeItem: key => change(key, null),
            clear: () => { for (const key of [...this.values.keys()]) change(key, null); }
        };
    }
}

const presentation = [
    'renderAgents', 'renderGroups', 'renderSessions', 'renderSessionMenu', 'renderChat',
    'renderChatHeader', 'renderDashboard', 'renderTaskStatus', 'updateInputState',
    'showTyping', 'hideTyping', 'setProgress', 'applySettings', 'applySidebarCollapsed',
    'notifyTaskCompletion', 'scrollToBottom', 'scheduleStreamRender', 'setConnectionStatus'
];

export async function createAppTab({ storage = new SharedStorage(), bindEvents = true } = {}) {
    const tab = { storageEvents: [], requests: [], requestLog: [], sockets: [], renders: [], warnings: [] };
    const window = new Events();
    const document = new Events();
    const elements = new Map();
    Object.assign(document, {
        title: 'Fixture', hidden: false, visibilityState: 'visible', body: new Element('body'),
        documentElement: new Element('html'), activeElement: null,
        getElementById(id) {
            if (!elements.has(id)) elements.set(id, new Element(id, document));
            return elements.get(id);
        },
        createElement: tag => new Element(tag, document),
        querySelector: () => null,
        querySelectorAll: () => [],
        contains: element => !!element?.isConnected
    });
    Object.assign(window, { document, innerWidth: 1200, isSecureContext: false,
        matchMedia: () => Object.assign(new Events(), { matches: false }),
        requestAnimationFrame: callback => callback(0),
        getComputedStyle: () => ({ getPropertyValue: () => '' }), open() {} });
    let now = Date.now(), nextTimer = 1;
    class ClockDate extends Date {
        constructor(...args) { super(...(args.length ? args : [now])); }
        static now() { return now; }
    }
    const timers = new Map();
    const schedule = (callback, delay = 0, repeat = false) => {
        const id = nextTimer++;
        timers.set(id, { callback, due: now + delay, delay, repeat });
        return id;
    };
    const location = { protocol: 'https:', host: 'fixture.invalid', origin: 'https://fixture.invalid',
        search: '', pathname: '/', hash: '', href: 'https://fixture.invalid/', replace() {} };
    class MockWebSocket extends Events {
        static OPEN = 1;
        static CLOSED = 3;
        constructor(url) {
            super(); this.url = url; this.readyState = url === 'fixture' ? 1 : 0; tab.sockets.push(this);
            Object.defineProperty(this, 'onopen', {
                set: handler => { this.openHandler = handler; },
                get: () => this.openHandler && ((...args) => { this.readyState = 1; return this.openHandler(...args); })
            });
        }
        send(raw) {
            const request = JSON.parse(raw);
            tab.requests.push(request);
            tab.requestLog.push(structuredClone(request));
        }
        receive(message) { return this.onmessage?.({ data: JSON.stringify(message) }); }
        close() { this.readyState = 3; return this.onclose?.(); }
    }
    const socket = new MockWebSocket('fixture');
    const globals = {
        window, document, location, navigator: {},
        localStorage: storage.forTab(tab), sessionStorage: new SharedStorage().forTab(tab),
        MutationObserver: class { observe() {} disconnect() {} },
        WebSocket: MockWebSocket,
        URL, URLSearchParams, structuredClone, Blob, AbortController, Date: ClockDate,
        console: { log() {}, error: (...args) => tab.warnings.push(args), warn: (...args) => tab.warnings.push(args) },
        setTimeout: (callback, delay) => schedule(callback, delay),
        setInterval: (callback, delay) => schedule(callback, delay, true),
        clearTimeout: id => timers.delete(id), clearInterval: id => timers.delete(id),
        requestAnimationFrame: callback => schedule(callback, 0), cancelAnimationFrame: id => timers.delete(id),
        queueMicrotask,
        fetch: async () => ({ ok: true, status: 200, json: async () => ({}) }),
        __socket: socket, __renders: tab.renders
    };
    let source = await fs.readFile(new URL('../../static/app.js', import.meta.url), 'utf8');
    const importPattern = /^import\s+\{([\s\S]*?)\}\s+from\s+(['"])(.*?)\2;\s*/gm;
    for (const match of source.matchAll(importPattern)) {
        const module = await import(new URL('../../static/' + match[3].replace(/^\.\//, ''), import.meta.url));
        for (const binding of match[1].split(',')) {
            const [exported, local = exported] = binding.trim().split(/\s+as\s+/);
            if (exported) globals[local] = module[exported];
        }
    }
    source = source.replace(importPattern, '');
    const hook = `
            globalThis.__app = {
                call(name, ...args) { return eval(name)(...args); },
                read(expression) { return eval(expression); },
                run(statement) { return eval(statement); },
                replace(name, replacement) { eval(name + ' = replacement'); },
                get state() { return state; },
                set state(value) { state = value; }
            };
            ws = __socket;
            wsConnected = true;
    `;
    if (!/^\s{12}init\(\);$/m.test(source)) throw Error('app.js boot marker changed; update fixture instrumentation');
    source = source.replace(/^\s{12}init\(\);$/m, hook);
    const context = vm.createContext(globals);
    vm.runInContext(source, context, { filename: 'static/app.js', timeout: 3000 });
    const app = context.__app;
    const realPresentation = new Map();
    for (const name of presentation) {
        try {
            realPresentation.set(name, app.read(name));
            app.replace(name, (...args) => tab.renders.push({ name, args }));
        }
        catch (error) { if (error.name !== 'ReferenceError') throw error; }
    }
    app.replace('confirmModal', async () => true);
    if (bindEvents) app.call('setupEvents');
    Object.assign(tab, {
        app, window, document, storage, elements, context, realPresentation,
        respond(request, result, error) {
            app.call('handleMessage', { jsonrpc: '2.0', id: request.id, ...(error ? { error } : { result }) });
        },
        take(method) {
            const index = tab.requests.findIndex(request => request.method === method);
            if (index < 0) throw Error('No pending ' + method + '; saw ' + tab.requests.map(r => r.method).join(', '));
            return tab.requests.splice(index, 1)[0];
        },
        async settle() { for (let i = 0; i < 12; i++) await Promise.resolve(); },
        async flushStorage() {
            while (tab.storageEvents.length) window.dispatchEvent(tab.storageEvents.shift());
            await tab.settle();
        },
        async advance(milliseconds) {
            const end = now + milliseconds;
            let iterations = 0;
            while (++iterations < 1000) {
                const next = [...timers].filter(([, timer]) => timer.due <= end)
                    .sort((a, b) => a[1].due - b[1].due)[0];
                if (!next) break;
                const [id, timer] = next;
                now = timer.due;
                if (timer.repeat) timer.due += timer.delay; else timers.delete(id);
                timer.callback();
                await tab.settle();
            }
            if (iterations >= 1000) throw Error('Fixture timer loop');
            now = end;
        },
        close() { timers.clear(); storage.tabs.delete(tab); }
    });
    return tab;
}

export function localSession(id = 's1', agentId = 'agent-a') {
    return { id, agentId, title: id, createdAt: Date.now(), updatedAt: Date.now(),
        messages: [], messageCount: 0 };
}

export function seedAccount(storage, sessions = {}) {
    storage.seed(CORE_KEY, { token: 'fixture-token', user: { id: 'alice', name: 'Alice', role: 'user' },
        agents: { 'agent-a': { id: 'agent-a', name: 'Agent', online: true } }, groups: {},
        currentAgentId: 'agent-a', currentSessionId: 's1' });
    for (const [agentId, value] of Object.entries(sessions)) storage.seed(SESSION_PREFIX + agentId, value);
}
