// View-only mapping of real agent/task facts to local character portraits.
// Callers own preferences; this module has no browser state or side effects.
import { colleaguePresets } from './colleague-presets.js';
export { colleaguePresets } from './colleague-presets.js';

const STATUS_LABELS = Object.freeze({
    idle: '在线待命', working: '正在工作', waiting: '等你确认', busy: '忙碌中',
    offline: '已离线', unknown: '状态未知', reconnecting: '正在重新连接'
});
const TERMINAL = new Set(['completed', 'complete', 'done', 'succeeded', 'failed', 'error',
    'cancelled', 'canceled', 'timeout', 'interrupted']);
const LIVE = new Set(['running', 'working', 'executing', 'waiting', 'waiting_for_input', 'awaiting_input']);
const POSES = new Set(['neutral', 'working', 'raised']);
const PRESENCES = new Set(['online', 'offline', 'unknown', 'reconnecting']);
const firstText = (...values) => values.find(value => typeof value === 'string' && value.trim())?.trim() || '';
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {};
const escapeAttribute = value => String(value).replace(/[&<>"']/g,
    character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]);

function taskId(task) { return firstText(task.taskId, task.task_id, task.id); }
function taskAgent(task) {
    // For group tasks, agentId can name the owning group. A caller with the
    // attributed message supplies targetAgentId rather than guessing a member.
    return firstText(task.targetAgentId, task.target_agent_id, task.executorAgentId, task.agent_id, task.agentId);
}
function taskStatus(task) { return firstText(task.status).toLowerCase(); }
function isWaiting(task) {
    return task.waitingForInput === true || taskStatus(task) === 'waiting'
        || taskStatus(task) === 'waiting_for_input' || taskStatus(task) === 'awaiting_input';
}
function taskTime(task) {
    const value = task.startTime ?? task.created_at ?? task.startedAt;
    return Number.isFinite(value) ? value : Infinity;
}
function activeTasksFor(agentId, tasks) {
    if (!agentId) return [];
    const result = new Map();
    const terminalIds = new Set();
    for (const candidate of Array.isArray(tasks) ? tasks : []) {
        const task = object(candidate);
        const id = taskId(task);
        if (!id || taskAgent(task) !== agentId) continue;
        const status = taskStatus(task);
        // Terminal evidence always wins over a leftover waiting/running flag.
        if (task.done === true || TERMINAL.has(status)) { terminalIds.add(id); result.delete(id); continue; }
        if (terminalIds.has(id) || (status && !LIVE.has(status))) continue;
        if (!status && task.done !== false && !isWaiting(task)) continue;
        result.set(id, task);
    }
    return [...result.values()].sort((a, b) => Number(isWaiting(b)) - Number(isWaiting(a))
        || taskTime(a) - taskTime(b) || (taskId(a) < taskId(b) ? -1 : taskId(a) > taskId(b) ? 1 : 0));
}
function agentRole(agent) {
    const capabilities = Array.isArray(agent.capabilities) ? agent.capabilities : [];
    const names = [...new Set(capabilities.map(capability => {
        if (typeof capability === 'string') return capability.trim();
        const item = object(capability);
        // Slash commands describe controls, not an invented job assignment.
        return item.type === 'command' ? '' : firstText(item.name, item.description, item.type);
    }).filter(Boolean))].slice(0, 3);
    const product = firstText(agent.brandName, agent.brand_name);
    return [...new Set([product, ...names].filter(Boolean))].join(' · ')
        || firstText(agent.name, agent.nickname) || '智能体';
}
function agentPlatform(agent) {
    if (typeof agent.platform === 'string') {
        try { return object(JSON.parse(agent.platform)); } catch { return {}; }
    }
    return object(agent.platform);
}

/** Strings are plain data for textContent/escaped templates, never trusted HTML.
 * tasks accepts pendingTasks values or raw active_tasks. Group tasks must carry
 * the actual executor in targetAgentId/target_agent_id/agent_id.
 */
export function colleagueView(agent, { tasks = [], connected = true, synced = true } = {}) {
    agent = object(agent);
    const id = firstText(agent.id, agent.agent_id);
    const name = firstText(agent.nickname, agent.name, agent.brandName, agent.brand_name, id) || '智能体';
    const platform = agentPlatform(agent);
    const device = [firstText(platform.hostname, id) || '设备信息待同步',
        firstText(platform.os), firstText(platform.arch)].filter(Boolean).join(' · ');
    const active = activeTasksFor(id, tasks);
    const waitingCount = active.filter(isWaiting).length;
    const task = active[0] || null;
    const declared = firstText(agent.presence, agent.status).toLowerCase();
    let presence;
    if (!connected) presence = 'reconnecting';
    else if (!synced || !id || declared === 'unknown' || declared === 'pending') presence = 'unknown';
    else if (declared === 'reconnecting' || declared === 'connecting') presence = 'reconnecting';
    else if (typeof agent.online === 'boolean') presence = agent.online ? 'online' : 'offline';
    else if (declared === 'online' || declared === 'busy') presence = 'online';
    else if (declared === 'offline') presence = 'offline';
    else presence = 'unknown';
    let status = presence;
    let pose = 'neutral';
    if (presence === 'online') {
        if (waitingCount) { status = 'waiting'; pose = 'raised'; }
        else if (task) { status = 'working'; pose = 'working'; }
        else status = agent.busy === true || declared === 'busy' ? 'busy' : 'idle';
    }
    return { id, name, role: agentRole(agent), device, status, label: STATUS_LABELS[status], pose, task,
        waitingCount, taskCount: active.length, presence, stale: !connected || !synced };
}

function identityHash(agent) {
    // Never seed from a mutable nickname, product, device label or connection.
    const identity = firstText(object(agent).id, object(agent).agent_id) || 'agent-unassigned';
    let hash = 2166136261;
    for (let index = 0; index < identity.length; index++) {
        hash ^= identity.charCodeAt(index);
        hash = Math.imul(hash, 16777619);
    }
    return hash >>> 0;
}
const PRESETS = colleaguePresets();
const PRESETS_BY_ID = new Map(PRESETS.map(preset => [preset.id, preset]));

/** A chosen ID must match the local manifest exactly. Invalid choices safely
 * return the stable default; mutable names and product labels never seed it.
 */
export function presetForAgent(agent, preset) {
    const selected = typeof preset === 'string' ? PRESETS_BY_ID.get(preset) : undefined;
    return selected || PRESETS[identityHash(agent) % PRESETS.length];
}

/** Returns a static sprite wrapper. URLs and coordinates come exclusively from
 * the immutable local manifest; caller text is attribute escaped.
 */
export function colleaguePortrait(agent, view = colleagueView(agent), options = {}) {
    agent = object(agent);
    view = object(view);
    const { size = 72, preset, framing: requestedFraming } = object(options);
    const framing = requestedFraming === 'avatar' ? 'avatar' : 'portrait';
    const pose = framing === 'avatar' ? 'neutral' : (POSES.has(view.pose) ? view.pose : 'neutral');
    const status = Object.hasOwn(STATUS_LABELS, view.status) ? view.status : 'unknown';
    const presence = PRESENCES.has(view.presence) ? view.presence : 'unknown';
    const pixels = typeof size === 'number' && Number.isFinite(size) ? Math.min(240, Math.max(24, Math.round(size))) : 72;
    const name = firstText(view.name, agent.nickname, agent.name, agent.brandName, agent.id) || '智能体';
    const label = firstText(view.label) || STATUS_LABELS[status];
    const selected = presetForAgent(agent, preset);
    const imagePose = Object.hasOwn(selected.poses, pose) ? pose : 'neutral';
    const x = selected.column * 50;
    const y = selected.poses[imagePose] * 50;
    return `<span class="colleague-portrait${framing === 'avatar' ? ' colleague-avatar' : ''} status-${status} pose-${pose} presence-${presence}${view.stale ? ' is-stale' : ''}"` +
        ` role="img" aria-label="${escapeAttribute(name + (framing === 'avatar' ? '，智能体头像' : '，智能体，' + label))}"` +
        ` data-look="${identityHash(agent).toString(16)}" data-preset="${selected.id}" data-pose="${pose}" data-framing="${framing}"` +
        ` style="--colleague-size:${pixels}px;width:${pixels}px;height:${pixels}px">` +
        `<span class="portrait-svg portrait-sprite" aria-hidden="true"` +
        ` style="background-image:url(${selected.sheet});background-size:300% 300%;background-position:${x}% ${y}%;background-repeat:no-repeat"></span></span>`;
}
