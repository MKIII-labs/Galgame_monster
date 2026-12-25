/**
 * 提问卡等待/响应状态全链路回放（真实浏览器 + 合成 SSE + 可控 /api/agent/answer）。
 *
 * 覆盖：
 *   1. ask 触发：提问卡 + 状态胶囊 + 直播条「模型正在等待你的回答」（tone=wait-user）；
 *   2. 等待用户 16s：不得出现「模型尚未产出思考或正文」，仍保持等待用户文案；
 *   3. 回答提交网络异常：卡片保持可操作，显示「网络异常，回答尚未送达」可重试；
 *   4. 回答提交耗时（延迟）：按钮/状态胶囊进入提交中，不重复提交；成功后卡片只读 + 直播条「已收到回答，模型正在继续…」；
 *   5. 等待模型继续：46s 后显示「模型响应较慢，仍在等待…」（不是未输出），model_wait/model_ready 正常接管；
 *   6. 结果返回：正文落定、直播条消失、无「模型尚未产出」误报；
 *   7. 超时分支：expires_in 到期卡片 timed-out，直播条「回答已超时，模型正在继续…」；随后 error 事件显示实际错误。
 *
 * 用法：node scripts/ask_wait_state_replay.mjs [--out <json>]
 */
import { spawn } from 'node:child_process';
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
const OUT = arg('out', '');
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
    path.join(ROOT, 'runtime', 'bun', exe),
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
      setTimeout(() => { if (this.pending.has(id)) { this.pending.delete(id); reject(new Error('CDP 超时: ' + method)); } }, 30000);
    });
  }
  on(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
}

const SID = 's_ask_wait_replay';
const checks = [];
function check(id, ok, detail) {
  const item = { id, ok: !!ok, detail: detail == null ? '' : String(detail) };
  checks.push(item);
  console.log(`${item.ok ? 'PASS' : 'FAIL'}  ${id}${item.detail ? ' — ' + item.detail : ''}`);
}
function waitExpr(ev, expr, timeout = 5000, interval = 100) {
  return (async () => {
    const end = Date.now() + timeout;
    let last;
    while (Date.now() < end) {
      last = await ev(expr);
      if (last) return last;
      await sleep(interval);
    }
    return last;
  })();
}

async function main() {
  const tmp = mkdtempSync(path.join(tmpdir(), 'gm-ask-wait-'));
  const dataDir = path.join(tmp, 'data');
  mkdirSync(path.join(dataDir, 'sessions'), { recursive: true });
  mkdirSync(path.join(dataDir, 'session_store'), { recursive: true });
  writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({ chat_context_limit: 128000, reminders_enabled: false, reminder_system_enabled: false }));
  writeFileSync(path.join(dataDir, 'user_profile.json'), JSON.stringify({ rules: [] }));
  writeFileSync(path.join(dataDir, 'sessions', 'index.json'), JSON.stringify({ current: SID, order: [SID], deleted: [], saved_at: 1 }));
  writeFileSync(path.join(dataDir, 'session_store', `${SID}.json`), JSON.stringify({
    saved_at: 1,
    session: { id: SID, title: '提问等待状态回放', updated_at: 1, messages: [{ role: 'user', content: '帮我决定一下。' }], use_memory: false, use_profile: false, scene: 'general', agent_enabled: false },
  }));
  let server = null; let browserProc = null; let ws = null;
  const errors = [];
  try {
    const bun = findBun();
    server = spawn(bun.cmd, ['apps/server/src/index.ts'], {
      cwd: path.join(ROOT, 'ts'),
      env: { ...process.env, GM_PORT: '0', GM_TOKEN: 'ask-wait-replay', GM_DATA_DIR: dataDir },
      shell: bun.shell, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let log = '';
    const port = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('服务启动超时\n' + log)), 60000);
      server.stdout.on('data', (d) => { log += d.toString(); const m = /serving (\d+)/.exec(log); if (m) { clearTimeout(timer); resolve(Number(m[1])); } });
      server.stderr.on('data', (d) => { log += d.toString(); });
      server.on('exit', (code) => { clearTimeout(timer); reject(new Error(`服务提前退出（${code}）\n${log}`)); });
    });
    const browser = findBrowser();
    const profile = mkdtempSync(path.join(tmp, 'edge-'));
    const edgePort = 9450 + (process.pid % 200);
    browserProc = spawn(browser, [
      '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--disable-extensions',
      `--user-data-dir=${profile}`, `--remote-debugging-port=${edgePort}`, '--window-size=1280,1000',
      `http://127.0.0.1:${port}/`,
    ], { stdio: 'ignore' });
    let target = null;
    for (let i = 0; i < 100; i += 1) {
      await sleep(250);
      try {
        const list = await (await fetch(`http://127.0.0.1:${edgePort}/json/list`)).json();
        target = list.find((t) => t.type === 'page' && t.url.startsWith('http://127.0.0.1'));
        if (target) break;
      } catch { /* 等待浏览器 */ }
    }
    if (!target) throw new Error('未连接到浏览器调试目标');
    ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((res, rej) => { ws.addEventListener('open', res); ws.addEventListener('error', () => rej(new Error('WebSocket 连接失败'))); });
    const cdp = new CDP(ws);
    cdp.on((msg) => {
      if (msg.method === 'Runtime.exceptionThrown') errors.push(String(msg.params.exceptionDetails.exception?.description || msg.params.exceptionDetails.text));
      else if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') errors.push('console: ' + msg.params.args.map((a) => a.value || a.description || '').join(' '));
    });
    await cdp.send('Runtime.enable'); await cdp.send('Page.enable');
    await sleep(500);
    const ev = async (expression) => {
      const r = await cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text || 'evaluate 失败');
      return r.result ? r.result.value : undefined;
    };
    for (let i = 0; i < 80; i += 1) {
      if (await ev(`typeof state !== 'undefined' && !!state.sessions && !!state.sessions.current && typeof streamChat === 'function'`)) break;
      await sleep(250);
    }
    // 安装可控 SSE / 回答 API / 时间偏移（用于免等待验证 15s、45s 阈值）
    await ev(`(() => {
      window.__askTest = { ctrl: null, done: false, answerMode: 'ok', releaseAnswer: null, origNow: Date.now, offset: 0 };
      Date.now = () => window.__askTest.origNow() + window.__askTest.offset;
      const enc = new TextEncoder();
      const orig = window.fetch.bind(window);
      window.fetch = function (url, opts) {
        const u = String(url);
        if (u === '/api/chat') {
          window.__askTest.ctrl = null;
          const stream = new ReadableStream({
            start(c) {
              window.__askTest.ctrl = {
                push: (o) => { try { c.enqueue(enc.encode('data: ' + JSON.stringify(o) + '\\n\\n')); } catch (e) {} },
                close: () => { try { c.close(); } catch (e) {} },
              };
            },
          });
          return Promise.resolve(new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } }));
        }
        if (u.includes('/api/agent/answer')) {
          const mode = window.__askTest.answerMode || 'ok';
          if (mode === 'fail') return Promise.reject(new TypeError('Failed to fetch'));
          if (mode === 'defer') {
            return new Promise((resolve) => {
              window.__askTest.releaseAnswer = () => resolve(new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
            });
          }
          return Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
        }
        if (u.includes('/api/agent/ask/dismiss')) {
          return Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
        }
        return orig(url, opts);
      };
      return true;
    })()`);
    const push = async (o, wait = 80) => {
      await ev(`(() => { const c = window.__askTest.ctrl; if (c) c.push(${JSON.stringify(o)}); return !!c; })()`);
      await sleep(wait);
    };
    const liveState = () => ev(`JSON.stringify((() => {
      const bar = document.querySelector('#chat .msg.ai[data-live] .live-bar');
      const text = bar ? (bar.querySelector('.live-text') || {}).textContent || '' : '';
      const sec = bar ? (bar.querySelector('.live-sec') || {}).textContent || '' : '';
      const row = document.querySelector('#chat .msg.ai[data-live]');
      const raw = row ? (row._raw || '') : '';
      const domText = row ? [...row.querySelectorAll('.content')].map((n) => n.textContent || '').join('') : '';
      const warn = row ? [...row.querySelectorAll('.msg-warn')].map((n) => n.textContent).join(' | ') : '';
      return { text, sec, tone: bar ? bar.dataset.tone || '' : '', warn, raw: (raw || domText).slice(0, 200) };
    })())`);
    const cardState = () => ev(`JSON.stringify((() => {
      const card = document.querySelector('#chat .ask-card');
      if (!card) return { exists: false };
      const wait = card.querySelector('.ask-wait');
      const btn = card.querySelector('.ask-send');
      return {
        exists: true,
        done: card.dataset.done === '1',
        timedOut: card.classList.contains('timed-out'),
        submitting: card.classList.contains('is-submitting'),
        waitText: wait ? wait.textContent : '',
        waitBusy: !!(wait && wait.classList.contains('is-busy')),
        waitError: !!(wait && wait.classList.contains('is-error')),
        waitExpired: !!(wait && wait.classList.contains('is-expired')),
        waitAnim: wait ? getComputedStyle(wait, '::before').animationName : '',
        sendText: btn ? btn.textContent : '',
        sendDisabled: !!(btn && btn.disabled),
        doneNote: (card.querySelector('.ask-done-note') || {}).textContent || '',
      };
    })())`);

    // ---------- 场景一：正常问答全链路 ----------
    await ev(`(() => { window.__askDone = false; window.__askRun = streamChat({ content: '帮我决定一下。' }, null, null, { sid: ${JSON.stringify(SID)} }).finally(() => { window.__askDone = true; }); return true; })()`);
    await waitExpr(ev, `!!window.__askTest.ctrl`, 5000);
    await push({ type: 'step', n: 1 }, 60);
    await push({ type: 'ask', qid: 'q_ask_replay', expires_in: 60, questions: [{ question: '选 A 还是 B？', options: ['A', 'B'] }] }, 200);
    const sAsk = JSON.parse(await liveState());
    const cAsk = JSON.parse(await cardState());
    check('ask_wait_trigger', cAsk.exists && !cAsk.done && cAsk.waitText === '等待你的回答'
      && cAsk.waitAnim === 'askWaitSpin' && sAsk.text === '模型正在等待你的回答'
      && sAsk.tone === 'wait-user' && !sAsk.warn && !/尚未产出|未输出/.test(sAsk.raw + sAsk.warn),
    JSON.stringify({ card: cAsk.waitText, anim: cAsk.waitAnim, live: sAsk.text, tone: sAsk.tone }));

    // 模拟用户思考 16s：等待用户态不得被“模型尚未产出”覆盖
    // 注意：时间偏移同时会影响连接空闲判断，这里先补一条 tick（后端真实等待时每 5s 也会发）
    await ev(`window.__askTest.offset = 16000`);
    await push({ type: 'tick' }, 80);
    await sleep(1250);
    const sWait16 = JSON.parse(await liveState());
    const cWait16 = JSON.parse(await cardState());
    check('ask_wait_user_16s_no_false_idle', sWait16.text === '模型正在等待你的回答'
      && !/尚未产出|未输出/.test(sWait16.raw + sWait16.warn) && !sWait16.warn && !cWait16.done,
    JSON.stringify({ live: sWait16.text, warn: sWait16.warn }));
    await ev(`window.__askTest.offset = 0`);

    // 提交回答：先模拟网络异常（保持可操作），再模拟延迟提交（提交中状态 → 成功）
    await ev(`window.__askTest.answerMode = 'fail'`);
    await ev(`(() => { const b = document.querySelector('#chat .ask-card .ask-send'); b.click(); return true; })()`);
    await sleep(250);
    const cFail = JSON.parse(await cardState());
    const sFail = JSON.parse(await liveState());
    check('ask_answer_network_error_keeps_card', cFail.exists && !cFail.done && cFail.waitError
      && /网络异常|尚未送达/.test(cFail.waitText) && !cFail.sendDisabled && cFail.sendText === '提交'
      && sFail.text === '模型正在等待你的回答',
    JSON.stringify({ wait: cFail.waitText, btn: cFail.sendText, live: sFail.text }));

    await ev(`window.__askTest.answerMode = 'defer'`);
    await ev(`(() => { const b = document.querySelector('#chat .ask-card .ask-send'); b.click(); return true; })()`);
    await sleep(200);
    const cBusy = JSON.parse(await cardState());
    check('ask_answer_submitting_feedback', cBusy.exists && cBusy.submitting && cBusy.waitBusy
      && cBusy.waitText === '正在提交你的回答…' && cBusy.sendDisabled && cBusy.sendText === '提交中…',
    JSON.stringify(cBusy));
    await ev(`(() => { if (window.__askTest.releaseAnswer) window.__askTest.releaseAnswer(); return true; })()`);
    await waitExpr(ev, `(() => { const c = document.querySelector('#chat .ask-card'); return !!(c && c.dataset.done === '1'); })()`, 3000);
    const cDone = JSON.parse(await cardState());
    const sModel0 = JSON.parse(await liveState());
    check('ask_answer_done_wait_model', cDone.exists && cDone.done && /已提交回答，模型正在继续…/.test(cDone.doneNote)
      && sModel0.text === '已收到回答，模型正在继续…' && sModel0.tone === 'wait-model',
    JSON.stringify({ note: cDone.doneNote, live: sModel0.text, tone: sModel0.tone }));

    // 模拟模型继续耗时 46s：应显示“响应较慢”而不是“模型尚未产出”
    await ev(`window.__askTest.offset = 46000`);
    await push({ type: 'tick' }, 80);
    await sleep(1250);
    const sSlow = JSON.parse(await liveState());
    check('ask_wait_model_slow_copy', sSlow.text === '模型响应较慢，仍在等待…'
      && !/尚未产出|未输出/.test(sSlow.raw + sSlow.warn) && !sSlow.warn,
    JSON.stringify({ live: sSlow.text, sec: sSlow.sec }));
    await ev(`window.__askTest.offset = 0`);

    // 模型实际请求阶段 / 结果返回
    await push({ type: 'model_wait', timeout: 60 }, 150);
    const sUpstream = JSON.parse(await liveState());
    check('ask_model_wait_event_copy', sUpstream.text === '等待上游响应…' && /60/.test(sUpstream.sec),
      JSON.stringify(sUpstream));
    await push({ type: 'model_ready' }, 100);
    await push({ type: 'delta', text: '已按 A 方案继续处理。' }, 450);
    const sDelta = JSON.parse(await liveState());
    check('ask_result_delta_rendered', /已按 A 方案继续处理/.test(sDelta.raw)
      && !/尚未产出|未输出/.test(sDelta.raw + sDelta.warn),
    JSON.stringify({ raw: sDelta.raw.slice(0, 80) }));
    const ANSWER = '已按 A 方案继续处理。';
    await push({
      type: 'done',
      session_patch: { sid: SID, msg_idx: 1, msg_total: 2, updated_at: Date.now() / 1000 },
      blocks: [{ kind: 'text', text: ANSWER, role: 'answer', rv: 7, ts: 1 }],
      tools: [],
      message: { role: 'assistant', content: ANSWER, blocks: [{ kind: 'text', text: ANSWER, role: 'answer', rv: 7, ts: 1 }], tools: [] },
    }, 250);
    await ev(`window.__askTest.ctrl.close()`);
    for (let i = 0; i < 60; i += 1) { if (await ev(`!!window.__askDone`)) break; await sleep(100); }
    const afterDone = await ev(`JSON.stringify((() => {
      const rows = [...document.querySelectorAll('#chat .msg.ai')];
      const last = rows[rows.length - 1];
      return { liveBar: !!document.querySelector('#chat .live-bar'), text: last ? last.textContent : '', warn: last ? [...last.querySelectorAll('.msg-warn')].map((n) => n.textContent).join(' | ') : '' };
    })())`);
    const ad = JSON.parse(afterDone);
    check('ask_result_done_clean', !ad.liveBar && /已按 A 方案继续处理/.test(ad.text)
      && !/尚未产出|未输出|模型未输出/.test(ad.text + ad.warn),
    afterDone);

    // ---------- 场景二：提问超时 + 模型错误分支 ----------
    await ev(`(() => { window.__askDone2 = false; window.__askRun2 = streamChat({ content: '再来一次。' }, null, null, { sid: ${JSON.stringify(SID)} }).finally(() => { window.__askDone2 = true; }); return true; })()`);
    await waitExpr(ev, `!!window.__askTest.ctrl`, 5000);
    await push({ type: 'step', n: 1 }, 60);
    await push({ type: 'ask', qid: 'q_ask_timeout', expires_in: 1, questions: [{ question: '这次不回答会怎样？', options: ['A'] }] }, 150);
    await sleep(1300);
    const cTimeout = JSON.parse(await cardState());
    const sTimeout = JSON.parse(await liveState());
    check('ask_timeout_card_and_live_wait', cTimeout.exists && cTimeout.timedOut && cTimeout.waitExpired
      && /已超时/.test(cTimeout.waitText) && sTimeout.text === '回答已超时，模型正在继续…'
      && sTimeout.tone === 'wait-model', JSON.stringify({ card: cTimeout.waitText, live: sTimeout.text }));
    await push({ type: 'error', message: '上游响应超时（60s）' }, 200);
    const sErr = JSON.parse(await liveState());
    check('ask_model_timeout_error_surfaced', /上游响应超时/.test(sErr.text) || /上游响应超时/.test(sErr.raw),
      JSON.stringify(sErr));
    await ev(`window.__askTest.ctrl.close()`);
    for (let i = 0; i < 40; i += 1) { if (await ev(`!!window.__askDone2`)) break; await sleep(100); }

    const realErrors = errors.filter((e) => !/Failed to fetch/.test(e));
    check('ask_replay_no_unexpected_errors', realErrors.length === 0, realErrors.join(' | ').slice(0, 400));
    const failed = checks.filter((c) => !c.ok).length;
    const summary = { total: checks.length, passed: checks.length - failed, failed, checks, errors: realErrors };
    if (OUT) {
      const outPath = path.resolve(ROOT, OUT);
      mkdirSync(path.dirname(outPath), { recursive: true });
      writeFileSync(outPath, JSON.stringify(summary, null, 2), 'utf8');
    }
    console.log(`\n${failed ? 'FAIL' : 'ok'}  ask-wait-state-replay: ${summary.passed}/${summary.total} 通过`);
    process.exitCode = failed ? 1 : 0;
  } finally {
    try { if (ws) ws.close(); } catch { /* ignore */ }
    try { if (browserProc) browserProc.kill(); } catch { /* ignore */ }
    try { if (server) server.kill(); } catch { /* ignore */ }
    await sleep(150);
    try { if (existsSync(tmp)) rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}
main().catch((err) => {
  console.error(err);
  process.exit(2);
});
