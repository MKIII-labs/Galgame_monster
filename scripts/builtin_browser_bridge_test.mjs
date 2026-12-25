// 桌面内置浏览器桥（desktop/builtin-browser.js）回归：mock Electron，
// 覆盖布局边界 / reveal / panel 清理 / hide / Esc 兜底。
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import assert from 'node:assert/strict';

const require = createRequire(import.meta.url);
const Module = require('module');
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const ipcHandlers = new Map();
class FakeWebContents extends EventEmitter {
  constructor() {
    super();
    this.debugger = { attach() {}, on() {}, sendCommand: async () => ({}) };
    this.navigationHistory = {};
    this.sent = [];
  }
  setWindowOpenHandler() {}
  loadURL(url) {
    this.url = url;
    setImmediate(() => {
      this.emit('did-start-loading');
      this.emit('did-stop-loading');
      this.emit('page-title-updated', {}, 'Mock Title');
    });
    return Promise.resolve();
  }
  close() {}
}
class FakeView {
  constructor() {
    this.webContents = new FakeWebContents();
    this.bounds = null;
    this.visible = false;
  }
  setBounds(b) { this.bounds = { ...b }; }
  setVisible(v) { this.visible = !!v; }
  setBackgroundColor() {}
}
const views = [];
class FakeWebContentsView extends FakeView {
  constructor() { super(); views.push(this); }
}
const win = {
  contentView: { addChildView() {}, removeChildView() {} },
  isDestroyed: () => false,
  getContentSize: () => [1400, 900],
  webContents: Object.assign(new EventEmitter(), {
    send(channel, payload) { if (channel === 'browser:reveal' || channel === 'browser:state') win.sent.push({ channel, payload }); },
    sent: [],
  }),
  sent: [],
};
const fakeElectron = {
  WebContentsView: FakeWebContentsView,
  ipcMain: {
    on: (ch, fn) => ipcHandlers.set(ch, fn),
    handle: (ch, fn) => ipcHandlers.set(ch, fn),
  },
};
const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'electron') return fakeElectron;
  return origLoad.apply(this, arguments);
};

const { createBuiltinBrowser } = require(path.join(ROOT, 'desktop', 'builtin-browser.js'));
const dataDir = mkdtempSync(path.join(tmpdir(), 'gm-bridge-test-'));
let browser = null;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

try {
  browser = createBuiltinBrowser({ getWindow: () => win, dataDir, log: () => {} });
  browser.registerIpc();
  assert.equal(await browser.start(), true);
  const info = JSON.parse(readFileSync(path.join(dataDir, '.builtin-browser.json'), 'utf8'));
  const base = `http://127.0.0.1:${info.port}`;
  const headers = { 'x-gm-bridge': info.token, 'content-type': 'application/json' };
  const post = async (body) => (await fetch(base + '/action', { method: 'POST', headers, body: JSON.stringify(body) })).json();
  const getState = async () => (await fetch(base + '/state', { headers })).json();
  const panel = ipcHandlers.get('browser:panel');
  const sendPanel = (payload) => panel({}, payload);

  // 1) reveal/new：渲染端还没上报有效矩形前，绝不能铺满整窗显示
  const created = await post({ action: 'new', url: 'https://example.com/' });
  assert.equal(created.ok, true);
  const tabId = created.result.tab.id;
  await sleep(20);
  assert.equal(views[0].visible, false, 'new tab view must stay hidden until a valid panel rect arrives');
  assert.equal(views[0].bounds, null, 'no full-window fallback bounds');
  assert.ok(win.sent.some((x) => x.channel === 'browser:reveal'), 'renderer should be notified with browser:reveal');
  let st = await getState();
  assert.equal(st.visible, false);

  // 2) 有效的 panel 矩形 -> 按精确 bounds 显示
  sendPanel({ visible: true, panelId: 'left', tabId, x: 100, y: 80, width: 900, height: 600 });
  assert.equal(views[0].visible, true);
  assert.deepEqual(views[0].bounds, { x: 100, y: 80, width: 900, height: 600 });
  st = await getState();
  assert.equal(st.visible, true);
  assert.equal(st.bounds.width, 900);

  // 3) 非法矩形（0x0 / 过小）必须隐藏，不能回退成全窗
  sendPanel({ visible: true, panelId: 'left', tabId, x: 0, y: 0, width: 0, height: 0 });
  assert.equal(views[0].visible, false, 'invalid rect must not fall back to full window');
  assert.notEqual(views[0].bounds && views[0].bounds.width, 1400);

  // 4) 旧版（无 panelId）0x0 也要隐藏；有效旧版可显示，随后 panelId 消息会清掉旧版面板
  sendPanel({ visible: true, x: 0, y: 0, width: 0, height: 0 });
  assert.equal(views[0].visible, false, 'legacy 0x0 must stay hidden');
  sendPanel({ visible: true, x: 10, y: 10, width: 200, height: 200 });
  assert.equal(views[0].visible, true);
  assert.deepEqual(views[0].bounds, { x: 10, y: 10, width: 200, height: 200 });
  sendPanel({ visible: true, panelId: 'left', tabId, x: 50, y: 60, width: 500, height: 400 });
  assert.deepEqual(views[0].bounds, { x: 50, y: 60, width: 500, height: 400 });
  sendPanel({ visible: false, panelId: 'left', tabId });
  assert.equal(views[0].visible, false, 'legacy panel must be cleared after panelId message');

  // 5) hide 动作隐藏所有面板（含 panelId 面板）
  sendPanel({ visible: true, panelId: 'left', tabId, x: 50, y: 60, width: 500, height: 400 });
  assert.equal(views[0].visible, true);
  const hid = await post({ action: 'hide' });
  assert.equal(hid.ok, true);
  assert.equal(hid.result.visible, false);
  assert.equal(views[0].visible, false);

  // 6) Esc 兜底：没有有效 panel 背书却显示着的视图，按 Esc 隐藏
  views[0].setVisible(true);
  views[0].webContents.emit('before-input-event', { preventDefault() {} }, { type: 'keyDown', key: 'Escape' });
  assert.equal(views[0].visible, false, 'Esc must hide unbacked view');

  // 7) 有有效 panel 背书时 Esc 放行，不强制隐藏
  sendPanel({ visible: true, panelId: 'left', tabId, x: 50, y: 60, width: 500, height: 400 });
  assert.equal(views[0].visible, true);
  let prevented = false;
  views[0].webContents.emit('before-input-event', { preventDefault() { prevented = true; } }, { type: 'keyDown', key: 'Escape' });
  assert.equal(prevented, false);
  assert.equal(views[0].visible, true);

  console.log('ALL BUILTIN-BROWSER BRIDGE TESTS PASSED');
} finally {
  try { if (browser) browser.stop(); } catch { /* ignore */ }
  try { rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* ignore */ }
}
