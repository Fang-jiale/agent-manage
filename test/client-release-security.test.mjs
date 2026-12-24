import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { publishClientReleases } from '../scripts/publish-client-releases.mjs';

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ywm-release-security-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const source = path.join(directory, 'builds'), destination = path.join(directory, 'catalog');
  fs.mkdirSync(destination, { recursive: true });
  const oldIndex = JSON.stringify({ releases: [{ file: 'old.exe', version: '1.1.2' }] });
  fs.writeFileSync(path.join(destination, 'index.json'), oldIndex);
  const runtimeLock = {
    'win-x64': { version: '22.23.4' },
    'win7-x64': { version: '18.20.2', blockedForRelease: true, securityStatus: 'legacy-unpatched' },
    'linux-arm64': { version: '22.23.4' },
    'linux-x64-web': { version: '22.23.4' },
    'mac-arm64': { version: '22.23.4' },
  };
  function artifact(target, overrides = {}, bytes = Buffer.from('new installer')) {
    const manifest = { version: '1.1.3', target, runtime: runtimeLock[target].version, electron: '44.4.4', testedOnTargetOS: false,
      artifacts: [{ file: `YwMatrix-1.1.3-${target}.tar.gz`, size: bytes.length,
        sha256: crypto.createHash('sha256').update(bytes).digest('hex') }], ...overrides };
    const dir = path.join(source, target); fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, manifest.artifacts[0].file), bytes);
    fs.writeFileSync(path.join(dir, 'artifacts.json'), JSON.stringify(manifest));
    return manifest;
  }
  return { source, destination, runtimeLock, currentVersion: '1.1.3',
    electronVersion: '44.4.4', electronPolicy: { status: 'patched', approvedVersion: '44.4.4' }, artifact, oldIndex,
    readIndex: () => fs.readFileSync(path.join(destination, 'index.json'), 'utf8') };
}

test('publisher skips old and blocked targets and publishes only exact-version patched artifacts', t => {
  const f = fixture(t);
  const win = f.artifact('win-x64');
  f.artifact('linux-x64-web', { version: '1.1.2', runtime: '22.23.2' });
  f.artifact('win7-x64');
  const result = publishClientReleases(f);
  assert.deepEqual(result.skipped.map(x => [x.target, x.reason]), [
    ['win7-x64', 'runtime-blocked'], ['linux-x64-web', 'stale-version']
  ]);
  const catalog = JSON.parse(f.readIndex());
  assert.equal(catalog.releases.length, 1);
  assert.equal(catalog.releases[0].target, 'win-x64');
  assert.equal(catalog.releases[0].version, '1.1.3');
  assert.equal(catalog.releases[0].tested, false);
  assert.equal(catalog.releases[0].sha256, win.artifacts[0].sha256);
  assert.equal(fs.readFileSync(path.join(f.destination, win.artifacts[0].file), 'utf8'), 'new installer');
  assert.equal(fs.existsSync(path.join(f.destination, '.publish.lock')), false);
  assert.equal(fs.readdirSync(f.destination).some(x => x.startsWith('.publish-')), false);
});

test('current-version target or runtime mismatch keeps the previous catalog untouched', t => {
  for (const overrides of [{ runtime: '22.23.2' }, { target: 'linux-arm64' }]) {
    const f = fixture(t); f.artifact('win-x64', overrides);
    assert.throws(() => publishClientReleases(f), /(?:runtime|target) mismatch/);
    assert.equal(f.readIndex(), f.oldIndex);
    assert.deepEqual(fs.readdirSync(f.destination), ['index.json']);
  }
});

test('size or checksum failure validates the whole release before copying any new file', t => {
  for (const tamper of ['size', 'checksum']) {
    const f = fixture(t); f.artifact('win-x64');
    const bad = f.artifact('linux-arm64');
    if (tamper === 'size') bad.artifacts[0].size++;
    else bad.artifacts[0].sha256 = '0'.repeat(64);
    fs.writeFileSync(path.join(f.source, 'linux-arm64', 'artifacts.json'), JSON.stringify(bad));
    assert.throws(() => publishClientReleases(f), /Artifact (size|checksum) mismatch/);
    assert.equal(f.readIndex(), f.oldIndex);
    assert.deepEqual(fs.readdirSync(f.destination), ['index.json']);
  }
});

test('an existing installer name is immutable and identical publication is idempotent', t => {
  const f = fixture(t); const manifest = f.artifact('win-x64');
  publishClientReleases(f);
  const before = f.readIndex();
  publishClientReleases(f);
  assert.equal(f.readIndex(), before);
  f.artifact('win-x64', {}, Buffer.from('a different installer'));
  assert.throws(() => publishClientReleases(f), /Published artifact differs/);
  assert.equal(f.readIndex(), before);
  assert.equal(fs.readFileSync(path.join(f.destination, manifest.artifacts[0].file), 'utf8'), 'new installer');
});

test('no eligible artifacts cannot replace a catalog with an empty one', t => {
  const f = fixture(t); f.artifact('win7-x64');
  f.artifact('win-x64', { version: '1.1.2' });
  assert.throws(() => publishClientReleases(f), /No current, unblocked/);
  assert.equal(f.readIndex(), f.oldIndex);
});

test('a concurrent publication lock preserves the existing catalog', t => {
  const f = fixture(t); f.artifact('win-x64');
  fs.writeFileSync(path.join(f.destination, '.publish.lock'), 'other publisher');
  assert.throws(() => publishClientReleases(f), /Another client release publish/);
  assert.equal(f.readIndex(), f.oldIndex);
  assert.equal(fs.readFileSync(path.join(f.destination, '.publish.lock'), 'utf8'), 'other publisher');
});

test('unverified GUI shells are excluded while the independent Web client can publish', t => {
  const f = fixture(t);
  f.artifact('win-x64'); f.artifact('linux-x64-web');
  f.electronPolicy = { status: 'pending-verification' };
  const result = publishClientReleases(f);
  assert.deepEqual(result.skipped, [{ target: 'win-x64', reason: 'electron-unverified' }]);
  assert.deepEqual(result.releases.map(item => item.target), ['linux-x64-web']);
  assert.equal(fs.readdirSync(f.destination).some(name => name.includes('-win-x64.')), false);
});

test('a current GUI installer must name the exact verified Electron build', t => {
  const f = fixture(t);
  f.artifact('win-x64', { electron: '44.4.3' });
  assert.throws(() => publishClientReleases(f), /Artifact Electron mismatch/);
  assert.equal(f.readIndex(), f.oldIndex);
  assert.deepEqual(fs.readdirSync(f.destination), ['index.json']);
});

test('changing the configured Electron version invalidates prior shell approval', t => {
  const f = fixture(t); f.artifact('win-x64');
  f.electronVersion = '44.4.5';
  assert.throws(() => publishClientReleases(f), /No current, unblocked/);
  assert.equal(f.readIndex(), f.oldIndex);
});
