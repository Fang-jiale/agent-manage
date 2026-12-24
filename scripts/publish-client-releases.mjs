import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const labels = { 'win-x64': 'Windows 10/11 · 64 位安装版', 'win7-x64': 'Windows 7 · 64 位兼容版', 'linux-arm64': '麒麟 ARM64 · 解压版', 'linux-x64-web': 'Linux x64 · Web 管理版', 'mac-arm64': 'macOS · Apple 芯片' };

function verifyArtifact(file, item) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink()) throw Error('Artifact must be a regular file: ' + item.file);
  if (!Number.isSafeInteger(item.size) || item.size <= 0 || stat.size !== item.size) throw Error('Artifact size mismatch: ' + item.file);
  if (typeof item.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(item.sha256)) throw Error('Invalid artifact checksum: ' + item.file);
  const digest = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  if (digest !== item.sha256) throw Error('Artifact checksum mismatch: ' + item.file);
}

/** Publish only this release's verified, unblocked runtime artifacts. */
export function publishClientReleases({ source, destination, runtimeLock, currentVersion, electronPolicy, electronVersion }) {
  if (typeof currentVersion !== 'string' || !/^\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?$/.test(currentVersion)) throw Error('A valid current application version is required');
  source = path.resolve(source);
  destination = path.resolve(destination);
  const releases = [], files = [], skipped = [];
  const filenames = new Set();
  for (const [target, label] of Object.entries(labels)) {
    const manifestPath = path.join(source, target, 'artifacts.json');
    if (!fs.existsSync(manifestPath)) continue;
    const runtime = runtimeLock[target];
    if (!runtime) throw Error('Missing locked runtime for ' + target);
    if (runtime.blockedForRelease === true || runtime.securityStatus === 'legacy-unpatched') {
      skipped.push({ target, reason: 'runtime-blocked' }); continue;
    }
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    if (manifest.version !== currentVersion) {
      skipped.push({ target, reason: 'stale-version', version: manifest.version }); continue;
    }
    if (target !== 'linux-x64-web') {
      if (electronPolicy?.status !== 'patched' || !electronVersion || electronPolicy.approvedVersion !== electronVersion) {
        skipped.push({ target, reason: 'electron-unverified' }); continue;
      }
      if (manifest.electron !== electronPolicy.approvedVersion) throw Error('Artifact Electron mismatch: ' + target);
    }
    if (manifest.target !== target) throw Error('Artifact target mismatch: ' + target);
    if (!runtime.version || manifest.runtime !== runtime.version) throw Error('Artifact runtime mismatch: ' + target);
    if (!Array.isArray(manifest.artifacts) || !manifest.artifacts.length) throw Error('No artifacts for ' + target);
    for (const item of manifest.artifacts) {
      if (!item || typeof item.file !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]*\.(?:exe|dmg|tar\.gz)$/.test(item.file)) throw Error('Invalid artifact filename for ' + target);
      if (filenames.has(item.file)) throw Error('Duplicate artifact filename: ' + item.file);
      filenames.add(item.file);
      const file = path.join(source, target, item.file);
      verifyArtifact(file, item);
      const publishedFile = path.join(destination, item.file);
      if (fs.existsSync(publishedFile)) {
        try { verifyArtifact(publishedFile, item); }
        catch { throw Error('Published artifact differs; use a new application version: ' + item.file); }
      }
      files.push({ source: file, destination: publishedFile, item });
      releases.push({ file: item.file, size: item.size, sha256: item.sha256, target, label,
        version: currentVersion, tested: manifest.testedOnTargetOS === true });
    }
  }
  if (!releases.length) throw Error('No current, unblocked client artifacts to publish');

  // Validate the entire release first; existing artifact filenames are immutable.
  fs.mkdirSync(destination, { recursive: true });
  const lockPath = path.join(destination, '.publish.lock');
  let lock;
  try { lock = fs.openSync(lockPath, 'wx', 0o600); }
  catch (error) { if (error.code === 'EEXIST') throw Error('Another client release publish is in progress'); throw error; }
  let staging, published = false;
  const created = [];
  try {
    staging = fs.mkdtempSync(path.join(destination, '.publish-' + currentVersion + '-'));
    for (const file of files) {
      const staged = path.join(staging, file.item.file);
      fs.copyFileSync(file.source, staged);
      verifyArtifact(staged, file.item);
    }
    for (const file of files) {
      if (fs.existsSync(file.destination)) { verifyArtifact(file.destination, file.item); continue; }
      // A complete staged file appears atomically without overwriting another file.
      fs.linkSync(path.join(staging, file.item.file), file.destination);
      created.push(file.destination);
    }
    const index = path.join(staging, 'index.json');
    fs.writeFileSync(index, JSON.stringify({ releases }, null, 2));
    fs.renameSync(index, path.join(destination, 'index.json'));
    published = true;
    return { releases, skipped };
  } finally {
    if (!published) for (const file of created) { try { fs.unlinkSync(file); } catch {} }
    if (staging) { try { fs.rmSync(staging, { recursive: true, force: true }); } catch {} }
    fs.closeSync(lock);
    fs.unlinkSync(lockPath);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const destination = path.resolve(process.argv[2] || path.join(root, 'data/client-releases'));
  const desktopPackage = JSON.parse(fs.readFileSync(path.join(root, 'desktop/package.json'), 'utf8'));
  const result = publishClientReleases({ source: path.join(root, 'dist/desktop'), destination,
    runtimeLock: JSON.parse(fs.readFileSync(path.join(root, 'desktop/runtime-lock.json'), 'utf8')),
    currentVersion: desktopPackage.version, electronVersion: desktopPackage.devDependencies?.electron,
    electronPolicy: desktopPackage.runtimeSecurity?.electron });
  for (const skipped of result.skipped) console.log(`Skipped ${skipped.target}: ${skipped.reason}`);
  console.log(`Published ${result.releases.length} client artifacts to ${destination}`);
}
