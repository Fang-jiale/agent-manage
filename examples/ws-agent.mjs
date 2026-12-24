// Local WebSocket server for AgentClient. Requires the project's ws 8.x.
// Run node examples/ws-agent.mjs [port]. Never executes text as a command.
import { WebSocketServer } from 'ws';
import { randomUUID } from 'node:crypto';

const server = new WebSocketServer({
    host: '127.0.0.1', port: Number(process.argv[2] || 9002), path: '/agent',
    maxPayload: 1024 * 1024, verifyClient: info => !info.origin,
});
server.once('listening', () => console.log('ws://127.0.0.1:' + server.address().port + '/agent'));
server.on('connection', socket => {
    const active = new Map();
    let agentID, phase = 'init';
    const send = frame => socket.send(JSON.stringify({ jsonrpc: '2.0', ...frame }));
    const chunk = (ids, fields) => send({ method: 'stream.chunk', params: { ...ids, ...fields } });
    function finish(task, text, reason) {
        clearTimeout(task.timer);
        active.delete(task.ids.task_id);
        chunk(task.ids, { type: 'text', content: [{ type: 'text', text }], done: true, reason });
    }
    socket.on('message', data => {
        let frame;
        try { frame = JSON.parse(data.toString()); } catch { return socket.close(1007); }
        if (frame?.jsonrpc !== '2.0') return socket.close(1007);
        const { id, method, params: p = {} } = frame;
        const reject = message => { if (id) send({ id, error: { code: -32602, message } }); };
        if (!p || typeof p !== 'object') return reject('缺少参数');
        if (method === 'lifecycle.initialize' && phase === 'init') {
            agentID = p.agentInfo?.agent_id || 'ws-example';
            phase = 'starting';
            return send({ id, result: { protocolVersion: '1.0.0', capabilities: { chat: {}, streaming: {}, prompts: {} },
                serverInfo: { name: 'ws-example', version: '1.0.0' } } });
        }
        if (method === 'lifecycle.initialized' && phase === 'starting') {
            phase = 'ready';
            return send({ method: 'lifecycle.register', params: { agent_id: agentID,
                capabilities: [{ type: 'chat', name: 'ws-demo' }] } });
        }
        if (phase !== 'ready' || typeof p.task_id !== 'string' || !p.task_id) return reject('请先初始化并提供任务 ID');
        const task = active.get(p.task_id);
        const accept = () => { if (id) send({ id, result: { status: 'accepted', task_id: p.task_id } }); };
        if (method === 'task.create') {
            if (task || p.type !== 'chat' || typeof p.content !== 'string') return reject('任务重复或格式无效');
            const ids = { task_id: p.task_id, session_id: p.session_id, context_id: p.context_id };
            const next = { ids };
            active.set(p.task_id, next);
            accept();
            send({ method: 'lifecycle.status', params: { status: 'busy', task_id: p.task_id } });
            if (p.content === 'prompt') {
                next.prompt = randomUUID();
                chunk(ids, { type: 'prompt_required', prompt_id: next.prompt, options: ['日班', '夜班'],
                    content: [{ type: 'text', text: '查看哪个班次？' }], done: false });
                next.timer = setTimeout(() => finish(next, '等待输入超时', 'timeout'), 60_000);
            } else {
                chunk(ids, { type: 'text', content: [{ type: 'text', text: '收到：' }], done: false });
                next.timer = setTimeout(() => finish(next, p.content), 350);
            }
        } else if (method === 'task.respond') {
            if (!task?.prompt || p.prompt_id !== task.prompt || p.session_id !== task.ids.session_id ||
                !['日班', '夜班'].includes(p.response)) return reject('输入请求已失效或选项无效');
            accept();
            finish(task, '已选择' + p.response);
        } else if (method === 'task.cancel') {
            if (task) finish(task, '已取消', 'task_cancelled');
        } else if (id) send({ id, error: { code: -32601, message: '未知方法' } });
    });
    socket.on('error', () => socket.terminate());
    socket.on('close', () => { for (const task of active.values()) clearTimeout(task.timer); active.clear(); });
});
