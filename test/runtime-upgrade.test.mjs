import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import zlib from 'node:zlib';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';

const root = new URL('../', import.meta.url);
const packageInfo = JSON.parse(fs.readFileSync(new URL('desktop/package.json', root), 'utf8'));
const runtimeLock = JSON.parse(fs.readFileSync(new URL('desktop/runtime-lock.json', root), 'utf8'));

test('Win7 cannot be rebuilt or relabelled as a patched runtime while the supplier has no fix', () => {
    assert.equal(runtimeLock['win7-x64'].blockedForRelease, true);
    const result = spawnSync(process.execPath, ['scripts/build-desktop.mjs', 'win7-x64', '--prepare-only'], { cwd: root, encoding: 'utf8' });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /blocked.*verified.*Win7|blocked.*CVE-2026-111497/i);
});

test('a core-only upgrade does not authorize an unverified Electron installer', t => {
    if (packageInfo.runtimeSecurity?.electron?.status === 'patched') { t.skip('A stable shell has since been verified'); return; }
    const result = spawnSync(process.execPath, ['scripts/build-desktop.mjs', 'win-x64'], { cwd: root, encoding: 'utf8' });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Desktop installer release blocked/);
    assert.match(result.stderr, /prepare-only/);
});

test('the security-updated runtime still decodes a legitimate Brotli HTTP response', async t => {
    const content = JSON.stringify({ status: 'ok', message: 'ordinary compressed response' });
    const compressed = zlib.brotliCompressSync(Buffer.from(content));
    const server = http.createServer((_req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Encoding': 'br' });
        res.end(compressed);
    });
    server.listen(0, '127.0.0.1'); await once(server, 'listening');
    t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
    const response = await fetch('http://127.0.0.1:' + server.address().port);
    assert.deepEqual(await response.json(), JSON.parse(content));
});
