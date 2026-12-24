import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { WebSocketServer } from 'ws';
import { ProductMaintenance } from '../src/client/product-maintenance.ts';

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(read, predicate, message = 'condition', timeout = 6000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const value = await read();
    if (predicate(value)) return value;
    await delay(20);
  }
  throw Error('Timed out: ' + message);
}

test('maintenance serializes operations, waits for tasks, and closes admission only during commit', async () => {
  let tasks = 1, releaseCommit;
  const maintenance = new ProductMaintenance(() => tasks);
  const first = maintenance.tryAcquire();
  let waiting = false, committed = false;
  const work = first.commit(async () => {
    committed = true;
    await new Promise(resolve => { releaseCommit = resolve; });
    throw Error('fixture failed replacement');
  }, () => { waiting = true; });
  const rejected = assert.rejects(work, /fixture failed/);
  assert.equal(waiting, true);
  assert.equal(maintenance.blocksTasks, false);
  assert.equal(maintenance.tryAcquire(), undefined);
  const next = maintenance.acquire();
  tasks = 0;
  await until(() => committed, Boolean);
  assert.equal(maintenance.blocksTasks, true);
  releaseCommit();
  await rejected;
  assert.equal(maintenance.blocksTasks, false);
  first.release();
  const second = await next;
  assert.equal(maintenance.busy, true);
  await second.commit(() => {});
  second.release();
  assert.equal(maintenance.busy, false);
});

async function fixture(t, { external = false, activityFailure = false, initTimeoutMs } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ywm-safe-update-'));
  const tasks = new Map(), downloads = new Map(), messages = [], failedCapabilities = new Set(), stalledCapabilities = new Set(), closedCapabilities = new Set();
  let cancels = 0, socket, child, stderr = '';
  const packages = new Map();
  const server = http.createServer(async (req, res) => {
    if (req.url === '/products/catalog?variants=1') {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ products: [...packages.values()].map(p => p.entry) }));
    } else if (/\/download$/.test(req.url)) {
      const version = req.url.split('/')[3];
      downloads.set(version, () => res.end(packages.get(version).buf));
    } else if (req.url.endsWith('/capabilities')) {
      if (stalledCapabilities.has(req.url)) { res.on('close', () => closedCapabilities.add(req.url)); return; }
      res.end(failedCapabilities.has(req.url) ? 'fixture invalid capabilities' : JSON.stringify({ capabilities: [{ type: 'chat', name: 'fixture' }] }));
    } else if (req.url.endsWith('/cancel')) {
      cancels++;
      res.end('{}');
    } else if (req.url.endsWith('/tasks')) {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const task = JSON.parse(Buffer.concat(chunks));
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.flushHeaders();
      tasks.set(task.task_id, res);
    } else { res.statusCode = 404; res.end(); }
  });
  const gateway = new WebSocketServer({ server });
  gateway.on('connection', ws => {
    socket = ws;
    ws.on('message', raw => {
      const m = JSON.parse(raw.toString());
      messages.push(m);
      if (!m.id || m.result || m.error) return;
      const result = m.method === 'brand.list' ? { brands: [{ id: 'brand', name: 'demo' }] } : {};
      ws.send(JSON.stringify({ jsonrpc: '2.0', id: m.id, result }));
      if (m.method === 'connector.hello') ws.send(JSON.stringify({ jsonrpc: '2.0', method: 'connector.sync', params: {
        agents: [{ agent_id: 'agent', brand_id: 'brand', name: 'Fixture', capabilities: [], conn_type: 'http', endpoint: base + '/v1' }],
      } }));
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + server.address().port;
  const productsDir = path.join(dir, 'products');
  for (const version of ['1.0.0', '2.0.0', '3.0.0']) {
    const manifest = { format: 1, brand: 'demo', version, kind: 'http', endpoint: base + '/v' + version[0] };
    const content = path.join(dir, version);
    await fs.mkdir(content);
    await fs.writeFile(path.join(content, 'manifest.json'), JSON.stringify(manifest));
    const archive = path.join(dir, version + '.tgz');
    execFileSync('tar', ['-czf', archive, '-C', content, 'manifest.json']);
    const buf = await fs.readFile(archive);
    packages.set(version, { buf, entry: { brand: 'demo', version, manifest, sha256: crypto.createHash('sha256').update(buf).digest('hex'), size: buf.length } });
  }
  const product = path.join(productsDir, 'demo');
  await fs.mkdir(path.join(product, '1.0.0'), { recursive: true });
  await fs.writeFile(path.join(product, 'current'), '1.0.0');
  await fs.writeFile(path.join(product, 'manifest.json'), JSON.stringify(packages.get('1.0.0').entry.manifest));
  const externalDir = path.join(dir, 'external-demo');
  if (external) {
    await fs.rm(product, { recursive: true });
    await fs.mkdir(externalDir);
    await fs.writeFile(path.join(externalDir, 'version.txt'), '1.0.0');
    await fs.writeFile(path.join(productsDir, '.externals.json'), JSON.stringify({ brand: { path: externalDir, version: '1.0.0', last_seen: Date.now() } }));
  }
  const config = path.join(dir, 'connector.json');
  await fs.writeFile(config, JSON.stringify({ gateway: base, connector_id: 'fixture', key: 'fixture', products_dir: productsDir }));
  if (activityFailure) await fs.mkdir(path.join(dir, 'activity.json.tmp'));
  child = spawn(process.execPath, ['src/client.ts', '-config', config, '-ui-addr', '127.0.0.1:0'], {
    cwd: path.resolve(import.meta.dirname, '..'), stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    env: { ...process.env, AGENT_MANAGE_UI_TOKEN: 'fixture-token', ...(initTimeoutMs ? { YWM_AGENT_INIT_TIMEOUT_MS: String(initTimeoutMs) } : {}) },
  });
  child.stderr.on('data', chunk => { stderr += chunk; });
  t.after(async () => {
    for (const res of tasks.values()) res.end();
    child.kill('SIGTERM');
    for (const ws of gateway.clients) ws.terminate();
    await new Promise(resolve => gateway.close(resolve));
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    if (child.exitCode === null) await Promise.race([once(child, 'exit'), delay(1500).then(() => child.kill('SIGKILL'))]);
    await fs.rm(dir, { recursive: true, force: true });
  });
  const [ready] = await Promise.race([once(child, 'message'), once(child, 'exit').then(() => { throw Error(stderr); })]);
  const local = 'http://127.0.0.1:' + ready.port;
  const headers = { 'x-ywm-client-token': 'fixture-token', 'Content-Type': 'application/json' };
  const state = async () => (await fetch(local + '/api/state', { headers })).json();
  const activities = async () => (await (await fetch(local + '/api/activities', { headers })).json()).activities;
  await until(state, s => s.agents[0]?.state === 'running', 'hosted agent');
  return {
    state, activities, packages, downloads, messages, tasks, failedCapabilities, stalledCapabilities, closedCapabilities,
    cancels: () => cancels,
    current: () => fs.readFile(path.join(product, 'current'), 'utf8'),
    externalManifest: () => fs.readFile(path.join(externalDir, 'manifest.json'), 'utf8').then(JSON.parse).catch(() => null),
    externalDir,
    post: (p, body = {}) => fetch(local + p, { method: 'POST', headers, body: JSON.stringify(body) }),
    push: version => socket.send(JSON.stringify({ jsonrpc: '2.0', method: 'product.push', params: { brand: 'demo', version } })),
    restart: () => socket.send(JSON.stringify({ jsonrpc: '2.0', method: 'connector.restart', params: { agent_id: 'agent' } })),
    chat: async id => {
      socket.send(JSON.stringify({ jsonrpc: '2.0', id, method: 'agent.chat', params: {
        agent_id: 'agent', task_id: id, session_id: 'session', content: [{ type: 'text', text: 'fixture' }],
      } }));
      return until(() => messages.find(m => m.id === id && (m.result || m.error)), Boolean, 'chat response');
    },
    complete: id => {
      const res = tasks.get(id);
      res.end('data: ' + JSON.stringify({ jsonrpc: '2.0', method: 'stream.chunk', params: { task_id: id, type: 'text', done: true } }) + '\n\n');
      tasks.delete(id);
    },
    prepare: async id => {
      const response = new Promise(resolve => {
        const handler = m => { if (m.type === 'client.stop-status' && m.id === id) { child.off('message', handler); resolve(m); } };
        child.on('message', handler);
      });
      child.send({ type: 'client.prepare-stop', id });
      return response;
    },
    resume: id => child.send({ type: 'client.resume', id }),
  };
}

test('admin pushes serialize and wait for tasks started during download; idle-stop handshake prevents new work', { timeout: 20000 }, async t => {
  const f = await fixture(t);
  f.push('2.0.0');
  await until(() => f.downloads.has('2.0.0'), Boolean, 'first download');
  assert.equal((await f.chat('during-download')).result.status, 'accepted');
  f.downloads.get('2.0.0')();
  await until(f.activities, items => items.some(a => a.stage.includes('等待正在执行')), 'deferred activity');
  assert.equal(await f.current(), '1.0.0');
  f.push('3.0.0');
  await until(f.activities, items => items.some(a => a.stage.includes('等待其他安装')), 'queued activity');
  assert.equal(f.downloads.has('3.0.0'), false);
  assert.equal((await f.post('/api/products/demo/3.0.0/install-remote')).status, 409);
  const busy = await f.prepare('busy-check');
  assert.equal(busy.prepared, false);
  assert.equal(busy.active_tasks, 1);
  assert.equal(f.cancels(), 0);
  f.complete('during-download');
  await until(() => f.downloads.has('3.0.0'), Boolean, 'second queued download');
  assert.equal(await f.current(), '2.0.0');
  f.downloads.get('3.0.0')();
  await until(f.activities, items => items.filter(a => a.status === 'done').length === 2, 'both push completions');
  assert.equal(await f.current(), '3.0.0');
  assert.equal(f.cancels(), 0);
  const idle = await f.prepare('idle-check');
  assert.equal(idle.prepared, true);
  assert.match((await f.chat('after-prepare')).error.message, /正在停止/);
  f.push('1.0.0');
  await until(f.activities, items => items.some(a => a.status === 'failed' && a.error?.includes('正在停止')), 'reject push after idle preparation');
  assert.equal(f.downloads.has('1.0.0'), false);
  f.restart();
  await until(f.activities, items => items.some(a => a.title === '管理员请求重启智能体' && a.status === 'failed'), 'reject restart after idle preparation');
  f.resume('idle-check');
  assert.equal((await f.chat('after-cancelled-quit')).result.status, 'accepted');
  f.complete('after-cancelled-quit');
});

test('local remote installation rechecks tasks at commit and preserves the active stream', { timeout: 15000 }, async t => {
  const f = await fixture(t);
  const install = f.post('/api/products/demo/2.0.0/install-remote');
  await until(() => f.downloads.has('2.0.0'), Boolean, 'local download');
  await f.chat('local-download-task');
  f.downloads.get('2.0.0')();
  await until(f.activities, items => items.some(a => a.stage.includes('等待正在执行')), 'local commit waiting');
  assert.equal(await f.current(), '1.0.0');
  assert.equal(f.cancels(), 0);
  f.complete('local-download-task');
  assert.equal((await install).status, 200);
  assert.equal(await f.current(), '2.0.0');
  assert.equal(f.cancels(), 0);
});

test('corrupt pushed packages are recorded as failed without switching the installed version', { timeout: 10000 }, async t => {
  const f = await fixture(t);
  f.push('2.0.0');
  await until(() => f.downloads.has('2.0.0'), Boolean);
  f.packages.get('2.0.0').buf = Buffer.from('corrupt fixture');
  f.downloads.get('2.0.0')();
  const items = await until(f.activities, items => items.some(a => a.status === 'failed'), 'failed integrity check');
  assert.match(items[0].error, /sha256/);
  assert.equal(await f.current(), '1.0.0');
});

test('a pushed package whose new agent cannot start is never reported as completed', { timeout: 10000 }, async t => {
  const f = await fixture(t);
  f.failedCapabilities.add('/v2/capabilities');
  f.push('2.0.0');
  await until(() => f.downloads.has('2.0.0'), Boolean);
  f.downloads.get('2.0.0')();
  const items = await until(f.activities, items => items.some(a => a.status === 'failed'), 'failed agent restart');
  assert.equal(items.some(a => a.status === 'done'), false);
  assert.equal(await f.current(), '2.0.0');
  assert.equal((await f.state()).agents[0].state, 'failed');
  assert.equal((await f.state()).operation_active, false);
});

test('hung initialization aborts the actual request and releases maintenance for the next update', { timeout: 10000 }, async t => {
  const f = await fixture(t, { initTimeoutMs: 150 });
  f.stalledCapabilities.add('/v2/capabilities');
  f.push('2.0.0');
  await until(() => f.downloads.has('2.0.0'), Boolean);
  f.downloads.get('2.0.0')();
  await until(f.activities, items => items.some(a => a.status === 'failed'), 'hung initializer failed');
  await until(() => f.closedCapabilities.has('/v2/capabilities'), Boolean, 'capability request cancelled');
  assert.equal((await f.state()).applying_update, false);
  f.push('3.0.0');
  await until(() => f.downloads.has('3.0.0'), Boolean, 'next update admitted');
  f.downloads.get('3.0.0')();
  await until(f.activities, items => items.some(a => a.status === 'done'), 'next update completed');
  assert.equal(await f.current(), '3.0.0');
});

test('activity storage failure cannot crash remote push or retain local maintenance ownership', { timeout: 10000 }, async t => {
  const f = await fixture(t, { activityFailure: true });
  f.push('2.0.0');
  await until(() => f.downloads.has('2.0.0'), Boolean, 'push despite storage failure');
  f.downloads.get('2.0.0')();
  await until(f.current, version => version === '2.0.0');
  await until(f.state, state => !state.operation_active);
  const installation = f.post('/api/products/demo/3.0.0/install-remote');
  await until(() => f.downloads.has('3.0.0'), Boolean, 'local install despite storage failure');
  f.downloads.get('3.0.0')();
  assert.equal((await installation).status, 200);
  await until(f.state, state => !state.operation_active);
  assert.equal(await f.current(), '3.0.0');
  assert.equal((await f.activities()).filter(a => a.status === 'done').length, 2);
});

for (const source of ['admin push', 'local API']) test(source + ' in-place update leaves tasks running until the package is ready and the agent is idle', { timeout: 15000 }, async t => {
  const f = await fixture(t, { external: true });
  const installation = source === 'local API' ? f.post('/api/products/demo/2.0.0/update-in-place', { path: f.externalDir }) : undefined;
  if (!installation) f.push('2.0.0');
  await until(() => f.downloads.has('2.0.0'), Boolean, 'in-place download');
  assert.equal((await f.chat('external-task')).result.status, 'accepted');
  f.downloads.get('2.0.0')();
  await until(f.activities, items => items.some(a => a.stage.includes('等待正在执行')), 'in-place deferred update');
  assert.equal(await f.externalManifest(), null);
  assert.equal(f.cancels(), 0);
  f.complete('external-task');
  if (installation) assert.equal((await installation).status, 200);
  await until(f.activities, items => items.some(a => a.status === 'done'), 'in-place completion');
  assert.equal((await f.externalManifest()).version, '2.0.0');
  assert.equal(f.cancels(), 0);
  assert.equal((await f.state()).agents[0].state, 'running');
});
