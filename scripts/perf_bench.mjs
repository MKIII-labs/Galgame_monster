/**
 * 性能基准（零 npm 依赖，临时数据目录，不触碰真实 data/）。
 *
 * 指标（对应方案 6 项基准中的可自动测量部分）：
 *  - 首屏：FCP / DCL / load / TBT（longtask 扣 50ms 之和）/ CLS / 首屏静态引用数 / DOM 节点 / 首屏静态资源字节
 *  - 长会话：强制整窗 renderMessages 同步耗时、渲染后 #chat 节点数
 *  - 服务端：/api/state 中位耗时、/api/session/rename（触发 mutateSession 全量落库）中位耗时
 *
 * 用法：
 *   node scripts/perf_bench.mjs --out scripts/perf_baseline.json
 *   node scripts/perf_bench.mjs --baseline scripts/perf_baseline.json --enforce
 * 选项：--target 2.0（综合分门槛）、--keep（保留临时目录，便于排查）
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
};
const OUT = arg('out', '');
const BASELINE = arg('baseline', '');
const TARGET = Number(arg('target', '2.0')) || 2.0;
const KEEP = process.argv.includes('--keep');
const ENFORCE = process.argv.includes('--enforce');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const BROWSERS = [
  process.env.CHROME_PATH, process.env.EDGE_PATH,
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  '/usr/bin/google-chrome', '/usr/bin/chromium',
].filter(Boolean);
function findBrowser() {
  for (const p of BROWSERS) if (existsSync(p)) return p;
  throw new Error('未找到 Edge/Chrome');
}
function findBun() {
  const exe = process.platform === 'win32' ? 'bun.exe' : 'bun';
  const candidates = [
    process.env.BUN_PATH,
    process.versions.bun ? process.execPath : '',
    process.platform === 'win32' ? path.join(process.env.APPDATA || '', 'npm', 'node_modules', 'bun', 'bin', 'bun.exe') : '',
    path.join(process.env.USERPROFILE || '', '.bun', 'bin', exe),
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
      } else if (msg.method) { for (const fn of this.listeners) fn(msg); }
    });
  }
  send(method, params = {}) {
    const id = ++this.id;
    this.ws.send(JSON.stringify({ id, method, params }));
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      setTimeout(() => { if (this.pending.has(id)) { this.pending.delete(id); reject(new Error(`CDP 超时: ${method}`)); } }, 30000);
    });
  }
  on(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
}

/* 生成可复现的大会话：早期消息是长正文（凑出 ~30 MB 文件规模），最后 30 条带完整
   blocks / tools，让首屏渲染与真实长对话的 DOM 复杂度接近。 */
function makeFixture() {
  const big = '这是一段用于性能基准的长文本，用于模拟长会话中工具输出与阅读记录占用的体积。'.repeat(260);
  const messages = [];
  const older = 1290;
  for (let i = 0; i < older; i += 1) {
    messages.push({
      role: i % 2 === 0 ? 'user' : 'assistant',
      content: '第 ' + (i + 1) + ' 条消息：' + big.slice(0, 12000 + (i % 7) * 900),
      done_at: 1700000000 + i,
    });
  }
  const tools = [];
  for (let k = 0; k < 30; k += 1) {
    const role = k % 2 === 0 ? 'user' : 'assistant';
    if (role === 'user') {
      messages.push({ role: 'user', content: '第 ' + (older + k + 1) + ' 条用户消息：请总结这一轮结果并给出下一步。' });
      continue;
    }
    const blocks = [];
    const startTool = tools.length;
    blocks.push({ kind: 'reasoning', step: k, text: '先读取相关文件，确认改动范围与验证方式。'.repeat(4) });
    blocks.push({ kind: 'text', step: k, role: 'narration', text: '我先核对目录结构，再读取关键文件。' });
    for (let j = 0; j < 4; j += 1) {
      const ti = tools.length;
      tools.push({
        tool: j % 2 === 0 ? 'read_file' : 'search_files',
        args: j % 2 === 0 ? { path: 'src/module_' + k + '_' + j + '.ts' } : { pattern: 'ref_' + k + '_' + j, path: '.' },
        result: 'ok — ' + '结果片段 '.repeat(40),
        ok: true, ms: 12,
      });
      blocks.push({ kind: 'tool', step: k, i: ti });
    }
    blocks.push({ kind: 'text', step: k, role: 'narration', text: '四个工具都返回了结果，接下来整理成结论。' });
    blocks.push({ kind: 'text', step: k, role: 'answer', text: '### 结论\n\n本轮完成了模块核对与结论整理：\n\n- 读取与检索覆盖 4 个文件\n- 结论与验证方式一致\n- 下一步推进第 ' + k + ' 项任务\n\n' + '补充说明。'.repeat(30) });
    blocks.push({ kind: 'text', step: k, role: 'answer', text: '收尾说明：已记录本轮结果，未发现阻塞项。' });
    messages.push({
      role: 'assistant',
      content: '### 结论\n\n本轮完成了模块核对与结论整理。',
      done_at: 1700000000 + older + k,
      blocks,
      tools: tools.slice(startTool),
      plan: {
        goal: '性能基准会话的演示计划', revision: 1,
        steps: [{ id: 's1', text: '读取关键文件', status: 'done' }],
      },
      run_meta: {
        title: '性能基准会话的演示计划', status: 'done', steps: 4,
        phases: [{ id: 's1', title: '读取', status: 'done', steps: 1 }],
        artifacts: [], reviews: { count: 0, passed: null },
      },
      timing: { total_ms: 8000 },
    });
  }
  const sid = 's_perf_fixture';
  const session = {
    id: sid, title: '性能基准 Fixture', updated_at: 1700009999,
    use_memory: false, use_profile: false, scene: 'general', sandbox: '', agent_enabled: true,
    messages,
  };
  return { sid, session };
}

function median(arr) {
  const a = arr.filter((x) => Number.isFinite(x)).sort((x, y) => x - y);
  if (!a.length) return 0;
  const mid = Math.floor(a.length / 2);
  return a.length % 2 ? a[mid] : (a[mid - 1] + a[mid]) / 2;
}

async function main() {
  const tmp = mkdtempSync(path.join(tmpdir(), 'gm-perf-bench-'));
  const dataDir = path.join(tmp, 'data');
  mkdirSync(path.join(dataDir, 'sessions'), { recursive: true });
  mkdirSync(path.join(dataDir, 'session_store'), { recursive: true });
  writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({
    chat_context_limit: 128000, reminders_enabled: false, reminder_system_enabled: false,
  }));
  const fx = makeFixture();
  writeFileSync(path.join(dataDir, 'sessions', 'index.json'), JSON.stringify({
    current: fx.sid, order: [fx.sid], deleted: [], saved_at: 1,
  }));
  const fixturePath = path.join(dataDir, 'session_store', `${fx.sid}.json`);
  writeFileSync(fixturePath, JSON.stringify({ saved_at: 1700009999, rev: 1, session: fx.session }));
  const fixtureBytes = statSync(fixturePath).size;

  let server = null; let browserProc = null; let ws = null;
  try {
    const bun = findBun();
    const token = 'perf-bench';
    server = spawn(bun.cmd, ['apps/server/src/index.ts'], {
      cwd: path.join(ROOT, 'ts'),
      env: { ...process.env, GM_PORT: '0', GM_TOKEN: token, GM_DATA_DIR: dataDir },
      shell: bun.shell, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let log = '';
    const port = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('服务启动超时\n' + log)), 90000);
      server.stdout.on('data', (d) => {
        log += d.toString();
        const m = /serving (\d+)/.exec(log);
        if (m) { clearTimeout(timer); resolve(Number(m[1])); }
      });
      server.stderr.on('data', (d) => { log += d.toString(); });
      server.on('exit', (code) => { clearTimeout(timer); reject(new Error(`服务提前退出（${code}）\n${log}`)); });
    });

    const api = async (urlPath, init = {}, timeout = 30000) => {
      const t0 = performance.now();
      const res = await fetch(`http://127.0.0.1:${port}${urlPath}`, {
        ...init,
        headers: { 'X-Auth-Token': token, ...(init.headers || {}) },
        signal: AbortSignal.timeout(timeout),
      });
      const text = await res.text();
      const ms = performance.now() - t0;
      return { ms, status: res.status, bytes: Buffer.byteLength(text), text };
    };

    // 服务端 API 基准（先热身再取中位数）
    await api('/api/state').catch(() => {});
    await api('/api/session/rename', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: fx.sid, title: '性能基准热身' }) });
    const stateTimes = [];
    for (let i = 0; i < 5; i += 1) { const r = await api('/api/state'); stateTimes.push(r.ms); }
    const stateLast = await api('/api/state');
    const renameTimes = [];
    for (let i = 0; i < 3; i += 1) {
      const r = await api('/api/session/rename', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: fx.sid, title: '性能基准 Fixture ' + i }),
      });
      renameTimes.push(r.ms);
    }

    // 浏览器首屏基准
    const browser = findBrowser();
    const profile = mkdtempSync(path.join(tmpdir(), 'gm-perf-edge-'));
    const edgePort = 9700 + (process.pid % 120);
    browserProc = spawn(browser, [
      '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
      '--disable-extensions', `--user-data-dir=${profile}`, `--remote-debugging-port=${edgePort}`,
      '--window-size=1440,900', 'about:blank',
    ], { stdio: 'ignore' });
    let target = null;
    for (let i = 0; i < 80; i += 1) {
      await sleep(250);
      try {
        const list = await (await fetch(`http://127.0.0.1:${edgePort}/json/list`)).json();
        target = list.find((t) => t.type === 'page');
        if (target) break;
      } catch { /* ignore */ }
    }
    if (!target) throw new Error('未连接到浏览器调试目标');
    ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((res, rej) => {
      ws.addEventListener('open', res);
      ws.addEventListener('error', () => rej(new Error('WebSocket 连接失败')));
    });
    const cdp = new CDP(ws);
    const consoleErrors = [];
    cdp.on((msg) => {
      if (msg.method === 'Runtime.exceptionThrown') {
        consoleErrors.push(String(msg.params.exceptionDetails.exception?.description || msg.params.exceptionDetails.text));
      } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
        consoleErrors.push('console: ' + msg.params.args.map((a) => a.value || a.description || '').join(' '));
      }
    });
    await cdp.send('Runtime.enable');
    await cdp.send('Page.enable');
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: `
      window.__perfProbe = { lcp: 0, longTasks: [], cls: 0 };
      try {
        new PerformanceObserver((l) => { for (const e of l.getEntries()) window.__perfProbe.lcp = Math.max(window.__perfProbe.lcp, e.startTime); })
          .observe({ type: 'largest-contentful-paint', buffered: true });
        new PerformanceObserver((l) => { for (const e of l.getEntries()) window.__perfProbe.longTasks.push(e.duration); })
          .observe({ type: 'longtask', buffered: true });
        new PerformanceObserver((l) => { for (const e of l.getEntries()) if (!e.hadRecentInput) window.__perfProbe.cls += e.value; })
          .observe({ type: 'layout-shift', buffered: true });
      } catch (e) {}
    ` });
    try { await cdp.send('Network.enable'); await cdp.send('Network.setCacheDisabled', { cacheDisabled: true }); } catch { /* ignore */ }
    const evalJs = async (expression) => {
      const r = await cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text || 'evaluate 失败');
      return r.result?.value;
    };
    const pageRuns = [];
    const RUNS = 3;
    for (let run = 0; run < RUNS; run += 1) {
      await cdp.send('Page.navigate', { url: `http://127.0.0.1:${port}/` });
      // 等首屏稳定：load 事件 + 渲染窗口完成
      for (let i = 0; i < 60; i += 1) {
        await sleep(200);
        try {
          const r = await cdp.send('Runtime.evaluate', { expression: 'document.readyState === "complete" && !!document.querySelector("#chat .msg")', returnByValue: true });
          if (r.result.value) break;
        } catch { /* ignore */ }
      }
      await sleep(1200);
      const pageOne = JSON.parse(await evalJs(`(() => {
        const nav = performance.getEntriesByType('navigation')[0] || {};
        const paints = performance.getEntriesByType('paint');
        const fcp = (paints.find((p) => p.name === 'first-contentful-paint') || {}).startTime || 0;
        const p = window.__perfProbe || { longTasks: [] };
        const tbt = (p.longTasks || []).reduce((s, d) => s + Math.max(0, d - 50), 0);
        const res = performance.getEntriesByType('resource') || [];
        let transfer = 0, scriptRes = 0, styleRes = 0;
        for (const r of res) {
          transfer += Number(r.transferSize) || 0;
          if (/\\.js(\\?|$)/.test(r.name)) scriptRes += 1;
          if (/\\.css(\\?|$)/.test(r.name)) styleRes += 1;
        }
        const chat = document.getElementById('chat');
        const chatNodesBefore = chat ? chat.getElementsByTagName('*').length : 0;
        let rebuildMs = 0;
        try {
          chat._renderSig = '';
          chat._rowKey = '';
          const t0 = performance.now();
          renderMessages();
          rebuildMs = performance.now() - t0;
        } catch (e) {}
        return JSON.stringify({
          fcp: Math.round(fcp),
          lcp: Math.round(p.lcp || 0),
          dcl: Math.round(nav.domContentLoadedEventEnd || 0),
          load: Math.round(nav.loadEventEnd || 0),
          tbt: Math.round(tbt),
          longTasks: (p.longTasks || []).length,
          cls: Number((p.cls || 0).toFixed(4)),
          scriptTags: document.scripts.length,
          styleTags: document.styleSheets ? document.styleSheets.length : 0,
          scriptRes, styleRes,
          staticBytes: transfer,
          domNodes: document.getElementsByTagName('*').length,
          chatNodes: chatNodesBefore,
          renderRebuildMs: Math.round(rebuildMs),
        });
      })()`));
      pageRuns.push(pageOne);
      await sleep(250);
    }
    const med = (key) => median(pageRuns.map((r) => Number(r[key])));
    const metrics = {
      fcp: Math.round(med('fcp')),
      dcl: Math.round(med('dcl')),
      load: Math.round(med('load')),
      lcp: Math.round(med('lcp')),
      tbt: Math.round(med('tbt')),
      longTasks: Math.round(med('longTasks')),
      cls: Number(med('cls').toFixed(4)),
      scriptTags: Math.round(med('scriptTags')),
      styleTags: Math.round(med('styleTags')),
      scriptRes: Math.round(med('scriptRes')),
      styleRes: Math.round(med('styleRes')),
      staticBytes: Math.round(med('staticBytes')),
      domNodes: Math.round(med('domNodes')),
      chatNodes: Math.round(med('chatNodes')),
      renderRebuildMs: Math.round(med('renderRebuildMs')),
      apiStateMs: Math.round(median(stateTimes)),
      apiStateBytes: stateLast.bytes,
      sessionRenameMs: Math.round(median(renameTimes)),
      consoleErrors: consoleErrors.length,
      runs: pageRuns.length,
    };
    const report = {
      generated_at: new Date().toISOString(),
      fixture: { bytes: fixtureBytes, messages: fx.session.messages.length },
      metrics,
    };
    console.log(JSON.stringify(report, null, 2));
    if (OUT) {
      writeFileSync(path.resolve(ROOT, OUT), JSON.stringify(report, null, 2), 'utf8');
      console.log('已写入 ' + OUT);
    }
    if (consoleErrors.length) console.log('console errors:', JSON.stringify(consoleErrors.slice(0, 5)));

    if (BASELINE) {
      const basePath = path.resolve(ROOT, BASELINE);
      const base = JSON.parse(readFileSync(basePath, 'utf8'));
      const bm = base.metrics || {};
      // 越低越好的指标；每项提升倍数 = baseline / current
      const keys = ['fcp', 'dcl', 'tbt', 'staticBytes', 'scriptRes', 'styleRes', 'domNodes', 'renderRebuildMs', 'apiStateMs', 'sessionRenameMs'];
      const rows = [];
      let logSum = 0; let n = 0;
      for (const k of keys) {
        const b = Number(bm[k]); const c = Number(metrics[k]);
        if (!(b > 0) || !(c >= 0)) continue;
        const ratio = c <= 0 ? 99 : b / c;
        rows.push({ metric: k, baseline: Math.round(b), current: Math.round(c), speedup: Number(ratio.toFixed(2)) });
        if (c > 0) { logSum += Math.log(ratio); n += 1; }
      }
      const geo = n ? Math.exp(logSum / n) : 0;
      console.log('\n基准对比（baseline / current）：');
      for (const r of rows) console.log(String(r.metric).padEnd(18), String(r.baseline).padStart(9), '→', String(r.current).padStart(9), '×' + r.speedup.toFixed(2));
      console.log(`\n综合提升（几何平均，${n} 项）：×${geo.toFixed(2)}（目标 ≥×${TARGET.toFixed(2)}）`);
      if (ENFORCE && geo < TARGET) {
        console.error(`性能门禁未通过：×${geo.toFixed(2)} < ×${TARGET.toFixed(2)}`);
        process.exitCode = 1;
      }
    }
  } finally {
    try { if (ws) ws.close(); } catch { /* ignore */ }
    try { if (browserProc) browserProc.kill(); } catch { /* ignore */ }
    try { if (server) server.kill(); } catch { /* ignore */ }
    if (!KEEP) { try { rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ } }
    else console.log('临时目录：' + tmp);
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
