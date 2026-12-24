/**
 * Agent 长线流式「后台断线自动恢复」真链路回放。
 *
 * 链路：真 TS 后端 + mock OpenAI 上游 + 迁移网关 + 真实浏览器（Edge/Chrome headless）。
 * 场景：
 *   1. 发送 Agent 长输出请求，等流式正文出现；
 *   2. 切到其他窗口（页面隐藏），中断网关模拟挂机 / 休眠 / 网络断线，TS 后台任务继续跑；
 *   3. 断线期间：不得把 TypeError / 请求失败写进正文，旧历史与新用户消息保留，
 *      半截回答或「正在自动恢复…」提示仍在；
 *   4. 网关恢复后自动重连并最终落库：旧历史不丢、新用户消息与完整助手回复自动出现，
 *      不需要刷新页面，且与服务端落库内容一致。
 *
 * 用法：node scripts/stream_reconnect_replay.mjs
 */
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TOKEN = 'stream-reconnect-replay';
const SID = 's_stream_reconnect_replay';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const BROWSERS = [
  process.env.CHROME_PATH, process.env.EDGE_PATH,
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
].filter(Boolean);
function findBrowser() {
  const p = BROWSERS.find((x) => existsSync(x));
  if (!p) throw new Error('未找到 Edge/Chrome');
  return p;
}
function findBun() {
  const exe = process.platform === 'win32' ? 'bun.exe' : 'bun';
  const candidates = [
    process.env.BUN_PATH,
    process.versions.bun ? process.execPath : '',
    process.platform === 'win32' ? path.join(process.env.APPDATA || '', 'npm', 'node_modules', 'bun', 'bin', exe) : '',
    path.join(process.env.USERPROFILE || '', '.bun', 'bin', exe),
  ].filter(Boolean);
  for (const c of candidates) {
    if (existsSync(c)) return { cmd: c, shell: false };
  }
  return { cmd: 'bun', shell: process.platform === 'win32' };
}
class CDP {
  constructor(ws) {
    this.ws = ws; this.id = 0; this.pending = new Map(); this.errors = [];
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data));
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message)); else resolve(msg.result);
        return;
      }
      if (msg.method === 'Runtime.exceptionThrown') {
        const d = msg.params.exceptionDetails || {};
        this.errors.push('EX: ' + String(d.exception?.description || d.text || '').slice(0, 800));
      } else if (msg.method === 'Runtime.consoleAPICalled' && ['error', 'warning'].includes(msg.params.type)) {
        const text = (msg.params.args || []).map((a) => a.value ?? a.description ?? '').join(' ').slice(0, 800);
        if (!text.includes('[自主推送]')) this.errors.push(msg.params.type + ': ' + text);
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
async function freePort() {
  const s = createServer();
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  const p = s.address().port;
  await new Promise((r) => s.close(r));
  return p;
}

const history = [
  { role: 'user', content: '旧问题一' },
  { role: 'assistant', content: '旧回答一', done_at: 1 },
  { role: 'user', content: '旧问题二' },
  { role: 'assistant', content: '旧回答二', done_at: 1 },
];

async function main() {
  const tmp = mkdtempSync(path.join(tmpdir(), 'gm-stream-reconnect-'));
  const dataDir = path.join(tmp, 'data');
  mkdirSync(path.join(dataDir, 'sessions'), { recursive: true });
  mkdirSync(path.join(dataDir, 'session_store'), { recursive: true });
  writeFileSync(path.join(dataDir, 'user_profile.json'), JSON.stringify({ rules: [] }));

  let streamSeq = 0;
  const mock = createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    let body = {};
    try { body = JSON.parse(raw); } catch { /* ignore */ }
    if (body.stream !== true) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        choices: [{ message: { role: 'assistant', content: '后台输出测试' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 },
      }));
      return;
    }
    const seq = streamSeq++;
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache' });
    const enc = (o) => `data: ${JSON.stringify(o)}\n\n`;
    try {
      const mainStream = seq === 0;
      const chunks = mainStream ? 80 : 1;
      for (let i = 0; i < chunks; i++) {
        const piece = mainStream ? `第 ${i + 1} 段：这是 agent 长线输出的正文内容，用来模拟长时间流式生成。\n` : '收尾总结。';
        res.write(enc({ choices: [{ delta: { content: piece } }] }));
        await sleep(mainStream ? 140 : 5);
      }
      res.write(enc({
        choices: [{ delta: {}, finish_reason: 'stop' }],
        usage: { prompt_tokens: 20, completion_tokens: chunks, total_tokens: 20 + chunks },
      }));
      res.write('data: [DONE]\n\n');
      res.end();
    } catch {
      try { res.end(); } catch { /* ignore */ }
    }
  });
  await new Promise((r) => mock.listen(0, '127.0.0.1', r));
  const mockPort = mock.address().port;

  writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({
    chat_api_key: 'test-key', chat_url: `http://127.0.0.1:${mockPort}`, chat_model: 'test-model',
    chat_kind: 'openai', chat_context_limit: 128000, chat_reserve_output: 1024, chat_max_tokens: 0,
    chat_output_window_ratio: 0.25, chat_think_enabled: false, search_enabled: false,
    chat_fallback: [], chat_presets: {}, usage_daily_tokens: 0, history_process_keep_turns: 0,
    history_process_digest: 0, agent_acceptance_review: false, agent_acceptance_enabled: false,
    agent_plan_review: false, agent_plan_enabled: false, agent_explore_enabled: false,
    agent_auto_route: false, agent_auto_review: false, agent_auto_continue: 0,
    session_memory_enabled: false, reminders_enabled: false, reminder_system_enabled: false,
    chat_stream_idle_timeout: 0, chat_stream_stall_timeout: 0,
  }));
  writeFileSync(path.join(dataDir, 'sessions', 'index.json'), JSON.stringify({
    current: SID, order: [SID], deleted: [], saved_at: 1,
  }));
  writeFileSync(path.join(dataDir, 'session_store', `${SID}.json`), JSON.stringify({
    saved_at: 1,
    session: {
      id: SID, title: '断线恢复回放', updated_at: 1,
      use_memory: false, use_profile: false, scene: 'general', sandbox: 'C:/tmp',
      agent_enabled: true, approval_mode: 'full', messages: history,
    },
  }));

  const bun = findBun();
  const gwPort = await freePort();
  let tsPort = 0;
  let server = null; let gateway = null; let browserProc = null; let ws = null;
  const startGateway = async () => {
    gateway = spawn(bun.cmd, ['run', 'apps/gateway/src/index.ts'], {
      cwd: path.join(ROOT, 'ts'),
      env: { ...process.env, GM_GATEWAY_PORT: String(gwPort), GM_TS_PORT: String(tsPort), GM_TS_TOKEN: TOKEN },
      shell: bun.shell, stdio: ['ignore', 'pipe', 'pipe'],
    });
    await waitLine(gateway, /serving (\d+)/, 15000, '网关');
  };
  try {
    server = spawn(bun.cmd, ['apps/server/src/index.ts'], {
      cwd: path.join(ROOT, 'ts'),
      env: { ...process.env, GM_PORT: '0', GM_TOKEN: TOKEN, GM_DATA_DIR: dataDir },
      shell: bun.shell, stdio: ['ignore', 'pipe', 'pipe'],
    });
    tsPort = await waitLine(server, /serving (\d+)/, 60000, 'TS 服务');
    await startGateway();

    const edgePort = await freePort();
    browserProc = spawn(findBrowser(), [
      '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
      '--disable-extensions', `--user-data-dir=${path.join(tmp, 'edge')}`,
      `--remote-debugging-port=${edgePort}`, '--window-size=1280,1000',
      `http://127.0.0.1:${gwPort}/`,
    ], { stdio: 'ignore' });
    let target = null;
    for (let i = 0; i < 80; i += 1) {
      await sleep(250);
      try {
        const list = await (await fetch(`http://127.0.0.1:${edgePort}/json/list`)).json();
        target = list.find((t) => t.type === 'page' && t.url.startsWith(`http://127.0.0.1:${gwPort}`));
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
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text || 'evaluate 失败');
      return r.result?.value;
    };
    const snap = async () => JSON.parse(await ev(`JSON.stringify((() => {
      const rows = [...document.querySelectorAll('#chat .msg')];
      const live = document.querySelector('#chat .msg.ai[data-live]');
      return {
        rows: rows.map((r) => ({
          role: r.classList.contains('user') ? 'user' : 'ai',
          idx: r.dataset.idx ?? null,
          live: r.dataset.live ?? null,
          text: String(r.textContent || '').replace(/\\s+/g, ' ').trim(),
          raw: typeof r._raw === 'string' ? r._raw : '',
          reconnectNote: !!r.querySelector('.reconnect-note'),
        })),
        bodyText: String((document.querySelector('#chat') || {}).textContent || ''),
        live: live ? {
          raw: typeof live._raw === 'string' ? live._raw : '',
          text: String(live.textContent || ''),
          reconnectNote: !!live.querySelector('.reconnect-note'),
        } : null,
        streaming: typeof isStreaming === 'function' ? isStreaming() : null,
        msgCount: ((curSession() || {}).messages || []).length,
      };
    })())`));

    // 等应用就绪
    for (let i = 0; i < 80; i += 1) {
      await sleep(250);
      let ready = false;
      try {
        ready = await ev(`typeof state !== 'undefined' && !!state.config && !!document.querySelector('#btn-send') && typeof sendMessage === 'function' && !!state.sessions`);
      } catch { /* 加载中 */ }
      if (ready) break;
    }
    await ev(`(() => {
      const i = document.querySelector('#input');
      i.value = '请帮我做一次长线分析，慢慢输出。';
      i.dispatchEvent(new Event('input', { bubbles: true }));
      sendMessage().catch(() => {});
      return true;
    })()`);
    let sawLive = false;
    for (let i = 0; i < 100; i += 1) {
      await sleep(200);
      const info = JSON.parse(await ev(`JSON.stringify((() => {
        const L = state.live && state.live[state.sessions.current];
        return { liveLen: L ? String(L.text || '').length : 0, streaming: isStreaming(), rows: document.querySelectorAll('#chat .msg').length };
      })())`));
      if (info.liveLen > 80 && info.streaming) { sawLive = true; break; }
      if (!info.streaming && info.rows > history.length + 1) break;
    }
    if (!sawLive) throw new Error('未进入流式输出基线');

    // 切到其他窗口
    try {
      const t2 = await (await fetch(`http://127.0.0.1:${edgePort}/json/new?about:blank`, { method: 'PUT' })).json();
      const ws2 = new WebSocket(t2.webSocketDebuggerUrl);
      await new Promise((r) => ws2.addEventListener('open', r));
      const other = new CDP(ws2);
      await other.send('Page.bringToFront');
      await sleep(500);
    } catch { /* 没有第二页时仅断网 */ }

    // 网关中断模拟后台挂机 / 休眠断线
    try { gateway.kill(); } catch { /* ignore */ }
    await sleep(900);
    const offline = await snap();
    await sleep(1300);
    await startGateway();
    await cdp.send('Page.bringToFront');

    // 等最终回复自动出现（不刷新页面）
    let final = null;
    for (let i = 0; i < 30; i += 1) {
      await sleep(1000);
      const s = await snap();
      if (!s.streaming && s.rows.some((r) => r.role === 'ai' && r.idx !== null && r.raw.length > 1000)) {
        final = s;
        break;
      }
    }
    if (!final) final = await snap();
    const serverState = JSON.parse(await ev(`(async () => {
      const r = await fetch('/api/state', { headers: authHeaders() });
      const d = await r.json();
      const s = (d.sessions.sessions || []).find((x) => x.id === state.sessions.current) || {};
      return JSON.stringify({ total: s.msg_total, msgs: (s.messages || []).map((m) => ({ role: m.role, len: String(m.content || '').length })) });
    })()`));

    const checks = {
      baselineStreamed: sawLive,
      offlineHasUser: offline.rows.some((r) => r.role === 'user' && r.text.includes('请帮我做一次长线分析')),
      offlineHistoryKept: offline.rows.some((r) => r.text.includes('旧回答一')) && offline.rows.some((r) => r.text.includes('旧回答二')),
      offlineNoRawError: !/TypeError|Failed to fetch|请求失败/.test(offline.bodyText),
      offlinePartialKept: !!(offline.live && (offline.live.raw.includes('第 1 段') || offline.live.raw.includes('第 2 段'))),
      offlineReconnectHint: !!(offline.live && offline.live.reconnectNote),
      finalNotStreaming: final.streaming === false,
      finalHistoryKept: final.rows.some((r) => r.text.includes('旧回答一')) && final.rows.some((r) => r.text.includes('旧回答二')),
      finalUserKept: final.rows.some((r) => r.role === 'user' && r.text.includes('请帮我做一次长线分析')),
      finalAnswerVisible: final.rows.some((r) => r.role === 'ai' && r.raw.includes('第 1 段') && r.raw.includes('第 80 段')),
      finalNoLiveRow: !final.rows.some((r) => r.live === '1'),
      finalMatchesServer: serverState.total === history.length + 2
        && serverState.msgs[serverState.msgs.length - 1].role === 'assistant'
        && serverState.msgs[serverState.msgs.length - 1].len > 2000,
      noPageErrors: cdp.errors.length === 0,
    };
    const pass = Object.values(checks).every(Boolean);
    console.log((pass ? '流式断线恢复回放：PASS' : '流式断线恢复回放：FAIL') + '\n' + JSON.stringify(checks, null, 2));
    if (!pass) {
      console.log('offline=', JSON.stringify(offline));
      console.log('final=', JSON.stringify(final));
      console.log('serverState=', JSON.stringify(serverState));
      console.log('errors=', JSON.stringify(cdp.errors));
      process.exitCode = 1;
    }
  } finally {
    try { mock.close(); } catch { /* ignore */ }
    try { ws?.close(); } catch { /* ignore */ }
    try { browserProc?.kill(); } catch { /* ignore */ }
    try { gateway?.kill(); } catch { /* ignore */ }
    try { server?.kill(); } catch { /* ignore */ }
    setTimeout(() => { try { rmSync(tmp, { recursive: true, force: true, maxRetries: 2 }); } catch { /* ignore */ } }, 800);
  }
}
main().catch((e) => { console.error(e); process.exit(1); });
