// Node.js 24，无需安装依赖。在 /admin#keys 的「智能体凭证」中为各直连实例分别签发密钥。
// 每个进程只需 YWM_GATEWAY=ws(s)://主机/ws/agent 和各自的 YWM_DEVICE_KEY。
// 旧网关需另设 YWM_AGENT_ID，治理模式下还需 YWM_BRAND_ID。先启动 D、C、B，
// 其中 B 设 YWM_HELPER=D。最后启动 A，设 YWM_TARGETS=B,C 和 YWM_CASE_ID=demo-1。
// A 汇总后退出。重启 A 时复用同一 CASE_ID 可补查结果，换一个值则发起新一轮。
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

const { YWM_GATEWAY, YWM_AGENT_ID: expectedAgent, YWM_DEVICE_KEY: key, YWM_BRAND_ID: expectedBrand,
    YWM_TARGETS = '', YWM_HELPER: helper, YWM_CASE_ID: caseID = randomUUID() } = process.env;
const gateway = URL.canParse(YWM_GATEWAY) ? new URL(YWM_GATEWAY) : null;
const targets = [...new Set(YWM_TARGETS.split(',').map(s => s.trim()).filter(Boolean))];
const agentID = s => typeof s === 'string' && /^[\w.-]{1,128}$/.test(s);
const correlationID = s => typeof s === 'string' && /^[\w.:-]{1,64}$/.test(s);
function invalid(message) { console.error(message); process.exit(1); }
if (!gateway || !['ws:', 'wss:'].includes(gateway.protocol) || gateway.pathname !== '/ws/agent' ||
    gateway.username || gateway.password || gateway.search || gateway.hash) invalid('请设置无查询参数和凭据的 YWM_GATEWAY。');
if (!/^amk_[\w-]+$/.test(key || '') || /^amk_[a-f0-9]{64}$/.test(key)) invalid('请将本实例的智能体凭证填入 YWM_DEVICE_KEY。设备凭证和通用密钥无法发起原生通信。');
if ((expectedAgent && !agentID(expectedAgent)) || targets.some(id => !agentID(id)) || (helper && !agentID(helper)))
    invalid('请检查 YWM_AGENT_ID、YWM_TARGETS 和 YWM_HELPER 的实例 ID 格式。');
if (!correlationID(caseID)) invalid('YWM_CASE_ID 需为 1–64 位字母、数字或 . _ : -。');

const ws = new WebSocket(gateway);
const pending = new Map(), outgoing = new Map(), incoming = new Map(), finished = new Set();
const shutdown = new AbortController();
const mainCheck = '请确认岗位就绪状态（演示）';
const extraCheck = '请提供辅助检查结果（演示）';
let ready = false, heartbeat, me;

function write(frame) {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ jsonrpc: '2.0', ...frame }));
}
function rpc(method, params) {
    if (ws.readyState !== WebSocket.OPEN) return Promise.reject(new Error('连接已断开'));
    const id = randomUUID();
    const { promise, resolve, reject } = Promise.withResolvers();
    const timer = setTimeout(() => reject(new DOMException(method + ' 等待回执超时', 'TimeoutError')), 8_000);
    pending.set(id, { method, resolve, reject });
    write({ id, method, params });
    return promise.finally(() => { clearTimeout(timer); pending.delete(id); });
}

// 由发起方确定稳定的业务标识。重试时沿用同一组字段，消息和任务分别去重。
async function ask(target, correlation_id, parent = '', parentSignal = shutdown.signal) {
    const token = createHash('sha256').update(JSON.stringify([me, target, correlation_id, parent])).digest('hex');
    const client_task_id = 'check:' + token;
    const timeout_ms = parent ? 15_000 : 45_000;
    const signal = AbortSignal.any([parentSignal, shutdown.signal, AbortSignal.timeout(timeout_ms + 10_000)]);
    const { entries } = await rpc('agent.directory.list', { agent_id: target });
    const peer = entries.find(entry => entry.agent_id === target);
    if (!peer) throw new Error('通讯录中找不到可见目标');
    signal.throwIfAborted();
    const sent = await rpc('agent.message.send', {
        target_agent_id: target, client_message_id: token, correlation_id, text: '开始本轮岗位检查。'
    });
    console.log(`[${me} → ${target}] 普通消息${sent.duplicate ? '已去重' : '已存储'}，目标${peer.online ? '在线' : '离线'}。`);

    // 先安装监听器，避免极快的结果通知先于 create 的回执到达。
    const job = { target, ...Promise.withResolvers() };
    outgoing.set(client_task_id, job);
    try {
        const lookup = () => rpc('agent.task.get', { client_task_id });
        let state;
        if (sent.duplicate) {
            // 上一次也可能只发出了普通消息，尚未创建任务。
            try { state = await lookup(); }
            catch (e) { if (e.code !== -32004) throw e; }
        }
        if (!state) {
            if (!peer.online) throw new Error('目标离线，上线后可复用相同的 YWM_CASE_ID');
            signal.throwIfAborted();
            const ticket = await rpc('agent.task.create', {
                target_agent_id: target, client_task_id, correlation_id, thread_id: correlation_id,
                content: parent ? extraCheck : mainCheck, timeout_ms
            }).catch(error => {
                if (error.name === 'TimeoutError') return lookup(); // 可能已提交，只是回执未到。
                throw error;
            });
            job.task_id = ticket.task_id;
            state = !ticket.done && (ticket.duplicate || ticket.status !== 'running') ? await lookup() : ticket;
        } else {
            console.log(`[${me} → ${target}] 已通过 agent.task.get 找回任务。`);
        }
        job.task_id = state.task_id;
        while (!state.done) {
            signal.throwIfAborted();
            // 优先使用实时通知。只在等待期间补查，进度片段不拼入最终结果。
            state = await Promise.race([job.promise, sleep(5_000, null, { signal, ref: false })]) ?? await lookup();
        }
        if (state.task_id !== job.task_id || state.target_agent_id !== target || state.status !== 'completed')
            throw new Error('任务未成功完成');
        // 仅展示示例生成的固定格式文本，避免将任意来信、凭据或控制字符打到终端。
        const text = [target + ' 已就绪', target + ' 已就绪，辅助检查已完成'].includes(state.text) ? state.text : '已收到结果';
        console.log(`[${me} ← ${target}] ${text}`);
    } finally {
        outgoing.delete(client_task_id);
        if (signal.aborted && job.task_id && !shutdown.signal.aborted) {
            await rpc('agent.task.cancel', { task_id: job.task_id }).catch(() => {});
        }
    }
}

function progress(p, done, text, error) {
    write({ method: '$/progress', params: { token: p.task_id, value: {
        agent_id: me, task_id: p.task_id, session_id: p.session_id, context_id: p.context_id,
        kind: done ? 'end' : 'report', type: 'text', content: [{ type: 'text', text }],
        percentage: done ? 100 : 10, done, error
    } } });
}

async function work(p) {
    const { task_id, metadata } = p;
    if (!task_id || !p.session_id || incoming.has(task_id) || finished.has(task_id)) return;
    const controller = new AbortController();
    incoming.set(task_id, controller);
    try {
        const sender = metadata?.sender;
        if (p.type !== 'chat' || sender?.kind !== 'agent' || !agentID(sender.agent_id))
            return progress(p, true, '', '仅接收智能体文本任务');
        progress(p, false, '');
        let text = me + ' 已就绪';
        // B 的本地策略仅对主检查调用一次配置好的 D。辅助任务不再转发，
        // 调用目标不从消息正文提取，也不会回调本次任务的发起者。
        if (helper && p.content === mainCheck) {
            if (helper === sender.agent_id || !correlationID(metadata.correlation_id))
                return progress(p, true, '', '协助路径或关联标识无效');
            await ask(helper, metadata.correlation_id, task_id, controller.signal);
            text += '，辅助检查已完成'; // 不向上游暴露可能仅本账号可见的辅助实例 ID。
        } else {
            await sleep(250, undefined, { signal: controller.signal });
        }
        if (!controller.signal.aborted) progress(p, true, text);
    } catch {
        if (!controller.signal.aborted) progress(p, true, '', '辅助检查失败或超时');
    } finally {
        incoming.delete(task_id);
        finished.add(task_id);
        if (finished.size > 512) finished.delete(finished.values().next().value);
    }
}

ws.addEventListener('message', event => {
    let frame;
    try { frame = JSON.parse(event.data); } catch { return; }
    if (frame?.jsonrpc !== '2.0') return;
    if (!frame.method) {
        const call = pending.get(frame.id);
        // 注册应答与首个任务可能在同一批 WebSocket 帧中到达，须在下一帧前就绪。
        if (call?.method === 'system.register' && !frame.error && frame.result?.status === 'ok') ready = true;
        if (frame.error) call?.reject(Object.assign(new Error('网关拒绝请求'), { code: frame.error.code }));
        else call?.resolve(frame.result);
        return;
    }
    if (!ready || shutdown.signal.aborted) return;
    const p = frame.params ?? {};
    if (p.agent_id && p.agent_id !== me) return;
    if (frame.id != null) {
        // 原生互调的 agent.chat 是通知，不需要以 RPC 响应确认接收。
        return write({ id: frame.id, error: { code: -32601, message: '本示例仅处理原生智能体通知' } });
    }
    switch (frame.method) {
        case 'agent.message.received':
            if (p.message?.recipient_agent_id === me && agentID(p.message.sender_agent_id))
                console.log(`[${me}] 收到 ${p.message.sender_agent_id} 的普通消息。`);
            break;
        case 'agent.chat':
            void work(p); // B 等待 D 时仍可接收 RPC 回执、取消通知和其他任务。
            break;
        case 'agent.cancel':
            incoming.get(p.task_id)?.abort();
            break;
        case 'agent.task.progress':
        case 'agent.task.result': {
            const job = outgoing.get(p.client_task_id);
            if (!job || p.agent_id !== me || job.target !== p.target_agent_id ||
                (job.task_id && job.task_id !== p.task_id)) break;
            job.task_id = p.task_id;
            if (frame.method === 'agent.task.progress' && !job.reported) {
                job.reported = true;
                console.log(`[${me} ← ${job.target}] 正在检查。`);
            }
            if (frame.method === 'agent.task.result' && p.done) job.resolve(p);
            break;
        }
    }
});

async function stop(cancel = false) {
    if (shutdown.signal.aborted) return;
    shutdown.abort();
    clearInterval(heartbeat);
    for (const task of incoming.values()) task.abort();
    if (cancel) await Promise.allSettled([...outgoing.values()].filter(j => j.task_id)
        .map(j => rpc('agent.task.cancel', { task_id: j.task_id })));
    ws.close();
}
process.once('SIGINT', () => void stop(true));
process.once('SIGTERM', () => void stop(true));
const handshake = setTimeout(() => ws.close(), 20_000);
ws.addEventListener('error', () => console.error('网关连接异常。'));
ws.addEventListener('close', () => {
    clearTimeout(handshake);
    for (const call of pending.values()) call.reject(new Error('连接已断开'));
    if (!shutdown.signal.aborted) {
        console.error('连接已断开，请检查智能体凭证和审批状态。发起方可用相同的 YWM_CASE_ID 重启补查。');
        process.exitCode = 1;
        void stop();
    }
});
ws.addEventListener('open', async () => {
    function fail(message) {
        console.error(message);
        process.exitCode = 1;
        return stop();
    }
    try {
        const auth = await rpc('auth', { key });
        if (auth.status !== 'ok') throw new Error();
        // 旧网关缺少字段时沿用环境变量。明确返回 null 表示未绑定品牌。
        me = auth.agent_id === undefined ? expectedAgent : auth.agent_id;
        const brand = auth.brand_id === undefined ? expectedBrand : auth.brand_id;
        if (!me) return fail('网关未返回实例信息。请检查智能体凭证。旧网关需设置 YWM_AGENT_ID，启用品牌治理时还需 YWM_BRAND_ID。请勿分享密钥或认证报文。');
        if (!agentID(me) || me === key || (brand != null && typeof brand !== 'string'))
            return fail('网关返回的实例 ID 或品牌 ID 无效，请检查智能体凭证。');
        if (expectedAgent && expectedAgent !== me)
            return fail('YWM_AGENT_ID 与智能体凭证绑定的实例冲突，请核对或移除该变量。');
        if (expectedBrand && expectedBrand !== brand)
            return fail('YWM_BRAND_ID 与智能体凭证绑定的品牌冲突，请核对或移除该变量。');
        if (targets.includes(me) || helper === me)
            return fail('YWM_TARGETS 或 YWM_HELPER 不能指向当前实例。');
        const registered = await rpc('system.register', {
            agent_id: me, brand_id: brand || undefined, name: auth.name || auth.brand_name || me,
            capabilities: Array.isArray(auth.capabilities) ? auth.capabilities : [{ type: 'chat', name: '岗位检查' }],
            platform: { os: process.platform, arch: process.arch }
        });
        if (registered.status !== 'ok') throw new Error();
        if (shutdown.signal.aborted) return;
        clearTimeout(handshake);
        heartbeat = setInterval(() => write({ method: 'system.heartbeat',
            params: { agent_id: me, timestamp: new Date().toISOString() } }), 30_000);
        if (auth.approval_status === 'pending') {
            if (targets.length) return fail('已注册，当前待审批。请在获批后重新启动发起方。');
            console.log(`[${me}] 已注册，当前待审批。获批后可接收任务。`);
            return;
        }
        console.log(`[${me}] 已注册。`);
        if (!targets.length) return;
        console.log('YWM_CASE_ID=' + caseID);
        const results = await Promise.allSettled(targets.map(target => ask(target, caseID)));
        results.forEach((r, i) => {
            if (r.status === 'rejected') {
                console.error(`[${me} → ${targets[i]}] ${r.reason.message}`, r.reason.code ?? '');
                process.exitCode = 1;
            }
        });
    } catch {
        return fail('认证或注册失败，请核对网关地址、智能体凭证及其绑定的实例 ID 和品牌 ID。');
    }
    await stop();
});
