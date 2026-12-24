// Node.js 24 standalone example, no AgentClient or npm packages required.
// 从 /admin#keys 的「智能体凭证」获取直连实例专属密钥，填入 YWM_DEVICE_KEY。
// 1.1.6 起只需设置 YWM_GATEWAY 和 YWM_DEVICE_KEY。旧网关可另设
// YWM_AGENT_ID 和 YWM_BRAND_ID（开放模式可省略品牌）。
// This example only echoes text. It never executes commands or reads files.
const { YWM_GATEWAY, YWM_DEVICE_KEY, YWM_AGENT_ID: expectedAgent, YWM_BRAND_ID: expectedBrand } = process.env;
const agentID = s => typeof s === 'string' && /^[\w.-]{1,128}$/.test(s);
const gateway = URL.canParse(YWM_GATEWAY) ? new URL(YWM_GATEWAY) : null;
if (!gateway || !['ws:', 'wss:'].includes(gateway.protocol) || gateway.pathname !== '/ws/agent' ||
    gateway.username || gateway.password || gateway.search || gateway.hash) {
    console.error('YWM_GATEWAY 必须是无凭据、无查询参数的 ws(s)://主机[:端口]/ws/agent 地址。');
    process.exit(1);
}
if (!/^amk_[A-Za-z0-9_-]+$/.test(YWM_DEVICE_KEY || '') || /^amk_[a-f0-9]{64}$/.test(YWM_DEVICE_KEY)) {
    console.error('请将直连实例的智能体凭证填入 YWM_DEVICE_KEY。设备凭证仅供配对的连接器使用。');
    process.exit(1);
}
if (expectedAgent && !agentID(expectedAgent)) {
    console.error('YWM_AGENT_ID 须为 1 至 128 位字母、数字、点、下划线或短横线。');
    process.exit(1);
}

let stopped = false, current, retry, delay = 1000;
function stop(reason) {
    stopped = true;
    clearTimeout(retry);
    if (reason) { console.error(reason); process.exitCode = 1; }
    current?.close();
}
process.once('SIGTERM', () => stop());
process.once('SIGINT', () => stop());

function connect() {
    const ws = current = new WebSocket(gateway);
    const tasks = new Map();
    let phase = 'auth', heartbeat, registeredAt, me, pendingApproval, unifiedChat = false;
    const handshake = setTimeout(() => ws.close(), 15_000);
    function write(frame) {
        if (!stopped && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ jsonrpc: '2.0', ...frame }));
    }
    function status() {
        write({ method: 'system.status', params: { agent_id: me, status: tasks.size ? 'busy' : 'online' } });
    }
    function progress(p, done, text, error) {
        write({ method: '$/progress', params: { token: p.task_id, value: {
            agent_id: me, task_id: p.task_id, session_id: p.session_id, context_id: p.context_id,
            kind: done ? 'end' : 'report', type: 'text', content: [{ type: 'text', text }], done, error
        } } });
    }

    ws.addEventListener('open', () => write({ id: 'auth-1', method: 'auth', params: { key: YWM_DEVICE_KEY } }));
    ws.addEventListener('message', event => {
        let frame;
        try { frame = JSON.parse(event.data); } catch { return; }
        if (stopped || frame?.jsonrpc !== '2.0') return;
        if (phase === 'auth' && frame.id === 'auth-1') {
            if (frame.error || frame.result?.status !== 'ok') return stop('认证失败，请检查智能体凭证和所属账号状态。');
            // 每次重连都以本次认证返回的绑定信息为准。旧网关仅返回 status。
            const auth = frame.result;
            me = auth.agent_id === undefined ? expectedAgent : auth.agent_id;
            const brand = auth.brand_id === undefined ? expectedBrand : auth.brand_id;
            if (!me) return stop('网关未返回实例信息。请检查智能体凭证。旧网关需设置 YWM_AGENT_ID，启用品牌治理时还需 YWM_BRAND_ID。请勿分享密钥或认证报文。');
            if (!agentID(me) || (brand != null && typeof brand !== 'string'))
                return stop('网关返回的实例 ID 或品牌 ID 无效，请检查智能体凭证。');
            if (expectedAgent && expectedAgent !== me)
                return stop('YWM_AGENT_ID 与智能体凭证绑定的实例冲突，请核对或移除该变量。');
            if (expectedBrand && expectedBrand !== brand)
                return stop('YWM_BRAND_ID 与智能体凭证绑定的品牌冲突，请核对或移除该变量。');
            pendingApproval = auth.approval_status === 'pending';
            phase = 'register';
            write({ id: 'reg-1', method: 'system.register', params: {
                agent_id: me, brand_id: brand || undefined, name: auth.name || auth.brand_name || '直连回显示例',
                protocol_features: ['unified_chat_v1'],
                capabilities: Array.isArray(auth.capabilities) ? auth.capabilities : [{ type: 'chat', name: '文本回显' }],
                platform: { os: process.platform, arch: process.arch }
            } });
            return;
        }
        if (phase === 'register' && frame.id === 'reg-1') {
            if (frame.error || frame.result?.status !== 'ok') return stop('注册失败，请核对智能体凭证绑定的实例 ID、品牌 ID 和接入权限。');
            // 只用本次注册的回显。重连到 1.1.7 时继续兼容旧版请求和通知。
            const features = frame.result.protocol_features;
            unifiedChat = Array.isArray(features) && features.includes('unified_chat_v1');
            clearTimeout(handshake);
            phase = 'ready';
            registeredAt = Date.now();
            console.log(pendingApproval ? '已注册，当前待审批。获批后可接收任务。' : '已注册。');
            heartbeat = setInterval(() => write({ method: 'system.heartbeat', params: {
                agent_id: me, timestamp: new Date().toISOString()
            } }), 30_000);
            return;
        }
        if (phase !== 'ready' || !frame.method) return;
        const p = frame.params ?? {};
        const reply = result => { if (frame.id) write({ id: frame.id, result }); };
        const reject = (message, code = -32602) => {
            if (frame.id != null && frame.id !== '') write({ id: frame.id, error: { code, message } });
        };
        if (p.agent_id && p.agent_id !== me) return reject('实例不匹配');
        if (typeof p.task_id !== 'string' || !p.task_id) return reject('缺少任务标识');
        if (frame.method === 'agent.respond') return reject('回显示例没有待确认的交互');
        if (frame.method === 'agent.cancel') {
            const task = tasks.get(p.task_id);
            if (task) {
                clearTimeout(task.timer);
                tasks.delete(p.task_id);
                progress(task.params, true, '', 'task_cancelled');
                status();
            }
            reply({ task_id: p.task_id, status: 'cancelled' });
            return;
        }
        if (frame.method !== 'agent.chat') return;
        // 统一单聊要求网关提供身份和请求 ID。群聊仍走原通知协议，只回显文本。
        const groupNotice = !frame.id && p.metadata?.group?.group_id && !p.metadata.sender && !p.task_id.startsWith('peer-');
        if (unifiedChat && !groupNotice) {
            if (typeof frame.id !== 'string' || !frame.id.trim()) return reject('需要有效的请求 ID', -32600);
            if (p.agent_id !== me || typeof p.session_id !== 'string' || !p.session_id) return reject('请检查实例和会话标识');
            const sender = p.metadata?.sender;
            const human = sender?.kind === 'human' && typeof sender.id === 'string' && sender.id.trim() && sender.agent_id == null;
            const peer = sender?.kind === 'agent' && agentID(sender.id) && sender.id === sender.agent_id && sender.id !== me;
            if (!human && !peer) return reject('发送方身份不匹配', -32004);
        }
        if (tasks.has(p.task_id)) return reject('任务正在处理');
        if (p.type !== 'chat' || typeof p.content !== 'string' || p.content.length > 64_000) {
            if (frame.id) reject('仅支持文本对话，最多 64000 个字符');
            else progress(p, true, '', '仅支持文本对话，最多 64000 个字符');
            return;
        }
        reply({ task_id: p.task_id, status: 'accepted' });
        // The short delay demonstrates cancellation of an in-flight task.
        const timer = setTimeout(() => {
            tasks.delete(p.task_id);
            progress(p, true, p.content);
            status();
        }, 400);
        tasks.set(p.task_id, { params: p, timer });
        status();
        progress(p, false, '收到：');
    });

    // Never log the device key, remote error text or the message body.
    ws.addEventListener('error', () => console.error('连接异常。'));
    ws.addEventListener('close', event => {
        clearTimeout(handshake);
        clearInterval(heartbeat);
        for (const task of tasks.values()) clearTimeout(task.timer);
        tasks.clear();
        if (stopped) return;
        if (event.code === 4001) return stop('认证或接入权限失效，请检查智能体凭证与审批状态。');
        if (event.code === 4002) return stop('相同实例 ID 已在其他位置连接，请检查重复启动。');
        if (registeredAt && Date.now() - registeredAt > 30_000) delay = 1000;
        console.log('网关连接已断开，稍后重连。');
        retry = setTimeout(connect, delay * (0.75 + Math.random() / 2));
        delay = Math.min(delay * 2, 30_000);
    });
}
connect();
