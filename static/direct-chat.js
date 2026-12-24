// Human-to-human conversations are isolated from agent sessions, RPCs and drafts.
// Notifications only invalidate the list. Fetch the open transcript incrementally.
const HISTORY_PAGE = 50;

function initials(name) {
    const trimmed = name.trim();
    return /^[a-z]/i.test(trimmed) ? trimmed[0].toUpperCase() : Array.from(trimmed).slice(-2).join('') || '人';
}

function later(id, other) {
    // IDs are decimal strings. Coercing these BIGINT cursors to Number loses precision.
    return !!id && (!other || id.length > other.length || (id.length === other.length && id > other));
}

function newMessageID() {
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    return Array.from(bytes, n => n.toString(16).padStart(2, '0')).join('');
}

export function createDirectChat({ rpc, currentUser, person, online, onList, onOpen, onExit, onMenu, sendWith }) {
    let doc, el, account = null, thread = null;
    const valid = state => !!state && state === account && state.owner === currentUser()?.id;
    const active = chat => !!chat && chat === thread && valid(chat.account);
    const key = owner => 'ywm-direct-drafts:@' + encodeURIComponent(owner);
    const label = id => person(id)?.display_name || (id === currentUser()?.id ? currentUser()?.name : '') || id;

    // Only unsent drafts are cached in this tab. Never persist transcripts or
    // contact lists in browser storage, or inherit them after an account switch.
    function saveDrafts(state) {
        if (!valid(state)) return;
        try {
            const rows = [...state.drafts].filter(([, d]) => d.text).map(([peer, d]) => [peer, d.text, d.id]);
            const storage = doc?.defaultView?.sessionStorage;
            if (rows.length) storage?.setItem(key(state.owner), JSON.stringify(rows));
            else storage?.removeItem(key(state.owner));
        } catch { /* Private mode can disable session storage. In-memory drafts still work. */ }
    }

    function ensureAccount() {
        const owner = currentUser()?.id;
        if (account && account.owner !== owner) reset();
        if (!owner) return null;
        if (!account) {
            account = { owner, drafts: new Map(), list: [], unread: 0, pending: null, again: false, timer: null,
                listError: false, directoryReady: false };
            try {
                const rows = JSON.parse(doc?.defaultView?.sessionStorage?.getItem(key(owner)) || '[]');
                for (const [peer, text, id] of rows) {
                    if (typeof peer === 'string' && typeof text === 'string' && text.length <= 4000) {
                        account.drafts.set(peer, { text, id: typeof id === 'string' ? id : '' });
                    }
                }
            } catch { /* Ignore unusable tab storage. */ }
        }
        return account;
    }

    function mount(documentRef = typeof document === 'undefined' ? null : document) {
        if (el || !documentRef) return;
        doc = documentRef;
        const pane = doc.getElementById('directPane');
        if (!pane) return;
        pane.hidden = true;
        pane.setAttribute('aria-label', '同事私聊');
        // This is a constant template. All user-provided names and messages
        // below use textContent, including input that happens to be HTML.
        pane.innerHTML = `
            <header class="dm-header">
                <button class="icon-btn dm-menu" type="button" id="dmMenu" aria-label="打开消息列表" title="打开消息列表">
                    <svg aria-hidden="true" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><path d="M3 5h14M3 10h14M3 15h14"/></svg>
                </button>
                <button class="icon-btn" type="button" id="dmBack" aria-label="返回上一页" title="返回上一页">
                    <svg aria-hidden="true" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><path d="m9 4-6 6 6 6M3 10h14"/></svg>
                </button>
                <span class="people-avatar is-human" id="dmAvatar" aria-hidden="true"></span>
                <div class="dm-identity">
                    <div class="dm-title"><h2 id="dmName"></h2><span class="identity-badge is-human">真人</span></div>
                    <div class="dm-profile" id="dmProfile"></div>
                </div>
            </header>
            <div class="dm-notice" id="dmNotice" role="status" hidden>
                <span id="dmNoticeText"></span><button type="button" id="dmRetry" hidden>重试同步</button>
            </div>
            <div class="dm-scroll" id="dmScroll" tabindex="0" aria-label="私聊记录">
                <div class="dm-transcript">
                    <button type="button" id="dmOlder" class="dm-older" hidden>查看更早消息</button>
                    <p id="dmEmpty" class="dm-empty" role="status"></p>
                    <div id="dmMessages" role="log" aria-label="私聊消息" aria-live="polite" aria-relevant="additions"></div>
                </div>
            </div>
            <div class="dm-composer">
                <button class="dm-latest" type="button" id="dmLatest" hidden>查看新消息 ↓</button>
                <div class="dm-write">
                    <div class="dm-send-error" id="dmSendError" role="alert" hidden></div>
                    <div class="dm-box">
                        <textarea id="dmInput" rows="2" maxlength="4000" aria-label="私聊内容" placeholder="输入消息…" autocomplete="off"></textarea>
                        <button type="button" class="btn btn-primary" id="dmSend" disabled>发送</button>
                    </div>
                    <div class="dm-caption"><span id="dmShortcut"></span><span id="dmLength"></span></div>
                </div>
            </div>`;
        el = { pane };
        for (const name of ['Menu', 'Back', 'Avatar', 'Name', 'Profile', 'Notice', 'NoticeText', 'Retry', 'Scroll',
            'Older', 'Empty', 'Messages', 'Latest', 'SendError', 'Input', 'Send', 'Shortcut', 'Length']) {
            el[name] = doc.getElementById('dm' + name);
        }
        el.Back.addEventListener('click', close);
        el.Menu.addEventListener('click', () => onMenu());
        el.Older.addEventListener('click', () => void older(thread));
        el.Retry.addEventListener('click', () => void sync());
        el.Scroll.addEventListener('scroll', () => {
            if (atBottom()) { el.Latest.hidden = true; void markRead(thread); }
        });
        el.Latest.addEventListener('click', () => { scrollEnd(); void markRead(thread); });
        doc.addEventListener('visibilitychange', () => {
            if (!doc.hidden && thread) { void sync(); void markRead(thread); }
        });
        el.Input.addEventListener('input', () => {
            if (!active(thread) || thread.draft.sending) return;
            Object.assign(thread.draft, { text: el.Input.value, id: '', error: '' });
            saveDrafts(account);
            renderComposer();
        });
        el.Input.addEventListener('keydown', e => {
            if (e.isComposing || e.keyCode === 229 || e.key !== 'Enter' || e.shiftKey) return;
            if (sendWith() === 'cmd-enter' && !e.metaKey && !e.ctrlKey) return;
            e.preventDefault();
            void send();
        });
        el.Send.addEventListener('click', () => void send());
    }

    function atBottom() {
        return el.Scroll.scrollHeight - el.Scroll.clientHeight - el.Scroll.scrollTop < 32;
    }
    function scrollEnd() {
        el.Scroll.scrollTop = el.Scroll.scrollHeight;
        el.Latest.hidden = true;
    }
    function renderComposer() {
        if (!active(thread)) return;
        const draft = thread.draft;
        el.Input.disabled = thread.unavailable;
        el.Input.readOnly = !!draft.sending;
        el.Send.disabled = thread.unavailable || !online() || !draft.text.trim() || !!draft.sending;
        el.Send.textContent = draft.sending ? '发送中…' : draft.error ? '重新发送' : '发送';
        el.SendError.hidden = !draft.error;
        el.SendError.textContent = draft.error || '';
        el.Shortcut.textContent = sendWith() === 'cmd-enter' ? 'Ctrl / ⌘ + Enter 发送' : 'Enter 发送，Shift + Enter 换行';
        el.Length.textContent = draft.text.length >= 3500 ? draft.text.length + ' / 4000' : '';
        el.Input.style.height = 'auto';
        el.Input.style.height = Math.min(168, Math.max(52, el.Input.scrollHeight)) + 'px';
    }
    function renderHeader() {
        const peer = person(thread.peer);
        const name = peer?.display_name || '同事';
        thread.names = JSON.stringify([label(thread.peer), label(thread.account.owner)]);
        el.Avatar.textContent = initials(name);
        el.Name.textContent = name;
        el.Profile.textContent = [peer?.department, peer?.position, peer?.employee_id && '工号 ' + peer.employee_id].filter(Boolean).join(' · ') || '一对一私聊';
        el.Profile.title = el.Profile.textContent;
    }
    function renderStatus() {
        if (!active(thread)) return;
        let warning = '';
        if (thread.unavailable) warning = '该同事已不在通讯录中，无法继续私聊。';
        else if (!online()) warning = '连接已断开，重连后可继续发送。';
        else if (thread.error) warning = thread.error;
        else if (account.listError) warning = '暂时无法更新私聊列表。';
        el.Notice.hidden = !warning;
        el.NoticeText.textContent = warning;
        el.Retry.hidden = !warning || thread.unavailable || !online();
        el.Empty.hidden = !!thread.rows.length || !!warning;
        el.Empty.textContent = !thread.loaded ? '正在读取私聊记录…' : '还没有消息，发送第一条消息开始对话。';
        el.Older.hidden = !thread.more;
        el.Older.disabled = !!thread.older || !online();
        el.Older.textContent = thread.older ? '正在加载…' : '查看更早消息';
        renderComposer();
    }

    function node(tag, cls, text) {
        const element = doc.createElement(tag);
        element.className = cls;
        if (text !== undefined) element.textContent = text;
        return element;
    }
    function messageNode(message) {
        const self = message.sender_id === account.owner;
        const name = label(message.sender_id);
        const row = node('article', 'dm-line' + (self ? ' is-mine' : ''));
        row.dataset.messageId = message.id;
        const avatar = node('span', 'people-avatar is-human', initials(name));
        avatar.setAttribute('aria-hidden', 'true');
        const box = node('div', 'dm-message');
        const meta = node('div', 'dm-meta');
        const date = new Date(message.created_at);
        const time = node('time', '', date.toLocaleString('zh-CN', { month: 'numeric', day: 'numeric',
            hour: '2-digit', minute: '2-digit', hour12: false, ...(date.getFullYear() !== new Date().getFullYear() ? { year: 'numeric' } : {}) }));
        time.title = date.toLocaleString('zh-CN');
        meta.append(node('strong', '', self ? '我' : name), time);
        box.append(meta, node('div', 'dm-bubble', message.text));
        row.append(avatar, box);
        return row;
    }

    function deny(chat) {
        chat.unavailable = true;
        chat.rows = [];
        chat.more = false;
        chat.account.drafts.delete(chat.peer);
        chat.draft = { text: '' };
        saveDrafts(chat.account);
        el.Input.value = '';
        el.Messages.replaceChildren();
        el.Latest.hidden = true;
        renderStatus();
    }

    async function markRead(chat) {
        if (!active(chat) || !online() || chat.unavailable || !chat.loaded || chat.reading ||
            el.pane.hidden || doc.hidden || !atBottom()) return;
        const last = chat.rows.at(-1)?.id;
        if (!later(last, chat.read)) return;
        // Avoid a write on an empty thread or one containing only my own messages.
        if (!chat.rows.some(m => m.sender_id === chat.peer && later(m.id, chat.read)) &&
            !account.list.some(row => row.peer_id === chat.peer && row.unread_count)) return;
        chat.reading = true;
        try {
            const res = await rpc('direct.read', { peer_id: chat.peer, through_id: last });
            if (!active(chat)) return;
            chat.read = last;
            const item = account.list.find(c => c.peer_id === chat.peer);
            if (item && !later(item.last_message_id, last)) {
                account.unread += res.unread_count - item.unread_count;
                item.unread_count = res.unread_count;
                onList();
            }
        } catch (error) {
            if (!active(chat)) return;
            if (error?.code === -32004) deny(chat);
            else { chat.error = '未能同步已读状态。'; renderStatus(); }
        } finally {
            chat.reading = false;
            if (active(chat) && chat.read === last && later(chat.rows.at(-1)?.id, last)) void markRead(chat);
        }
    }

    async function older(chat) {
        if (!active(chat) || chat.unavailable || !online() || !chat.more || chat.older) return;
        chat.older = true;
        renderStatus();
        try {
            const page = await rpc('direct.history', { peer_id: chat.peer, before_id: chat.rows[0].id, limit: HISTORY_PAGE });
            if (!active(chat) || chat.unavailable) return;
            const height = el.Scroll.scrollHeight;
            chat.rows.unshift(...page.messages);
            chat.more = page.has_more;
            chat.error = '';
            el.Messages.prepend(...page.messages.map(messageNode));
            renderStatus();
            el.Scroll.scrollTop += el.Scroll.scrollHeight - height;
        } catch (error) {
            if (!active(chat)) return;
            if (error?.code === -32004) deny(chat);
            else chat.error = '更早消息加载失败，请再次点击“查看更早消息”。';
        } finally {
            chat.older = false;
            if (active(chat)) renderStatus();
        }
    }

    async function refresh(chat) {
        if (!active(chat) || chat.unavailable || !online()) return;
        if (chat.refreshing) { chat.again = true; return; }
        chat.refreshing = true;
        try {
            do {
                chat.again = false;
                const after = chat.rows.at(-1)?.id;
                const page = await rpc('direct.history', { peer_id: chat.peer, limit: HISTORY_PAGE, ...(after ? { after_id: after } : {}) });
                if (!active(chat) || chat.unavailable) return;
                const follow = !chat.loaded || atBottom() || chat.follow;
                const rows = page.messages.filter(m => later(m.id, after));
                if (!after) chat.more = page.has_more;
                else if (page.has_more && rows.length) chat.again = true;
                chat.rows.push(...rows);
                chat.loaded = true;
                chat.error = '';
                // If the server committed a timed-out send, its durable id is a
                // safe acknowledgement. Never clear a subsequently edited draft.
                const d = chat.draft;
                if (d.id && rows.some(m => m.sender_id === account.owner && m.client_message_id === d.id && m.text === d.text)) {
                    Object.assign(d, { text: '', id: '', error: '', sending: false });
                    el.Input.value = '';
                    saveDrafts(account);
                }
                el.Messages.append(...rows.map(messageNode));
                renderStatus();
                if (follow) scrollEnd();
                else if (rows.length) el.Latest.hidden = false;
                chat.follow = false;
            } while (chat.again && online());
            void markRead(chat);
        } catch (error) {
            if (!active(chat)) return;
            if (error?.code === -32004) deny(chat);
            else { chat.error = '私聊记录暂时无法更新。'; renderStatus(); }
        } finally { chat.refreshing = false; }
    }

    async function send() {
        const chat = thread;
        if (!active(chat) || chat.unavailable || !online()) return;
        const d = chat.draft;
        if (d.sending || !d.text.trim()) return;
        const id = d.id ||= newMessageID();
        d.error = ''; d.sending = true;
        saveDrafts(account);
        renderComposer();
        try {
            await rpc('direct.send', { peer_id: chat.peer, text: d.text, client_message_id: id });
            if (!valid(chat.account)) return;
            if (d.id === id) {
                Object.assign(d, { text: '', id: '', error: '', sending: false });
                saveDrafts(account);
                if (thread?.draft === d) el.Input.value = '';
            }
            if (thread?.draft === d) {
                thread.follow = true;
                void refresh(thread);
            }
            changed(chat.peer);
        } catch (error) {
            if (!valid(chat.account) || d.id !== id) return;
            d.sending = false;
            d.error = error?.code === -32005 ? '发送太频繁，请稍后重试。' : '未确认发送成功，消息已保留，可重新发送。';
            if (thread?.draft === d && error?.code === -32004) deny(thread);
        } finally {
            if (active(thread) && thread.draft === d) renderComposer();
        }
    }

    async function sync() {
        const state = ensureAccount();
        if (!state || !online()) { renderStatus(); return; }
        clearTimeout(state.timer); state.timer = null;
        if (state.pending) { state.again = true; return state.pending; }
        state.pending = (async () => {
            do {
                state.again = false;
                const byPeer = new Map();
                let page, offset = 0;
                do {
                    page = await rpc('direct.list', { limit: 200, offset });
                    if (!valid(state)) return;
                    for (const item of page.conversations) byPeer.set(item.peer_id, item);
                    offset += page.conversations.length;
                } while (page.conversations.length && offset < page.total);
                state.list = [...byPeer.values()];
                state.unread = page.total_unread;
                state.listError = false;
                onList();
                if (active(thread)) {
                    const chat = thread;
                    const current = byPeer.get(chat.peer);
                    if (!chat.loaded || chat.error || later(current?.last_message_id, chat.rows.at(-1)?.id)) {
                        await refresh(chat);
                    } else if (current?.unread_count) void markRead(chat);
                }
            } while (valid(state) && state.again && online());
        })().catch(() => { if (valid(state)) state.listError = true; });
        try { await state.pending; }
        finally {
            state.pending = null;
            if (valid(state)) renderStatus();
        }
    }
    function changed() {
        const state = ensureAccount();
        if (!state || !online() || state.timer) return;
        state.timer = setTimeout(() => { state.timer = null; if (valid(state)) void sync(); }, 80);
    }
    function open(peerID) {
        const state = ensureAccount();
        if (!state || !el || !peerID || peerID === state.owner) return false;
        const peer = person(peerID);
        if ((peer && peer.kind !== 'human') || (!peer && state.directoryReady)) return false;
        if (thread?.peer === peerID) { el.Input.focus(); return true; }
        const draft = state.drafts.get(peerID) || { text: '', id: '' };
        state.drafts.set(peerID, draft);
        thread = { peer: peerID, account: state, rows: [], loaded: false, draft, unavailable: false };
        el.pane.hidden = false;
        el.Messages.replaceChildren();
        el.Input.value = draft.text;
        el.Latest.hidden = true;
        onOpen(peerID);
        renderHeader(); renderStatus(); onList();
        void refresh(thread);
        if (!doc.defaultView?.matchMedia?.('(max-width: 768px)').matches) el.Input.focus();
        return true;
    }
    function close() {
        if (!thread) return;
        thread = null;
        el.pane.hidden = true;
        el.Messages.replaceChildren();
        el.Name.textContent = el.Profile.textContent = el.Avatar.textContent = el.Input.value = '';
        el.Profile.title = '';
        onExit(); onList();
    }
    function reset() {
        if (account) {
            clearTimeout(account.timer);
            try { doc?.defaultView?.sessionStorage?.removeItem(key(account.owner)); } catch {}
            account.drafts.clear();
            account = null;
        }
        if (thread) close();
        else onList();
    }
    function directoryChanged() {
        const state = ensureAccount();
        if (!state) return;
        state.directoryReady = true;
        for (const peer of state.drafts.keys()) if (!person(peer)) state.drafts.delete(peer);
        saveDrafts(state);
        if (thread) {
            const priorNames = thread.names;
            renderHeader();
            if (!person(thread.peer)) deny(thread);
            else if (thread.unavailable) { const peer = thread.peer; close(); open(peer); }
            else {
                if (thread.names !== priorNames) el.Messages.replaceChildren(...thread.rows.map(messageNode));
                renderStatus();
            }
        }
        if (state.list.some(item => !person(item.peer_id))) {
            state.list = state.list.filter(item => person(item.peer_id));
            state.unread = state.list.reduce((sum, item) => sum + item.unread_count, 0);
            onList();
            changed();
        }
    }
    return {
        mount, open, close, reset, sync, changed, directoryChanged, connectionChanged: renderStatus,
        get activePeer() { return thread?.peer || null; },
        get conversations() { return account?.list || []; },
        get totalUnread() { return account?.unread || 0; },
    };
}
