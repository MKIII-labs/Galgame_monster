/**
 * IDE 桌面实机复核（Electron 渲染进程 n=30 采样 + 真实 WebContentsView 预览）。
 *
 * 隔离策略（不碰真实 data、不干扰正在运行的应用）：
 *   - 临时 app 根目录：复制 desktop 入口文件，其余目录用 junction 指向仓库；
 *   - 临时 GM_DATA_DIR / profile / APPDATA / LOCALAPPDATA；独立调试端口与单实例锁；
 *   - 仅临时副本 main.js 在 GM_ISOLATED=1 时跳过开始菜单快捷方式 / HKCU 注册 / 托盘图标；
 *   - 结束时只结束本脚本启动的 Electron 进程树，并删除临时目录。
 *
 * 用法：
 *   node scripts/ide_desktop_check.mjs
 *   node scripts/ide_desktop_check.mjs --out data/eval/ide-ux/desktop-recheck.json
 *
 * 退出码：0 通过；1 存在失败项或脚本异常。
 */
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import {
  copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};
const OUT = path.resolve(ROOT, arg('out', 'data/eval/ide-ux/desktop-recheck.json'));
const JSON_OUT = args.includes('--json');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const exists = (p) => { try { return existsSync(p); } catch { return false; } };
const statSig = (p) => {
  try { const s = statSync(p); return s.isDirectory() ? 'dir' : `${s.mtimeMs}:${s.size}`; } catch { return 'missing'; }
};

class CDP {
  constructor(ws) {
    this.ws = ws; this.id = 0; this.pending = new Map(); this.listeners = new Set();
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data));
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message)); else resolve(msg.result);
      } else if (msg.method) {
        for (const fn of this.listeners) fn(msg);
      }
    });
  }
  send(method, params = {}) {
    const id = ++this.id;
    this.ws.send(JSON.stringify({ id, method, params }));
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      setTimeout(() => {
        if (this.pending.has(id)) { this.pending.delete(id); reject(new Error('CDP 超时: ' + method)); }
      }, 60000);
    });
  }
  on(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
}

function stats(samples) {
  const a = (samples || []).map(Number).filter(Number.isFinite);
  if (!a.length) return { n: 0, p50: null, p95: null };
  const sorted = a.slice().sort((x, y) => x - y);
  const pct = (p) => {
    const idx = Math.max(0, Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1));
    return Number(sorted[idx].toFixed(2));
  };
  return {
    n: a.length, p50: pct(50), p95: pct(95),
    min: Number(Math.min(...a).toFixed(2)), max: Number(Math.max(...a).toFixed(2)),
  };
}

const realDataProbe = {
  config: statSig(path.join(ROOT, 'data', 'config.json')),
  desktopLog: statSig(path.join(ROOT, 'data', 'desktop.log')),
  profile: statSig(path.join(ROOT, 'data', '.electron_profile')),
  startMenuShortcut: statSig('C:\\Users\\MKIII\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\Galgame_monster.lnk'),
};

const tmp = mkdtempSync(path.join(tmpdir(), 'gm-desktop-recheck-'));
const appRoot = path.join(tmp, 'app');
const dataDir = path.join(appRoot, 'data');
const sandbox = path.join(tmp, 'sandbox');
const desktopDir = path.join(appRoot, 'desktop');
mkdirSync(desktopDir, { recursive: true });
mkdirSync(path.join(dataDir, 'sessions'), { recursive: true });
mkdirSync(path.join(dataDir, 'session_store'), { recursive: true });
mkdirSync(sandbox, { recursive: true });

for (const f of ['main.js', 'launcher.js', 'preload.js', 'builtin-browser.js', 'package.json']) {
  copyFileSync(path.join(ROOT, 'desktop', f), path.join(desktopDir, f));
}
for (const f of ['app.ico', 'app-512.png', 'version.json']) {
  if (exists(path.join(ROOT, f))) copyFileSync(path.join(ROOT, f), path.join(appRoot, f));
}
for (const d of ['web', 'ts', 'runtime', 'resources']) {
  if (exists(path.join(ROOT, d))) symlinkSync(path.join(ROOT, d), path.join(appRoot, d), 'junction');
}
const mainSrc = readFileSync(path.join(desktopDir, 'main.js'), 'utf8')
  .replace('    ensureIdentity();', "    if (process.env.GM_ISOLATED !== '1') ensureIdentity();")
  .replace('    createTray();', "    if (process.env.GM_ISOLATED !== '1') createTray();");
writeFileSync(path.join(desktopDir, 'main.js'), mainSrc, 'utf8');

const FILES = {
  'code.js': ['// desktop verify fixture', 'function deskTarget() {', '  return 1;', '}', '', 'function deskOther() {', '  return 2;', '}', ''].join('\n'),
  'perf.js': ['// perf fixture', 'function perfSample(n) {', '  let total = 0;', '  for (let i = 0; i < n; i++) total += i;', '  return total;', '}', ''].join('\n'),
  'note.md': ['# Desktop Preview Title', '', 'Hello **desktop** preview.', '', '## Section A', '', '- item one', '- item two', ''].join('\n'),
  'page.html': ['<!doctype html>', '<html lang="zh-CN"><head><meta charset="utf-8"><title>Desktop Preview</title></head>',
    '<body><h1 id="pv-title">Desktop Preview Page</h1><p>real WebContentsView fixture</p></body></html>', ''].join('\n'),
};
for (const [name, content] of Object.entries(FILES)) writeFileSync(path.join(sandbox, name), content, 'utf8');

const now = Date.now() / 1000;
writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({
  ui_mode: 'ide',
  chat_api_key: 'test-key', chat_url: 'http://127.0.0.1:9', chat_model: 'test-model', chat_kind: 'openai',
  lsp_enabled: false,
  search_enabled: false, chat_fallback: [], chat_presets: {},
  reminders_enabled: false, reminder_system_enabled: false,
  backup_auto_enabled: false,
}, null, 2), 'utf8');
writeFileSync(path.join(dataDir, 'user_profile.json'), JSON.stringify({ rules: [] }), 'utf8');
writeFileSync(path.join(dataDir, 'sessions', 'index.json'), JSON.stringify({
  current: 's_desktop_verify', order: ['s_desktop_verify'], deleted: [], saved_at: now,
}), 'utf8');
writeFileSync(path.join(dataDir, 'session_store', 's_desktop_verify.json'), JSON.stringify({
  saved_at: now, rev: 1,
  session: {
    id: 's_desktop_verify', title: '桌面实机验证', updated_at: now,
    sandbox: sandbox.replace(/\\/g, '/'),
    messages: [
      { role: 'user', content: '桌面实机验证夹具', ts: now - 2 },
      { role: 'assistant', content: '夹具已就绪。', ts: now - 1 },
    ],
    use_memory: false, use_profile: false, scene: 'general', agent_enabled: false,
  },
}), 'utf8');

const extServer = createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end('<!doctype html><html><head><meta charset="utf-8"><title>Ext Desktop Preview</title></head>'
    + '<body><h1 id="ext-title">External Local Preview OK</h1></body></html>');
});
await new Promise((resolve) => extServer.listen(0, '127.0.0.1', resolve));
const extPort = extServer.address().port;

let proc = null;
let ws = null;
let result = { generated_at: new Date().toISOString(), real_data_probe_before: realDataProbe };
let logBuf = '';
let failed = false;
try {
  const probeServer = createServer();
  await new Promise((r) => probeServer.listen(0, '127.0.0.1', r));
  const dbgPort = probeServer.address().port;
  await new Promise((r) => probeServer.close(r));

  const exe = path.join(ROOT, 'desktop', 'node_modules', 'electron', 'dist', 'Galgame_monster.exe');
  if (!exists(exe)) throw new Error('未找到 Electron 可执行文件：desktop/node_modules/electron/dist/Galgame_monster.exe');
  const env = Object.assign({}, process.env, {
    GM_DATA_DIR: dataDir,
    GM_ISOLATED: '1',
    APPDATA: path.join(tmp, 'appdata'),
    LOCALAPPDATA: path.join(tmp, 'localappdata'),
  });
  proc = spawn(exe, [`--remote-debugging-port=${dbgPort}`, '--remote-allow-origins=*', desktopDir], {
    cwd: appRoot, env, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const collect = (d) => { logBuf += d.toString(); if (logBuf.length > 60000) logBuf = logBuf.slice(-60000); };
  proc.stdout.on('data', collect);
  proc.stderr.on('data', collect);

  let target = null;
  for (let i = 0; i < 180; i += 1) {
    await sleep(250);
    try {
      const list = await (await fetch(`http://127.0.0.1:${dbgPort}/json/list`)).json();
      target = list.find((t) => t.type === 'page' && /^http:\/\/127\.0\.0\.1:\d+\//.test(String(t.url || '')));
      if (target) break;
    } catch { /* CDP 尚未就绪 */ }
  }
  if (!target) throw new Error('未连接到 Electron 渲染进程 CDP（可能有启动错误，见 log_tail）');

  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.addEventListener('open', res); ws.addEventListener('error', () => rej(new Error('WebSocket 连接失败'))); });
  const cdp = new CDP(ws);
  const rawConsoleErrors = [];
  cdp.on((msg) => {
    if (msg.method === 'Runtime.exceptionThrown') {
      rawConsoleErrors.push('exception: ' + String(msg.params.exceptionDetails.exception?.description || msg.params.exceptionDetails.text));
    } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
      rawConsoleErrors.push('console: ' + msg.params.args.map((a) => a.value || a.description || '').join(' ').slice(0, 400));
    }
  });
  await cdp.send('Runtime.enable');
  await cdp.send('Page.enable');
  const ev = async (expression) => {
    const r = await cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text || 'evaluate 失败');
    return r.result ? r.result.value : undefined;
  };
  const waitFor = async (expr, timeoutMs = 30000, interval = 100) => {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      let last = null;
      try { last = await ev(expr); } catch { last = null; }
      if (last) return last;
      await sleep(interval);
    }
    throw new Error('等待超时: ' + expr.slice(0, 120));
  };

  await waitFor(`document.readyState === 'complete' && typeof state !== 'undefined' && !!state.sessions && !!state.sessions.current`, 30000);
  const origin = await ev('location.origin');
  await cdp.send('Page.navigate', { url: origin + '/?mode=ide' });
  await sleep(500);
  await waitFor(`typeof state !== 'undefined' && state.uiMode === 'ide' && typeof openIdeFile === 'function'
    && typeof idePaletteOpen === 'function' && typeof state.ideMonaco !== 'undefined' && !!state.ideMonaco
    && !!document.querySelector('#ide-panel:not(.hidden)')`, 30000);
  await waitFor(`typeof window.gmBrowser === 'object' && typeof window.gmBrowser.state === 'function'`, 10000);
  await ev(`(() => {
    window.__deskLongtasks = [];
    try { new PerformanceObserver((l) => { for (const e of l.getEntries()) window.__deskLongtasks.push(e.duration); }).observe({ entryTypes: ['longtask'] }); } catch (e) {}
    return true;
  })()`);
  await sleep(600);

  result.environment = await ev(`(() => ({
    uiMode: state.uiMode,
    hasElectronBridge: typeof window.gmBrowser === 'object',
    devicePixelRatio: window.devicePixelRatio,
    inner: [window.innerWidth, window.innerHeight],
  }))()`);
  result.session = await ev(`(() => ({ current: state.sessions.current, sandbox: (state.sessions.sessions.find((s) => s.id === state.sessions.current) || {}).sandbox }))()`);

  /* ---------------- 1) 性能采样 n=30（同 parity 口径，真实 Electron 渲染进程） ---------------- */
  const metrics = {};
  await ev(`(async () => {
    const rel = 'perf.js';
    if (state.ideTabList.includes(rel)) ideCloseTabForce(rel);
    state.ideDirtyMap[rel] = false;
    await openIdeFile(rel);
    for (let i = 0; i < 100; i++) { if (state.ideOpen === rel && state.ideModels[rel]) break; await new Promise((r) => setTimeout(r, 30)); }
    return true;
  })()`);
  await sleep(150);
  metrics.key_to_frame_ms = stats(await ev(`(async () => {
    const rel = 'perf.js';
    const ed = state.ideEditor;
    const m = state.ideModels[rel];
    if (!ed || !m) return [];
    const orig = m.getValue();
    const out = [];
    ed.focus();
    ed.setPosition({ lineNumber: 2, column: 1 });
    for (let i = 0; i < 30; i++) {
      const t = performance.now();
      ed.trigger('desk', 'type', { text: 'x' });
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      out.push(performance.now() - t);
    }
    m.setValue(orig);
    state.ideDirtyMap[rel] = false;
    return out;
  })()`));

  const openSkel = [];
  const openEd = [];
  for (let i = 0; i < 30; i += 1) {
    await ev(`(() => {
      const rel = 'perf.js';
      state.ideDirtyMap[rel] = false;
      if (state.ideTabList.includes(rel)) ideCloseTabForce(rel);
      if (state.ideModels[rel]) { try { state.ideModels[rel].dispose(); } catch (e) {} delete state.ideModels[rel]; }
      delete state.ideCache[rel];
      delete state.ideDirtyMap[rel];
      return true;
    })()`);
    await sleep(60);
    const m = await ev(`(async () => {
      const rel = 'perf.js';
      const t = performance.now();
      const p = openIdeFile(rel);
      const box = document.querySelector('#ide-loading');
      let skel = null;
      if (box && !box.classList.contains('hidden')) skel = performance.now() - t;
      for (let i = 0; i < 100; i++) {
        if (state.ideOpen === rel && state.ideModels[rel]) break;
        await new Promise((r) => requestAnimationFrame(r));
      }
      const ed = performance.now() - t;
      if (skel == null) {
        for (let i = 0; i < 30; i++) {
          if (box && !box.classList.contains('hidden')) { skel = performance.now() - t; break; }
          await new Promise((r) => setTimeout(r, 4));
        }
      }
      await p;
      return { skel: skel == null ? 0 : skel, editable: ed };
    })()`);
    openSkel.push(m.skel);
    openEd.push(m.editable);
  }
  metrics.open_skeleton_ms = stats(openSkel);
  metrics.open_editable_ms = stats(openEd);

  metrics.tab_switch_ms = stats(await ev(`(async () => {
    const a = 'code.js', b = 'note.md';
    await openIdeFile(b);
    for (let i = 0; i < 100; i++) { if (state.ideOpen === b && state.ideModels[b]) break; await new Promise((x) => setTimeout(x, 30)); }
    await openIdeFile(a);
    for (let i = 0; i < 100; i++) { if (state.ideOpen === a && state.ideModels[a]) break; await new Promise((x) => setTimeout(x, 30)); }
    const out = [];
    for (let i = 0; i < 30; i++) {
      const target = i % 2 ? b : a;
      const t = performance.now();
      ideActivate(target);
      await new Promise((r) => requestAnimationFrame(r));
      out.push(performance.now() - t);
    }
    return out;
  })()`));

  const palOpen = [];
  const palFilter = [];
  for (let i = 0; i < 30; i += 1) {
    const m = await ev(`(async () => {
      try { idePaletteClose(false); } catch (e) {}
      const t = performance.now();
      idePaletteOpen('cmd');
      for (let k = 0; k < 30; k++) {
        if (document.querySelector('#ide-cmd-list .ide-cmd-item')) break;
        await new Promise((r) => requestAnimationFrame(r));
      }
      await new Promise((r) => requestAnimationFrame(r));
      const openMs = performance.now() - t;
      const inp = document.querySelector('#ide-cmd-input');
      const t2 = performance.now();
      inp.value = '保存';
      inp.dispatchEvent(new Event('input', { bubbles: true }));
      await new Promise((r) => requestAnimationFrame(r));
      const filterMs = performance.now() - t2;
      try { idePaletteClose(false); } catch (e) {}
      return { openMs, filterMs };
    })()`);
    palOpen.push(m.openMs);
    palFilter.push(m.filterMs);
  }
  metrics.palette_open_ms = stats(palOpen);
  metrics.palette_filter_ms = stats(palFilter);

  const previewSamples = [];
  for (let i = 0; i < 30; i += 1) {
    previewSamples.push(await ev(`(async () => {
      const rel = 'note.md';
      if (!state.ideTabList.includes(rel)) {
        await openIdeFile(rel);
        for (let k = 0; k < 100; k++) { if (state.ideOpen === rel && state.ideModels[rel]) break; await new Promise((x) => setTimeout(x, 30)); }
      } else {
        ideActivate(rel);
        await new Promise((x) => requestAnimationFrame(() => requestAnimationFrame(x)));
      }
      const g = ideGroup();
      if (g && g.md) ideMdDiscard(g.id);
      await new Promise((x) => requestAnimationFrame(x));
      const t = performance.now();
      ideMdToggle(true);
      for (let k = 0; k < 120; k++) {
        const box = document.querySelector('#ide-md');
        const body = document.querySelector('#ide-md-body');
        if (box && !box.classList.contains('hidden') && body && body.querySelector('h1')) break;
        await new Promise((r) => requestAnimationFrame(r));
      }
      return performance.now() - t;
    })()`));
    await ev(`(() => { const g = ideGroup(); if (g && g.md) ideMdDiscard(g.id); return true; })()`);
    await sleep(100);
  }
  metrics.preview_first_frame_ms = stats(previewSamples);
  const longtasks = await ev(`(() => {
    const a = window.__deskLongtasks || [];
    return { count: a.length, max_ms: a.length ? Math.round(Math.max(...a)) : 0, total_ms: Math.round(a.reduce((s, x) => s + x, 0)) };
  })()`);
  const limits = {
    key_to_frame_ms: 50, open_skeleton_ms: 50, open_editable_ms: 200, tab_switch_ms: 80, palette_open_ms: 80,
  };
  result.perf = {
    method: '真实 Electron 渲染进程；页内 performance.now + requestAnimationFrame；n=30（隔离临时数据）',
    metrics,
    longtasks,
    absolute_gates: Object.fromEntries(Object.entries(limits).map(([k, lim]) => [k, {
      p95: metrics[k].p95, limit: lim, met: metrics[k].p95 != null && metrics[k].p95 <= lim,
    }])),
  };

  /* ---------------- 2) 真实 WebContentsView 预览（静态文件 + 本地 HTTP 反代） ---------------- */
  const infoFile = path.join(dataDir, '.builtin-browser.json');
  let bridgeInfo = null;
  for (let i = 0; i < 60; i += 1) {
    if (exists(infoFile)) {
      try { bridgeInfo = JSON.parse(readFileSync(infoFile, 'utf8')); if (bridgeInfo && bridgeInfo.port) break; } catch { /* ignore */ }
    }
    await sleep(100);
  }
  if (!bridgeInfo) throw new Error('未找到临时 data/.builtin-browser.json');
  const bridge = async (pathname, opts = {}) => {
    const res = await fetch(`http://127.0.0.1:${bridgeInfo.port}${pathname}`, {
      method: opts.method || 'GET',
      headers: Object.assign({ 'x-gm-bridge': bridgeInfo.token }, opts.body ? { 'Content-Type': 'application/json' } : {}),
      body: opts.body ? JSON.stringify(opts.body) : undefined,
    });
    return res.json();
  };
  const bridgeState = await bridge('/state');
  result.webcontentsview = {
    bridge_port: bridgeInfo.port,
    bridge_files_ok: true,
    initial_state_ok: !!bridgeState && Array.isArray(bridgeState.tabs),
  };
  await ev(`(async () => {
    await openIdeFile('page.html');
    for (let i = 0; i < 120; i++) { if (state.ideOpen === 'page.html' && state.ideModels['page.html']) break; await new Promise((x) => setTimeout(x, 30)); }
    await idePreviewPreviewHtml();
    return true;
  })()`);
  let pvState = null;
  let staticTab = null;
  for (let i = 0; i < 120; i += 1) {
    const st = await bridge('/state');
    const tabs = Array.isArray(st.tabs) ? st.tabs : [];
    const found = tabs.find((t) => t && String(t.title || '').includes('Desktop Preview'))
      || tabs.find((t) => t && /localhost|127\.0\.0\.1|page\.html/.test(String(t.url || '')) && !t.loading);
    if (st.visible && found && !found.loading) { pvState = st; staticTab = found; break; }
    await sleep(150);
  }
  if (!staticTab) {
    result.webcontentsview.static_preview = { rendered: false, error: '静态预览 tab 未就绪', state: await bridge('/state') };
  } else {
    const r = await bridge('/cdp', { method: 'POST', body: { tab: staticTab.id, method: 'Runtime.evaluate', params: { expression: `(document.querySelector('#pv-title') || {}).textContent || ''`, returnByValue: true } } });
    const titleVal = r && r.result && r.result.result ? r.result.result.value : null;
    const pv = await ev('GMIDE.preview.getState().browser');
    let shotBytes = 0;
    try {
      const shot = await bridge('/cdp', { method: 'POST', body: { tab: staticTab.id, method: 'Page.captureScreenshot', params: { format: 'png' } } });
      const data = shot && shot.result && shot.result.data ? String(shot.result.data) : '';
      shotBytes = Math.round(data.length * 0.75);
    } catch { /* 截图失败不影响渲染断言 */ }
    result.webcontentsview.static_preview = {
      active_tab: staticTab,
      panel_visible: !!(pvState && pvState.visible),
      bounds: pvState ? pvState.bounds : null,
      page_state_status: pv ? pv.status : null,
      title_eval: titleVal,
      rendered: titleVal === 'Desktop Preview Page',
      screenshot_bytes: shotBytes,
    };
  }
  await ev(`(async () => {
    const inp = document.querySelector('#ide-preview-url');
    inp.value = ${JSON.stringify(`http://127.0.0.1:${extPort}/`)};
    await idePreviewOpen();
    return true;
  })()`);
  let devTab = null;
  for (let i = 0; i < 150; i += 1) {
    const st = await bridge('/state');
    const tabs = Array.isArray(st.tabs) ? st.tabs : [];
    const found = tabs.find((t) => t && String(t.title || '').includes('Ext Desktop Preview'));
    if (found && !found.loading) { devTab = found; break; }
    await sleep(150);
  }
  if (!devTab) {
    result.webcontentsview.dev_preview = { rendered: false, error: '本地 HTTP 反代预览 tab 未就绪', state: await bridge('/state') };
  } else {
    const r = await bridge('/cdp', { method: 'POST', body: { tab: devTab.id, method: 'Runtime.evaluate', params: { expression: `(document.querySelector('#ext-title') || {}).textContent || ''`, returnByValue: true } } });
    const val = r && r.result && r.result.result ? r.result.result.value : null;
    const pv = await ev('GMIDE.preview.getState().browser');
    result.webcontentsview.dev_preview = {
      tab: devTab,
      base: pv ? pv.base : '',
      proxied: !!(pv && pv.base && !String(devTab.url || '').startsWith('http://127.0.0.1:' + extPort)),
      title_eval: val,
      rendered: val === 'External Local Preview OK',
    };
  }

  const knownNoise = rawConsoleErrors.filter((x) => /monaco|workerMain|Canceled/i.test(x)).length;
  const unknownErrors = rawConsoleErrors.filter((x) => !/monaco|workerMain|Canceled/i.test(x));
  result.console = {
    raw_errors: rawConsoleErrors.length,
    known_monaco_noise: knownNoise,
    unknown_count: unknownErrors.length,
    unknown_samples: unknownErrors.slice(0, 5),
  };
  try {
    await ev(`(async () => { try { if (window.gmBrowser && window.gmBrowser.closeAllTabs) window.gmBrowser.closeAllTabs(); } catch (e) {} return true; })()`);
  } catch { /* ignore */ }
  await sleep(300);

  const gatesOk = Object.values(result.perf.absolute_gates).every((g) => g.met);
  const wcvOk = !!(result.webcontentsview.static_preview && result.webcontentsview.static_preview.rendered
    && result.webcontentsview.dev_preview && result.webcontentsview.dev_preview.rendered
    && result.webcontentsview.dev_preview.proxied);
  result.summary = {
    perf_gates_met: gatesOk,
    longtask_free: longtasks.count === 0,
    webcontentsview_real_rendered: wcvOk,
    console_unknown_errors: unknownErrors.length,
    ok: gatesOk && wcvOk && unknownErrors.length === 0,
  };
  failed = !result.summary.ok;
} catch (e) {
  failed = true;
  result.error = String((e && e.stack) || e);
  result.log_tail = logBuf.slice(-4000);
  result.summary = { ok: false };
} finally {
  try { if (ws) ws.close(); } catch { /* ignore */ }
  try {
    if (proc && proc.pid) {
      spawnSync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { windowsHide: true, timeout: 10000, stdio: 'ignore' });
    }
  } catch { /* ignore */ }
  try { extServer.close(); } catch { /* ignore */ }
  await sleep(700);
  result.real_data_probe_after = {
    config: statSig(path.join(ROOT, 'data', 'config.json')),
    desktopLog: statSig(path.join(ROOT, 'data', 'desktop.log')),
    profile: statSig(path.join(ROOT, 'data', '.electron_profile')),
    startMenuShortcut: statSig('C:\\Users\\MKIII\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\Galgame_monster.lnk'),
  };
  result.real_data_untouched = Object.keys(realDataProbe).every((k) => realDataProbe[k] === result.real_data_probe_after[k]);
  if (!result.real_data_untouched) { failed = true; if (result.summary) result.summary.ok = false; }
  try { rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
  mkdirSync(path.dirname(OUT), { recursive: true });
  writeFileSync(OUT, JSON.stringify(result, null, 2));
}

if (JSON_OUT) {
  console.log(JSON.stringify(result, null, 2));
} else {
  const m = (result.perf && result.perf.metrics) || {};
  const p95 = (k) => (m[k] && m[k].p95 != null ? m[k].p95 + 'ms' : 'n/a');
  console.log('IDE 桌面实机复核（隔离 Electron）· ' + path.relative(ROOT, OUT).replace(/\\/g, '/'));
  if (result.error) console.log('错误：' + result.error);
  if (result.environment) {
    console.log(`环境：uiMode=${result.environment.uiMode} bridge=${result.environment.hasElectronBridge} dpr=${Number(result.environment.devicePixelRatio).toFixed(2)} 视口=${(result.environment.inner || []).join('×')}`);
  }
  console.log(`性能 p95（n=30）：key=${p95('key_to_frame_ms')} skeleton=${p95('open_skeleton_ms')} editable=${p95('open_editable_ms')} tab=${p95('tab_switch_ms')} palette=${p95('palette_open_ms')} filter=${p95('palette_filter_ms')} preview=${p95('preview_first_frame_ms')}`);
  if (result.webcontentsview) {
    const s = result.webcontentsview.static_preview || {};
    const d = result.webcontentsview.dev_preview || {};
    console.log(`WebContentsView：静态渲染=${s.rendered}（标题=${s.title_eval} 截图=${s.screenshot_bytes || 0}B）· 本地HTTP反代渲染=${d.rendered}（标题=${d.title_eval} proxied=${d.proxied}）`);
  }
  if (result.console) console.log(`控制台：原始 ${result.console.raw_errors}（Monaco 已知噪声 ${result.console.known_monaco_noise}）· 未知错误 ${result.console.unknown_count}`);
  console.log(`真实 data 未改动：${result.real_data_untouched} · 结果：${result.summary && result.summary.ok ? 'PASS' : 'FAIL'}`);
}
process.exit(failed ? 1 : 0);
