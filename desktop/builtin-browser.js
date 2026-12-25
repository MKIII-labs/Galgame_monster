// 内置浏览器：窗口内嵌的 WebContentsView + 本地 CDP 桥。
//
// 分工：
//   · 渲染进程（web/browser.js）只负责画外壳（地址栏 / 标签 / 视口选择），
//     并把内容区的矩形告诉这里，原生视图就盖在这块矩形上；
//   · Bun 侧的 Computer Use（domain/computer/builtin.ts）通过 127.0.0.1 上的
//     本地 HTTP 桥发 CDP 命令，和外部 Edge 走同一条链路，快照 / 点击 / 截图
//     都不用另写一套；
//   · 桥只监听回环地址，并校验启动时生成的一次性 token（写在
//     data/.builtin-browser.json，Bun 侧读同一个文件）。
//
// 视图本身不进页面 DOM：Electron 的 WebContentsView 是窗口级子视图，
// 必须由主进程按窗口坐标摆放，所以面板打开/改变尺寸时需要渲染进程回传矩形。
const { WebContentsView, ipcMain } = require('electron');
const fs = require('fs');
const http = require('http');
const path = require('path');
const crypto = require('crypto');

const MAX_EVENTS = 800;          // 每个标签页保留的 CDP 事件条数
const MAX_LOGS = 60;             // 每个标签页保留的控制台错误 / 警告条数
const PARTITION = 'persist:gm-browser';   // 独立 profile：AI 看不到主界面登录态
const PICK_RESULT = '__GM_PICK_RESULT__';
const PICK_CANCEL = '__GM_PICK_CANCEL__';
const PICK_START_JS = String.raw`(function () {
  if (window.__gmPick) window.__gmPick.stop();
  var overlay = null, last = null, active = true;
  function usable(el) {
    if (!el || el.nodeType !== 1) return false;
    if (el === overlay || (el.closest && el.closest('[data-gm-pick-overlay]'))) return false;
    var tag = String(el.tagName || '').toLowerCase();
    return tag !== 'html' && tag !== 'body' && tag !== 'head' && tag !== 'script' && tag !== 'style';
  }
  function selectorOf(el) {
    var parts = [], node = el, depth = 0;
    while (node && node.nodeType === 1 && depth < 4) {
      var s = String(node.tagName).toLowerCase();
      if (node.id) { s += '#' + node.id; parts.unshift(s); break; }
      var cls = (node.getAttribute('class') || '').trim().split(/\s+/).filter(Boolean).slice(0, 2);
      if (cls.length) s += '.' + cls.join('.');
      var p = node.parentNode;
      if (p && p.children) {
        var same = 0, idx = 0;
        for (var i = 0; i < p.children.length; i++) {
          if (p.children[i].tagName === node.tagName) {
            same++;
            if (p.children[i] === node) idx = same;
          }
        }
        if (same > 1) s += ':nth-of-type(' + idx + ')';
      }
      parts.unshift(s);
      node = node.parentNode;
      depth++;
    }
    return parts.join(' > ');
  }
  function styleOf(el) {
    var c = getComputedStyle(el);
    var keys = ['display', 'position', 'width', 'height', 'color', 'background-color',
      'font-size', 'font-weight', 'line-height', 'padding', 'margin', 'border',
      'border-radius', 'flex', 'grid-template-columns', 'gap', 'opacity'];
    var out = [];
    for (var i = 0; i < keys.length; i++) {
      var v = c.getPropertyValue(keys[i]);
      if (v) out.push(keys[i] + ': ' + v);
    }
    return out.join('; ');
  }
  function infoOf(el) {
    var r = el.getBoundingClientRect();
    var html = '';
    try { html = el.outerHTML || ''; } catch (e) {}
    return {
      tag: String(el.tagName || '').toLowerCase(),
      id: el.id || '',
      classes: (el.getAttribute('class') || '').trim(),
      selector: selectorOf(el),
      text: String(el.innerText || el.textContent || '').trim().slice(0, 300),
      rect: { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) },
      styles: styleOf(el),
      html: html.slice(0, 1200),
      page: location.href,
      title: document.title || ''
    };
  }
  function box() {
    if (overlay) return overlay;
    overlay = document.createElement('div');
    overlay.setAttribute('data-gm-pick-overlay', '1');
    overlay.style.cssText = 'position:fixed;z-index:2147483647;pointer-events:none;' +
      'border:2px solid #4d6bfe;background:rgba(77,107,254,.12);border-radius:2px;' +
      'display:none;box-sizing:border-box;transition:all .05s linear;';
    (document.body || document.documentElement).appendChild(overlay);
    return overlay;
  }
  function onMove(e) {
    if (!active) return;
    var el = e.target;
    if (!usable(el) || el === last) return;
    last = el;
    var r = el.getBoundingClientRect();
    var b = box();
    b.style.display = 'block';
    b.style.left = r.left + 'px';
    b.style.top = r.top + 'px';
    b.style.width = r.width + 'px';
    b.style.height = r.height + 'px';
  }
  function cleanup() {
    document.removeEventListener('mousemove', onMove, true);
    document.removeEventListener('click', onClick, true);
    document.removeEventListener('keydown', onKey, true);
    if (overlay && overlay.parentNode) overlay.parentNode.removeChild(overlay);
    overlay = null;
    last = null;
    try { document.documentElement.style.cursor = ''; } catch (e) {}
    try { delete window.__gmPick; } catch (e) { window.__gmPick = null; }
  }
  function onClick(e) {
    if (!active) return;
    var el = e.target;
    if (!usable(el)) return;
    e.preventDefault();
    e.stopPropagation();
    var data = infoOf(el);
    active = false;
    cleanup();
    console.log('__GM_PICK_RESULT__' + JSON.stringify(data));
  }
  function onKey(e) {
    if (active && (e.key === 'Escape' || e.keyCode === 27)) {
      e.preventDefault();
      e.stopPropagation();
      active = false;
      cleanup();
      console.log('__GM_PICK_CANCEL__');
    }
  }
  document.addEventListener('mousemove', onMove, true);
  document.addEventListener('click', onClick, true);
  document.addEventListener('keydown', onKey, true);
  try { document.documentElement.style.cursor = 'crosshair'; } catch (e) {}
  window.__gmPick = { stop: function () { if (active) { active = false; cleanup(); } } };
})();`;
const PICK_STOP_JS = "(function(){try{if(window.__gmPick)window.__gmPick.stop();}catch(e){}})();";
function consoleArgText(a) {
  if (typeof a === 'string') return a;
  if (!a || typeof a !== 'object') return String(a == null ? '' : a);
  if ('value' in a) {
    const v = a.value;
    if (typeof v === 'string') return v;
    try { return JSON.stringify(v); } catch (e) { return String(v); }
  }
  return String(a.description || a.type || '');
}

function json(res, code, body) {
  const data = Buffer.from(JSON.stringify(body ?? {}), 'utf8');
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': data.length,
    'Cache-Control': 'no-store',
  });
  res.end(data);
}

function readBody(req, limit = 4 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      if (!text) return resolve({});
      try {
        const data = JSON.parse(text);
        resolve(data && typeof data === 'object' ? data : {});
      } catch (e) {
        reject(new Error('JSON 解析失败'));
      }
    });
    req.on('error', reject);
  });
}

/**
 * @param {object} opts
 * @param {() => import('electron').BrowserWindow | null} opts.getWindow
 * @param {string} opts.dataDir
 * @param {(msg: string) => void} [opts.log]
 */
function createBuiltinBrowser(opts) {
  const getWindow = opts.getWindow;
  const log = opts.log || (() => {});
  const infoFile = path.join(opts.dataDir, '.builtin-browser.json');
  const token = crypto.randomBytes(24).toString('hex');

  /** @type {Array<any>} */
  let tabs = [];
  let activeId = '';
  let seq = 0;
  // 内容区矩形（窗口坐标，已换算成 DIP）。渲染进程回传 CSS 像素，这里乘缩放。
  let panel = { visible: false, x: 0, y: 0, width: 0, height: 0 };
  // Phase 4B2a：按分组（panelId）记住各自矩形与显示的标签页；支持左右分屏同时显示两个页面。
  /** @type {Map<string, {visible:boolean,x:number,y:number,width:number,height:number,tabId:string}>} */
  const panels = new Map();
  function anyPanelVisible() {
    if (panel.visible) return true;
    for (const p of panels.values()) if (p && p.visible) return true;
    return false;
  }
  function tabShownInPanel(tabId) {
    if (!tabId) return false;
    if (tabId === activeId && panel.visible) return true;
    for (const p of panels.values()) if (p && p.visible && p.tabId === tabId) return true;
    return false;
  }
  let server = null;

  function windowAlive() {
    const win = getWindow();
    return win && !win.isDestroyed() ? win : null;
  }

  function activeTab() {
    return tabs.find((t) => t.id === activeId) || null;
  }

  function tabById(id) {
    return tabs.find((t) => t.id === String(id || '')) || activeTab();
  }
  /** 优先返回当前有效显示的面板矩形（多分组面板或旧版单面板）。 */
  function shownBounds() {
    if (panel.visible) return { ...panel };
    for (const p of panels.values()) if (p && p.visible) return { ...p };
    return { ...panel };
  }

  function state() {
    const cur = activeTab();
    return {
      visible: anyPanelVisible(),
      active: activeId,
      bounds: shownBounds(),
      picking: Boolean(cur && cur.picking),
      logs: cur ? cur.logs.slice(-30) : [],
      tabs: tabs.map((t) => ({
        id: t.id,
        url: t.url,
        title: t.title,
        loading: t.loading,
        active: t.id === activeId,
        error: t.error || null,
      })),
    };
  }

  function sendState() {
    const win = windowAlive();
    if (!win) return;
    try {
      win.webContents.send('browser:state', state());
    } catch (e) {
      /* 页面正在重载 */
    }
  }

  function addLog(tab, item) {
    tab.logs.push(item);
    if (tab.logs.length > MAX_LOGS) tab.logs.splice(0, tab.logs.length - MAX_LOGS);
    const win = windowAlive();
    if (win && (tab.id === activeId || tabShownInPanel(tab.id))) {
      try { win.webContents.send('browser:log', { tab: tab.id, item }); } catch (e) { /* ignore */ }
    }
  }

  /** 从 CDP 事件里提取控制台日志与元素选择结果（供编辑区浏览器界面使用）。 */
  function handleCdpEvent(tab, method, params) {
    const p = params || {};
    if (method === 'Runtime.consoleAPICalled') {
      const args = Array.isArray(p.args) ? p.args : [];
      const text = args.map(consoleArgText).join(' ');
      if (text.startsWith(PICK_RESULT)) {
        let data = {};
        try { data = JSON.parse(text.slice(PICK_RESULT.length)); } catch (e) { data = {}; }
        tab.picking = false;
        sendState();
        const win = windowAlive();
        if (win) {
          try { win.webContents.send('browser:pick', { tab: tab.id, data }); } catch (e) { /* ignore */ }
        }
        return;
      }
      if (text.startsWith(PICK_CANCEL)) {
        tab.picking = false;
        sendState();
        return;
      }
      const type = String(p.type || '');
      if (type !== 'error' && type !== 'warning' && type !== 'warn') return;
      const frame = p.stackTrace && Array.isArray(p.stackTrace.callFrames)
        ? p.stackTrace.callFrames[0] : null;
      addLog(tab, {
        kind: type === 'error' ? 'error' : 'warn',
        text: text.slice(0, 1000),
        url: frame ? String(frame.url || '') : '',
        time: Date.now(),
      });
      return;
    }
    if (method === 'Network.responseReceived') {
      const r = p.response || {};
      const status = Number(r.status) || 0;
      if (status >= 400) {
        addLog(tab, {
          kind: 'error',
          text: `HTTP ${status} ${String(r.url || '')}`.trim().slice(0, 1000),
          url: String(r.url || ''),
          time: Date.now(),
        });
      }
      return;
    }
    if (method === 'Network.loadingFailed') {
      if (p.canceled) return;
      addLog(tab, {
        kind: 'error',
        text: `资源加载失败：${String(p.errorText || '未知错误')}`.slice(0, 1000),
        url: tab.url,
        time: Date.now(),
      });
      return;
    }
    if (method === 'Runtime.exceptionThrown') {
      const d = p.exceptionDetails || {};
      const ex = d.exception || {};
      addLog(tab, {
        kind: 'error',
        text: String(ex.description || d.text || '未知异常').slice(0, 1000),
        url: String(d.url || ''),
        time: Date.now(),
      });
      return;
    }
    if (method === 'Log.entryAdded') {
      const entry = p.entry || {};
      const level = String(entry.level || '');
      if (level !== 'error' && level !== 'warning') return;
      addLog(tab, {
        kind: level === 'error' ? 'error' : 'warn',
        text: String(entry.text || '').slice(0, 1000),
        url: String(entry.url || ''),
        time: Date.now(),
      });
    }
  }

  function pushEvent(tab, method, params) {
    tab.events.push({ seq: ++tab.seq, method, params: params || {} });
    if (tab.events.length > MAX_EVENTS) {
      tab.events.splice(0, tab.events.length - MAX_EVENTS);
    }
    try { handleCdpEvent(tab, method, params); } catch (e) { /* 日志采集失败不影响 CDP */ }
    for (const wake of Array.from(tab.waiters)) {
      try { wake(); } catch (e) { /* 等待方自己处理 */ }
    }
  }

  /** 懒附加 debugger：同一时间只允许一个调试器，重复附加直接复用。 */
  function attachDebugger(tab) {
    if (tab.debugged) return;
    const wc = tab.view.webContents;
    try {
      wc.debugger.attach('1.3');
    } catch (e) {
      if (!/already attached/i.test(String((e && e.message) || e))) throw e;
    }
    tab.debugged = true;
    wc.debugger.on('message', (_e, method, params) => pushEvent(tab, method, params));
    wc.debugger.on('detach', () => { tab.debugged = false; });
  }

  function contentSize() {
    const win = windowAlive();
    if (!win) return { width: 0, height: 0 };
    try {
      const [width, height] = win.getContentSize();
      return { width, height };
    } catch (e) {
      return { width: 0, height: 0 };
    }
  }

  /** 面板矩形是否有效：拒绝 0×0 / 极小矩形，避免把原生视图按错尺寸摆放。 */
  function validRect(r) {
    return !!r && Number(r.width) >= 40 && Number(r.height) >= 40;
  }

  /** 把各面板的可见性 / 位置同步到原生视图（按 panelId 支持多分组同时显示）。 */
  function applyLayout() {
    const win = windowAlive();
    if (!win) return;
    for (const tab of tabs) {
      try {
        tab.view.setVisible(false);
      } catch (e) {
        /* 视图已销毁 */
      }
    }
    const entries = [];
    if (panel.visible && validRect(panel)) entries.push({ visible: true, x: panel.x, y: panel.y, width: panel.width, height: panel.height, tabId: activeId });
    for (const p of panels.values()) if (p && p.visible && validRect(p)) entries.push(p);
    // 没有有效矩形（渲染进程还没回传 / 面板已隐藏）时保持隐藏。
    // 以前这里会临时铺满整个内容区：一旦渲染进程没有回矩形，原生视图就会盖住全部界面且无法操作。
    if (!entries.length) return;
    const size = contentSize();
    for (const entry of entries) {
      const tab = entry.tabId ? tabs.find((t) => t.id === entry.tabId) : activeTab();
      if (!tab) continue;
      let { x, y, width, height } = entry;
      x = Math.max(0, Math.min(Math.trunc(x), Math.max(0, size.width - 40)));
      y = Math.max(0, Math.min(Math.trunc(y), Math.max(0, size.height - 40)));
      width = Math.max(40, Math.min(Math.trunc(width), size.width - x));
      height = Math.max(40, Math.min(Math.trunc(height), size.height - y));
      try {
        tab.view.setBounds({ x, y, width, height });
        tab.view.setVisible(true);
      } catch (e) {
        log('browser layout failed: ' + ((e && e.message) || e));
      }
    }
  }

  function reveal() {
    // 不再直接写旧版单面板 panel.visible（它没有有效矩形，曾导致整窗覆盖）。
    // 只通知渲染进程把浏览器页签展开，由渲染进程回传真实面板矩形后再显示原生视图。
    if (anyPanelVisible()) return;
    const win = windowAlive();
    if (win) {
      try { win.webContents.send('browser:reveal'); } catch (e) { /* ignore */ }
    }
    sendState();
  }

  /** 内置浏览器只接受 http(s) 与 about:blank；file:// / javascript: / data: 等一律拒绝（避免绕过预览服务的沙箱边界）。 */
  function safeBrowserUrl(raw) {
    const s = String(raw == null ? '' : raw).trim();
    if (!s) return 'about:blank';
    if (s === 'about:blank') return s;
    try {
      const u = new URL(s);
      if (u.protocol === 'http:' || u.protocol === 'https:') return u.href;
    } catch (e) { /* 非法地址 */ }
    return '';
  }
  function createTab(url) {
    const win = windowAlive();
    if (!win) throw new Error('窗口尚未就绪');
    const safeUrl = safeBrowserUrl(url);
    if (!safeUrl) throw new Error('只支持打开 http / https 地址');
    const id = 'bt' + (++seq);
    const view = new WebContentsView({
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        backgroundThrottling: false,
        spellcheck: false,
        partition: PARTITION,
      },
    });
    try { view.setBackgroundColor('#ffffff'); } catch (e) { /* 旧版没有该方法 */ }
    const tab = {
      id, view, url: safeUrl, title: '',
      loading: true, debugged: false, events: [], seq: 0, waiters: new Set(),
      picking: false, logs: [], error: null,
    };
    tabs.push(tab);
    win.contentView.addChildView(view);
    try { view.setVisible(false); } catch (e) { /* ignore */ }

    const wc = view.webContents;
    // 控制台与元素选择依赖 CDP 事件：建标签时就附加 debugger，页面加载早期也能采到
    try {
      attachDebugger(tab);
      for (const domain of ['Runtime', 'Log', 'Network']) {
        sendCommand(tab, domain + '.enable', {}).catch(() => {});
      }
    } catch (e) {
      log('browser debugger attach failed: ' + ((e && e.message) || e));
    }
    // 页面内跳转 / 重定向 / window.open 同样限制协议，防止页面或 CDP 导航到 file: 等越界目标
    const guardNav = (event, targetUrl) => {
      if (!safeBrowserUrl(targetUrl)) {
        try { event.preventDefault(); } catch (e) { /* ignore */ }
        log('browser blocked navigation: ' + String(targetUrl || '').slice(0, 120));
      }
    };
    wc.on('will-navigate', guardNav);
    wc.on('will-redirect', guardNav);
    wc.on('did-start-loading', () => {
      tab.loading = true;
      tab.error = null;
      if (tab.picking) tab.picking = false;
      sendState();
    });
    wc.on('did-stop-loading', () => { tab.loading = false; sendState(); });
    wc.on('did-navigate', (_e, u) => { tab.url = String(u || tab.url); tab.error = null; sendState(); });
    wc.on('did-navigate-in-page', (_e, u, isMain) => {
      if (isMain) { tab.url = String(u || tab.url); sendState(); }
    });
    wc.on('page-title-updated', (_e, title) => {
      tab.title = String(title || '');
      sendState();
    });
    wc.on('did-fail-load', (_e, code, desc, u, isMain) => {
      if (!isMain || code === -3) return;             // -3 = 主动取消，不算失败
      tab.loading = false;
      tab.error = { code, desc: String(desc || ''), url: String(u || tab.url) };
      tab.title = `加载失败：${desc || code}`;
      tab.url = String(u || tab.url);
      addLog(tab, {
        kind: 'error',
        text: `页面加载失败：${desc || code}${u ? ' — ' + u : ''}`,
        url: String(u || tab.url),
        time: Date.now(),
      });
      sendState();
    });
    // 兜底：若原生视图在没有任何有效面板矩形的情况下仍占着窗口（异常残留），Esc 立即收起，避免整窗无法操作
    wc.on('before-input-event', (event, input) => {
      if (!input || input.type !== 'keyDown' || input.key !== 'Escape') return;
      const backed = (panel.visible && validRect(panel) && activeId === tab.id)
        || Array.from(panels.values()).some((p) => p && p.visible && validRect(p) && p.tabId === tab.id);
      if (backed) return;
      try { event.preventDefault(); } catch (e) { /* ignore */ }
      panel = { visible: false, x: 0, y: 0, width: 0, height: 0 };
      for (const p of panels.values()) if (p) p.visible = false;
      applyLayout();
      sendState();
    });
    // target=_blank / window.open：新链接在同一个内置浏览器里开新标签，不弹系统窗口
    wc.setWindowOpenHandler(({ url: target }) => {
      const safe = safeBrowserUrl(target);
      if (safe && safe !== 'about:blank') {
        try { createTab(safe); } catch (e) { log('browser open failed: ' + e.message); }
      }
      return { action: 'deny' };
    });
    wc.loadURL(tab.url).catch((e) => log('browser load failed: ' + ((e && e.message) || e)));

    activeId = id;                  // 新开的标签直接切过去（链接 / + / AI 新建一致）
    applyLayout();
    sendState();
    return tab;
  }

  function cancelPick(tab) {
    if (!tab || !tab.picking) return;
    tab.picking = false;
    try { tab.view.webContents.executeJavaScript(PICK_STOP_JS, true).catch(() => {}); } catch (e) { /* ignore */ }
  }

  function selectTab(id) {
    const tab = tabs.find((t) => t.id === String(id || ''));
    if (!tab) throw new Error('找不到指定标签页');
    if (tab.id !== activeId) cancelPick(activeTab());
    activeId = tab.id;
    applyLayout();
    sendState();
    return tab;
  }

  function closeTab(id) {
    const idx = tabs.findIndex((t) => t.id === String(id || '') || (!id && t.id === activeId));
    if (idx < 0) return null;
    const tab = tabs[idx];
    cancelPick(tab);
    tabs.splice(idx, 1);
    for (const wake of Array.from(tab.waiters)) {
      try { wake(); } catch (e) { /* ignore */ }
    }
    const win = windowAlive();
    try { if (win) win.contentView.removeChildView(tab.view); } catch (e) { /* ignore */ }
    try { tab.view.webContents.close(); } catch (e) { /* ignore */ }
    if (activeId === tab.id) activeId = tabs[Math.min(idx, tabs.length - 1)]?.id || '';
    for (const p of panels.values()) {
      if (p && p.tabId === tab.id) p.tabId = activeId;
    }
    if (!tabs.length) { panels.clear(); panel.visible = false; }
    applyLayout();
    sendState();
    return tab;
  }

  async function sendCommand(tab, method, params) {
    attachDebugger(tab);
    return await tab.view.webContents.debugger.sendCommand(method, params || {});
  }

  /** 事件长轮询：没有新事件时最多挂 waitMs 毫秒。 */
  function waitEvents(tab, since, waitMs) {
    const collect = () => ({
      events: tab.events.filter((e) => e.seq > since).map((e) => ({ method: e.method, params: e.params })),
      next: tab.seq,
    });
    const now = collect();
    if (now.events.length || waitMs <= 0) return Promise.resolve(now);
    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        tab.waiters.delete(check);
        resolve(collect());
      };
      const check = () => { finish(); };
      const timer = setTimeout(finish, waitMs);
      tab.waiters.add(check);
      if (tab.events.some((e) => e.seq > since)) finish();
    });
  }

  async function handleAction(body) {
    const action = String(body.action || '');
    if (action === 'state') return state();
    if (action === 'reveal') { reveal(); return state(); }
    if (action === 'hide') {
      panel = { visible: false, x: 0, y: 0, width: 0, height: 0 };
      for (const p of panels.values()) if (p) p.visible = false;
      applyLayout();
      sendState();
      return state();
    }
    if (action === 'clear-logs') {
      const cur = tabById(body.id);
      if (cur) cur.logs = [];
      sendState();
      return {};
    }
    if (action === 'new') {
      const tab = createTab(String(body.url || 'about:blank'));
      activeId = tab.id;
      reveal();
      return { tab: { id: tab.id, url: tab.url, title: tab.title, active: true } };
    }
    if (action === 'select') {
      const tab = selectTab(body.id);
      reveal();
      return { tab: { id: tab.id, url: tab.url, title: tab.title, active: true } };
    }
    if (action === 'close') {
      const tab = closeTab(body.id);
      return { closed: tab ? tab.id : '' };
    }
    const tab = tabById(body.id);
    if (!tab) throw new Error('还没有打开任何标签页');
    if (action === 'navigate') {
      const safe = safeBrowserUrl(body.url || 'about:blank');
      if (!safe) throw new Error('只支持打开 http / https 地址');
      tab.url = safe;
      reveal();
      await tab.view.webContents.loadURL(tab.url);
      return { tab: { id: tab.id, url: tab.url, title: tab.title, active: true } };
    }
    if (action === 'back') {
      const wc = tab.view.webContents;
      if (wc.navigationHistory && wc.navigationHistory.canGoBack()) wc.navigationHistory.goBack();
      return {};
    }
    if (action === 'forward') {
      const wc = tab.view.webContents;
      if (wc.navigationHistory && wc.navigationHistory.canGoForward()) wc.navigationHistory.goForward();
      return {};
    }
    if (action === 'reload') { tab.view.webContents.reload(); return {}; }
    if (action === 'stop') { tab.view.webContents.stop(); return {}; }
    if (action === 'pick') {
      const on = Boolean(body.on);
      if (on) {
        tab.picking = true;
        try {
          await tab.view.webContents.executeJavaScript(PICK_START_JS, true);
        } catch (e) {
          tab.picking = false;
          sendState();
          throw e;
        }
      } else {
        tab.picking = false;
        try { await tab.view.webContents.executeJavaScript(PICK_STOP_JS, true); } catch (e) { /* ignore */ }
      }
      sendState();
      return { picking: tab.picking };
    }
    if (action === 'viewport') {
      if (body.reset) {
        await sendCommand(tab, 'Emulation.clearDeviceMetricsOverride', {});
        try { await sendCommand(tab, 'Emulation.setTouchEmulationEnabled', { enabled: false }); } catch (e) { /* ignore */ }
      } else {
        const width = Math.max(240, Math.min(3840, Math.trunc(Number(body.width) || 1280)));
        const height = Math.max(240, Math.min(2160, Math.trunc(Number(body.height) || 900)));
        const mobile = Boolean(body.mobile);
        await sendCommand(tab, 'Emulation.setDeviceMetricsOverride', {
          width, height, deviceScaleFactor: Number(body.dpr) || 1, mobile,
          screenWidth: width, screenHeight: height,
        });
        try {
          await sendCommand(tab, 'Emulation.setTouchEmulationEnabled', {
            enabled: mobile, maxTouchPoints: mobile ? 2 : 1,
          });
        } catch (e) { /* 旧内核 */ }
      }
      return {};
    }
    throw new Error('未知操作：' + action);
  }

  async function handleHttp(req, res) {
    if (req.headers['x-gm-bridge'] !== token) {
      json(res, 403, { error: 'forbidden' });
      return;
    }
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = url.pathname;

    if (pathname === '/json/version') {
      json(res, 200, { Browser: 'Galgame_monster-builtin/1.0', 'Protocol-Version': '1.3' });
      return;
    }
    if (pathname === '/json/list') {
      json(res, 200, tabs.map((t) => ({
        id: t.id, type: 'page', url: t.url, title: t.title, active: t.id === activeId,
      })));
      return;
    }
    if (pathname === '/state') {
      json(res, 200, state());
      return;
    }
    if (pathname.startsWith('/json/new')) {
      const safe = safeBrowserUrl(url.searchParams.get('url') || 'about:blank');
      if (!safe) return json(res, 400, { error: '只支持 http / https 地址' });
      const target = createTab(safe);
      activeId = target.id;
      reveal();
      json(res, 200, {
        id: target.id, type: 'page', url: target.url, title: target.title, active: true,
      });
      return;
    }
    if (pathname.startsWith('/json/close/')) {
      closeTab(decodeURIComponent(pathname.slice('/json/close/'.length)));
      json(res, 200, { ok: true });
      return;
    }
    if (pathname === '/events') {
      const tab = tabById(url.searchParams.get('tab'));
      if (!tab) return json(res, 404, { error: '没有标签页' });
      const since = Math.trunc(Number(url.searchParams.get('since')) || 0);
      const wait = Math.max(0, Math.min(30, Number(url.searchParams.get('wait')) || 0));
      json(res, 200, await waitEvents(tab, since, wait * 1000));
      return;
    }
    if (pathname === '/cdp' && req.method === 'POST') {
      const body = await readBody(req);
      const tab = tabById(body.tab);
      if (!tab) return json(res, 404, { error: '没有标签页' });
      if (String(body.method || '') === 'Page.navigate') {
        const safe = safeBrowserUrl((body.params || {}).url || '');
        if (!safe) return json(res, 200, { error: '只支持打开 http / https 地址' });
        body.params = Object.assign({}, body.params, { url: safe });
      }
      try {
        const result = await sendCommand(tab, String(body.method || ''), body.params || {});
        json(res, 200, { result: result || {} });
      } catch (e) {
        json(res, 200, { error: String((e && e.message) || e) });
      }
      return;
    }
    if (pathname === '/action' && req.method === 'POST') {
      const body = await readBody(req);
      try {
        const result = await handleAction(body);
        json(res, 200, { ok: true, result });
      } catch (e) {
        json(res, 200, { ok: false, error: String((e && e.message) || e) });
      }
      return;
    }
    json(res, 404, { error: 'not found' });
  }

  function start() {
    return new Promise((resolve) => {
      server = http.createServer((req, res) => {
        handleHttp(req, res).catch((e) => {
          try { json(res, 500, { error: String((e && e.message) || e) }); } catch (err) { /* ignore */ }
        });
      });
      server.on('error', (e) => {
        log('browser bridge failed: ' + ((e && e.message) || e));
        server = null;
        resolve(false);
      });
      server.listen(0, '127.0.0.1', () => {
        const port = server.address().port;
        try {
          fs.mkdirSync(path.dirname(infoFile), { recursive: true });
          fs.writeFileSync(infoFile, JSON.stringify({ port, token }), 'utf8');
        } catch (e) {
          log('browser bridge info failed: ' + ((e && e.message) || e));
        }
        log('browser bridge ready on 127.0.0.1:' + port);
        resolve(true);
      });
    });
  }

  function registerIpc() {
    ipcMain.on('browser:panel', (_e, payload) => {
      const p = payload || {};
      const win = windowAlive();
      if (!win) return;
      let zoom = 1;
      try { zoom = win.webContents.getZoomFactor() || 1; } catch (e) { /* 默认 100% */ }
      const rect = {
        visible: Boolean(p.visible),
        x: Math.round(Number(p.x || 0) * zoom),
        y: Math.round(Number(p.y || 0) * zoom),
        width: Math.round(Number(p.width || 0) * zoom),
        height: Math.round(Number(p.height || 0) * zoom),
      };
      if (p.panelId) {
        const pid = String(p.panelId);
        const prev = panels.get(pid);
        panels.set(pid, Object.assign({}, rect, { tabId: p.tabId ? String(p.tabId) : ((prev && prev.tabId) || activeId) }));
        // 统一双轨：渲染进程始终按 panelId 回报；旧版单面板状态同步清空，
        // 避免 reveal() 遗留的旧 panel 继续以全窗方式参与布局、盖住界面。
        panel = { visible: false, x: 0, y: 0, width: 0, height: 0 };
      } else {
        panel = rect;
      }
      applyLayout();
      // 不要回推 browser:state：页面收到状态又会重新量矩形，形成每秒一次的 IPC 回环。
    });
    ipcMain.on('browser:navigate', (_e, payload) => {
      const safe = safeBrowserUrl((payload || {}).url || 'about:blank');
      if (!safe) { log('browser navigate blocked: unsupported url'); return; }
      const tab = activeTab() || createTab('about:blank');
      tab.url = safe;
      tab.view.webContents.loadURL(safe).catch((e) => log('browser navigate failed: ' + e.message));
    });
    ipcMain.on('browser:new-tab', (_e, payload) => {
      try {
        const safe = safeBrowserUrl((payload || {}).url || 'about:blank');
        if (!safe) { log('browser new-tab blocked: unsupported url'); return; }
        createTab(safe);
      } catch (e) { log(e.message); }
    });
    ipcMain.on('browser:select-tab', (_e, id) => {
      try { selectTab(id); } catch (e) { /* ignore */ }
    });
    ipcMain.on('browser:close-tab', (_e, id) => {
      try { closeTab(id); } catch (e) { /* ignore */ }
    });
    ipcMain.on('browser:nav', (_e, action) => {
      const tab = activeTab();
      if (!tab) return;
      const wc = tab.view.webContents;
      try {
        if (action === 'back') wc.navigationHistory?.canGoBack() && wc.navigationHistory.goBack();
        else if (action === 'forward') wc.navigationHistory?.canGoForward() && wc.navigationHistory.goForward();
        else if (action === 'reload') wc.reload();
        else if (action === 'stop') wc.stop();
      } catch (e) { /* ignore */ }
    });
    ipcMain.on('browser:viewport', (_e, payload) => {
      const tab = activeTab();
      if (!tab) return;
      handleAction({ ...(payload || {}), action: 'viewport', id: tab.id })
        .catch((e) => log('browser viewport failed: ' + e.message));
    });
    ipcMain.on('browser:pick', (_e, on) => {
      const tab = activeTab();
      if (!tab) return;
      handleAction({ action: 'pick', id: tab.id, on: !!on })
        .catch((e) => log('browser pick failed: ' + e.message));
    });
    ipcMain.on('browser:clear-logs', () => {
      const tab = activeTab();
      if (!tab) return;
      tab.logs = [];
      sendState();
    });
    ipcMain.on('browser:close-all', () => {
      for (const tab of tabs.slice()) {
        try { closeTab(tab.id); } catch (e) { /* ignore */ }
      }
    });
    ipcMain.handle('browser:state', () => state());
  }

  function stop() {
    for (const tab of tabs) {
      try { tab.view.webContents.close(); } catch (e) { /* ignore */ }
    }
    tabs = [];
    activeId = '';
    panels.clear();
    panel.visible = false;
    if (server) {
      try { server.close(); } catch (e) { /* ignore */ }
      server = null;
    }
    try { fs.unlinkSync(infoFile); } catch (e) { /* 文件可能已被删 */ }
  }

  return { start, stop, registerIpc, state };
}

module.exports = { createBuiltinBrowser };
