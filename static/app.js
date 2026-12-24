import { draftKey, isCompositionKey, DraftStore, indexedDraftPersistence } from './composer.js';
import { decodeSessionCache, cacheReplacer, mergeRemoteSession as mergeSessionInfo, reconcileHistory } from './session-sync.js';
import { colleagueView, colleaguePortrait as renderColleaguePortrait, presetForAgent, colleaguePresets } from './agent-colleague.js';
import { createPeopleDirectory, humanInitials, identityBadge, matchesPerson } from './people.js';
import { createDirectChat } from './direct-chat.js';

        (function() {
            const STORAGE_KEY = 'agent_manage_v1';
            // 会话拆成独立 key 存：消息热路径只序列化当前目标，避免整库 stringify 卡主线程
            const SESSIONS_PREFIX = STORAGE_KEY + ':s:';
            let storageQuotaWarned = false;
            const WS_URL = (location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws/admin';
            const RECONNECT_MIN = 1000;
            const RECONNECT_MAX = 30000;

            let state = loadState();
            let ws = null;
            let wsConnected = false;
            let reconnectTimer = null;
            let reconnectDelay = RECONNECT_MIN;
            let pendingTasks = new Map();
            let pendingRequests = new Map();
            let stickToBottom = true;
            let sessionQuery = '';
            const conversationDrafts = new Map();
            const registeredAgents = new Map();
            let liveAgentList = [];
            let agentRegistryReady = false;
            let agentRegistryError = '', agentRegistryRequest = null;
            // 工作台（home）与对话（chat）是独立视图：home 选中的收件人用本地草稿，不会把页面切到对话
            let workspaceView = state.workspaceView || (state.currentAgentId ? 'chat' : 'home');
            // 全局任务摘要：本账号跨会话、跨页面的进行中任务（task.list），只含元数据，不含输出与确认凭据
            const globalTaskSummaries = new Map();
            let taskSummaryCounts = { running: 0, waiting: 0 };
            let taskSummaryVersion = '';
            const taskSummarySync = { synced: false, stale: false, at: 0, error: '' };
            let taskSummaryTimer = null, taskSummaryRunning = false, taskSummaryAgain = false;
            let drawerAgentId = null, drawerTab = 'current', drawerPresetFilter = 'all';
            // 形象预设：本机展示偏好，按「当前账号 + 真实 agent_id」保存；不写后端、不进会话历史
            const PRESET_STORAGE_PREFIX = 'ywm-avatar-presets:@';
            let presetCache = { userId: null, map: {} };
            const drawerPeeks = new Map(); // sessionId -> 'loading' | 'shown' | 'error'
            let teamFocusId = null;
            let inboxKind = 'all';
            const people = createPeopleDirectory({
                rpc: rpcCall, owner: () => state.user?.id, online: () => wsConnected,
                escapeHtml, escapeAttr, avatar: id => agentAvatarInner(state.agents[id], { agentId: id, size: 36 }),
                openHuman: openColleague, openDigital: id => {
                    if (!people.digital(id)) return;
                    inboxKind = 'all'; sessionQuery = ''; els.sessionSearch.value = '';
                    switchSidebarSection('sessions'); selectAgent(id);
                },
                onChange: directoryLoaded => {
                    if (directoryLoaded) directChat.directoryChanged();
                    handleAgentList({ agents: liveAgentList });
                }
            });
            const directChat = createDirectChat({
                rpc: rpcCall, currentUser: () => state.user, person: id => people.human(id),
                online: () => wsConnected, sendWith: () => state.settings.sendWith,
                onList: () => renderSessions(), onOpen: () => {
                    saveComposer(); closeCmdMenu(); toggleSessionMenu(false); closeDrawer();
                    document.getElementById('mainPane').hidden = true;
                    setSidebarOpen(false);
                },
                onMenu: () => { switchSidebarSection('sessions'); setSidebarOpen(true); },
                onExit: () => {
                    document.getElementById('mainPane').hidden = false;
                    if (state.user && wsConnected) renderChat(true);
                }
            });
            function requestedAgentLink() {
                const requested = new URLSearchParams(location.search).get('agent');
                try {
                    if (requested && requested.length <= 256) sessionStorage.setItem('ywmRequestedAgent', requested);
                    return requested || sessionStorage.getItem('ywmRequestedAgent');
                } catch { return requested; }
            }
            let pendingAgentLink = requestedAgentLink();
            const expandedTargets = new Set(); // 「消息」面板展开显示会话列表的聊天对象 key
            let composerFiles = [];
            const attachmentBlobs = new Map();
            let composerKey = null;
            let draftLoading = false;
            let draftSaveTimer = null;
            let draftWarningShown = false;
            let composerVersion = 0;
            let composerFocusKey = null;
            const readingAttachments = new Set();
            const drafts = new DraftStore(indexedDraftPersistence(window.indexedDB), () => {
                if (draftWarningShown) return;
                draftWarningShown = true;
                showToast('草稿暂时只能保留在当前页面，关闭或刷新前请先保存内容', 'warning', 6000);
            });

            function currentDraftKey() {
                return draftKey(state.user?.id, state.currentAgentId, conversationView()?.id);
            }

            function saveComposer() {
                clearTimeout(draftSaveTimer);
                if (!composerKey || draftLoading) return;
                let view;
                try {
                    const [userId, agentId, sessionId] = JSON.parse(composerKey);
                    if (sessionId === 'draft') view = conversationDrafts.get(JSON.stringify([userId, agentId]));
                } catch { /* Old or absent draft keys carry no directory. */ }
                drafts.write(composerKey, { text: els.messageInput.value, files: composerFiles,
                    ...(view?.isDraft ? { workdir: view.workdir || null } : {}) });
            }

            function resizeComposer() {
                els.messageInput.style.height = 'auto';
                els.messageInput.style.height = Math.min(els.messageInput.scrollHeight, 200) + 'px';
            }

            function syncComposer() {
                const key = currentDraftKey();
                if (key === composerKey) return;
                saveComposer();
                composerKey = key;
                const version = ++composerVersion;
                composerFiles = [];
                els.messageInput.value = '';
                closeCmdMenu();
                renderAttachStrip();
                resizeComposer();
                draftLoading = !!key;
                if (!key) return;
                void drafts.read(key).then(draft => {
                    if (composerKey !== key || composerVersion !== version) return;
                    els.messageInput.value = draft.text;
                    composerFiles = draft.files;
                    const view = conversationView();
                    if (view?.isDraft && Object.hasOwn(draft, 'workdir')) {
                        view.workdir = draft.workdir;
                        renderChatHeader();
                        if (workspaceView === 'home') scheduleTeamRender();
                    }
                    draftLoading = false;
                    renderAttachStrip();
                    resizeComposer();
                    updateInputState();
                    if (composerFocusKey === key) { composerFocusKey = null; els.messageInput.focus(); }
                });
            }

            function hasUnsentDraft(agentId = state.currentAgentId) {
                const key = draftKey(state.user?.id, agentId, 'draft');
                if (!key || isGroupKey(agentId)) return false;
                const saved = drafts.peek(key);
                const view = conversationDrafts.get(JSON.stringify([state.user?.id, agentId]));
                return composerKey === key
                    ? !!(els.messageInput.value.trim() || composerFiles.length || view?.workdir)
                    : !!(saved?.text?.trim() || saved?.files?.length || saved?.workdir);
            }

            function warmLocalDraft(agentId) {
                const key = draftKey(state.user?.id, agentId, 'draft');
                if (!key || isGroupKey(agentId)) return;
                const context = syncContext();
                void drafts.read(key).then(() => {
                    if (validSync(context) && state.currentAgentId === agentId) { renderSessionMenu(); renderChatHeader(); }
                });
            }

            /* ---------- attachments ---------- */

            const ATTACH_MAX_SIZE = 2 * 1024 * 1024;
            const ATTACH_MAX_COUNT = 5;

            function formatSize(bytes) {
                if (bytes < 1024) return bytes + ' B';
                if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
                return (bytes / 1024 / 1024).toFixed(1) + ' MB';
            }

            async function addFiles(fileList) {
                if (!composerKey || draftLoading || sending || readingAttachments.has(composerKey)) return;
                const key = composerKey;
                const userId = state.user?.id;
                const session = conversationView();
                const accepted = [];
                let available = ATTACH_MAX_COUNT - composerFiles.length;
                for (const f of fileList) {
                    if (available <= 0) {
                        showToast('最多添加 ' + ATTACH_MAX_COUNT + ' 个附件', 'warning');
                        break;
                    }
                    if (f.size > ATTACH_MAX_SIZE) {
                        showToast('「' + f.name + '」超过 2MB 限制', 'warning');
                        continue;
                    }
                    available--;
                    accepted.push(f);
                }
                if (!accepted.length) return;
                saveComposer();
                readingAttachments.add(key);
                updateInputState();
                try {
                    const files = await Promise.all(accepted.map(f => new Promise((resolve, reject) => {
                        const reader = new FileReader();
                        reader.onload = () => resolve({ name: f.name, mime: f.type || 'application/octet-stream', size: f.size, dataUrl: reader.result });
                        reader.onerror = () => reject(new Error('无法读取「' + f.name + '」'));
                        reader.readAsDataURL(f);
                    })));
                    const draft = await drafts.read(key);
                    if (state.user?.id !== userId || (!session?.isDraft && !state.sessions[session?.agentId]?.[session?.id])) return;
                    // Use the latest draft: users may have switched away and back or
                    // removed an older attachment while these files were being read.
                    const active = composerKey === key && !draftLoading;
                    const nextFiles = [...(active ? composerFiles : draft.files), ...files].slice(0, ATTACH_MAX_COUNT);
                    drafts.write(key, { text: active ? els.messageInput.value : draft.text, files: nextFiles,
                        ...(session?.isDraft ? { workdir: session.workdir || null } : {}) });
                    if (active) { composerFiles = nextFiles; renderAttachStrip(); }
                } catch (error) {
                    showToast(error.message || '附件读取失败，请重新添加', 'error');
                } finally {
                    readingAttachments.delete(key);
                    updateInputState();
                }
            }

            function removeAttachment(idx) {
                if (sending) return;
                composerFiles.splice(idx, 1);
                saveComposer();
                renderAttachStrip();
                updateInputState();
            }

            function renderAttachStrip() {
                els.attachStrip.innerHTML = '';
                els.attachStrip.classList.toggle('visible', composerFiles.length > 0);
                composerFiles.forEach((a, i) => {
                    const item = document.createElement('div');
                    item.className = 'attach-item';
                    if (a.mime.startsWith('image/')) {
                        item.innerHTML = '<img src="' + a.dataUrl + '" alt="' + escapeAttr(a.name) + '">';
                    } else {
                        item.innerHTML = '<div class="attach-file">' + ICONS.file +
                            '<span class="fname">' + escapeHtml(a.name) + '</span></div>';
                    }
                    const rm = document.createElement('button');
                    rm.className = 'attach-remove';
                    rm.textContent = '×';
                    rm.title = '移除';
                    rm.onclick = () => removeAttachment(i);
                    item.appendChild(rm);
                    els.attachStrip.appendChild(item);
                });
            }

            // 附件预览：图片直接放、PDF 用 iframe 内嵌、文本类（txt/json/xml/md/code）
            // fetch 后 <pre> 高亮显示；其它一律退化为下载链接。同一组附件间可用
            // 左右键 / 翻页按钮循环切换。
            let lbItems = [];
            let lbIndex = 0;

            // 附件/图片 URL 可能来自 agent 输出（result chunk 的 url 字段，prompt injection 可控），
            // 是本页面最不可信的输入：进 innerHTML 前一律 escapeAttr，赋 href 前过协议白名单
            // （防 javascript: 等危险 scheme）。放行 http(s)/blob/data 与站内相对路径（/files/* 回源）。
            function safeAttachmentUrl(u) {
                const s = String(u || '');
                if (/^(https?:|blob:|data:)/i.test(s)) return s;
                if (/^\/(?!\/)/.test(s)) return s;
                return '';
            }

            function openAttachmentPreview(items, startIdx) {
                lbItems = items.filter(it => it.blob || it.url);
                if (lbItems.length === 0) return;
                lbIndex = Math.max(0, Math.min(startIdx, lbItems.length - 1));
                renderLightboxItem();
                els.lightbox.classList.add('open');
            }

            function renderLightboxItem() {
                const it = lbItems[lbIndex];
                if (!it) return;
                els.lightboxTitle.textContent = it.name || '';
                els.lightboxCounter.textContent = lbItems.length > 1 ? (lbIndex + 1) + ' / ' + lbItems.length : '';
                els.lightboxPrev.style.display = lbItems.length > 1 ? '' : 'none';
                els.lightboxNext.style.display = lbItems.length > 1 ? '' : 'none';
                const blob = safeAttachmentUrl(it.blob || it.url);
                if (blob) {
                    els.lightboxDownload.href = blob;
                    els.lightboxDownload.style.display = '';
                } else {
                    els.lightboxDownload.removeAttribute('href');
                    els.lightboxDownload.style.display = 'none';
                }
                els.lightboxDownload.download = it.name || '';
                const mime = it.mime || '';
                if (!blob) {
                    els.lightboxContent.innerHTML = '<div class="lb-unsupported"><p>该链接无法预览</p></div>';
                } else if (mime.startsWith('image/')) {
                    els.lightboxContent.innerHTML = '<img src="' + escapeAttr(blob) + '" alt="' + escapeAttr(it.name || '') + '">';
                } else if (mime.includes('pdf')) {
                    els.lightboxContent.innerHTML = '<iframe src="' + escapeAttr(blob) + '" title="' + escapeAttr(it.name || '') + '"></iframe>';
                } else if (mime.startsWith('text/') || mime.includes('json') || mime.includes('xml') ||
                           mime.includes('markdown') || mime.includes('javascript') ||
                           mime.includes('x-yaml') || mime.includes('x-sh')) {
                    els.lightboxContent.innerHTML = '<pre class="lb-pre">加载中…</pre>';
                    fetch(blob).then(r => r.text()).then(text => {
                        const pre = els.lightboxContent.querySelector('.lb-pre');
                        if (pre) pre.textContent = text;
                    }).catch(() => {
                        const pre = els.lightboxContent.querySelector('.lb-pre');
                        if (pre) pre.textContent = '加载失败';
                    });
                } else {
                    els.lightboxContent.innerHTML = '<div class="lb-unsupported"><p>该类型无法预览</p><p class="lb-mime">' + escapeHtml(mime || '未知') + '</p></div>';
                }
            }

            function lbStep(delta) {
                if (lbItems.length === 0) return;
                lbIndex = (lbIndex + delta + lbItems.length) % lbItems.length;
                renderLightboxItem();
            }

            function openLightbox(src) {
                // 兼容旧入口（img.onclick 仍走这条）
                openAttachmentPreview([{ name: '', mime: 'image/*', blob: src }], 0);
            }

            /* ---------- chat search ---------- */

            function toggleChatSearch(open) {
                const willOpen = open !== undefined ? open : !els.chatSearch.classList.contains('open');
                els.chatSearch.classList.toggle('open', willOpen);
                if (willOpen) {
                    els.chatSearchInput.focus();
                } else {
                    els.chatSearchInput.value = '';
                    filterMessages('');
                }
            }

            // 当前命中集合 + 焦点下标。Enter/Shift+Enter 在命中之间循环跳转，
            // 当前命中的元素加 .search-current 类（绿色描边）并滚动到视口中央。
            let searchHits = [];
            let searchIndex = -1;

            // 输入防抖：连续击键不做过滤/展开；长会话的首键全量展开只发生在停顿后
            let searchDebounce = null;
            function scheduleFilterMessages() {
                clearTimeout(searchDebounce);
                searchDebounce = setTimeout(() => filterMessages(els.chatSearchInput.value), 200);
            }

            function filterMessages(query) {
                const q = query.trim().toLowerCase();
                const session = getCurrentSession();
                clearSearchMarks();
                // 搜索必须覆盖全部本地已加载消息：窗口化截断掉的先展开再搜，
                // 否则老消息明明存在却显示"0 条匹配"
                if (q && session && chatVisibleLimit < session.messages.length) {
                    chatVisibleLimit = session.messages.length;
                    renderChat(true);
                }
                searchHits = [];
                els.messages.querySelectorAll('.message').forEach(el => {
                    el.classList.remove('search-current');
                    const hit = !q || el.textContent.toLowerCase().includes(q);
                    el.classList.toggle('search-hidden', !hit);
                    if (hit && q) searchHits.push(el);
                });
                if (q) searchHits.forEach(el => markSearchHits(el, q));
                if (searchHits.length > 0) {
                    searchIndex = 0;
                    markCurrentHit();
                } else {
                    searchIndex = -1;
                    updateSearchCountText(q ? '0 条匹配' : '');
                }
            }

            // 命中高亮：把消息内匹配片段包进 <mark>；只动文本节点，不碰元素结构
            function clearSearchMarks() {
                els.messages.querySelectorAll('mark.search-hit').forEach(m => {
                    const parent = m.parentNode;
                    if (!parent) return;
                    parent.replaceChild(document.createTextNode(m.textContent), m);
                    parent.normalize();
                });
            }
            function markSearchHits(root, q) {
                const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
                    acceptNode: n => (n.nodeValue && n.nodeValue.toLowerCase().includes(q))
                        ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT
                });
                const targets = [];
                while (walker.nextNode()) targets.push(walker.currentNode);
                targets.forEach(node => {
                    const text = node.nodeValue;
                    const lower = text.toLowerCase();
                    const frag = document.createDocumentFragment();
                    let i = 0, idx;
                    while ((idx = lower.indexOf(q, i)) !== -1) {
                        if (idx > i) frag.appendChild(document.createTextNode(text.slice(i, idx)));
                        const mark = document.createElement('mark');
                        mark.className = 'search-hit';
                        mark.textContent = text.slice(idx, idx + q.length);
                        frag.appendChild(mark);
                        i = idx + q.length;
                    }
                    if (i < text.length) frag.appendChild(document.createTextNode(text.slice(i)));
                    node.parentNode.replaceChild(frag, node);
                });
            }

            // 服务端还有未加载的更早消息时，计数旁给"点击加载并重搜"入口
            function updateSearchCountText(prefix) {
                const session = getCurrentSession();
                const remaining = session
                    ? Math.max(0, (session.messageCount ?? session.messages.length) - session.messages.length)
                    : 0;
                if (remaining > 0) {
                    els.chatSearchCount.textContent = prefix + ' · 服务端还有 ' + remaining + ' 条未加载，点击加载并重搜';
                    els.chatSearchCount.classList.add('can-load');
                } else {
                    els.chatSearchCount.textContent = prefix;
                    els.chatSearchCount.classList.remove('can-load');
                }
            }

            async function loadEarlierAndResearch() {
                const session = getCurrentSession();
                if (!session) return;
                els.chatSearchCount.classList.remove('can-load');
                els.chatSearchCount.textContent = '加载中…';
                try {
                    await loadMessages(session, session.messages.find(m => m.__server)?.createdAt);
                    renderChat(true);
                    filterMessages(els.chatSearchInput.value);
                } catch (e) {
                    showToast('加载失败：' + e.message, 'error');
                    filterMessages(els.chatSearchInput.value);
                }
            }

            function markCurrentHit() {
                if (searchIndex < 0) return;
                els.messages.querySelectorAll('.message.search-current')
                    .forEach(el => el.classList.remove('search-current'));
                const el = searchHits[searchIndex];
                if (!el) return;
                el.classList.add('search-current');
                el.scrollIntoView({ block: 'center', behavior: 'smooth' });
                updateSearchCountText((searchIndex + 1) + ' / ' + searchHits.length + ' 条匹配');
            }

            function searchNext() {
                if (searchHits.length === 0) return;
                searchIndex = (searchIndex + 1) % searchHits.length;
                markCurrentHit();
            }

            function searchPrev() {
                if (searchHits.length === 0) return;
                searchIndex = (searchIndex - 1 + searchHits.length) % searchHits.length;
                markCurrentHit();
            }

            /* ---------- export ---------- */

            function exportSession() { exportSessionAs('md'); }

            function exportSessionAs(format) {
                const session = getCurrentSession();
                if (!session || session.messages.length === 0) {
                    showToast('当前会话没有消息', 'warning');
                    return;
                }
                const agent = state.agents[session.agentId];
                if (format === 'json') {
                    const payload = {
                        format: 'ywmatrix-session-export',
                        version: 1,
                        exportedAt: new Date().toISOString(),
                        session: {
                            id: session.id,
                            title: session.title,
                            agentId: session.agentId,
                            agentName: agentDisplayName(agent) || session.agentId,
                            workdir: session.workdir || null,
                            createdAt: session.createdAt || null,
                            messages: session.messages.map(m => ({
                                id: m.id, role: m.role, createdAt: m.createdAt,
                                done: m.done !== false,
                                ...(m.taskId ? { taskId: m.taskId } : {}),
                                ...(m.errorText ? { errorText: m.errorText } : {}),
                                ...(m.role === 'user'
                                    ? { text: m.text || '', attachments: m.attachments || [] }
                                    : { chunks: m.chunks || [] })
                            }))
                        }
                    };
                    downloadBlob(JSON.stringify(payload, null, 2),
                        session.title.replace(/[\\/:*?"<>|]/g, '_') + '.json', 'application/json;charset=utf-8');
                    showToast('已导出 JSON（含工具调用与图片数据）', 'success', 1500);
                    return;
                }

                const lines = [
                    '# ' + session.title, '',
                    '> 智能体: ' + (agentDisplayName(agent) || session.agentId) +
                    ' · 导出于 ' + new Date().toLocaleString() +
                    (session.workdir ? ' · 工作目录: ' + session.workdir : ''), ''
                ];
                for (const m of session.messages) {
                    lines.push((m.role === 'user' ? '**我**' : '**智能体**') +
                        ' · ' + formatTime(m.createdAt), '');
                    if (m.role === 'user') {
                        if (m.text) lines.push(m.text);
                        (m.attachments || []).forEach(a =>
                            lines.push('- 附件: ' + a.name + ' (' + formatSize(a.size || 0) + ')' +
                                (a.url ? '：' + a.url : '')));
                    } else {
                        for (const c of (m.chunks || [])) {
                            const out = chunkToMarkdown(c);
                            if (out) lines.push(out, '');
                        }
                        if (m.errorText) lines.push('> ⚠️ 出错：' + m.errorText, '');
                    }
                    lines.push('---', '');
                }
                downloadBlob(lines.join('\n'),
                    session.title.replace(/[\\/:*?"<>|]/g, '_') + '.md', 'text/markdown;charset=utf-8');
                showToast('已导出 Markdown', 'success', 1500);
            }

            function downloadBlob(content, filename, mime) {
                const blob = new Blob([content], { type: mime });
                const a = document.createElement('a');
                a.href = URL.createObjectURL(blob);
                a.download = filename;
                a.click();
                URL.revokeObjectURL(a.href);
            }

            // 导出用：chunk → Markdown 片段。text 走正文；工具/交互卡以引用块摘要保留；
            // 图片优先嵌 URL，base64 转内嵌 data URI（大图会撑大文件，完整数据走 JSON 导出）
            function chunkToMarkdown(c) {
                switch (c.type) {
                    case 'text':
                        return c.text || '';
                    case 'error':
                        return '> ⚠️ 出错：' + (c.text || '');
                    case 'thinking':
                        return ''; // 内部推理不导出
                    case 'action':
                        return '> 🔧 工具调用 `' + (c.name || 'Tool') + '`：' + firstLine(toolArgsText(c) || '');
                    case 'result': {
                        const textPart = toolResultText(c);
                        const imgs = [];
                        for (const it of (c.items || [])) {
                            if (it.type === 'image') {
                                const src = it.url || (it.data ? 'data:' + (it.mimeType || 'image/png') + ';base64,' + it.data : '');
                                if (src) imgs.push('![image](' + src + ')');
                            }
                        }
                        return ['> 📤 结果 `' + (c.name || 'Tool') + '`' + (textPart ? '：' + firstLine(textPart) : '')]
                            .concat(imgs).join('\n');
                    }
                    case 'image': {
                        const src = c.url || (c.data ? 'data:' + (c.mime || 'image/png') + ';base64,' + c.data : '');
                        return src ? '![image](' + src + ')' : '';
                    }
                    case 'resource':
                        return '> 📎 资源：' + (c.uri || c.url || '');
                    case 'confirm_required':
                        return '> ❓ 需要确认：' + (c.prompt || c.message || '') +
                            (c.answered ? '（已' + (c.answered === 'allow' ? '确认' : '拒绝') + '）' : '（未应答）');
                    case 'prompt_required':
                        return '> ❓ 需要输入：' + (c.prompt || c.message || '');
                    case 'block_required':
                        return '> ❓ 需要填写表单：' + (c.title || c.prompt || '');
                    default:
                        return c.text || '';
                }
            }

            /* ---------- command palette ---------- */

            let paletteOpen = false;
            let paletteIndex = 0;
            let paletteItems = [];

            function openPalette() {
                paletteOpen = true;
                els.paletteInput.value = '';
                els.paletteOverlay.classList.add('open');
                renderPalette('');
                setTimeout(() => els.paletteInput.focus(), 0);
            }

            function closePalette() {
                paletteOpen = false;
                els.paletteOverlay.classList.remove('open');
            }

            function buildPaletteItems(query) {
                const q = query.trim().toLowerCase();
                const match = (s) => !q || String(s).toLowerCase().includes(q);
                const groups = [];

                const actions = [
                    ...(state.currentAgentId ? [{ label: hasUnsentDraft() ? '继续未发送草稿' : '新建会话', icon: ICONS.plus, run: newSession }] : []),
                    ...(getCurrentSession() ? [
                        { label: '搜索当前会话', icon: ICONS.search, run: () => toggleChatSearch(true) },
                        { label: '导出当前会话', icon: ICONS.download, run: exportSession },
                        { label: '导出当前会话为 JSON（全量）', icon: ICONS.download, run: () => exportSessionAs('json') },
                        { label: '清空当前会话', icon: ICONS.trash, run: clearCurrentSession }
                    ] : []),
                    ...(isGroupKey(state.currentAgentId) ? [
                        { label: '群组协作模板（轮流/辩论/流水线）', icon: ICONS.plus, run: openRunModal },
                        { label: '本会话运行记录', icon: ICONS.search, run: openRunsModal }
                    ] : []),
                    { label: '切换主题', icon: resolveTheme() === 'dark' ? ICONS.sun : ICONS.moon,
                      run: () => {
                          state.settings.themeMode = resolveTheme() === 'dark' ? 'light' : 'dark';
                          applySettings(); saveState();
                      } },
                    { label: '打开设置', icon: ICONS.gear, run: openSettings },
                    { label: '接入设备', icon: ICONS.plus, run: () => { location.href = '/admin#connect'; } },
                    ...(state.user?.role === 'admin' ? [{ label: '打开管理后台', icon: ICONS.gear,
                        run: () => { location.href = '/admin'; } }] : []),
                ].filter(a => match(a.label));
                if (actions.length) groups.push(['命令', actions.map(a => ({ ...a, hint: '' }))]);

                const agents = Object.values(state.agents)
                    .filter(a => match(a.name) || match(a.nickname) || match(a.id))
                    .map(a => ({
                        label: agentDisplayName(a),
                        hint: a.online ? (a.busy ? '忙碌' : '在线') : '离线',
                        icon: '<span class="status-dot ' + (a.online ? (a.busy ? 'busy' : 'online') : 'offline') + '"></span>',
                        run: () => selectAgent(a.id)
                    }));
                if (agents.length) groups.push(['智能体', agents]);

                if (state.currentAgentId) {
                    const sessions = Object.values(getSessionsForAgent(state.currentAgentId))
                        .filter(s => match(s.title))
                        .sort((a, b) => b.updatedAt - a.updatedAt)
                        .slice(0, 8)
                        .map(s => ({
                            label: s.title,
                            hint: relativeTime(s.updatedAt),
                            icon: ICONS.chat,
                            run: () => selectSession(s.id)
                        }));
                    if (sessions.length) groups.push(['会话', sessions]);
                }
                return q ? groups : [...groups.filter(([name]) => name !== '命令'), ...groups.filter(([name]) => name === '命令')];
            }

            function renderPalette(query) {
                const groups = buildPaletteItems(query);
                paletteItems = groups.flatMap(([, items]) => items);
                paletteIndex = 0;
                els.paletteList.innerHTML = '';
                if (paletteItems.length === 0) {
                    els.paletteList.innerHTML = '<div class="palette-empty">没有匹配的结果</div>';
                    return;
                }
                let idx = 0;
                for (const [groupName, items] of groups) {
                    const g = document.createElement('div');
                    g.className = 'palette-group';
                    g.textContent = groupName;
                    els.paletteList.appendChild(g);
                    for (const item of items) {
                        const el = document.createElement('div');
                        el.className = 'palette-item' + (idx === paletteIndex ? ' active' : '');
                        el.innerHTML = '<span class="pi-icon">' + item.icon + '</span>' +
                            '<span class="pi-label">' + escapeHtml(item.label) + '</span>' +
                            (item.hint ? '<span class="pi-hint">' + escapeHtml(item.hint) + '</span>' : '');
                        const thisIdx = idx;
                        el.onclick = () => runPaletteItem(thisIdx);
                        el.onmousemove = () => setPaletteIndex(thisIdx);
                        els.paletteList.appendChild(el);
                        idx++;
                    }
                }
            }

            function setPaletteIndex(i) {
                paletteIndex = i;
                els.paletteList.querySelectorAll('.palette-item').forEach((el, j) =>
                    el.classList.toggle('active', j === paletteIndex));
            }

            function runPaletteItem(i) {
                const item = paletteItems[i];
                if (!item) return;
                closePalette();
                item.run();
            }

            /* ---------- background title flash ---------- */

            const BASE_TITLE = document.title;
            let titleFlashTimer = null;
            function flashTitle(prefix) {
                if (!document.hidden) return;
                let on = false;
                stopTitleFlash();
                titleFlashTimer = setInterval(() => {
                    on = !on;
                    document.title = on ? prefix + ' ' + BASE_TITLE : BASE_TITLE;
                }, 1000);
            }
            function stopTitleFlash() {
                if (titleFlashTimer) {
                    clearInterval(titleFlashTimer);
                    titleFlashTimer = null;
                }
                document.title = BASE_TITLE;
            }
            document.addEventListener('visibilitychange', () => {
                if (!document.hidden) {
                    stopTitleFlash();
                    renderAgents(); renderSessions();
                    maybeRefreshOnFocus(); // 短暂切换标签不重复查询；离开较久再对账
                }
            });

            function renderMsgAttachments(msg) {
                if (!msg.attachments || msg.attachments.length === 0) return '';
                const blobs = attachmentBlobs.get(msg.id) || [];
                let html = '<div class="msg-attachments">';
                msg.attachments.forEach((a, i) => {
                    const blob = blobs[i] || a.url || a.dataUrl;
                    if (a.mime && a.mime.startsWith('image/') && blob) {
                        html += '<img class="msg-image" src="' + escapeAttr(blob) + '" alt="' + escapeAttr(a.name) + '" data-img-idx="' + i + '" loading="lazy" decoding="async">';
                    } else {
                        const mime = a.mime || '';
                        let kind = 'bin';
                        if (mime.startsWith('image/')) kind = 'img';
                        else if (mime.includes('pdf')) kind = 'pdf';
                        else if (mime.includes('zip') || mime.includes('compressed') || mime.includes('tar') || mime.includes('gz')) kind = 'zip';
                        else if (mime.startsWith('text/') || mime.includes('json') || mime.includes('xml') || mime.includes('markdown')) kind = 'txt';
                        // 把整个附件清单挂在 .msg-attachments 上，chip 点击时打开 lightbox 并定位到第 i 个
                        const canPreview = !!blob && (mime.startsWith('text/') || mime.includes('pdf') || mime.includes('json') ||
                            mime.includes('xml') || mime.includes('markdown') || mime.includes('javascript') ||
                            mime.includes('x-yaml') || mime.includes('x-sh'));
                        const clickable = canPreview ? ' clickable' : '';
                        html += '<span class="msg-file-chip kind-' + kind + clickable + '" data-msg-id="' + escapeAttr(msg.id) + '" data-att-idx="' + i + '"' +
                            (canPreview ? ' role="button" tabindex="0"' : '') + '>' +
                            ICONS.file + '<span class="mfc-name">' + escapeHtml(a.name) + '</span>' +
                            '<span class="mfc-size">' + formatSize(a.size || 0) + '</span></span>';
                    }
                });
                return html + '</div>';
            }

            const ICONS = {
                sun: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4"><circle cx="8" cy="8" r="3.2"/><path d="M8 1.5v1.8M8 12.7v1.8M1.5 8h1.8M12.7 8h1.8M3.4 3.4l1.3 1.3M11.3 11.3l1.3 1.3M12.6 3.4l-1.3 1.3M4.7 11.3l-1.3 1.3"/></svg>',
                moon: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4"><path d="M13.5 9.5A5.5 5.5 0 0 1 6.5 2.5a5.5 5.5 0 1 0 7 7z"/></svg>',
                edit: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4"><path d="M11 2.5l2.5 2.5L6 12.5H3.5V10L11 2.5z"/></svg>',
                trash: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4"><path d="M3 5h10M6 5V3h4v2M5 5l.5 8h5l.5-8"/></svg>',
                copy: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4"><rect x="5.5" y="5.5" width="8" height="9" rx="1.5"/><path d="M10.5 5.5v-2A1.5 1.5 0 0 0 9 2H4a1.5 1.5 0 0 0-1.5 1.5v5A1.5 1.5 0 0 0 4 10h1.5"/></svg>',
                resend: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4"><path d="M13.5 8A5.5 5.5 0 1 1 8 2.5c2 0 3.8 1.1 4.8 2.8M13.5 2.3v3.2h-3.2"/></svg>',
                file: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4"><path d="M9 1.5H4a1 1 0 0 0-1 1v11a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1V5.5L9 1.5z"/><path d="M9 1.5v4h4"/></svg>',
                plus: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M8 3v10M3 8h10"/></svg>',
                search: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4"><circle cx="7" cy="7" r="4.5"/><path d="M10.5 10.5L14 14"/></svg>',
                download: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4"><path d="M8 2v8M4.5 6.5L8 10l3.5-3.5M3 13.5h10"/></svg>',
                chat: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4"><path d="M2.5 3a1 1 0 0 1 1-1h9a1 1 0 0 1 1 1v7a1 1 0 0 1-1 1H6l-3.5 3V3z"/></svg>',
                code: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M5.5 4.5L2 8l3.5 3.5M10.5 4.5L14 8l-3.5 3.5"/></svg>',
                data: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4"><ellipse cx="8" cy="3.5" rx="5" ry="2"/><path d="M3 3.5v9c0 1.1 2.24 2 5 2s5-.9 5-2v-9"/><path d="M3 8c0 1.1 2.24 2 5 2s5-.9 5-2"/></svg>',
                terminal: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4"><rect x="2" y="3" width="12" height="10" rx="1.5"/><path d="M5.5 6.5L8 8.5l-2.5 2M9 11h2.5"/></svg>',
                info: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4"><circle cx="8" cy="8" r="6.2"/><path d="M8 7.4v3.4"/><circle cx="8" cy="5" r="0.9" fill="currentColor" stroke="none"/></svg>',
                gear: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4"><circle cx="8" cy="8" r="2.2"/><path d="M8 1.8v1.7M8 12.5v1.7M1.8 8h1.7M12.5 8h1.7M3.6 3.6l1.2 1.2M11.2 11.2l1.2 1.2M12.4 3.6l-1.2 1.2M4.8 11.2l-1.2 1.2"/></svg>',
                think: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4"><path d="M8 1.8a4.2 4.2 0 0 0-2.1 7.8c.6.35 1.1 1 1.1 1.7h2c0-.7.5-1.35 1.1-1.7A4.2 4.2 0 0 0 8 1.8z"/><path d="M6.4 13.2h3.2"/></svg>',
                play: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4"><path d="M5 3.2l6.5 4.8L5 12.8z" stroke-linejoin="round"/></svg>',
                checkCircle: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4"><circle cx="8" cy="8" r="6.2"/><path d="M5.4 8.2l1.9 1.9 3.4-4"/></svg>',
                shield: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4"><path d="M8 1.8l5 1.9v4.1c0 3.1-2.2 5.2-5 6.4-2.8-1.2-5-3.3-5-6.4V3.7z" stroke-linejoin="round"/></svg>',
                warn: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4"><circle cx="8" cy="8" r="6.2"/><path d="M8 4.8v3.6"/><circle cx="8" cy="11.2" r="0.9" fill="currentColor" stroke="none"/></svg>',
                clock: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"><circle cx="8" cy="8" r="6"/><path d="M8 4.5V8l2 1.5"/></svg>',
                pin: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round" stroke-linecap="round"><path d="M9.5 1.8l4.7 4.7-2.1 1.4-.7 2.5-2.4-1.3-3.3 3.3-.7-.7 3.3-3.3-1.3-2.4 2.5-.7z"/></svg>',
                pinOff: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round" stroke-linecap="round"><path d="M9.5 1.8l4.7 4.7-2.1 1.4-.7 2.5-2.4-1.3-3.3 3.3-.7-.7z"/><path d="M2.5 2.5l11 11"/></svg>',
                cpu: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"><rect x="4.5" y="4.5" width="7" height="7" rx="1"/><path d="M6 1.7v1.8M10 1.7v1.8M6 12.5v1.8M10 12.5v1.8M1.7 6h1.8M1.7 10h1.8M12.5 6h1.8M12.5 10h1.8"/></svg>',
                activity: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M1.5 8h3l1.5-5 3 10 1.5-5h3.5"/></svg>',
                shieldCheck: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"><path d="M8 1.8l5 1.9v4.1c0 3.1-2.2 5.2-5 6.4-2.8-1.2-5-3.3-5-6.4V3.7z"/><path d="M5.5 8.2l1.9 1.9 3.2-3.6"/></svg>',
                bolt: '<svg viewBox="0 0 16 16" fill="currentColor" stroke="none"><path d="M9 1.5L3.8 9.2c-.2.3 0 .7.4.7H7.7L7 14.3c-.1.5.5.8.8.4l4.5-6.7c.2-.3 0-.7-.4-.7H8.5L9.7 2c.1-.4-.4-.7-.7-.5z"/></svg>',
                windows: '<svg viewBox="0 0 16 16" fill="currentColor"><path d="M2.2 3.8l5-.7v5.2H2.2zM8.6 2.9l5.2-.7v5.5H8.6zM2.2 8.5h5v5.2l-5-.7zM8.6 8.5h5.2v5.5l-5.2.7z"/></svg>',
                apple: '<svg viewBox="0 0 16 16" fill="currentColor"><path d="M11.6 8.4c0-1.4 1.1-2.1 1.2-2.2-.6-.9-1.6-1-2-1.1-.8-.1-1.6.5-2 .5s-1.1-.5-1.8-.5c-.9 0-1.7.5-2.2 1.3-.9 1.6-.2 4 .7 5.3.4.6.9 1.3 1.6 1.3.6 0 .9-.4 1.7-.4s1 .4 1.7.4c.7 0 1.2-.6 1.6-1.3.5-.7.7-1.4.7-1.5 0 0-1.4-.5-1.4-2.1zM10 3.6c.4-.5.6-1.1.5-1.7-.6 0-1.2.3-1.6.8-.3.4-.6 1-.5 1.6.6 0 1.2-.3 1.6-.7z"/></svg>',
                linux: '<svg viewBox="0 0 16 16" fill="currentColor"><path d="M8 2c-1.1 0-1.9.9-1.9 2.3 0 .5.1.9.3 1.2-1.2.8-2 2.3-2 4.2 0 1.5.6 2.5 1.4 3.2-.4.3-.7.7-.7 1.1 0 .6.5 1 1.3 1 .9 0 1.3-.5 2.7-.5s1.8.5 2.7.5c.7 0 1.3-.4 1.3-1 0-.4-.3-.8-.7-1.1.8-.7 1.4-1.7 1.4-3.2 0-1.9-.8-3.4-2-4.2.2-.3.3-.7.3-1.2C9.9 2.9 9.1 2 8 2z"/><circle cx="6.9" cy="5.2" r=".55" fill="#fff"/><circle cx="9.1" cy="5.2" r=".55" fill="#fff"/></svg>'
            };

            const els = {
                sidebar: document.getElementById('sidebar'),
                agentList: document.getElementById('agentList'),
                sessionList: document.getElementById('sessionList'),
                chatTitle: document.getElementById('chatTitle'),
                chatStatusDot: document.getElementById('chatStatusDot'),
                chatSubtitle: document.getElementById('chatSubtitle'),
                headerChips: document.getElementById('headerChips'),
                messages: document.getElementById('messages'),
                emptyState: document.getElementById('emptyState'),
                dashGreeting: document.getElementById('dashGreeting'),
                inputHint: document.getElementById('inputHint'),
                dashRecent: document.getElementById('dashRecent'),
                typingIndicator: document.getElementById('typingIndicator'),
                typingAvatar: document.getElementById('typingAvatar'),
                messageInput: document.getElementById('messageInput'),
                cmdMenu: document.getElementById('cmdMenu'),
                sendBtn: document.getElementById('sendBtn'),
                stopBtn: document.getElementById('stopBtn'),
                progressTrack: document.getElementById('progressTrack'),
                progressFill: document.getElementById('progressFill'),
                connectionDot: document.getElementById('connectionDot'),
                toastContainer: document.getElementById('toastContainer'),
                loginOverlay: document.getElementById('loginOverlay'),
                nameInput: document.getElementById('nameInput'),
                passwordInput: document.getElementById('passwordInput'),
                loginBtn: document.getElementById('loginBtn'),
                oidcLoginBtn: document.getElementById('oidcLoginBtn'),
                menuToggle: document.getElementById('menuToggle'),
                searchChatBtn: document.getElementById('searchChatBtn'),
                exportChatBtn: document.getElementById('exportChatBtn'),
                chatSearch: document.getElementById('chatSearch'),
                chatSearchInput: document.getElementById('chatSearchInput'),
                chatSearchCount: document.getElementById('chatSearchCount'),
                chatSearchClose: document.getElementById('chatSearchClose'),
                clearChatBtn: document.getElementById('clearChatBtn'),
                deleteSessionBtn: document.getElementById('deleteSessionBtn'),
                chatContainer: document.getElementById('chatContainer'),
                modalOverlay: document.getElementById('modalOverlay'),
                modalTitle: document.getElementById('modalTitle'),
                modalText: document.getElementById('modalText'),
                modalOk: document.getElementById('modalOk'),
                modalCancel: document.getElementById('modalCancel'),
                scrollBottomBtn: document.getElementById('scrollBottomBtn'),
                sessionSearch: document.getElementById('sessionSearch'),
                inputBox: document.getElementById('inputBox'),
                attachBtn: document.getElementById('attachBtn'),
                attachStrip: document.getElementById('attachStrip'),
                fileInput: document.getElementById('fileInput'),
                lightbox: document.getElementById('lightbox'),
                lightboxContent: document.getElementById('lightboxContent'),
                lightboxTitle: document.getElementById('lightboxTitle'),
                lightboxCounter: document.getElementById('lightboxCounter'),
                lightboxPrev: document.getElementById('lightboxPrev'),
                lightboxNext: document.getElementById('lightboxNext'),
                lightboxDownload: document.getElementById('lightboxDownload'),
                paletteOverlay: document.getElementById('paletteOverlay'),
                paletteInput: document.getElementById('paletteInput'),
                paletteList: document.getElementById('paletteList'),
                settingsBtn: document.getElementById('settingsBtn'),
                logoutBtn: document.getElementById('logoutBtn'),
                settingsOverlay: document.getElementById('settingsOverlay'),
                themeSelect: document.getElementById('themeSelect'),
                sendWithSelect: document.getElementById('sendWithSelect'),
                densitySelect: document.getElementById('densitySelect'),
                settingsClose: document.getElementById('settingsClose'),
                oldPwdInput: document.getElementById('oldPwdInput'),
                newPwdInput: document.getElementById('newPwdInput'),
                changePwdBtn: document.getElementById('changePwdBtn'),
                pwdOverlay: document.getElementById('pwdOverlay'),
                pwdCancel: document.getElementById('pwdCancel'),
                changePwdOpenBtn: document.getElementById('changePwdOpenBtn'),
                adminBtn: document.getElementById('adminBtn'),
                sidebarToggle: document.getElementById('sidebarToggle'),
                drawerOverlay: document.getElementById('drawerOverlay'),
                agentDrawer: document.getElementById('agentDrawer'),
                drawerClose: document.getElementById('drawerClose'),
                drawerBody: document.getElementById('drawerBody'),
                notifyToggle: document.getElementById('notifyToggle'),
                groupList: document.getElementById('groupList'),
                newGroupBtn: document.getElementById('newGroupBtn'),
                groupOverlay: document.getElementById('groupOverlay'),
                groupNameInput: document.getElementById('groupNameInput'),
                groupMemberList: document.getElementById('groupMemberList'),
                groupManagerSelect: document.getElementById('groupManagerSelect'),
                groupDelegateSelect: document.getElementById('groupDelegateSelect'),
                groupCancel: document.getElementById('groupCancel'),
                groupCreate: document.getElementById('groupCreate'),
                groupModalTitle: document.getElementById('groupModalTitle'),
                workdirOverlay: document.getElementById('workdirOverlay'),
                workdirInput: document.getElementById('workdirInput'),
                workdirCancel: document.getElementById('workdirCancel'),
                workdirClear: document.getElementById('workdirClear'),
                workdirSave: document.getElementById('workdirSave'),
                runOverlay: document.getElementById('runOverlay'),
                runPresetRow: document.getElementById('runPresetRow'),
                runTopicInput: document.getElementById('runTopicInput'),
                runRoundsSelect: document.getElementById('runRoundsSelect'),
                runPresetHint: document.getElementById('runPresetHint'),
                runStepsBox: document.getElementById('runStepsBox'),
                runStepsList: document.getElementById('runStepsList'),
                runAddStep: document.getElementById('runAddStep'),
                runCancel: document.getElementById('runCancel'),
                runLaunch: document.getElementById('runLaunch'),
                runsOverlay: document.getElementById('runsOverlay'),
                runsList: document.getElementById('runsList'),
                runsRefresh: document.getElementById('runsRefresh'),
                runsClose: document.getElementById('runsClose'),
                railUnreadBadge: document.getElementById('railUnreadBadge'),
                sessionMenuBtn: document.getElementById('sessionMenuBtn'),
                sessionMenu: document.getElementById('sessionMenu'),
                sessionMenuSearch: document.getElementById('sessionMenuSearch'),
                sessionMenuNew: document.getElementById('sessionMenuNew'),
                sessionMenuList: document.getElementById('sessionMenuList')
            };

            /* ---------- 启动转圈:盖住整个启动链(脚本+WS+首轮数据),数据就绪才撤 ---------- */
            let bootHidden = false;
            function hideBoot() {
                if (bootHidden) return;
                bootHidden = true;
                document.getElementById('bootSpinner')?.remove();
            }
            // 兜底:同步迟迟不完成时,最迟 3s 放行(本地缓存的界面先行可用)
            setTimeout(hideBoot, 3000);

            /* ---------- state ---------- */

            function loadState() {
                const fallback = {
                    token: '', user: null, agents: {}, sessions: {}, groups: {}, currentAgentId: null, currentSessionId: null,
                    settings: { themeMode: 'auto', sendWith: 'enter', density: 'comfortable', notifyOnDone: false },
                    sidebarCollapsed: false, sidebarSection: 'sessions',
                    workspaceView: null, homeAgentId: null, teamView: null
                };
                try {
                    const parsed = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}');
                    const settings = parsed.settings && typeof parsed.settings === 'object'
                        ? { ...fallback.settings, ...parsed.settings }
                        : { ...fallback.settings };
                    // migrate legacy state.theme ('light' | 'dark')
                    if (!parsed.settings && (parsed.theme === 'light' || parsed.theme === 'dark')) {
                        settings.themeMode = parsed.theme;
                    }
                    return {
                        token: parsed.token || '',
                        user: parsed.user || null,
                        agents: parsed.agents || {},
                        sessions: pruneSessions(loadSplitSessions(parsed)),
                        groups: parsed.groups || {},
                        currentAgentId: parsed.currentAgentId || null,
                        currentSessionId: parsed.currentSessionId || null,
                        settings,
                        sidebarCollapsed: !!parsed.sidebarCollapsed,
                        sidebarSection: ['sessions', 'directory', 'agents', 'groups'].includes(parsed.sidebarSection) ? parsed.sidebarSection : 'sessions',
                        workspaceView: ['home', 'chat'].includes(parsed.workspaceView) ? parsed.workspaceView : null,
                        homeAgentId: typeof parsed.homeAgentId === 'string' ? parsed.homeAgentId : null,
                        teamView: ['grid', 'list'].includes(parsed.teamView) ? parsed.teamView : null
                    };
                } catch (e) {
                    return fallback;
                }
            }

            function pruneSessions(sessions) {
                const MAX_PER_AGENT = 50;
                const MAX_AGE_MS = 30 * 86400_000;
                const cutoff = Date.now() - MAX_AGE_MS;
                for (const agentId of Object.keys(sessions)) {
                    const keep = Object.values(sessions[agentId])
                        .filter(s => s && s.id && s.updatedAt >= cutoff)
                        .sort((a, b) => b.updatedAt - a.updatedAt)
                        .slice(0, MAX_PER_AGENT);
                    const next = {};
                    keep.forEach(s => { next[s.id] = s; });
                    sessions[agentId] = next;
                }
                return sessions;
            }

            function writeLocal(key, value, replacer) {
                try { localStorage.setItem(key, JSON.stringify(value, replacer)); return true; }
                catch (e) {
                    console.warn('localStorage write failed:', key, e);
                    if (!storageQuotaWarned) {
                        storageQuotaWarned = true;
                        // queueMicrotask：loadState 阶段 els 尚未初始化，延迟到脚本执行完再弹
                        queueMicrotask(() => showToast('本地缓存空间不足，较早会话可能不再保留在本机（服务端数据不受影响）', 'warning', 5000));
                    }
                }
            }

            function sessionStoragePrefix(userId = state.user?.id) {
                return SESSIONS_PREFIX + '@' + encodeURIComponent(userId || '') + '/';
            }
            function loadSessionsFromStorage(userId) {
                if (!userId) return {};
                const out = {}, scoped = sessionStoragePrefix(userId);
                for (let i = 0; i < localStorage.length; i++) {
                    const k = localStorage.key(i);
                    if (!k?.startsWith(scoped)) continue;
                    out[k.slice(scoped.length)] = decodeSessionCache(localStorage.getItem(k));
                }
                // 迁移只在首次读取旧缓存账号时进行；完成后移除无账号的旧 key。
                const legacyKeys = Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i))
                    .filter(k => k?.startsWith(SESSIONS_PREFIX) && !k.startsWith(SESSIONS_PREFIX + '@'));
                for (const k of legacyKeys) {
                    const target = k.slice(SESSIONS_PREFIX.length);
                    if (!(target in out)) out[target] = decodeSessionCache(localStorage.getItem(k));
                    if (writeLocal(scoped + target, out[target], cacheReplacer)) localStorage.removeItem(k);
                }
                return out;
            }
            function loadSplitSessions(parsed) {
                if (!parsed.user?.id) return {};
                const out = loadSessionsFromStorage(parsed.user.id);
                for (const [target, value] of Object.entries(parsed.sessions || {})) {
                    out[target] = decodeSessionCache(value);
                }
                return out;
            }

            function writeCoreState() {
                const { sessions, ...core } = state;
                // Shared profiles are authoritative only in the current directory.
                core.agents = Object.fromEntries(Object.entries(core.agents).filter(([, a]) => !a?.digital));
                writeLocal(STORAGE_KEY, core);
            }

            function writeTargetSessions(targetKey) {
                const sessions = state.sessions[targetKey];
                if (!sessions || Object.keys(sessions).length === 0) {
                    localStorage.removeItem(sessionStoragePrefix() + targetKey);
                    return;
                }
                // 落盘前瘦身：剥离超长 base64（结果图/内嵌附件 data），只留 url——
                // 服务端 message.list 持有完整数据，重开页面会话同步后即恢复显示；
                // 不剥离则流式期间每 500ms 序列化一次大 base64，极易撞 5MB 配额。
                // 同时按 prune 规则截断目标内会话数（原先只在 loadState 跑一次，
                // 长驻页面期间会话数无上限增长）。
                const pruned = pruneSessions({ [targetKey]: sessions })[targetKey];
                writeLocal(sessionStoragePrefix() + targetKey, pruned, cacheReplacer);
            }

            function saveState() {
                writeCoreState();
                Object.keys(state.sessions).forEach(writeTargetSessions);
                // 清掉已不存在目标的残留 key（删会话/解散群组后）
                const known = new Set(Object.keys(state.sessions).map(k => sessionStoragePrefix() + k));
                for (let i = localStorage.length - 1; i >= 0; i--) {
                    const k = localStorage.key(i);
                    if (k && k.startsWith(sessionStoragePrefix()) && !known.has(k)) localStorage.removeItem(k);
                }
            }

            // 消息热路径专用：只写核心 + 当前目标，代价 O(该目标的会话数)
            function saveSessionState(targetKey) {
                writeCoreState();
                writeTargetSessions(targetKey);
            }

            let saveTimer = null;
            const pendingSaveTargets = new Set();
            function saveSessionStateDebounced(targetKey) {
                pendingSaveTargets.add(targetKey);
                if (saveTimer) return;
                saveTimer = setTimeout(() => {
                    saveTimer = null;
                    const targets = [...pendingSaveTargets];
                    pendingSaveTargets.clear();
                    targets.forEach(writeTargetSessions);
                    writeCoreState();
                }, 500);
            }
            window.addEventListener('pagehide', () => {
                saveComposer();
                // 只冲刷未落盘的目标(通常 0-1 个),不再全量序列化+孤儿扫描——
                // 那会阻塞跳转数百毫秒,表现为"点完按钮等一会儿才跳"
                if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
                const targets = [...pendingSaveTargets];
                pendingSaveTargets.clear();
                targets.forEach(writeTargetSessions);
                writeCoreState();
            });

            function generateId() {
                return Date.now().toString(36) + Math.random().toString(36).substr(2, 9);
            }

            function formatTime(ts) {
                const d = new Date(ts);
                if (!Number.isFinite(d.getTime())) return '—';
                const today = new Date();
                const hm = d.getHours().toString().padStart(2, '0') + ':' + d.getMinutes().toString().padStart(2, '0');
                if (d.toDateString() === today.toDateString()) return hm;
                return (d.getMonth() + 1) + '/' + d.getDate() + ' ' + hm;
            }

            function relativeTime(ts) {
                if (!Number.isFinite(Number(ts)) || !ts) return '时间未知';
                const diff = Date.now() - ts;
                if (diff < 60_000) return '刚刚';
                if (diff < 3600_000) return Math.floor(diff / 60000) + ' 分钟前';
                if (diff < 86400_000) return Math.floor(diff / 3600000) + ' 小时前';
                return formatTime(ts);
            }

            function formatDuration(ms) {
                if (ms < 1000) return ms + 'ms';
                if (ms < 60_000) return (ms / 1000).toFixed(1) + 's';
                const m = Math.floor(ms / 60000);
                return m + 'm' + Math.round((ms % 60000) / 1000) + 's';
            }

            function dateLabel(ts) {
                const d = new Date(ts);
                const today = new Date();
                const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1);
                if (d.toDateString() === today.toDateString()) return '今天';
                if (d.toDateString() === yesterday.toDateString()) return '昨天';
                const prefix = d.getFullYear() === today.getFullYear() ? '' : d.getFullYear() + ' 年 ';
                return prefix + (d.getMonth() + 1) + ' 月 ' + d.getDate() + ' 日';
            }

            function makeDivider(ts) {
                const el = document.createElement('div');
                el.className = 'date-divider';
                el.textContent = dateLabel(ts);
                return el;
            }

            function avatarColor(name) {
                let h = 0;
                for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) % 360;
                return 'hsl(' + h + ', 45%, 55%)';
            }

            function currentUserName() {
                return people.human(state.user?.id)?.display_name || state.user?.name || '';
            }

            function identityForAgent(agent) {
                return identityBadge(!agent ? 'unavailable' : agent.digital ? 'digital' : 'private');
            }

            function openColleague(id) {
                if (!people.human(id) || id === state.user?.id) return;
                inboxKind = 'all'; sessionQuery = ''; els.sessionSearch.value = '';
                switchSidebarSection('sessions');
                directChat.open(id);
                setSidebarOpen(false);
            }

            function resetPeople() {
                inboxKind = 'all'; sessionQuery = ''; els.sessionSearch.value = '';
                people.reset(); directChat.reset();
                registeredAgents.clear(); liveAgentList = []; agentRegistryReady = false;
            }

            function agentTypeIcon(agent) {
                const caps = (agent?.capabilities || [])
                    .map(c => ((c.name || '') + ' ' + (c.type || '') + ' ' + (c.description || '')).toLowerCase())
                    .join(' ');
                if (/cod|dev|program|编码|代码/.test(caps)) return ICONS.code;
                if (/data|analy|sql|数据|分析/.test(caps)) return ICONS.data;
                if (/chat|general|对话|通用/.test(caps)) return ICONS.chat;
                return ICONS.terminal;
            }

            // 小头像与工位形象共用角色选择；静态头部特写便于识别。
            function agentAvatarInner(agent, { size = 30, agentId, decorative = true } = {}) {
                const identity = agent?.id || agent?.agent_id || agentId || 'agent-unassigned';
                const source = agent || { id: identity, name: agentId || '智能体' };
                const pixels = Number.isFinite(size) ? Math.min(240, Math.max(24, Math.round(size))) : 30;
                return '<span class="agent-character' + (agent?.digital ? ' digital-avatar' : '') + '"' + (decorative ? ' aria-hidden="true"' : '') + ' data-agent-avatar="' + escapeAttr(identity) + '" data-avatar-size="' + pixels + '">' +
                    colleaguePortrait(source, colleagueView(source, { connected: wsConnected, synced: agentRegistryReady }),
                        { size: pixels, framing: 'avatar' }) + '</span>';
            }

            // 品牌代表产品来源，不覆盖具体实例的人物头像。
            function agentBrandHtml(agent, { compact = false } = {}) {
                const name = String(agent?.brandName || agent?.brand_name || agent?.brandId || agent?.brand_id || '').trim();
                const logo = typeof agent?.logo_url === 'string' ? agent.logo_url.trim() : '';
                if (!name && !logo) return '';
                const label = name || '产品品牌';
                const safeLogo = /^(?:\/(?!\/)|https?:\/\/)/i.test(logo) ? logo : '';
                return '<span class="agent-brand-badge' + (compact ? ' is-compact' : '') + '" title="' + escapeAttr('品牌：' + label) + '"' +
                    (compact ? ' role="img" aria-label="' + escapeAttr('品牌：' + label) + '"' : '') + '>' +
                    '<span class="agent-brand-icon" aria-hidden="true"><span>' + escapeHtml(Array.from(label)[0].toUpperCase()) + '</span>' +
                        (safeLogo ? '<img class="agent-brand-image" src="' + escapeAttr(safeLogo) + '" alt="" loading="lazy" decoding="async">' : '') +
                    '</span>' + (compact ? '' : '<span class="agent-brand-name">' + escapeHtml(label) + '</span>') + '</span>';
            }

            function roleWithoutBrand(agent, view) {
                const brand = agent?.brandName || agent?.brand_name;
                if (brand && view.role === brand) return '';
                return brand && view.role.startsWith(brand + ' · ') ? view.role.slice(brand.length + 3) : view.role;
            }

            function platformIcon(os) {
                const s = String(os || '').toLowerCase();
                if (s.includes('win')) return ICONS.windows;
                if (s.includes('darwin') || s.includes('mac')) return ICONS.apple;
                if (s.includes('linux') || s.includes('kylin') || s.includes('unix')) return ICONS.linux;
                return ICONS.terminal;
            }

            /* ---------- ui helpers ---------- */

            function setConnectionStatus(status, text) {
                els.connectionDot.className = 'conn-dot ' + status;
                els.connectionDot.parentElement.title = text;
                const banner = document.getElementById('connectionBanner');
                banner.hidden = status === 'connected' || !state.user;
                banner.textContent = status === 'connecting'
                    ? text + ' 可以继续编辑草稿；已有任务将在连接恢复后同步状态。'
                    : '连接已断开。可以继续编辑草稿，连接恢复后再发送。';
                if (status === 'connected') refreshHistorySyncNotice();
            }

            function showToast(message, type = 'info', duration = 3000) {
                const toast = document.createElement('div');
                toast.className = 'toast ' + type;
                toast.textContent = message;
                els.toastContainer.appendChild(toast);
                setTimeout(() => {
                    toast.style.opacity = '0';
                    toast.style.transform = 'translateX(20px)';
                    setTimeout(() => toast.remove(), 300);
                }, duration);
            }

            // 复制统一入口：HTTP 环境 navigator.clipboard 不存在，降级 execCommand
            function copyText(text, onDone) {
                if (navigator.clipboard?.writeText) {
                    return navigator.clipboard.writeText(text)
                        .then(onDone)
                        .catch(() => legacyCopy(text, onDone));
                }
                return Promise.resolve(legacyCopy(text, onDone));
            }
            function legacyCopy(text, onDone) {
                try {
                    const ta = document.createElement('textarea');
                    ta.value = text;
                    ta.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0';
                    document.body.appendChild(ta);
                    ta.focus(); ta.select();
                    const ok = document.execCommand('copy');
                    ta.remove();
                    if (ok && onDone) onDone(); else showToast('复制失败，请手动选择复制', 'error');
                } catch {
                    showToast('复制失败，请手动选择复制', 'error');
                }
            }

            // div 行/卡补键盘可达性：Tab 可聚焦，Enter/Space 触发 click（鼠标路径不变）
            function a11yRow(el) {
                el.setAttribute('role', 'button');
                el.setAttribute('tabindex', '0');
                el.addEventListener('keydown', (e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        el.click();
                    }
                });
                return el;
            }

            let modalResolve = null;
            function confirmModal(title, text, okLabel) {
                els.modalTitle.textContent = title;
                els.modalText.textContent = text;
                els.modalOk.textContent = okLabel || '确定';
                els.modalOverlay.classList.add('open');
                return new Promise(resolve => { modalResolve = resolve; });
            }
            function closeModal(result) {
                els.modalOverlay.classList.remove('open');
                if (modalResolve) { modalResolve(result); modalResolve = null; }
            }

            function openSettings() {
                applySettings();
                els.settingsOverlay.classList.add('open');
            }
            function closeSettings() {
                els.settingsOverlay.classList.remove('open');
            }

            function isAdmin() { return state.user?.role === 'admin'; }

            // 管理后台对普通用户即个人控制台（我的智能体/接入凭证/配对码），全员可见
            function updateAdminBtn() {
                els.adminBtn.style.display = state.user ? '' : 'none';
                els.adminBtn.title = isAdmin() ? '管理后台' : '个人中心';
                document.getElementById('accountNavLabel').textContent = isAdmin() ? '管理' : '我的';
            }


            function markOpenTeamCard(agentId) {
                document.querySelectorAll('.team-card').forEach(card => card.classList.toggle('is-open', !!agentId && card.dataset.teamAgent === agentId));
            }

            function closeDrawer() {
                const returnId = drawerAgentId;
                // 先把焦点移出面板，再设 aria-hidden，避免读屏器仍停在被隐藏的元素上
                if (els.agentDrawer.contains(document.activeElement)) document.activeElement.blur();
                els.agentDrawer.classList.remove('open');
                els.agentDrawer.setAttribute('inert', '');
                els.agentDrawer.setAttribute('aria-hidden', 'true');
                els.drawerOverlay.classList.remove('open');
                drawerAgentId = null;
                if (!returnId) return;
                markOpenTeamCard(null);
                // 卡片可能已因状态更新重绘：原焦点元素失效时回到同一智能体的卡片
                if (workspaceView === 'home') setTimeout(() => {
                    const active = document.activeElement;
                    if (active && active !== document.body && document.contains(active)) return;
                    [...document.querySelectorAll('.team-card')].find(card => card.dataset.teamAgent === returnId)?.focus();
                }, 0);
            }

            // 工位：当前任务 / 工作记录 / 资料。身份始终是 agent_id；同一产品在不同设备上是不同的工位
            function openAgentDrawer(agentId, tab) {
                if (!state.agents[agentId] || isGroupKey(agentId)) return;
                drawerAgentId = agentId;
                drawerTab = ['current', 'history', 'profile'].includes(tab) ? tab : 'current';
                drawerPresetFilter = 'all';
                drawerPeeks.clear();
                renderAgentDrawer();
                els.agentDrawer.removeAttribute('inert');
                els.agentDrawer.removeAttribute('aria-hidden');
                els.agentDrawer.classList.add('open');
                els.drawerOverlay.classList.add('open');
                markOpenTeamCard(agentId);
            }

            function agentNameSource(a) {
                if (a.nickname && a.nickname.trim()) return '你设置的备注名';
                if (a.name && a.name !== a.id) return '智能体注册名称';
                if (a.brandName) return '产品名称';
                return '智能体标识';
            }

            function lastAssistantText(session) {
                const m = [...(session.messages || [])].reverse().find(x => x.role === 'assistant');
                if (!m) return null;
                const text = stripMarkdown((m.chunks || []).filter(c => c.type === 'text').map(c => c.text || '').join('') || m.errorText || '');
                return { text: text.length > 140 ? text.slice(0, 140) + '…' : text, error: !!m.errorText, done: !!m.done, at: m.createdAt };
            }

            function presetPickerHtml(agent) {
                const presets = colleaguePresets();
                const chosen = getColleaguePreset(agent.id);
                const current = presetForAgent(agent, chosen || undefined).id;
                const fallback = presetForAgent(agent).id;
                const males = presets.filter(p => p.gender === 'male').length;
                const females = presets.filter(p => p.gender === 'female').length;
                const filterable = males > 0 && females > 0;
                const filter = filterable ? drawerPresetFilter : 'all';
                const shown = presets.filter(p => filter === 'all' || p.gender === filter);
                const neutral = { pose: 'neutral', status: 'idle', presence: 'online', label: '' };
                return '<section class="ws-section ws-presets" aria-labelledby="wsPresetTitle">' +
                    '<div class="ws-subtitle" id="wsPresetTitle">形象 <span class="ws-pref-tag">本机展示偏好</span></div>' +
                    '<p class="ws-preset-hint">形象与聊天头像一起更换。只改变你的账号在这台设备上的展示，品牌标识单独保留。</p>' +
                    (filterable ? '<div class="home-segmented ws-preset-filter" role="group" aria-label="按形象筛选">' +
                        [['all', '全部', presets.length], ['male', '男', males], ['female', '女', females]].map(([k, l, n]) =>
                            '<button type="button" data-preset-filter="' + k + '" data-key="preset-filter-' + k + '" aria-pressed="' + (filter === k) + '">' + l + ' ' + n + '</button>').join('') +
                    '</div>' : '') +
                    '<div class="ws-preset-grid" role="radiogroup" aria-labelledby="wsPresetTitle">' +
                    shown.map(p => '<label class="preset-option">' +
                        '<input type="radio" class="preset-input visually-hidden" name="wsPreset" value="' + escapeAttr(p.id) + '" data-key="preset-' + escapeAttr(p.id) + '"' + (p.id === current ? ' checked' : '') + '>' +
                        '<span class="preset-card"><span class="preset-thumb" aria-hidden="true">' +
                            renderColleaguePortrait({ id: agent.id }, neutral, { size: 56, preset: p.id }) + '</span>' +
                            '<span class="preset-label">' + escapeHtml(p.label || p.id) + (p.id === fallback ? '<span class="preset-default">默认</span>' : '') + '</span>' +
                        '</span></label>').join('') +
                    '</div>' +
                    (chosen ? '<button type="button" class="btn btn-ghost btn-sm ws-preset-reset" data-preset-reset data-key="preset-reset">恢复默认形象</button>' : '') +
                    '</section>';
            }

            function renderAgentDrawer() {
                const agentId = drawerAgentId;
                const a = state.agents[agentId];
                if (!a) { closeDrawer(); return; }
                const focusKey = els.agentDrawer.contains(document.activeElement) ? document.activeElement?.dataset?.key : null;
                const view = colleagueView(a, { tasks: colleagueTasks(), connected: wsConnected, synced: agentRegistryReady });
                const sessions = Object.values(state.sessions[agentId] || {}).sort((x, y) => (y.updatedAt || 0) - (x.updatedAt || 0));
                const latest = sessions[0];
                const tabs = [['current', '当前任务'], ['history', '工作记录'], ['profile', '资料']];
                let panel = '';
                if (drawerTab === 'current') {
                    const summaries = [...globalTaskSummaries.values()].filter(t => t.agent_id === agentId)
                        .sort((x, y) => Number(y.status === 'waiting') - Number(x.status === 'waiting') || summaryTime(y) - summaryTime(x));
                    if (summaries.length) {
                        panel += '<ul class="ws-list">' + summaries.map(t => '<li>' + summaryItemHtml(t, { compact: true }) + '</li>').join('') + '</ul>';
                    } else {
                        panel += '<p class="ws-empty">' + (taskSummarySync.synced ? '当前没有进行中的任务。' : '任务概况尚未同步，连接后会显示进行中的任务。') + '</p>';
                    }
                    if (taskSummarySync.stale) panel += '<p class="ws-note">任务概况可能不是最新' + (taskSummarySync.at ? '（上次同步 ' + relativeTime(taskSummarySync.at) + '）' : '') + '。</p>';
                    if (latest) {
                        panel += '<div class="ws-subtitle">最近对话</div>' + sessionRowHtml(latest, { peek: true });
                    }
                } else if (drawerTab === 'history') {
                    panel = sessions.length
                        ? '<ul class="ws-list">' + sessions.slice(0, 30).map(sx => '<li>' + sessionRowHtml(sx, { peek: true }) + '</li>').join('') + '</ul>' +
                          (sessions.length > 30 ? '<p class="ws-note">仅显示最近 30 个会话，更早的会话可在左侧「消息」中搜索。</p>' : '')
                        : '<p class="ws-empty">还没有与这个智能体的对话记录。</p>';
                } else {
                    const platform = a.platform || {};
                    const caps = (a.capabilities || []).filter(c => c && c.type !== 'command');
                    const facts = [
                        ['显示名称', escapeHtml(view.name) + ' <span class="ws-muted">（' + agentNameSource(a) + '）</span>'],
                        ['智能体标识', '<code>' + escapeHtml(agentId) + '</code>'],
                        a.brandName ? ['产品', escapeHtml(a.brandName)] : null,
                        platform.hostname ? ['设备', escapeHtml(platform.hostname)] : null,
                        platform.os ? ['系统', escapeHtml(platform.os + (platform.arch ? ' / ' + platform.arch : ''))] : null,
                        a.owner ? ['所有者', escapeHtml(a.owner)] : null,
                        a.lastHeartbeat ? ['最近心跳', relativeTime(a.lastHeartbeat)] : null
                    ].filter(Boolean);
                    panel = '<section class="ws-section"><div class="ws-subtitle">备注名</div>' +
                        '<div class="nickname-row"><input type="text" id="nicknameInput" class="nickname-input" maxlength="256" data-key="ws-nickname" ' +
                            'aria-label="备注名" placeholder="' + (a.nickname ? '' : '给这个智能体起个备注名（可选）') + '" value="' + escapeAttr(a.nickname || '') + '">' +
                        '<button class="btn btn-primary btn-sm" id="nicknameSaveBtn" data-key="ws-nickname-save">保存</button></div>' +
                        '<div class="nickname-hint">仅自己可见；清空后保存即删除备注。</div></section>' +
                        presetPickerHtml(a) +
                        '<section class="ws-section"><div class="ws-subtitle">运行信息 <span class="ws-muted">（来自设备上报）</span></div>' +
                        '<dl class="ws-facts">' + facts.map(([k, v]) => '<dt>' + k + '</dt><dd>' + v + '</dd>').join('') + '</dl></section>' +
                        (caps.length ? '<section class="ws-section"><div class="ws-subtitle">能力</div>' + caps.map(c =>
                            '<div class="drawer-cap"><span class="drawer-cap-name">' + escapeHtml(c.name || c.type) + '</span>' +
                            '<span class="drawer-cap-type">' + escapeHtml(c.type || '') + '</span>' +
                            (c.description ? '<div class="drawer-cap-desc">' + escapeHtml(c.description) + '</div>' : '') + '</div>').join('') + '</section>' : '');
                }
                if (drawerTab === 'profile' && a.digital) {
                    const fields = [['员工 ID', a.digital.employee_id], ['部门', a.digital.department], ['岗位', a.digital.position]];
                    panel = '<section class="ws-section"><div class="ws-subtitle">员工档案</div><dl class="ws-facts">' +
                        fields.filter(([, value]) => value).map(([name, value]) => '<dt>' + name + '</dt><dd>' + escapeHtml(value) + '</dd>').join('') +
                        '</dl><p class="ws-note">全员可联系。这里只展示你与该员工的对话。</p></section>';
                }
                els.drawerBody.innerHTML =
                    '<div class="ws-hero">' + colleaguePortrait(a, view, { size: 96 }) +
                        '<div class="ws-id"><div class="ws-name">' + escapeHtml(view.name) + identityForAgent(a) + '</div>' +
                        (agentBrandHtml(a) ? '<div class="ws-brand-row">' + agentBrandHtml(a) + '</div>' : '') +
                        (roleWithoutBrand(a, view) && view.role !== view.name ? '<div class="ws-role">' + escapeHtml(roleWithoutBrand(a, view)) + '</div>' : '') +
                        '<div class="ws-device">' + escapeHtml(a.digital ? employeeDescription(a.digital) : view.device) + '</div>' +
                        teamStatusHtml(view) + '</div></div>' +
                    '<div class="ws-actions">' +
                        '<button type="button" class="btn btn-primary" data-drawer-assign data-key="ws-assign">交办新任务</button>' +
                        '<button type="button" class="btn btn-ghost" data-drawer-continue data-key="ws-continue"' + (latest ? '' : ' disabled title="还没有对话"') + '>继续对话</button>' +
                    '</div>' +
                    '<div class="ws-tabs" role="tablist" aria-label="工位">' + tabs.map(([k, l]) =>
                        '<button type="button" role="tab" id="wsTab-' + k + '" data-ws-tab="' + k + '" data-key="ws-tab-' + k + '" aria-controls="wsPanel" aria-selected="' + (drawerTab === k) + '" tabindex="' + (drawerTab === k ? 0 : -1) + '">' + l + '</button>').join('') +
                    '</div>' +
                    '<div class="ws-panel" id="wsPanel" role="tabpanel" aria-labelledby="wsTab-' + drawerTab + '">' + panel + '</div>';
                if (focusKey) els.drawerBody.querySelector('[data-key="' + CSS.escape(focusKey) + '"]')?.focus();
            }

            async function saveDrawerNickname() {
                const agentId = drawerAgentId;
                const input = els.drawerBody.querySelector('#nicknameInput');
                const btn = els.drawerBody.querySelector('#nicknameSaveBtn');
                if (!agentId || !input || !btn) return;
                const nickname = (input.value || '').trim();
                btn.disabled = true;
                try {
                    const r = await rpcCall('agent.set_nickname', { agent_id: agentId, nickname });
                    const target = state.agents[agentId];
                    if (target) {
                        target.nickname = r.nickname ?? null;
                        saveState();
                    }
                    renderAgents();
                    renderGroups();
                    renderChatHeader();
                    renderChat(true);
                    showToast(r.nickname ? '备注名已保存' : '备注名已清除', 'success');
                    if (drawerAgentId === agentId) renderAgentDrawer();
                } catch (e) {
                    showToast('保存失败：' + (e.message || e), 'error');
                    btn.disabled = false;
                }
            }

            // 工作记录按需取消息：只在用户展开某条记录时加载该会话的最新一页
            async function peekSession(sessionId) {
                const session = findSession(sessionId);
                if (!session) return;
                if (drawerPeeks.get(sessionId) === 'shown') { drawerPeeks.delete(sessionId); renderAgentDrawer(); return; }
                if (session.messages?.length || loadedSessions.has(sessionId) || !wsConnected) {
                    drawerPeeks.set(sessionId, 'shown'); renderAgentDrawer(); return;
                }
                drawerPeeks.set(sessionId, 'loading'); renderAgentDrawer();
                try {
                    await syncSessionFromServer(session);
                    drawerPeeks.set(sessionId, 'shown');
                } catch { drawerPeeks.set(sessionId, 'error'); }
                if (drawerAgentId) renderAgentDrawer();
            }

            const darkMq = window.matchMedia('(prefers-color-scheme: dark)');
            darkMq.addEventListener('change', () => {
                if (state.settings.themeMode === 'auto') applyTheme(resolveTheme());
            });

            function resolveTheme() {
                const mode = state.settings?.themeMode || 'auto';
                if (mode === 'auto') return darkMq.matches ? 'dark' : 'light';
                return mode;
            }

            let themeAnimTimer = null;
            function applyTheme(theme) {
                const root = document.documentElement;
                if (root.getAttribute('data-theme') !== theme) {
                    root.classList.add('theme-anim');
                    if (themeAnimTimer) clearTimeout(themeAnimTimer);
                    themeAnimTimer = setTimeout(() => root.classList.remove('theme-anim'), 420);
                }
                root.setAttribute('data-theme', theme);
            }

            function applySettings() {
                const s = state.settings;
                els.themeSelect.value = s.themeMode;
                els.sendWithSelect.value = s.sendWith;
                els.densitySelect.value = s.density;
                els.notifyToggle.checked = !!s.notifyOnDone && Notification.permission === 'granted';
                applyTheme(resolveTheme());
                document.body.classList.toggle('compact', s.density === 'compact');
            }

            function setProgress(pct) {
                if (pct === null || pct === undefined) {
                    els.progressTrack.classList.remove('visible');
                    return;
                }
                els.progressTrack.classList.add('visible');
                els.progressFill.style.width = Math.min(100, Math.max(0, pct)) + '%';
            }

            /* ---------- sessions ---------- */

            function getSessionsForAgent(agentId) {
                if (!state.sessions[agentId]) state.sessions[agentId] = {};
                return state.sessions[agentId];
            }

            function getCurrentSession() {
                if (!state.currentAgentId || !state.currentSessionId) return null;
                return state.sessions[state.currentAgentId]?.[state.currentSessionId] || null;
            }

            // Browsing an agent opens a local draft; only sending creates a server session.
            function conversationView() {
                const session = getCurrentSession();
                if (session) return session;
                const agentId = state.currentAgentId;
                if (!state.user?.id || !state.agents[agentId] || isGroupKey(agentId)) return null;
                const key = JSON.stringify([state.user.id, agentId]);
                if (!conversationDrafts.has(key)) conversationDrafts.set(key, {
                    id: 'draft', agentId, title: '新对话', messages: [], messageCount: 0,
                    workdir: null, isDraft: true
                });
                return conversationDrafts.get(key);
            }

            /* ---------- 服务端会话/消息同步 ---------- */

            const loadedSessions = new Set();
            const sessionSyncFailures = new Set();
            const sessionInfoFailures = new Set();
            let sessionSyncEpoch = 0;
            let directoryMutation = 0;
            let directoryRead = 0;
            const sessionReadVersions = new Map();
            const sessionMutationVersions = new Map();
            const streamVersions = new Map();
            const inFlightUserMessages = new Set();
            let serverSyncTimer = null;
            let serverSyncRunning = false;
            let serverSyncAgain = false;
            const dirtySessionIds = new Set();

            function refreshHistorySyncNotice() {
                if (!wsConnected || !state.user) return;
                const banner = document.getElementById('connectionBanner');
                const failed = sessionSyncFailures.has('*') || sessionSyncFailures.has(state.currentSessionId);
                banner.hidden = !failed;
                if (failed) banner.textContent = '会话记录暂时未能与服务器同步，当前内容已保留；恢复后会自动重试。';
            }
            function syncContext() { return { epoch: sessionSyncEpoch, owner: state.user?.id }; }
            function validSync(context) {
                return wsConnected && context.epoch === sessionSyncEpoch && context.owner === state.user?.id;
            }
            function invalidateSession(sessionId) {
                sessionReadVersions.set(sessionId, (sessionReadVersions.get(sessionId) || 0) + 1);
                sessionMutationVersions.set(sessionId, (sessionMutationVersions.get(sessionId) || 0) + 1);
            }
            function findSession(sessionId) {
                for (const sessions of Object.values(state.sessions)) if (sessions[sessionId]) return sessions[sessionId];
                return null;
            }
            const SYNC_FALLBACK_MS = 5 * 60_000;
            const FOCUS_SYNC_AFTER_MS = 30_000;
            let directoryDirty = false;
            let forceServerSync = false;
            let directoryVersion = null;
            let lastServerRefreshAt = Date.now();
            const sessionInfoReads = new Map();
            const historySyncInFlight = new Map();

            function requestServerSync(sessionId, { directory = !sessionId, force = false } = {}) {
                if (sessionId) dirtySessionIds.add(sessionId);
                directoryDirty ||= directory;
                forceServerSync ||= force;
                if (!wsConnected) return;
                if (serverSyncRunning) { serverSyncAgain = true; return; }
                if (serverSyncTimer) return;
                serverSyncTimer = setTimeout(() => {
                    serverSyncTimer = null;
                    void refreshServerState({ requested: true });
                }, 80);
            }
            function maybeRefreshOnFocus() {
                if (document.hidden || !wsConnected) return;
                if (taskSummarySync.stale) requestTaskSummarySync();
                if (Date.now() - lastServerRefreshAt < FOCUS_SYNC_AFTER_MS && !dirtySessionIds.size && !sessionSyncFailures.size) return;
                requestServerSync();
                requestTaskSummarySync();
            }
            async function refreshServerState({ requested = false, force = false } = {}) {
                if (!requested) directoryDirty = true;
                forceServerSync ||= force;
                if (!wsConnected) return;
                if (serverSyncRunning) { serverSyncAgain = true; return; }
                serverSyncRunning = true;
                lastServerRefreshAt = Date.now();
                const context = syncContext();
                try {
                    do {
                        serverSyncAgain = false;
                        const full = directoryDirty || forceServerSync;
                        const force = forceServerSync;
                        directoryDirty = false; forceServerSync = false;
                        const ids = new Set(dirtySessionIds);
                        dirtySessionIds.clear();
                        if (full) {
                            await syncAllSessions({ force });
                            if (!validSync(context)) return;
                            if (state.currentSessionId) ids.add(state.currentSessionId);
                            for (const task of pendingTasks.values()) ids.add(task.sessionId);
                            for (const id of sessionSyncFailures) if (id !== "*") ids.add(id);
                        } else {
                            const checks = await Promise.all([...ids].map(async id => [id, await syncSessionInfo(id, { force })]));
                            for (const [id, needsHistory] of checks) if (!needsHistory) ids.delete(id);
                            if (!validSync(context)) return;
                        }
                        await Promise.all([...ids].map(id => {
                            const session = findSession(id);
                            if (!session) return;
                            const visible = session.id === state.currentSessionId && session.agentId === state.currentAgentId;
                            const running = [...pendingTasks.values()].some(t => !t.done && t.sessionId === id);
                            if (visible || running || loadedSessions.has(id)) return syncSessionFromServer(session, { force });
                            loadedSessions.delete(id); // off-screen history is fetched when opened, not on every remote change
                        }));
                    } while (serverSyncAgain && validSync(context));
                } finally {
                    serverSyncRunning = false;
                    if (serverSyncAgain && wsConnected) requestServerSync(undefined, { directory: false });
                }
            }
            async function syncSessionInfo(sessionId, { force = false } = {}) {
                const context = syncContext(), mutation = sessionMutationVersions.get(sessionId) || 0;
                const read = (sessionInfoReads.get(sessionId) || 0) + 1;
                sessionInfoReads.set(sessionId, read);
                const existing = findSession(sessionId);
                try {
                    const res = await rpcCall('session.info', { id: sessionId,
                        ...(!force && Number.isSafeInteger(existing?.remoteHistoryVersion) ? { if_version: existing.remoteHistoryVersion } : {}) });
                    if (!validSync(context) || sessionInfoReads.get(sessionId) !== read) return;
                    if (mutation !== (sessionMutationVersions.get(sessionId) || 0)) { requestServerSync(sessionId); return; }
                    sessionInfoFailures.delete(sessionId);
                    sessionSyncFailures.delete(sessionId);
                    refreshHistorySyncNotice();
                    if (res.deleted) { handleSessionChanged({ session_id: sessionId, deleted: true }, { schedule: false }); return false; }
                    if (res.not_modified) {
                        const running = [...pendingTasks.values()].some(t => !t.done && t.sessionId === sessionId);
                        return force || res.has_active_tasks !== false || running || !loadedSessions.has(sessionId) || existing?.historyVersion !== res.history_version;
                    }
                    if (!res.session) return false;
                    const remote = res.session;
                    const live = findSession(sessionId);
                    const changedMessages = live && (live.messageCount !== remote.message_count || live.preview !== remote.preview);
                    getSessionsForAgent(remote.agent_id)[remote.id] = mergeSessionInfo(remote.agent_id, remote, live);
                    if (changedMessages && (directChat.activePeer || state.currentSessionId !== sessionId)) getSessionsForAgent(remote.agent_id)[remote.id].hasUnread = true;
                    saveSessionState(remote.agent_id);
                    renderSessions(); renderSessionMenu();
                    if (state.currentSessionId === sessionId) renderChatHeader();
                    const running = [...pendingTasks.values()].some(t => !t.done && t.sessionId === sessionId);
                    return force || res.has_active_tasks !== false || running || !loadedSessions.has(sessionId) || live?.historyVersion !== remote.history_version;
                } catch (e) {
                    if (validSync(context)) { sessionInfoFailures.add(sessionId); sessionSyncFailures.add(sessionId); refreshHistorySyncNotice(); }
                    console.warn('session metadata sync failed', e);
                }
            }
            async function createSessionRemote(agentId, title) {
                const context = syncContext();
                const s = await rpcCall('session.create', { agent_id: agentId, title });
                if (!validSync(context)) throw Error('登录状态已改变');
                if (!s?.id || typeof s.id !== 'string') throw Error('服务器未返回有效的会话，请重试');
                directoryMutation++;
                getSessionsForAgent(agentId)[s.id] = mergeSessionInfo(agentId, s, getSessionsForAgent(agentId)[s.id]);
                loadedSessions.add(s.id);
                saveState();
                return s.id;
            }
            function mergeRemoteSession(agentId, s, prev) {
                return mergeSessionInfo(agentId, s, prev?.[s.id]);
            }
            async function syncAllSessions({ force = false } = {}) {
                if (!wsConnected) return;
                const context = syncContext(), mutation = directoryMutation, read = ++directoryRead;
                try {
                    const res = await rpcCall('session.list', !force && directoryVersion ? { if_version: directoryVersion } : {});
                    if (!validSync(context) || read !== directoryRead) return;
                    if (mutation !== directoryMutation) { requestServerSync(); return; }
                    sessionSyncFailures.delete('*');
                    for (const id of sessionInfoFailures) sessionSyncFailures.delete(id);
                    sessionInfoFailures.clear();
                    if (res.version) directoryVersion = res.version;
                    if (res.not_modified) { refreshHistorySyncNotice(); return; }
                    const next = {};
                    for (const s of res.sessions || []) {
                        (next[s.agent_id] ||= {})[s.id] = mergeRemoteSession(s.agent_id, s, state.sessions[s.agent_id]);
                    }
                    for (const sessions of Object.values(state.sessions)) for (const s of Object.values(sessions)) {
                        if (!next[s.agentId]?.[s.id]) {
                            invalidateSession(s.id);
                            loadedSessions.delete(s.id);
                            for (const [id, task] of pendingTasks) if (task.sessionId === s.id) pendingTasks.delete(id);
                        }
                    }
                    state.sessions = next;
                    if (state.currentSessionId && !getCurrentSession()) state.currentSessionId = null;
                    saveState();
                    pruneSessionCapabilities();
                    renderSessions();
                    renderSessionMenu();
                    renderChat();
                    syncChatChrome();
                } catch (e) {
                    if (validSync(context)) { sessionSyncFailures.add('*'); refreshHistorySyncNotice(); }
                    console.warn('syncAllSessions failed', e);
                }
            }
            async function syncSessions(agentId, createIfEmpty = false) {
                if (!agentId || !wsConnected) return;
                const context = syncContext();
                try {
                    await syncAllSessions();
                    if (!validSync(context) || state.currentAgentId !== agentId) return;
                    const sessions = getSessionsForAgent(agentId);
                    if (!state.currentSessionId && !isGroupKey(agentId)) {
                        const key = draftKey(state.user?.id, agentId, 'draft');
                        const saved = await drafts.read(key);
                        if (!validSync(context) || state.currentAgentId !== agentId) return;
                        const active = composerKey === key;
                        const text = active ? els.messageInput.value : saved.text;
                        const files = active ? composerFiles : saved.files;
                        if (text.trim() || files.length || conversationView()?.workdir || saved.workdir) {
                            renderSessions(); renderSessionMenu(); renderChat(false, true);
                            return;
                        }
                    }
                    if (!state.currentSessionId || !sessions[state.currentSessionId]) {
                        state.currentSessionId = Object.values(sessions).sort((a, b) => b.updatedAt - a.updatedAt)[0]?.id || null;
                    }
                    if (!state.currentSessionId && createIfEmpty) {
                        const id = await createSessionRemote(agentId);
                        if (!validSync(context) || state.currentAgentId !== agentId) return;
                        state.currentSessionId = id;
                    }
                    saveState();
                    renderSessions(); renderSessionMenu(); renderChat(false, true);
                    await syncSessionFromServer(getCurrentSession());
                } catch (e) { console.warn('syncSessions failed', e); }
            }

            function storedChunkToLocal(c) {
                const chunk = normalizeChunk(c) || { type: c.type || 'text', text: c.text || '' };
                if (c.answered) { chunk.answered = true; chunk.answer = c.answer; }
                if (c.cancelled) { chunk.cancelled = true; chunk.reason = c.reason; }
                return chunk;
            }
            function storedChunksToLocal(chunks) {
                const result = [];
                for (const raw of chunks || []) {
                    const chunk = storedChunkToLocal(raw), last = result[result.length - 1];
                    if (chunk.type === 'text' && last?.type === 'text') last.text = (last.text || '') + (chunk.text || '');
                    else result.push(chunk);
                }
                return result;
            }

            function storedMessageToLocal(m) {
                const c = m.content || {};
                if (m.role === 'user') {
                    const attachments = (c.attachments || []).map(a => ({ ...a, dataUrl: a.data }));
                    return {
                        id: m.id, role: 'user', taskId: m.task_id, __server: true, text: c.text || '',
                        attachments: attachments.length ? attachments : undefined,
                        createdAt: m.created_at, done: true
                    };
                }
                return {
                    id: m.id, role: 'assistant', agentId: m.agent_id, taskId: m.task_id, __server: true,
                    chunks: storedChunksToLocal(c.chunks),
                    errorText: c.error || undefined, durationMs: c.duration_ms,
                    done: true, createdAt: m.created_at
                };
            }

            async function syncSessionFromServer(session, { force = false } = {}) {
                if (!session || !wsConnected) return;
                const key = JSON.stringify([sessionSyncEpoch, state.user?.id, session.id]);
                const pending = historySyncInFlight.get(key);
                if (pending) return pending;
                const work = loadMessages(session, undefined, { force })
                    .catch(e => console.warn('session history sync failed', e));
                historySyncInFlight.set(key, work);
                try { await work; }
                finally { if (historySyncInFlight.get(key) === work) historySyncInFlight.delete(key); }
            }
            async function loadMessages(session, before, { force = false } = {}) {
                if (!session || !wsConnected) return;
                const context = syncContext(), sessionId = session.id, agentId = session.agentId;
                const read = (sessionReadVersions.get(sessionId) || 0) + 1;
                sessionReadVersions.set(sessionId, read);
                const mutation = sessionMutationVersions.get(sessionId) || 0;
                const streamAtStart = new Map(streamVersions);
                const cursor = before === undefined ? null : session.messages.find(m => m.__server && m.createdAt === before);
                let res;
                try {
                    res = await rpcCall('message.list', { session_id: sessionId, limit: MSG_PAGE, before,
                        ...(cursor ? { before_id: cursor.id } : {}),
                        ...(before === undefined && !force && loadedSessions.has(sessionId) && Number.isSafeInteger(session.historyVersion)
                            && ![...pendingTasks.values()].some(t => !t.done && t.sessionId === sessionId)
                            ? { if_version: session.historyVersion } : {}) }, 30000);
                } catch (e) {
                    if (validSync(context)) { sessionSyncFailures.add(sessionId); refreshHistorySyncNotice(); }
                    throw e;
                }
                const live = state.sessions[agentId]?.[sessionId];
                if (!validSync(context) || !live || read !== sessionReadVersions.get(sessionId)) return;
                if (mutation !== (sessionMutationVersions.get(sessionId) || 0)) {
                    requestServerSync(sessionId);
                    return;
                }
                sessionSyncFailures.delete(sessionId);
                if (res.not_modified) { refreshHistorySyncNotice(); return; }
                if (Number.isSafeInteger(res.history_version)) live.historyVersion = res.history_version;
                const serverMsgs = (res.messages || []).map(storedMessageToLocal);
                for (const message of serverMsgs) if (message.role === 'user') inFlightUserMessages.delete(message.id);
                if (before !== undefined) {
                    const known = new Set(live.messages.map(m => m.id));
                    live.messages = serverMsgs.filter(m => !known.has(m.id)).concat(live.messages);
                } else {
                    const activeMessages = [], activeIds = new Set(), optimisticIds = new Set(), advancedIds = new Set();
                    const finalIds = new Set(serverMsgs.filter(m => m.role === 'assistant').map(m => m.taskId));
                    for (const message of live.messages) if (inFlightUserMessages.has(message.id) && message.taskId) optimisticIds.add(message.taskId);
                    for (const [taskId, task] of pendingTasks) {
                        if (task.sessionId !== sessionId || task.agentId !== agentId) continue;
                        if ((streamVersions.get(taskId) || 0) !== (streamAtStart.get(taskId) || 0)) advancedIds.add(taskId);
                        if (!task.accepted && !task.recovered && !task.adopted) optimisticIds.add(taskId);
                    }
                    // 新网关提供完整活动任务快照；旧网关兼容时只保留已知本地任务。
                    const authoritativeTasks = Array.isArray(res.active_tasks);
                    for (const remote of res.active_tasks || []) {
                        const taskId = remote.task_id;
                        if (finalIds.has(taskId)) continue;
                        activeIds.add(taskId);
                        const existing = live.messages.find(m => m.role === 'assistant' && m.taskId === taskId);
                        const message = {
                            id: existing?.id || ('task-' + taskId), role: 'assistant', taskId,
                            agentId: remote.agent_id, groupId: remote.group_id || null,
                            delegated: !!remote.parent_task_id,
                            chunks: storedChunksToLocal(remote.content?.chunks),
                            done: false, createdAt: remote.created_at
                        };
                        activeMessages.push(message);
                        const previous = pendingTasks.get(taskId);
                        pendingTasks.set(taskId, {
                            ...previous, taskId, messageId: message.id, agentId, sessionId,
                            groupId: remote.group_id || null,
                            baseTaskId: remote.group_id ? taskId.replace(/(?:#.*|:.*)$/, '') : undefined,
                            done: false, accepted: true, recovered: true,
                            startTime: remote.created_at, lastActivity: Date.now(),
                            waitingForInput: advancedIds.has(taskId) ? !!previous?.waitingForInput : remote.status === 'waiting'
                        });
                    }
                    if (!authoritativeTasks) {
                        for (const task of pendingTasks.values()) if (task.sessionId === sessionId && !task.done) activeIds.add(task.taskId);
                    }
                    live.messages = reconcileHistory(live.messages, serverMsgs, {
                        activeMessages, total: res.total, activeTaskIds: activeIds,
                        optimisticTaskIds: optimisticIds, advancedTaskIds: advancedIds
                    });
                    for (const [taskId, task] of pendingTasks) {
                        if (task.sessionId !== sessionId || task.agentId !== agentId) continue;
                        if (finalIds.has(taskId) || (authoritativeTasks && !activeIds.has(taskId) && !optimisticIds.has(taskId) && !advancedIds.has(taskId))) {
                            pendingTasks.delete(taskId);
                            for (const [id, tid] of pendingRequests) if (tid === taskId) pendingRequests.delete(id);
                        }
                    }
                }
                live.messageCount = res.total;
                loadedSessions.add(sessionId);
                refreshSessionPreview(live);
                saveSessionState(agentId);
                renderSessions();
                if (state.currentSessionId === sessionId && state.currentAgentId === agentId) {
                    renderChat(); renderChatHeader();
                }
                syncChatChrome();
            }

            function handleSessionChanged(params, { schedule = true } = {}) {
                const id = params?.session_id;
                if (!id) return;
                directoryMutation++;
                const session = findSession(id);
                if (params.deleted || params.messages_cleared) {
                    invalidateSession(id);
                    if (session) {
                        session.messages = []; session.messageCount = 0; session.preview = '';
                        loadedSessions.delete(id);
                        for (const [tid, task] of pendingTasks) if (task.sessionId === id) pendingTasks.delete(tid);
                        if (params.deleted) {
                            dropSessionCapabilities(session.agentId, id);
                            delete state.sessions[session.agentId][id];
                            if (state.currentSessionId === id) state.currentSessionId = null;
                        }
                        saveState(); renderSessions(); renderSessionMenu(); renderChat(); syncChatChrome();
                    }
                }
                if (schedule) requestServerSync(id);
            }

            function autoTitle(text) {
                const t = text.trim().replace(/\s+/g, ' ');
                return t.length > 20 ? t.substring(0, 20) + '…' : t || '新会话';
            }

            function updateInputState() {
                syncComposer();
                const hasSession = !!conversationView();
                const group = groupFromKey(state.currentAgentId);
                const targetOnline = group
                    ? group.agentIds.some(id => state.agents[id]?.online)
                    : !!state.agents[state.currentAgentId]?.online;
                els.messageInput.disabled = !hasSession || draftLoading || sending;
                const readingFiles = readingAttachments.has(composerKey);
                els.attachBtn.disabled = !hasSession || draftLoading || sending || readingFiles;
                els.sendBtn.disabled = !hasSession || !targetOnline || !wsConnected || draftLoading || sending || readingFiles ||
                    (!els.messageInput.value.trim() && composerFiles.length === 0);
                els.stopBtn.disabled = !hasActiveTask();
                els.stopBtn.hidden = !hasActiveTask();
                renderAgentAvailability();
                if (!hasSession) {
                    els.messageInput.placeholder = workspaceView === 'home' ? '先在上方选择要交给的智能体' : '先在左侧选择一个智能体';
                    els.inputHint.textContent = '支持粘贴或拖入图片、文件';
                } else if (!wsConnected) {
                    els.messageInput.placeholder = '可以继续编辑，连接恢复后发送';
                    els.inputHint.textContent = '连接恢复后手动发送 · 草稿保存在本机';
                } else if (isGroupKey(state.currentAgentId)) {
                    const g = groupFromKey(state.currentAgentId);
                    const onlineMembers = g ? g.agentIds.filter(id => state.agents[id]?.online).length : 0;
                    if (g && onlineMembers === 0) {
                        els.messageInput.placeholder = '群内暂无在线成员…';
                        els.inputHint.textContent = '成员均离线，发送将跳过全部成员';
                    } else {
                        els.messageInput.placeholder = '输入消息，@成员 或 @全体 触发回复';
                        els.inputHint.textContent = '@成员 触发回复 · 支持粘贴或拖入图片、文件';
                    }
                } else if (state.agents[state.currentAgentId] && !state.agents[state.currentAgentId].online) {
                    els.messageInput.placeholder = '继续编辑草稿…';
                    els.inputHint.textContent = '草稿保留在本机，智能体上线后手动发送';
                } else {
                    els.messageInput.placeholder = state.settings.sendWith === 'cmd-enter'
                        ? '输入消息，⌘Enter 发送，Enter 换行'
                        : '输入消息，Enter 发送，Shift+Enter 换行';
                    els.inputHint.textContent = state.settings.sendWith === 'cmd-enter'
                        ? '⌘Enter 发送 / Enter 换行 / 支持粘贴或拖入图片、文件'
                        : 'Enter 发送 / Shift+Enter 换行 / 支持粘贴或拖入图片、文件';
                    if (window.innerWidth <= 768) {
                        els.messageInput.placeholder = '输入消息…';
                        els.inputHint.textContent = '点击发送 · 可添加图片或文件';
                    }
                }
            }

            function renderAgentAvailability() {
                const banner = document.getElementById('agentAvailability');
                const agent = state.agents[state.currentAgentId];
                banner.hidden = workspaceView === 'home' || !conversationView() || !agent || agent.online;
                if (banner.hidden) return;
                const lastSeen = agent.lastHeartbeat ? '，最后在线 ' + relativeTime(agent.lastHeartbeat) : '';
                document.getElementById('agentAvailabilityText').textContent = agentDisplayName(agent) +
                    ' 已离线' + lastSeen + '。可以继续编辑草稿，智能体上线后再发送。';
            }

            function hasActiveTask() {
                return !!activeTaskForCurrent();
            }

            function activeTaskForCurrent() {
                for (const t of pendingTasks.values()) {
                    if (!t.done && t.agentId === state.currentAgentId && t.sessionId === state.currentSessionId) {
                        return t;
                    }
                }
                return null;
            }

            function syncChatChrome() {
                const task = activeTaskForCurrent();
                if (task) {
                    showTyping();
                    setProgress(typeof task.lastPercentage === 'number' ? task.lastPercentage : 0);
                } else {
                    hideTyping();
                    setProgress(null);
                }
                updateInputState();
                renderTaskStatus();
                refreshHistorySyncNotice();
                if (workspaceView === 'home' || drawerAgentId) scheduleTeamRender();
                persistPendingTasks();
            }

            function renderTaskStatus() {
                const status = document.getElementById('taskStatus');
                const session = getCurrentSession();
                const tasks = [...pendingTasks.values()].filter(t => !t.done && t.sessionId === session?.id && t.agentId === session?.agentId);
                const waiting = tasks.find(t => t.waitingForInput);
                const task = waiting || tasks[0];
                let label = status.querySelector('span');
                if (!label) { label = document.createElement('span'); status.append(label); }
                let button = status.querySelector('button');
                if (!button) {
                    button = document.createElement('button');
                    button.textContent = '查看确认';
                    button.onclick = () => els.messages.querySelector('.interaction-card:not(.answered)')?.scrollIntoView({ block: 'center' });
                    status.append(button);
                }
                button.hidden = !waiting;
                status.classList.toggle('waiting', !!waiting);
                status.hidden = !session;
                if (!session) return;
                if (task) {
                    const duration = task.startTime ? ' · ' + formatDuration(Date.now() - task.startTime) : '';
                    label.textContent = (task.cancelling ? '正在停止' : waiting ? '等待你确认' : task.recovered && !wsConnected ? '等待同步任务状态' : '正在执行') + duration +
                        (tasks.length > 1 ? ' · ' + tasks.length + ' 个任务进行中' : '') +
                        (!waiting && typeof task.lastPercentage === 'number' ? ' · ' + Math.round(task.lastPercentage) + '%' : '');
                } else {
                    const last = [...session.messages].reverse().find(m => m.role === 'assistant' && m.done);
                    status.hidden = !last;
                    if (last) label.textContent = (isFailedMessage(last) ? '上次任务未成功，可在回复处重试' : '上次任务已完成') +
                        (last.durationMs !== undefined ? ' · ' + formatDuration(last.durationMs) : '');
                }
            }

            // 任务刷新恢复：任务归会话不归连接——网关按 owner 广播进度、
            // 结束才落库，与页面在不在线无关。刷新/退出后重新收养任务：
            // 重连续流；断线窗口丢的 chunk 由任务结束后的会话同步补全。
            function pendingTaskStorageKey() { return 'ywm-pending-tasks:' + encodeURIComponent(state.user?.id || ''); }
            function persistPendingTasks() {
                if (!state.user?.id) return;
                try {
                    const tasks = [...pendingTasks.values()].filter(t => !t.done).map(t => ({
                        taskId: t.taskId, messageId: t.messageId, agentId: t.agentId, sessionId: t.sessionId,
                        groupId: t.groupId, baseTaskId: t.baseTaskId, waitingForInput: !!t.waitingForInput,
                        startTime: t.startTime, lastPercentage: t.lastPercentage, accepted: t.accepted
                    }));
                    localStorage.setItem(pendingTaskStorageKey(), JSON.stringify(tasks));
                } catch {}
            }
            let lastDisconnectAt = 0;
            function recoverPendingTasks() {
                let saved = [];
                try { saved = JSON.parse(localStorage.getItem(pendingTaskStorageKey()) || '[]'); } catch {}
                const entries = new Map(saved.map(t => [t.taskId, t]));
                for (const [agentId, sessions] of Object.entries(state.sessions)) for (const session of Object.values(sessions)) {
                    for (const message of session.messages) {
                        if (message.role !== 'assistant' || !message.taskId || message.done) continue;
                        const previous = entries.get(message.taskId);
                        const groupId = previous?.groupId || (agentId.startsWith('group:') ? agentId.slice(6) : null);
                        pendingTasks.set(message.taskId, {
                            ...previous, taskId: message.taskId, messageId: message.id, agentId, sessionId: session.id,
                            groupId, baseTaskId: previous?.baseTaskId || (groupId ? message.taskId.replace(/(?:#.*|:.*)$/, '') : undefined),
                            done: false, recovered: true, accepted: true,
                            startTime: previous?.startTime || message.createdAt || Date.now(), lastActivity: Date.now(),
                            waitingForInput: previous?.waitingForInput || (message.chunks || []).some(c =>
                                ['confirm_required', 'prompt_required', 'block_required'].includes(c.type) && !c.answered && !c.cancelled)
                        });
                    }
                }
            }

            // 断线兜底：只失败等 RPC / 等 ack 的请求。任务不判死——网关侧任务
            // 与页面连接无关，重连后进度广播继续；断线窗口丢的 chunk 在任务
            // 结束落库后由 syncSessionFromServer 对账补全。
            function failAllPending(reason) {
                let changed = false;
                lastDisconnectAt = Date.now();
                for (const [id, p] of [...pendingRpc]) {
                    pendingRpc.delete(id);
                    p.reject(new Error(reason));
                }
                if (pendingRequests.size > 0) {
                    pendingRequests.clear();
                    changed = true;
                }
                if (changed) syncChatChrome();
            }

            // 仅在页面隐藏或当前会话不在前台时弹通知，避免打扰正在盯屏的用户
            function notifyTaskCompletion(task, params, durationMs) {
                if (!state.settings.notifyOnDone) return;
                if (!('Notification' in window) || Notification.permission !== 'granted') return;
                const sessionVisible = task.agentId === state.currentAgentId
                    && task.sessionId === state.currentSessionId
                    && !document.hidden;
                if (sessionVisible) return;
                const agentName = state.agents[task.agentId]?.name || task.agentId;
                const title = params.error ? `${agentName} · 任务出错` : `${agentName} · 任务完成`;
                const secs = Math.max(1, Math.round(durationMs / 1000));
                const body = params.error
                    ? (typeof params.error === 'string' ? params.error : '任务异常结束')
                    : `用时 ${secs}s`;
                try {
                    const n = new Notification(title, { body, tag: task.agentId + ':' + task.sessionId });
                    n.onclick = () => {
                        window.focus();
                        if (state.currentAgentId !== task.agentId) {
                            selectAgent(task.agentId);
                            // 等 sessions 加载后再切到目标会话
                            setTimeout(() => selectSession(task.sessionId), 200);
                        } else {
                            selectSession(task.sessionId);
                        }
                        n.close();
                    };
                } catch { /* 一些浏览器在 SW 模式下 Notification 不可用，忽略 */ }
            }

            /* ---------- rendering: agents & sessions ---------- */

            function renderAgents() {
                els.agentList.innerHTML = '';
                // 在线优先，其次最近心跳，离线沉底——一眼找到可用的 agent
                const ids = Object.keys(state.agents).sort((x, y) => {
                    const a = state.agents[x], b = state.agents[y];
                    return ((b.online ? 1 : 0) - (a.online ? 1 : 0))
                        || ((b.lastHeartbeat || 0) - (a.lastHeartbeat || 0));
                });
                if (ids.length === 0) {
                    els.agentList.innerHTML =
                        '<div class="empty-hint">暂无智能体，接入后会显示在这里</div>' +
                        '<button class="empty-action" id="agentEmptyGo">前往个人中心接入智能体</button>';
                    // 手机新标签(保住聊天页不重载);电脑同页跳转
                    document.getElementById('agentEmptyGo').onclick = () => {
                        if (window.innerWidth <= 768) window.open('/admin', '_blank');
                        else location.href = '/admin';
                    };
                    return;
                }
                ids.forEach(id => {
                    const a = state.agents[id];
                    const card = document.createElement('div');
                    card.className = 'agent-card' + (id === state.currentAgentId ? ' active' : '');

                    const statusClass = a.online ? (a.busy ? 'busy' : 'online') : 'offline';
                    const unread = targetUnreadCount(id);
                    let html = '<div class="agent-card-top">' +
                        '<span class="card-avatar-wrap">' +
                        '<span class="agent-avatar is-character">' +
                            agentAvatarInner(a) + '</span>' +
                        (unread ? '<span class="target-unread">' + (unread > 99 ? '99+' : unread) + '</span>' : '') +
                        '</span>' +
                        '<span class="agent-name" title="' + escapeAttr(agentDisplayName(a)) + '">' + escapeHtml(agentDisplayName(a)) + '</span>' + identityForAgent(a) +
                        '<button class="icon-btn agent-info-btn" title="查看详情">' + ICONS.info + '</button>' +
                        '<span class="status-dot ' + statusClass + '" title="' +
                            (a.online ? (a.busy ? '忙碌' : '在线') : '离线') + '"></span></div>';
                    const displayName = agentDisplayName(a);
                    if (a.digital) {
                        html += '<div class="agent-id">' + escapeHtml(employeeDescription(a.digital)) + '</div>';
                    } else if (a.nickname && a.nickname.trim() && a.name && a.name !== id) {
                        html += '<div class="agent-id">' + escapeHtml(a.name) + ' · ' + escapeHtml(id) + '</div>';
                    } else if (a.nickname && a.nickname.trim()) {
                        html += '<div class="agent-id">' + escapeHtml(id) + '</div>';
                    } else if ((a.name || id) !== id) {
                        html += '<div class="agent-id">' + escapeHtml(id) + '</div>';
                    }

                    const statusText = a.online ? (a.busy ? '忙碌' : '在线') : '离线';
                    let meta = '<div class="agent-meta">' + agentBrandHtml(a) + '<span class="agent-status-text ' + statusClass + '">' + statusText + '</span>';
                    if (a.lastHeartbeat) {
                        meta += '<span class="agent-heartbeat"><span class="ah-icon">' + ICONS.clock + '</span>' +
                            (a.online ? '' : '最后在线 ') + relativeTime(a.lastHeartbeat) + '</span>';
                    }
                    html += meta + '</div>';

                    const chips = [];
                    if (a.platform && a.platform.os) {
                        chips.push('<span class="chip platform" title="' + escapeAttr(a.platform.os + ' / ' + (a.platform.arch || '')) + '">' +
                            '<span class="chip-platform-icon">' + platformIcon(a.platform.os) + '</span>' +
                            escapeHtml(a.platform.os) + '</span>');
                    }
                    (a.capabilities || []).slice(0, 4).forEach(c => {
                        chips.push('<span class="chip" title="' + escapeAttr(c.description || '') + '">' + escapeHtml(c.name || c.type) + '</span>');
                    });
                    if ((a.capabilities || []).length > 4) {
                        chips.push('<span class="chip">+' + (a.capabilities.length - 4) + '</span>');
                    }
                    if (chips.length) html += '<div class="chip-row">' + chips.join('') + '</div>';

                    card.innerHTML = html;
                    card.addEventListener('click', (e) => {
                        if (e.target.closest('.agent-info-btn')) {
                            openAgentDrawer(id);
                            return;
                        }
                        switchSidebarSection('sessions');
                        selectAgent(id);
                    });
                    a11yRow(card);
                    els.agentList.appendChild(card);
                });
            }

            /* ---------- 群组（多 agent 会话） ---------- */

            const GROUP_KEY_PREFIX = 'group:';

            function groupKeyOf(gid) { return GROUP_KEY_PREFIX + gid; }
            function groupFromKey(key) {
                if (typeof key !== 'string' || !key.startsWith(GROUP_KEY_PREFIX)) return null;
                return state.groups[key.slice(GROUP_KEY_PREFIX.length)] || null;
            }
            function isGroupKey(key) {
                return typeof key === 'string' && key.startsWith(GROUP_KEY_PREFIX);
            }
            function groupMemberName(agentId) {
                const a = state.agents[agentId];
                return agentDisplayName(a) || agentId;
            }

            async function syncGroups() {
                if (!wsConnected) return;
                try {
                    const res = await rpcCall('group.list', {});
                    const next = {};
                    (res.groups || []).forEach(g => {
                        next[g.id] = {
                            id: g.id,
                            name: g.name,
                            managerAgentId: g.manager_agent_id || null,
                            delegateAgentIds: g.delegate_agent_ids || [],
                            agentIds: g.agent_ids || [],
                            createdAt: g.created_at
                        };
                    });
                    state.groups = next;
                    saveState();
                    renderGroups();
                    // 当前选中的群被删掉时退回第一个在线 agent
                    if (isGroupKey(state.currentAgentId) && !groupFromKey(state.currentAgentId)) {
                        const first = Object.values(state.agents).find(a => a.online) || Object.keys(state.agents)[0];
                        state.currentAgentId = null;
                        if (first) selectAgent(typeof first === 'string' ? first : first.id);
                    } else if (isGroupKey(state.currentAgentId)) {
                        renderChatHeader();
                    }
                } catch (e) { console.warn('syncGroups failed', e); }
            }

            function renderGroups() {
                els.groupList.innerHTML = '';
                const groups = Object.values(state.groups || {});
                if (groups.length === 0) {
                    const btn = document.createElement('button');
                    btn.className = 'empty-action';
                    btn.innerHTML = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" width="14" height="14"><path d="M8 3v10M3 8h10"/></svg> 新建群组（多智能体沟通）';
                    btn.onclick = () => openGroupModal(null);
                    els.groupList.appendChild(btn);
                    return;
                }
                groups.forEach(g => {
                    const key = groupKeyOf(g.id);
                    const online = g.agentIds.filter(id => state.agents[id]?.online).length;
                    const unread = targetUnreadCount(key);
                    const card = document.createElement('div');
                    card.className = 'agent-card' + (key === state.currentAgentId ? ' active' : '');
                    card.innerHTML =
                        '<div class="agent-card-top">' +
                            '<span class="card-avatar-wrap">' +
                            '<span class="agent-avatar" style="background:' + avatarColor(g.name) + '">' +
                                escapeHtml((g.name || '群')[0]) + '</span>' +
                            (unread ? '<span class="target-unread">' + (unread > 99 ? '99+' : unread) + '</span>' : '') +
                            '</span>' +
                            '<span class="agent-name" title="' + escapeAttr(g.name) + '">' + escapeHtml(g.name) + '</span>' +
                            '<span style="flex:1"></span>' +
                            '<button class="icon-btn group-card-btn" data-act="edit" title="编辑群组（改名 / 成员 / 管理者）">' + ICONS.edit + '</button>' +
                            '<button class="icon-btn group-card-btn" data-act="disband" title="解散群组">' + ICONS.trash + '</button>' +
                        '</div>' +
                        '<div class="agent-meta"><span class="agent-status-text ' + (online > 0 ? 'online' : 'offline') + '">' +
                            online + ' / ' + g.agentIds.length + ' 在线</span>' +
                            (g.managerAgentId
                                ? '<span title="管理者 agent：@它 可调度群内其他 agent" style="color:var(--warning-text)">★ ' + escapeHtml(groupMemberName(g.managerAgentId)) + '</span>'
                                : '') +
                            ((g.delegateAgentIds || []).length > 0
                                ? '<span title="授权成员：与管理者一样可调度群内其他智能体">⚑ ' + (g.delegateAgentIds.length) + ' 授权</span>'
                                : '') + '</div>' +
                        '<div class="chip-row">' + g.agentIds.slice(0, 5).map(id =>
                            '<span class="chip' + (state.agents[id]?.online ? '' : ' chip-off') + '" title="' + escapeAttr(id) + '">' +
                            escapeHtml(groupMemberName(id)) + '</span>').join('') +
                            (g.agentIds.length > 5 ? '<span class="chip">+' + (g.agentIds.length - 5) + '</span>' : '') + '</div>';
                    card.addEventListener('click', (e) => {
                        const act = e.target.closest('button')?.dataset.act;
                        if (act === 'edit') { openGroupModal(g); return; }
                        if (act === 'disband') { disbandGroup(g); return; }
                        switchSidebarSection('sessions');
                        selectAgent(key);
                    });
                    a11yRow(card);
                    els.groupList.appendChild(card);
                });
            }

            /* 建群/编辑群弹窗：groupEditing 为 null 时是新建，否则为正在编辑的群 */
            let groupEditing = null;
            function openGroupModal(group) {
                const agents = Object.values(state.agents).filter(a => !a.digital);
                if (group && !group.agentIds) group = null; // 防御：非 group 对象（如事件）按新建处理
                if (!group && agents.length < 1) {
                    showToast('暂无可用智能体，先接入至少一个', 'warning');
                    return;
                }
                groupEditing = group || null;
                els.groupModalTitle.textContent = group ? '编辑群组' : '新建群组';
                els.groupCreate.textContent = group ? '保存' : '创建';
                els.groupNameInput.value = group ? group.name : '';
                els.groupMemberList.innerHTML = agents.map(a =>
                    '<label style="display:flex;align-items:center;gap:8px;padding:6px 4px;cursor:pointer">' +
                        '<input type="checkbox" value="' + escapeAttr(a.id) + '"' +
                            (group && group.agentIds.includes(a.id) ? ' checked' : '') + '>' +
                        '<span class="agent-avatar is-character" style="width:24px;height:24px">' +
                            agentAvatarInner(a, { size: 24 }) + '</span>' +
                        '<span>' + escapeHtml(agentDisplayName(a)) + '</span>' +
                        '<span style="flex:1"></span>' +
                        '<span class="agent-status-text ' + (a.online ? 'online' : 'offline') + '" style="font-size:12px">' + (a.online ? '在线' : '离线') + '</span>' +
                    '</label>').join('');
                els.groupManagerSelect.innerHTML = '';
                els.groupDelegateSelect.innerHTML = '';
                if (group) {
                    // 先按当前勾选重建管理者候选并回填原值
                    refreshGroupManagerOptions();
                    els.groupManagerSelect.value = group.managerAgentId || '';
                    refreshGroupDelegateOptions(group.agentIds || [], group.delegateAgentIds || []);
                }
                els.groupOverlay.classList.add('open');
                els.groupNameInput.focus();
            }

            async function disbandGroup(g) {
                const ok = await confirmModal('解散群组', '解散群组「' + g.name + '」？群会话的历史消息会保留，但群本身不可恢复。', '解散');
                if (!ok) return;
                try {
                    await rpcCall('group.delete', { group_id: g.id });
                    showToast('群组已解散', 'success');
                    await syncGroups();
                } catch (e) {
                    showToast('解散失败：' + (e.message || e), 'error');
                }
            }

            function closeGroupModal() {
                els.groupOverlay.classList.remove('open');
            }

            function refreshGroupManagerOptions() {
                const checked = [...els.groupMemberList.querySelectorAll('input:checked')].map(i => i.value);
                const prev = els.groupManagerSelect.value;
                els.groupManagerSelect.innerHTML = '<option value="">（不设管理者）</option>' + checked.map(id =>
                    '<option value="' + escapeAttr(id) + '">' + escapeHtml(groupMemberName(id)) + '</option>').join('');
                if (checked.includes(prev)) els.groupManagerSelect.value = prev;
                refreshGroupDelegateOptions(checked, [...els.groupDelegateSelect.selectedOptions].map(o => o.value));
            }

            // 授权成员（delegates）多选：候选随成员勾选联动，保留仍在候选内的已选值
            function refreshGroupDelegateOptions(memberIds, selectedIds) {
                const prev = new Set(selectedIds || []);
                els.groupDelegateSelect.innerHTML = memberIds.length === 0
                    ? '<option value="" disabled>（先勾选成员）</option>'
                    : memberIds.map(id =>
                        '<option value="' + escapeAttr(id) + '"' + (prev.has(id) ? ' selected' : '') + '>'
                        + escapeHtml(groupMemberName(id)) + '</option>').join('');
            }

            async function saveGroupFromModal() {
                const name = els.groupNameInput.value.trim();
                const agentIds = [...els.groupMemberList.querySelectorAll('input:checked')].map(i => i.value);
                if (!name) { showToast('请输入群组名称', 'warning'); return; }
                if (agentIds.length === 0) { showToast('请至少勾选一个智能体', 'warning'); return; }
                // 保存中禁用按钮：编辑路径是串行多条 RPC，双击会建出重复群
                if (els.groupCreate.disabled) return;
                els.groupCreate.disabled = true;
                const originLabel = els.groupCreate.textContent;
                els.groupCreate.textContent = '保存中…';
                try {
                    if (groupEditing) {
                        const gid = groupEditing.id;
                        const prevIds = groupEditing.agentIds || [];
                        if (name !== groupEditing.name) {
                            await rpcCall('group.rename', { group_id: gid, name });
                        }
                        for (const id of agentIds) {
                            if (!prevIds.includes(id)) await rpcCall('group.add', { group_id: gid, agent_id: id });
                        }
                        for (const id of prevIds) {
                            if (!agentIds.includes(id)) await rpcCall('group.remove', { group_id: gid, agent_id: id });
                        }
                        const manager = els.groupManagerSelect.value || null;
                        if (manager !== (groupEditing.managerAgentId || null)) {
                            await rpcCall('group.set_manager', { group_id: gid, manager_agent_id: manager });
                        }
                        const delegates = [...els.groupDelegateSelect.selectedOptions].map(o => o.value)
                            .filter(id => agentIds.includes(id));
                        const prevDelegates = groupEditing.delegateAgentIds || [];
                        if (delegates.length !== prevDelegates.length || delegates.some(id => !prevDelegates.includes(id))) {
                            await rpcCall('group.set_delegates', { group_id: gid, agent_ids: delegates });
                        }
                        closeGroupModal();
                        await syncGroups();
                        renderChatHeader();
                        showToast('群组已更新', 'success');
                    } else {
                        const res = await rpcCall('group.create', {
                            name,
                            agent_ids: agentIds,
                            manager_agent_id: els.groupManagerSelect.value || null
                        });
                        const delegates = [...els.groupDelegateSelect.selectedOptions].map(o => o.value)
                            .filter(id => agentIds.includes(id));
                        if (delegates.length > 0) {
                            await rpcCall('group.set_delegates', { group_id: res.group_id, agent_ids: delegates }).catch(() => {});
                        }
                        closeGroupModal();
                        await syncGroups();
                        selectAgent(groupKeyOf(res.group_id));
                        showToast('群组「' + name + '」已创建', 'success');
                    }
                } catch (e) {
                    showToast((groupEditing ? '保存失败：' : '创建失败：') + (e.message || e), 'error');
                } finally {
                    els.groupCreate.disabled = false;
                    els.groupCreate.textContent = originLabel;
                }
            }

            /* 群消息 @mentions 解析：@全体/@all → "all"，@name/@id → 成员 id */
            function parseGroupMentions(text, group) {
                const tokens = (text.match(/@([^\s@，。,]+)/g) || []).map(t => t.slice(1));
                if (tokens.length === 0) return [];
                const ids = new Set();
                for (const tok of tokens) {
                    const lower = tok.toLowerCase();
                    if (lower === '全体' || lower === 'all') return ['all'];
                    const hit = group.agentIds.find(id =>
                        id.toLowerCase() === lower || groupMemberName(id).toLowerCase() === lower);
                    if (hit) ids.add(hit);
                }
                return [...ids];
            }

            function updateRailUnreadBadge() {
                const badge = els.railUnreadBadge;
                if (!badge) return;
                let n = directChat.totalUnread || 0;
                Object.values(state.sessions).forEach(byAgent =>
                    Object.values(byAgent).forEach(s => { if (s.hasUnread) n++; }));
                badge.textContent = n > 99 ? '99+' : String(n);
                badge.classList.toggle('visible', n > 0);
            }

            function targetDisplayName(key) {
                if (isGroupKey(key)) {
                    const g = groupFromKey(key);
                    return g ? g.name : '已解散的群';
                }
                return agentDisplayName(state.agents[key]) || key;
            }

            function targetUnreadCount(key) {
                return Object.values(state.sessions[key] || {}).filter(s => s.hasUnread).length;
            }

            function targetAvatarHtml(key) {
                if (isGroupKey(key)) {
                    const g = groupFromKey(key);
                    const name = g ? g.name : '群';
                    return '<span class="agent-avatar" style="background:' + avatarColor(name) + '">' +
                        escapeHtml((name || '群')[0]) + '</span>';
                }
                const a = state.agents[key];
                const cls = a?.online ? (a.busy ? 'busy' : 'online') : 'offline';
                return '<span class="target-avatar-wrap" title="' + (a?.online ? (a.busy ? '忙碌' : '在线') : '离线') + '">' +
                    '<span class="agent-avatar is-character">' +
                    agentAvatarInner(a, { size: 32, agentId: key }) + '</span>' +
                    '<span class="status-dot target-status-dot ' + cls + '"></span></span>';
            }

            // 「消息」面板：微信式按聊天对象聚合，每行一个对象（预览取最新会话）
            // 合并防抖：群 fan-out 一条用户消息会 appendMessage N+1 次（N 个成员占位），
            // 直接渲染就重建 N+1 次列表；150ms 内合并成一次
            let sessionsRenderTimer = null;
            function scheduleSessionsRender() {
                if (sessionsRenderTimer) return;
                sessionsRenderTimer = setTimeout(() => {
                    sessionsRenderTimer = null;
                    renderSessions();
                }, 150);
            }

            function renderSessions() {
                updateRailUnreadBadge();
                document.getElementById('inboxFilter').querySelectorAll('button').forEach(el =>
                    el.setAttribute('aria-pressed', String(el.dataset.inbox === inboxKind)));
                // 重命名输入进行中直接跳过：整列表重建会把输入框换掉、用户输入丢失；
                // 输入失焦/回车提交时 finish() 会重渲染，列表不会一直停留在旧态
                if (els.sessionList.querySelector('.session-rename-input') ||
                    els.sessionMenuList.querySelector('.session-rename-input')) return;
                els.sessionList.innerHTML = '';
                const targets = [];
                const peers = inboxKind === 'all' || inboxKind === 'human' ? directChat.conversations.filter(item => {
                    const person = people.human(item.peer_id);
                    return (!people.ready || person) && (!sessionQuery || (person && matchesPerson(person, sessionQuery)) ||
                        item.preview?.toLowerCase().includes(sessionQuery.toLowerCase()));
                }) : [];
                Object.keys(state.sessions).forEach(key => {
                    if (isGroupKey(key) && !groupFromKey(key)) return; // 已解散的群不在列表展示
                    const kind = isGroupKey(key) ? 'group' : !state.agents[key] ? 'unavailable' : state.agents[key].digital ? 'digital' : 'private';
                    if (inboxKind !== 'all' && inboxKind !== kind) return;
                    const list = Object.values(state.sessions[key] || {});
                    if (!list.length) return;
                    targets.push({ key, sessions: list });
                });

                if (sessionQuery) {
                    // 搜索模式：下沉到会话级，匹配 会话标题 / 对象名 / 预览
                    const q = sessionQuery.toLowerCase();
                    const hits = [];
                    targets.forEach(t => t.sessions.forEach(s => {
                        const hay = (s.title + ' ' + targetDisplayName(t.key) + ' ' + (s.preview || '')).toLowerCase();
                        if (hay.includes(q)) hits.push({ key: t.key, session: s });
                    }));
                    for (const peer of peers) hits.push({ peer });
                    hits.sort((a, b) => (b.peer?.updated_at ?? b.session.updatedAt) - (a.peer?.updated_at ?? a.session.updatedAt));
                    if (!hits.length) {
                        els.sessionList.innerHTML = '<div class="empty-hint">没有匹配的会话</div>';
                        return;
                    }
                    hits.forEach(h => els.sessionList.appendChild(h.peer ? renderDirectRow(h.peer) : renderTargetSessionRow(h.key, h.session)));
                    return;
                }

                for (const peer of peers) targets.push({ peer });
                const recent = row => row.peer?.updated_at ?? latestOf(row.sessions).updatedAt;
                targets.sort((a, b) => recent(b) - recent(a));
                if (!targets.length) {
                    const btn = document.createElement('button');
                    btn.className = 'empty-action';
                    btn.innerHTML = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" width="14" height="14"><path d="M8 3v10M3 8h10"/></svg> 选择一个智能体开始对话';
                    if (inboxKind !== 'private') btn.textContent = '从通讯录发起对话';
                    btn.onclick = () => switchSidebarSection(inboxKind === 'private' ? 'agents' : 'directory');
                    els.sessionList.appendChild(btn);
                    return;
                }
                targets.forEach(t => {
                    if (t.peer) { els.sessionList.appendChild(renderDirectRow(t.peer)); return; }
                    els.sessionList.appendChild(renderTargetRow(t.key, latestOf(t.sessions)));
                    // 只剩 1 条会话时箭头已隐藏，展开标记若残留会留下一个收不起来的列表
                    if (Object.keys(state.sessions[t.key] || {}).length <= 1) expandedTargets.delete(t.key);
                    if (expandedTargets.has(t.key)) els.sessionList.appendChild(renderTargetSessions(t.key));
                });
            }

            function employeeDescription(entry) {
                return [entry.department, entry.position, entry.employee_id].filter(Boolean).join(' · ');
            }

            function renderDirectRow(peer) {
                const person = people.human(peer.peer_id);
                const name = person?.display_name || peer.peer_id;
                const item = document.createElement('button');
                item.type = 'button';
                item.className = 'target-row direct-row' + (peer.peer_id === directChat.activePeer ? ' active' : '');
                item.innerHTML = '<span class="people-avatar is-human" aria-hidden="true">' + escapeHtml(humanInitials(name)) + '</span>' +
                    '<span class="session-body"><span class="identity-title"><strong>' + escapeHtml(name) + '</strong>' + identityBadge('human') + '</span>' +
                    '<span class="session-preview">' + escapeHtml(peer.preview || '') + '</span>' +
                    '<span class="session-meta">' + relativeTime(peer.updated_at) + '</span></span>' +
                    (peer.unread_count ? '<span class="target-unread">' + Math.min(99, peer.unread_count) + (peer.unread_count > 99 ? '+' : '') + '</span>' : '');
                item.addEventListener('click', () => openColleague(peer.peer_id));
                return item;
            }

            // 展开的对象行下挂会话列表（置顶优先，操作按钮 hover 出现）
            function renderTargetSessions(key) {
                const wrap = document.createElement('div');
                wrap.className = 'target-session-list';
                const list = Object.values(state.sessions[key] || {}).sort((a, b) => {
                    if (!!a.pinned !== !!b.pinned) return a.pinned ? -1 : 1;
                    return b.updatedAt - a.updatedAt;
                });
                list.forEach(s => wrap.appendChild(renderSessionItem(s)));
                return wrap;
            }

            function latestOf(sessions) {
                return sessions.reduce((a, b) => (b.updatedAt > a.updatedAt ? b : a));
            }

            function renderTargetRow(key, latest) {
                const item = document.createElement('div');
                item.className = 'target-row' + (!directChat.activePeer && workspaceView === 'chat' && key === state.currentAgentId ? ' active' : '');
                const unread = targetUnreadCount(key);
                const expanded = expandedTargets.has(key);
                const multi = Object.keys(state.sessions[key] || {}).length > 1;
                let meta = relativeTime(latest.updatedAt);
                if (isGroupKey(key)) {
                    const g = groupFromKey(key);
                    if (g && g.agentIds.length) {
                        const on = g.agentIds.filter(id => state.agents[id]?.online).length;
                        meta += ' · <span class="agent-status-text ' + (on ? 'online' : 'offline') + '">' +
                            on + '/' + g.agentIds.length + ' 在线</span>';
                    }
                }
                item.innerHTML =
                    targetAvatarHtml(key) +
                    '<div class="session-body">' +
                        '<div class="identity-title"><strong>' + escapeHtml(targetDisplayName(key)) + '</strong>' +
                        (isGroupKey(key) ? '' : identityForAgent(state.agents[key])) + '</div>' +
                        (latest.preview ? '<div class="session-preview">' + escapeHtml(latest.preview) + '</div>' : '') +
                        '<div class="session-meta">' + meta + '</div>' +
                    '</div>' +
                    (unread ? '<span class="target-unread">' + (unread > 99 ? '99+' : unread) + '</span>' : '') +
                    (multi
                        ? '<button class="icon-btn row-chevron' + (expanded ? ' open' : '') + '" title="' + (expanded ? '收起会话列表' : '展开会话列表') + '">' +
                            '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M4.5 6.5L8 10l3.5-3.5"/></svg></button>'
                        : '');
                item.addEventListener('click', (e) => {
                    if (e.target.closest('.row-chevron')) {
                        if (expanded) expandedTargets.delete(key); else expandedTargets.add(key);
                        renderSessions();
                        return;
                    }
                    selectAgent(key);
                });
                a11yRow(item);
                return item;
            }

            function renderTargetSessionRow(key, s) {
                const item = document.createElement('div');
                item.className = 'target-row target-row-session' +
                    (key === state.currentAgentId && s.id === state.currentSessionId ? ' active' : '');
                item.innerHTML =
                    targetAvatarHtml(key) +
                    '<div class="session-body">' +
                        '<div class="identity-title"><strong>' + escapeHtml(s.title) + '</strong>' +
                        (isGroupKey(key) ? '' : identityForAgent(state.agents[key])) + '</div>' +
                        '<div class="session-meta">' + escapeHtml(targetDisplayName(key)) + ' · ' + relativeTime(s.updatedAt) +
                            ' · ' + (s.messageCount ?? 0) + ' 条</div>' +
                    '</div>';
                item.addEventListener('click', () => {
                    selectAgent(key);
                    if (state.sessions[key]?.[s.id]) selectSession(s.id);
                });
                a11yRow(item);
                return item;
            }

            function sessionPreview(s) {
                if (s.messages && s.messages.length) {
                    const m = s.messages[s.messages.length - 1];
                    let t = m.role === 'user'
                        ? (m.text || '')
                        : (m.chunks || []).filter(c => c.type === 'text').map(c => c.text || '').join('');
                    t = t.replace(/[#>*`\-]/g, ' ').replace(/\s+/g, ' ').trim();
                    if (t) return (m.role === 'user' ? '我: ' : '') + (t.length > 40 ? t.slice(0, 40) + '…' : t);
                    if (m.attachments && m.attachments.length) return '[附件] ' + m.attachments[0].name;
                }
                return s.preview || '';
            }

            function refreshSessionPreview(s) {
                const p = sessionPreview({ ...s, preview: '' });
                if (p) s.preview = p;
            }

            function renderSessionItem(s) {
                const item = document.createElement('div');
                item.className = 'session-item' + (s.id === state.currentSessionId ? ' active' : '') + (s.pinned ? ' pinned' : '');
                const preview = sessionPreview(s);
                item.innerHTML =
                    (s.pinned ? '<div class="session-pin-flag" title="已置顶">' + ICONS.pin + '</div>' : '') +
                    '<div class="session-body">' +
                        '<div class="session-title">' + escapeHtml(s.title) +
                            (s.hasUnread ? '<span class="unread-dot"></span>' : '') + '</div>' +
                        '<div class="session-meta">' + relativeTime(s.updatedAt) + ' · ' + (s.messageCount ?? s.messages.length) + ' 条' +
                            (s.workdir ? ' · <span title="工作目录：' + escapeAttr(s.workdir) + '">📂 ' + escapeHtml(s.workdir.split('/').filter(Boolean).pop() || s.workdir) + '</span>' : '') + '</div>' +
                        (preview ? '<div class="session-preview">' + escapeHtml(preview) + '</div>' : '') +
                    '</div>' +
                    '<div class="session-actions">' +
                        '<button class="icon-btn" data-act="pin" title="' + (s.pinned ? '取消置顶' : '置顶') + '">' + (s.pinned ? ICONS.pinOff : ICONS.pin) + '</button>' +
                        '<button class="icon-btn" data-act="rename" title="重命名">' + ICONS.edit + '</button>' +
                        '<button class="icon-btn" data-act="delete" title="删除">' + ICONS.trash + '</button>' +
                    '</div>';
                item.addEventListener('click', (e) => {
                    const act = e.target.closest('button')?.dataset.act;
                    if (act === 'rename') { startRenameSession(item, s); return; }
                    if (act === 'delete') { deleteSession(s); return; }
                    if (act === 'pin') {
                        s.pinned = !s.pinned;
                        s.updatedAt = s.pinned ? Date.now() : s.updatedAt;
                        saveState();
                        renderSessions();
                        return;
                    }
                    if (state.currentAgentId !== s.agentId) selectAgent(s.agentId);
                    selectSession(s.id);
                });
                item.addEventListener('dblclick', () => startRenameSession(item, s));
                a11yRow(item);
                return item;
            }

            /* header 会话下拉：搜索 + 新话题 + 当前对象的历史会话 */
            let sessionMenuQuery = '';

            function renderSessionMenu() {
                if (!els.sessionMenuList) return;
                els.sessionMenuList.innerHTML = '';
                if (!state.currentAgentId) return;
                els.sessionMenuNew.textContent = hasUnsentDraft() ? '继续未发送草稿（本机）' : '新建会话';
                let list = Object.values(getSessionsForAgent(state.currentAgentId)).sort((a, b) => {
                    if (!!a.pinned !== !!b.pinned) return a.pinned ? -1 : 1;
                    return b.updatedAt - a.updatedAt;
                });
                if (sessionMenuQuery) {
                    const q = sessionMenuQuery.toLowerCase();
                    list = list.filter(s => s.title.toLowerCase().includes(q));
                }
                if (!list.length) {
                    els.sessionMenuList.innerHTML = '<div class="empty-hint">没有匹配的会话</div>';
                    return;
                }
                list.forEach(s => els.sessionMenuList.appendChild(renderSessionItem(s)));
            }

            function toggleSessionMenu(open) {
                if (!els.sessionMenu) return;
                const willOpen = open ?? !els.sessionMenu.classList.contains('open');
                if (willOpen && !conversationView()) return;
                els.sessionMenu.classList.toggle('open', willOpen);
                els.sessionMenuBtn.classList.toggle('active', willOpen);
                if (willOpen) {
                    sessionMenuQuery = '';
                    els.sessionMenuSearch.value = '';
                    renderSessionMenu();
                    setTimeout(() => els.sessionMenuSearch.focus(), 60);
                }
            }

            /* ---------- 会话工作目录（metadata.workdir） ---------- */

            function openWorkdirModal() {
                if (state.agents[state.currentAgentId]?.digital) return;
                const session = conversationView();
                if (!session) return;
                els.workdirInput.value = session.pendingWorkdir ?? session.workdir ?? '';
                const lockHint = document.getElementById('workdirLockHint');
                if (lockHint) {
                    // C4：首个任务后目录锁定，提示保存将新建会话
                    const bound = (session.messageCount ?? session.messages.length) > 0;
                    lockHint.style.display = bound ? '' : 'none';
                }
                els.workdirOverlay.classList.add('open');
                setTimeout(() => els.workdirInput.focus(), 60);
            }

            function closeWorkdirModal() {
                els.workdirOverlay.classList.remove('open');
                setTimeout(() => document.getElementById(workspaceView === 'home' ? 'homeWorkdirBtn' : 'workdirChip')?.focus(), 0);
            }

            async function saveSessionWorkdir(clear) {
                const session = conversationView();
                if (!session) return;
                const workdir = clear ? '' : els.workdirInput.value.trim();
                if (session.isDraft) {
                    session.workdir = workdir || null;
                    saveComposer();
                    closeWorkdirModal();
                    renderChatHeader();
                    if (workspaceView === 'home') scheduleTeamRender();
                    showToast(workdir ? '首条消息将使用目录：' + workdir : '已清除草稿目录', 'success');
                    return;
                }
                // C4：首个任务发出后 workdir 与会话绑定——不再修改当前会话，换目录自动新建会话并切换
                const bound = (session.messageCount ?? session.messages.length) > 0;
                const changed = (workdir || null) !== (session.workdir || null);
                if (bound && changed) {
                    closeWorkdirModal();
                    await createSessionWithWorkdir(session.agentId, workdir);
                    return;
                }
                try {
                    await rpcCall('session.set_workdir', { id: session.id, workdir });
                } catch (e) {
                    showToast('设置工作目录失败：' + (e.message || e), 'error');
                    return;
                }
                session.workdir = workdir || null;
                delete session.pendingWorkdir;
                saveSessionState(session.agentId);
                closeWorkdirModal();
                renderChatHeader();
                showToast(workdir ? '工作目录已绑定：' + workdir : '已清除工作目录绑定', 'success');
            }

            /* ---------- 群组协作模板（group.run）与运行记录（run.list） ---------- */

            let runPreset = 'round_robin';
            const RUN_PRESET_HINTS = {
                round_robin: '成员依次发言，后者能看到前者的全部发言',
                debate: '前两个在线成员任正反方交替辩论，最后由管理者（或首成员）裁决',
                pipeline: '自定义步骤流水线，支持 {{prev}} / {{all}} 注入上文'
            };

            function openRunModal() {
                const session = getCurrentSession();
                if (!session || !groupFromKey(session.agentId)) {
                    showToast('请先进入一个群组会话', 'warning');
                    return;
                }
                runPreset = 'round_robin';
                els.runTopicInput.value = '';
                els.runRoundsSelect.value = '2';
                els.runStepsList.innerHTML = '';
                addRunStepRow();
                addRunStepRow();
                applyRunPresetUI();
                els.runOverlay.classList.add('open');
                setTimeout(() => els.runTopicInput.focus(), 60);
            }

            function closeRunModal() { els.runOverlay.classList.remove('open'); }

            function applyRunPresetUI() {
                els.runPresetRow.querySelectorAll('.run-preset').forEach(b =>
                    b.classList.toggle('active', b.dataset.preset === runPreset));
                els.runPresetHint.textContent = RUN_PRESET_HINTS[runPreset] || '';
                const pipeline = runPreset === 'pipeline';
                els.runStepsBox.style.display = pipeline ? '' : 'none';
                els.runTopicInput.style.display = pipeline ? 'none' : '';
                els.runRoundsSelect.parentElement.style.display = pipeline ? 'none' : '';
                els.runTopicInput.placeholder = runPreset === 'debate'
                    ? '辩题，如：是否采用微服务架构'
                    : '主题，如：评审这份方案的可行性';
            }

            function addRunStepRow() {
                const session = getCurrentSession();
                const group = session ? groupFromKey(session.agentId) : null;
                if (!group) return;
                if (els.runStepsList.children.length >= 12) {
                    showToast('最多 12 个步骤', 'warning');
                    return;
                }
                const row = document.createElement('div');
                row.className = 'run-step';

                const head = document.createElement('div');
                head.className = 'run-step-head';
                const idx = els.runStepsList.children.length + 1;
                const title = document.createElement('span');
                title.textContent = '步骤 ' + idx;
                title.className = 'run-step-title';
                const rm = document.createElement('button');
                rm.type = 'button';
                rm.className = 'icon-btn';
                rm.title = '删除步骤';
                rm.innerHTML = ICONS.trash || '✕';
                rm.onclick = () => { row.remove(); renumberRunSteps(); };
                head.appendChild(title);
                head.appendChild(rm);

                const targets = document.createElement('select');
                targets.multiple = true;
                targets.className = 'run-step-targets';
                group.agentIds.forEach(id => {
                    const o = document.createElement('option');
                    o.value = id;
                    o.textContent = groupMemberName(id);
                    targets.appendChild(o);
                });

                const content = document.createElement('textarea');
                content.rows = 2;
                content.placeholder = '这一步的指令，可用 {{prev}} {{all}} 引用上文';
                content.className = 'run-step-content';

                const opts = document.createElement('label');
                opts.className = 'run-step-opts';
                const collect = document.createElement('input');
                collect.type = 'checkbox';
                collect.title = '多目标时，首个成功即收割其余';
                opts.appendChild(collect);
                opts.appendChild(document.createTextNode(' 首个成功即收割'));

                row.appendChild(head);
                row.appendChild(targets);
                row.appendChild(content);
                row.appendChild(opts);
                els.runStepsList.appendChild(row);
            }

            function renumberRunSteps() {
                els.runStepsList.querySelectorAll('.run-step-title').forEach((el, i) => {
                    el.textContent = '步骤 ' + (i + 1);
                });
            }

            async function launchRun() {
                const session = getCurrentSession();
                const group = session && groupFromKey(session.agentId);
                if (!session || !group) return;
                const params = {
                    group_id: group.id,
                    preset: runPreset,
                    session_id: session.id // 复用当前群会话：步骤气泡直接流进本会话
                };
                if (runPreset === 'pipeline') {
                    const steps = [];
                    for (const row of els.runStepsList.querySelectorAll('.run-step')) {
                        const run = [...row.querySelectorAll('.run-step-targets option:checked')].map(o => o.value);
                        const content = row.querySelector('.run-step-content').value.trim();
                        if (!run.length || !content) {
                            showToast('每个步骤都需要选择成员并填写指令', 'warning');
                            return;
                        }
                        steps.push({
                            run: run.length === 1 ? run[0] : run,
                            content,
                            ...(row.querySelector('input[type=checkbox]').checked && run.length > 1
                                ? { collect: 'first' } : {})
                        });
                    }
                    if (!steps.length) { showToast('至少添加一个步骤', 'warning'); return; }
                    params.steps = steps;
                } else {
                    const topic = els.runTopicInput.value.trim();
                    if (!topic) { showToast('请填写主题', 'warning'); els.runTopicInput.focus(); return; }
                    params.topic = topic;
                    params.rounds = parseInt(els.runRoundsSelect.value, 10) || 2;
                }
                els.runLaunch.disabled = true;
                try {
                    const res = await rpcCall('group.run', params, 30000);
                    closeRunModal();
                    showToast('运行已启动（' + (res.run_id || '') + '），步骤将依次出现在本会话', 'success', 2500);
                    // 网关把【模板】主题落成用户消息；对账取回，同时收养可能已派发的首步
                    void syncSessionFromServer(session);
                } catch (e) {
                    showToast('启动失败：' + (e.message || e), 'error');
                } finally {
                    els.runLaunch.disabled = false;
                }
            }

            /* ----- 运行记录（run.list） ----- */

            let runsExpanded = new Set();
            const RUN_STATUS_META = {
                running: ['运行中', 'var(--accent)'],
                completed: ['完成', 'var(--success)'],
                failed: ['失败', 'var(--danger)'],
                timeout: ['超时', 'var(--warning)'],
                cancelled: ['已取消', 'var(--text-tertiary)']
            };

            function openRunsModal() {
                const session = getCurrentSession();
                if (!session) return;
                runsExpanded.clear();
                els.runsOverlay.classList.add('open');
                void refreshRuns();
            }

            function closeRunsModal() { els.runsOverlay.classList.remove('open'); }

            async function refreshRuns() {
                const session = getCurrentSession();
                if (!session) return;
                els.runsList.innerHTML = '<p style="color:var(--text-tertiary);font-size:13px;padding:8px 4px">加载中…</p>';
                let runs;
                try {
                    const res = await rpcCall('run.list', { session_id: session.id, limit: 200 }, 30000);
                    runs = res.runs || [];
                } catch (e) {
                    els.runsList.innerHTML = '<p style="color:var(--danger-text);font-size:13px;padding:8px 4px">加载失败：' +
                        escapeHtml(e.message || String(e)) + '</p>';
                    return;
                }
                if (!runs.length) {
                    els.runsList.innerHTML = '<p style="color:var(--text-tertiary);font-size:13px;padding:8px 4px">本会话暂无编排运行记录</p>';
                    return;
                }
                currentRunsCache = runs;
                renderRunsTree(runs);
            }

            // run-xxx:2 → "步骤 3"；run-xxx:2#1 → "步骤 3 · 分支 2"；agent 委派（@uuid）→ "委派 xxxxxx"
            function runLabelOf(taskId) {
                const m = /^run-[a-z0-9]+:(\d+)(?:#(\d+))?$/.exec(taskId);
                if (m) {
                    return '步骤 ' + (parseInt(m[1], 10) + 1) +
                        (m[2] !== undefined ? ' · 分支 ' + (parseInt(m[2], 10) + 1) : '');
                }
                return '委派 ' + taskId.slice(-6);
            }

            // 顶层行：根 run（parent_task_id 为空）与游离的委派子任务；展开加载子树
            function renderRunsTree(runs) {
                const byParent = new Map();
                for (const r of runs) {
                    const key = r.parent_task_id || '';
                    if (!byParent.has(key)) byParent.set(key, []);
                    byParent.get(key).push(r);
                }
                els.runsList.innerHTML = '';
                const roots = [...(byParent.get('') || [])].sort((a, b) => b.created_at - a.created_at);
                for (const r of roots) els.runsList.appendChild(runRowHtml(r, byParent, 0));
            }

            function runRowHtml(run, byParent, depth) {
                const [label, color] = RUN_STATUS_META[run.status] || [run.status, 'var(--text-tertiary)'];
                const isRoot = !run.parent_task_id;
                const hasKids = (byParent.get(run.task_id) || []).length > 0;
                const expanded = runsExpanded.has(run.task_id);
                const wrap = document.createElement('div');
                wrap.className = 'run-row' + (isRoot ? ' run-root' : '');
                wrap.style.paddingLeft = (depth * 18) + 'px';

                const main = document.createElement('div');
                main.className = 'run-row-main';
                const caret = hasKids
                    ? '<span class="run-caret' + (expanded ? ' open' : '') + '">▸</span>'
                    : '<span class="run-caret" style="visibility:hidden">▸</span>';
                const target = run.target_agent_id
                    ? (run.target_agent_id.startsWith('group:')
                        ? '全体成员' : groupMemberName(run.target_agent_id))
                    : '—';
                const dur = run.ended_at
                    ? ' · ' + formatDuration(Math.max(0, run.ended_at - run.created_at))
                    : '';
                main.innerHTML = caret +
                    '<span class="run-status" style="color:' + color + '">●</span>' +
                    '<span class="run-name">' + escapeHtml(isRoot ? run.task_id : runLabelOf(run.task_id)) + '</span>' +
                    '<span class="run-target">→ ' + escapeHtml(target) + '</span>' +
                    '<span class="run-status-label" style="color:' + color + '">' + label + '</span>' +
                    '<span class="run-time">' + escapeHtml(formatTime(run.created_at) + dur) + '</span>';
                wrap.appendChild(main);

                if (run.error) {
                    const err = document.createElement('div');
                    err.className = 'run-error';
                    err.textContent = run.error;
                    wrap.appendChild(err);
                }
                if (hasKids && expanded) {
                    for (const kid of [...byParent.get(run.task_id)].sort((a, b) => a.created_at - b.created_at)) {
                        wrap.appendChild(runRowHtml(kid, byParent, depth + 1));
                    }
                }
                if (hasKids) {
                    main.addEventListener('click', () => {
                        if (runsExpanded.has(run.task_id)) runsExpanded.delete(run.task_id);
                        else runsExpanded.add(run.task_id);
                        renderRunsTree(currentRunsCache);
                    });
                }
                return wrap;
            }

            let currentRunsCache = [];

            // C4：目录切换 → 新会话直接带新目录创建（session.create 支持 workdir 参数）
            async function createSessionWithWorkdir(agentId, workdir) {
                try {
                    const s = await rpcCall('session.create', {
                        agent_id: agentId,
                        workdir: workdir || undefined,
                        title: workdir ? ('📂 ' + (workdir.split('/').filter(Boolean).pop() || workdir)) : undefined
                    });
                    getSessionsForAgent(agentId)[s.id] = {
                        id: s.id, agentId,
                        title: s.title,
                        workdir: s.workdir || null,
                        messages: [],
                        createdAt: s.created_at,
                        updatedAt: s.updated_at,
                        messageCount: 0
                    };
                    loadedSessions.add(s.id);
                    state.currentSessionId = s.id;
                    saveState();
                    renderSessions();
                    renderSessionMenu();
                    renderChat(false, true);
                    beginSessionCapLoading(getCurrentSession());
                    showToast(workdir ? ('目录已切换，新会话已创建：' + workdir) : '已新建会话', 'success');
                } catch (e) {
                    showToast('新建会话失败：' + (e.message || e), 'error');
                }
            }

            function workdirChipHtml(session) {
                if (state.agents[session.agentId]?.digital) return '';
                const workdir = session.pendingWorkdir || session.workdir;
                const icon = '<svg aria-hidden="true" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor"><path d="M2 4h4l1.5 1.5H14v7H2z"/></svg>';
                return '<button type="button" class="chip chip-workdir" id="workdirChip" title="' +
                    escapeAttr(workdir ? '工作目录，点击修改：' + workdir : '选择智能体的工作目录') + '">' + icon +
                    '<span class="cw-path">' + escapeHtml(workdir || '工作目录') + '</span>' +
                    (session.pendingWorkdir ? ' · 待绑定' : '') + '</button>';
            }

            function bindWorkdirChip() {
                els.headerChips?.querySelector('#workdirChip')?.addEventListener('click', openWorkdirModal);
            }

            function startRenameSession(item, session) {
                const titleEl = item.querySelector('.session-title');
                const input = document.createElement('input');
                input.className = 'session-rename-input';
                input.value = session.title;
                titleEl.replaceWith(input);
                input.focus();
                input.select();
                let finished = false;
                const finish = async (save) => {
                    if (finished) return;
                    finished = true;
                    const title = input.value.trim(), context = syncContext();
                    if (save && title && title !== session.title) {
                        try {
                            await rpcCall('session.rename', { id: session.id, title });
                            const live = findSession(session.id);
                            if (validSync(context) && live) {
                                directoryMutation++; live.title = title; saveState(); requestServerSync(session.id);
                            }
                        } catch (e) { showToast('重命名失败：' + e.message, 'error'); }
                    }
                    renderSessions(); renderChatHeader(); renderSessionMenu();
                };
                input.addEventListener('keydown', (e) => {
                    if (e.key === 'Enter') finish(true);
                    if (e.key === 'Escape') finish(false);
                    e.stopPropagation();
                });
                input.addEventListener('blur', () => finish(true));
                input.addEventListener('click', (e) => e.stopPropagation());
            }

            async function deleteSession(session) {
                const context = syncContext();
                const ok = await confirmModal('删除会话', '确定删除会话「' + session.title + '」？该操作不可恢复。', '删除');
                if (!ok || !validSync(context)) return;
                try {
                    await rpcCall('session.delete', { id: session.id });
                } catch (e) {
                    showToast('删除失败：' + e.message, 'error');
                    return;
                }
                if (!validSync(context)) return;
                directoryMutation++;
                invalidateSession(session.id);
                loadedSessions.delete(session.id);
                const removedDraft = draftKey(state.user?.id, session.agentId, session.id);
                if (composerKey === removedDraft) {
                    clearTimeout(draftSaveTimer);
                    composerKey = null;
                    composerFiles = [];
                    els.messageInput.value = '';
                }
                drafts.delete(removedDraft);
                dropSessionCapabilities(session.agentId, session.id);
                if (state.sessions[session.agentId]) delete state.sessions[session.agentId][session.id];
                if (state.currentSessionId === session.id) {
                    const remaining = Object.values(state.sessions[session.agentId] || {})
                        .sort((a, b) => b.updatedAt - a.updatedAt);
                    state.currentSessionId = remaining.length ? remaining[0].id : null;
                }
                saveState();
                renderSessions();
                renderSessionMenu();
                renderChat(false, true);
            }

            /* ---------- rendering: chat ---------- */

            // 头部标题旁的实时状态圆点；cls 为 null 时隐藏（无会话）
            function setChatStatusDot(cls, title) {
                if (!els.chatStatusDot) return;
                if (!cls) {
                    els.chatStatusDot.style.display = 'none';
                    els.chatStatusDot.title = '';
                    return;
                }
                els.chatStatusDot.className = 'status-dot header-status-dot ' + cls;
                els.chatStatusDot.title = title || '';
                els.chatStatusDot.style.display = '';
            }

            function renderChatHeader() {
                const session = workspaceView === 'chat' ? conversationView() : null;
                document.getElementById('chatIdentity').innerHTML = session && !isGroupKey(session.agentId) ? identityForAgent(state.agents[session.agentId]) : '';
                document.getElementById('newChatBtn').textContent = hasUnsentDraft() ? '继续未发送草稿' : '新建会话';
                document.getElementById('chatActionsMenu').hidden = !session;
                document.getElementById('discardDraftBtn').hidden = !hasUnsentDraft();
                for (const id of ['exportChatBtn', 'clearChatBtn', 'deleteSessionBtn']) document.getElementById(id).hidden = !session || session.isDraft;
                document.getElementById('agentDetailsBtn').hidden = !session || isGroupKey(session.agentId);
                els.searchChatBtn.disabled = !session || session.isDraft;
                if (els.sessionMenuBtn) {
                    els.sessionMenuBtn.style.display = session ? '' : 'none';
                }
                els.chatTitle.style.cursor = '';
                els.chatTitle.onclick = null;
                els.chatTitle.title = '';
                if (!session) {
                    els.chatTitle.textContent = workspaceView === 'home' ? '工作台' : '选择一个智能体开始对话';
                    els.chatSubtitle.textContent = '';
                    els.headerChips.innerHTML = '';
                    setChatStatusDot(null);
                    return;
                }
                const countText = session.isDraft ? '发送首条消息后建立会话' : (session.messageCount ?? session.messages.length) + ' 条';
                const group = groupFromKey(session.agentId);
                if (group) {
                    els.chatTitle.textContent = group.name;
                    els.chatSubtitle.textContent = session.title + ' · ' + countText;
                    els.typingAvatar.textContent = (group.name || '群')[0];
                    els.typingAvatar.classList.remove('is-character');
                    els.typingAvatar.style.background = avatarColor(group.name);
                    els.typingAvatar.style.color = '#fff';
                    const onlineCount = group.agentIds.filter(id => state.agents[id]?.online).length;
                    setChatStatusDot(onlineCount > 0 ? 'online' : 'offline',
                        onlineCount + ' / ' + group.agentIds.length + ' 个成员在线');
                    const chips = [];
                    if (group.managerAgentId) {
                        chips.push('<span class="chip" style="color:var(--warning-text)" title="管理者 agent：@它 可调度群内其他 agent">★ ' + escapeHtml(groupMemberName(group.managerAgentId)) + '</span>');
                    }
                    chips.push('<span class="chip" title="@成员 或 @全体 发消息">' + group.agentIds.length + ' 个成员 · ' +
                        '<span class="agent-status-text ' + (onlineCount ? 'online' : 'offline') + '">' + onlineCount + ' 在线</span></span>');
                    chips.push(workdirChipHtml(session));
                    chips.push('<button class="chip chip-btn" id="runTplChip" title="网关按模板顺序调度群成员：轮流发言 / 辩论 / 流水线">⚡ 协作模板</button>');
                    chips.push('<button class="chip chip-btn" id="runsChip" title="本会话的编排运行记录与派发树">🕘 运行记录</button>');
                    els.headerChips.innerHTML = chips.join('');
                    bindWorkdirChip();
                    els.headerChips.querySelector('#runTplChip')?.addEventListener('click', openRunModal);
                    els.headerChips.querySelector('#runsChip')?.addEventListener('click', openRunsModal);
                    return;
                }
                const agent = state.agents[session.agentId];
                els.chatTitle.textContent = agentDisplayName(agent) || session.agentId;
                els.chatTitle.style.cursor = 'pointer';
                els.chatTitle.title = '查看智能体详情';
                els.chatTitle.onclick = () => openAgentDrawer(session.agentId);
                els.chatSubtitle.textContent = agent?.digital ? employeeDescription(agent.digital) + ' · ' + countText : session.title + ' · ' + countText;
                if (agent?.digital) els.chatTitle.title = '数字员工 · ' + employeeDescription(agent.digital);
                els.typingAvatar.innerHTML = agentAvatarInner(agent, { agentId: session.agentId, decorative: false });
                els.typingAvatar.classList.add('is-character');
                els.typingAvatar.style.background = '';
                const chips = [];
                if (agentBrandHtml(agent)) chips.push(agentBrandHtml(agent));
                const statusClass = agent?.online ? (agent.busy ? 'busy' : 'online') : 'offline';
                const statusText = agent?.online ? (agent.busy ? '忙碌' : '在线') : '离线';
                setChatStatusDot(statusClass, agentDisplayName(agent) + ' · ' + statusText);
                if (agent?.status === 'pending' || agent?.approvalStatus === 'pending') {
                    chips.push('<span class="chip" style="color:var(--warning-text)">待审批</span>');
                } else {
                    // 状态 chip 常显：在线(绿)/忙碌(黄,脉冲)/离线(灰)，一眼可见
                    chips.push('<span class="chip chip-status ' + statusClass + '" title="智能体实时状态">' +
                        '<span class="status-dot ' + statusClass + '"></span>' + statusText + '</span>');
                }
                // 当前模型单独成 chip；command 类 capability 是给斜杠菜单用的，不占展示位
                const model = currentModelOf(agent);
                if (model) {
                    chips.push('<span class="chip chip-model" title="当前模型（/model 切换）">' + escapeHtml(model) + '</span>');
                }
                // C7：会话级命令/技能（项目技能）尚在加载
                if (sessionCapLoading && !sessionCapabilities.has(sessionCapKey(session.agentId, session.id))) {
                    chips.push('<span class="chip" style="color:var(--text-tertiary)" title="智能体正在加载本目录的项目命令与技能">⟳ 正在加载项目技能</span>');
                }
                chips.push(workdirChipHtml(session));
                els.headerChips.innerHTML = chips.join('');
                bindWorkdirChip();
            }

            const MSG_PAGE = 50;

            /* ---------- 智能体形象预设（本机展示偏好） ---------- */
            function presetStorageKey(userId) { return PRESET_STORAGE_PREFIX + encodeURIComponent(userId); }
            function validPresetId(id) { return typeof id === 'string' && colleaguePresets().some(p => p.id === id); }
            function loadPresetMap() {
                const userId = state.user?.id || null;
                if (presetCache.userId === userId) return presetCache.map;
                let map = {};
                if (userId) {
                    try {
                        const parsed = JSON.parse(localStorage.getItem(presetStorageKey(userId)) || '{}');
                        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                            for (const [agentId, presetId] of Object.entries(parsed)) if (validPresetId(presetId)) map[agentId] = presetId;
                        }
                    } catch { map = {}; }
                }
                presetCache = { userId, map };
                return map;
            }
            // 返回当前账号为该智能体选定的预设；未选择或无效时返回 null（由渲染器按 agent_id 给出稳定默认）
            function getColleaguePreset(agentId) {
                if (!state.user?.id || !agentId) return null;
                const id = loadPresetMap()[agentId];
                return Object.hasOwn(loadPresetMap(), agentId) && validPresetId(id) ? id : null;
            }
            // presetId 为 null 表示恢复默认。只改变外观，不改身份、名称、任务或权限
            function setColleaguePreset(agentId, presetId) {
                const userId = state.user?.id;
                if (!userId || !agentId || !Object.hasOwn(state.agents, agentId) || !state.agents[agentId] || isGroupKey(agentId)) return false;
                const owner = state.agents[agentId].owner || state.agents[agentId].owner_id;
                if (owner && owner !== userId) return false;
                if (presetId !== null && !validPresetId(presetId)) return false;
                const map = { ...loadPresetMap() };
                if (presetId === null) delete map[agentId]; else map[agentId] = presetId;
                try {
                    if (Object.keys(map).length) localStorage.setItem(presetStorageKey(userId), JSON.stringify(map));
                    else localStorage.removeItem(presetStorageKey(userId));
                } catch { /* 无法写入时仅本页有效 */ }
                presetCache = { userId, map };
                if (drawerAgentId === agentId) renderAgentDrawer();
                renderTeamPortraits(agentId);
                return true;
            }
            // 全页统一入口：所有人物渲染都经过这里，才能一致地带上本机选择
            function colleaguePortrait(agent, view, options = {}) {
                const preset = options.preset ?? getColleaguePreset(agent?.id || agent?.agent_id);
                return renderColleaguePortrait(agent, view, preset ? { ...options, preset } : options);
            }
            function refreshAgentAvatars(agentId) {
                document.querySelectorAll('[data-agent-avatar]').forEach(node => {
                    const id = node.dataset.agentAvatar;
                    if (agentId && id !== agentId) return;
                    const agent = state.agents[id] || { id, name: id === 'agent-unassigned' ? '智能体' : id };
                    const size = Number(node.dataset.avatarSize) || 30;
                    const html = colleaguePortrait(agent, colleagueView(agent, { connected: wsConnected, synced: agentRegistryReady }),
                        { size, framing: 'avatar' });
                    if (node.innerHTML !== html) node.innerHTML = html;
                });
            }
            function renderTeamPortraits(agentId) {
                refreshAgentAvatars(agentId);
                if (workspaceView === 'home') scheduleTeamRender();
            }

            /* ---------- 工作台：我的智能体团队 ---------- */
            const STATUS_ORDER = { waiting: 0, working: 1, busy: 2, idle: 3, unknown: 4, reconnecting: 4, offline: 5 };
            let teamRenderTimer = null;
            let homeBrowse = { owner: null, query: '', status: 'all', waitingLimit: 4, runningLimit: 6 };
            function homeBrowseState() {
                const owner = state.user?.id || null;
                if (homeBrowse.owner !== owner) homeBrowse = { owner, query: '', status: 'all', waitingLimit: 4, runningLimit: 6 };
                return homeBrowse;
            }
            function setHomeAgentSearch(value) {
                if (typeof value !== 'string') return false;
                homeBrowseState().query = value.slice(0, 160);
                scheduleTeamRender(); return true;
            }
            function setHomeAgentStatus(value) {
                if (!['all', 'online', 'working', 'waiting', 'offline', 'unknown'].includes(value)) return false;
                homeBrowseState().status = value;
                scheduleTeamRender(); return true;
            }
            function filterHomeAgents(agents, views, query, status) {
                const normalize = value => String(value || '').normalize('NFKC').toLocaleLowerCase();
                const words = normalize(query).trim().split(/\s+/).filter(Boolean);
                return agents.filter(agent => {
                    const view = views.get(agent.id);
                    if (status === 'online' && view.presence !== 'online') return false;
                    if (status === 'working' && !['working', 'busy'].includes(view.status)) return false;
                    if (status === 'waiting' && view.status !== 'waiting') return false;
                    if (status === 'offline' && view.presence !== 'offline') return false;
                    if (status === 'unknown' && !['unknown', 'reconnecting'].includes(view.presence)) return false;
                    if (!words.length) return true;
                    const capabilities = (Array.isArray(agent.capabilities) ? agent.capabilities : []).map(c =>
                        typeof c === 'string' ? c : [c?.name, c?.description, c?.type].filter(Boolean).join(' '));
                    const haystack = normalize([agent.id, agent.name, agent.nickname, agent.brandName, agent.brandId,
                        view.name, view.role, view.device, agent.digital && employeeDescription(agent.digital), ...capabilities].filter(Boolean).join(' '));
                    return words.every(word => haystack.includes(word));
                });
            }
            function setHomeTaskLimit(status, action) {
                if (!['waiting', 'running'].includes(status) || !['more', 'less'].includes(action)) return false;
                const browse = homeBrowseState(), key = status + 'Limit';
                browse[key] = action === 'less' ? (status === 'waiting' ? 4 : 6) : Math.min(10000, browse[key] + 20);
                renderDashboard(); return true;
            }
            function homeTaskListHtml(tasks, status) {
                const browse = homeBrowseState(), initial = status === 'waiting' ? 4 : 6;
                const limit = browse[status + 'Limit'], shown = tasks.slice(0, limit);
                if (!tasks.length) {
                    if (taskSummarySync.stale) return '<p class="home-empty home-load-error">任务概况暂时无法更新。</p>' +
                        '<button type="button" class="home-text-action" data-retry-task-summary data-key="retry-' + status + '"' +
                        (!wsConnected || taskSummaryRunning || taskSummaryTimer ? ' disabled' : '') + '>重试同步</button>';
                    return '<p class="home-empty">' + (!wsConnected ? '连接后显示任务概况。' : !taskSummarySync.synced ? '正在同步…'
                        : status === 'waiting' ? '目前没有等待你确认的事。' : '没有运行中的任务。') + '</p>';
                }
                let html = shown.map(t => summaryItemHtml(t, { compact: status === 'running' })).join('');
                if (tasks.length > initial) {
                    html += '<div class="home-task-pages"><span>' + shown.length + ' / ' + tasks.length + ' 项</span>' +
                        (shown.length < tasks.length ? '<button type="button" class="home-text-action" data-task-list="' + status + '" data-task-action="more" data-key="task-more-' + status + '">再显示 ' + Math.min(20, tasks.length - shown.length) + ' 项</button>' : '') +
                        (limit > initial ? '<button type="button" class="home-text-action" data-task-list="' + status + '" data-task-action="less" data-key="task-less-' + status + '">收起</button>' : '') + '</div>';
                }
                return html;
            }

            function setWorkspaceView(view) {
                directChat.close();
                workspaceView = view === 'chat' ? 'chat' : 'home';
                state.workspaceView = workspaceView;
            }

            function teamViewMode() {
                if (state.teamView === 'grid' || state.teamView === 'list') return state.teamView;
                return window.innerWidth <= 768 ? 'list' : 'grid';
            }

            // 事件频繁（流式输出、上下线）时合并成一次重绘
            function scheduleTeamRender() {
                if (teamRenderTimer) return;
                teamRenderTimer = setTimeout(() => {
                    teamRenderTimer = null;
                    if (workspaceView === 'home') renderDashboard();
                    if (drawerAgentId) renderAgentDrawer();
                }, 120);
            }

            function teamAgents() {
                return Object.values(state.agents).filter(a => a && a.id && !isGroupKey(a.id));
            }

            // 人物状态的任务证据：全局摘要在前，本页已知的终态在后（终态优先，避免摘要滞后时误显示“在工作”）
            function colleagueTasks() {
                const tasks = [];
                for (const t of globalTaskSummaries.values()) {
                    if (t.agent_id && !isGroupKey(t.agent_id)) tasks.push(t);
                }
                for (const t of pendingTasks.values()) {
                    if (!t.agentId || isGroupKey(t.agentId)) continue;
                    tasks.push({ task_id: t.taskId, agent_id: t.agentId, session_id: t.sessionId, done: !!t.done,
                        status: t.done ? 'completed' : (t.waitingForInput ? 'waiting' : 'running'), created_at: t.startTime });
                }
                return tasks;
            }

            function summaryTime(t) {
                const v = t.updated_at ?? t.created_at;
                const n = typeof v === 'number' ? v : Date.parse(v);
                return Number.isFinite(n) ? n : 0;
            }

            function teamStatusHtml(view) {
                return '<span class="team-status status-' + view.status + '"><span class="team-status-ico" aria-hidden="true"></span>' +
                    (view.stale ? '<span class="team-stale">上次已知</span>' : '') +
                    '<strong>' + escapeHtml(view.label) + '</strong>' +
                    (view.waitingCount > 1 ? '<span class="team-status-extra">' + view.waitingCount + ' 项</span>' : '') + '</span>';
            }

            function taskSessionTitle(task) {
                const session = findSession(task.session_id || task.sessionId);
                return session ? session.title : '尚未在本页打开的会话';
            }

            function summaryItemHtml(t, { compact = false } = {}) {
                const agent = state.agents[t.agent_id];
                const group = t.group_id ? groupFromKey(groupKeyOf(t.group_id)) : null;
                const waiting = t.status === 'waiting';
                const who = agent ? agentDisplayName(agent) : (group ? group.name : '智能体');
                const portrait = agent
                    ? agentAvatarInner(agent, { size: compact ? 32 : 36 })
                    : '<span class="home-task-ico" aria-hidden="true"></span>';
                const time = summaryTime(t);
                const stateText = waiting ? '等你确认' + (t.waiting_count > 1 ? ' ' + t.waiting_count + ' 项' : '') : '运行中';
                return '<button type="button" class="home-task kind-' + (waiting ? 'waiting' : 'running') + '" data-summary-task="' + escapeAttr(t.task_id) + '" data-key="sum-' + escapeAttr(t.task_id) + '"' +
                    ' aria-label="' + escapeAttr([taskSessionTitle(t), who, stateText, time ? relativeTime(time) : '', waiting ? '打开对话处理' : '打开对话'].filter(Boolean).join('，')) + '">' +
                    portrait +
                    '<span class="home-task-text"><strong class="home-task-title">' + escapeHtml(taskSessionTitle(t)) + '</strong>' +
                        '<span class="home-task-sub"><span class="home-task-state">' + stateText + '</span>' +
                        '<span>' + escapeHtml(who) + (group && agent ? ' · ' + escapeHtml(group.name) : '') + '</span>' +
                        (time ? '<span>' + relativeTime(time) + '</span>' : '') + '</span>' +
                    '</span><span class="home-task-go" aria-hidden="true">' + (waiting ? '去处理' : '›') + '</span></button>';
            }

            function sessionRowHtml(sx, { peek = false } = {}) {
                const count = sx.messageCount ?? sx.messages?.length ?? 0;
                const preview = sessionPreview(sx);
                const peekState = drawerPeeks.get(sx.id);
                let peekHtml = '';
                if (peekState === 'loading') peekHtml = '<div class="ws-peek">正在读取最近回复…</div>';
                else if (peekState === 'error') peekHtml = '<div class="ws-peek is-error">读取失败，请打开对话查看。</div>';
                else if (peekState === 'shown') {
                    const last = lastAssistantText(sx);
                    peekHtml = '<div class="ws-peek' + (last?.error ? ' is-error' : '') + '">' +
                        (last ? (last.error ? '出错：' : '') + escapeHtml(last.text || '（回复没有文字内容）') : '这个会话还没有智能体回复。') + '</div>';
                }
                return '<div class="ws-session">' +
                    '<button type="button" class="ws-session-main" data-session-open="' + escapeAttr(sx.id) + '" data-target="' + escapeAttr(sx.agentId) + '" data-key="open-' + escapeAttr(sx.id) + '">' +
                        '<strong>' + escapeHtml(sx.title || '会话') + '</strong>' +
                        '<span>' + relativeTime(sx.updatedAt || 0) + ' · ' + count + ' 条' + (preview ? ' · ' + escapeHtml(preview) : '') + '</span>' +
                    '</button>' +
                    (peek && count ? '<button type="button" class="ws-peek-btn" data-session-peek="' + escapeAttr(sx.id) + '" data-key="peek-' + escapeAttr(sx.id) + '" aria-expanded="' + (peekState === 'shown') + '">' + (peekState === 'shown' ? '收起' : '最近回复') + '</button>' : '') +
                    peekHtml + '</div>';
            }

            function teamCardTaskLine(agent, view) {
                if (view.task) {
                    const title = taskSessionTitle(view.task);
                    const time = summaryTime(view.task);
                    return '<span class="team-card-task is-live">' + escapeHtml(title) + (time ? '<span class="team-card-time">' + relativeTime(time) + '</span>' : '') + '</span>';
                }
                const latest = Object.values(state.sessions[agent.id] || {}).sort((x, y) => (y.updatedAt || 0) - (x.updatedAt || 0))[0];
                if (latest) return '<span class="team-card-task">' + escapeHtml(latest.title || '会话') + '<span class="team-card-time">' + relativeTime(latest.updatedAt || 0) + '</span></span>';
                return '<span class="team-card-task is-empty">尚无对话</span>';
            }

            function renderDashboard() {
                const home = document.getElementById('emptyState');
                const focusKey = home && home.contains(document.activeElement) ? document.activeElement?.dataset?.key : null;
                const agents = teamAgents();
                const tasks = colleagueTasks();
                const viewOpts = { tasks, connected: wsConnected, synced: agentRegistryReady };
                const views = new Map(agents.map(a => [a.id, colleagueView(a, viewOpts)]));
                const browse = homeBrowseState();
                const registryLoading = agentRegistryRequest && validSync(agentRegistryRequest.context);
                const onboarding = agents.length === 0 && agentRegistryReady && !agentRegistryError && !registryLoading;

                const h = new Date().getHours();
                const slot = h < 6 ? '夜深了' : h < 12 ? '早上好' : h < 14 ? '中午好' : h < 18 ? '下午好' : h < 23 ? '晚上好' : '夜深了';
                const name = currentUserName();
                els.dashGreeting.textContent = name ? (slot + '，' + name) : '欢迎使用 YwMatrix';
                document.getElementById('dashDescription').textContent = onboarding
                    ? '先接入一台设备，再把任务交给智能体。'
                    : agentRegistryError && !agents.length ? 'Agent 列表暂时无法读取，请重试。'
                    : !agents.length ? (wsConnected ? '正在读取已接入的 Agent…' : '连接后读取已接入的 Agent。') : '选择一位智能体，交代一项任务。';
                document.getElementById('dashOnboarding').hidden = !onboarding;

                // 同步状态：断线显示上次已知；任务概况同步失败时保留旧数据并标明
                const note = document.getElementById('homeSyncNote');
                let noteText = '';
                if (!wsConnected && state.user) noteText = '正在重新连接，以下为上次已知状态。';
                else if (taskSummarySync.stale) noteText = '任务概况暂未更新' + (taskSummarySync.at ? '（上次同步 ' + relativeTime(taskSummarySync.at) + '）' : '') +
                    (/method|not found|-32601/i.test(taskSummarySync.error) ? '：网关暂不支持全局任务概况' : '') + '。';
                note.textContent = noteText;
                note.hidden = !noteText;
                const retry = document.getElementById('homeSyncRetry');
                retry.hidden = !taskSummarySync.stale;
                retry.disabled = !wsConnected || taskSummaryRunning || !!taskSummaryTimer;

                // 需要你处理：全局等待确认的任务；摘要不含确认凭据，点击进入原对话处理
                const waiting = [...globalTaskSummaries.values()].filter(t => t.status === 'waiting').sort((x, y) => summaryTime(y) - summaryTime(x));
                const attention = document.getElementById('dashTasks');
                const waitingTotal = Math.max(taskSummaryCounts.waiting || 0, waiting.length);
                document.getElementById('homeAttentionCount').textContent = waitingTotal ? String(waitingTotal) : '';
                attention.innerHTML = homeTaskListHtml(waiting, 'waiting');

                // 交代任务：唯一的输入区放在这里，收件人用本地草稿，发送才建立会话
                const select = document.getElementById('homeRecipient');
                const recipient = state.agents[state.currentAgentId] && !isGroupKey(state.currentAgentId) ? state.agents[state.currentAgentId] : null;
                const sorted = agents.slice().sort((x, y) => (STATUS_ORDER[views.get(x.id).status] ?? 9) - (STATUS_ORDER[views.get(y.id).status] ?? 9)
                    || views.get(x.id).name.localeCompare(views.get(y.id).name, 'zh'));
                select.innerHTML = '<option value="">' + (agents.length ? '选择智能体…' : '还没有可交办的智能体') + '</option>' +
                    sorted.map(a => '<option value="' + escapeAttr(a.id) + '"' + (recipient?.id === a.id ? ' selected' : '') + '>' +
                        escapeHtml(views.get(a.id).name + (a.digital ? '（数字员工）' : '') + ' · ' + views.get(a.id).label) + '</option>').join('');
                select.disabled = !agents.length;
                const rview = recipient ? views.get(recipient.id) : null;
                document.getElementById('homeRecipientPortrait').innerHTML = recipient ? agentAvatarInner(recipient, { size: 32 }) : '';
                document.getElementById('homeRecipientStatus').innerHTML = rview ? teamStatusHtml(rview) : '';
                const draft = recipient ? conversationView() : null;
                const workdirBtn = document.getElementById('homeWorkdirBtn');
                workdirBtn.hidden = !draft?.isDraft || !!recipient?.digital;
                if (draft?.isDraft) {
                    workdirBtn.textContent = '工作目录：' + (draft.workdir || '智能体默认目录');
                    workdirBtn.title = '设置首条消息使用的工作目录';
                }

                // 团队卡片：真实智能体与真实状态；外观按 agent_id 固定
                const mode = teamViewMode();
                document.querySelectorAll('[data-team-view]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.teamView === mode)));
                document.getElementById('homeTeamCount').textContent = agents.length ? String(agents.length) : '';
                document.getElementById('homeTeamHint').hidden = !agents.length;
                const queryInput = document.getElementById('homeAgentSearch');
                if (document.activeElement !== queryInput) queryInput.value = browse.query;
                document.getElementById('homeAgentStatus').value = browse.status;
                const filtering = !!browse.query || browse.status !== 'all';
                const visible = filterHomeAgents(sorted, views, browse.query, browse.status);
                const clearFilters = home.querySelector('[data-clear-agent-filters]');
                if (clearFilters) clearFilters.hidden = !filtering;
                document.getElementById('homeAgentResultCount').textContent = filtering ? '找到 ' + visible.length + ' / ' + agents.length + ' 个' : '';
                const list = els.dashRecent;
                list.className = 'team-cards mode-' + mode;
                if (!visible.some(a => a.id === teamFocusId)) teamFocusId = visible[0]?.id || null;
                // Keep the retry control outside the frequently rebuilt cards so
                // background task updates do not remove it during a click.
                document.getElementById('homeAgentRegistryNote').hidden = !agentRegistryError;
                document.getElementById('homeAgentRegistryMessage').textContent = agentRegistryError
                    ? 'Agent 列表读取失败' + (agents.length ? '，以下记录可能不完整。' : '。') : '';
                document.getElementById('homeAgentRegistryRetry').disabled = !wsConnected || !!registryLoading;
                list.innerHTML = (visible.length ? visible.map(a => {
                    const v = views.get(a.id);
                    const isRecipient = recipient?.id === a.id;
                    const active = teamFocusId === a.id;
                    const detail = a.digital ? employeeDescription(a.digital) : v.device;
                    const label = [v.stale ? '上次已知状态' : '', v.name, a.digital ? '数字员工' : '个人智能体，仅自己可见', v.role !== v.name ? v.role : '', detail, v.label, isRecipient ? '当前收件人' : ''].filter(Boolean).join('，');
                    return '<div class="team-card-item" role="listitem">' +
                        '<button type="button" class="team-card status-' + v.status + (isRecipient ? ' is-recipient' : '') + (drawerAgentId === a.id ? ' is-open' : '') + '"' +
                            ' data-team-agent="' + escapeAttr(a.id) + '" data-key="team-' + escapeAttr(a.id) + '" tabindex="' + (active ? 0 : -1) + '" aria-haspopup="dialog" aria-label="' + escapeAttr(label) + '">' +
                            (mode === 'grid' ? colleaguePortrait(a, v, { size: 64 }) : agentAvatarInner(a, { size: 40 })) +
                            '<span class="team-card-body">' +
                                '<span class="team-card-name identity-title"><strong>' + escapeHtml(v.name) + '</strong>' + identityForAgent(a) + '</span>' +
                                '<span class="team-card-meta">' + agentBrandHtml(a) + '<span class="team-card-device" title="' + escapeAttr(detail) + '">' + escapeHtml(detail) + '</span></span>' +
                                teamStatusHtml(v) + teamCardTaskLine(a, v) +
                            '</span></button>' +
                        '<button type="button" class="team-card-assign" data-assign-agent="' + escapeAttr(a.id) + '" data-key="assign-' + escapeAttr(a.id) + '" tabindex="' + (active ? 0 : -1) + '"' +
                            ' aria-label="交办任务给 ' + escapeAttr(v.name) + '"' + (isRecipient ? ' aria-pressed="true"' : '') + '>' + (isRecipient ? '已选' : '交办') + '</button>' +
                        '</div>';
                }).join('') : agents.length ? '<div class="home-empty">没有匹配的 Agent。<button type="button" class="home-text-action" data-clear-agent-filters data-key="agent-empty-clear">清除筛选</button></div>'
                    : agentRegistryError ? '' : '<p class="home-empty">' + (onboarding ? '还没有智能体。接入设备并完成审批后，它们会出现在这里。' : wsConnected ? '正在读取已接入的 Agent…' : '连接后读取已接入的 Agent。') + '</p>');

                // 进行中：全局运行中的任务（不含输出内容）
                const running = [...globalTaskSummaries.values()].filter(t => t.status === 'running').sort((x, y) => summaryTime(y) - summaryTime(x));
                const runningTotal = Math.max(taskSummaryCounts.running || 0, running.length);
                document.getElementById('homeOngoingCount').textContent = runningTotal ? String(runningTotal) : '';
                document.getElementById('dashOngoing').innerHTML = homeTaskListHtml(running, 'running');

                // 协作：沿用群组与 group.run / run.list，入口进入群聊
                const groups = Object.values(state.groups || {}).filter(g => g && g.id).slice(0, 3);
                document.getElementById('dashGroups').innerHTML = groups.length
                    ? groups.map(g => {
                        const ids = g.agentIds || [];
                        const online = ids.filter(id => state.agents[id]?.online).length;
                        return '<button type="button" class="home-row" data-open-group="' + escapeAttr(g.id) + '" data-key="group-' + escapeAttr(g.id) + '">' +
                            '<span class="home-row-faces" aria-hidden="true">' + ids.slice(0, 4).map(id => state.agents[id] ? agentAvatarInner(state.agents[id], { size: 24 }) : '').join('') + '</span>' +
                            '<span class="home-row-text"><strong>' + escapeHtml(g.name || '群组') + '</strong><span>' + ids.length + ' 位成员 · ' + online + ' 位在线</span></span></button>';
                    }).join('')
                    : '<p class="home-empty">还没有群组。在左侧「群组」中新建，可让多位智能体协作。</p>';

                // 最近对话：真实会话元数据
                const recentSessions = Object.values(state.sessions).flatMap(byTarget => Object.values(byTarget))
                    .filter(sx => state.agents[sx.agentId] || groupFromKey(sx.agentId))
                    .sort((x, y) => (y.updatedAt || 0) - (x.updatedAt || 0)).slice(0, 6);
                document.getElementById('dashSessions').innerHTML = recentSessions.length
                    ? recentSessions.map(sx => '<button type="button" class="home-row" data-session-open="' + escapeAttr(sx.id) + '" data-target="' + escapeAttr(sx.agentId) + '" data-key="recent-' + escapeAttr(sx.id) + '">' +
                        (isGroupKey(sx.agentId) || !state.agents[sx.agentId] ? targetAvatarHtml(sx.agentId) : agentAvatarInner(state.agents[sx.agentId], { size: 28 })) +
                        '<span class="home-row-text"><strong>' + escapeHtml(sx.title || '会话') + '</strong><span>' + escapeHtml(targetDisplayName(sx.agentId)) + ' · ' + relativeTime(sx.updatedAt || 0) + '</span></span></button>').join('')
                    : '<p class="home-empty">还没有对话。选好智能体，就能交代第一项任务。</p>';

                if (focusKey) {
                    const previous = home.querySelector('[data-key="' + CSS.escape(focusKey) + '"]');
                    if (previous) previous.focus();
                    else if (/^task-(more|less)-/.test(focusKey)) document.getElementById(focusKey.endsWith('waiting') ? 'homeAttentionTitle' : 'homeOngoingTitle').focus();
                    else if (/^(team-|agent-)/.test(focusKey)) queryInput.focus();
                }
            }

            // 工作台收件人：只切换本地草稿，停留在工作台
            function selectHomeRecipient(agentId, { focus = true } = {}) {
                if (!agentId || !state.agents[agentId] || isGroupKey(agentId)) return false;
                closeCmdMenu();
                state.currentAgentId = agentId;
                state.currentSessionId = null;
                state.homeAgentId = agentId;
                teamFocusId = agentId;
                setWorkspaceView('home');
                if (focus) composerFocusKey = draftKey(state.user?.id, agentId, 'draft');
                saveState();
                renderAgents();
                renderSessions();
                renderChat(false, true);
                warmLocalDraft(agentId);
                syncChatChrome();
                if (focus && !draftLoading && composerKey === composerFocusKey) {
                    const key = composerFocusKey; composerFocusKey = null;
                    setTimeout(() => { if (composerKey === key && !draftLoading) els.messageInput.focus(); }, 0);
                }
                return true;
            }

            function clearHomeRecipient() {
                state.currentAgentId = null;
                state.currentSessionId = null;
                setWorkspaceView('home');
                saveState();
                renderAgents(); renderSessions(); renderChat(); syncChatChrome();
            }

            // 返回工作台：保留当前智能体作为收件人（群组则沿用上次的工作台收件人）
            function goHome() {
                const current = state.currentAgentId;
                const recipient = current && !isGroupKey(current) && state.agents[current] ? current
                    : (state.homeAgentId && state.agents[state.homeAgentId] ? state.homeAgentId : null);
                closeCmdMenu();
                toggleChatSearch(false);
                toggleSessionMenu(false);
                state.currentAgentId = recipient;
                state.currentSessionId = null;
                if (recipient) state.homeAgentId = recipient;
                setWorkspaceView('home');
                saveState();
                renderAgents(); renderSessions(); renderChat(); syncChatChrome();
                setSidebarOpen(false);
                if (recipient) warmLocalDraft(recipient);
                requestTaskSummarySync();
            }

            function openConversation(agentId, sessionId) {
                if (!agentId || !sessionId) return;
                closeDrawer();
                if (state.currentAgentId !== agentId) {
                    state.currentAgentId = agentId;
                    renderAgents();
                }
                selectSession(sessionId);
                if (window.innerWidth <= 768) setSidebarOpen(false);
            }

            // 摘要只有会话定位信息：找到（必要时刷新目录后再找）真实会话，进入原对话里的确认卡处理
            async function openTaskSummary(taskId) {
                const summary = globalTaskSummaries.get(taskId);
                if (!summary?.session_id) return;
                let session = findSession(summary.session_id);
                if (!session && wsConnected) {
                    const context = syncContext();
                    await syncAllSessions({ force: true });
                    if (!validSync(context)) return;
                    session = findSession(summary.session_id);
                }
                if (!session) {
                    showToast('暂时找不到这项任务所在的会话，请稍后重试', 'warning');
                    requestTaskSummarySync();
                    return;
                }
                openConversation(session.agentId, session.id);
            }

            // 每张卡片包在各自的定位容器里，offsetTop 恒为 0；按视觉位置统计第一行的卡片数
            function teamCardColumns(cards) {
                if (teamViewMode() === 'list' || !cards.length) return 1;
                const top = cards[0].getBoundingClientRect().top;
                return Math.max(1, cards.filter(card => Math.abs(card.getBoundingClientRect().top - top) < 4).length);
            }

            function bindTeamHomeEvents() {
                const home = document.getElementById('emptyState');
                home.addEventListener('click', e => {
                    const t = e.target.closest('button');
                    if (!t || t.disabled || !home.contains(t)) return;
                    if (t.dataset.teamAgent) { teamFocusId = t.dataset.teamAgent; openAgentDrawer(t.dataset.teamAgent); }
                    else if (t.dataset.assignAgent) selectHomeRecipient(t.dataset.assignAgent);
                    else if (t.dataset.summaryTask) void openTaskSummary(t.dataset.summaryTask);
                    else if (t.dataset.sessionOpen) openConversation(t.dataset.target, t.dataset.sessionOpen);
                    else if (t.dataset.openGroup) selectAgent(groupKeyOf(t.dataset.openGroup));
                    else if (t.dataset.teamView) { state.teamView = t.dataset.teamView; saveState(); renderDashboard(); }
                    else if (t.id === 'homeWorkdirBtn') openWorkdirModal();
                    else if ('clearAgentFilters' in t.dataset) {
                        const browse = homeBrowseState(); browse.query = ''; browse.status = 'all';
                        document.getElementById('homeAgentSearch').value = '';
                        renderDashboard(); document.getElementById('homeAgentSearch').focus();
                    } else if (t.dataset.taskList) setHomeTaskLimit(t.dataset.taskList, t.dataset.taskAction);
                    else if ('retryTaskSummary' in t.dataset) { requestTaskSummarySync(); renderDashboard(); }
                    else if ('retryAgentRegistry' in t.dataset) { void syncAgentRegistry(); }
                });
                document.getElementById('homeAgentSearch').addEventListener('input', e => setHomeAgentSearch(e.target.value));
                document.getElementById('homeAgentStatus').addEventListener('change', e => setHomeAgentStatus(e.target.value));
                document.getElementById('homeRecipient').addEventListener('change', e => {
                    const id = e.target.value;
                    if (id) selectHomeRecipient(id, { focus: false }); else clearHomeRecipient();
                });
                // 团队卡片：漫游 tabindex，方向键移动，Enter 打开工位
                els.dashRecent.addEventListener('keydown', e => {
                    const cards = [...els.dashRecent.querySelectorAll('.team-card')];
                    const i = cards.indexOf(document.activeElement);
                    if (i < 0) return;
                    const cols = teamCardColumns(cards);
                    let j = i;
                    if (e.key === 'ArrowRight') j = Math.min(cards.length - 1, i + 1);
                    else if (e.key === 'ArrowLeft') j = Math.max(0, i - 1);
                    else if (e.key === 'ArrowDown') j = Math.min(cards.length - 1, i + cols);
                    else if (e.key === 'ArrowUp') j = Math.max(0, i - cols);
                    else if (e.key === 'Home') j = 0;
                    else if (e.key === 'End') j = cards.length - 1;
                    else return;
                    e.preventDefault();
                    els.dashRecent.querySelectorAll('.team-card, .team-card-assign').forEach(el => { el.tabIndex = -1; });
                    cards[j].tabIndex = 0;
                    const assign = cards[j].parentElement?.querySelector('.team-card-assign');
                    if (assign) assign.tabIndex = 0;
                    teamFocusId = cards[j].dataset.teamAgent;
                    cards[j].focus();
                });
                els.drawerBody.addEventListener('click', e => {
                    const t = e.target.closest('button');
                    if (!t || t.disabled || !drawerAgentId) return;
                    const agentId = drawerAgentId;
                    if (t.dataset.wsTab) {
                        drawerTab = t.dataset.wsTab;
                        renderAgentDrawer();
                        els.drawerBody.querySelector('[data-ws-tab="' + drawerTab + '"]')?.focus();
                    } else if ('drawerAssign' in t.dataset) {
                        closeDrawer();
                        selectHomeRecipient(agentId);
                    } else if ('drawerContinue' in t.dataset) {
                        const latest = Object.values(state.sessions[agentId] || {}).sort((x, y) => (y.updatedAt || 0) - (x.updatedAt || 0))[0];
                        if (latest) openConversation(agentId, latest.id);
                    } else if (t.dataset.summaryTask) {
                        void openTaskSummary(t.dataset.summaryTask);
                    } else if (t.dataset.sessionOpen) {
                        openConversation(t.dataset.target, t.dataset.sessionOpen);
                    } else if (t.dataset.sessionPeek) {
                        void peekSession(t.dataset.sessionPeek);
                    } else if (t.id === 'nicknameSaveBtn') {
                        void saveDrawerNickname();
                    } else if (t.dataset.presetFilter) {
                        drawerPresetFilter = t.dataset.presetFilter;
                        renderAgentDrawer();
                    } else if ('presetReset' in t.dataset) {
                        setColleaguePreset(agentId, null);
                        els.drawerBody.querySelector('.preset-input:checked')?.focus();
                    }
                });
                els.drawerBody.addEventListener('change', e => {
                    const input = e.target;
                    if (!drawerAgentId || !input.classList?.contains('preset-input') || !input.checked) return;
                    setColleaguePreset(drawerAgentId, input.value);
                });
                // 其他标签页修改同一账号的形象偏好时同步刷新
                window.addEventListener('storage', e => {
                    if (e.key && e.key !== presetStorageKey(state.user?.id || '')) return;
                    presetCache = { userId: null, map: {} };
                    if (drawerAgentId) renderAgentDrawer();
                    renderTeamPortraits();
                });
                els.drawerBody.addEventListener('keydown', e => {
                    if (e.target.id === 'nicknameInput' && e.key === 'Enter' && !e.isComposing) { e.preventDefault(); void saveDrawerNickname(); return; }
                    if (e.target.getAttribute('role') !== 'tab' || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
                    e.preventDefault();
                    const order = ['current', 'history', 'profile'];
                    const i = order.indexOf(drawerTab);
                    drawerTab = e.key === 'Home' ? order[0] : e.key === 'End' ? order[2]
                        : order[(i + (e.key === 'ArrowRight' ? 1 : order.length - 1)) % order.length];
                    renderAgentDrawer();
                    els.drawerBody.querySelector('[data-ws-tab="' + drawerTab + '"]')?.focus();
                });
            }

            /* ---------- 全局任务摘要（task.list / task.changed） ---------- */
            function resetTaskSummaries() {
                homeBrowse = { owner: null, query: '', status: 'all', waitingLimit: 4, runningLimit: 6 };
                agentRegistryError = ''; agentRegistryRequest = null;
                globalTaskSummaries.clear();
                taskSummaryCounts = { running: 0, waiting: 0 };
                taskSummaryVersion = '';
                Object.assign(taskSummarySync, { synced: false, stale: false, at: 0, error: '' });
                clearTimeout(taskSummaryTimer); taskSummaryTimer = null;
                taskSummaryAgain = false;
            }

            // 80ms 合并 + 单飞：task.changed 突发时只拉一次
            function requestTaskSummarySync() {
                if (!wsConnected || !state.user?.id) return;
                if (taskSummaryRunning) { taskSummaryAgain = true; return; }
                if (taskSummaryTimer) return;
                taskSummaryTimer = setTimeout(() => {
                    taskSummaryTimer = null;
                    void syncTaskSummaries();
                }, 80);
            }

            async function fetchTaskSummarySnapshot(context) {
                for (let attempt = 0; attempt < 2; attempt++) {
                    const tasks = [];
                    let cursor = null, version = null, counts = null, restart = false;
                    for (let page = 0; page < 50; page++) {
                        const params = { status: 'active', limit: 200 };
                        if (cursor) params.cursor = cursor;
                        else if (attempt === 0 && taskSummaryVersion && taskSummarySync.synced) params.if_version = taskSummaryVersion;
                        let res;
                        try { res = await rpcCall('task.list', params); }
                        catch (e) {
                            // 游标过期（error.data.reason = cursor_expired）：丢弃已取的分页，从头重来一次；
                            // 旧网关不带 reason 时，分页中途的错误同样只重来一次
                            if (cursor && (e?.data?.reason === 'cursor_expired' || attempt === 0)) { restart = true; break; }
                            throw e;
                        }
                        if (!validSync(context)) return null;
                        if (res?.not_modified && !cursor) return { notModified: true, version: res.version || taskSummaryVersion, counts: res.counts };
                        if (res?.not_modified || (version && res?.version && res.version !== version)) { restart = true; break; }
                        version = res?.version || version;
                        counts = res?.counts || counts;
                        tasks.push(...(Array.isArray(res?.tasks) ? res.tasks : []));
                        if (!res?.next_cursor) return { tasks, counts, version };
                        cursor = res.next_cursor;
                    }
                    if (!restart) throw new Error('任务列表分页过多');
                }
                throw new Error('任务列表在同步期间持续变化，请稍后重试');
            }

            function applyTaskSummarySnapshot(snapshot) {
                if (!snapshot.notModified) {
                    const next = new Map();
                    for (const t of snapshot.tasks) {
                        if (!t || !t.task_id || !t.session_id || (t.status !== 'running' && t.status !== 'waiting')) continue;
                        next.set(t.task_id, { task_id: t.task_id, session_id: t.session_id, agent_id: t.agent_id || '',
                            group_id: t.group_id || null, parent_task_id: t.parent_task_id || null,
                            created_at: t.created_at, updated_at: t.updated_at, status: t.status,
                            waiting_count: Number.isFinite(t.waiting_count) ? t.waiting_count : (t.status === 'waiting' ? 1 : 0) });
                    }
                    globalTaskSummaries.clear();
                    for (const [id, t] of next) globalTaskSummaries.set(id, t);
                }
                if (snapshot.counts) taskSummaryCounts = {
                    running: Number(snapshot.counts.running) || 0, waiting: Number(snapshot.counts.waiting) || 0
                };
                else if (!snapshot.notModified) taskSummaryCounts = {
                    running: [...globalTaskSummaries.values()].filter(t => t.status === 'running').length,
                    waiting: [...globalTaskSummaries.values()].filter(t => t.status === 'waiting').length
                };
                if (snapshot.version) taskSummaryVersion = snapshot.version;
                Object.assign(taskSummarySync, { synced: true, stale: false, at: Date.now(), error: '' });
            }

            async function syncTaskSummaries() {
                if (!wsConnected || !state.user?.id) return;
                if (taskSummaryRunning) { taskSummaryAgain = true; return; }
                taskSummaryRunning = true;
                const context = syncContext();
                try {
                    do {
                        taskSummaryAgain = false;
                        const snapshot = await fetchTaskSummarySnapshot(context);
                        if (!snapshot || !validSync(context)) return;
                        applyTaskSummarySnapshot(snapshot);
                        scheduleTeamRender();
                    } while (taskSummaryAgain && validSync(context));
                } catch (e) {
                    if (validSync(context)) {
                        taskSummarySync.stale = true;
                        taskSummarySync.error = String(e?.message || e);
                        scheduleTeamRender();
                    }
                    console.warn('task summary sync failed', e);
                } finally {
                    taskSummaryRunning = false;
                    if (taskSummaryAgain && wsConnected) requestTaskSummarySync();
                }
            }

            function handleTaskChanged(params) {
                if (!params?.task_id) return;
                requestTaskSummarySync();
            }

            const MAX_VISIBLE_MSGS = 200;
            let chatVisibleLimit = MAX_VISIBLE_MSGS;
            function resetChatVisibleLimit() { chatVisibleLimit = MAX_VISIBLE_MSGS; }

            // 唯一的输入区：工作台时放进 homeComposerSlot，对话时回到主区底部；草稿、附件与目录逻辑完全复用
            function placeComposer(home = workspaceView === 'home') {
                const area = document.getElementById('inputArea');
                const slot = document.getElementById('homeComposerSlot');
                const main = document.getElementById('mainPane');
                if (!area || !slot || !main) return;
                if (home && area.parentNode !== slot) slot.appendChild(area);
                else if (!home && area.parentNode !== main) main.appendChild(area);
                area.classList.toggle('in-home', home);
                main.classList.toggle('is-home', home);
            }

            function renderChat(preserveScroll = false, forceBottom = false) {
                // 对话视图但目标会话尚未就绪（如群组首个会话创建中）时暂显工作台布局，不改动 workspaceView
                const session = workspaceView === 'chat' ? conversationView() : null;
                placeComposer(!session);
                document.getElementById('inputArea').hidden = false;
                renderChatHeader();
                renderTaskStatus();
                if (!session) {
                    els.emptyState.style.display = ''; // 由样式决定布局（工作台为网格）
                    renderDashboard();
                    els.messages.innerHTML = '';
                    updateInputState();
                    return;
                }
                if (session.hasUnread && !directChat.activePeer) {
                    session.hasUnread = false;
                    saveSessionStateDebounced(session.agentId);
                    renderSessions();
                }
                els.emptyState.style.display = 'none';

                // 滚动位置：preserveScroll=精确保持（加载更早/展开窗口）；
                // forceBottom=会话切换/新建必须回底；其余（对账/归因/storage 同步等
                // 全量重建场景）跟随 stickToBottom——用户上翻阅读时不拽走。
                // 注意滚动容器是 #chatContainer，#messages 是其内部静态块不产生滚动。
                let prevScrollH = 0, prevScrollTop = 0;
                const keepPosition = preserveScroll || (!forceBottom && !stickToBottom);
                if (keepPosition) {
                    prevScrollH = els.chatContainer.scrollHeight;
                    prevScrollTop = els.chatContainer.scrollTop;
                }

                els.messages.innerHTML = '';
                if (session.messages.length === 0) {
                    // 服务端有历史但本轮还没拉回来（首开/清过本地缓存）：先骨架屏，同步完成后 renderChat 替换
                    if (wsConnected && !loadedSessions.has(session.id) && (session.messageCount ?? 0) > 0) {
                        renderChatSkeleton();
                    } else {
                        els.messages.appendChild(renderSuggestions(session));
                    }
                } else {
                    const total = session.messages.length;
                    const visibleCount = Math.min(chatVisibleLimit, total);
                    const startIdx = total - visibleCount;
                    const hiddenLocal = startIdx; // 本地已加载但被截断的数量

                    // 服务端还有更早的消息
                    const remaining = (session.messageCount ?? total) - total;
                    if (remaining > 0) {
                        const btn = document.createElement('button');
                        btn.className = 'load-earlier';
                        btn.textContent = '加载更早的消息（服务端还有 ' + remaining + ' 条）';
                        btn.addEventListener('click', async () => {
                            btn.disabled = true;
                            btn.textContent = '加载中…';
                            try {
                                await loadMessages(session, session.messages.find(m => m.__server)?.createdAt);
                                renderChat(true);
                                // 搜索态下加载更早消息后重跑过滤，命中集合与新 DOM 同步
                                if (els.chatSearch.classList.contains('open') && els.chatSearchInput.value.trim()) {
                                    filterMessages(els.chatSearchInput.value);
                                }
                            } catch (e) {
                                showToast('加载失败：' + e.message, 'error');
                                btn.disabled = false;
                                btn.textContent = '加载更早的消息（服务端还有 ' + remaining + ' 条）';
                            }
                        });
                        els.messages.appendChild(btn);
                    }
                    // 本地截断：显示扩展按钮
                    if (hiddenLocal > 0) {
                        const btn = document.createElement('button');
                        btn.className = 'load-earlier local-expand';
                        btn.textContent = '↑ 显示更早 ' + Math.min(MAX_VISIBLE_MSGS, hiddenLocal) +
                            ' 条（已隐藏 ' + hiddenLocal + ' 条，共 ' + total + ' 条）';
                        btn.addEventListener('click', () => {
                            chatVisibleLimit += MAX_VISIBLE_MSGS;
                            renderChat(true);
                        });
                        els.messages.appendChild(btn);
                    }
                    let lastDay = '';
                    for (let i = startIdx; i < total; i++) {
                        const msg = session.messages[i];
                        const day = new Date(msg.createdAt).toDateString();
                        if (day !== lastDay) {
                            els.messages.appendChild(makeDivider(msg.createdAt));
                            lastDay = day;
                        }
                        els.messages.appendChild(renderMessage(msg, session));
                    }
                }
                if (keepPosition) {
                    // 新内容插在上方时把多出的高度补回去，用户视角不动
                    els.chatContainer.scrollTop = els.chatContainer.scrollHeight - prevScrollH + prevScrollTop;
                } else {
                    scrollToBottom(true);
                }
                updateInputState();
            }

            // 历史消息加载中的占位气泡：与服务端对账完成前避免误显示"空会话"建议卡
            function renderChatSkeleton() {
                const wrap = document.createElement('div');
                wrap.className = 'chat-skeleton';
                wrap.setAttribute('aria-label', '正在加载历史消息');
                const shapes = [
                    { cls: 'skel-user', lines: [55] },
                    { cls: 'skel-agent', lines: [90, 75, 40] },
                    { cls: 'skel-user', lines: [45] },
                    { cls: 'skel-agent', lines: [80, 50] }
                ];
                for (const s of shapes) {
                    const row = document.createElement('div');
                    row.className = 'skel-row ' + s.cls;
                    const bubble = document.createElement('div');
                    bubble.className = 'skel-bubble';
                    s.lines.forEach(w => {
                        const line = document.createElement('div');
                        line.className = 'skel-line';
                        line.style.width = w + '%';
                        bubble.appendChild(line);
                    });
                    row.appendChild(bubble);
                    wrap.appendChild(row);
                }
                els.messages.appendChild(wrap);
            }

            function renderSuggestions(session) {
                const agent = state.agents[session.agentId];
                const prompts = [];
                (agent?.capabilities || []).forEach(c => {
                    if (c.description) prompts.push(c.description);
                });
                prompts.push('介绍一下你自己', '你能做什么？');
                const uniq = [...new Set(prompts)].slice(0, 4);

                const wrap = document.createElement('div');
                wrap.className = 'suggestions-wrap';
                wrap.innerHTML = '<div class="suggestions-hint">向 ' +
                    escapeHtml(agentDisplayName(agent) || session.agentId) + ' 提问，或试试：</div>' +
                    '<div class="suggestions">' +
                    uniq.map(p => '<button class="suggestion-chip">' + escapeHtml(p) + '</button>').join('') +
                    '</div>';
                wrap.querySelectorAll('.suggestion-chip').forEach(btn => {
                    btn.onclick = () => {
                        els.messageInput.value = btn.textContent;
                        els.messageInput.dispatchEvent(new Event('input'));
                        sendMessage();
                    };
                });
                return wrap;
            }

            function renderMessage(msg, msgSession) {
                const wrapper = document.createElement('div');
                wrapper.className = 'message ' + (msg.role === 'user' ? 'user' : 'assistant');
                // 等待首个 chunk 的空 assistant 消息先隐藏，由 typing 指示器占位，避免两个头像并存
                if (msg.role !== 'user' && !msg.done && (!msg.chunks || msg.chunks.length === 0)) {
                    wrapper.classList.add('msg-pending');
                }
                wrapper.dataset.messageId = msg.id;

                const avatar = document.createElement('div');
                avatar.className = 'avatar';
                if (msg.role === 'user') {
                    const name = currentUserName();
                    avatar.textContent = humanInitials(name);
                    avatar.classList.add('people-avatar', 'is-human');
                } else {
                    const agent = state.agents[msg.agentId];
                    avatar.innerHTML = agentAvatarInner(agent, { agentId: msg.agentId });
                    avatar.classList.add('is-character');
                }

                const body = document.createElement('div');
                body.className = 'message-body';

                const meta = document.createElement('div');
                meta.className = 'message-meta';
                // 编排子任务徽标：实时来自 progress.parent_task_id；历史按 task_id 含 @ 推断（fan-out 是 #）
                const delegated = msg.delegated || (typeof msg.taskId === 'string' && msg.taskId.includes('@'));
                meta.innerHTML = '<span class="message-author">' + (msg.role === 'user' ? '我'
                    : escapeHtml(agentDisplayName(state.agents[msg.agentId]) || msg.agentId || '智能体')) + '</span>' +
                    (msg.role !== 'user' && state.agents[msg.agentId]?.digital ? identityBadge('digital') : '') +
                    (delegated ? '<span class="message-delegated" title="编排子任务：由管理者智能体派发">派发</span>' : '') +
                    '<span class="message-time" title="' + new Date(msg.createdAt).toLocaleString() + '">' + formatTime(msg.createdAt) + '</span>' +
                    (msg.durationMs !== undefined
                        ? '<span class="message-duration">耗时 ' + formatDuration(msg.durationMs) + '</span>'
                        : '');

                const content = document.createElement('div');
                content.className = 'message-content';
                if (msg.role === 'user') {
                    content.textContent = msg.text || '';
                    const attHtml = renderMsgAttachments(msg);
                    if (attHtml) content.insertAdjacentHTML('beforeend', attHtml);
                } else {
                    content.classList.add('md');
                    content.innerHTML = renderChunks(msg.chunks || [], msg) +
                        (msg.done ? '' : '<span class="stream-cursor"></span>');
                }

                const actions = document.createElement('div');
                actions.className = 'message-actions';
                const failed = msg.role === 'assistant' && msg.done && isFailedMessage(msg);
                const canRegen = msg.role === 'assistant' && msg.done && !failed && isLastDoneAssistant(msg, msgSession);
                actions.innerHTML = '<button class="icon-btn" data-act="copy" title="复制">' + ICONS.copy + '</button>' +
                    (msg.role === 'user'
                        ? '<button class="icon-btn" data-act="edit" title="编辑后重发">' + ICONS.edit + '</button>' +
                          '<button class="icon-btn" data-act="resend" title="重新发送">' + ICONS.resend + '</button>'
                        : '') +
                    (failed
                        ? '<button class="icon-btn" data-act="retry" title="重试">' + ICONS.resend + '</button>'
                        : '') +
                    (canRegen
                        ? '<button class="icon-btn" data-act="regen" title="重新生成">' + ICONS.resend + '</button>'
                        : '');
                actions.querySelector('[data-act="copy"]').onclick = () => {
                    const text = msg.role === 'user'
                        ? (msg.text || '')
                        : (msg.chunks || []).filter(c => c.type === 'text').map(c => c.text || '').join('\n');
                    copyText(text, () => showToast('已复制', 'success', 1500));
                };
                const editBtn = actions.querySelector('[data-act="edit"]');
                if (editBtn) {
                    editBtn.onclick = () => {
                        els.messageInput.value = msg.text || '';
                        els.messageInput.dispatchEvent(new Event('input'));
                        els.messageInput.focus();
                        els.messageInput.setSelectionRange(els.messageInput.value.length, els.messageInput.value.length);
                    };
                }
                const resendBtn = actions.querySelector('[data-act="resend"]');
                if (resendBtn) {
                    resendBtn.onclick = () => {
                        els.messageInput.value = msg.text || '';
                        els.messageInput.dispatchEvent(new Event('input'));
                        sendMessage();
                    };
                }
                const retryBtn = actions.querySelector('[data-act="retry"]');
                if (retryBtn) retryBtn.onclick = () => retryAssistantMessage(msg);
                const regenBtn = actions.querySelector('[data-act="regen"]');
                if (regenBtn) regenBtn.onclick = () => retryAssistantMessage(msg);

                body.appendChild(meta);
                body.appendChild(content);
                body.appendChild(actions);
                wrapper.appendChild(avatar);
                wrapper.appendChild(body);
                bindMessageEvents(wrapper);
                return wrapper;
            }

            function findMessageById(msgId) {
                return findSessionMessage(msgId)?.message || null;
            }

            function findSessionMessage(msgId) {
                if (!msgId) return null;
                for (const byAgent of Object.values(state.sessions)) {
                    for (const s of Object.values(byAgent)) {
                        const m = s.messages.find(x => x.id === msgId);
                        if (m) return { message: m, session: s };
                    }
                }
                return null;
            }

            // 失败判定：任务异常结束（error chunk）或本地兜底写入的 errorText
            function isFailedMessage(msg) {
                return !!msg.errorText || (msg.chunks || []).some(c => c.type === 'error');
            }

            // 会话内最后一条已完成的智能体消息才提供"重新生成"，中间消息重新生成会与后续历史矛盾。
            // 只扫本会话（renderMessage 传入），避免对每条可见消息全局找会话的线性扫
            function isLastDoneAssistant(msg, session) {
                const msgs = (session || getCurrentSession())?.messages;
                if (!msgs) return false;
                for (let i = msgs.length - 1; i >= 0; i--) {
                    if (msgs[i].role === 'assistant') return msgs[i].id === msg.id && msgs[i].done;
                }
                return false;
            }

            // 失败重试 / 重新生成共用：从失败/最后一条智能体消息回溯到最近的用户消息，原样重发任务
            function retryAssistantMessage(msg) {
                const found = findSessionMessage(msg.id);
                if (!found) return;
                const idx = found.session.messages.indexOf(msg);
                for (let i = idx - 1; i >= 0; i--) {
                    if (found.session.messages[i].role === 'user') {
                        regenerateReply(found.session, found.session.messages[i]);
                        return;
                    }
                }
                showToast('未找到对应的用户消息，无法重试', 'warning');
            }

            // 基于已存在的用户消息重发任务：不追加用户消息，新开一条智能体消息承接流式回复
            async function regenerateReply(session, userMsg) {
                if (!ws || ws.readyState !== WebSocket.OPEN) {
                    showToast('连接已断开，无法发送', 'error');
                    return;
                }
                for (const t of pendingTasks.values()) {
                    if (!t.done && t.sessionId === session.id) {
                        showToast('当前会话还有任务在执行，稍后再试', 'warning');
                        return;
                    }
                }
                const agent = state.agents[session.agentId];
                const group = groupFromKey(session.agentId);
                if (!group && agent && !agent.online) {
                    showToast('智能体不在线，无法发送', 'warning');
                    return;
                }
                const text = userMsg.text || '';
                const metadata = {};
                const slashCmd = parseSlashCommand(text, agent);
                if (slashCmd) metadata.command = slashCmd;
                if ((userMsg.attachments || []).length) metadata.attachments = userMsg.attachments;
                const idx = session.messages.indexOf(userMsg);
                const history = session.messages.slice(Math.max(0, idx - 10), idx).map(m => ({
                    role: m.role,
                    content: m.role === 'user'
                        ? (m.text || '')
                        : (m.chunks || []).filter(c => c.type === 'text').map(c => c.text || '').join('')
                })).filter(h => h.content);
                if (history.length) metadata.history = history;
                session.messageCount = (session.messageCount ?? 0) + 1;
                await dispatchTask(session, text, metadata, userMsg.id);
                syncChatChrome();
            }

            // 给最近任务列表用：把 markdown/chunk 文本压成一行纯文本预览。
            function stripMarkdown(text) {
                if (!text) return '';
                return text
                    .replace(/```[\s\S]*?```/g, ' ')   // 代码块
                    .replace(/`[^`]*`/g, ' ')           // 行内代码
                    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ') // 图片
                    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1') // 链接保留文字
                    .replace(/[#*_~>|\-]/g, ' ')
                    .replace(/\s+/g, ' ')
                    .trim();
            }

            function bindMessageEvents(el) {
                el.querySelectorAll('.msg-image').forEach(img => {
                    img.onclick = () => {
                        const msgEl = img.closest('[data-message-id]');
                        const msgId = msgEl?.getAttribute('data-message-id');
                        const msg = findMessageById(msgId);
                        if (msg) {
                            const items = (msg.attachments || []).map((a, i) => ({
                                name: a.name, mime: a.mime,
                                blob: (attachmentBlobs.get(msgId)?.[i]) || a.url || a.dataUrl
                            }));
                            const idx = parseInt(img.getAttribute('data-img-idx') || '0', 10);
                            openAttachmentPreview(items, idx);
                        } else {
                            openLightbox(img.src);
                        }
                    };
                });
                // result chunk 内的 typed content 图片（base64 或 url）→ lightbox
                el.querySelectorAll('.ci-img').forEach(img => {
                    if (img.onclick) return;
                    img.onclick = () => openLightbox(img.src);
                });
                el.querySelectorAll('.msg-file-chip.clickable').forEach(chip => {
                    const open = () => {
                        const msgId = chip.getAttribute('data-msg-id');
                        const idx = parseInt(chip.getAttribute('data-att-idx') || '0', 10);
                        const msg = findMessageById(msgId);
                        if (!msg) return;
                        const items = (msg.attachments || []).map((a, i) => ({
                            name: a.name, mime: a.mime,
                            blob: (attachmentBlobs.get(msgId)?.[i]) || a.url || a.dataUrl
                        }));
                        openAttachmentPreview(items, idx);
                    };
                    chip.onclick = open;
                    chip.onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); } };
                });
                el.querySelectorAll('.chunk-head').forEach(head => {
                    const box = head.parentElement;
                    if (box.classList.contains('error-box')) return;
                    head.onclick = () => box.classList.toggle('open');
                });
                el.querySelectorAll('.code-copy').forEach(btn => {
                    btn.onclick = () => {
                        copyText(btn.dataset.code, () => {
                            btn.innerHTML = ICONS.checkCircle + '<span>已复制</span>';
                            btn.classList.add('copied');
                            setTimeout(() => {
                                btn.innerHTML = ICONS.copy + '<span>复制</span>';
                                btn.classList.remove('copied');
                            }, 1600);
                        });
                    };
                });
                el.querySelectorAll('.interaction-card:not(.answered)').forEach(card => {
                    // confirm_required：按钮直接带 data-respond
                    card.querySelectorAll('[data-respond]').forEach(btn => {
                        btn.onclick = () => {
                            let v = btn.dataset.respond;
                            try { v = JSON.parse(v); } catch { /* keep as string */ }
                            respondToInteraction(card, v);
                        };
                    });
                    // prompt_required 单选 option：点一下就提交
                    if (!card.dataset.multi) {
                        card.querySelectorAll('.ic-option').forEach(btn => {
                            btn.onclick = () => {
                                const idx = parseInt(btn.dataset.optIdx, 10);
                                const msg = findMessageById(card.dataset.messageId);
                                const chunk = msg?.chunks?.find(c => c.promptId === card.dataset.promptId);
                                const opts = chunk?.options || [];
                                const v = opts[idx] ?? btn.textContent;
                                respondToInteraction(card, String(v));
                            };
                        });
                    } else {
                        // multi：toggle 选中状态，提交时收集 selected
                        const selected = new Set();
                        card.querySelectorAll('.ic-option').forEach(btn => {
                            btn.onclick = () => {
                                const idx = btn.dataset.optIdx;
                                if (selected.has(idx)) { selected.delete(idx); btn.classList.remove('selected'); }
                                else { selected.add(idx); btn.classList.add('selected'); }
                                const submit = card.querySelector('.ic-submit');
                                if (submit) {
                                    submit.disabled = selected.size === 0;
                                    submit.textContent = selected.size > 0
                                        ? '提交（已选 ' + selected.size + '）' : '请先选择';
                                }
                            };
                        });
                        const submit = card.querySelector('.ic-submit');
                        if (submit) {
                            submit.onclick = () => {
                                if (selected.size === 0) return;
                                const msg = findMessageById(card.dataset.messageId);
                                const chunk = msg?.chunks?.find(c => c.promptId === card.dataset.promptId);
                                const opts = chunk?.options || [];
                                const values = [...selected].map(i => opts[parseInt(i, 10)] ?? '');
                                respondToInteraction(card, values);
                            };
                        }
                    }
                    // 输入框 + 提交按钮（prompt_required 自由输入）
                    const form = card.querySelector('.ic-input');
                    const submitBtn = card.querySelector('.ic-input-row .ic-submit') ||
                        (!card.querySelector('.ic-options') ? card.querySelector('.ic-submit') : null);
                    const submitFree = () => {
                        if (!form || !form.value.trim()) return;
                        respondToInteraction(card, form.value);
                    };
                    if (form) {
                        form.addEventListener('keydown', (e) => {
                            if (e.key === 'Enter' && (card.dataset.allowFree || !card.querySelector('.ic-options'))) {
                                e.preventDefault();
                                submitFree();
                            }
                        });
                    }
                    if (submitBtn && form) submitBtn.onclick = submitFree;
                    // block_required：actions 按钮和 submit 按钮
                    card.querySelectorAll('.ic-block-action, .ic-block-submit').forEach(btn => {
                        btn.onclick = () => {
                            respondToBlock(card, btn.dataset.blockAction || 'submit');
                        };
                    });
                    // block input 回车触发首个 action
                    card.querySelectorAll('.ic-block-text').forEach(input => {
                        input.addEventListener('keydown', (e) => {
                            if (e.key === 'Enter') {
                                e.preventDefault();
                                const firstAction = card.querySelector('.ic-block-action, .ic-block-submit');
                                if (firstAction) firstAction.click();
                            }
                        });
                    });
                });
            }

            function respondToInteraction(card, response) {
                if (card.classList.contains('answered')) return;
                // send() 断线时静默丢弃，先检查连接再标"已回复"，否则答案丢失 UI 还谎报成功
                if (!ws || ws.readyState !== WebSocket.OPEN) {
                    showToast('连接已断开，回复未发送，请稍后重试', 'error');
                    return;
                }
                const msg = els.messages.querySelector('[data-message-id="' + card.dataset.messageId + '"]');
                const session = getCurrentSession();
                const message = session?.messages.find(m => m.id === card.dataset.messageId);
                if (!message) return;
                card.classList.add('answered');
                // 解除看门狗的等待标记；同一任务还有其它未答卡片则保持等待态
                const pendingTask = pendingTasks.get(card.dataset.taskId);
                if (pendingTask) {
                    pendingTask.lastActivity = Date.now();
                    pendingTask.waitingForInput = els.messages.querySelectorAll(
                        '.interaction-card[data-task-id="' + card.dataset.taskId + '"]:not(.answered)'
                    ).length > 0;
                }
                const answerText = '已回复：' + respondAnswerText(response);
                const answer = document.createElement('div');
                answer.className = 'ic-answer';
                answer.textContent = answerText;
                card.appendChild(answer);
                collapseAnsweredCard(card, answerText);
                // 本地 chunk 同步标记：网关落库前刷新页面也有已答状态兜底
                const ansChunk = (message.chunks || []).find(c =>
                    (card.dataset.confirmId && c.confirmId === card.dataset.confirmId) ||
                    (card.dataset.promptId && c.promptId === card.dataset.promptId) ||
                    (card.dataset.blockId && c.blockId === card.dataset.blockId));
                if (ansChunk) { ansChunk.answered = true; ansChunk.answer = response; }
                saveSessionState(session.agentId);
                send({
                    jsonrpc: '2.0',
                    method: 'task.respond',
                    params: {
                        agent_id: card.dataset.agentId,
                        task_id: card.dataset.taskId,
                        confirm_id: card.dataset.confirmId || undefined,
                        prompt_id: card.dataset.promptId || undefined,
                        response: response
                    },
                    id: generateId()
                });
            }

            /* ---------- chunks & markdown ---------- */

            function renderChunks(chunks, msg) {
                if (!chunks || chunks.length === 0) return '';
                // 相邻 text chunk 先合并再整体过 markdown，否则流式小分片会被拆成碎段落
                const merged = [];
                for (const c of chunks) {
                    const last = merged[merged.length - 1];
                    if (c.type === 'text' && last && last.type === 'text') {
                        last.text = (last.text || '') + (c.text || '');
                    } else {
                        merged.push({ ...c });
                    }
                }
                // action 与其 result 合并为一行工具条目；中间隔着确认框时按 name/顺序归位
                const tokens = [];
                const rows = [];
                for (const c of merged) {
                    if (c.type === 'action') {
                        const row = { action: c, results: [] };
                        rows.push(row); tokens.push(row);
                    } else if (c.type === 'result') {
                        let host = null;
                        for (let i = rows.length - 1; i >= 0; i--) {
                            const r = rows[i];
                            if (r.results.length > 0) continue;
                            if (host === null) host = r;
                            if (r.action?.name && c.name && r.action.name === c.name) { host = r; break; }
                        }
                        if (host) host.results.push(c);
                        else { const row = { action: null, results: [c] }; rows.push(row); tokens.push(row); }
                    } else {
                        tokens.push(renderChunk(c, msg));
                    }
                }
                return tokens.map(t => typeof t === 'string' ? t : toolRowHtml(t.action, t.results)).join('');
            }

            // 工具调用一行摘要：action + result 合并，默认折叠，点击展开参数与完整结果
            function firstLine(text) {
                if (!text) return '';
                const t = String(text).replace(/\s+/g, ' ').trim();
                return t.length > 120 ? t.slice(0, 120) + '…' : t;
            }

            function toolArgsText(action) {
                if (action.text && action.text.trim()) return action.text.trim();
                if (action.arguments) {
                    return typeof action.arguments === 'string'
                        ? action.arguments : JSON.stringify(action.arguments);
                }
                return '';
            }

            function toolResultText(r) {
                const items = r.items || [];
                const t = items.find(it => it.type === 'text')?.text || r.text || '';
                return stripMarkdown(t || '').trim();
            }

            function toolRowHtml(action, results) {
                const name = action?.name || results[0]?.name || 'Tool';
                const args = action ? toolArgsText(action) : '';
                let res = '';
                let hasImage = false;
                for (const r of results) {
                    if (!res) res = toolResultText(r);
                    if ((r.items || []).some(it => it.type === 'image')) hasImage = true;
                }
                let summary = args ? firstLine(args) : '';
                if (res) summary = summary ? summary + ' → ' + firstLine(res) : firstLine(res);
                if (hasImage) summary += '（含图片）';
                let body = '';
                if (args) body += '<pre class="tool-pre">' + escapeHtml(args) + '</pre>';
                for (const r of results) {
                    const items = (r.items && r.items.length) ? r.items : [{ type: 'text', text: r.text || '' }];
                    body += items.map(renderResultItem).join('');
                }
                return '<div class="chunk tool"><div class="chunk-head">' + ICONS.play +
                    '<span class="tool-name">' + escapeHtml(name) + '</span>' +
                    '<span class="tool-summary">' + escapeHtml(summary) + '</span>' +
                    '</div><div class="chunk-body"><div class="chunk-inner"><div class="chunk-pad">' + body + '</div></div></div></div>';
            }

            function renderChunk(chunk, msg) {
                // 任务完成后超长输出默认折叠，进行中的输出保持展开便于观察流式过程
                const LONG = 1200;
                const keepOpen = (text) => !msg?.done || (text || '').length <= LONG;
                switch (chunk.type) {
                    case 'text':
                        return renderMarkdown(chunk.text || '');
                    case 'thinking':
                        return chunkBox('thinking', 'Thinking', escapeHtml(chunk.text || ''), keepOpen(chunk.text), ICONS.think);
                    case 'action':
                        return toolRowHtml(chunk, []);
                    case 'result': {
                        return toolRowHtml(null, [chunk]);
                    }
                    case 'image':
                        // 顶层 image chunk 罕见但兼容：包成单元素 result 处理
                        return renderResultItem({
                            type: 'image',
                            data: chunk.data, mimeType: chunk.mime, url: chunk.url
                        });
                    case 'resource':
                        return renderResultItem({
                            type: 'resource',
                            resource: { uri: chunk.uri || chunk.url, mimeType: chunk.mime, text: chunk.text }
                        });
                    case 'confirm_required':
                        return interactionCard('需要确认', chunk, msg, [
                            ['确认', { decision: 'allow' }, 'btn-primary'],
                            ['拒绝', { decision: 'deny' }, 'btn-ghost']
                        ]);
                    case 'prompt_required':
                        return renderPromptCard(chunk, msg);
                    case 'block_required':
                        return renderBlockCard(chunk, msg);
                    case 'error':
                        return '<div class="chunk error-box open"><div class="chunk-head">' + ICONS.warn + '<span>Error</span></div>' +
                            '<div class="chunk-body"><div class="chunk-inner"><div class="chunk-pad">' + escapeHtml(chunk.text || '') + '</div></div></div></div>';
                    default:
                        if (chunk.text) return renderMarkdown(chunk.text);
                        return '';
                }
            }

            // result chunk 的 typed content 子项：text/image/resource 三类。
            // image 有 data(base64) 或 url；resource 可能携带 inline text 或仅 uri。
            function renderResultItem(item) {
                if (item.type === 'text') {
                    return '<div class="ri-text">' + renderMarkdown(item.text || '') + '</div>';
                }
                if (item.type === 'image') {
                    const src = item.data
                        ? 'data:' + (item.mimeType || 'image/png') + ';base64,' + item.data
                        : (item.url || '');
                    return src ? '<div class="ri-image-wrap"><img class="ci-img" src="' + escapeAttr(src) + '" alt="" loading="lazy" decoding="async"></div>' : '';
                }
                if (item.type === 'resource') {
                    const r = item.resource || {};
                    const name = (r.uri || '').split('/').pop() || '资源';
                    const lowerUri = (r.uri || '').toLowerCase();
                    const isCsv = r.mimeType === 'text/csv' || r.mimeType === 'application/csv'
                        || lowerUri.endsWith('.csv');
                    let body = '';
                    if (r.mimeType && r.mimeType.startsWith('image/') && r.text) {
                        body = '<img class="ci-img" src="data:' + r.mimeType + ';base64,' + escapeAttr(r.text) + '" alt="" loading="lazy" decoding="async">';
                    } else if (isCsv && r.text) {
                        body = renderCsvTable(r.text);
                    } else if (r.text) {
                        body = '<pre class="cr-text">' + escapeHtml(r.text) + '</pre>';
                    } else if (r.uri) {
                        body = '<div class="cr-uri">' + escapeHtml(r.uri) + '</div>';
                    } else {
                        body = '<div class="cr-empty">空资源</div>';
                    }
                    return '<div class="chunk-resource"><div class="cr-head">' + ICONS.file +
                        '<span>' + escapeHtml(name) + '</span>' +
                        (r.mimeType ? '<span class="cr-mime">' + escapeHtml(r.mimeType) + '</span>' : '') +
                        '</div>' + body + '</div>';
                }
                return '';
            }

            // RFC 4180 兼容的最小 CSV 解析：支持引号包裹、"\"\"" 转义、字段内换行。
            // 护栏：超过 MAX_ROWS 行或 MAX_COLS 列时截断，并在尾部标注剩余量。
            function renderCsvTable(text) {
                const MAX_ROWS = 200, MAX_COLS = 20;
                const rows = [];
                let row = [], field = '', inQuotes = false;
                const pushField = () => {
                    if (row.length < MAX_COLS) row.push(field);
                    field = '';
                };
                const pushRow = () => {
                    rows.push(row);
                    row = [];
                };
                for (let i = 0; i < text.length && rows.length <= MAX_ROWS; i++) {
                    const c = text[i];
                    if (inQuotes) {
                        if (c === '"') {
                            if (text[i + 1] === '"') { field += '"'; i++; }
                            else inQuotes = false;
                        } else field += c;
                    } else if (c === '"') {
                        inQuotes = true;
                    } else if (c === ',') {
                        pushField();
                    } else if (c === '\n') {
                        pushField(); pushRow();
                    } else if (c === '\r') {
                        // 等 \n 处理
                    } else {
                        field += c;
                    }
                }
                if (field || row.length) { pushField(); pushRow(); }

                if (!rows.length) return '<pre class="cr-text"></pre>';
                const cols = Math.min(Math.max(...rows.map(r => r.length)), MAX_COLS);
                const truncatedRows = rows.length > MAX_ROWS;
                const visibleRows = truncatedRows ? MAX_ROWS : rows.length;
                let html = '<div class="cr-csv"><table class="csv-table"><thead><tr>';
                for (let c = 0; c < cols; c++) html += '<th>' + escapeHtml(rows[0][c] || '') + '</th>';
                html += '</tr></thead><tbody>';
                for (let r = 1; r < visibleRows; r++) {
                    html += '<tr>';
                    for (let c = 0; c < cols; c++) html += '<td>' + escapeHtml(rows[r][c] || '') + '</td>';
                    html += '</tr>';
                }
                html += '</tbody></table>';
                if (truncatedRows) html += '<div class="cr-truncated">仅显示前 ' + MAX_ROWS + ' 行（共 ' + rows.length + ' 行）</div>';
                html += '</div>';
                return html;
            }

            function chunkBox(kind, label, bodyHtml, open, icon) {
                return '<div class="chunk ' + kind + (open ? ' open' : '') + '"><div class="chunk-head">' +
                    (icon || '') + '<span>' + label + '</span></div>' +
                    '<div class="chunk-body"><div class="chunk-inner"><div class="chunk-pad">' + bodyHtml + '</div></div></div></div>';
            }

            // 已回复/已撤销的交互卡片折叠为一行摘要，点击展开查看原始问题与回复记录
            function answeredCardShell(classes, attrs, label, snippet, answerText, inner) {
                return '<div class="' + classes + ' answered"' + attrs + '>' +
                    '<div class="chunk-head">' + ICONS.checkCircle +
                    '<span class="ic-sum-label">' + escapeHtml(label) + '</span>' +
                    '<span class="ic-sum-answer">' + escapeHtml(answerText) + '</span>' +
                    '<span class="ic-sum-text">' + escapeHtml(firstLine(stripMarkdown(snippet || ''))) + '</span>' +
                    '</div><div class="chunk-body"><div class="chunk-inner"><div class="chunk-pad">' + inner + '</div></div></div></div>';
            }

            function collapseAnsweredCard(card, answerText) {
                const label = card.querySelector('.ic-label')?.textContent || '交互';
                const src = card.querySelector('.ic-text') || card.querySelector('.ic-block-section');
                const original = card.innerHTML;
                card.innerHTML = '<div class="chunk-head">' + ICONS.checkCircle +
                    '<span class="ic-sum-label">' + escapeHtml(label) + '</span>' +
                    '<span class="ic-sum-answer">' + escapeHtml(answerText) + '</span>' +
                    '<span class="ic-sum-text">' + escapeHtml(firstLine(stripMarkdown(src?.textContent || ''))) + '</span>' +
                    '</div><div class="chunk-body"><div class="chunk-inner"><div class="chunk-pad">' + original + '</div></div></div>';
                card.querySelector('.chunk-head').onclick = () => card.classList.toggle('open');
            }

            // 应答文本归一：decision → 确认/拒绝/取消；数组 → 顿号连接；对象 → JSON
            function respondAnswerText(response) {
                if (response && typeof response === 'object') {
                    if (response.decision) {
                        return ({ allow: '确认', deny: '拒绝', cancel: '取消' }[response.decision] || response.decision);
                    }
                    if (Array.isArray(response)) return response.join('、');
                    try { return JSON.stringify(response); } catch { return String(response); }
                }
                return response === true ? '确认' : response === false ? '拒绝' : String(response);
            }

            // 交互卡片终态：chunk 级 answered/cancelled（网关随任务落库）优先，
            // message.answered 仅兼容旧 localStorage 数据
            const CANCEL_REASON_TEXT = {
                task_cancelled: '任务取消', interrupted: '被中断', agent_exited: '智能体退出', 'task ended': '任务结束'
            };
            function chunkResolveState(chunk, msg) {
                if (chunk.cancelled) {
                    const reason = CANCEL_REASON_TEXT[chunk.reason] || chunk.reason || '任务结束';
                    return { answered: true, cancelled: true, text: '已撤销：' + reason };
                }
                // 旧数据兜底：任务已终结却无任何标记的交互 chunk（本次持久化上线前落库的），按撤销渲染
                if (msg && msg.done && !chunk.answered
                    && (chunk.type === 'confirm_required' || chunk.type === 'prompt_required' || chunk.type === 'block_required')) {
                    return { answered: true, cancelled: true, text: '已撤销：任务结束' };
                }
                if (chunk.answered) { // chunk 级为权威；消息级 answered 已废弃——同消息后续确认卡会被误标
                    return { answered: true, cancelled: false, text: chunk.answer === undefined ? '已回复' : '已回复：' + respondAnswerText(chunk.answer) };
                }
                return { answered: false, cancelled: false, text: '' };
            }

            function interactionCard(label, chunk, msg, buttons) {
                const state = chunkResolveState(chunk, msg);
                const attrs =
                    ' data-message-id="' + escapeAttr(msg?.id || '') + '"' +
                    ' data-agent-id="' + escapeAttr(msg?.agentId || '') + '"' +
                    ' data-task-id="' + escapeAttr(msg?.taskId || '') + '"' +
                    (chunk.confirmId ? ' data-confirm-id="' + escapeAttr(chunk.confirmId) + '"' : '') +
                    (chunk.promptId ? ' data-prompt-id="' + escapeAttr(chunk.promptId) + '"' : '');
                let inner = '<div class="ic-label">' + label + '</div>' +
                    '<div class="ic-text">' + escapeHtml(chunk.text || '') + '</div>';
                if (buttons) {
                    inner += '<div class="ic-actions">' + buttons.map(([t, v, cls]) =>
                        '<button class="btn ' + cls + '" data-respond=\'' + JSON.stringify(v) + '\'>' + t + '</button>'
                    ).join('') + '</div>';
                } else {
                    inner += '<input class="ic-input" placeholder="输入内容后回车提交">';
                }
                if (state.answered) {
                    return answeredCardShell('interaction-card' + (state.cancelled ? ' cancelled' : ''), attrs, label, chunk.text, state.text,
                        inner + '<div class="ic-answer">' + escapeHtml(state.text) + '</div>');
                }
                return '<div class="interaction-card"' + attrs + '>' + inner + '</div>';
            }

            // prompt_required：options 存在时给可选按钮（点击即提交）；
            // allowFreeText 或无 options 时给输入框 + 提交按钮。
            function renderPromptCard(chunk, msg) {
                const state = chunkResolveState(chunk, msg);
                const hasOptions = chunk.options && chunk.options.length > 0;
                const allowFree = !!chunk.allowFreeText;
                const showInput = allowFree || !hasOptions;
                const attrs =
                    ' data-message-id="' + escapeAttr(msg?.id || '') + '"' +
                    ' data-agent-id="' + escapeAttr(msg?.agentId || '') + '"' +
                    ' data-task-id="' + escapeAttr(msg?.taskId || '') + '"' +
                    ' data-prompt-id="' + escapeAttr(chunk.promptId || '') + '"' +
                    ' data-allow-free="' + (allowFree ? '1' : '') + '"' +
                    ' data-multi="' + (chunk.multi ? '1' : '') + '"';
                const label = '需要输入' + (chunk.multi ? '（可多选）' : '');
                let inner = '<div class="ic-label">' + label + '</div>';
                inner += '<div class="ic-text">' + renderMarkdown(chunk.text || '') + '</div>';
                if (hasOptions) {
                    inner += '<div class="ic-options">';
                    chunk.options.forEach((opt, i) => {
                        inner += '<button class="ic-option btn btn-ghost" data-opt-idx="' + i + '">' +
                            escapeHtml(String(opt)) + '</button>';
                    });
                    inner += '</div>';
                    if (chunk.multi) {
                        inner += '<button class="btn btn-primary ic-submit" disabled>请先选择</button>';
                    }
                }
                if (showInput) {
                    inner += '<div class="ic-input-row">';
                    inner += '<input class="ic-input" placeholder="' +
                        (hasOptions ? '或输入自定义内容…' : '输入内容后回车提交') + '">';
                    if (!hasOptions || allowFree) {
                        inner += '<button class="btn btn-primary ic-submit">提交</button>';
                    }
                    inner += '</div>';
                }
                if (state.answered) {
                    return answeredCardShell('interaction-card prompt-card' + (state.cancelled ? ' cancelled' : ''), attrs, label, chunk.text, state.text,
                        inner + '<div class="ic-answer">' + escapeHtml(state.text) + '</div>');
                }
                return '<div class="interaction-card prompt-card"' + attrs + '>' + inner + '</div>';
            }

            // block_required：精简版 Block Kit。支持的 block 类型：
            // - section: mrkdwn 文本段
            // - input: static_select / plain_text_input
            // - actions: button 列表（点击即提交，携带 action_id + 各 input 的值）
            // 没有 actions 时末尾补一个「提交」按钮，action_id = "submit"。
            function renderBlockCard(chunk, msg) {
                const state = chunkResolveState(chunk, msg);
                const attrs =
                    ' data-message-id="' + escapeAttr(msg?.id || '') + '"' +
                    ' data-agent-id="' + escapeAttr(msg?.agentId || '') + '"' +
                    ' data-task-id="' + escapeAttr(msg?.taskId || '') + '"' +
                    ' data-block-id="' + escapeAttr(chunk.blockId || '') + '"';
                let html = '<div class="ic-label">需要填写</div>';
                const hasActions = chunk.blocks.some(b => b.type === 'actions');
                for (const b of chunk.blocks) {
                    if (b.type === 'section') {
                        const text = b.text?.text || '';
                        if (text) html += '<div class="ic-block-section">' + renderMarkdown(text) + '</div>';
                    } else if (b.type === 'input') {
                        const bid = b.block_id || '';
                        const label = b.label?.text || '';
                        const el = b.element || {};
                        const aid = el.action_id || '';
                        html += '<div class="ic-block-input" data-bid="' + escapeAttr(bid) + '" data-aid="' + escapeAttr(aid) + '">';
                        if (label) html += '<label class="ic-block-label">' + escapeHtml(label) + '</label>';
                        if (el.type === 'static_select') {
                            const opts = el.options || [];
                            html += '<select class="ic-block-select">';
                            if (el.placeholder) html += '<option value="">' + escapeHtml(el.placeholder.text || '请选择') + '</option>';
                            opts.forEach(o => {
                                html += '<option value="' + escapeAttr(String(o.value)) + '">' +
                                    escapeHtml(o.text?.text || String(o.value)) + '</option>';
                            });
                            html += '</select>';
                        } else if (el.type === 'plain_text_input') {
                            html += '<input class="ic-block-text" type="text"' +
                                ' placeholder="' + escapeAttr(el.placeholder?.text || '') + '"' +
                                (el.initial_value ? ' value="' + escapeAttr(el.initial_value) + '"' : '') + '>';
                        } else {
                            html += '<div class="ic-block-unsupported">不支持的字段类型：' + escapeHtml(el.type || 'unknown') + '</div>';
                        }
                        html += '</div>';
                    } else if (b.type === 'actions') {
                        const elements = b.elements || [];
                        html += '<div class="ic-actions">';
                        elements.forEach(e => {
                            if (e.type === 'button') {
                                const cls = e.style === 'danger' ? 'btn-danger-ghost'
                                    : (e.style === 'primary' ? 'btn-primary' : 'btn-ghost');
                                html += '<button class="btn ' + cls + ' ic-block-action"' +
                                    ' data-block-action="' + escapeAttr(e.action_id || '') + '"' +
                                    (e.value ? ' data-block-value="' + escapeAttr(String(e.value)) + '"' : '') + '>' +
                                    escapeHtml(e.text?.text || '') + '</button>';
                            }
                        });
                        html += '</div>';
                    }
                }
                if (!hasActions) {
                    html += '<button class="btn btn-primary ic-block-submit" data-block-action="submit">提交</button>';
                }
                const firstSection = chunk.blocks.find(b => b.type === 'section');
                if (state.answered) {
                    return answeredCardShell('interaction-card block-card' + (state.cancelled ? ' cancelled' : ''), attrs, '需要填写',
                        firstSection?.text?.text || '', state.text,
                        html + '<div class="ic-answer">' + escapeHtml(state.text) + '</div>');
                }
                return '<div class="interaction-card block-card"' + attrs + '>' + html + '</div>';
            }

            // 收集 block 表单中所有 input 的值，组装成 { block_id: { action_id: value } }
            function collectBlockValues(card) {
                const out = {};
                card.querySelectorAll('.ic-block-input').forEach(div => {
                    const bid = div.dataset.bid;
                    const aid = div.dataset.aid;
                    const sel = div.querySelector('.ic-block-select');
                    const txt = div.querySelector('.ic-block-text');
                    const v = sel ? sel.value : (txt ? txt.value : '');
                    if (!out[bid]) out[bid] = {};
                    out[bid][aid] = v;
                });
                return out;
            }

            function respondToBlock(card, actionId, valueOverride) {
                if (card.classList.contains('answered')) return;
                if (!ws || ws.readyState !== WebSocket.OPEN) {
                    showToast('连接已断开，回复未发送，请稍后重试', 'error');
                    return;
                }
                const response = valueOverride || collectBlockValues(card);
                card.classList.add('answered');
                card.classList.add('block-' + (actionId || 'submit'));
                const answer = document.createElement('div');
                answer.className = 'ic-answer';
                answer.textContent = '已提交：' + (actionId || 'submit');
                card.appendChild(answer);
                collapseAnsweredCard(card, '已提交：' + (actionId || 'submit'));
                const found = findSessionMessage(card.dataset.messageId);
                if (found) {
                    const ansChunk = (found.message.chunks || []).find(c => c.blockId === card.dataset.blockId);
                    if (ansChunk) { ansChunk.answered = true; ansChunk.answer = response; }
                    saveSessionState(found.session.agentId);
                }
                send({
                    jsonrpc: '2.0',
                    method: 'task.respond',
                    params: {
                        agent_id: card.dataset.agentId,
                        task_id: card.dataset.taskId,
                        block_id: card.dataset.blockId || undefined,
                        action_id: actionId || undefined,
                        response
                    },
                    id: generateId()
                });
            }

            const HL_KEYWORDS = {
                js: 'const|let|var|function|return|if|else|for|while|do|switch|case|break|continue|new|class|extends|import|export|from|default|async|await|try|catch|finally|throw|typeof|instanceof|of|in|this|super|null|undefined|true|false|void|delete|yield|static|get|set',
                ts: 'const|let|var|function|return|if|else|for|while|switch|case|break|continue|new|class|extends|implements|interface|type|import|export|from|default|async|await|try|catch|finally|throw|typeof|instanceof|of|in|this|super|null|undefined|true|false|void|enum|namespace|public|private|protected|readonly|abstract|as|satisfies',
                py: 'def|return|if|elif|else|for|while|import|from|as|class|try|except|finally|raise|with|lambda|pass|break|continue|and|or|not|in|is|None|True|False|yield|global|nonlocal|assert|del|async|await|print|self',
                go: 'func|return|if|else|for|range|switch|case|break|continue|package|import|type|struct|interface|map|chan|go|defer|select|const|var|nil|true|false|fallthrough|default',
                sh: 'if|then|else|elif|fi|for|while|do|done|case|esac|function|in|echo|exit|return|local|export|cd|source'
            };
            function langFamily(lang) {
                lang = (lang || '').toLowerCase();
                if (['js', 'javascript', 'jsx', 'mjs', 'cjs'].includes(lang)) return 'js';
                if (['ts', 'typescript', 'tsx'].includes(lang)) return 'ts';
                if (['py', 'python'].includes(lang)) return 'py';
                if (['go', 'golang'].includes(lang)) return 'go';
                if (['sh', 'bash', 'zsh', 'shell'].includes(lang)) return 'sh';
                if (['css', 'scss'].includes(lang)) return 'css';
                if (['yaml', 'yml', 'toml'].includes(lang)) return 'yaml';
                if (['json', 'xml', 'html', 'sql', 'md'].includes(lang)) return 'data';
                return null;
            }

            // 注释规则按语言族选择：py/sh/yaml/toml 用 #，js/ts/go 用 // 与块注释，
            // css 只认块注释；json/xml/html/sql/md 不染注释，避免 #fff、#include 误染
            const HL_COMMENTS = {
                js: /\/\/[^\n]*|\/\*[\s\S]*?\*\//g,
                ts: /\/\/[^\n]*|\/\*[\s\S]*?\*\//g,
                go: /\/\/[^\n]*|\/\*[\s\S]*?\*\//g,
                py: /#[^\n]*/g,
                sh: /#[^\n]*/g,
                yaml: /#[^\n]*/g,
                css: /\/\*[\s\S]*?\*\//g
            };

            function highlight(code, lang) {
                const family = langFamily(lang);
                let html = escapeHtml(code);
                if (!family) return html;
                // strings & comments extracted first so keywords/numbers
                // inside them are not re-highlighted
                const spans = [];
                const stash = (cls) => (m) => {
                    spans.push('<span class="' + cls + '">' + m + '</span>');
                    return '\x00S' + (spans.length - 1) + '\x00';
                };
                html = html.replace(/(&quot;.*?&quot;|&#39;.*?&#39;|'[^'\n]*'|"[^"\n]*")/g, stash('tok-s'));
                const commentRe = HL_COMMENTS[family];
                if (commentRe) html = html.replace(commentRe, stash('tok-c'));
                const kw = HL_KEYWORDS[family];
                if (kw) {
                    html = html.replace(new RegExp('\\b(' + kw + ')\\b', 'g'), '<span class="tok-k">$1</span>');
                }
                html = html
                    .replace(/\b(\d+\.?\d*)\b/g, '<span class="tok-n">$1</span>')
                    .replace(/\b([a-zA-Z_]\w*)(?=\()/g, '<span class="tok-f">$1</span>');
                return html.replace(/\x00S(\d+)\x00/g, (m, i) => spans[i]);
            }

            function renderMarkdown(text) {
                const codeBlocks = [];
                let src = text.replace(/```(\w*)\n?([\s\S]*?)(?:```|$)/g, function(match, lang, code) {
                    codeBlocks.push({ lang: lang || 'text', code: code.replace(/\n$/, '') });
                    return '\x00B' + (codeBlocks.length - 1) + '\x00';
                });

                let html = escapeHtml(src);

                // tables
                html = html.replace(/((?:^\|.*\|$\n?)+)/gm, function(table) {
                    const rows = table.trim().split('\n').map(r =>
                        r.replace(/^\|/, '').replace(/\|$/, '').split('|').map(c => c.trim()));
                    if (rows.length < 2) return table;
                    const isSep = rows[1].every(c => /^:?-{2,}:?$/.test(c));
                    if (!isSep) return table;
                    let out = '<div class="table-wrap"><table><thead><tr>' + rows[0].map(c => '<th>' + c + '</th>').join('') + '</tr></thead><tbody>';
                    rows.slice(2).forEach(r => { out += '<tr>' + r.map(c => '<td>' + c + '</td>').join('') + '</tr>'; });
                    return out + '</tbody></table></div>';
                });

                html = html
                    .replace(/^###### (.*)$/gm, '<h6>$1</h6>')
                    .replace(/^##### (.*)$/gm, '<h5>$1</h5>')
                    .replace(/^#### (.*)$/gm, '<h4>$1</h4>')
                    .replace(/^### (.*)$/gm, '<h3>$1</h3>')
                    .replace(/^## (.*)$/gm, '<h2>$1</h2>')
                    .replace(/^# (.*)$/gm, '<h1>$1</h1>')
                    .replace(/^---+\s*$/gm, '<hr>')
                    .replace(/^&gt; (.*)$/gm, '<blockquote>$1</blockquote>');

                // lists
                html = html.replace(/((?:^[ \t]*[-*] .*(?:\n|$))+)/gm, function(block) {
                    const items = block.trimEnd().split('\n').map(l => '<li>' + l.replace(/^[ \t]*[-*] /, '') + '</li>').join('');
                    return '<ul>' + items + '</ul>';
                });
                html = html.replace(/((?:^[ \t]*\d+\. .*(?:\n|$))+)/gm, function(block) {
                    const items = block.trimEnd().split('\n').map(l => '<li>' + l.replace(/^[ \t]*\d+\. /, '') + '</li>').join('');
                    return '<ol>' + items + '</ol>';
                });

                // inline
                html = html
                    .replace(/`([^`\n]+)`/g, '<code>$1</code>')
                    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
                    .replace(/(?<!\w)\*([^*\n]+)\*(?!\w)/g, '<em>$1</em>')
                    .replace(/~~([^~]+)~~/g, '<del>$1</del>')
                    .replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>')
                    .replace(/(?<!["'(=])(https?:\/\/[^\s<>"')]+)/g, '<a href="$1" target="_blank" rel="noopener">$1</a>');

                // paragraphs
                html = html.split(/\n{2,}/).map(part => {
                    const t = part.trim();
                    if (!t) return '';
                    if (/^<(h\d|ul|ol|table|blockquote|hr|pre|div)/.test(t)) return t;
                    return '<p>' + t.replace(/\n/g, '<br>') + '</p>';
                }).join('');

                html = html.replace(/\x00B(\d+)\x00/g, function(match, i) {
                    const b = codeBlocks[i];
                    const family = langFamily(b.lang) || 'text';
                    return '<div class="code-block"><div class="code-block-header">' +
                        '<span class="cb-lang"><span class="cb-dot family-' + family + '"></span>' + escapeHtml(b.lang) + '</span>' +
                        '<button class="code-copy" data-code="' + escapeAttr(b.code) + '">' + ICONS.copy + '<span>复制</span></button></div>' +
                        '<pre><code>' + highlight(b.code, b.lang) + '</code></pre></div>';
                });
                return html;
            }

            function escapeHtml(text) {
                return String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
            }

            function escapeAttr(text) {
                return escapeHtml(text).replace(/'/g, '&#39;');
            }

            /* ---------- message flow ---------- */

            function appendMessage(session, msg) {
                invalidateSession(session.id);
                session.messages.push(msg);
                session.updatedAt = Date.now();
                refreshSessionPreview(session);
                saveSessionState(session.agentId);
                if (session.id === state.currentSessionId) {
                    const sug = els.messages.querySelector('.suggestions-wrap');
                    if (sug) sug.remove();
                    const prev = session.messages[session.messages.length - 2];
                    if (!prev || new Date(prev.createdAt).toDateString() !== new Date(msg.createdAt).toDateString()) {
                        els.messages.appendChild(makeDivider(msg.createdAt));
                    }
                    const msgEl = renderMessage(msg, session);
                    msgEl.classList.add('msg-enter');
                    els.messages.appendChild(msgEl);
                    // 用户自己发的消息强制回底；收到的回复（多端收养/群占位）尊重
                    // stickToBottom，避免用户上翻阅读时被拽走
                    scrollToBottom(msg.role === 'user');
                }
                scheduleSessionsRender(); // 消息高频路径走合并渲染
            }

            const dirtyMessages = new Set();
            // 流式重渲染是对整条消息全量重建 innerHTML，逐帧跑会随回复变长掉帧；
            // 节流到固定间隔，done 时仍立即渲染
            const STREAM_RENDER_MS = 120;
            let streamRenderTimer = null;

            function renderMessageContent(msgId) {
                const session = getCurrentSession();
                const msg = session?.messages.find(m => m.id === msgId);
                if (!msg) return;
                const el = els.messages.querySelector('[data-message-id="' + msgId + '"]');
                if (!el) { renderChat(); return; }
                if (msg.done || (msg.chunks && msg.chunks.length > 0)) el.classList.remove('msg-pending');
                const content = el.querySelector('.message-content');
                // 流式重渲染会整体替换 innerHTML，先记录手动展开的折叠块再恢复
                const openStates = [...el.querySelectorAll('.chunk, .interaction-card')]
                    .map(b => b.classList.contains('open'));
                content.innerHTML = renderChunks(msg.chunks, msg) +
                    (msg.done ? '' : '<span class="stream-cursor"></span>');
                el.querySelectorAll('.chunk, .interaction-card').forEach((b, i) => {
                    if (openStates[i]) b.classList.add('open');
                });
                if (msg.done && msg.durationMs !== undefined) {
                    const meta = el.querySelector('.message-meta');
                    if (meta && !meta.querySelector('.message-duration')) {
                        meta.insertAdjacentHTML('beforeend',
                            '<span class="message-duration">耗时 ' + formatDuration(msg.durationMs) + '</span>');
                    }
                }
                bindMessageEvents(el);
            }

            function flushMessageRenders() {
                streamRenderTimer = null;
                const ids = [...dirtyMessages];
                dirtyMessages.clear();
                ids.forEach(renderMessageContent);
                scrollToBottom();
            }

            function scheduleStreamRender() {
                if (!streamRenderTimer) {
                    streamRenderTimer = setTimeout(flushMessageRenders, STREAM_RENDER_MS);
                }
            }

            function updateAssistantMessage(session, msgId, chunk, done, durationMs) {
                const msg = session.messages.find(m => m.id === msgId);
                if (!msg) return;
                if (msg.taskId) streamVersions.set(msg.taskId, (streamVersions.get(msg.taskId) || 0) + 1);
                if (chunk) {
                    if (session.agentId === state.currentAgentId && session.id === state.currentSessionId) {
                        hideTyping();
                    }
                    const last = msg.chunks[msg.chunks.length - 1];
                    if (chunk.type === 'text' && last && last.type === 'text') {
                        last.text = (last.text || '') + (chunk.text || '');
                    } else {
                        msg.chunks.push(chunk);
                    }
                }
                if (done) {
                    invalidateSession(session.id);
                    msg.done = true;
                    if (durationMs !== undefined) msg.durationMs = durationMs;
                    refreshSessionPreview(session);
                }
                session.updatedAt = Date.now();
                if (done) { saveSessionState(session.agentId); } else { saveSessionStateDebounced(session.agentId); }

                if (session.id === state.currentSessionId && !directChat.activePeer) {
                    if (done) {
                        dirtyMessages.delete(msgId);
                        if (streamRenderTimer) { clearTimeout(streamRenderTimer); streamRenderTimer = null; }
                        renderMessageContent(msgId);
                        scrollToBottom();
                    } else {
                        dirtyMessages.add(msgId);
                        scheduleStreamRender();
                    }
                } else if (!session.hasUnread) {
                    session.hasUnread = true;
                    renderSessions();
                }
                if (done) {
                    // 兜底：任务结束时 shim 可能没补发 confirm_cancelled，把残留未回复框标记为已撤销
                    if (session.id === state.currentSessionId) {
                        const cards = els.messages.querySelectorAll(
                            '.interaction-card[data-message-id="' + msgId + '"]:not(.answered)'
                        );
                        cards.forEach(card => {
                            card.classList.add('answered', 'cancelled');
                            collapseAnsweredCard(card, '已撤销：任务结束');
                        });
                    }
                    if (session.agentId === state.currentAgentId && session.id === state.currentSessionId) {
                        hideTyping();
                        setProgress(null);
                        updateInputState();
                    }
                    flashTitle('【完成】');
                }
            }

            function showTyping() { els.typingIndicator.classList.add('visible'); scrollToBottom(); }
            function hideTyping() { els.typingIndicator.classList.remove('visible'); }

            function scrollToBottom(force) {
                if (!force && !stickToBottom) return;
                requestAnimationFrame(() => {
                    els.chatContainer.scrollTop = els.chatContainer.scrollHeight;
                });
            }

            /* ---------- selection ---------- */

            function selectAgent(agentId) {
                setWorkspaceView('chat');
                state.currentAgentId = agentId;
                closeCmdMenu();
                resetChatVisibleLimit();
                const sessions = getSessionsForAgent(agentId);
                const ids = Object.keys(sessions);
                state.currentSessionId = ids.length
                    ? ids.sort((a, b) => sessions[b].updatedAt - sessions[a].updatedAt)[0]
                    : null;
                saveState();
                renderAgents();
                renderSessions();
                renderChat(false, true);
                warmLocalDraft(agentId);
                beginSessionCapLoading(getCurrentSession());
                if (window.innerWidth <= 768) setSidebarOpen(false);
                syncSessions(agentId, isGroupKey(agentId));
                syncChatChrome();
            }

            function selectSession(sessionId) {
                setWorkspaceView('chat');
                state.currentSessionId = sessionId;
                closeCmdMenu();
                resetChatVisibleLimit();
                saveState();
                renderSessions();
                renderChat(false, true);
                beginSessionCapLoading(getCurrentSession());
                renderSessionMenu();
                toggleSessionMenu(false);
                toggleChatSearch(false);
                syncChatChrome();
                const session = getCurrentSession();
                if (session && wsConnected) {
                    // 每次打开都对账：离开页面期间完成的任务记录在服务端，直接取回
                    syncSessionFromServer(session);
                }
            }

            async function discardLocalDraft() {
                const agentId = state.currentAgentId;
                const userId = state.user?.id;
                if (!hasUnsentDraft(agentId)) return;
                if (!await confirmModal('放弃未发送草稿', '将清除这台设备上的草稿文字、附件和工作目录，已发送的会话不受影响。', '放弃草稿')) return;
                if (state.user?.id !== userId) return;
                const key = draftKey(userId, agentId, 'draft');
                drafts.delete(key);
                conversationDrafts.delete(JSON.stringify([userId, agentId]));
                if (composerKey === key) {
                    clearTimeout(draftSaveTimer);
                    composerFiles = [];
                    els.messageInput.value = '';
                    renderAttachStrip(); resizeComposer();
                }
                if (state.currentAgentId === agentId) {
                    renderChatHeader(); renderSessionMenu(); updateInputState();
                    if (!state.currentSessionId) els.messageInput.focus();
                }
            }

            async function newSession() {
                if (!state.currentAgentId) {
                    showToast('请先选择一个智能体', 'warning');
                    return;
                }
                if (!isGroupKey(state.currentAgentId)) {
                    saveComposer();
                    setWorkspaceView('chat');
                    composerFocusKey = draftKey(state.user?.id, state.currentAgentId, 'draft');
                    state.currentSessionId = null;
                    saveState();
                    renderSessions(); renderSessionMenu(); renderChat(false, true);
                    syncChatChrome();
                    toggleSessionMenu(false);
                    if (!draftLoading && composerKey === composerFocusKey) {
                        const key = composerFocusKey; composerFocusKey = null;
                        setTimeout(() => { if (composerKey === key && !draftLoading) els.messageInput.focus(); }, 0);
                    }
                    return;
                }
                try {
                    state.currentSessionId = await createSessionRemote(state.currentAgentId);
                } catch (e) {
                    showToast('创建会话失败：' + e.message, 'error');
                    return;
                }
                saveState();
                renderSessions();
                renderSessionMenu();
                renderChat(false, true);
                beginSessionCapLoading(getCurrentSession());
                toggleSessionMenu(false);
                els.messageInput.focus();
            }

            async function clearCurrentSession() {
                const session = getCurrentSession();
                if (!session || session.messages.length === 0) return;
                if ([...pendingTasks.values()].some(t => !t.done && t.sessionId === session.id)) {
                    showToast('当前会话还有任务在执行，请先停止任务再清空', 'warning'); return;
                }
                if (!await confirmModal('清空工作台历史', '服务器保存的消息和其他页面的历史会同步清空。要开始全新的对话，请新建会话。', '清空历史')) return;
                const context = syncContext();
                try {
                    await rpcCall('session.clear', { id: session.id });
                    if (!validSync(context)) return;
                    directoryMutation++; invalidateSession(session.id);
                    const live = findSession(session.id);
                    if (live) {
                        live.messages = []; live.messageCount = 0; live.preview = '';
                        loadedSessions.delete(session.id);
                        saveState(); renderChat(false, true); renderSessions();
                    }
                    requestServerSync(session.id);
                } catch (e) { showToast('清空失败：' + e.message, 'error'); }
            }

            function deleteCurrentSession() {
                const session = getCurrentSession();
                if (session) deleteSession(session);
            }

            /* ---------- websocket ---------- */

            let wsEverOpened = false;
            let wsFailCount = 0;
            let wsWasOnline = false;

            // AAM 模式的登录入口：未登录时不经本页表单，直接弹 AAM 统一认证（内网免密体验）。
            // 防循环：sessionStorage 弹跳计数，AAM 连续未成功 3 次后兜底回密码表单；
            // ?login=1 强制本页表单（admin 本地密码入口）。主动退出不走这里（logout 直接开表单）。
            async function showLoginEntry() {
                const forceLocal = new URLSearchParams(location.search).get('login') === '1';
                if (!forceLocal) {
                    try {
                        const cfg = await fetch('/auth/config').then(r => r.ok ? r.json() : null);
                        if (cfg && cfg.aam) {
                            const bounces = Number(sessionStorage.getItem('ywmAamBounce') || '0');
                            if (bounces < 3) {
                                sessionStorage.setItem('ywmAamBounce', String(bounces + 1));
                                location.replace('/auth/aam/login');
                                return;
                            }
                            showToast('统一认证未成功，可改用账号密码登录', 'warning');
                        }
                    } catch (e) { /* 配置查询失败按本页表单走 */ }
                }
                els.loginOverlay.classList.add('open');
                hideBoot();
            }

            function connect() {
                if (ws) return;
                if (!state.token) {
                    void showLoginEntry();
                    return;
                }
                els.loginOverlay.classList.remove('open');
                setConnectionStatus('connecting', '连接中…');
                wsEverOpened = false;
                // 凭证走首帧 auth 消息，不再拼进 URL——反代 access log 与浏览器历史不落 token
                ws = new WebSocket(WS_URL + '?scope=own');
                const connection = ws;

                const onAuthed = () => {
                    const wasOffline = !!wsWasOnline;
                    wsConnected = true;
                    registeredAgents.clear();
                    agentRegistryReady = false;
                    agentRegistryError = ''; agentRegistryRequest = null;
                    warmLocalDraft(state.currentAgentId);
                    void syncAgentRegistry();
                    void people.sync();
                    void directChat.sync();
                    wsEverOpened = true;
                    wsWasOnline = true;
                    wsFailCount = 0;
                    setConnectionStatus('connected', '已连接');
                    reconnectDelay = RECONNECT_MIN;
                    updateInputState();
                    requestTaskSummarySync();
                    scheduleTeamRender();
                    if (wasOffline) showToast('已重新连接', 'success');
                    void (async () => {
                        const context = syncContext();
                        await syncGroups();
                        if (validSync(context)) await refreshServerState({ force: true });
                    })();
                };
                let wsAuthed = false;
                const preAuthQueue = [];
                ws.onopen = () => {
                    setConnectionStatus('connecting', '认证中…');
                    ws.send(JSON.stringify({ jsonrpc: '2.0', id: 'auth-1', method: 'auth', params: { token: state.token } }));
                };
                ws.onmessage = (event) => {
                    if (ws !== connection) return;
                    let msg = null;
                    try { msg = JSON.parse(event.data); }
                    catch (e) { console.error('parse error', e); return; }
                    if (!wsAuthed) {
                        if (msg.id === 'auth-1') {
                            if (msg.error) {
                                // 认证失败（多半 token 过期）：预置 2 次，onclose 累计到 3 即回登录页并停止重连
                                wsFailCount = 2;
                                ws.close();
                                return;
                            }
                            wsAuthed = true;
                            onAuthed();
                            for (const m of preAuthQueue) handleMessage(m);
                            return;
                        }
                        // 认证完成前网关不该推别的消息；万一有（竞态）排队等认证后处理
                        preAuthQueue.push(msg);
                        return;
                    }
                    handleMessage(msg);
                };
                ws.onclose = () => {
                    if (ws !== connection) return;
                    sessionSyncEpoch++;
                    ws = null;
                    wsConnected = false;
                    setConnectionStatus('disconnected', '已断开');
                    directChat.connectionChanged();
                    people.render();
                    // 等 RPC 的 promise 立即失败，别让调用方干等到超时
                    for (const rpc of pendingRpc.values()) rpc.reject(new Error('连接断开'));
                    pendingRpc.clear();
                    // 把在跑的 task / 等 RPC 全部判失败——否则 stop 按钮会一直亮、
                    // 消息卡 typing；重连回来 chunk 已丢，恢复不出来
                    failAllPending('连接断开');
                    if (taskSummarySync.synced) taskSummarySync.stale = true;
                    scheduleTeamRender();
                    updateInputState();
                    if (!wsEverOpened) {
                        wsFailCount++;
                        if (wsFailCount >= 3) {
                            // 连续失败：多半是 token 过期——AAM 模式直接弹统一认证，否则回登录页
                            showToast('连接失败或登录已过期，请重新登录', 'warning');
                            wsFailCount = 0;
                            void showLoginEntry();
                            return;
                        }
                    }
                    scheduleReconnect();
                };
                ws.onerror = () => {
                    if (ws !== connection) return;
                    wsConnected = false;
                    setConnectionStatus('disconnected', '连接失败');
                    updateInputState();
                };
            }

            function scheduleReconnect() {
                if (reconnectTimer) return;
                setConnectionStatus('connecting', '重连中…');
                // ±25% 抖动：网关重启时所有已连接页签会在同一时刻醒来形成重连风暴
                reconnectTimer = setTimeout(() => {
                    reconnectTimer = null;
                    connect();
                    reconnectDelay = Math.min(reconnectDelay * 2, RECONNECT_MAX);
                }, Math.round(reconnectDelay * (0.75 + Math.random() * 0.5)));
            }

            function logout() {
                closeSettings();
                resetPeople();
                conversationDrafts.clear();
                registeredAgents.clear(); liveAgentList = []; agentRegistryReady = false;
                pendingAgentLink = null;
                try { sessionStorage.removeItem('ywmRequestedAgent'); } catch {}
                sessionSyncEpoch++;
                loadedSessions.clear(); sessionSyncFailures.clear(); sessionInfoFailures.clear(); inFlightUserMessages.clear(); directoryVersion = null;
                pendingTasks.clear(); pendingRequests.clear();
                resetTaskSummaries();
                closeDrawer();
                presetCache = { userId: null, map: {} };
                state.token = '';
                // 退出即清用户态缓存：下个账号（含同账号重登前）不继承会话视图
                state.user = null;
                state.sessions = {};
                state.groups = {};
                state.agents = {};
                state.currentAgentId = null;
                state.currentSessionId = null;
                state.homeAgentId = null;
                setWorkspaceView('home');
                els.messages.replaceChildren();
                els.drawerBody.replaceChildren();
                els.sessionMenuList.replaceChildren();
                renderAgents(); renderGroups(); renderSessions(); renderChat();
                saveState();
                if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
                if (ws) {
                    ws.onclose = null; // 主动退出不触发重连逻辑
                    ws.close();
                    ws = null;
                }
                wsConnected = false;
                failAllPending('已退出登录');
                setConnectionStatus('disconnected', '未登录');
                updateInputState();
                els.loginOverlay.classList.add('open'); hideBoot();
            }

            function send(obj) {
                if (ws && ws.readyState === WebSocket.OPEN) {
                    ws.send(JSON.stringify(obj));
                }
            }

            /* 通用 RPC 调用（session/message 等请求-响应方法） */
            let rpcSeq = 0;
            const pendingRpc = new Map();
            function rpcCall(method, params, timeoutMs = 10000) {
                return new Promise((resolve, reject) => {
                    if (!ws || ws.readyState !== WebSocket.OPEN) {
                        reject(new Error('连接未就绪'));
                        return;
                    }
                    const id = 'rpc-' + (++rpcSeq) + '-' + generateId();
                    let timer = null;
                    pendingRpc.set(id, {
                        resolve: (v) => { clearTimeout(timer); resolve(v); },
                        reject: (e) => { clearTimeout(timer); reject(e); }
                    });
                    send({ jsonrpc: '2.0', id, method, params });
                    timer = setTimeout(() => {
                        if (pendingRpc.delete(id)) reject(new Error(method + ' 超时'));
                    }, timeoutMs);
                });
            }

            function handleMessage(msg) {
                if (msg.method === 'directory.changed') {
                    void people.sync();
                    directChat.changed();
                } else if (msg.method === 'directory.presence') {
                    people.updatePresence(msg.params?.online);
                } else if (msg.method === 'direct.changed') {
                    directChat.changed(msg.params?.peer_id);
                } else if (msg.method === 'admin.agent.event') {
                    handleAgentEvent(msg.params);
                } else if (msg.method === 'session.changed') {
                    handleSessionChanged(msg.params);
                } else if (msg.method === 'task.changed') {
                    handleTaskChanged(msg.params);
                } else if (msg.method === 'admin.task.progress') {
                    handleTaskProgress(msg.params);
                } else if (msg.method === 'admin.agentList') {
                    handleAgentList(msg.params);
                } else if (msg.method === 'system.capabilities_updated') {
                    handleCapabilitiesUpdated(msg.params);
                } else if (!msg.method && msg.id && (msg.error || msg.result !== undefined)) {
                    handleResponse(msg);
                }
            }

            function handleResponse(msg) {
                const rpc = pendingRpc.get(msg.id);
                if (rpc) {
                    pendingRpc.delete(msg.id);
                    // 保留 JSON-RPC 错误码与 data（如 task.list 的 cursor_expired），调用方据此判断
                    if (msg.error) rpc.reject(Object.assign(new Error(msg.error.message || '请求失败'), {
                        code: msg.error.code, data: msg.error.data
                    }));
                    else rpc.resolve(msg.result);
                    return;
                }
                const taskId = pendingRequests.get(msg.id);
                if (!taskId) return;
                pendingRequests.delete(msg.id);
                if (!msg.error) {
                    const task = pendingTasks.get(taskId);
                    if (task) {
                        task.accepted = true;
                        const session = findSession(task.sessionId);
                        const user = session?.messages.find(m => m.id === task.userMessageId);
                        if (user) inFlightUserMessages.delete(user.id);
                        invalidateSession(task.sessionId); requestServerSync(task.sessionId);
                    }
                    return;
                }
                const task = pendingTasks.get(taskId);
                if (!task) return;
                inFlightUserMessages.delete(task.userMessageId);
                const session = state.sessions[task.agentId]?.[task.sessionId];
                if (session) {
                    updateAssistantMessage(session, task.messageId,
                        { type: 'error', text: msg.error.message || '请求失败' }, true,
                        Date.now() - (task.startTime || task.lastActivity));
                }
                task.done = true;
                pendingTasks.delete(taskId);
                syncChatChrome();
            }

            function agentFromInfo(a, existing) {
                const base = existing || {};
                return {
                    id: a.id,
                    name: a.name || a.id,
                    nickname: a.nickname ?? base.nickname ?? null,
                    online: a.status === 'online' || a.status === 'busy',
                    busy: a.status === 'busy',
                    status: a.status || '',
                    owner: a.owner_id || '',
                    capabilities: a.capabilities || base.capabilities || [],
                    platform: a.platform || base.platform || null,
                    brandId: a.brand_id !== undefined ? a.brand_id : base.brandId ?? null,
                    brandName: a.brand_name !== undefined ? a.brand_name : base.brandName ?? null,
                    logo_url: a.logo_url !== undefined ? a.logo_url : base.logo_url ?? null,
                    approvalStatus: a.approval_status || base.approvalStatus || 'approved',
                    lastHeartbeat: (a.last_heartbeat ?? a.last_seen)
                        ? new Date(a.last_heartbeat ?? a.last_seen).getTime() : (base.lastHeartbeat || null)
                };
            }

            function agentDisplayName(a) {
                if (!a) return '';
                return (a.nickname && a.nickname.trim()) || a.name || a.id;
            }

            async function syncAgentRegistry() {
                if (!wsConnected || !state.user?.id) return;
                const context = syncContext();
                if (agentRegistryRequest && validSync(agentRegistryRequest.context)) return;
                const request = { context };
                agentRegistryRequest = request;
                scheduleTeamRender();
                const rows = new Map();
                let offset = 0, total = Infinity;
                try {
                    while (offset < total) {
                        const result = await rpcCall('agent.list', { owner_id: state.user.id, limit: 200, offset });
                        if (!validSync(context)) return;
                        const page = result.agents || [];
                        for (const agent of page) rows.set(agent.id, agent);
                        offset += page.length;
                        total = Number.isFinite(result.total) ? result.total : offset;
                        if (!page.length) break;
                    }
                    registeredAgents.clear();
                    for (const [id, agent] of rows) registeredAgents.set(id, agent);
                    agentRegistryReady = true;
                    agentRegistryError = '';
                    handleAgentList({ agents: liveAgentList });
                } catch (error) {
                    if (!validSync(context)) return;
                    agentRegistryReady = true;
                    agentRegistryError = String(error?.message || error);
                    if (pendingAgentLink) {
                        pendingAgentLink = null;
                        try { sessionStorage.removeItem('ywmRequestedAgent'); } catch {}
                        showToast('暂时无法加载目标智能体，请稍后重新打开链接', 'warning');
                    }
                    console.warn('agent registry unavailable', error);
                } finally {
                    if (agentRegistryRequest === request) { agentRegistryRequest = null; scheduleTeamRender(); }
                }
            }

            function handleAgentList(params) {
                hideBoot(); // 首轮 agent 数据到达 = 启动完成
                const list = params.agents || [];
                liveAgentList = list;
                const next = {};
                for (const [id, agent] of registeredAgents) next[id] = agentFromInfo({
                    ...agent, status: agent.approval_status === 'pending' ? 'pending' : 'offline'
                }, state.agents[id]);
                list.forEach(a => { next[a.id] = agentFromInfo(a, state.agents[a.id]); });
                for (const entry of people.digitalEntries) {
                    const own = Object.hasOwn(next, entry.id) ? next[entry.id] : null;
                    next[entry.id] = {
                        id: entry.id, name: entry.display_name, digital: entry, online: entry.online,
                        status: entry.online ? 'online' : 'offline', capabilities: [], approvalStatus: 'approved',
                        owner: own?.owner || '', brandName: own?.brandName || '', logo_url: own?.logo_url || ''
                    };
                }
                state.agents = next;
                if (pendingAgentLink) {
                    const id = pendingAgentLink;
                    if (Object.hasOwn(next, id) || agentRegistryReady) {
                        pendingAgentLink = null;
                        try { sessionStorage.removeItem('ywmRequestedAgent'); } catch {}
                        if (Object.hasOwn(next, id)) { selectAgent(id); return; }
                        state.currentAgentId = null; state.currentSessionId = null;
                        showToast('目标智能体不可用或无权访问，请选择其他智能体', 'warning');
                        renderChat();
                    }
                }
                saveState();
                renderAgents();
                renderGroups(); // 群卡片成员名/在线数依赖 agent 列表
                renderSessions(); // 列表头像角标跟随状态刷新
                refreshAgentAvatars();
                updateInputState();
                if (!state.currentAgentId && list.length > 0) {
                    renderChat();
                } else if (state.currentAgentId && !next[state.currentAgentId]) {
                    // current agent disappeared; keep view but mark offline
                    renderChatHeader();
                } else {
                    renderChatHeader();
                }
                scheduleTeamRender();
            }

            function handleAgentEvent(params) {
                const agentId = params.agent_id;
                if (!agentId) return;
                if (params.event === 'register' || params.event === 'online') {
                    const agent = state.agents[agentId] || { id: agentId, name: agentId };
                    agent.online = true;
                    agent.busy = false;
                    state.agents[agentId] = agent;
                    showToast('智能体上线：' + agentDisplayName(agent), 'success');
                } else if (params.event === 'unregister' || params.event === 'offline') {
                    if (state.agents[agentId]) {
                        state.agents[agentId].online = false;
                        state.agents[agentId].busy = false;
                        showToast('智能体离线：' + agentDisplayName(state.agents[agentId]), 'warning');
                    }
                }
                saveState();
                renderAgents();
                renderGroups();
                renderSessions(); // 列表头像角标实时跟随上下线
                refreshAgentAvatars(agentId);
                renderChatHeader(); // 当前对话头部状态同步
                updateInputState(); // 离线提示/占位文案同步
                scheduleTeamRender();
            }

            function handleTaskProgress(params) {
                const taskId = params.task_id;
                let task = pendingTasks.get(taskId);
                if (!task) {
                    // 多端：网关把任务进度按 owner 广播给所有在线端——任务可能由同账号的
                    // 另一台设备/另一个标签页发起。本地有该会话就自动收养并实时渲染；
                    // 本地没有此会话则忽略，等打开会话时由服务端对账取回。
                    if (!params.session_id) return;
                    let ownerKey = null;
                    let session = null;
                    for (const key of Object.keys(state.sessions)) {
                        const s = state.sessions[key]?.[params.session_id];
                        if (s) { session = s; ownerKey = key; break; }
                    }
                    if (!session) { requestServerSync(params.session_id); return; }
                    if (session.messages.some(m => m.role === 'assistant' && m.taskId === taskId && m.done && m.__server)) return; // 已有该任务消息（如对账取回过）不重建
                    const existing = session.messages.find(m => m.role === 'assistant' && m.taskId === taskId);
                    const msgId = existing?.id || generateId();
                    if (existing) { existing.done = false; delete existing.errorText; }
                    else appendMessage(session, {
                        id: msgId, role: 'assistant', taskId,
                        agentId: params.group_id ? null : (params.agent_id || null),
                        groupId: params.group_id || null,
                        chunks: [], done: false, createdAt: Date.now()
                    });
                    task = {
                        taskId, messageId: msgId, agentId: ownerKey, sessionId: params.session_id,
                        groupId: params.group_id || null, done: false, adopted: true, accepted: true,
                        // 运行模板步骤（run-xxx:n[#m]）：按 run_id 家族取消（task.cancel 传前缀）
                        baseTaskId: /^run-[a-z0-9]+:/.test(taskId) ? taskId.replace(/:.*$/, '') : undefined,
                        startTime: Date.now(), lastActivity: Date.now()
                    };
                    pendingTasks.set(taskId, task);
                }
                const session = state.sessions[task.agentId]?.[task.sessionId];
                if (!session) return;
                task.lastActivity = Date.now();

                // 编排子任务：占位气泡打"派发"标记（meta 徽标，首条带 parent_task_id 的进度时落）
                if (params.parent_task_id) {
                    const m = session.messages.find(x => x.id === task.messageId);
                    if (m && !m.delegated) {
                        m.delegated = true;
                        if (state.currentAgentId === task.agentId && state.currentSessionId === task.sessionId) renderChat();
                    }
                }

                // 群聊归因：占位气泡首次收到某 agent 的进度时落归因（头像/名称渲染用）
                if (task.groupId && params.agent_id) {
                    const placeholder = session.messages.find(m => m.id === task.messageId);
                    if (placeholder && !placeholder.agentId) {
                        placeholder.agentId = params.agent_id;
                        if (state.currentAgentId === task.agentId && state.currentSessionId === task.sessionId) {
                            renderChat();
                        }
                    }
                }

                // 等待用户裁决（确认/输入/富交互）期间不算"无响应"：看门狗跳过这类任务
                if (params.type === 'confirm_required' || params.type === 'prompt_required' || params.type === 'block_required') {
                    task.waitingForInput = true;
                }

                // 确认框撤销：单独走，不渲染为新 chunk
                if (params.type === 'confirm_cancelled') {
                    task.waitingForInput = false;
                    if (task.agentId === state.currentAgentId && task.sessionId === state.currentSessionId) {
                        const card = els.messages.querySelector(
                            '.interaction-card[data-message-id="' + task.messageId + '"][data-confirm-id="' + (params.confirm_id || '') + '"]'
                        );
                        if (card && !card.classList.contains('answered')) {
                            card.classList.add('answered', 'cancelled');
                            collapseAnsweredCard(card, '已撤销：' + (params.reason || 'task_cancelled'));
                        }
                    }
                    return;
                }

                if (typeof params.percentage === 'number' && !params.done) {
                    task.lastPercentage = params.percentage;
                    if (task.agentId === state.currentAgentId && task.sessionId === state.currentSessionId) {
                        setProgress(params.percentage);
                    }
                }

                const chunk = normalizeChunk(params, task);
                if (chunk) {
                    updateAssistantMessage(session, task.messageId, chunk, false);
                }
                if (params.done || params.error) {
                    task.done = true;
                    const durationMs = Date.now() - (task.startTime || task.lastActivity);
                    if (params.error) {
                        updateAssistantMessage(session, task.messageId, { type: 'error', text: params.error }, true, durationMs);
                    } else {
                        updateAssistantMessage(session, task.messageId, null, true, durationMs);
                    }
                    pendingTasks.delete(taskId);
                    for (const [reqId, tid] of pendingRequests) {
                        if (tid === taskId) pendingRequests.delete(reqId);
                    }
                    notifyTaskCompletion(task, params, durationMs);
                    // 补齐窗口期丢的 chunk：断线间隙 / 刷新恢复 / 多端收养（加入晚于任务起点），
                    // 任务结束落库后向服务端对账，取回完整消息
                    requestServerSync(session.id);
                    // 修复：done 路径之前不刷输入态——typing 指示器卡住、sendBtn 不解禁
                    syncChatChrome();
                }
            }

            /* 看门狗：长时间没有新 chunk 的任务标记为中断，避免 typing 卡死。
               等待用户确认/输入的任务（waitingForInput）不适用——人等多久都正常。 */
            const TASK_STALE_MS = 900_000;
            setInterval(() => {
                const now = Date.now();
                let changed = false;
                for (const [taskId, task] of pendingTasks) {
                    if (task.done || task.waitingForInput || now - task.lastActivity <= TASK_STALE_MS) continue;
                    task.lastActivity = now;
                    requestServerSync(task.sessionId);
                    changed = true;
                }
                if (changed) syncChatChrome();
            }, 10_000);

            function normalizeChunk(params, task) {
                if (params.error) return { type: 'error', text: params.error };
                const type = params.type || 'text';
                if (type === 'confirm_required') {
                    return {
                        type,
                        text: contentText(params),
                        confirmId: params.confirm_id || '',
                    };
                }
                if (type === 'prompt_required') {
                    return {
                        type,
                        text: contentText(params),
                        promptId: params.prompt_id || '',
                        options: Array.isArray(params.options) ? params.options : [],
                        allowFreeText: !!params.allow_free_text,
                        multi: !!params.multi,
                    };
                }
                if (type === 'block_required') {
                    return {
                        type,
                        text: contentText(params),
                        blockId: params.block_id || '',
                        blocks: Array.isArray(params.blocks) ? params.blocks : [],
                    };
                }
                if (type === 'result') {
                    const items = Array.isArray(params.content) ? params.content : [];
                    return {
                        type,
                        name: params.name || '',
                        items,
                        text: items.filter(it => it.type === 'text').map(it => it.text || '').join(''),
                    };
                }
                if (type === 'image' || type === 'resource') {
                    return {
                        type,
                        text: contentText(params),
                        url: params.url || '',
                        uri: params.uri || params.resource?.uri || '',
                        mime: params.mime || params.mimeType || params.resource?.mimeType || '',
                        name: params.name || '',
                        size: params.size,
                        data: params.data || params.resource?.text || '',
                    };
                }
                if (Array.isArray(params.content) && params.content.length > 0) {
                    return { type, text: params.content.map(item => item.text || '').join(''),
                        name: params.name || '', arguments: params.arguments };
                }
                if (typeof params.content === 'string' && params.content) {
                    return { type, text: params.content, name: params.name || '', arguments: params.arguments };
                }
                return null;
            }

            function contentText(params) {
                if (Array.isArray(params.content)) return params.content.map(i => i.text || '').join('');
                return typeof params.content === 'string' ? params.content : '';
            }

            async function uploadAttachment(f, onProgress) {
                // 用 XHR 拿 upload progress；fetch 拿不到上传字节进度。
                return new Promise((resolve) => {
                    let xhr;
                    try {
                        xhr = new XMLHttpRequest();
                    } catch { resolve(null); return; }
                    xhr.open('POST', '/attachments');
                    xhr.setRequestHeader('Content-Type', 'application/json');
                    xhr.setRequestHeader('Authorization', 'Bearer ' + state.token);
                    xhr.upload.onprogress = (e) => {
                        if (e.lengthComputable && onProgress) onProgress(e.loaded / e.total);
                    };
                    xhr.onload = () => {
                        if (xhr.status >= 200 && xhr.status < 300) {
                            try {
                                const r = JSON.parse(xhr.responseText);
                                resolve({ name: r.name, mime: r.mime, size: r.size, url: r.url });
                                return;
                            } catch { /* fallthrough */ }
                        }
                        resolve(null);
                    };
                    xhr.onerror = () => resolve(null);
                    try {
                        xhr.send(JSON.stringify({ name: f.name, mime: f.mime, data: f.dataUrl }));
                    } catch { resolve(null); }
                });
            }

            /* ---------- slash commands ---------- */

            /* C1 会话级 capability 快照：key = agentId + '\n' + sessionId。
               仅存内存层（session 关闭/删除即清理），同 type/name 与全局层冲突时会话层优先。 */
            const sessionCapabilities = new Map();
            // C7：session 打开后等待项目技能加载；15s 未收到会话级快照视为该智能体不做分阶段上报
            let sessionCapLoading = false;
            let sessionCapTimer = null;

            function sessionCapKey(agentId, sessionId) { return agentId + '\n' + sessionId; }

            function handleCapabilitiesUpdated(p) {
                if (!p || !p.agent_id) return;
                if (p.session_id) {
                    sessionCapabilities.set(sessionCapKey(p.agent_id, p.session_id), p.capabilities || []);
                    if (sessionCapLoading) {
                        sessionCapLoading = false;
                        if (sessionCapTimer) { clearTimeout(sessionCapTimer); sessionCapTimer = null; }
                    }
                } else {
                    // 全局层正常走 admin.agentList 广播刷新；此处兜底直接更新（不动会话层）
                    const agent = state.agents[p.agent_id];
                    if (agent && p.capabilities) {
                        agent.capabilities = p.capabilities;
                        renderAgents();
                    }
                }
                renderChatHeader();
            }

            // 会话打开/切换/发任务时评估"正在加载项目技能"态。
            // 只有该会话确有任务在跑且尚无快照时才显示——单纯切换会话不会触发
            // 技能加载,不该转圈;超时记空快照,避免同一会话反复白转。
            function beginSessionCapLoading(session) {
                if (sessionCapTimer) { clearTimeout(sessionCapTimer); sessionCapTimer = null; }
                if (!session || state.agents[session.agentId]?.digital) { sessionCapLoading = false; renderChatHeader(); return; }
                const taskInFlight = [...pendingTasks.values()].some(t => t.sessionId === session.id && !t.done);
                sessionCapLoading = taskInFlight && !sessionCapabilities.has(sessionCapKey(session.agentId, session.id));
                if (sessionCapLoading) {
                    sessionCapTimer = setTimeout(() => {
                        sessionCapLoading = false;
                        sessionCapTimer = null;
                        const s = getCurrentSession();
                        if (s && !sessionCapabilities.has(sessionCapKey(s.agentId, s.id))) {
                            sessionCapabilities.set(sessionCapKey(s.agentId, s.id), []);
                        }
                        renderChatHeader();
                    }, 15_000);
                }
                renderChatHeader();
            }

            function dropSessionCapabilities(agentId, sessionId) {
                sessionCapabilities.delete(sessionCapKey(agentId, sessionId));
            }

            // 同步后清理已不存在的会话快照，防内存累积
            function pruneSessionCapabilities() {
                for (const key of [...sessionCapabilities.keys()]) {
                    const i = key.indexOf('\n');
                    if (!state.sessions[key.slice(0, i)]?.[key.slice(i + 1)]) sessionCapabilities.delete(key);
                }
            }

            // C1 两级合并：会话层快照优先，同 type/name 覆盖全局能力；无会话层即全局
            function mergedCapabilities(agent) {
                const global = (agent && agent.capabilities) || [];
                const session = getCurrentSession();
                if (!session || !agent || session.agentId !== agent.id) return global;
                const scoped = sessionCapabilities.get(sessionCapKey(session.agentId, session.id));
                if (!scoped) return global;
                const overridden = new Set(scoped.map(c => c.type + '/' + c.name));
                return scoped.concat(global.filter(c => !overridden.has(c.type + '/' + c.name)));
            }

            // agent 通过 capabilities 声明的斜杠命令（type:"command"），菜单与解析都从这里来；
            // 当前会话有会话级快照时按合并结果取（项目技能/命令优先）
            function agentCommands(agent) {
                return mergedCapabilities(agent).filter(c => c && c.type === 'command' && c.name);
            }

            function currentModelOf(agent) {
                const cmd = agentCommands(agent).find(c => c.name === 'model');
                return (cmd && cmd.metadata && cmd.metadata.current) || '';
            }

            // 输入文本 → 结构化命令（metadata.command）。未声明的 /xxx 返回 null，
            // 仍按普通文本透传，由 shim 自行解析兜底。
            function parseSlashCommand(text, agent) {
                if (!text.startsWith('/')) return null;
                const m = text.match(/^\/(\S+)(?:\s+([\s\S]*))?$/);
                if (!m) return null;
                const cmd = agentCommands(agent).find(c => c.name === m[1]);
                if (!cmd) return null;
                let rest = (m[2] || '').trim();
                const args = {};
                for (const spec of (cmd.metadata && cmd.metadata.args) || []) {
                    if (spec && spec.type === 'enum' && rest) {
                        const tok = rest.split(/\s+/)[0];
                        if ((spec.options || []).includes(tok)) {
                            args[spec.name || 'value'] = tok;
                            rest = rest.slice(tok.length).trim();
                        }
                    }
                }
                if (rest) args.text = rest;
                return { name: cmd.name, args };
            }

            // 补全菜单状态：mode=cmd 补全命令名，mode=arg 补全枚举参数
            const cmdMenu = { open: false, items: [], active: 0 };

            function firstEnumArgSpec(cmd) {
                return ((cmd.metadata && cmd.metadata.args) || [])
                    .find(s => s && s.type === 'enum' && Array.isArray(s.options));
            }

            function closeCmdMenu() {
                cmdMenu.open = false;
                els.cmdMenu.hidden = true;
            }

            function renderCmdMenu() {
                els.cmdMenu.innerHTML = cmdMenu.items.map((it, i) =>
                    '<div class="cmd-item' + (i === cmdMenu.active ? ' active' : '') + '" data-idx="' + i + '">' +
                    '<span class="cmd-name">' + escapeHtml(it.label) + '</span>' +
                    (it.desc ? '<span class="cmd-desc">' + escapeHtml(it.desc) + '</span>' : '') +
                    '<span class="cmd-kind">' + escapeHtml(it.kind) + '</span></div>'
                ).join('');
                els.cmdMenu.hidden = false;
                els.cmdMenu.querySelectorAll('.cmd-item').forEach(el => {
                    // mousedown + preventDefault：点击菜单时保住输入框焦点
                    el.addEventListener('mousedown', (e) => {
                        e.preventDefault();
                        const it = cmdMenu.items[Number(el.dataset.idx)];
                        if (it) { it.apply(); afterCmdEdit(); }
                    });
                });
            }

            function afterCmdEdit() {
                els.messageInput.focus();
                els.messageInput.setSelectionRange(els.messageInput.value.length, els.messageInput.value.length);
                els.messageInput.dispatchEvent(new Event('input'));
            }

            function updateCmdMenu() {
                const v = els.messageInput.value;
                const session = getCurrentSession();
                // 群聊 @ 补全：光标前是未完成的 @token 时列成员 + @全体
                const group = session && groupFromKey(session.agentId);
                if (group) {
                    const m = v.match(/@([^\s@，。,]*)$/);
                    if (m && !v.slice(0, v.length - m[0].length).includes('\n')) {
                        const prefix = m[1].toLowerCase();
                        const cands = [];
                        if (!prefix || '全体'.includes(prefix) || 'all'.startsWith(prefix)) {
                            cands.push({ id: 'all', label: '@全体', desc: '通知群内所有成员', applyText: '@全体 ' });
                        }
                        for (const aid of group.agentIds) {
                            if (!state.agents[aid]?.online) continue; // 离线成员不可 @，网关派发时也会跳过
                            const name = groupMemberName(aid);
                            if (prefix && !aid.toLowerCase().includes(prefix) && !name.toLowerCase().includes(prefix)) continue;
                            cands.push({ id: aid, label: '@' + name, desc: aid, applyText: '@' + name + ' ' });
                        }
                        if (cands.length) {
                            cmdMenu.items = cands.map(c => ({
                                label: c.label, desc: c.desc, kind: 'mention',
                                apply: () => {
                                    els.messageInput.value = v.slice(0, v.length - m[0].length) + c.applyText;
                                }
                            }));
                            cmdMenu.active = 0;
                            cmdMenu.open = true;
                            renderCmdMenu();
                            return;
                        }
                    }
                    if (!v.startsWith('/')) { closeCmdMenu(); return; }
                }
                const cmds = agentCommands(session && state.agents[session.agentId]);
                if (!v.startsWith('/') || v.includes('\n') || cmds.length === 0) { closeCmdMenu(); return; }
                const spIdx = v.search(/\s/);
                if (spIdx === -1) {
                    // 还在输入命令名：按前缀过滤
                    const prefix = v.slice(1).toLowerCase();
                    cmdMenu.items = cmds.filter(c => c.name.toLowerCase().startsWith(prefix))
                        .map(c => ({
                            label: '/' + c.name,
                            desc: c.description || '',
                            kind: (c.metadata && c.metadata.kind) || 'command',
                            apply: () => {
                                // 统一补尾随空格：有枚举参数则进入参数补全，没有则留位给用户输自由文本
                                els.messageInput.value = '/' + c.name + ' ';
                            }
                        }));
                } else {
                    // 命令名已完整：第一个枚举参数给选项补全
                    const cmd = cmds.find(c => c.name === v.slice(1, spIdx));
                    const spec = cmd && firstEnumArgSpec(cmd);
                    const argPrefix = v.slice(spIdx + 1);
                    if (!spec || /\s/.test(argPrefix)) { closeCmdMenu(); return; }
                    cmdMenu.items = spec.options
                        .filter(o => o.toLowerCase().startsWith(argPrefix.toLowerCase()))
                        .map(o => ({
                            label: o,
                            desc: cmd.description || '',
                            kind: spec.name || 'arg',
                            apply: () => { els.messageInput.value = '/' + cmd.name + ' ' + o; }
                        }));
                }
                if (cmdMenu.items.length === 0) { closeCmdMenu(); return; }
                cmdMenu.active = 0;
                cmdMenu.open = true;
                renderCmdMenu();
            }

            // 重入守卫：附件上传/RPC 期间再按 Enter 不许二次发送（按钮虽禁用，键盘路径仍会进来）
            let sending = false;
            async function sendMessage() {
                if (sending || draftLoading || readingAttachments.has(composerKey)) return;
                sending = true;
                updateInputState();
                try {
                    await doSendMessage();
                } finally {
                    sending = false;
                    renderAttachStrip();
                    updateInputState();
                }
            }

            async function doSendMessage() {
                const text = els.messageInput.value.trim();
                const files = [...composerFiles];
                let sentDraftKey = composerKey;
                const sentUserId = state.user?.id;
                if (!text && files.length === 0) return;
                let session = conversationView();
                if (!session) return;
                if (!ws || ws.readyState !== WebSocket.OPEN) {
                    showToast('连接已断开，无法发送', 'error');
                    return;
                }
                const agent = state.agents[session.agentId];
                if (!agent && !groupFromKey(session.agentId)) {
                    showToast('该智能体暂不可用，草稿已保留', 'warning');
                    return;
                }
                if (agent && !agent.online) {
                    showToast('智能体不在线，无法发送', 'warning');
                    return;
                }
                // 群聊缺 @ 提前拦截，避免用户消息落库后再回滚
                if (groupFromKey(session.agentId) &&
                    parseGroupMentions(text, groupFromKey(session.agentId)).length === 0) {
                    showToast('群聊请 @成员 或 @全体 后发送', 'warning');
                    return;
                }

                if (session.isDraft) {
                    const view = session;
                    try {
                        const id = await createSessionRemote(view.agentId, autoTitle(text || files[0]?.name || '新对话'));
                        if (state.user?.id !== sentUserId) return;
                        session = getSessionsForAgent(view.agentId)[id];
                        const nextDraftKey = draftKey(sentUserId, view.agentId, id);
                        drafts.write(nextDraftKey, { text, files });
                        drafts.delete(sentDraftKey);
                        if (composerKey === sentDraftKey) { composerKey = nextDraftKey; composerVersion++; }
                        sentDraftKey = nextDraftKey;
                        if (state.currentAgentId === view.agentId && !state.currentSessionId) state.currentSessionId = id;
                        if (workspaceView === 'home' && state.currentAgentId === view.agentId && state.currentSessionId === id) {
                            setWorkspaceView('chat');
                            renderChat(false, true);
                        }
                        saveState();
                        if (view.workdir) { session.pendingWorkdir = view.workdir; saveSessionState(view.agentId); }
                        renderSessions(); renderSessionMenu(); renderChatHeader();
                    } catch (error) {
                        showToast('准备会话失败：' + (error.message || error) + '。草稿已保留。', 'error');
                        return;
                    }
                }

                if (session.pendingWorkdir) {
                    try {
                        await rpcCall('session.set_workdir', { id: session.id, workdir: session.pendingWorkdir });
                        session.workdir = session.pendingWorkdir;
                        delete session.pendingWorkdir;
                        saveSessionState(session.agentId);
                        renderChatHeader();
                    } catch (error) {
                        showToast('工作目录未能绑定，请重试发送：' + (error.message || error) + '。草稿已保留。', 'error');
                        return;
                    }
                }

                let uploaded = [];
                if (files.length) {
                    els.sendBtn.disabled = true;
                    // 给每个 attach item 加进度条；item 索引对应 files[i]
                    const items = [...els.attachStrip.children];
                    items.forEach(it => {
                        const bar = document.createElement('div');
                        bar.className = 'attach-progress';
                        const fill = document.createElement('div');
                        fill.className = 'attach-progress-fill';
                        bar.appendChild(fill);
                        it.appendChild(bar);
                        // 上传中禁用移除按钮，避免错位
                        const rm = it.querySelector('.attach-remove');
                        if (rm) rm.style.display = 'none';
                    });
                    const updateProgress = (idx, ratio) => {
                        if (composerKey !== sentDraftKey) return;
                        const it = els.attachStrip.children[idx];
                        if (!it) return;
                        const fill = it.querySelector('.attach-progress-fill');
                        if (fill) fill.style.width = Math.round(ratio * 100) + '%';
                    };
                    uploaded = await Promise.all(files.map((f, i) =>
                        uploadAttachment(f, ratio => updateProgress(i, ratio))
                    ));
                    updateInputState();
                    if (uploaded.some(u => !u)) showToast('附件存储不可用，已内嵌发送', 'warning');
                }

                if (state.user?.id !== sentUserId || !getSessionsForAgent(session.agentId)[session.id]) return;
                if (session.messages.length === 0) {
                    session.title = autoTitle(text || files[0].name);
                    rpcCall('session.rename', { id: session.id, title: session.title })
                        .catch(e => console.warn('auto rename failed', e));
                }
                session.messageCount = (session.messageCount ?? 0) + 2; // 用户消息 + 即将完成的智能体消息
                const history = session.messages.slice(-10).map(m => ({
                    role: m.role,
                    content: m.role === 'user'
                        ? (m.text || '')
                        : (m.chunks || []).filter(c => c.type === 'text').map(c => c.text || '').join('')
                })).filter(h => h.content);
                const userMsgId = generateId();
                const msgAttachments = files.map((a, i) => uploaded[i] || { name: a.name, mime: a.mime, size: a.size });
                if (files.length) {
                    // 图片 dataUrl 只用于本地点击预览，留最近 20 条消息的量防内存常驻膨胀
                    if (attachmentBlobs.size >= 20) {
                        attachmentBlobs.delete(attachmentBlobs.keys().next().value);
                    }
                    attachmentBlobs.set(userMsgId, files.map(a => a.dataUrl));
                }
                appendMessage(session, {
                    id: userMsgId, role: 'user', text,
                    attachments: msgAttachments.length ? msgAttachments : undefined,
                    createdAt: Date.now()
                });
                drafts.delete(sentDraftKey);
                if (composerKey === sentDraftKey) {
                    clearTimeout(draftSaveTimer);
                    composerFiles = [];
                    renderAttachStrip();
                    els.messageInput.value = '';
                    els.messageInput.style.height = 'auto';
                    closeCmdMenu();
                }

                const metadata = {};
                const slashCmd = parseSlashCommand(text, agent);
                if (slashCmd) metadata.command = slashCmd;
                if (msgAttachments.length) {
                    metadata.attachments = msgAttachments.map((a, i) =>
                        a.url ? { ...a } : { ...a, data: files[i].dataUrl });
                }
                if (history.length) metadata.history = history;

                await dispatchTask(session, text, metadata, userMsgId);
            }

            // 任务派发：doSendMessage 正常发送与 regenerateReply 重试共用。
            // 前置条件：用户消息已在 session.messages 里、连接与在线校验由调用方完成。
            async function dispatchTask(session, text, metadata, userMsgId) {
                metadata = { ...metadata, client_message_id: userMsgId };
                const userMessage = session.messages.find(m => m.id === userMsgId);
                const markSubmitting = taskId => {
                    if (userMessage && !userMessage.__server) {
                        userMessage.taskId = taskId; inFlightUserMessages.add(userMessage.id);
                    }
                    invalidateSession(session.id);
                    saveSessionState(session.agentId);
                };
                const group = groupFromKey(session.agentId);
                if (group) {
                    // ---- 群聊路径：@mentions 路由，网关立即返回 fan-out 出的 task_ids ----
                    const mentions = parseGroupMentions(text, group);
                    if (mentions.length === 0) return; // 调用方已前置校验，这里防御
                    const baseTaskId = generateId();
                    markSubmitting(baseTaskId);
                    let taskIds;
                    try {
                        const res = await rpcCall('task.create', {
                            group_id: group.id,
                            task_id: baseTaskId,
                            session_id: session.id,
                            type: 'chat',
                            content: text,
                            mentions,
                            metadata: Object.keys(metadata).length ? metadata : undefined
                        }, 30000);
                        taskIds = (res.task_ids && res.task_ids.length) ? res.task_ids : [baseTaskId];
                        if (userMessage) inFlightUserMessages.delete(userMessage.id);
                        invalidateSession(session.id);
                        if (res.skipped_offline && res.skipped_offline.length) {
                            const names = res.skipped_offline.map(id => {
                                const a = state.agents[id];
                                return a ? agentDisplayName(a) : id;
                            }).join('、');
                            showToast('已跳过离线成员：' + names, 'warning');
                        }
                    } catch (e) {
                        if (userMessage) inFlightUserMessages.delete(userMessage.id);
                        appendMessage(session, {
                            id: generateId(), role: 'assistant', agentId: null, taskId: baseTaskId,
                            chunks: [], done: true, errorText: e.message || String(e), createdAt: Date.now()
                        });
                        renderChat(false, true);
                        showToast('发送失败：' + (e.message || e), 'error');
                        return;
                    }
                    session.messageCount = (session.messageCount ?? 0) + (taskIds.length - 1);
                    taskIds.forEach(tid => {
                        if (session.messages.some(m => m.role === 'assistant' && m.taskId === tid)) return;
                        const mid = generateId();
                        appendMessage(session, {
                            id: mid, role: 'assistant', taskId: tid, agentId: null,
                            chunks: [], done: false, createdAt: Date.now()
                        });
                        pendingTasks.set(tid, {
                            taskId: tid, messageId: mid,
                            agentId: session.agentId, sessionId: session.id,
                            groupId: group.id, baseTaskId,
                            done: false, accepted: true, startTime: Date.now(), lastActivity: Date.now()
                        });
                    });
                    showTyping();
                    setProgress(0);
                    syncChatChrome();
                    // 任务在跑且会话无技能快照 → 进入"正在加载项目技能"态
                    beginSessionCapLoading(getCurrentSession());
                    return;
                }

                const taskId = generateId();
                markSubmitting(taskId);
                const assistantMsgId = generateId();
                appendMessage(session, {
                    id: assistantMsgId,
                    role: 'assistant',
                    taskId,
                    agentId: session.agentId,
                    chunks: [],
                    done: false,
                    createdAt: Date.now()
                });
                pendingTasks.set(taskId, {
                    taskId, messageId: assistantMsgId,
                    agentId: session.agentId, sessionId: session.id, done: false, userMessageId: userMsgId,
                    startTime: Date.now(), lastActivity: Date.now()
                });
                showTyping();
                setProgress(0);
                syncChatChrome();
                beginSessionCapLoading(getCurrentSession());

                const requestId = generateId();
                pendingRequests.set(requestId, taskId);
                send({
                    jsonrpc: '2.0',
                    method: 'task.create',
                    params: {
                        agent_id: session.agentId,
                        task_id: taskId,
                        session_id: session.id,
                        type: 'chat',
                        content: text,
                        metadata: Object.keys(metadata).length ? metadata : undefined
                    },
                    id: requestId
                });
            }

            async function stopCurrentTask() {
                const session = getCurrentSession();
                if (!session) return;
                if (!wsConnected) { showToast('连接已断开，无法取消任务', 'error'); return; }
                const tasks = [...pendingTasks.values()].filter(t => !t.done && !t.cancelling &&
                    t.agentId === session.agentId && t.sessionId === session.id);
                const requests = new Map();
                for (const task of tasks) {
                    task.cancelling = true;
                    const family = task.groupId ? task.baseTaskId || task.taskId.replace(/(?:#.*|:.*)$/, '') : task.taskId;
                    if (!requests.has(family)) requests.set(family, task);
                }
                syncChatChrome();
                await Promise.all([...requests].map(async ([taskId, task]) => {
                    try {
                        await rpcCall('task.cancel', { task_id: taskId, session_id: session.id,
                            ...(task.groupId ? { group_id: task.groupId } : { agent_id: task.agentId }) });
                        requestServerSync(session.id);
                    } catch (e) {
                        for (const entry of tasks) if (pendingTasks.has(entry.taskId)) entry.cancelling = false;
                        showToast('停止失败：' + e.message, 'error');
                    }
                }));
                syncChatChrome();
            }

            /* ---------- login & events ---------- */

            async function login() {
                const name = els.nameInput.value.trim();
                const password = els.passwordInput.value;
                if (!name || !password) {
                    showToast('请输入用户名和密码', 'warning');
                    return;
                }
                els.loginBtn.disabled = true;
                try {
                    const res = await fetch('/auth/login', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ name, password })
                    });
                    if (!res.ok) {
                        showToast(res.status === 401 ? '用户名或密码错误' : '登录失败（HTTP ' + res.status + '）', 'error');
                        return;
                    }
                    const data = await res.json();
                    // 换账号登录：清掉上一账号的本地缓存（会话/群组/智能体），
                    // 否则同浏览器切换账号会把别人的会话串显进来
                    const prevUserId = state.user?.id;
                    if (prevUserId !== data.user.id) resetPeople();
                    state.token = data.token;
                    state.user = data.user;
                    if (prevUserId && prevUserId !== data.user.id) {
                        state.sessions = {};
                        state.groups = {};
                        state.agents = {};
                        state.currentAgentId = null;
                        state.currentSessionId = null;
                    }
                    els.passwordInput.value = '';
                    updateAdminBtn();
                    saveState();
                    try { sessionStorage.removeItem('ywmAamBounce'); } catch (e) { /* 无痕模式等 */ }
                    connect();
                } catch (e) {
                    showToast('登录失败：' + e.message, 'error');
                } finally {
                    els.loginBtn.disabled = false;
                }
            }

            /* ---------- 浮层焦点管理（a11y） ---------- */
            // 所有浮层都用 .open class 开关，观察 class 变化统一处理：
            // 打开时聚焦首个控件、记录原焦点；关闭时还原焦点。Tab 圈定在浮层内。
            const OVERLAY_SEL = '#modalOverlay.open, #groupOverlay.open, #workdirOverlay.open, #pwdOverlay.open, ' +
                '#settingsOverlay.open, #paletteOverlay.open, #agentDrawer.open, #lightbox.open, #loginOverlay.open';
            const FOCUSABLE_SEL = 'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), ' +
                'select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';
            let focusedOverlay = null;
            let lastActiveElement = null;

            function activeOverlay() { return document.querySelector(OVERLAY_SEL); }

            function focusablesIn(root) {
                return [...root.querySelectorAll(FOCUSABLE_SEL)]
                    .filter(el => el.offsetParent !== null || el === document.activeElement);
            }

            const overlayObserver = new MutationObserver(() => {
                const ov = activeOverlay();
                if (ov && ov !== focusedOverlay) {
                    focusedOverlay = ov;
                    lastActiveElement = document.activeElement;
                    const first = focusablesIn(ov)[0];
                    if (first && first !== document.activeElement) first.focus();
                } else if (!ov && focusedOverlay) {
                    focusedOverlay = null;
                    if (lastActiveElement && document.contains(lastActiveElement) &&
                        typeof lastActiveElement.focus === 'function') {
                        lastActiveElement.focus();
                    }
                    lastActiveElement = null;
                }
            });
            overlayObserver.observe(document.body, { subtree: true, attributeFilter: ['class'] });

            function setupEvents() {
                people.mount(document);
                directChat.mount(document);
                document.getElementById('inboxFilter').addEventListener('click', event => {
                    const kind = event.target.closest('[data-inbox]')?.dataset.inbox;
                    if (!['all', 'digital', 'human', 'private'].includes(kind)) return;
                    inboxKind = kind; renderSessions();
                });
                // 失效的自定义品牌图片退回首字标识，不影响人物头像。
                document.addEventListener('error', e => {
                    if (e.target?.classList?.contains('agent-brand-image')) e.target.hidden = true;
                }, true);
                els.loginBtn.addEventListener('click', login);
                // 网关开启统一认证时展示入口（AAM 优先于 OIDC，互斥展示一个入口；失败静默保持账号密码登录）
                let ssoLoginHref = '/auth/oidc/login';
                els.oidcLoginBtn.addEventListener('click', () => { location.href = ssoLoginHref; });
                fetch('/auth/config').then(r => r.ok ? r.json() : null).then(cfg => {
                    if (cfg && cfg.aam) { ssoLoginHref = '/auth/aam/login'; els.oidcLoginBtn.style.display = ''; }
                    else if (cfg && cfg.oidc) els.oidcLoginBtn.style.display = '';
                }).catch(() => {});
                els.nameInput.addEventListener('keydown', e => { if (e.key === 'Enter') login(); });
                els.passwordInput.addEventListener('keydown', e => { if (e.key === 'Enter') login(); });

                els.settingsBtn.addEventListener('click', openSettings);
                els.logoutBtn.addEventListener('click', logout);
                els.settingsClose.addEventListener('click', () => { closeSettings(); saveState(); });
                els.changePwdOpenBtn.addEventListener('click', () => {
                    els.oldPwdInput.value = els.newPwdInput.value = '';
                    els.pwdOverlay.classList.add('open');
                    setTimeout(() => els.oldPwdInput.focus(), 50);
                });
                els.pwdCancel.addEventListener('click', () => els.pwdOverlay.classList.remove('open'));
                els.pwdOverlay.addEventListener('click', (e) => {
                    if (e.target === els.pwdOverlay) els.pwdOverlay.classList.remove('open');
                });
                els.newPwdInput.addEventListener('keydown', e => { if (e.key === 'Enter') els.changePwdBtn.click(); });
                els.changePwdBtn.addEventListener('click', async () => {
                    const oldPwd = els.oldPwdInput.value, newPwd = els.newPwdInput.value;
                    if (!oldPwd || !newPwd) { showToast('请填写当前密码和新密码', 'warning'); return; }
                    try {
                        await rpcCall('user.change_password', { old_password: oldPwd, new_password: newPwd });
                        els.oldPwdInput.value = els.newPwdInput.value = '';
                        els.pwdOverlay.classList.remove('open');
                        showToast('密码已修改', 'success');
                    } catch (e) {
                        showToast('修改失败：' + (e.message || e), 'error');
                    }
                });
                els.adminBtn.addEventListener('click', () => {
                    // 手机新标签(保住聊天页不重载);电脑同页跳转(window.open 易被弹窗拦截)
                    if (window.innerWidth <= 768) window.open('/admin', '_blank');
                    else location.href = '/admin';
                });
                els.settingsOverlay.addEventListener('click', (e) => {
                    if (e.target === els.settingsOverlay) { closeSettings(); saveState(); }
                });
                els.themeSelect.addEventListener('change', () => {
                    state.settings.themeMode = els.themeSelect.value;
                    applySettings(); saveState();
                });
                els.sendWithSelect.addEventListener('change', () => {
                    state.settings.sendWith = els.sendWithSelect.value;
                    applySettings(); saveState(); updateInputState();
                });
                els.densitySelect.addEventListener('change', () => {
                    state.settings.density = els.densitySelect.value;
                    applySettings(); saveState();
                });
                els.notifyToggle.addEventListener('change', async () => {
                    if (els.notifyToggle.checked) {
                        if (!('Notification' in window)) {
                            showToast('当前浏览器不支持通知', 'warning');
                            els.notifyToggle.checked = false;
                            return;
                        }
                        if (Notification.permission !== 'granted') {
                            const perm = await Notification.requestPermission();
                            if (perm !== 'granted') {
                                showToast('已取消：未授权通知', 'warning');
                                els.notifyToggle.checked = false;
                                return;
                            }
                        }
                    }
                    state.settings.notifyOnDone = els.notifyToggle.checked;
                    saveState();
                });

                els.drawerClose.addEventListener('click', closeDrawer);
                els.drawerOverlay.addEventListener('click', closeDrawer);

                els.sidebarToggle.addEventListener('click', () => {
                    state.sidebarCollapsed = !state.sidebarCollapsed;
                    applySidebarCollapsed();
                    saveState();
                });

                els.menuToggle.addEventListener('click', () => setSidebarOpen(!els.sidebar.classList.contains('open')));
                document.getElementById('offlineAgentDetails').addEventListener('click', () => openAgentDrawer(state.currentAgentId));
                document.getElementById('offlinePickAgent').addEventListener('click', () => {
                    switchSidebarSection('agents');
                    state.sidebarCollapsed = false;
                    applySidebarCollapsed();
                    setSidebarOpen(true);
                });
                // 抽屉打开时点击遮罩空白处关闭（遮罩是 #app::after，命中时 target 为 #app）
                document.getElementById('app').addEventListener('click', (e) => {
                    if (e.target.id === 'app' && document.body.classList.contains('sidebar-open')) {
                        setSidebarOpen(false);
                    }
                });
                document.querySelectorAll('#sideRail .rail-item[data-section]').forEach(btn => {
                    btn.addEventListener('click', () => {
                        switchSidebarSection(btn.dataset.section);
                        // 桌面折叠态下选分区：自动展开面板列，避免点了没反应
                        if (state.sidebarCollapsed) {
                            state.sidebarCollapsed = false;
                            applySidebarCollapsed();
                            saveState();
                        }
                        // 移动端：选分区后自动展开面板抽屉
                        if (window.matchMedia('(max-width: 768px)').matches) setSidebarOpen(true);
                    });
                });
                els.newGroupBtn.addEventListener('click', () => openGroupModal(null));
                els.groupCancel.addEventListener('click', closeGroupModal);
                els.groupCreate.addEventListener('click', saveGroupFromModal);
                els.groupOverlay.addEventListener('click', (e) => {
                    if (e.target === els.groupOverlay) closeGroupModal();
                });
                els.groupMemberList.addEventListener('change', refreshGroupManagerOptions);
                els.workdirCancel.addEventListener('click', closeWorkdirModal);
                els.workdirClear.addEventListener('click', () => saveSessionWorkdir(true));
                els.workdirSave.addEventListener('click', () => saveSessionWorkdir(false));
                els.workdirOverlay.addEventListener('click', (e) => {
                    if (e.target === els.workdirOverlay) closeWorkdirModal();
                });

                // 群组协作模板 / 运行记录
                els.runPresetRow.addEventListener('click', (e) => {
                    const btn = e.target.closest('.run-preset');
                    if (!btn) return;
                    runPreset = btn.dataset.preset;
                    applyRunPresetUI();
                });
                els.runCancel.addEventListener('click', closeRunModal);
                els.runLaunch.addEventListener('click', () => void launchRun());
                els.runOverlay.addEventListener('click', (e) => {
                    if (e.target === els.runOverlay) closeRunModal();
                });
                els.runAddStep.addEventListener('click', addRunStepRow);
                els.runTopicInput.addEventListener('keydown', (e) => {
                    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); void launchRun(); }
                });
                els.runsClose.addEventListener('click', closeRunsModal);
                els.runsRefresh.addEventListener('click', () => void refreshRuns());
                els.runsOverlay.addEventListener('click', (e) => {
                    if (e.target === els.runsOverlay) closeRunsModal();
                });
                els.workdirInput.addEventListener('keydown', (e) => {
                    if (e.key === 'Enter') { e.preventDefault(); saveSessionWorkdir(false); }
                    if (e.key === 'Escape') closeWorkdirModal();
                });
                els.groupNameInput.addEventListener('keydown', (e) => {
                    if (e.key === 'Enter') { e.preventDefault(); saveGroupFromModal(); }
                });
                els.clearChatBtn.addEventListener('click', clearCurrentSession);
                els.deleteSessionBtn.addEventListener('click', deleteCurrentSession);
                document.getElementById('newChatBtn').addEventListener('click', newSession);
                document.getElementById('discardDraftBtn').addEventListener('click', discardLocalDraft);
                document.getElementById('homeBtn').addEventListener('click', goHome);
                document.getElementById('dashboardBtn').addEventListener('click', goHome);
                bindTeamHomeEvents();
                document.getElementById('agentDetailsBtn').addEventListener('click', () => openAgentDrawer(state.currentAgentId));
                const actionMenu = document.getElementById('chatActionsMenu');
                actionMenu.addEventListener('toggle', () => {
                    document.getElementById('discardDraftBtn').hidden = !hasUnsentDraft();
                });
                actionMenu.addEventListener('click', e => {
                    if (e.target.closest('button')) actionMenu.open = false;
                });
                document.addEventListener('click', e => {
                    if (!actionMenu.contains(e.target)) actionMenu.open = false;
                });
                els.searchChatBtn.addEventListener('click', () => toggleChatSearch());
                els.exportChatBtn.addEventListener('click', exportSession);
                els.chatSearchClose.addEventListener('click', () => toggleChatSearch(false));
                els.chatSearchInput.addEventListener('input', scheduleFilterMessages);
                els.chatSearchCount.addEventListener('click', () => {
                    if (els.chatSearchCount.classList.contains('can-load')) loadEarlierAndResearch();
                });
                els.chatSearchInput.addEventListener('keydown', (e) => {
                    if (e.key === 'Escape') { toggleChatSearch(false); }
                    else if (e.key === 'Enter') {
                        e.preventDefault();
                        if (e.shiftKey) searchPrev(); else searchNext();
                    } else if (e.key === 'ArrowDown' && searchHits.length > 0) {
                        e.preventDefault();
                        searchNext();
                    } else if (e.key === 'ArrowUp' && searchHits.length > 0) {
                        e.preventDefault();
                        searchPrev();
                    }
                });

                els.sendBtn.addEventListener('click', sendMessage);
                els.stopBtn.addEventListener('click', stopCurrentTask);

                els.messageInput.addEventListener('keydown', e => {
                    if (isCompositionKey(e)) return;
                    // 斜杠命令菜单打开时优先响应导航键，Enter/Tab 选中而不是发送
                    if (cmdMenu.open) {
                        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                            e.preventDefault();
                            cmdMenu.active = (cmdMenu.active + (e.key === 'ArrowDown' ? 1 : -1) + cmdMenu.items.length) % cmdMenu.items.length;
                            renderCmdMenu();
                            return;
                        }
                        if (e.key === 'Enter' || e.key === 'Tab') {
                            e.preventDefault();
                            const it = cmdMenu.items[cmdMenu.active];
                            if (it) { it.apply(); afterCmdEdit(); }
                            return;
                        }
                        if (e.key === 'Escape') {
                            e.preventDefault();
                            closeCmdMenu();
                            return;
                        }
                    }
                    if (e.key !== 'Enter') return;
                    if (state.settings.sendWith === 'cmd-enter') {
                        if (e.metaKey || e.ctrlKey) {
                            e.preventDefault();
                            sendMessage();
                        }
                    } else if (!e.shiftKey) {
                        e.preventDefault();
                        sendMessage();
                    }
                });
                els.messageInput.addEventListener('input', () => {
                    clearTimeout(draftSaveTimer);
                    draftSaveTimer = setTimeout(saveComposer, 250);
                    updateInputState();
                    updateCmdMenu();
                    els.messageInput.style.height = 'auto';
                    els.messageInput.style.height = Math.min(els.messageInput.scrollHeight, 200) + 'px';
                });
                els.messageInput.addEventListener('blur', saveComposer);

                els.attachBtn.addEventListener('click', () => els.fileInput.click());
                els.fileInput.addEventListener('change', () => {
                    addFiles(els.fileInput.files);
                    els.fileInput.value = '';
                });
                els.messageInput.addEventListener('paste', (e) => {
                    if (e.clipboardData && e.clipboardData.files.length > 0) {
                        e.preventDefault();
                        addFiles(e.clipboardData.files);
                    }
                });
                ['dragenter', 'dragover'].forEach(ev =>
                    els.inputBox.addEventListener(ev, (e) => {
                        e.preventDefault();
                        els.inputBox.classList.add('dragging');
                    }));
                ['dragleave', 'drop'].forEach(ev =>
                    els.inputBox.addEventListener(ev, (e) => {
                        e.preventDefault();
                        els.inputBox.classList.remove('dragging');
                    }));
                els.inputBox.addEventListener('drop', (e) => {
                    if (e.dataTransfer && e.dataTransfer.files.length > 0) {
                        addFiles(e.dataTransfer.files);
                    }
                });

                els.lightbox.addEventListener('click', (e) => {
                    if (e.target === els.lightbox || e.target === els.lightboxContent) {
                        els.lightbox.classList.remove('open');
                    }
                });
                els.lightboxPrev.addEventListener('click', (e) => { e.stopPropagation(); lbStep(-1); });
                els.lightboxNext.addEventListener('click', (e) => { e.stopPropagation(); lbStep(1); });

                els.modalOk.addEventListener('click', () => closeModal(true));
                els.modalCancel.addEventListener('click', () => closeModal(false));
                els.modalOverlay.addEventListener('click', (e) => {
                    if (e.target === els.modalOverlay) closeModal(false);
                });

                els.chatContainer.addEventListener('scroll', () => {
                    const el = els.chatContainer;
                    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 60;
                    stickToBottom = atBottom;
                    els.scrollBottomBtn.classList.toggle('visible',
                        !atBottom && el.scrollHeight > el.clientHeight + 100);
                });
                els.scrollBottomBtn.addEventListener('click', () => {
                    stickToBottom = true;
                    els.scrollBottomBtn.classList.remove('visible');
                    scrollToBottom(true);
                });

                els.sessionSearch.addEventListener('input', () => {
                    sessionQuery = els.sessionSearch.value.trim();
                    renderSessions();
                });

                els.sessionMenuBtn.addEventListener('click', (e) => {
                    e.stopPropagation();
                    toggleSessionMenu();
                });
                els.sessionMenu.addEventListener('click', (e) => e.stopPropagation());
                els.sessionMenuSearch.addEventListener('input', () => {
                    sessionMenuQuery = els.sessionMenuSearch.value.trim();
                    renderSessionMenu();
                });
                els.sessionMenuNew.addEventListener('click', () => newSession());
                document.addEventListener('click', (e) => {
                    if (els.sessionMenu.classList.contains('open') &&
                        !e.target.closest('#sessionMenu, #sessionMenuBtn')) {
                        toggleSessionMenu(false);
                    }
                });

                window.addEventListener('keydown', (e) => {
                    if (e.key === 'Tab') {
                        const ov = activeOverlay();
                        if (!ov) return;
                        const items = focusablesIn(ov);
                        if (items.length === 0) return;
                        const first = items[0], last = items[items.length - 1];
                        if (!ov.contains(document.activeElement)) {
                            e.preventDefault(); first.focus();
                        } else if (e.shiftKey && document.activeElement === first) {
                            e.preventDefault(); last.focus();
                        } else if (!e.shiftKey && document.activeElement === last) {
                            e.preventDefault(); first.focus();
                        }
                        return;
                    }
                    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
                        e.preventDefault();
                        if (paletteOpen) { closePalette(); } else { openPalette(); }
                    }
                    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'b') {
                        e.preventDefault();
                        state.sidebarCollapsed = !state.sidebarCollapsed;
                        saveState();
                        applySidebarCollapsed();
                    }
                    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'n') {
                        if (directChat.activePeer) return;
                        e.preventDefault();
                        if (state.currentAgentId) newSession();
                    }
                    if (e.key === 'Escape') {
                        document.getElementById('chatActionsMenu').open = false;
                        els.lightbox.classList.remove('open');
                        toggleSessionMenu(false);
                        closeDrawer();
                        els.pwdOverlay.classList.remove('open');
                        els.workdirOverlay.classList.remove('open');
                        els.runOverlay.classList.remove('open');
                        els.runsOverlay.classList.remove('open');
                        if (els.settingsOverlay.classList.contains('open')) { closeSettings(); saveState(); }
                    }
                    if (els.lightbox.classList.contains('open')) {
                        if (e.key === 'ArrowLeft') { e.preventDefault(); lbStep(-1); }
                        else if (e.key === 'ArrowRight') { e.preventDefault(); lbStep(1); }
                    }
                });

                els.paletteInput.addEventListener('input', () => renderPalette(els.paletteInput.value));
                els.paletteInput.addEventListener('keydown', (e) => {
                    if (isCompositionKey(e)) return;
                    if (e.key === 'ArrowDown') {
                        e.preventDefault();
                        setPaletteIndex(Math.min(paletteIndex + 1, paletteItems.length - 1));
                    } else if (e.key === 'ArrowUp') {
                        e.preventDefault();
                        setPaletteIndex(Math.max(paletteIndex - 1, 0));
                    } else if (e.key === 'Enter') {
                        e.preventDefault();
                        runPaletteItem(paletteIndex);
                    } else if (e.key === 'Escape') {
                        closePalette();
                    }
                });
                els.paletteOverlay.addEventListener('click', (e) => {
                    if (e.target === els.paletteOverlay) closePalette();
                });


                window.addEventListener('storage', e => {
                    if (e.key !== STORAGE_KEY) return;
                    const cached = loadState();
                    if (cached.user?.id !== state.user?.id || cached.token !== state.token) {
                        saveComposer(); sessionSyncEpoch++;
                        pendingTasks.clear(); pendingRequests.clear(); loadedSessions.clear(); sessionSyncFailures.clear(); sessionInfoFailures.clear(); inFlightUserMessages.clear(); directoryVersion = null;
                        if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
                        if (ws) { ws.onclose = null; ws.close(); ws = null; }
                        wsConnected = false;
                        resetPeople();
                        for (const rpc of pendingRpc.values()) rpc.reject(new Error('登录状态已改变'));
                        pendingRpc.clear();
                        state = cached;
                        resetTaskSummaries();
                        presetCache = { userId: null, map: {} };
                        closeDrawer();
                        workspaceView = state.workspaceView || (state.currentAgentId ? 'chat' : 'home');
                        composerKey = null;
                        renderAgents(); renderGroups(); renderSessions(); renderChat();
                        connect();
                    } else {
                        state.settings = cached.settings;
                    }
                    applySettings();
                });
                window.addEventListener('focus', maybeRefreshOnFocus);
                window.addEventListener('online', () => { if (wsConnected) requestServerSync(); else connect(); });
            }

            // 移动端侧栏抽屉开关：同步 body.sidebar-open 驱动遮罩样式
            function setSidebarOpen(open) {
                const mobile = window.innerWidth <= 768;
                els.sidebar.classList.toggle('open', open && mobile);
                document.body.classList.toggle('sidebar-open', open && mobile);
            }

            function applySidebarCollapsed() {
                const collapsed = !!state.sidebarCollapsed;
                document.getElementById('app').classList.toggle('sidebar-collapsed', collapsed);
                if (els.sidebarToggle) {
                    els.sidebarToggle.innerHTML = collapsed
                        ? '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4"><rect x="2" y="2.5" width="12" height="11" rx="1.5"/><path d="M6.8 6.2l2.4 1.8-2.4 1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>'
                        : '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4"><rect x="2" y="2.5" width="12" height="11" rx="1.5"/><path d="M6.2 2.5v11"/></svg>';
                    els.sidebarToggle.title = collapsed ? '展开侧栏' : '折叠侧栏';
                }
            }

            // 飞书式一级导航：rail 图标 ↔ 侧栏分区面板互斥切换
            function switchSidebarSection(section) {
                if (!['sessions', 'directory', 'agents', 'groups'].includes(section)) section = 'sessions';
                state.sidebarSection = section;
                saveState();
                document.querySelectorAll('#sideRail .rail-item[data-section]').forEach(b =>
                    { b.classList.toggle('active', b.dataset.section === section);
                      if (b.dataset.section === section) b.setAttribute('aria-current', 'page');
                      else b.removeAttribute('aria-current'); });
                const panels = { sessions: 'panelSessions', directory: 'panelDirectory', agents: 'panelAgents', groups: 'panelGroups' };
                if (section === 'directory') people.render();
                Object.values(panels).forEach(id => {
                    const el = document.getElementById(id);
                    if (el) el.classList.toggle('active', id === panels[section]);
                });
            }

            function init() {
                // 防止浏览器在硬刷新后还原 input 值（sessionSearch 被填回 → 列表被过滤）
                if (els.sessionSearch) { els.sessionSearch.value = ''; sessionQuery = ''; }
                // Chrome 密码管理器对登录表单的字段会无视 autocomplete=off，常在 JS init
                // 之后才把"admin"等用户名 autofill 到页面首个 text input（即 sessionSearch）。
                // type=search + autocomplete=nope + 延迟清空三重兜底。
                setTimeout(() => {
                    if (els.sessionSearch && els.sessionSearch.value) {
                        els.sessionSearch.value = '';
                        sessionQuery = '';
                        renderSessions();
                    }
                }, 400);
                recoverPendingTasks();
                applySettings();
                applySidebarCollapsed();
                switchSidebarSection(state.sidebarSection);
                // 旧版 user:xxx token 已失效，强制重新登录
                if (state.token && !state.user) state.token = '';
                els.nameInput.value = state.user?.name || '';
                updateAdminBtn();
                setupEvents();
                renderAgents();
                renderGroups();
                renderSessions();
                renderChat(false, true);
                updateInputState();
                setInterval(() => {
                    if (!document.hidden && hasActiveTask()) {
                        renderTaskStatus();
                    }
                }, 1000);
                setInterval(() => { if (!document.hidden) { requestServerSync(); requestTaskSummarySync(); } }, SYNC_FALLBACK_MS);
                // 心跳等相对时间标签每分钟刷新一次
                setInterval(() => {
                    if (document.hidden) return; // 后台标签页不空转，回前台事件会触发别的刷新兜底
                    renderAgents(); renderSessions();
                }, 60_000); // 相对时间/心跳展示保鲜
                // 先用 HTTP 验一次缓存的 token：失效就清掉直接停在登录页。
                // 否则会乐观进主界面，WS 三次 401 重试后又弹回登录页
                if (state.token) {
                    validateCachedToken().then(connect);
                } else {
                    void showLoginEntry();
                }
            }

            async function validateCachedToken() {
                try {
                    const res = await fetch('/auth/me', {
                        headers: { Authorization: 'Bearer ' + state.token }
                    });
                    if (res.status === 401) {
                        // token 作废：清掉后 connect() 会停在登录页（用户名保留预填）
                        state.token = '';
                        state.user = null;
                        saveState();
                        updateAdminBtn();
                        showToast('登录已过期，请重新登录', 'warning');
                    } else if (res.ok) {
                        const data = await res.json();
                        if (data.user) {
                            state.user = data.user;
                            els.nameInput.value = data.user.name || '';
                            updateAdminBtn();
                            saveState();
                            try { sessionStorage.removeItem('ywmAamBounce'); } catch (e) { /* 无痕模式等 */ }
                        }
                    }
                } catch (e) {
                    /* 网络异常时交给 WS 重连流程处理 */
                }
            }

            init();
            // PWA：注册后可添加到主屏，独立窗口打开。仅安全上下文（HTTPS/localhost）生效
            if ('serviceWorker' in navigator && window.isSecureContext) {
                navigator.serviceWorker.register('/sw.js').catch(e => console.warn('sw register failed', e));
            }
        })();
