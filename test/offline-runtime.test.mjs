import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';

const script = fs.readFileSync(new URL('../scripts/build-offline.mjs', import.meta.url));
const sha = data => crypto.createHash('sha256').update(data).digest('hex');
const write = (file, data) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, data); };

function fixture(t) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ywm-offline-runtime-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    write(path.join(root, 'scripts/build-offline.mjs'), script);
    for (const name of ['gateway', 'client', 'local-agent', 'login']) write(path.join(root, 'dist/bundle', name + '.mjs'), '// fixture');
    write(path.join(root, 'static/client.html'), '<h1>fixture</h1>');
    const runtimes = {};
    const binaries = {};
    for (const target of ['linux-x64-web', 'linux-arm64', 'win-x64']) {
        const isWin = target.startsWith('win');
        const archiveRoot = 'node-v22.23.4-' + target;
        const binary = isWin ? 'node.exe' : 'bin/node';
        const archiveName = archiveRoot + (isWin ? '.zip' : '.tar.gz');
        const staging = path.join(root, 'staging-' + target);
        const data = Buffer.from('fixture binary ' + target);
        binaries[target] = data;
        write(path.join(staging, archiveRoot, binary), data);
        const archive = path.join(root, 'dist/desktop-runtime', archiveName);
        fs.mkdirSync(path.dirname(archive), { recursive: true });
        if (isWin) execFileSync('zip', ['-qr', archive, archiveRoot], { cwd: staging });
        else execFileSync('tar', ['-czf', archive, '-C', staging, archiveRoot]);
        const expected = runtimes[target] = {
            version: '22.23.4', url: 'https://nodejs.org/dist/v22.23.4/' + archiveName,
            archive: archiveName, root: archiveRoot, binary, sha256: sha(fs.readFileSync(archive))
        };
        const prepared = path.join(root, 'dist/desktop-resources', target, 'core/runtime');
        write(path.join(prepared, isWin ? 'node.exe' : 'node'), data);
        write(path.join(prepared, 'SOURCE.json'), JSON.stringify(expected));
        write(path.join(prepared, 'LICENSE'), 'fixture license');
    }
    const lockPath = path.join(root, 'desktop/runtime-lock.json');
    write(lockPath, JSON.stringify(runtimes));
    return { root, runtimes, binaries, lockPath,
        prepared: target => path.join(root, 'dist/desktop-resources', target, 'core/runtime'),
        run: (...args) => spawnSync(process.execPath, ['scripts/build-offline.mjs', ...args], { cwd: root, encoding: 'utf8' }) };
}

test('server-only package contains the verified locked binary and exact runtime provenance', t => {
    const f = fixture(t);
    const result = f.run('--server-only');
    assert.equal(result.status, 0, result.stderr);
    const archive = path.join(f.root, 'dist/offline/packages/ywmatrix-server-linux-x64.tar.gz');
    const binary = execFileSync('tar', ['-xOf', archive, 'ywmatrix-server-linux-x64/runtime/node']);
    assert.deepEqual(binary, f.binaries['linux-x64-web']);
    const source = JSON.parse(execFileSync('tar', ['-xOf', archive, 'ywmatrix-server-linux-x64/runtime/SOURCE.json'], { encoding: 'utf8' }));
    assert.deepEqual(source, f.runtimes['linux-x64-web']);
    assert.match(fs.readFileSync(path.join(f.root, 'dist/offline/packages/ywmatrix-server-linux-x64/INSTALL.md'), 'utf8'), /Node 22\.23\.4/);
});

test('full offline build uses verified modern resources for all clients and carries their provenance', t => {
    const f = fixture(t);
    write(path.join(f.root, 'dist/offline/runtime/linux-x64/node'), 'obsolete Node 18');
    const oldPackage = path.join(f.root, 'dist/offline/packages/ywmatrix-client-win-x64');
    write(path.join(oldPackage, 'runtime/obsolete-node18.exe'), 'old runtime');
    execFileSync('zip', ['-qr', oldPackage + '.zip', path.basename(oldPackage)], { cwd: path.dirname(oldPackage) });
    const result = f.run();
    assert.equal(result.status, 0, result.stderr);
    for (const [name, target] of [['linux-x64', 'linux-x64-web'], ['linux-arm64', 'linux-arm64'], ['win-x64', 'win-x64']]) {
        const dir = path.join(f.root, 'dist/offline/packages/ywmatrix-client-' + name);
        assert.deepEqual(fs.readFileSync(path.join(dir, 'runtime', name.startsWith('win') ? 'node.exe' : 'node')), f.binaries[target]);
        assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'runtime/SOURCE.json'), 'utf8')), f.runtimes[target]);
        assert.match(fs.readFileSync(path.join(dir, 'README.md'), 'utf8'), /Node 22\.23\.4/);
    }
    const archivedFiles = execFileSync('unzip', ['-Z1', oldPackage + '.zip'], { encoding: 'utf8' });
    assert.equal(archivedFiles.includes('obsolete-node18.exe'), false, 'security rebuild must not keep removed ZIP entries');
});

test('stale SOURCE metadata is rejected before a previous package is replaced', t => {
    const f = fixture(t);
    const sentinel = path.join(f.root, 'dist/offline/packages/ywmatrix-server-linux-x64/keep.txt');
    write(sentinel, 'previous package');
    const source = path.join(f.prepared('linux-x64-web'), 'SOURCE.json');
    write(source, JSON.stringify({ ...f.runtimes['linux-x64-web'], version: '22.23.2' }));
    const result = f.run('--server-only');
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /SOURCE\.json.*锁文件不符/);
    assert.equal(fs.readFileSync(sentinel, 'utf8'), 'previous package');
});

test('tampered prepared binary cannot pass merely by retaining valid SOURCE metadata', t => {
    const f = fixture(t);
    write(path.join(f.prepared('linux-x64-web'), 'node'), 'old or modified binary');
    const result = f.run('--server-only');
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /实际二进制与锁定归档不符/);
});

test('cached runtime archive must match its locked SHA-256', t => {
    const f = fixture(t);
    fs.appendFileSync(path.join(f.root, 'dist/desktop-runtime', f.runtimes['linux-x64-web'].archive), 'tampered');
    const result = f.run('--server-only');
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /归档 SHA-256 不匹配/);
});

test('obsolete locked versions and missing modern resources do not fall back to Node 18', t => {
    const f = fixture(t);
    const previous = { ...f.runtimes['linux-x64-web'] };
    f.runtimes['linux-x64-web'].version = '22.23.2';
    write(f.lockPath, JSON.stringify(f.runtimes));
    const obsolete = f.run('--server-only');
    assert.notEqual(obsolete.status, 0); assert.match(obsolete.stderr, /未达到.*安全修复版本/);
    f.runtimes['linux-x64-web'] = previous;
    write(f.lockPath, JSON.stringify(f.runtimes));
    fs.rmSync(f.prepared('linux-x64-web'), { recursive: true });
    write(path.join(f.root, 'dist/offline/runtime/linux-x64/node'), 'obsolete Node 18');
    const missing = f.run('--server-only');
    assert.notEqual(missing.status, 0); assert.match(missing.stderr, /缺少已校验运行时文件/);
});
