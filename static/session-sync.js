// The server owns recorded history; local messages only bridge optimistic sends
// and live task streams until the corresponding server snapshot catches up.
const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const validId = value => typeof value === 'string' && value.length > 0;
const validMessage = value => isRecord(value) && validId(value.id)
    && (value.role === 'user' || value.role === 'assistant');
const timestamp = message => Number.isFinite(message.createdAt) ? message.createdAt : 0;
const taskKey = message => validId(message.taskId) ? JSON.stringify([message.role, message.taskId]) : null;

export function decodeSessionCache(value) {
    try {
        // Older clients serialized the target map twice. Accept both formats,
        // but do not recursively parse arbitrary strings from damaged storage.
        for (let depth = 0; depth < 2 && typeof value === 'string'; depth++) value = JSON.parse(value);
    } catch { return {}; }
    if (!isRecord(value)) return {};
    const sessions = {};
    for (const [id, session] of Object.entries(value)) {
        if (['__proto__', 'constructor', 'prototype'].includes(id)
            || !isRecord(session) || !validId(session.id) || session.id !== id
            || !Array.isArray(session.messages)) continue;
        sessions[id] = {
            ...session,
            messages: session.messages.filter(validMessage).map(message => message.role === 'assistant'
                ? { ...message, chunks: Array.isArray(message.chunks) ? message.chunks : [] }
                : { ...message })
        };
    }
    return sessions;
}

export function cacheReplacer(key, value) {
    if ((key === 'data' || key === 'dataUrl') && typeof value === 'string' && value.length > 4096) {
        return undefined;
    }
    return value;
}

export function mergeRemoteSession(agentId, remote, existing) {
    const session = isRecord(existing) && existing.id === remote.id ? existing : {};
    // Update metadata in place: requests and task streams may still reference
    // this entity while a directory refresh is in flight.
    Object.assign(session, {
        id: remote.id,
        agentId,
        title: typeof remote.title === 'string' ? remote.title : '',
        workdir: remote.workdir ?? null,
        createdAt: remote.created_at,
        updatedAt: remote.updated_at,
        messageCount: Number.isFinite(remote.message_count) ? Math.max(0, remote.message_count) : 0,
        preview: typeof remote.preview === 'string' ? remote.preview : '',
        messages: Array.isArray(session.messages) ? session.messages : [],
        pinned: !!session.pinned,
        hasUnread: !!session.hasUnread
    });
    if (Number.isSafeInteger(remote.history_version)) session.remoteHistoryVersion = remote.history_version;
    else delete session.remoteHistoryVersion;
    return session;
}

export function reconcileHistory(localMessages, storedMessagesLocal, {
    activeMessages = [],
    total = 0,
    preserveOlder = true,
    optimisticTaskIds = new Set(),
    activeTaskIds = new Set(),
    advancedTaskIds = new Set()
} = {}) {
    const local = (Array.isArray(localMessages) ? localMessages : []).filter(validMessage);
    const stored = (Array.isArray(storedMessagesLocal) ? storedMessagesLocal : []).filter(validMessage)
        .map(message => ({ ...message, __server: true }));
    const active = (Array.isArray(activeMessages) ? activeMessages : []).filter(validMessage);
    const localIds = new Set(local.map(message => message.id));
    const confirmed = local.filter(message => message.__server === true);
    const oldestStored = stored.length ? Math.min(...stored.map(timestamp)) : Infinity;
    // A page that overlaps the loaded history can extend it backwards. An
    // empty/shorter snapshot or a changed page must not resurrect deleted rows.
    const keepOlder = preserveOlder && total > 0 && total >= confirmed.length
        && stored.some(message => localIds.has(message.id));

    const selected = new Set();
    const byId = new Map();
    const byTask = new Map();
    function remove(message) {
        selected.delete(message);
        if (byId.get(message.id) === message) byId.delete(message.id);
        const key = taskKey(message);
        if (key && byTask.get(key) === message) byTask.delete(key);
    }
    function add(message) {
        const key = taskKey(message);
        const sameId = byId.get(message.id);
        const sameTask = key && byTask.get(key);
        if (sameId) remove(sameId);
        if (sameTask && sameTask !== sameId) remove(sameTask);
        selected.add(message);
        byId.set(message.id, message);
        if (key) byTask.set(key, message);
    }
    if (keepOlder) {
        confirmed.filter(message => timestamp(message) < oldestStored).forEach(add);
    }
    const snapshotTaskIds = new Set(active.map(message => message.taskId).filter(validId));
    const live = local.filter(message => validId(message.taskId)
        && (optimisticTaskIds.has(message.taskId) || activeTaskIds.has(message.taskId)
            || snapshotTaskIds.has(message.taskId) || advancedTaskIds.has(message.taskId)));
    live.forEach(add);
    active.forEach(add);
    // The request's task snapshot may predate chunks already received locally.
    // Only the local live stream wins here; finalized server history wins last.
    live.filter(message => advancedTaskIds.has(message.taskId)).forEach(add);
    stored.forEach(add);
    return [...selected].sort((a, b) => timestamp(a) - timestamp(b)
        || Number(a.role === 'assistant') - Number(b.role === 'assistant'));
}
