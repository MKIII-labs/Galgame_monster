/**
 * Diff / 审阅性能基线探针（Phase 0，零 npm 依赖）。
 *
 * 起隔离后端 + 迁移网关 + 真实 Edge/Chrome headless，通过 window.__gmDiffPerf 采集：
 *   - small / medium / large：打开审阅的 fetch_ms、render_ms、总耗时、行数/字符数
 *   - binary：二进制拒绝路径耗时（diff.error.kind=binary）
 *   - batch：8 个文件预取统计耗时（diff.prefetch）
 * 输出 JSON 基线（默认 data/eval/diff-perf/baseline.json）。
 *
 * 用法：node scripts/diff_perf_probe.mjs [--out data/eval/diff-perf/baseline.json]
 */
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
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
const OUT = path.resolve(ROOT, arg('out', 'scripts/diff_perf_baseline.json'));
const TOKEN = 'diff-perf-probe';
const SID = 's_diff_perf';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const BROWSERS = [
  process.env.CHROME_PATH, process.env.EDGE_PATH,
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
].filter(Boolean);
function findBrowser() {
  const p = BROWSERS.find((x) => existsSync(x));
  if (!p) throw new Error('未找到 Edge/Chrome，可用 CHROME_PATH 指定');
  return p;
}
function findBun() {
  const exe = process.platform === 'win32' ? 'bun.exe' : 'bun';
  const cands = [
    process.env.BUN_PATH,
    process.versions.bun ? process.execPath : '',
    process.platform === 'win32' ? path.join(process.env.APPDATA || '', 'npm', 'node_modules', 'bun', 'bin', exe) : '',
    path.join(process.env.USERPROFILE || '', '.bun', 'bin', exe),
  ].filter(Boolean);
  for (const c of cands) if (existsSync(c)) return { cmd: c, shell: false };
  return { cmd: 'bun', shell: process.platform === 'win32' };
}
function freePort() {
  return new Promise((resolve, reject) => {
    import('node:http').then(({ createServer }) => {
      const s = createServer();
      s.on('error', reject);
      s.listen(0, '127.0.0.1', () => {
        const p = s.address().port;
        s.close(() => resolve(p));
      });
    }).catch(reject);
  });
}
function waitLine(proc, re, timeoutMs, label) {
  return new Promise((resolve, reject) => {
    let log = '';
    const timer = setTimeout(() => reject(new Error(label + ' 启动超时\n' + log)), timeoutMs);
    const onData = (d) => {
      log += d.toString();
      const m = re.exec(log);
      if (m) { clearTimeout(timer); resolve(Number(m[1])); }
    };
    proc.stdout.on('data', onData);
    proc.stderr.on('data', (d) => { log += d.toString(); });
    proc.on('exit', (c) => { clearTimeout(timer); reject(new Error(label + ' 提前退出 ' + c + '\n' + log)); });
  });
}
class CDP {
  constructor(ws) {
    this.ws = ws; this.id = 0; this.pending = new Map();
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data));
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message)); else resolve(msg.result);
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
      }, 30000);
    });
  }
}

function makeTextCase(lines, changeEvery) {
  const oldRows = [];
  const newRows = [];
  for (let i = 1; i <= lines; i += 1) {
    const base = `line ${String(i).padStart(5, '0')} lorem ipsum dolor sit amet consectetur`;
    if (changeEvery > 0 && i % changeEvery === 0) {
      oldRows.push(base + ' old');
      newRows.push(base + ' NEW');
    } else {
      oldRows.push(base);
      newRows.push(base);
    }
  }
  return { oldText: oldRows.join('\n') + '\n', newText: newRows.join('\n') + '\n' };
}
function undoToken() {
  return 'a_' + randomBytes(5).toString('hex');
}

async function main() {
  const tmp = mkdtempSync(path.join(tmpdir(), 'gm-diff-perf-'));
  const dataDir = path.join(tmp, 'data');
  const box = path.join(tmp, 'box');
  mkdirSync(path.join(dataDir, 'sessions'), { recursive: true });
  mkdirSync(path.join(dataDir, 'session_store'), { recursive: true });
  mkdirSync(path.join(dataDir, 'undo'), { recursive: true });
  mkdirSync(box, { recursive: true });

  const scenarios = [
    { id: 'small', rel: 'small.txt', ...makeTextCase(200, 20) },
    { id: 'medium', rel: 'medium.txt', ...makeTextCase(2000, 20) },
    { id: 'large', rel: 'large.txt', ...makeTextCase(12000, 20) },
  ];
  const batchFiles = [];
  for (let i = 0; i < 8; i += 1) {
    const one = { id: 'batch' + i, rel: `batch-${i}.txt`, ...makeTextCase(80, 10) };
    batchFiles.push(one);
  }
  const tokens = {};
  const undoOps = [];
  const tsBase = Date.now() / 1000;
  for (const s of [...scenarios, ...batchFiles]) {
    const tok = undoToken();
    tokens[s.id] = tok;
    const abs = path.resolve(box, s.rel);
    writeFileSync(abs, s.newText, 'utf8');
    undoOps.push({
      token: tok,
      entry: {
        label: 'perf:' + s.id, ts: tsBase, undone: false,
        ops: [{
          kind: 'restore', path: abs, existed: true,
          data: Buffer.from(s.oldText, 'utf8').toString('base64'), _b64: true,
        }],
      },
    });
  }
  // 二进制文件：旧快照含 NUL，当前文件也是二进制
  const binTok = undoToken();
  tokens.binary = binTok;
  const binAbs = path.resolve(box, 'binary.bin');
  writeFileSync(binAbs, Buffer.from(Array.from({ length: 256 }, (_, i) => (i === 0 ? 0 : i))));
  undoOps.push({
    token: binTok,
    entry: {
      label: 'perf:binary', ts: tsBase, undone: false,
      ops: [{
        kind: 'restore', path: binAbs, existed: true,
        data: Buffer.from(Array.from({ length: 256 }, (_, i) => (i === 1 ? 1 : i))).toString('base64'),
        _b64: true,
      }],
    },
  });
  const sidKey = createHash('sha1').update(SID, 'utf8').digest('hex').slice(0, 16);
  const tokenMap = {};
  for (const x of undoOps) tokenMap[x.token] = x.entry;
  writeFileSync(path.join(dataDir, 'undo', `${sidKey}.json`), JSON.stringify({
    version: 1, tokens: tokenMap,
  }), 'utf8');

  writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({
    chat_api_key: 'test-key', chat_url: 'http://127.0.0.1:1', chat_model: 'test-model',
    chat_kind: 'openai', chat_context_limit: 128000, chat_reserve_output: 1024,
    chat_max_tokens: 0, chat_output_window_ratio: 0.25, chat_think_enabled: false,
    search_enabled: false, chat_fallback: [], chat_presets: {}, usage_daily_tokens: 0,
    history_process_keep_turns: 0, history_process_digest: 0, agent_acceptance_review: false,
    agent_acceptance_enabled: false, agent_plan_review: false, agent_plan_enabled: false,
    agent_explore_enabled: false, agent_auto_route: false, agent_auto_review: false,
    agent_auto_continue: 0, session_memory_enabled: false, reminders_enabled: false,
    reminder_system_enabled: false, chat_stream_idle_timeout: 0, chat_stream_stall_timeout: 0,
  }, null, 2), 'utf8');
  writeFileSync(path.join(dataDir, 'user_profile.json'), JSON.stringify({ rules: [] }), 'utf8');
  writeFileSync(path.join(dataDir, 'sessions', 'index.json'), JSON.stringify({
    current: SID, order: [SID], deleted: [], saved_at: 1,
  }), 'utf8');
  writeFileSync(path.join(dataDir, 'session_store', `${SID}.json`), JSON.stringify({
    saved_at: 1,
    session: {
      id: SID, title: 'diff-perf', updated_at: 1, messages: [],
      use_memory: false, use_profile: false, scene: 'general', sandbox: box,
      agent_enabled: true, approval_mode: 'full',
    },
  }), 'utf8');

  const bun = findBun();
  const gwPort = await freePort();
  const edgePort = await freePort();
  let tsPort = 0;
  let server = null; let gateway = null; let browserProc = null; let ws = null;
  try {
    server = spawn(bun.cmd, ['apps/server/src/index.ts'], {
      cwd: path.join(ROOT, 'ts'),
      env: { ...process.env, GM_PORT: '0', GM_TOKEN: TOKEN, GM_DATA_DIR: dataDir },
      shell: bun.shell, stdio: ['ignore', 'pipe', 'pipe'],
    });
    tsPort = await waitLine(server, /serving (\d+)/, 60000, 'TS 服务');
    gateway = spawn(bun.cmd, ['run', 'apps/gateway/src/index.ts'], {
      cwd: path.join(ROOT, 'ts'),
      env: { ...process.env, GM_GATEWAY_PORT: String(gwPort), GM_TS_PORT: String(tsPort), GM_TS_TOKEN: TOKEN },
      shell: bun.shell, stdio: ['ignore', 'pipe', 'pipe'],
    });
    await waitLine(gateway, /serving (\d+)/, 15000, '网关');

    browserProc = spawn(findBrowser(), [
      '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
      '--disable-extensions', `--user-data-dir=${path.join(tmp, 'edge')}`,
      `--remote-debugging-port=${edgePort}`, '--window-size=1440,960',
      `http://127.0.0.1:${gwPort}/`,
    ], { stdio: 'ignore' });
    let target = null;
    for (let i = 0; i < 80; i += 1) {
      await sleep(250);
      try {
        const list = await (await fetch(`http://127.0.0.1:${edgePort}/json/list`)).json();
        target = list.find((t) => t.type === 'page' && String(t.url).startsWith(`http://127.0.0.1:${gwPort}`));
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
    await cdp.send('Runtime.enable');
    await cdp.send('Page.enable');
    const ev = async (expression) => {
      const r = await cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (r.exceptionDetails) {
        throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text || 'evaluate 失败');
      }
      return r.result?.value;
    };
    for (let i = 0; i < 80; i += 1) {
      await sleep(250);
      let ready = false;
      try {
        ready = await ev(`typeof state !== 'undefined' && !!state.config && typeof reviewOpenFor === 'function' && !!state.sessions`);
      } catch { /* 加载中 */ }
      if (ready) break;
    }
    await sleep(800);

    const perfExport = async () => {
      try {
        const raw = await ev(`JSON.stringify(window.__gmDiffPerf ? window.__gmDiffPerf.export() : null)`);
        return raw ? JSON.parse(raw) : null;
      } catch {
        return null;
      }
    };
    const resetReview = async () => {
      await ev(`(() => {
        try { if (typeof ideReviewClose === 'function') ideReviewClose({ keepView: true, restoreFocus: false }); } catch (e) {}
        try {
          if (state.ideReview) state.ideReview.length = 0;
          if (state.ideReviewPending) state.ideReviewPending.length = 0;
          state.ideReviewIdx = 0;
          state.ideDiffs = {};
        } catch (e) {}
        if (window.__gmDiffPerf) window.__gmDiffPerf.reset();
        return true;
      })()`);
    };
    const waitFor = async (predicate, timeoutMs = 30000) => {
      const end = Date.now() + timeoutMs;
      while (Date.now() < end) {
        const data = await perfExport();
        if (data && Array.isArray(data.events)) {
          const events = data.events.filter(predicate);
          if (events.length) return { data, events };
        }
        await sleep(120);
      }
      throw new Error('等待 diff 性能事件超时');
    };

    const out = {
      schema: 1,
      phase: 'Phase 0',
      generated_at: new Date().toISOString(),
      env: {
        platform: process.platform, node: process.version,
        browser: path.basename(findBrowser()),
        window: '1440x960',
        note: '基线为单次采样，用于后续阶段回归对照；绝对耗时随机器变化。',
      },
      scenarios: {},
    };

    for (const s of scenarios) {
      await resetReview();
      await ev(`(() => { reviewOpenFor(${JSON.stringify(s.rel)}, ${JSON.stringify(tokens[s.id])}); return true; })()`);
      const { data, events } = await waitFor((e) => e.name === 'diff.open' && e.path === s.rel);
      const open = events[events.length - 1];
      const render = (data.events || []).filter((e) => e.name === 'diff.render' && e.path === s.rel).pop() || null;
      out.scenarios[s.id] = {
        path: s.rel, lines: s.newText.split('\n').length - 1,
        bytes: Buffer.byteLength(s.newText, 'utf8'),
        fetch_ms: open.fetch_ms, render_ms: render ? render.ms : null, total_ms: open.ms,
        rows: open.rows, chars: open.chars, raw_events: data.events,
      };
    }

    // binary
    await resetReview();
    await ev(`(() => { reviewOpenFor("binary.bin", ${JSON.stringify(tokens.binary)}); return true; })()`);
    const binWait = await waitFor((e) => e.name === 'diff.error' && e.path === 'binary.bin');
    const binEv = binWait.events[binWait.events.length - 1];
    out.scenarios.binary = { path: 'binary.bin', kind: binEv.kind, ms: binEv.ms, raw_events: binWait.data.events };

    // batch：8 文件预取统计 + 直接 API 串行耗时
    await resetReview();
    await ev(`(() => {
      const items = ${JSON.stringify(batchFiles.map((b) => ({ path: b.rel, token: tokens[b.id] })))};
      for (const x of items) ideReviewAdd(x.path, x.token, 'edit_file', { old: 'a', new: 'b' }, null, ${JSON.stringify(SID)});
      state.ideReviewIdx = -1;
      return ideReviewPrefetchStats((state.ideReview || []).slice()).then(() => true);
    })()`);
    const batchWait = await waitFor((e) => e.name === 'diff.prefetch' && e.files === batchFiles.length);
    const pref = batchWait.events[batchWait.events.length - 1];
    const tApi0 = performance.now();
    for (const b of batchFiles) {
      await fetch(`http://127.0.0.1:${tsPort}/api/sandbox/diff`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Auth-Token': TOKEN },
        body: JSON.stringify({ session_id: SID, undo: tokens[b.id], path: b.rel, stat: true }),
      });
    }
    out.scenarios.batch = {
      files: batchFiles.length, prefetch_ms: pref.ms,
      sequential_api_ms: +(performance.now() - tApi0).toFixed(1),
      raw_events: batchWait.data.events,
    };

    out.summary = Object.fromEntries(Object.entries(out.scenarios).map(([k, v]) => [k, {
      fetch_ms: v.fetch_ms ?? null, render_ms: v.render_ms ?? null, total_ms: v.total_ms ?? v.ms ?? v.prefetch_ms ?? null,
    }]));
    mkdirSync(path.dirname(OUT), { recursive: true });
    writeFileSync(OUT, JSON.stringify(out, null, 2), 'utf8');
    console.log(JSON.stringify({ out: path.relative(ROOT, OUT), summary: out.summary }, null, 2));
  } finally {
    try { if (ws) ws.close(); } catch { /* ignore */ }
    for (const p of [browserProc, gateway, server]) {
      try { if (p) p.kill(); } catch { /* ignore */ }
    }
    await sleep(500);
    try { rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* ignore */ }
  }
}

main().catch((e) => {
  console.error('diff_perf_probe 失败：' + (e && e.stack || e));
  process.exit(1);
});
