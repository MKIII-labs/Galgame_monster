/**
 * IDE 顶部 chrome 布局预算基线测量（Phase 0–3，零 npm 依赖）。
 *
 * 做三件事：
 *   1) 用 headless Edge/Chrome 打开隔离的 IDE 会话，测量五种表面（file / md / browser / pdf / diff）
 *      的顶部可见条带、累计高度、各条带 rect、可见页签行 / tablist 数量，并检查 Phase 1/2/3 的
 *      面包屑开关 / MD 跨组预览实时刷新与上下文动作 / 浏览器页面下拉 / 浏览器工具条独立一行、审阅条与 PDF 条挂在 tabsbar；
 *   2) 同一表面在 1440 / 1024 / 720 / 520 / 390 五种宽度下的 header 溢出、页面横向溢出、
 *      header 高度恒定、单一 tablist 与 header 可访问性（名称 / ≥24px 命中区）；
 *   3) 验证命令面板在对话列展开 / 折叠 / 改宽 / 分屏时相对视口居中、fixed 定位、不压左侧栏。
 * 默认阶段为 phase2（file/md/pdf/diff 2 层 ≤ 90px；浏览器工具条独立一行后 browser 为 3 层 ≤ 130px）；--phase phase1 与 phase2 同目标
 * （Phase 1 的历史目标已被 Phase 2 取代）；--phase phase0 仅保留旧的 3–5 层基线作对照。
 * --shots 额外输出浅/深色 × 1440/1024/390 × 五种表面截图到 data/eval/ide-ux/layout-shots/。
 *
 * 依赖隔离：临时 GM_DATA_DIR + 临时沙箱 + 临时浏览器 profile，不读写真实 data/。
 *
 * 用法：
 *   node scripts/ide_layout_budget.mjs
 *   node scripts/ide_layout_budget.mjs --phase phase2
 *   node scripts/ide_layout_budget.mjs --shots
 *   node scripts/ide_layout_budget.mjs --out data/eval/ide-ux/layout-baseline.json --json
 *   node scripts/ide_layout_budget.mjs --keep
 */
import { spawn, spawnSync } from 'node:child_process';
import { createServer as createNetServer } from 'node:net';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};
const OUT = path.resolve(ROOT, arg('out', 'data/eval/ide-ux/layout-baseline.json'));
const PHASE = arg('phase', 'phase2').toLowerCase();
const KEEP = args.includes('--keep');
const JSON_OUT = args.includes('--json');
const SHOTS = args.includes('--shots');
const SHOT_DIR = path.join(path.dirname(OUT), 'layout-shots');
const RESP_WIDTHS = [1440, 1024, 720, 520, 390];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const BROWSER_CANDIDATES = [
  process.env.CHROME_PATH,
  process.env.EDGE_PATH,
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
].filter(Boolean);

function findBrowser() {
  for (const p of BROWSER_CANDIDATES) if (existsSync(p)) return p;
  throw new Error('未找到 Edge/Chrome，可用 CHROME_PATH 指定');
}

function findBun() {
  const exe = process.platform === 'win32' ? 'bun.exe' : 'bun';
  const candidates = [
    process.env.BUN_PATH,
    process.versions.bun ? process.execPath : '',
    path.join(ROOT, 'runtime', 'bun', exe),
    process.platform === 'win32'
      ? path.join(process.env.APPDATA || '', 'npm', 'node_modules', 'bun', 'bin', 'bun.exe')
      : '',
    path.join(process.env.HOME || process.env.USERPROFILE || '', '.bun', 'bin', exe),
  ].filter(Boolean);
  for (const c of candidates) if (existsSync(c)) return { cmd: c, shell: false };
  return { cmd: 'bun', shell: process.platform === 'win32' };
}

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

/* 最小单页 PDF（Helvetica 文本），给 headless 测量 PDF 阅读器顶栏用。 */
function buildPdf(text) {
  const stream = 'BT /F1 20 Tf 72 780 Td (' + (text || 'IDE Layout Phase 0 PDF Fixture') + ') Tj ET';
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let out = '%PDF-1.4\n';
  const offsets = [0];
  objs.forEach((body, i) => {
    offsets.push(Buffer.byteLength(out, 'binary'));
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = Buffer.byteLength(out, 'binary');
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objs.length; i += 1) out += String(offsets[i]).padStart(10, '0') + ' 00000 n \n';
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'binary');
}

function killTree(pid) {
  if (!pid) return;
  if (process.platform === 'win32') {
    try { spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 8000, stdio: 'ignore' }); } catch { /* 忽略 */ }
  } else {
    try { process.kill(pid, 'SIGTERM'); } catch { /* 忽略 */ }
  }
}

/*
 * 预期预算：
 *   - phase0：当前基线（防止继续变差）；layers 精确匹配，height 为上限；
 *   - phase1 / phase2：设计方案里的阶段目标，未实施前运行会失败，供后续阶段当门禁。
 * 高度为 CSS 盒模型推算，Phase 0 首次实测后以此文件输出为准锁定上限。
 */
const EXPECTED = {
  file: {
    phase0: { surface: 'file', layers: 3, maxHeight: 112, maxTabRows: 1 },
    phase1: { surface: 'file', layers: 2, maxHeight: 90, maxTabRows: 1 },
    phase2: { surface: 'file', layers: 2, maxHeight: 90, maxTabRows: 1 },
  },
  md: {
    phase0: { surface: 'md', layers: 4, maxHeight: 150, maxTabRows: 1 },
    phase1: { surface: 'md', layers: 2, maxHeight: 90, maxTabRows: 1 },
    phase2: { surface: 'md', layers: 2, maxHeight: 90, maxTabRows: 1 },
  },
  browser: {
    phase0: { surface: 'browser', layers: 5, maxHeight: 195, maxTabRows: 2 },
    // 浏览器工具条独立一行（tabsbar 下方）：应用顶栏 + 标签栏 + 工具条共 3 层 ≤ 130px
    phase1: { surface: 'browser', layers: 3, maxHeight: 130, maxTabRows: 1 },
    phase2: { surface: 'browser', layers: 3, maxHeight: 130, maxTabRows: 1 },
  },
  pdf: {
    phase0: { surface: 'pdf', layers: 3, maxHeight: 140, maxTabRows: 1 },
    phase1: { surface: 'pdf', layers: 2, maxHeight: 90, maxTabRows: 1 },
    phase2: { surface: 'pdf', layers: 2, maxHeight: 90, maxTabRows: 1 },
  },
  diff: {
    phase0: { surface: 'diff', layers: 4, maxHeight: 170, maxTabRows: 1 },
    phase1: { surface: 'diff', layers: 2, maxHeight: 90, maxTabRows: 1 },
    phase2: { surface: 'diff', layers: 2, maxHeight: 90, maxTabRows: 1 },
  },
};
if (!EXPECTED.file[PHASE]) {
  console.error('未知阶段：' + PHASE + '（可选 phase0 / phase1 / phase2）');
  process.exit(2);
}

/* 在页面内执行的测量表达式；条带按主 chrome / 次级条带区分，隐藏祖先一律不算。 */
const MEASURE_EXPR = `(() => {
  const vis = (el) => {
    if (!el) return false;
    let n = el;
    while (n && n.nodeType === 1) {
      if (n.classList && n.classList.contains('hidden')) return false;
      const cs = getComputedStyle(n);
      if (cs.display === 'none' || cs.visibility === 'hidden') return false;
      n = n.parentElement;
    }
    const r = el.getBoundingClientRect();
    return r.width > 0.5 && r.height > 0.5;
  };
  const defs = [
    ['topbar', '#app-topbar', 1],
    ['tabsbar', '#ide-panel .ide-tabsbar', 1],
    ['browser-bar', '#ide-panel .ide-browser-bar', 1],
    ['crumbs', '#ide-panel .ide-crumbs', 1],
    ['review-bar', '.review-bar', 1],
    ['rd-bar', '.rd-bar', 1],
    ['rd-progress', '.rd-progress', 0],
    ['hunk-bar', '.hunk-bar', 0],
  ];
  const bars = [];
  for (const [name, sel, primary] of defs) {
    for (const el of document.querySelectorAll(sel)) {
      if (!vis(el)) continue;
      if (!el.classList.contains('ide-tabsbar') && el.closest && el.closest('.ide-tabsbar')) continue;
      const r = el.getBoundingClientRect();
      bars.push({
        name, sel, primary: !!primary,
        top: Math.round(r.top * 10) / 10, height: Math.round(r.height * 10) / 10,
        left: Math.round(r.left * 10) / 10, width: Math.round(r.width * 10) / 10,
      });
    }
  }
  bars.sort((a, b) => a.top - b.top || (b.primary - a.primary));
  const main = bars.filter((b) => b.primary);
  const panel = document.getElementById('ide-panel');
  const tabRows = [...document.querySelectorAll('#ide-panel .ide-tabsbar')].filter(vis).length;
  const tablists = [...document.querySelectorAll('#ide-panel [role="tablist"]')].filter(vis).length;
  const rdFail = document.querySelector('.rd-open-fail-title');
  const crumbs = document.getElementById('ide-crumbs'), mdCtx = document.getElementById('ide-md-ctx');
  const reviewBar = document.querySelector('.review-bar'), brCtx = document.getElementById('ide-browser-ctx'), rdBar = document.querySelector('.rd-bar');
  const tbEl = document.querySelector('.ide-pane.active .ide-tabsbar') || document.querySelector('#ide-panel .ide-tabsbar');
  const tbRect = tbEl ? tbEl.getBoundingClientRect() : null;
  const headerOverflow = !!(tbRect && [...tbEl.children].some((c) => {
    if (!vis(c) || c.classList.contains('ide-tabs')) return false;
    const r = c.getBoundingClientRect();
    return r.right > tbRect.right + 1 || r.left < tbRect.left - 1;
  }));
  const activeWrap = document.querySelector('.ide-pane.active .ide-editor-wrap');
  const box = (sel) => {
    const el = document.querySelector(sel);
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { top: Math.round(r.top * 10) / 10, left: Math.round(r.left * 10) / 10, w: Math.round(r.width * 10) / 10, h: Math.round(r.height * 10) / 10 };
  };
  return JSON.stringify({
    surface: panel ? (panel.getAttribute('data-surface') || '') : '',
    extras: {
      crumbsVisible: vis(crumbs),
      mdCtxVisible: vis(mdCtx),
      browserCtxInTabsbar: !!(vis(brCtx) && brCtx.parentElement && brCtx.parentElement.closest && brCtx.parentElement.closest('.ide-tabsbar')),
      browserCtxInBar: !!(vis(brCtx) && brCtx.parentElement && brCtx.parentElement.closest && brCtx.parentElement.closest('.ide-browser-bar')),
      legacyDomExists: !!document.querySelector('.ide-md-head, .ide-preview-tabsbar, .ide-preview-bar'),
      reviewBarInTabsbar: !!(reviewBar && reviewBar.parentElement && reviewBar.parentElement.closest && reviewBar.parentElement.closest('.ide-tabsbar')),
      rdBarInTabsbar: !!(rdBar && rdBar.parentElement && rdBar.parentElement.closest && rdBar.parentElement.closest('.ide-tabsbar')),
      legacyTabs: !!document.querySelector('.ide-tab-mdprev, #rd-ide-tab'),
      activeTabPath: (() => { const a = document.querySelector('.ide-pane.active .ide-tabs .ide-tab.active'); return a && a.dataset ? (a.dataset.path || '') : ''; })(),
    },
    layout: {
      main: box('#main'), panel: box('#ide-panel'), body: box('#ide-panel .ide-body'),
      ideMain: box('#ide-panel .ide-main'), editors: box('#ide-panel .ide-editors'),
      pane: box('#ide-panel .ide-pane.active'), side: box('#ide-sides'),
    },
    bars,
    layers: main.length,
    chromeHeight: Math.round(main.reduce((n, b) => n + b.height, 0) * 10) / 10,
    extraHeight: Math.round(bars.filter((b) => !b.primary).reduce((n, b) => n + b.height, 0) * 10) / 10,
    chromeBottom: main.length ? Math.round(Math.max(...main.map((b) => b.top + b.height)) * 10) / 10 : 0,
    tabRows,
    tablists,
    headerOverflow,
    readerError: rdFail ? (rdFail.parentElement ? rdFail.parentElement.textContent.trim().slice(0, 120) : 'open failed') : '',
    viewport: { w: window.innerWidth, h: window.innerHeight },
  });
})()`;

const PALETTE_EXPR = `(() => {
  const b = document.getElementById('ide-cmd');
  if (!b || b.classList.contains('hidden')) return JSON.stringify({ open: false });
  const r = b.getBoundingClientRect();
  const cs = getComputedStyle(b);
  const topbar = document.getElementById('app-topbar');
  const tr = topbar ? topbar.getBoundingClientRect() : null;
  const sides = document.getElementById('ide-sides');
  const sr = sides ? sides.getBoundingClientRect() : null;
  const main = document.getElementById('main');
  return JSON.stringify({
    open: true,
    centerDelta: Math.round((r.left + r.width / 2 - window.innerWidth / 2) * 10) / 10,
    position: cs.position,
    zIndex: cs.zIndex,
    rect: { left: Math.round(r.left * 10) / 10, top: Math.round(r.top * 10) / 10, width: Math.round(r.width * 10) / 10, height: Math.round(r.height * 10) / 10 },
    viewport: { w: window.innerWidth, h: window.innerHeight },
    topbarBottom: tr ? Math.round(tr.bottom) : null,
    sidesRight: sr ? Math.round(sr.right * 10) / 10 : null,
    chatFolded: !!(main && main.classList.contains('chat-folded')),
    listOverflowY: (() => { const l = document.getElementById('ide-cmd-list'); return l ? getComputedStyle(l).overflowY : null; })(),
  });
})()`;

/* 响应式 / 可访问性快照：对当前激活表面在指定视口宽度下采集 */
const RESP_EXPR = `(() => {
  const vis = (el) => {
    if (!el) return false;
    let n = el;
    while (n && n.nodeType === 1) {
      if (n.classList && n.classList.contains('hidden')) return false;
      const cs = getComputedStyle(n);
      if (cs.display === 'none' || cs.visibility === 'hidden') return false;
      n = n.parentElement;
    }
    const r = el.getBoundingClientRect();
    return r.width > 0.5 && r.height > 0.5;
  };
  const tb = document.querySelector('.ide-pane.active .ide-tabsbar') || document.querySelector('#ide-panel .ide-tabsbar');
  const tbRect = tb ? tb.getBoundingClientRect() : null;
  const overflowItems = [];
  if (tbRect && tb) {
    [...tb.children].forEach((c) => {
      if (!vis(c) || c.classList.contains('ide-tabs')) return;
      const r = c.getBoundingClientRect();
      if (r.right > tbRect.right + 1 || r.left < tbRect.left - 1) {
        overflowItems.push({ id: c.id || c.className, left: Math.round(r.left), right: Math.round(r.right), w: Math.round(r.width),
          tbLeft: Math.round(tbRect.left), tbRight: Math.round(tbRect.right),
          kids: [...c.children].filter(vis).map((x) => (x.id || x.className) + ':' + Math.round(x.getBoundingClientRect().width)) });
      }
    });
  }
  const headerOverflow = overflowItems.length > 0;
  const doc = document.documentElement;
  const main = document.getElementById('main');
  const docOverflowX = doc.scrollWidth > window.innerWidth + 1 || document.body.scrollWidth > window.innerWidth + 1;
  const mainOverflowX = !!(main && main.scrollWidth > main.clientWidth + 1);
  const controls = tb ? [...tb.querySelectorAll('button, input, select, [role="button"], [role="tab"], [role="option"]')].filter(vis) : [];
  const a11y = { count: controls.length, unnamed: 0, small: [] };
  controls.forEach((el) => {
    const name = String(el.getAttribute('aria-label') || el.getAttribute('title') || el.textContent || el.getAttribute('placeholder') || '').trim();
    if (!name) a11y.unnamed += 1;
    const r = el.getBoundingClientRect();
    if (r.width < 23.5 || r.height < 23.5) {
      a11y.small.push({ id: el.id || el.className || el.tagName, w: Math.round(r.width), h: Math.round(r.height) });
    }
  });
  const panel = document.getElementById('ide-panel');
  const pane = document.querySelector('.ide-pane.active');
  return JSON.stringify({
    width: window.innerWidth,
    height: window.innerHeight,
    surface: panel ? (panel.getAttribute('data-surface') || '') : '',
    headerOverflow, overflowItems, docOverflowX, mainOverflowX,
    paneWidth: pane ? Math.round(pane.getBoundingClientRect().width) : 0,
    tbWidth: tbRect ? Math.round(tbRect.width) : 0,
    tabsbarHeight: tbRect ? Math.round(tbRect.height * 10) / 10 : 0,
    tabRows: [...document.querySelectorAll('#ide-panel .ide-tabsbar')].filter(vis).length,
    tablists: [...document.querySelectorAll('#ide-panel [role="tablist"]')].filter(vis).length,
    a11y,
  });
})()`;

async function main() {
  const tmp = mkdtempSync(path.join(tmpdir(), 'gm-ide-layout-'));
  const dataDir = path.join(tmp, 'data');
  const sandbox = path.join(tmp, 'sandbox');
  const profile = path.join(tmp, 'edge-profile');
  mkdirSync(path.join(dataDir, 'sessions'), { recursive: true });
  mkdirSync(path.join(dataDir, 'session_store'), { recursive: true });
  mkdirSync(sandbox, { recursive: true });

  writeFileSync(path.join(sandbox, 'code.js'), '// layout fixture\nfunction layoutSample() {\n  return 42;\n}\n', 'utf8');
  writeFileSync(path.join(sandbox, 'note.md'), ['# Layout Fixture', '', 'Phase 0 markdown preview.', '', '## Section', '', '- one', '- two', ''].join('\n'), 'utf8');
  writeFileSync(path.join(sandbox, 'page.html'), '<!doctype html><html><head><meta charset="utf-8"><title>Layout Fixture</title></head><body><h1>Layout Fixture</h1></body></html>\n', 'utf8');
  writeFileSync(path.join(sandbox, 'paper.pdf'), buildPdf());
  writeFileSync(path.join(sandbox, 'paper2.pdf'), buildPdf('IDE Layout Phase 4B2b Second PDF'));

  const now = Date.now() / 1000;
  writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({
    ui_mode: 'ide',
    chat_api_key: 'test-key', chat_url: 'http://127.0.0.1:9', chat_model: 'test-model', chat_kind: 'openai',
    lsp_enabled: false, search_enabled: false, chat_fallback: [], chat_presets: {},
    reminders_enabled: false, reminder_system_enabled: false, backup_auto_enabled: false,
  }, null, 2), 'utf8');
  writeFileSync(path.join(dataDir, 'user_profile.json'), JSON.stringify({ rules: [] }), 'utf8');
  writeFileSync(path.join(dataDir, 'sessions', 'index.json'), JSON.stringify({
    current: 's_layout', order: ['s_layout'], deleted: [], saved_at: now,
  }), 'utf8');
  writeFileSync(path.join(dataDir, 'session_store', 's_layout.json'), JSON.stringify({
    saved_at: now, rev: 1,
    session: {
      id: 's_layout', title: '布局基线', updated_at: now,
      sandbox: sandbox.replace(/\\/g, '/'),
      messages: [{ role: 'user', content: '布局基线夹具', ts: now - 1 }],
      use_memory: false, use_profile: false, scene: 'general', agent_enabled: false,
    },
  }), 'utf8');

  let server = null;
  let browserProc = null;
  let ws = null;
  const errors = [];
  const result = {
    base: 'headless Edge/Chrome + 临时 TS 服务 + 隔离沙箱',
    generated_at: new Date().toISOString(),
    phase: PHASE,
    viewport: { width: 1440, height: 900 },
    fixtures: { code: 'code.js', markdown: 'note.md', html: 'page.html', pdf: 'paper.pdf' },
    surfaces: {},
    responsive: {},
    screenshots: [],
    palette: {},
    consoleErrors: [],
    checks: {},
  };

  try {
    const bun = findBun();
    server = spawn(bun.cmd, ['apps/server/src/index.ts'], {
      cwd: path.join(ROOT, 'ts'),
      env: { ...process.env, GM_PORT: '0', GM_TOKEN: 'ide-layout-budget', GM_DATA_DIR: dataDir },
      shell: bun.shell,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let serverLog = '';
    const port = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('服务启动超时\n' + serverLog)), 60000);
      server.stdout.on('data', (d) => {
        serverLog += d.toString();
        const m = /serving (\d+)/.exec(serverLog);
        if (m) { clearTimeout(timer); resolve(Number(m[1])); }
      });
      server.stderr.on('data', (d) => { serverLog += d.toString(); });
      server.on('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`服务提前退出（${code}）\n${serverLog}`));
      });
    });

    const browser = findBrowser();
    const edgePort = await new Promise((resolve, reject) => {
      const s = createNetServer();
      s.once('error', reject);
      s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
    });
    browserProc = spawn(browser, [
      '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
      '--disable-extensions', '--hide-scrollbars', `--window-size=1440,900`,
      `--user-data-dir=${profile}`, `--remote-debugging-port=${edgePort}`, 'about:blank',
    ], { stdio: 'ignore' });

    let target = null;
    for (let i = 0; i < 80; i += 1) {
      await sleep(250);
      try {
        const list = await (await fetch(`http://127.0.0.1:${edgePort}/json/list`)).json();
        target = list.find((t) => t.type === 'page');
        if (target) break;
      } catch { /* 浏览器还没起来 */ }
    }
    if (!target) throw new Error('未连接到浏览器调试目标');

    ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((res, rej) => {
      ws.addEventListener('open', res);
      ws.addEventListener('error', () => rej(new Error('WebSocket 连接失败')));
    });
    const cdp = new CDP(ws);
    cdp.on((msg) => {
      if (msg.method === 'Runtime.exceptionThrown') {
        errors.push(String(msg.params.exceptionDetails.exception?.description || msg.params.exceptionDetails.text));
      } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
        errors.push('console: ' + msg.params.args.map((a) => a.value || a.description || '').join(' '));
      }
    });
    await cdp.send('Runtime.enable');
    await cdp.send('Page.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1440, height: 900, deviceScaleFactor: 1, mobile: false,
    });
    await cdp.send('Page.navigate', { url: `http://127.0.0.1:${port}/?mode=ide` });
    await sleep(600);

    const evalJs = async (expression) => {
      const r = await cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (r.exceptionDetails) {
        throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text || 'evaluate 失败');
      }
      return r.result?.value;
    };
    const waitFor = async (expr, timeoutMs = 45000, interval = 200) => {
      const end = Date.now() + timeoutMs;
      let last = null;
      while (Date.now() < end) {
        try { last = await evalJs(expr); } catch { last = null; }
        if (last) return last;
        await sleep(interval);
      }
      throw new Error('等待超时: ' + expr.slice(0, 140));
    };
    const setViewport = async (w, h) => {
      await cdp.send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: false });
      await sleep(220);
    };
    const setTheme = async (mode) => evalJs(`(() => {
      const r = document.documentElement;
      r.setAttribute('data-theme', ${JSON.stringify(mode)});
      r.setAttribute('data-theme-mode', ${JSON.stringify(mode)});
      r.setAttribute('data-theme-choice', ${JSON.stringify(mode)});
      return true;
    })()`);
    const capturePair = async (label, w) => {
      if (!SHOTS) return;
      mkdirSync(SHOT_DIR, { recursive: true });
      for (const theme of ['light', 'dark']) {
        await setTheme(theme);
        await evalJs(`(() => { const g = document.getElementById('gm-error-guard'); if (g) g.style.display = 'none'; return true; })()`);
        await sleep(100);
        const shot = await cdp.send('Page.captureScreenshot', { format: 'png', fromSurface: true });
        const rel = path.relative(ROOT, path.join(SHOT_DIR, `${label}-${w}-${theme}.png`)).replace(/\\/g, '/');
        writeFileSync(path.join(ROOT, rel), Buffer.from(shot.data, 'base64'));
        result.screenshots.push(rel);
      }
      await setTheme('light');
      await sleep(60);
    };
    const measure = async (label, expectSurface) => {
      await waitFor(`document.getElementById('ide-panel') && document.getElementById('ide-panel').getAttribute('data-surface') === ${JSON.stringify(expectSurface)}`, 8000).catch(() => {});
      await sleep(120);
      const raw = await evalJs(MEASURE_EXPR);
      const data = JSON.parse(raw);
      data.at = new Date().toISOString();
      result.surfaces[label] = data;
      /* Phase 3：响应式 + header 可访问性矩阵（1440 / 1024 / 720 / 520 / 390） */
      result.responsive[label] = {};
      for (const w of RESP_WIDTHS) {
        const h = w === 1440 ? 900 : (w === 1024 ? 768 : (w === 390 ? 844 : 720));
        await setViewport(w, h);
        const snap = JSON.parse(await evalJs(RESP_EXPR));
        if (!snap.surface) snap.surface = data.surface;
        result.responsive[label][String(w)] = snap;
        if (SHOTS && (w === 1440 || w === 1024 || w === 390)) await capturePair(label, w);
      }
      await setViewport(1440, 900);
      await setTheme('light');
      return data;
    };

    await waitFor(`document.readyState === 'complete' && typeof state !== 'undefined' && state.uiMode === 'ide'
      && !!document.querySelector('#ide-panel:not(.hidden)') && typeof openIdeFile === 'function'
      && typeof ideShowView === 'function' && typeof ideSyncSurface === 'function'
      && typeof ideMdToggle === 'function' && typeof idePaletteOpen === 'function'
      && typeof state.ideMonaco !== 'undefined' && !!state.ideMonaco`, 60000);

    // 首次进入的全新数据目录会弹出引导卡（占位在编辑区上方）；先关掉，基线按常规工作界面测量
    result.guideDismissed = await evalJs(`(() => {
      const g = document.getElementById('ide-guide');
      const shown = !!g && !g.classList.contains('hidden');
      if (shown && typeof ideGuideDismiss === 'function') ideGuideDismiss();
      return { shown, hidden: !g || g.classList.contains('hidden') };
    })()`);
    await sleep(200);

    /* 1) 代码文件 */
    await evalJs(`(async () => {
      await openIdeFile('code.js');
      for (let i = 0; i < 120; i++) { if (state.ideOpen === 'code.js' && state.ideModels['code.js']) break; await new Promise((r) => setTimeout(r, 50)); }
      return true;
    })()`);
    await sleep(250);
    await measure('file', 'file');

    /* 2) Markdown 预览 */
    await evalJs(`(async () => {
      if (!state.ideTabList.includes('note.md')) await openIdeFile('note.md');
      else ideActivate('note.md');
      for (let i = 0; i < 120; i++) { if (state.ideOpen === 'note.md' && state.ideModels['note.md']) break; await new Promise((r) => setTimeout(r, 50)); }
      await ideMdToggle(true);
      for (let i = 0; i < 120; i++) { const b = document.getElementById('ide-md'); if (b && !b.classList.contains('hidden')) break; await new Promise((r) => setTimeout(r, 50)); }
      await new Promise((r) => setTimeout(r, 350));
      return true;
    })()`);
    await measure('md', 'md');

    /* 2b) Markdown 跨组预览：拆分到另一分组打开预览，并随源码编辑实时刷新（并排按钮已移除） */
    result.mdCrossGroup = await evalJs(`(async () => {
      const wait = async (fn, ms) => { for (let i = 0; i < (ms || 2500); i += 40) { if (fn()) return true; await new Promise((r) => setTimeout(r, 40)); } return false; };
      const noSplitBtn = !document.getElementById('ide-md-split');
      const more = document.querySelector('.ide-pane.active .ide-group-more');
      if (more) more.click();
      await new Promise((r) => setTimeout(r, 80));
      const item = Array.from(document.querySelectorAll('#ide-ctxmenu .ide-ctx-item')).find((b) => b.textContent.includes('在另一分栏打开预览'));
      if (item) item.click();
      const sideOpened = await wait(() => ideLayoutLeafIds().length === 2 && !!ideGroupsInit().right
        && ideGroupsInit().right.md && ideGroupsInit().right.mdRel === 'note.md');
      const rightBox = document.getElementById('ide-md-right');
      const rightPreview = await wait(() => !!(rightBox && !rightBox.classList.contains('hidden') && rightBox.querySelector('.ide-md-body h1')));
      // 左组回到源码视图，右组保留预览；在左组编辑器中修改内容，右组预览应实时刷新
      ideSetActiveGroup('left');
      await ideMdToggleForGroup('left', false);
      for (let i = 0; i < 80; i++) { if (state.ideModels['note.md']) break; await new Promise((r) => setTimeout(r, 25)); }
      const model = state.ideModels['note.md'];
      const orig = model ? model.getValue() : '';
      const marker = 'LIVE_CROSS_GROUP_MARKER';
      let liveUpdated = false;
      if (model) {
        model.setValue(orig + '\\n\\n' + marker + '\\n');
        const rightBody = rightBox ? rightBox.querySelector('.ide-md-body') : null;
        liveUpdated = await wait(() => !!(rightBody && (rightBody.textContent || '').includes(marker)), 3000);
        model.setValue(orig);
        state.ideDirtyMap['note.md'] = false;
      }
      await ideLayoutApplyPreset('single');
      await new Promise((r) => setTimeout(r, 180));
      ideSetActiveGroup('left');
      const singleAfter = ideLayoutLeafIds().length === 1;
      return { noSplitBtn, sideOpened, rightPreview, liveUpdated, singleAfter };
    })()`);
    /* 2c) Markdown 上下文动作：VS Code 风格图标按钮（Alt+点击当前分组打开预览 / 预览态切回源码）与导出菜单 */
    result.mdActions = await evalJs(`(async () => {
      const wait = async (fn, ms) => { for (let i = 0; i < (ms || 1500); i += 40) { if (fn()) return true; await new Promise((r) => setTimeout(r, 40)); } return false; };
      const box = document.getElementById('ide-md');
      const btn = document.getElementById('ide-md-btn');
      const use = btn ? btn.querySelector('use') : null;
      const icon = () => use ? (use.getAttribute('href') || '') : '';
      const segRemoved = !document.getElementById('ide-md-edit') && !document.getElementById('ide-md-view') && !document.querySelector('#ide-md-ctx .ide-seg');
      const sourceIcon = !!(btn && !btn.classList.contains('hidden') && icon() === '#i-open-preview' && /在侧边打开预览/.test(btn.title || ''));
      if (btn) btn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, altKey: true }));
      const viewFull = await wait(() => { const w = document.querySelector('.ide-pane.active .ide-editor-wrap'); return w && w.classList.contains('md-full') && !box.classList.contains('hidden'); });
      const previewIcon = !!(btn && icon() === '#i-file-code' && /打开源文件/.test(btn.title || ''));
      if (btn) btn.click();
      const editHidden = await wait(() => box.classList.contains('hidden') && state.ideOpen === 'note.md');
      const ctxStill = !document.getElementById('ide-md-ctx').classList.contains('hidden');
      const sourceIconBack = !!(btn && icon() === '#i-open-preview');
      if (btn) btn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, altKey: true }));
      const viewBack = await wait(() => !box.classList.contains('hidden'));
      let menuOpened = false, menuClosed = false;
      const expBtn = document.getElementById('ide-md-export-btn'), expMenu = document.getElementById('ide-md-export-menu');
      if (expBtn && expMenu) {
        expBtn.click();
        await new Promise((r) => setTimeout(r, 60));
        menuOpened = !expMenu.classList.contains('hidden') && expBtn.getAttribute('aria-expanded') === 'true';
        document.body.click();
        await new Promise((r) => setTimeout(r, 60));
        menuClosed = expMenu.classList.contains('hidden');
      }
      return { segRemoved, sourceIcon, viewFull, previewIcon, editHidden, ctxStill, sourceIconBack, viewBack, menuOpened, menuClosed };
    })()`);
    await evalJs(`(async () => { await ideMdToggle(false); await new Promise((r) => setTimeout(r, 200)); return true; })()`);

    /* 3) 内置浏览器（页面条带；headless 无 Electron 桥，仅呈现 chrome 外壳） */
    await evalJs(`(() => { ideShowView('preview'); return true; })()`);
    await sleep(250);
    result.surfaces.browser_simulated = true;
    await measure('browser', 'browser');
    result.browserPagesMenu = await evalJs(`(async () => {
      const btn = document.getElementById('ide-preview-pages-btn');
      const menu = document.getElementById('ide-preview-pages-menu');
      if (!btn || !menu) return { exists: false };
      btn.click();
      await new Promise((r) => setTimeout(r, 60));
      const opened = !menu.classList.contains('hidden') && btn.getAttribute('aria-expanded') === 'true';
      const cnt = !!(document.querySelector('#ide-preview-pages-menu #ide-preview-newtab') && document.querySelector('#ide-preview-pages-menu #ide-preview-tabs'));
      document.body.click();
      await new Promise((r) => setTimeout(r, 60));
      const closed = menu.classList.contains('hidden');
      return { exists: true, opened, closed, hasNewtab: cnt };
    })()`);
    await evalJs(`(() => { ideShowView('editor'); return true; })()`);
    await sleep(150);

    /* 4) Diff 审阅（无 AI 快照，仅审阅 chrome 外壳） */
    await evalJs(`(() => { ideShowView('diff'); return true; })()`);
    await sleep(250);
    result.surfaces.diff_simulated = true;
    await measure('diff', 'diff');
    result.reviewMore = await evalJs(`(async () => {
      const btn = document.getElementById('ide-review-more-btn'), bar = document.querySelector('.review-bar'), extra = document.getElementById('ide-review-extra');
      if (!btn || !bar || !extra) return { exists: false };
      btn.click();
      await new Promise((r) => setTimeout(r, 60));
      const opened = bar.classList.contains('more-open') && getComputedStyle(extra).display !== 'none' && btn.getAttribute('aria-expanded') === 'true';
      document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 60));
      const closed = !bar.classList.contains('more-open') && getComputedStyle(extra).display === 'none' && btn.getAttribute('aria-expanded') === 'false';
      return { exists: true, opened, closed };
    })()`);
    await evalJs(`(() => { ideShowView('editor'); return true; })()`);
    await sleep(150);

    /* 5) PDF 阅读器 */
    await evalJs(`(async () => {
      await openIdeFile('code.js');
      await new Promise((r) => setTimeout(r, 150));
      await openIdeFile('paper.pdf');
      for (let i = 0; i < 200; i++) {
        const root = document.getElementById('rd-root');
        if (root && !root.classList.contains('hidden') && root.classList.contains('rd-in-editor')) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      await new Promise((r) => setTimeout(r, 500));
      return true;
    })()`);
    await measure('pdf', 'pdf');

    /* 5b) Phase 4B：Markdown / Review 按分组实例化（左右各自 DOM，不跨组搬运单例节点） */
    result.perGroup = await evalJs(`(async () => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const wait = async (fn, ms) => { for (let i = 0; i < (ms || 5000); i += 50) { if (fn()) return true; await sleep(50); } return false; };
      try { if (window.Reader && Reader.isOpen && Reader.isOpen()) Reader.close(); } catch (e) { /* 忽略 */ }
      await openIdeFile('note.md');
      await wait(() => state.ideOpen === 'note.md' && state.ideModels['note.md'], 5000);
      await ideMdToggle(true);
      await wait(() => { const b = document.getElementById('ide-md'); return b && !b.classList.contains('hidden') && !!b.querySelector('h1'); }, 5000);
      ideSplitToggle(true);
      await sleep(250);
      ideSetActiveGroup('right');
      await ideMdOpenTab('right', 'note.md');
      await wait(() => { const r = document.getElementById('ide-md-right'); return r && !r.classList.contains('hidden') && !!r.querySelector('h1'); }, 5000);
      const leftWrap = ideGroupWrap('left'), rightWrap = ideGroupWrap('right');
      const lmd = leftWrap.querySelector('.ide-md:not(.hidden)');
      const rmd = rightWrap.querySelector('.ide-md:not(.hidden)');
      const mdPerGroup = !!(lmd && rmd && lmd !== rmd && lmd.parentElement === leftWrap && rmd.parentElement === rightWrap
        && !!lmd.querySelector('.ide-md-body h1') && !!rmd.querySelector('.ide-md-body h1'));
      ideSetActiveGroup('left'); ideShowView('diff');
      ideSetActiveGroup('right'); ideShowView('diff');
      await sleep(220);
      const ld = leftWrap.querySelector('.ide-diff:not(.hidden)');
      const rd = rightWrap.querySelector('.ide-diff:not(.hidden)');
      const lbar = leftWrap.parentElement.querySelector('.ide-tabsbar .review-bar');
      const rbar = rightWrap.parentElement.querySelector('.ide-tabsbar .review-bar');
      rcSetGroup('right');
      const rtitle = rcEl('ide-review-title');
      rcSetGroup('left');
      const ltitle = rcEl('ide-review-title');
      const lPane = leftWrap.parentElement, rPane = rightWrap.parentElement;
      const reviewPerGroup = !!(ld && rd && ld !== rd && lbar && rbar && lbar !== rbar
        && rtitle && ltitle && rtitle !== ltitle
        && rPane.contains(rtitle) && lPane.contains(ltitle)
        && !lPane.contains(rtitle) && !rPane.contains(ltitle));
      ideSetActiveGroup('right'); ideShowView('editor'); ideMdToggle(false);
      ideSetActiveGroup('left'); ideShowView('editor'); ideMdToggle(false); ideMdDiscard('left'); ideMdDiscard('right');
      ideSplitToggle(false); await sleep(200);
      return { mdPerGroup, reviewPerGroup };
    })()`);
    await sleep(200);

    /* 5c) Phase 4B2b：PDF 阅读器按分组实例（左右各自独立 Reader，可同时显示不同文档） */
    result.pdfPerGroup = await evalJs(`(async () => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const wait = async (fn, ms) => { for (let i = 0; i < (ms || 9000); i += 60) { if (fn()) return true; await sleep(60); } return false; };
      try { if (window.Reader && Reader.closeAll) Reader.closeAll(); } catch (e) { /* 忽略 */ }
      await openIdeFile('paper.pdf');
      await wait(() => { const r = document.getElementById('rd-root'); const l = r && r.querySelector('.rd-loading'); return r && !r.classList.contains('hidden') && r.classList.contains('rd-in-editor') && l && l.classList.contains('hidden'); }, 10000);
      ideSplitToggle(true);
      await wait(() => { const r = document.getElementById('rd-root-right'); const l = r && r.querySelector('.rd-loading'); return r && !r.classList.contains('hidden') && l && l.classList.contains('hidden'); }, 10000);
      ideSetActiveGroup('right');
      await openIdeFile('paper2.pdf');
      await wait(() => window.Reader.current('right') === 'paper2.pdf'
        && (() => { const r = document.getElementById('rd-root-right'); const l = r && r.querySelector('.rd-loading'); return l && l.classList.contains('hidden'); })(), 10000);
      await sleep(350);
      const lRoot = document.getElementById('rd-root'), rRoot = document.getElementById('rd-root-right');
      const lWrap = ideGroupWrap('left'), rWrap = ideGroupWrap('right');
      const barL = document.querySelector('.rd-bar[data-rd-gid="left"]'), barR = document.querySelector('.rd-bar[data-rd-gid="right"]');
      const nameOf = (bar) => { const el = bar && bar.querySelector('.rd-name'); return el ? el.textContent : ''; };
      const pdfPerGroup = !!(lRoot && rRoot && lRoot !== rRoot
        && !lRoot.classList.contains('hidden') && !rRoot.classList.contains('hidden')
        && lRoot.parentElement === lWrap && rRoot.parentElement === rWrap
        && window.Reader.current('left') === 'paper.pdf' && window.Reader.current('right') === 'paper2.pdf'
        && nameOf(barL) === 'paper.pdf' && nameOf(barR) === 'paper2.pdf'
        && barL && barR && barL !== barR && barL.classList.contains('in-tabsbar') && barR.classList.contains('in-tabsbar')
        && lWrap.parentElement.contains(barL) && rWrap.parentElement.contains(barR)
        && !lWrap.parentElement.contains(barR) && !rWrap.parentElement.contains(barL)
        && lRoot.querySelectorAll('.rd-page').length > 0 && rRoot.querySelectorAll('.rd-page').length > 0);
      try { if (window.Reader && Reader.closeAll) window.Reader.closeAll(); } catch (e) { /* 忽略 */ }
      await sleep(150);
      ideSetActiveGroup('left');
      if (state.ideSplit) { ideSplitToggle(false); await sleep(200); }
      ['paper.pdf', 'paper2.pdf'].forEach((rel) => {
        state.ideDirtyMap[rel] = false;
        try { if ((state.ideTabList || []).includes(rel)) ideCloseTabForce(rel); } catch (e) { /* 忽略 */ }
      });
      await openIdeFile('code.js');
      await sleep(150);
      return { pdfPerGroup };
    })()`);
    await sleep(200);

    /* 5d) Phase 4C：通用 Grid 编辑组（组头拆分按钮 / 多组拆分 / 预设布局 / 最大化 / 锁定 / 快照） */
    result.gridLayout = await evalJs(`(async () => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const wait = async (fn, ms) => { for (let i = 0; i < (ms || 7000); i += 50) { if (fn()) return true; await sleep(50); } return false; };
      const visiblePanes = () => Array.from(document.querySelectorAll('#ide-editors .ide-pane')).filter((p) => !p.closest('.hidden'));
      const paneOf = (gid) => document.querySelector('.ide-pane[data-pane="' + gid + '"]');
      try { if (window.Reader && Reader.closeAll) Reader.closeAll(); } catch (e) { /* 忽略 */ }
      try { await ideLayoutApplyPreset('single'); } catch (e) { /* 忽略 */ }
      await sleep(220);
      await openIdeFile('code.js');
      await wait(() => state.ideOpen === 'code.js' && state.ideModels['code.js'], 5000);
      const leftPane = paneOf('left');
      const splitBtn = leftPane && leftPane.querySelector('.ide-group-actions .ide-group-split');
      const moreBtn = leftPane && leftPane.querySelector('.ide-group-actions .ide-group-more');
      const headersOk = !!(splitBtn && moreBtn && splitBtn.getAttribute('aria-label') && moreBtn.getAttribute('aria-label'));
      if (splitBtn) splitBtn.click();
      const split2 = await wait(() => ideLayoutLeafIds().length === 2 && !!paneOf('right') && !paneOf('right').classList.contains('hidden')
        && ideGroup('right').open === 'code.js' && state.ideActiveGroup === 'right', 5000);
      const bothHeaders = ['left', 'right'].every((gid) => {
        const p = paneOf(gid);
        return !!(p && p.querySelector('.ide-group-actions .ide-group-split') && p.querySelector('.ide-group-actions .ide-group-more'));
      });
      const rightSplit = paneOf('right') && paneOf('right').querySelector('.ide-group-split');
      let splitDownOk = false;
      if (rightSplit) {
        rightSplit.dispatchEvent(new MouseEvent('click', { bubbles: true, altKey: true }));
        splitDownOk = await wait(() => ideLayoutLeafIds().length === 3 && ideLayoutLeafIds().includes('g3')
          && state.ideActiveGroup === 'g3' && !!paneOf('g3') && !paneOf('g3').classList.contains('hidden')
          && ideGroup('g3').open === 'code.js', 5000);
      }
      const tree3 = ideLayoutTree();
      const colOk = !!(splitDownOk && tree3 && tree3.type === 'branch' && tree3.dir === 'row'
        && tree3.children.some((c) => c.type === 'branch' && c.dir === 'col'));
      await openIdeFile('note.md');
      await wait(() => state.ideOpen === 'note.md' && state.ideModels['note.md'], 5000);
      // 组菜单：⋯ → 布局 2×2
      const activePane = paneOf(state.ideActiveGroup);
      const moreA = activePane && activePane.querySelector('.ide-group-more');
      let menuLabels = [];
      let menuOk = false;
      if (moreA) {
        moreA.click();
        await sleep(80);
        const menu = document.getElementById('ide-ctxmenu');
        menuLabels = Array.from((menu && menu.querySelectorAll('.ide-ctx-item .ide-ctx-label')) || []).map((e) => e.textContent.trim());
        menuOk = !!(menu && !menu.classList.contains('hidden') && menuLabels.includes('向右拆分编辑器')
          && menuLabels.includes('向下拆分编辑器') && menuLabels.includes('最大化分组')
          && menuLabels.includes('锁定分组') && menuLabels.includes('布局：2×2 网格')
          && menuLabels.includes('关闭 Markdown 预览'));
        const item = Array.from((menu && menu.querySelectorAll('.ide-ctx-item')) || []).find((b) => b.textContent.includes('布局：2×2 网格'));
        if (item) item.click();
      }
      const gridOk = await wait(() => {
        const ids = ideLayoutLeafIds();
        const t = ideLayoutTree();
        const vis = visiblePanes();
        return ids.length === 4 && vis.length === 4 && t && t.type === 'branch' && t.dir === 'row'
          && t.children.length === 2 && t.children.every((c) => c.type === 'branch' && c.dir === 'col' && c.children.length === 2);
      }, 5000);
      const allHeaders = ideLayoutLeafIds().every((gid) => {
        const p = paneOf(gid);
        return !!(p && p.querySelector('.ide-group-actions .ide-group-split') && p.querySelector('.ide-group-actions .ide-group-more'));
      });
      // 最大化 / 还原
      const gMax = state.ideActiveGroup;
      const tabsBeforeMax = Object.fromEntries(ideLayoutLeafIds().map((g) => [g, (ideGroup(g).tabs || []).slice()]));
      ideLayoutToggleMaximize(gMax);
      await sleep(150);
      const maxPanels = visiblePanes();
      const maxOk = maxPanels.length === 1 && maxPanels[0].dataset.pane === gMax;
      ideLayoutToggleMaximize(gMax);
      await sleep(150);
      const restoreOk = visiblePanes().length === 4;
      // 锁定分组：新打开文件应落到其它分组
      const lockG = state.ideActiveGroup;
      const lockTabsBefore = (ideGroup(lockG).tabs || []).slice();
      ideLayoutToggleLock(lockG);
      await openIdeFile('code.js');
      await sleep(250);
      const lockOk = state.ideActiveGroup !== lockG && ideGroup(lockG).locked === true
        && JSON.stringify(ideGroup(lockG).tabs || []) === JSON.stringify(lockTabsBefore);
      ideLayoutToggleLock(lockG);
      // 快照：layout 树与 groups 键都进快照，旧 split 字段保留
      const ws = GMIDE.workspace.capture();
      const snapOk = !!(ws.layout && ws.groups && Object.keys(ws.groups).length >= 4 && ws.split.on === true
        && ws.layout.type === 'branch' && ws.layout.children.length === 2);
      // 清理回单组
      try { await ideLayoutApplyPreset('single'); } catch (e) { /* 忽略 */ }
      await sleep(220);
      await openIdeFile('code.js');
      await sleep(150);
      return {
        headersOk, split2, bothHeaders, splitDownOk, colOk, menuOk, menuLabels, gridOk, allHeaders,
        maxOk, restoreOk, lockOk, snapOk, singleOverflowUi: !document.getElementById('ide-md-more-btn'),
        finalLeaves: ideLayoutLeafIds().length,
      };
    })()`);
    await sleep(200);

    /* 6) 命令面板居中：对话列展开 / 折叠 / 改宽 / 分屏 */
    await evalJs(`(async () => {
      try { if (window.Reader && Reader.isOpen && Reader.isOpen()) Reader.close(); } catch (e) { /* 忽略 */ }
      await openIdeFile('code.js');
      await new Promise((r) => setTimeout(r, 250));
      return true;
    })()`);

    /* 6b) 面包屑默认隐藏 + 开关可显示（仅 file 表面） */
    result.crumbsToggle = await evalJs(`(async () => {
      if (typeof ideSetCrumbs !== 'function') return { exists: false };
      const box = document.getElementById('ide-crumbs');
      const vis = () => !!(box && !box.classList.contains('hidden') && getComputedStyle(box).display !== 'none');
      const before = vis();
      ideSetCrumbs(true, false);
      await new Promise((r) => setTimeout(r, 80));
      const on = vis();
      const h = box ? Math.round(box.getBoundingClientRect().height) : 0;
      ideSetCrumbs(false, false);
      await new Promise((r) => setTimeout(r, 80));
      const off = !vis();
      return { exists: true, before, on, off, height: h };
    })()`);

    const paletteState = async (name, setup) => {
      await evalJs(`(() => { try { idePaletteClose(false); } catch (e) {} ${setup} return true; })()`);
      await sleep(180);
      await evalJs(`(() => { idePaletteOpen('cmd'); return true; })()`);
      await waitFor(`!document.getElementById('ide-cmd').classList.contains('hidden')`, 5000);
      await sleep(150);
      const data = JSON.parse(await evalJs(PALETTE_EXPR));
      data.scenario = name;
      result.palette[name] = data;
      await evalJs(`(() => { try { idePaletteClose(false); } catch (e) {} return true; })()`);
      return data;
    };

    await paletteState('chat_open', '');
    await paletteState('chat_folded', `const f = document.getElementById('ide-chat-fold'); if (f) f.click();`);
    await evalJs(`(() => { const f = document.getElementById('ide-chat-fold'); if (f) f.click(); return true; })()`);
    await sleep(200);
    await paletteState('chat_wide', `document.documentElement.style.setProperty('--ide-chat-w', '420px');`);
    await evalJs(`(() => { document.documentElement.style.removeProperty('--ide-chat-w'); return true; })()`);
    await sleep(150);
    await paletteState('split', `try { ideSplitToggle(true); } catch (e) {}`);
    await evalJs(`(() => { try { if (state.ideSplit) ideSplitToggle(false); } catch (e) {} return true; })()`);
    await sleep(200);

    /* ---------- 断言 ---------- */
    const checks = {};
    for (const [name, exp] of Object.entries(EXPECTED)) {
      const b = EXPECTED[name][PHASE];
      const m = result.surfaces[name];
      checks[name + '_measured'] = !!m;
      checks[name + '_surface'] = !!m && m.surface === b.surface;
      checks[name + '_layers'] = !!m && m.layers === b.layers;
      checks[name + '_height'] = !!m && m.chromeHeight <= b.maxHeight;
      checks[name + '_tab_rows'] = !!m && m.tabRows <= b.maxTabRows;
    }
    checks.pdf_no_reader_error = !(result.surfaces.pdf && result.surfaces.pdf.readerError);
    checks.crumbs_default_hidden = !!(result.crumbsToggle && result.crumbsToggle.exists && result.crumbsToggle.before === false && result.crumbsToggle.on && result.crumbsToggle.off && result.crumbsToggle.height === 24);
    checks.md_ctx_visible = !!(result.surfaces.md && result.surfaces.md.extras.mdCtxVisible && !result.surfaces.md.extras.crumbsVisible && !result.surfaces.md.extras.legacyDomExists);
    checks.browser_single_bar = !!(result.surfaces.browser && !result.surfaces.browser.extras.legacyDomExists && result.browserPagesMenu && result.browserPagesMenu.opened && result.browserPagesMenu.closed && result.browserPagesMenu.hasNewtab);
    checks.browser_bar_below_tabsbar = !!(result.surfaces.browser && result.surfaces.browser.extras.browserCtxInBar && !result.surfaces.browser.extras.browserCtxInTabsbar && !result.surfaces.browser.extras.crumbsVisible
      && ['file', 'md', 'pdf', 'diff'].every((k) => result.surfaces[k] && result.surfaces[k].extras.browserCtxInBar === false && result.surfaces[k].extras.browserCtxInTabsbar === false));
    checks.pdf_bar_in_tabsbar = !!(result.surfaces.pdf && result.surfaces.pdf.extras.rdBarInTabsbar && !result.surfaces.pdf.extras.crumbsVisible);
    checks.single_tablist = ['file', 'md', 'browser', 'pdf', 'diff'].every((k) => result.surfaces[k] && result.surfaces[k].tablists <= 1);
    checks.header_no_overflow = ['file', 'md', 'browser', 'pdf', 'diff'].every((k) => result.surfaces[k] && result.surfaces[k].headerOverflow === false);
    checks.legacy_dom_removed = ['file', 'md', 'browser', 'pdf', 'diff'].every((k) => result.surfaces[k] && result.surfaces[k].extras.legacyDomExists === false);
    checks.md_same_tab_item = !!(result.surfaces.md && !result.surfaces.md.extras.legacyTabs && result.surfaces.md.extras.activeTabPath === 'note.md');
    checks.pdf_real_tab_item = !!(result.surfaces.pdf && !result.surfaces.pdf.extras.legacyTabs && result.surfaces.pdf.extras.activeTabPath === 'paper.pdf');
    checks.md_per_group_instances = !!(result.perGroup && result.perGroup.mdPerGroup);
    checks.review_per_group_instances = !!(result.perGroup && result.perGroup.reviewPerGroup);
    checks.pdf_per_group_instances = !!(result.pdfPerGroup && result.pdfPerGroup.pdfPerGroup);
    {
      const gl = result.gridLayout || {};
      checks.grid_layout_generic_groups = !!(gl.headersOk && gl.split2 && gl.bothHeaders && gl.splitDownOk && gl.colOk
        && gl.menuOk && gl.gridOk && gl.allHeaders && gl.maxOk && gl.restoreOk && gl.lockOk && gl.snapOk
        && gl.singleOverflowUi && gl.finalLeaves === 1);
    }
    /* Phase 3：响应式矩阵 + header 可访问性（每个表面 × 五种宽度） */
    const respCells = () => Object.keys(EXPECTED).flatMap((k) => RESP_WIDTHS.map((w) => ({ k, w, r: result.responsive[k] && result.responsive[k][String(w)] })));
    checks.responsive_cells = respCells().every((c) => !!c.r);
    checks.responsive_no_header_overflow = respCells().every((c) => !!c.r && c.r.headerOverflow === false);
    checks.responsive_no_page_overflow = respCells().every((c) => !!c.r && c.r.docOverflowX === false && c.r.mainOverflowX === false);
    checks.responsive_single_tablist = respCells().every((c) => !!c.r && c.r.tabRows <= 1 && c.r.tablists <= 1);
    checks.responsive_header_height_constant = RESP_WIDTHS.every((w) => {
      const hs = Object.keys(EXPECTED).map((k) => result.responsive[k] && result.responsive[k][String(w)] ? result.responsive[k][String(w)].tabsbarHeight : -1);
      return hs.every((h) => h > 0) && Math.max(...hs) - Math.min(...hs) <= 0.5;
    });
    checks.a11y_header_names_and_targets = respCells().every((c) => !!c.r && c.r.a11y && c.r.a11y.unnamed === 0 && c.r.a11y.small.length === 0);
    checks.diff_bar_in_tabsbar = !!(result.surfaces.diff && result.surfaces.diff.extras.reviewBarInTabsbar && !result.surfaces.diff.extras.crumbsVisible);
    checks.md_cross_group_live_preview = !!(result.mdCrossGroup && result.mdCrossGroup.noSplitBtn && result.mdCrossGroup.sideOpened
      && result.mdCrossGroup.rightPreview && result.mdCrossGroup.liveUpdated && result.mdCrossGroup.singleAfter);
    checks.md_ctx_actions = !!(result.mdActions && result.mdActions.segRemoved && result.mdActions.sourceIcon
      && result.mdActions.viewFull && result.mdActions.previewIcon && result.mdActions.editHidden
      && result.mdActions.ctxStill && result.mdActions.sourceIconBack && result.mdActions.viewBack
      && result.mdActions.menuOpened && result.mdActions.menuClosed);
    checks.review_more_menu = !!(result.reviewMore && result.reviewMore.exists && result.reviewMore.opened && result.reviewMore.closed);

    const pal = Object.values(result.palette);
    checks.palette_scenarios = pal.length === 4 && pal.every((p) => p && p.open);
    checks.palette_fixed = pal.length > 0 && pal.every((p) => p && p.position === 'fixed');
    checks.palette_centered = pal.length > 0 && pal.every((p) => p && Math.abs(p.centerDelta) <= 1);
    checks.palette_z_palette = pal.length > 0 && pal.every((p) => p && String(p.zIndex) === '10000');
    checks.palette_below_topbar = pal.length > 0 && pal.every((p) => p && p.rect.top >= p.topbarBottom);
    checks.palette_not_over_sidebar = pal.length > 0 && pal.every((p) => p && (p.sidesRight == null || p.rect.left >= p.sidesRight));
    checks.palette_list_scroll = pal.length > 0 && pal.every((p) => p && p.listOverflowY === 'auto');
    checks.palette_chat_states = !!result.palette.chat_open && result.palette.chat_open.chatFolded === false
      && !!result.palette.chat_folded && result.palette.chat_folded.chatFolded === true;
    result.paletteClosedHidden = await evalJs(`(() => {
      const b = document.getElementById('ide-cmd');
      return !!b && b.classList.contains('hidden') && getComputedStyle(b).display === 'none';
    })()`);
    checks.palette_hidden_when_closed = result.paletteClosedHidden === true;
    const knownNoise = errors.filter((x) => /monaco|workerMain|Canceled|pdf\.js|Deprecated/i.test(x));
    const unknownErrors = errors.filter((x) => !/monaco|workerMain|Canceled|pdf\.js|Deprecated/i.test(x));
    checks.no_unknown_console_errors = unknownErrors.length === 0;
    result.console = {
      total: errors.length,
      known_noise: knownNoise.length,
      unknown: unknownErrors.length,
      unknown_samples: unknownErrors.slice(0, 5),
    };

    /* 目标阶段提示（不参与当前阶段失败判定） */
    result.targets = {};
    for (const name of Object.keys(EXPECTED)) {
      const t = EXPECTED[name].phase2;
      const m = result.surfaces[name];
      result.targets[name] = {
        phase2_layers: t.layers, phase2_max_height: t.maxHeight,
        met: !!m && m.layers === t.layers && m.chromeHeight <= t.maxHeight,
      };
    }

    result.checks = checks;
    result.pass = Object.values(checks).every(Boolean);
    result.consoleErrors = errors;
    mkdirSync(path.dirname(OUT), { recursive: true });
    writeFileSync(OUT, JSON.stringify(result, null, 2) + '\n', 'utf8');

    if (JSON_OUT) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log('IDE 顶部 chrome 基线（headless Edge · ' + PHASE + '）→ ' + path.relative(ROOT, OUT).replace(/\\/g, '/'));
      for (const name of Object.keys(EXPECTED)) {
        const m = result.surfaces[name];
        if (!m) { console.log(`  ${name.padEnd(8)} 未测量`); continue; }
        const b = EXPECTED[name][PHASE];
        const lay = `${m.layers}层${m.layers === b.layers ? '' : '(期望 ' + b.layers + ')'}`;
        const h = `${m.chromeHeight}px${m.chromeHeight <= b.maxHeight ? '' : '(上限 ' + b.maxHeight + ')'}`;
        console.log(`  ${name.padEnd(8)} surface=${m.surface || '?'}  ${lay}  ${h}  页签行=${m.tabRows}  tablist=${m.tablists}  ` +
          m.bars.map((x) => `${x.name}:${x.height}`).join(' + '));
      }
      console.log('命令面板（对话列展开 / 折叠 / 改宽 420px / 分屏）：');
      for (const p of Object.values(result.palette)) {
        console.log(`  ${String(p.scenario).padEnd(11)} centerΔ=${p.centerDelta}px pos=${p.position} z=${p.zIndex} left=${p.rect.left} sidesRight=${p.sidesRight} top=${p.rect.top}`);
      }
      console.log('响应式 / header a11y（1440 / 1024 / 720 / 520 / 390；! = 不通过）：');
      for (const name of Object.keys(EXPECTED)) {
        const rs = result.responsive[name] || {};
        console.log('  ' + name.padEnd(8) + RESP_WIDTHS.map((w) => {
          const r = rs[String(w)];
          if (!r) return w + ':-';
          const flags = (r.headerOverflow ? 'H' : '') + (r.docOverflowX || r.mainOverflowX ? 'X' : '')
            + (r.tabRows > 1 || r.tablists > 1 ? 'L' : '') + (r.a11y && (r.a11y.unnamed || r.a11y.small.length) ? 'A' : '');
          return `${w}:${flags || 'ok'}(${r.tabsbarHeight})`;
        }).join(' '));
      }
      const failed = Object.entries(result.checks).filter(([, ok]) => !ok).map(([k]) => k);
      console.log('检查：' + (failed.length ? '失败 ' + failed.join(', ') : '全部通过'));
      console.log('Phase 2 目标（参考，不计入当前通过）：' + Object.entries(result.targets).map(([k, v]) => `${k}:${v.met ? '达标' : '未达标'}`).join(' · '));
      console.log('结果：' + (result.pass ? 'PASS' : 'FAIL')
        + (errors.length ? `（控制台：已知噪声 ${knownNoise.length} · 未知 ${unknownErrors.length}）` : ''));
    }
    if (!result.pass) process.exitCode = 1;
  } catch (e) {
    result.error = String((e && e.stack) || e);
    result.pass = false;
    result.consoleErrors = errors;
    if (!JSON_OUT) console.error(result.error);
    try {
      mkdirSync(path.dirname(OUT), { recursive: true });
      writeFileSync(OUT, JSON.stringify(result, null, 2) + '\n', 'utf8');
    } catch { /* 忽略 */ }
    process.exitCode = 1;
  } finally {
    try { if (ws) ws.close(); } catch { /* 忽略 */ }
    if (browserProc && browserProc.pid) killTree(browserProc.pid);
    if (server && server.pid) killTree(server.pid);
    await sleep(300);
    if (KEEP) console.log('临时目录保留：' + tmp);
    else { try { rmSync(tmp, { recursive: true, force: true }); } catch { /* 忽略 */ } }
  }
}

main();
