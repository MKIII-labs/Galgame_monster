/**
 * 前端流式稳定性回放（零 npm 依赖，临时数据目录，不触碰真实 data/）。
 *
 * 覆盖：
 *  1. 合成 SSE 异常帧（坏 JSON / 非对象 / 未知事件 / error）后正常收尾；
 *  2. 流中途断开（无 done）后的自动恢复与状态收敛；
 *  3. 子代理进行中收流后的定时器 / DOM 清理；
 *  4. 生成中再次发送 → 进入队列，首轮结束后自动发送；
 *  5. 全程检查 console error / 未捕获异常、活定时器数量、残留 live DOM。
 *
 * 用法：node scripts/stability_replay.mjs [--out <json>] [--keep]
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
};
const OUT = path.resolve(ROOT, arg('out', 'docs/stability-audit-20261220/replay-metrics.json'));
const KEEP = process.argv.includes('--keep');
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
        if (this.pending.has(id)) { this.pending.delete(id); reject(new Error(`CDP 超时: ${method}`)); }
      }, 30000);
    });
  }
  on(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
}

const SID = 's_stability_replay';
const fixture = {
  saved_at: 1,
  session: {
    id: SID, title: '稳定性回放', updated_at: 1,
    use_memory: false, use_profile: false, scene: 'general', sandbox: '', agent_enabled: false,
    messages: [
      { role: 'user', content: '你好' },
      { role: 'assistant', content: '你好，我在。' },
    ],
  },
};

async function main() {
  const tmp = mkdtempSync(path.join(tmpdir(), 'gm-stability-replay-'));
  const dataDir = path.join(tmp, 'data');
  mkdirSync(path.join(dataDir, 'sessions'), { recursive: true });
  mkdirSync(path.join(dataDir, 'session_store'), { recursive: true });
  writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({
    chat_api_key: 'replay-key',
    chat_url: 'http://127.0.0.1:9',
    chat_model: 'replay-model',
    chat_context_limit: 128000,
    reminders_enabled: false,
    reminder_system_enabled: false,
    storage_auto_prune: false,
  }));
  writeFileSync(path.join(dataDir, 'sessions', 'index.json'), JSON.stringify({
    current: SID, order: [SID], deleted: [], saved_at: 1,
  }));
  writeFileSync(path.join(dataDir, 'session_store', `${SID}.json`), JSON.stringify(fixture));

  let server = null; let browserProc = null; let ws = null;
  const checks = {};
  const metrics = {};
  const errors = [];
  try {
    const bun = findBun();
    server = spawn(bun.cmd, ['apps/server/src/index.ts'], {
      cwd: path.join(ROOT, 'ts'),
      env: { ...process.env, GM_PORT: '0', GM_TOKEN: 'stability-replay', GM_DATA_DIR: dataDir },
      shell: bun.shell, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let slog = '';
    const port = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('服务启动超时\n' + slog)), 60000);
      server.stdout.on('data', (d) => {
        slog += d.toString();
        const m = /serving (\d+)/.exec(slog);
        if (m) { clearTimeout(timer); resolve(Number(m[1])); }
      });
      server.stderr.on('data', (d) => { slog += d.toString(); });
      server.on('exit', (code) => { clearTimeout(timer); reject(new Error(`服务提前退出（${code}）\n${slog}`)); });
    });

    const browser = findBrowser();
    const profile = mkdtempSync(path.join(tmpdir(), 'gm-stability-edge-'));
    const edgePort = 9200 + (process.pid % 500);
    browserProc = spawn(browser, [
      '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
      '--disable-extensions', '--autoplay-policy=no-user-gesture-required',
      `--user-data-dir=${profile}`, `--remote-debugging-port=${edgePort}`,
      '--window-size=1280,1000', `http://127.0.0.1:${port}/`,
    ], { stdio: 'ignore' });
    let target = null;
    for (let i = 0; i < 80; i += 1) {
      await sleep(250);
      try {
        const list = await (await fetch(`http://127.0.0.1:${edgePort}/json/list`)).json();
        target = list.find((t) => t.type === 'page' && t.url.startsWith('http://127.0.0.1'));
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
    cdp.on((msg) => {
      if (msg.method === 'Runtime.exceptionThrown') {
        errors.push('exception: ' + String(msg.params.exceptionDetails.exception?.description || msg.params.exceptionDetails.text));
      } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
        errors.push('console.error: ' + msg.params.args.map((a) => a.value || a.description || '').join(' '));
      }
    });
    await cdp.send('Runtime.enable');
    await cdp.send('Page.enable');
    await sleep(4200);

    const evalJs = async (expression) => {
      const r = await cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text || 'evaluate 失败');
      return r.result?.value;
    };

    // 计时器埋点：统计测试期间新建且未释放的 interval / timeout
    await evalJs(`(() => {
      const st = window.__stability = { intervals: new Map(), timeouts: new Map() };
      const rawSI = window.setInterval.bind(window), rawCI = window.clearInterval.bind(window);
      const rawST = window.setTimeout.bind(window), rawCT = window.clearTimeout.bind(window);
      window.setInterval = function (fn, ms, ...args) {
        const id = rawSI(fn, ms, ...args);
        st.intervals.set(id, Number(ms) || 0);
        return id;
      };
      window.clearInterval = function (id) { st.intervals.delete(id); return rawCI(id); };
      window.setTimeout = function (fn, ms, ...args) {
        const id = rawST(typeof fn === 'function'
          ? function (...a) { st.timeouts.delete(id); return fn.apply(this, a); }
          : fn, ms, ...args);
        st.timeouts.set(id, Number(ms) || 0);
        return id;
      };
      window.clearTimeout = function (id) { st.timeouts.delete(id); return rawCT(id); };
      window.__timerSnapshot = () => ({
        intervals: [...st.intervals.values()],
        timeouts: [...st.timeouts.values()],
      });
    })()`);
    await sleep(300);
    const baseline = JSON.parse(await evalJs('JSON.stringify(window.__timerSnapshot())'));

    // 假 SSE：/api/chat 返回可控流；/api/chat/attach 返回 404（模拟任务已结束）
    await evalJs(`(() => {
      window.__sim = { streams: [] };
      const orig = window.fetch.bind(window);
      window.fetch = function (url, opts) {
        const u = String(url);
        if (u === '/api/chat') {
          const enc = new TextEncoder();
          const stream = new ReadableStream({
            start(c) {
              window.__sim.streams.push({
                pushRaw: (raw) => { try { c.enqueue(enc.encode(raw)); } catch (e) { /* 已关闭 */ } },
                push: (ev) => { try { c.enqueue(enc.encode('data: ' + JSON.stringify(ev) + '\\n\\n')); } catch (e) { /* 已关闭 */ } },
                close: () => { try { c.close(); } catch (e) { /* 已关闭 */ } },
              });
            },
          });
          return Promise.resolve(new Response(stream, {
            status: 200, headers: { 'Content-Type': 'text/event-stream' },
          }));
        }
        if (u === '/api/chat/attach') {
          return Promise.resolve(new Response(JSON.stringify({ ok: false, error: 'no job' }), {
            status: 404, headers: { 'Content-Type': 'application/json' },
          }));
        }
        return orig(url, opts);
      };
    })()`);

    const streamCount = () => evalJs('window.__sim.streams.length');
    const push = async (idx, ev, wait = 45) => {
      await evalJs(`window.__sim.streams[${idx}].push(${JSON.stringify(ev)})`);
      await sleep(wait);
    };
    const pushRaw = async (idx, raw, wait = 45) => {
      await evalJs(`window.__sim.streams[${idx}].pushRaw(${JSON.stringify(raw)})`);
      await sleep(wait);
    };
    const closeStream = async (idx, wait = 60) => {
      await evalJs(`window.__sim.streams[${idx}].close()`);
      await sleep(wait);
    };
    const waitIdle = async (ms = 5000) => {
      const end = Date.now() + ms;
      while (Date.now() < end) {
        const busy = await evalJs(`(() => {
          const sid = ${JSON.stringify(SID)};
          return !!(state.streams && state.streams[sid]) || !!(state.streamingSids && state.streamingSids[sid]);
        })()`);
        if (!busy) return true;
        await sleep(120);
      }
      return false;
    };

    // ---------- S1：畸形帧 + error + done ----------
    await evalJs(`(() => { window.__r1 = streamChat({ content: '畸形帧测试' }, null, null, { sid: ${JSON.stringify(SID)} }); })()`);
    await sleep(200);
    let idx = (await streamCount()) - 1;
    await pushRaw(idx, 'data: {bad json\n\n', 30);
    await pushRaw(idx, 'data: 123\n\n', 30);
    await push(idx, { type: 'weird_unknown_event', foo: 1 }, 30);
    await push(idx, { type: 'reasoning', text: '先想一想。' }, 30);
    await push(idx, { type: 'delta', text: '部分输出' }, 60);
    await push(idx, { type: 'error', message: '模拟上游异常' }, 40);
    await push(idx, { type: 'done', stopped: false, blocks: [], tools: [], session_patch: { sid: SID } }, 100);
    await closeStream(idx, 300);
    const idle1 = await waitIdle();
    const s1State = JSON.parse(await evalJs(`JSON.stringify({
      streams: Object.keys(state.streams || {}).length,
      liveBars: document.querySelectorAll('#chat .live-bar').length,
      hosts: document.querySelectorAll('.stream-host').length,
      rows: document.querySelectorAll('#chat .msg.ai').length,
    })`));
    checks.malformedFrameDone = idle1 && s1State.streams === 0 && s1State.hosts === 0 && s1State.liveBars === 0;

    // ---------- S2：断流（无 done）自动恢复 ----------
    await evalJs(`(() => { window.__r2 = streamChat({ content: '断流测试' }, null, null, { sid: ${JSON.stringify(SID)} }); })()`);
    await sleep(200);
    idx = (await streamCount()) - 1;
    await push(idx, { type: 'reasoning', text: '思考中' }, 30);
    await push(idx, { type: 'delta', text: '半截回答' }, 80);
    await evalJs(`window.__sim.streams[${idx}].close()`);
    await sleep(1600);
    const s2State = JSON.parse(await evalJs(`JSON.stringify({
      streams: Object.keys(state.streams || {}).length,
      streaming: Object.keys(state.streamingSids || {}).length,
      hosts: document.querySelectorAll('.stream-host').length,
    })`));
    checks.abruptCloseRecovered = s2State.streams === 0 && s2State.streaming === 0 && s2State.hosts === 0;

    // ---------- S3：子代理卡进行中收尾，定时器应清理 ----------
    await evalJs(`(() => { window.__r3 = streamChat({ content: '子代理清理测试' }, null, null, { sid: ${JSON.stringify(SID)} }); })()`);
    await sleep(200);
    idx = (await streamCount()) - 1;
    await push(idx, { type: 'subagent_start', id: 'sa1', group: '探索小队', role: 'searcher', name: '侦察', ask: '查看文件', depth: 0 }, 80);
    await push(idx, { type: 'subagent_step', id: 'sa1', group: '探索小队', tool: 'read_file', target: 'a.md' }, 60);
    await push(idx, { type: 'delta', text: '答案正文。' }, 60);
    await push(idx, { type: 'done', stopped: false, blocks: [{ kind: 'text', text: '答案正文。' }], tools: [], session_patch: { sid: SID } }, 100);
    await closeStream(idx, 300);
    await waitIdle();
    await sleep(700);
    const after3 = JSON.parse(await evalJs('JSON.stringify(window.__timerSnapshot())'));
    const subTimers = after3.intervals.filter((ms) => ms === 400).length;
    checks.subagentTimerCleared = subTimers === 0;

    // ---------- S4：生成中再次发送 → 排队 → 首轮结束自动发送 ----------
    const before = JSON.parse(await evalJs(`JSON.stringify({
      users: document.querySelectorAll('#chat .msg.user').length,
      streams: window.__sim.streams.length,
    })`));
    await evalJs(`(() => {
      const inp = document.querySelector('#input');
      inp.value = '排队第一问';
      window.__send1 = sendMessage().catch(() => false);
    })()`);
    await sleep(250);
    const afterSend1 = JSON.parse(await evalJs(`JSON.stringify({
      users: document.querySelectorAll('#chat .msg.user').length,
      queue: (typeof sendQueue !== 'undefined' ? sendQueue.length : -1),
      current: state.sessions.current,
    })`));
    const firstStream = (await streamCount()) - 1;
    await push(firstStream, { type: 'delta', text: '第一轮回复' }, 40);
    await evalJs(`(() => {
      const inp = document.querySelector('#input');
      inp.value = '排队第二问';
      window.__send2 = sendMessage().catch(() => false);
    })()`);
    await sleep(250);
    const queued = JSON.parse(await evalJs(`JSON.stringify({
      queue: (typeof sendQueue !== 'undefined' ? sendQueue.length : -1),
      streams: window.__sim.streams.length,
      users: document.querySelectorAll('#chat .msg.user').length,
    })`));
    await push(firstStream, { type: 'done', stopped: false, blocks: [{ kind: 'text', text: '第一轮回复' }], tools: [], session_patch: { sid: SID } }, 100);
    await closeStream(firstStream, 300);
    // 等队列自动发出第二轮
    let secondStream = firstStream;
    for (let i = 0; i < 25; i += 1) {
      secondStream = (await streamCount()) - 1;
      if (secondStream > firstStream) break;
      await sleep(120);
    }
    const sentSecond = secondStream > firstStream;
    if (sentSecond) {
      await push(secondStream, { type: 'delta', text: '第二轮回复' }, 40);
      await push(secondStream, { type: 'done', stopped: false, blocks: [{ kind: 'text', text: '第二轮回复' }], tools: [], session_patch: { sid: SID } }, 100);
      await closeStream(secondStream, 300);
    }
    await waitIdle(5000);
    await sleep(300);
    const after4 = JSON.parse(await evalJs(`JSON.stringify({
      users: document.querySelectorAll('#chat .msg.user').length,
      queue: (typeof sendQueue !== 'undefined' ? sendQueue.length : -1),
      streams: Object.keys(state.streams || {}).length,
      liveBars: document.querySelectorAll('#chat .live-bar').length,
      hosts: document.querySelectorAll('.stream-host').length,
    })`));
    checks.queueWhileStreaming = queued.queue === 1 && queued.streams === before.streams + 1;
    checks.queuedAutoSent = sentSecond && after4.queue === 0 && after4.users === before.users + 2;
    metrics.queue = { afterSend1, queued, after4, sentSecond };

    // 等 settleChatBottom / toast 等一次性定时器跑完再比对活定时器（最多等 15 秒）
    for (let i = 0; i < 30; i += 1) {
      const snap = JSON.parse(await evalJs('JSON.stringify(window.__timerSnapshot())'));
      if (snap.intervals.length <= baseline.intervals.length
          && snap.timeouts.length <= baseline.timeouts.length) break;
      await sleep(500);
    }
    const finalTimers = JSON.parse(await evalJs('JSON.stringify(window.__timerSnapshot())'));
    const baseIntervals = new Set(baseline.intervals);
    const leakedIntervals = finalTimers.intervals.filter((ms) => !baseIntervals.has(ms));
    const intervalCountDelta = finalTimers.intervals.length - baseline.intervals.length;
    const timeoutCountDelta = finalTimers.timeouts.length - baseline.timeouts.length;
    checks.noIntervalLeak = intervalCountDelta <= 0;
    // 页面自身的后台轮询 / SSE 重连等一次性定时器可能仍在等待，允许极少量在途；
    // 流式产生的循环定时器（interval）必须严格归零。
    checks.noTimeoutLeak = timeoutCountDelta <= 2;
    metrics.timersPending = finalTimers;
    checks.noResidualLiveDom = after4.hosts === 0 && after4.liveBars === 0 && after4.streams === 0;
    checks.noConsoleErrors = errors.length === 0;

    metrics.timers = {
      baselineIntervals: baseline.intervals.length,
      finalIntervals: finalTimers.intervals.length,
      baselineTimeouts: baseline.timeouts.length,
      finalTimeouts: finalTimers.timeouts.length,
      leakedIntervals,
      intervalCountDelta,
      timeoutCountDelta,
    };
    metrics.rows = before.users;
    metrics.states = { s1State, s2State };
    metrics.errors = errors;

    const pass = Object.values(checks).every(Boolean);
    const report = { ok: pass, time: new Date().toISOString(), checks, metrics };
    try {
      mkdirSync(path.dirname(OUT), { recursive: true });
      writeFileSync(OUT, JSON.stringify(report, null, 2));
    } catch { /* 输出失败不影响结果 */ }
    console.log((pass ? '稳定性回放：PASS' : '稳定性回放：FAIL') + '\n' + JSON.stringify(report, null, 2));
    if (!pass) process.exitCode = 1;
  } finally {
    try { if (ws) ws.close(); } catch { /* ignore */ }
    try { if (browserProc) browserProc.kill(); } catch { /* ignore */ }
    try { if (server) server.kill(); } catch { /* ignore */ }
    if (!KEEP) {
      try { rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
