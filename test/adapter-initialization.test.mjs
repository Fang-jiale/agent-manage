import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { once } from 'node:events';
import { WebSocketServer } from 'ws';
import { HTTPAdapter } from '../src/adapters/http.ts';
import { WSAdapter } from '../src/adapters/ws.ts';
import { StdioAdapter } from '../src/adapters/stdio.ts';

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function shortInitialization(t) {
  const previous = process.env.YWM_AGENT_INIT_TIMEOUT_MS;
  process.env.YWM_AGENT_INIT_TIMEOUT_MS = '100';
  t.after(() => { if (previous === undefined) delete process.env.YWM_AGENT_INIT_TIMEOUT_MS; else process.env.YWM_AGENT_INIT_TIMEOUT_MS = previous; });
}

for (const body of [false, true]) test('HTTP setup aborts a hanging ' + (body ? 'capabilities body' : 'capabilities request'), { timeout: 3000 }, async t => {
  await shortInitialization(t);
  let closed = false;
  const server = http.createServer((_req, res) => {
    res.on('close', () => { closed = true; });
    if (body) { res.writeHead(200, { 'Content-Type': 'application/json' }); res.write('{"capabilities":'); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  await assert.rejects(HTTPAdapter.create('http://127.0.0.1:' + server.address().port), /abort|timeout/i);
  for (let i = 0; i < 50 && !closed; i++) await delay(10);
  assert.equal(closed, true, 'the network operation must be cancelled');
});

test('WS setup bounds a missing HTTP upgrade and closes its pending socket', { timeout: 3000 }, async t => {
  await shortInitialization(t);
  let connection, closed = false;
  const server = http.createServer(() => {});
  server.on('connection', socket => { connection = socket; socket.on('close', () => { closed = true; }); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { connection?.destroy(); server.close(); });
  await assert.rejects(WSAdapter.create('ws://127.0.0.1:' + server.address().port), /timed out/i);
  for (let i = 0; i < 50 && !closed; i++) await delay(10);
  assert.equal(closed, true);
});

test('WS setup rejects and terminates an agent that never answers initialize', { timeout: 3000 }, async t => {
  await shortInitialization(t);
  const gateway = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(gateway, 'listening');
  let closed = false;
  gateway.on('connection', ws => {
    const noise = setInterval(() => ws.send('{"unrelated":true}'), 15);
    ws.on('close', () => { closed = true; clearInterval(noise); });
  });
  t.after(async () => { for (const ws of gateway.clients) ws.terminate(); await new Promise(resolve => gateway.close(resolve)); });
  await assert.rejects(WSAdapter.create('ws://127.0.0.1:' + gateway.address().port), /no response/);
  for (let i = 0; i < 50 && !closed; i++) await delay(10);
  assert.equal(closed, true);
});

test('stdio setup uses an absolute deadline despite noisy output and closes the failed child', { timeout: 5000 }, async t => {
  await shortInitialization(t);
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ywm-init-timeout-'));
  const worker = path.join(dir, 'worker.mjs'), pidFile = path.join(dir, 'pid');
  await fs.writeFile(worker, `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); process.stdin.resume(); process.stdin.on('end', () => process.exit(0)); setInterval(() => process.stdout.write('unrelated output\\n'), 10);`);
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await assert.rejects(StdioAdapter.create(JSON.stringify(process.execPath) + ' ' + JSON.stringify(worker)), /no response/);
  const pid = Number(await fs.readFile(pidFile, 'utf8'));
  let alive = true;
  for (let i = 0; i < 100; i++) {
    try { process.kill(pid, 0); } catch { alive = false; break; }
    await delay(10);
  }
  assert.equal(alive, false, 'failed setup must close its own child');
});
