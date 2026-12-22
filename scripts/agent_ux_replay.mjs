/**
 * Agent 输出 UX 08 验收回放（零 npm 依赖，开发 / 发布前门禁）。
 *
 * 用 5 组真实任务记录（S1–S5）合成一个离线会话，起本地 TS 服务 + headless Edge/Chrome：
 * - 桌面 1440×1000 与移动 390×844 两档视口采集入口条带、折叠头高度、目录位置、H1、阶段、横向溢出；
 * - 断言已恢复失败的工具卡上失败原因 / 退出码徽标为琥珀色；
 * - 输出 JSON（默认 docs/agent-output-ux-plan-20261219/replay-metrics.json）。
 *
 * 用法：
 *   node scripts/agent_ux_replay.mjs
 *   node scripts/agent_ux_replay.mjs --out docs/agent-output-ux-plan-20261219/replay-metrics.json
 *   可选：--keep 保留临时目录；CHROME_PATH / BUN_PATH 指定浏览器 / Bun。
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
};
const OUT = path.resolve(ROOT, arg('out', 'docs/agent-output-ux-plan-20261219/replay-metrics.json'));
const KEEP = process.argv.includes('--keep');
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
    process.platform === 'win32'
      ? path.join(process.env.APPDATA || '', 'npm', 'node_modules', 'bun', 'bin', 'bun.exe')
      : '',
    path.join(tmpdir(), '..', '.bun', 'bin', exe),
    path.join(process.env.HOME || process.env.USERPROFILE || '', '.bun', 'bin', exe),
  ].filter(Boolean);
  for (const c of candidates) if (existsSync(c)) return { cmd: c, shell: false };
  return { cmd: 'bun', shell: process.platform === 'win32' };
}

class CDP {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    this.listeners = new Set();
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data));
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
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
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`CDP 超时: ${method}`));
        }
      }, 30000);
    });
  }
  on(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
}

const METRICS_EXPR = `(() => {
  try {
    const rows = [...document.querySelectorAll('#chat .msg.ai')];
    const out = rows.map((row, i) => {
      const wrap = row.querySelector('.content-wrap');
      const fold = wrap.querySelector('.process-fold');
      const content = wrap.querySelector('.content:not(.proc-text)');
      const prev = row.previousElementSibling;
      const prompt = prev && prev.classList.contains('user')
        ? ((prev.querySelector('.bubble') || {}).textContent || '').trim() : '';
      const head = fold && fold.querySelector('.process-fold-head');
      const hh = head ? Math.round(head.getBoundingClientRect().height) : 0;
      const kids = [...wrap.children].filter((n) => getComputedStyle(n).display !== 'none');
      const planOutside = wrap.querySelectorAll(':scope > .plan-card').length;
      const tocStandalone = wrap.querySelectorAll(':scope > .md-toc').length;
      const tocInContent = content ? !!content.querySelector('.md-toc') : false;
      const entries = kids.filter((n) => n.classList.contains('process-fold')
        || n.classList.contains('plan-card') || n.classList.contains('md-toc')).length;
      return {
        i,
        prompt: prompt.slice(0, 34),
        title: fold ? ((fold.querySelector('.process-fold-title') || {}).textContent || '') : '',
        headerH: hh,
        collapsed: fold ? fold.classList.contains('collapsed') : null,
        entries,
        planOutside,
        planInDrawer: !!(fold && fold.querySelector('.plan-card')),
        tocStandalone,
        tocInContent,
        h1: content ? content.querySelectorAll('h1').length : 0,
        h2: content ? content.querySelectorAll('h2').length : 0,
        tldr: wrap.querySelectorAll('.answer-tldr li').length,
        phrases: fold ? [...fold.querySelectorAll('.run-phases .phase-step')].map((x) => x.textContent.trim()) : [],
        order: kids.map((n) => n.className.split(' ')[0]).slice(0, 8),
      };
    });
    const chat = document.querySelector('#chat');
    return JSON.stringify({
      vw: document.documentElement.clientWidth,
      vh: document.documentElement.clientHeight,
      scrollOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      chatOverflow: chat ? chat.scrollWidth - chat.clientWidth : null,
      rows: out,
    });
  } catch (e) { return 'ERR ' + e.message + ' ' + e.stack; }
})()`;

const RECOVERED_EXPR = `(() => {
  try {
    const fold = document.createElement('div');
    fold.className = 'process-fold has-recovered';
    const flow = document.createElement('div');
    flow.className = 'chat-flow';
    const card = document.createElement('div');
    card.className = 'tool-card failed card-base recovered-tool';
    const main = document.createElement('div');
    main.className = 'tool-main';
    const line = document.createElement('div');
    line.className = 'tool-line';
    const exit = document.createElement('span');
    exit.className = 'tool-exit fail';
    exit.textContent = 'exit 1';
    const reason = document.createElement('span');
    reason.className = 'tool-reason';
    reason.textContent = '命令失败';
    line.append(exit, reason);
    main.append(line);
    card.append(main);
    flow.append(card);
    fold.append(flow);
    const host = document.createElement('div');
    host.style.cssText = 'position:absolute;left:-9999px;top:0;';
    host.append(fold);
    document.body.append(host);
    const probe = document.createElement('span');
    probe.style.color = 'var(--warn)';
    document.body.append(probe);
    const warn = getComputedStyle(probe).color;
    const out = {
      warn,
      reason: getComputedStyle(reason).color,
      exit: getComputedStyle(exit).color,
    };
    out.reasonAmber = out.reason === warn;
    out.exitAmber = out.exit === warn;
    host.remove();
    probe.remove();
    return JSON.stringify(out);
  } catch (e) { return 'ERR ' + e.message; }
})()`;

async function main() {
  const tmp = mkdtempSync(path.join(tmpdir(), 'gm-agent-ux-replay-'));
  const dataDir = path.join(tmp, 'data');
  mkdirSync(path.join(dataDir, 'sessions'), { recursive: true });
  mkdirSync(path.join(dataDir, 'session_store'), { recursive: true });
  writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({
    chat_context_limit: 128000,
    reminders_enabled: false,
    reminder_system_enabled: false,
  }));

  const recDir = path.join(ROOT, 'docs/agent-ux-visual-test-20261219/records');
  const recFiles = readdirSync(recDir).filter((f) => f.endsWith('.json')).sort();
  if (!recFiles.length) throw new Error('未找到回放记录：' + recDir);
  const messages = [];
  for (const f of recFiles) {
    const rec = JSON.parse(readFileSync(path.join(recDir, f), 'utf8'));
    messages.push(...(rec.messages || []));
  }
  const sid = 's_agent_ux_replay';
  writeFileSync(path.join(dataDir, 'sessions', 'index.json'),
    JSON.stringify({ current: sid, order: [sid], deleted: [], saved_at: 1 }));
  writeFileSync(path.join(dataDir, 'session_store', `${sid}.json`), JSON.stringify({
    saved_at: 1,
    session: {
      id: sid, title: 'Agent 输出 UX 5 组回放', updated_at: 1, messages,
      use_memory: true, use_profile: true, scene: 'general', sandbox: tmp,
      agent_enabled: true, approval_mode: 'full',
    },
  }));

  let server = null;
  let browserProc = null;
  let ws = null;
  let cdp = null;
  const errors = [];
  try {
    const bun = findBun();
    server = spawn(bun.cmd, ['apps/server/src/index.ts'], {
      cwd: path.join(ROOT, 'ts'),
      env: { ...process.env, GM_PORT: '0', GM_TOKEN: 'agent-ux-replay', GM_DATA_DIR: dataDir },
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
    const profile = mkdtempSync(path.join(tmpdir(), 'gm-agent-ux-edge-'));
    const edgePort = 9400 + (process.pid % 400);
    browserProc = spawn(browser, [
      '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
      '--disable-extensions', `--user-data-dir=${profile}`,
      `--remote-debugging-port=${edgePort}`, '--window-size=1440,1000',
      `http://127.0.0.1:${port}/`,
    ], { stdio: 'ignore' });

    let target = null;
    for (let i = 0; i < 80; i += 1) {
      await sleep(250);
      try {
        const list = await (await fetch(`http://127.0.0.1:${edgePort}/json/list`)).json();
        target = list.find((t) => t.type === 'page' && t.url.startsWith('http://127.0.0.1'));
        if (target) break;
      } catch { /* 浏览器还没起来 */ }
    }
    if (!target) throw new Error('未连接到浏览器调试目标');

    ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((res, rej) => {
      ws.addEventListener('open', res);
      ws.addEventListener('error', () => rej(new Error('WebSocket 连接失败')));
    });
    cdp = new CDP(ws);
    cdp.on((msg) => {
      if (msg.method === 'Runtime.exceptionThrown') {
        errors.push(String(msg.params.exceptionDetails.exception?.description || msg.params.exceptionDetails.text));
      } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
        errors.push('console: ' + msg.params.args.map((a) => a.value || a.description || '').join(' '));
      }
    });
    await cdp.send('Runtime.enable');
    await cdp.send('Page.enable');
    await sleep(500);

    const evalJs = async (expression) => {
      const r = await cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (r.exceptionDetails) {
        throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text || 'evaluate 失败');
      }
      return r.result?.value;
    };
    const waitRows = async (expected) => {
      for (let i = 0; i < 40; i += 1) {
        try {
          const n = await evalJs(`document.querySelectorAll('#chat .msg.ai').length`);
          if (Number(n) >= expected) return;
        } catch { /* 页面加载中 */ }
        await sleep(400);
      }
    };
    const parseEval = (raw, label) => {
      if (typeof raw !== 'string') throw new Error(`${label} 返回值异常: ${JSON.stringify(raw)}`);
      if (raw.startsWith('ERR ')) throw new Error(`${label}: ${raw}`);
      return JSON.parse(raw);
    };
    await waitRows(recFiles.length);

    const desktop = parseEval(await evalJs(METRICS_EXPR), '桌面指标');
    const recovered = parseEval(await evalJs(RECOVERED_EXPR), '已恢复配色');
    const procNote = parseEval(await evalJs(`(() => {
      try {
        const note = document.querySelector('#chat .proc-text.proc-note');
        if (!note) return JSON.stringify({ exists: false });
        const head = note.querySelector('.proc-note-head');
        const body = note.querySelector('.proc-note-body');
        const summary = note.querySelector('.proc-note-summary');
        const closed = !note.classList.contains('open') && head.getAttribute('aria-expanded') === 'false';
        head.click();
        const opened = note.classList.contains('open') && head.getAttribute('aria-expanded') === 'true';
        head.click();
        const reclosed = !note.classList.contains('open') && head.getAttribute('aria-expanded') === 'false';
        head.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        const kbdOpened = note.classList.contains('open');
        head.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
        const kbdClosed = !note.classList.contains('open');
        return JSON.stringify({
          exists: true, summary: summary ? summary.textContent.trim() : '', bodyLen: body ? body.textContent.trim().length : 0,
          closed, opened, reclosed, kbdOpened, kbdClosed,
        });
      } catch (e) { return JSON.stringify({ exists: false, error: String(e && e.message || e) }); }
    })()`), '过程旁白紧凑条目');

    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 390, height: 844, deviceScaleFactor: 2, mobile: true,
    });
    await cdp.send('Page.reload', { ignoreCache: true });
    await sleep(500);
    await waitRows(recFiles.length);
    const mobile = parseEval(await evalJs(METRICS_EXPR), '移动端指标');
    await evalJs(`(() => {
      const fold = document.querySelector('#chat .process-fold');
      const head = fold && fold.querySelector('.process-fold-head');
      if (head && fold.classList.contains('collapsed')) head.click();
      return true;
    })()`);
    await sleep(180);
    const mobileSheet = parseEval(await evalJs(`(() => {
      try {
        const fold = document.querySelector('#chat .process-fold');
        const bodyEl = fold && fold.querySelector('.process-fold-body');
        const mask = document.getElementById('run-sheet-mask');
        const wrap = fold && fold.closest('.content-wrap');
        const answerOutside = !!(wrap && [...wrap.children].some((n) => n.classList.contains('content') && !n.closest('.process-fold')));
        const out = {
          open: !!(fold && fold.classList.contains('run-sheet-open')),
          lock: document.body.classList.contains('run-sheet-lock'),
          bodyOverflow: getComputedStyle(document.body).overflow,
          modal: bodyEl ? bodyEl.getAttribute('aria-modal') : 'none',
          maskPointerEvents: mask ? getComputedStyle(mask).pointerEvents : '',
          answerOutside,
        };
        const closeBtn = bodyEl && bodyEl.querySelector('.run-sheet-close');
        if (closeBtn) closeBtn.click();
        return JSON.stringify(out);
      } catch (e) { return JSON.stringify({ error: String(e && e.message || e) }); }
    })()`), '移动过程抽屉');

    const allRows = (m) => Array.isArray(m.rows) && m.rows.length === recFiles.length;
    const noOverflow = (m) => m.scrollOverflow === 0 && m.chatOverflow === 0;
    const headerOk = (m) => m.rows.every((r) => r.headerH > 0 && r.headerH <= 88);
    const entriesOk = (m) => m.rows.every((r) => r.entries === 1 && r.planOutside === 0
      && r.tocStandalone === 0 && r.tocInContent);
    const checks = {
      fiveRecordsDesktop: allRows(desktop),
      fiveRecordsMobile: allRows(mobile),
      entriesOneAll: entriesOk(desktop) && entriesOk(mobile),
      headerHeightDesktop: headerOk(desktop),
      headerHeightMobile: headerOk(mobile),
      noOverflowDesktop: noOverflow(desktop),
      noOverflowMobile: noOverflow(mobile),
      recoveredTagsAmber: !!recovered.reasonAmber && !!recovered.exitAmber,
      procNoteCompact: !!(procNote.exists && procNote.summary && procNote.summary.length <= 124 && procNote.bodyLen > 0
        && procNote.closed && procNote.opened && procNote.reclosed && procNote.kbdOpened && procNote.kbdClosed),
      mobileSheetNonModal: !!(mobileSheet.open && mobileSheet.lock === false && mobileSheet.bodyOverflow !== 'hidden'
        && mobileSheet.modal === null && mobileSheet.maskPointerEvents === 'none' && mobileSheet.answerOutside),
      noConsoleErrors: errors.length === 0,
    };
    const pass = Object.values(checks).every(Boolean);
    const result = {
      base: '5 组真实任务记录（S1–S5）离线回放',
      captured_at: new Date().toISOString(),
      records: recFiles,
      browser: path.basename(browser),
      viewports: { desktop: { width: 1440, height: 1000 }, mobile: { width: 390, height: 844 } },
      desktop,
      mobile,
      recoveredTags: recovered,
      procNote,
      mobileSheet,
      consoleErrors: errors,
      checks,
      pass,
    };
    mkdirSync(path.dirname(OUT), { recursive: true });
    writeFileSync(OUT, JSON.stringify(result, null, 2) + '\n', 'utf8');
    console.log(`Agent 输出 UX 回放：${pass ? 'PASS' : 'FAIL'} → ${OUT}`);
    console.log(`记录：${recFiles.length} 组；桌面 ${desktop.rows.length} 行 / 移动 ${mobile.rows.length} 行；`
      + `折叠头 ${desktop.rows[0]?.headerH || '?'}px / ${mobile.rows[0]?.headerH || '?'}px`);
    console.log('检查：' + JSON.stringify(checks));
    if (!pass) process.exitCode = 1;
  } finally {
    try { ws?.close(); } catch { /* 忽略 */ }
    try { browserProc?.kill(); } catch { /* 忽略 */ }
    try { server?.kill(); } catch { /* 忽略 */ }
    if (!KEEP) {
      try { rmSync(tmp, { recursive: true, force: true }); } catch { /* 忽略 */ }
    } else {
      console.log('临时目录保留：' + tmp);
    }
  }
}

main().catch((e) => {
  console.error(e && e.stack ? e.stack : String(e));
  process.exit(1);
});
