import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const source = fs.readFileSync(new URL('../desktop/main.cjs', import.meta.url), 'utf8');
const tick = () => new Promise(resolve => setImmediate(resolve));

async function desktopFixture() {
  const state = { active_tasks: 0, operation_active: false };
  const fixture = { state, children: [], dialogs: [], answers: [], handlers: new Map(), writes: [], requestFails: false };
  const app = new EventEmitter();
  Object.assign(app, { isPackaged: false, requestSingleInstanceLock: () => true,
    whenReady: () => Promise.resolve(), getPath: () => '/fixture/settings', getVersion: () => 'fixture',
    quit: () => { fixture.quitCount = (fixture.quitCount || 0) + 1; }, setLoginItemSettings() {} });
  class BrowserWindow extends EventEmitter {
    constructor() {
      super(); fixture.window = this;
      this.webContents = new EventEmitter();
      this.webContents.mainFrame = { url: pathToFileURL('/fixture/core/static/client.html').href };
      this.webContents.setWindowOpenHandler = () => {};
      this.webContents.session = { setPermissionRequestHandler() {} };
    }
    setMenuBarVisibility() {}
    isMinimized() { return false; }
    show() { fixture.shows = (fixture.shows || 0) + 1; }
    focus() {}
    hide() { fixture.hides = (fixture.hides || 0) + 1; }
    loadFile() { return Promise.resolve(); }
  }
  class Tray extends EventEmitter { setToolTip() {} setContextMenu(menu) { fixture.menu = menu; } }
  const electron = { app, BrowserWindow, Tray,
    Menu: { buildFromTemplate: template => template },
    nativeImage: { createFromPath: () => ({ resize: () => ({}) }) },
    ipcMain: { handle: (name, handler) => fixture.handlers.set(name, handler) },
    dialog: { showErrorBox() {}, showMessageBox: async (_window, options) => {
      fixture.dialogs.push(options);
      return { response: fixture.answers.shift() ?? 0 };
    } }, shell: { openExternal() {} },
  };
  const fakeFs = { existsSync: file => !file.endsWith('.log'), mkdirSync() {},
    readFileSync() { throw Error('first launch'); },
    writeFileSync: (file, content) => fixture.writes.push({ file, content }),
    createWriteStream: () => new PassThrough(),
  };
  const childProcess = { spawn: () => {
    const child = new EventEmitter();
    Object.assign(child, { pid: 123, connected: true, exitCode: null, stdout: new PassThrough(), stderr: new PassThrough(), sent: [],
      kill: () => { child.exitCode = 0; child.emit('exit', 0); },
      send: (message, callback) => {
        child.sent.push(message);
        if (message.type === 'client.prepare-stop') queueMicrotask(() => child.emit('message', {
          type: 'client.stop-status', id: message.id, ...state,
          prepared: state.active_tasks === 0 && !state.operation_active,
        }));
        if (message.type === 'client.stop') { child.exitCode = 0; child.emit('exit', 0); }
        callback?.();
      },
    });
    fixture.children.push(child);
    queueMicrotask(() => child.emit('message', { type: 'client.ready', port: 9321 }));
    return child;
  }, execFile: () => {} };
  const fakeHttp = { request: (_options, receive) => {
    const req = new EventEmitter();
    req.setTimeout = () => {};
    req.end = () => queueMicrotask(() => {
      if (fixture.requestFails) { req.emit('error', Error('fixture unavailable')); return; }
      const res = new EventEmitter(); res.statusCode = 200;
      receive(res);
      res.emit('data', Buffer.from(JSON.stringify(state)));
      res.emit('end');
    });
    return req;
  } };
  const replacements = { electron, 'node:child_process': childProcess, 'node:fs': fakeFs, 'node:http': fakeHttp,
    './bridge.cjs': require('../desktop/bridge.cjs') };
  vm.runInNewContext(source, { require: name => replacements[name] || require(name),
    process: { env: { YWM_DESKTOP_CORE: '/fixture/core' }, platform: 'linux', arch: 'x64' },
    __dirname: '/fixture/desktop', Buffer, setTimeout, clearTimeout, console,
  }, { filename: 'desktop/main.cjs' });
  await tick();
  fixture.event = () => ({ sender: fixture.window.webContents, senderFrame: fixture.window.webContents.mainFrame });
  fixture.quit = () => { const event = { preventDefault() { fixture.prevented = true; } }; app.emit('before-quit', event); };
  fixture.close = () => fixture.window.emit('close', { preventDefault() {} });
  return fixture;
}

test('first close explains background execution once and keeps the core running', async () => {
  const d = await desktopFixture();
  d.close(); await tick(); d.close(); await tick();
  assert.equal(d.hides, 2);
  assert.equal(d.dialogs.length, 1);
  assert.match(d.dialogs[0].detail, /退出并停止智能体/);
  assert.equal(d.children[0].sent.length, 0);
  assert.equal(JSON.parse(d.writes[0].content).trayGuidanceShown, true);
});

test('quit with active tasks defaults to cancellation and does not stop the core', async () => {
  const d = await desktopFixture();
  d.state.active_tasks = 2;
  d.quit(); await tick();
  assert.equal(d.prevented, true);
  assert.equal(d.quitCount || 0, 0);
  assert.equal(d.children[0].sent.length, 0);
  assert.match(d.dialogs[0].detail, /2 个任务/);
  assert.equal(d.dialogs[0].defaultId, 0);
});

test('restart requires confirmation for active tasks and reports cancellation honestly', async () => {
  const d = await desktopFixture();
  d.state.active_tasks = 1;
  const restart = d.handlers.get('desktop:restart');
  assert.equal((await restart(d.event())).status, 'cancelled');
  assert.equal(d.children.length, 1);
  d.answers.push(1);
  assert.equal((await restart(d.event())).status, 'restarting');
  assert.equal(d.children.length, 2);
  assert.equal(d.children[0].sent.at(-1).type, 'client.stop');
});

test('idle quit prepares the core before stopping and asks if a task arrives after the state read', async () => {
  const d = await desktopFixture();
  d.quit(); await tick();
  assert.deepEqual(d.children[0].sent.map(m => m.type), ['client.prepare-stop', 'client.stop']);
  assert.equal(d.quitCount, 1);
  assert.equal(d.dialogs.length, 0);

  const racing = await desktopFixture();
  const first = racing.children[0];
  const send = first.send;
  first.send = (message, callback) => {
    if (message.type === 'client.prepare-stop') racing.state.active_tasks = 1;
    send(message, callback);
  };
  racing.quit(); await tick();
  assert.equal(racing.quitCount || 0, 0);
  assert.match(racing.dialogs[0].detail, /1 个任务/);
  assert.equal(first.sent.some(m => m.type === 'client.stop'), false);
});

test('unavailable core status and active installation both require explicit confirmation', async () => {
  const d = await desktopFixture();
  d.requestFails = true;
  d.children[0].connected = false;
  assert.equal((await d.handlers.get('desktop:restart')(d.event())).status, 'cancelled');
  assert.match(d.dialogs[0].detail, /无法确认后台任务状态/);
  assert.equal(d.children.length, 1);

  d.requestFails = false;
  d.children[0].connected = true;
  d.state.operation_active = true;
  assert.equal((await d.handlers.get('desktop:restart')(d.event())).status, 'cancelled');
  assert.match(d.dialogs[1].detail, /安装更新/);
});
