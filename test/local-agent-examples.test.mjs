import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { StdioAdapter } from '../src/adapters/stdio.ts';
import { HTTPAdapter } from '../src/adapters/http.ts';
import { WSAdapter } from '../src/adapters/ws.ts';

const python = process.platform === 'win32' ? 'python' : 'python3';
const py = spawnSync(python, ['--version']).status === 0;
const options = { timeout: 12_000 };
const needsPython = { ...options, skip: py ? false : 'requires Python 3' };

async function launch(t, command, script) {
    const proc = spawn(command, [script, '0'], { stdio: ['ignore', 'pipe', 'inherit'] });
    const lines = createInterface({ input: proc.stdout });
    t.after(async () => {
        lines.close();
        if (proc.exitCode === null && proc.signalCode === null) {
            const exited = once(proc, 'exit');
            proc.kill();
            await exited;
        }
    });
    const [first] = await once(lines, 'line', { signal: AbortSignal.timeout(4000) });
    return first;
}

async function start(adapter, content, id = 't1') {
    const abort = new AbortController();
    const ids = { task_id: id, session_id: 'session-' + id };
    const stream = (await adapter.send({ type: 'chat', content, ...ids }, abort.signal))[Symbol.asyncIterator]();
    async function next(type) {
        const { value, done } = await stream.next();
        assert.equal(done, false);
        assert.equal(value.type, type);
        assert.equal(value.task_id, ids.task_id);
        assert.equal(value.session_id, ids.session_id);
        return value;
    }
    const reply = fields => adapter.send({ type: 'respond', ...ids, ...fields }, abort.signal);
    async function end(text, reason) {
        const final = await next('text');
        assert.equal(final.done, true);
        assert.equal(final.reason, reason);
        assert.equal(final.content[0].text, text);
        assert.equal((await stream.next()).done, true);
    }
    return { abort, reply, end, next };
}

test('HTTP local example streams confirmation outcome on the original POST and cancels an independent task', needsPython, async t => {
    const adapter = await HTTPAdapter.create(await launch(t, python, 'examples/http-agent.py'));
    assert.equal(adapter.getCapabilities()[0].name, 'http-demo');
    const a = await start(adapter, 'confirm');
    const { confirm_id } = await a.next('confirm_required');
    const b = await start(adapter, 'confirm', 't#2');
    await b.next('confirm_required');
    const response = decision => a.reply({ confirm_id, response: { decision } });
    await assert.rejects(b.reply({ confirm_id, response: { decision: 'allow' } }), /409/);
    b.abort.abort();
    await b.next('confirm_cancelled');
    await b.end('已取消', 'task_cancelled');
    await response('allow');
    await a.end('示例排班：日班 A 组');
    await assert.rejects(response('allow'), /409/);
    const c = await start(adapter, '你好', 't3');
    await c.next('text');
    await c.end('你好');
});

test('stdio local example correlates simultaneous confirmations and respects deny and cancel', needsPython, async t => {
    const adapter = await StdioAdapter.create(python, ['examples/stdio-agent.py'], 'example-stdio');
    t.after(() => adapter.close());
    assert.equal(adapter.getCapabilities()[0].name, 'stdio-demo');
    const a = await start(adapter, '值班');
    await a.next('text');
    const { confirm_id } = await a.next('confirm_required');
    const b = await start(adapter, '值班', 't2');
    await b.next('text');
    await b.next('confirm_required');
    await a.reply({ confirm_id, response: { decision: 'deny' } });
    await a.end('已拒绝');
    b.abort.abort();
    await b.next('confirm_cancelled');
    await b.end('已取消', 'task_cancelled');
});

test('WS local example keeps a busy task open, accepts a choice and emits a single terminal chunk', options, async t => {
    const adapter = await WSAdapter.create(await launch(t, process.execPath, 'examples/ws-agent.mjs'), 'example-ws');
    t.after(() => adapter.close());
    assert.equal(adapter.getCapabilities()[0].name, 'ws-demo');
    const a = await start(adapter, 'prompt');
    const { prompt_id, options } = await a.next('prompt_required');
    assert.deepEqual(options, ['日班', '夜班']);
    await a.reply({ prompt_id, response: '夜班' });
    await a.end('已选择夜班');
    const b = await start(adapter, 'prompt', 't2');
    await b.next('prompt_required');
    b.abort.abort();
    await b.end('已取消', 'task_cancelled');
});
