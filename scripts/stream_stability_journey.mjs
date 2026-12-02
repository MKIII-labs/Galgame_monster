/**
 * Solo 流式输出稳定性用户旅程测试
 * ------------------------------------------------------------
 * 三个场景各独立跑 N 次（默认 20）：
 *   1. 流式中切到另一个会话再切回
 *   2. 流式中切出当前页面 / 切换浏览器窗口
 *   3. 流式中刷新页面
 *
 * 每次运行都新建独立测试会话，结束后删除；数据写入 JSONL，异常判定基于
 * state.live[sid].text 的增长、后端 /api/state.streaming 与最终落库消息。
 *
 * 用法：
 *   bun scripts/stream_stability_journey.mjs --scenarios all --iterations 20
 *   bun scripts/stream_stability_journey.mjs --scenarios 1 --iterations 1   # 联调
 *
 * 前置：应用已启动（默认 http://127.0.0.1:49780/），本机有 Edge/Chrome。
 */
import { spawn } from 'node:child_process';
import {
  appendFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const argv = process.argv.slice(2);
function arg(name, def) {
  const i = argv.indexOf('--' + name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : def;
}
const APP_PORT = Number(arg('app-port', 49780));
const CDP_PORT = Number(arg('cdp-port', 9447));
const BASE = `http://127.0.0.1:${APP_PORT}/`;
const ITERATIONS = Math.max(1, Number(arg('iterations', 20)));
const SCENARIOS = (() => {
  const raw = String(arg('scenarios', 'all'));
  if (raw === 'all') return [1, 2, 3];
  return raw.split(',').map((x) => Number(x.trim())).filter((x) => x === 1 || x === 2 || x === 3);
})();
const OUT_DIR = path.resolve(arg('out', 'docs/test-reports'));
const PROMPT = arg('prompt', '请逐行输出 1 到 1000 的数字，每行一个，不要解释，不要使用工具，也不要制定计划。');
const STAMP = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+/, '');
const OUT_BASE = path.join(OUT_DIR, `stream-stability-${STAMP}`);
const OUT_JSONL = OUT_BASE + '.jsonl';
const BUDGET_MS = Number(arg('budget', 75)) * 1000;   // 单次 stream 最长观察
const STALL_MS = Number(arg('stall', 12)) * 1000;     // 正文多久不增长判卡住
const ACTION_WAIT_MS = 10 * 1000;

const CANDIDATES = [
  process.env.CHROME_PATH,
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
].filter(Boolean);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function log(...args) {
  console.log(`[${new Date().toISOString().slice(11, 19)}]`, ...args);
}

class CDP {
  constructor(ws, onEvent) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    this.onEvent = onEvent || (() => {});
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
        return;
      }
      if (msg.method) this.onEvent(msg.method, msg.params || {});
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
          reject(new Error('CDP timeout: ' + method));
        }
      }, 30000);
    });
  }
}

const EVENTS = [];
const REQ_URL = new Map();
function pushEvent(obj) {
  EVENTS.push(obj);
  if (EVENTS.length > 30000) EVENTS.splice(0, 10000);
}
function onAppEvent(method, p) {
  const ts = Date.now();
  if (method === 'Network.requestWillBeSent') {
    const url = String(p.request?.url || '');
    if (url.includes('/api/chat') || url.includes('/api/state') || url.includes('/api/session')) {
      REQ_URL.set(p.requestId, url);
    }
    return;
  }
  if (method === 'Runtime.consoleAPICalled') {
    const text = (p.args || []).map((a) => (
      a.value !== undefined ? String(a.value) : String(a.description || '')
    )).join(' ').slice(0, 800);
    pushEvent({ ts, kind: 'console', level: p.type, text });
    return;
  }
  if (method === 'Runtime.exceptionThrown') {
    const d = p.exceptionDetails || {};
    pushEvent({ ts, kind: 'exception', text: String(d.exception?.description || d.text || '').slice(0, 1200) });
    return;
  }
  if (method === 'Log.entryAdded') {
    const e = p.entry || {};
    pushEvent({ ts, kind: 'log', level: e.level, text: String(e.text || '').slice(0, 800), url: e.url || '' });
    return;
  }
  if (method === 'Network.responseReceived') {
    const url = String(p.response?.url || '');
    if (url.includes('/api/chat') || url.includes('/api/chat/attach')) {
      pushEvent({ ts, kind: 'http', url, status: p.response?.status, from: p.response?.fromDiskCache ? 'cache' : 'net' });
    }
    return;
  }
  if (method === 'Network.loadingFailed') {
    const url = REQ_URL.get(p.requestId) || '';
    if (url.includes('/api/chat') || url.includes('/api/state') || !p.canceled) {
      pushEvent({ ts, kind: 'netfail', url, error: p.errorText || '', canceled: !!p.canceled });
    }
  }
}

async function openPage(url) {
  const t = await (await fetch(
    `http://127.0.0.1:${CDP_PORT}/json/new?${encodeURIComponent(url)}`,
    { method: 'PUT' },
  )).json();
  const ws = new WebSocket(t.webSocketDebuggerUrl);
  await new Promise((res) => ws.addEventListener('open', res));
  const cdp = new CDP(ws, onAppEvent);
  await cdp.send('Runtime.enable');
  await cdp.send('Page.enable');
  await cdp.send('Log.enable');
  await cdp.send('Network.enable');
  return { cdp, ws, targetId: t.id };
}

function findBrowser() {
  for (const p of CANDIDATES) if (existsSync(p)) return p;
  throw new Error('未找到 Edge/Chrome');
}

function sanitizeEvent(e) {
  const out = { ts: e.ts, kind: e.kind };
  for (const k of ['level', 'text', 'url', 'status', 'error', 'canceled', 'from']) {
    if (e[k] !== undefined && e[k] !== '') out[k] = e[k];
  }
  return out;
}

async function main() {
  mkdirSync(OUT_DIR, { recursive: true });
  writeFileSync(OUT_JSONL, '');
  const profile = mkdtempSync(path.join(tmpdir(), 'gm-stream-journey-'));
  const browser = spawn(findBrowser(), [
    '--no-first-run', '--no-default-browser-check', '--disable-gpu',
    '--window-size=1280,920', `--user-data-dir=${profile}`,
    `--remote-debugging-port=${CDP_PORT}`, 'about:blank',
  ], { stdio: 'ignore' });

  let app = null;
  let other = null;
  const created = new Set();
  let originalCurrent = '';
  let originalMode = '';
  let B = '';
  let meta = {};

  const evalJS = async (expression, awaitPromise = true) => {
    let lastErr = null;
    for (let i = 0; i < 4; i++) {
      try {
        const r = await app.cdp.send('Runtime.evaluate', {
          expression, awaitPromise, returnByValue: true,
        });
        if (r.exceptionDetails) {
          throw new Error(r.exceptionDetails.text + ' '
            + (r.exceptionDetails.exception?.description || ''));
        }
        return r.result.value;
      } catch (e) {
        lastErr = e;
        if (/context|destroyed|navigation|Cannot find context/i.test(e.message || '')) {
          await sleep(400);
          continue;
        }
        throw e;
      }
    }
    throw lastErr;
  };

  const waitFor = async (expression, timeout = 30000, interval = 250) => {
    const t0 = Date.now();
    while (Date.now() - t0 < timeout) {
      try { if (await evalJS(expression)) return true; } catch { /* 导航中 */ }
      await sleep(interval);
    }
    return false;
  };

  const appReady = () => evalJS(`typeof state !== 'undefined' && !!state.config
    && !!document.querySelector('#btn-send') && typeof selectSession === 'function'
    && typeof sendMessage === 'function'`);

  const apiState = () => evalJS(`(async () => {
    const r = await fetch('/api/state', { headers: { 'X-Auth-Token': TOKEN } });
    return await r.json();
  })()`);

  const metrics = (sid) => evalJS(`(() => {
    const cur = String(state.sessions.current || '');
    const L = state.live && state.live[cur];
    const s = (state.sessions.sessions || []).find((x) => x.id === cur);
    const msgs = (s && Array.isArray(s.messages)) ? s.messages : [];
    const last = msgs.length ? msgs[msgs.length - 1] : null;
    return {
      sid: cur,
      streaming: (typeof isStreaming === 'function') ? isStreaming(cur) : !!state.streaming,
      live: L ? L.text.length : -1,
      liveHead: L ? L.text.slice(0, 40) : '',
      hasLive: !!L,
      hasStream: !!(state.streams && state.streams[cur]),
      streamingSid: !!(state.streamingSids && state.streamingSids[cur]),
      rows: document.querySelectorAll('#chat .msg.ai').length,
      msgCount: msgs.length,
      lastRole: last ? last.role : '',
      final: last && last.role === 'assistant' ? String(last.content || '').length : 0,
      interrupted: !!(last && last.interrupted),
      progress: !!(last && last._progress),
      stopOff: !!document.querySelector('#btn-stop')
        && !document.querySelector('#btn-stop').classList.contains('off'),
      vis: document.visibilityState,
      focus: document.hasFocus(),
      target: ${JSON.stringify(sid)},
    };
  })()`);

  const createSession = async (title) => {
    const id = await evalJS(`(async () => {
      const r = await fetch('/api/session/new', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Auth-Token': TOKEN },
        body: JSON.stringify({ title: ${JSON.stringify(title)} }),
      });
      const j = await r.json();
      if (!j || !j.ok || !j.sessions || !j.sessions.current) {
        throw new Error('新建会话失败');
      }
      // 直接用 POST 返回的 sessions，避免再拉 /api/state 时读到旧 current；
      // 之前这里会偶发把切换目标 B 当成新会话 A。
      const id = String(j.sessions.current);
      applySessionsPayload(j.sessions, { keepCurrent: false });
      await selectSession(id);
      if (String(state.sessions.current) !== id) throw new Error('切换新会话失败');
      return id;
    })()`);
    if (id) created.add(String(id));
    return String(id || '');
  };

  const deleteSession = async (id, force = false) => {
    // 场景 1 的切换目标会话不能被当成测试会话删掉
    if (!force && B && String(id) === String(B)) return;
    try {
      await evalJS(`(async () => {
        await fetch('/api/session/delete', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Auth-Token': TOKEN },
          body: JSON.stringify({ id: ${JSON.stringify(id)} }),
        }).then((r) => r.json());
        const st = await fetch('/api/state', { headers: { 'X-Auth-Token': TOKEN } }).then((x) => x.json());
        applySessionsPayload(st.sessions, { keepCurrent: false });
        return true;
      })()`);
    } catch (e) {
      log('删除测试会话失败', id, e.message);
    }
    created.delete(String(id));
  };

  const sendPrompt = async () => {
    await evalJS(`(async () => {
      const i = document.querySelector('#input');
      i.value = ${JSON.stringify(PROMPT)};
      i.dispatchEvent(new Event('input', { bubbles: true }));
      sendMessage().catch(() => {});
      return state.sessions.current;
    })()`);
  };

  const baselineOf = async (sid, timeout = 35000) => {
    const t0 = Date.now();
    let last = null;
    while (Date.now() - t0 < timeout) {
      last = await metrics(sid);
      // 必须真正看到「正在增长的实时正文」才允许操作；
      // 只有 persisted 快照 / 已经结束都不算有效基线。
      if (last.sid === sid && last.streaming && last.live >= 50) {
        return { ok: true, m: last };
      }
      if (last.sid === sid && !last.streaming && last.final > 0) {
        return { ok: false, tooFast: true, m: last };
      }
      await sleep(200);
    }
    return { ok: false, m: last };
  };

  const scenarioAction = async (scenario, sid) => {
    const t0 = Date.now();
    const out = { mechanism: '', actionMs: 0, away: null, back: null, valid: true, reason: '' };
    if (scenario === 1) {
      out.mechanism = 'session-switch';
      await evalJS(`selectSession(${JSON.stringify(B)})`);
      await sleep(1500);
      out.away = await metrics(sid);
      await evalJS(`selectSession(${JSON.stringify(sid)})`);
      const backStart = Date.now();
      let m = await metrics(sid);
      while (Date.now() - backStart < ACTION_WAIT_MS && m.sid !== sid) {
        await sleep(200);
        m = await metrics(sid);
      }
      out.back = m;
      out.valid = !!out.away && out.away.sid === B && m.sid === sid;
      if (!out.valid) out.reason = 'switch-session-failed';
    } else if (scenario === 2) {
      // 优先真实隐藏页面；失败则退回「切到另一个浏览器页面」并检查焦点
      let hiddenWorked = false;
      try {
        await app.cdp.send('Emulation.setPageVisibilityOverride', { visibilityState: 'hidden' });
        out.mechanism = 'visibility-override';
        await sleep(3000);
        out.away = await metrics(sid);
        hiddenWorked = out.away.vis === 'hidden';
        await app.cdp.send('Emulation.setPageVisibilityOverride', { visibilityState: 'visible' });
      } catch (e) {
        out.mechanism = 'page-bring-front';
      }
      if (!hiddenWorked) {
        if (out.mechanism !== 'page-bring-front') {
          out.mechanism = 'page-bring-front';
        }
        await other.cdp.send('Page.bringToFront');
        await sleep(3000);
        out.away = await metrics(sid);
        await app.cdp.send('Page.bringToFront');
      }
      await sleep(1500);
      out.back = await metrics(sid);
      out.valid = !!out.away && (out.away.vis === 'hidden' || out.away.focus === false);
      if (!out.valid) out.reason = 'page-not-hidden-or-blurred';
    } else if (scenario === 3) {
      out.mechanism = 'page-reload';
      // 用「刷新前最后一次实时指标」判断，不再多插一次 /api/state 往返，
      // 否则短流很可能在 fetch 期间结束，导致永远无法在流式中刷新。
      const justBefore = await metrics(sid);
      const streamingBefore = !!(justBefore.sid === sid && justBefore.streaming);
      const reloadAt = Date.now();
      await app.cdp.send('Page.reload', { ignoreCache: false });
      const ready = await waitFor(`typeof state !== 'undefined' && !!state.config
        && !!document.querySelector('#btn-send')`, 60000, 300);
      out.actionMs = Date.now() - reloadAt;
      out.reloadReadyMs = out.actionMs;
      out.valid = streamingBefore && ready;
      out.away = justBefore;
      if (!streamingBefore) out.reason = 'stream-ended-before-reload';
      else if (!ready) out.reason = 'reload-not-ready';
      // 等回到 A，并允许恢复循环启动
      if (ready) {
        for (let i = 0; i < 40; i++) {
          const m = await metrics(sid);
          if (m.sid === sid) { out.back = m; break; }
          try { await evalJS(`selectSession(${JSON.stringify(sid)})`); } catch { /* ignore */ }
          await sleep(300);
        }
      }
    }
    out.actionMs = out.actionMs || (Date.now() - t0);
    return out;
  };

  const observe = async (sid, actionAt, scenario) => {
    const t0 = Date.now();
    const samples = [];
    const backend = [];
    const anomalies = [];
    const seen = new Set();
    const add = (type, detail) => {
      if (seen.has(type)) return;
      seen.add(type);
      anomalies.push({ type, at: Date.now(), detail: detail || '' });
    };
    let lastGrow = Date.now();
    let lastVal = -1;
    let final = null;
    let backendStreaming = null;
    while (Date.now() - t0 < BUDGET_MS) {
      const m = await metrics(sid);
      samples.push({ dt: Date.now() - t0, ...m });
      if (m.sid === sid) {
        const val = m.live >= 0 ? m.live : m.final;
        if (val > lastVal + 1) {
          lastVal = val;
          lastGrow = Date.now();
        }
        if (m.streaming && m.rows === 0) add('row_missing', 'streaming but no AI row');
        if (m.streaming && Date.now() - lastGrow > STALL_MS) {
          add('stalled', 'no text growth for ' + STALL_MS + 'ms');
        }
      }
      if (samples.length % 6 === 0) {
        const bs = await apiState();
        backendStreaming = Array.isArray(bs.streaming)
          && bs.streaming.map(String).includes(String(sid));
        backend.push({ dt: Date.now() - t0, streaming: backendStreaming, current: bs.sessions.current });
      }
      if (backendStreaming !== null && m.sid === sid) {
        if (m.streaming && backendStreaming === false && Date.now() - t0 > 7000) {
          add('stuck_streaming', 'frontend still streaming after backend finished');
        }
        if (!m.streaming && backendStreaming === true && Date.now() - t0 > 7000) {
          add('ui_ended_early', 'frontend stopped while backend still streaming');
        }
      }
      if (m.sid === sid && !m.streaming && m.final > 0) {
        final = m;
        break;
      }
      if (m.sid === sid && !m.streaming && m.final === 0 && Date.now() - actionAt > 15000) {
        add('empty_result', 'stream ended without assistant content');
        final = m;
        break;
      }
      await sleep(300);
    }
    if (!final) {
      const m = await metrics(sid);
      final = m;
      if (m.streaming) add('timeout', 'still streaming after budget');
    }
    return { samples, backend, anomalies, final };
  };

  const runIteration = async (scenario, index, attempt) => {
    const rec = {
      scenario, iteration: index, attempt,
      startedAt: new Date().toISOString(),
      valid: false, invalidReason: '', anomalies: [], passed: false,
      sid: '', baseline: null, action: null, final: null,
      timings: {}, samples: [], backend: [], events: [], meta,
    };
    let sid = '';
    try {
      sid = await createSession(`[STREAM-TEST] s${scenario}-${index}`);
    } catch (e) {
      rec.invalidReason = 'create-session-failed: ' + (e.message || e);
      return rec;
    }
    if (!sid) {
      rec.invalidReason = 'create-session-empty';
      return rec;
    }
    rec.sid = sid;
    if (scenario === 1 && String(sid) === String(B)) {
      // 理论上不会发生；真发生了也不能删掉切换目标
      rec.invalidReason = 'created-session-equals-target';
      return rec;
    }
    const eventStart = EVENTS.length;
    try {
      await sendPrompt();
      const base = await baselineOf(sid);
      rec.baseline = base.m || null;
      if (!base.ok) {
        rec.invalidReason = base.tooFast ? 'stream-finished-before-action' : 'no-live-stream';
        return rec;
      }
      rec.timings.baselineAt = Date.now();
      const actionAt = Date.now();
      const action = await scenarioAction(scenario, sid);
      rec.action = action;
      rec.timings.actionAt = actionAt;
      rec.timings.actionMs = action.actionMs;
      if (!action.valid) {
        rec.invalidReason = action.reason || 'action-invalid';
        // 仍然收尾观察，避免留下后台任务
        await observe(sid, actionAt, scenario);
        return rec;
      }
      // 刷新场景：先给恢复循环一点时间，无法恢复时由 observe 判 timeout / ui_ended_early
      const obs = await observe(sid, actionAt, scenario);
      rec.samples = obs.samples;
      rec.backend = obs.backend;
      rec.anomalies = obs.anomalies;
      rec.final = obs.final;
      rec.valid = true;
      rec.passed = obs.anomalies.length === 0
        && !!obs.final && obs.final.final > 0 && !obs.final.interrupted;
      if (obs.final && obs.final.interrupted && !rec.anomalies.some((a) => a.type === 'interrupted')) {
        rec.anomalies.push({ type: 'interrupted', at: Date.now(), detail: 'final message interrupted' });
        rec.passed = false;
      }
      return rec;
    } catch (e) {
      rec.invalidReason = 'exception: ' + (e.message || e);
      return rec;
    } finally {
      rec.timings.finishedAt = Date.now();
      rec.events = EVENTS.slice(eventStart)
        .filter((e) => e.kind === 'exception' || e.kind === 'netfail'
          || (e.kind === 'console' && ['error', 'warning'].includes(e.level))
          || (e.kind === 'log' && ['error', 'warning'].includes(e.level))
          || (e.kind === 'http' && (e.status >= 400 || e.status === 0)))
        .slice(-200)
        .map(sanitizeEvent);
      appendFileSync(OUT_JSONL, JSON.stringify(rec) + '\n');
      // 收尾：停掉仍在跑的任务，删掉测试会话
      try {
        await evalJS(`(async () => {
          const b = document.querySelector('#btn-stop');
          if (b && !b.classList.contains('off')) b.click();
          return true;
        })()`);
      } catch { /* ignore */ }
      await sleep(1200);
      await deleteSession(sid);
      await sleep(400);
    }
  };

  try {
    let version = null;
    for (let i = 0; i < 80; i++) {
      try { version = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`)).json(); break; }
      catch { await sleep(250); }
    }
    if (!version) throw new Error('CDP 未就绪（浏览器没有起来）');
    app = await openPage(BASE);
    other = await openPage('about:blank');

    if (!await waitFor(`typeof state !== 'undefined' && !!state.config
        && !!document.querySelector('#btn-send')`, 45000)) {
      throw new Error('应用前端未就绪');
    }
    meta = await evalJS(`({
      mode: state.uiMode,
      current: state.sessions.current,
      model: state.config.chat_model,
      url: location.href,
      userAgent: navigator.userAgent,
    })`);
    originalCurrent = String(meta.current || '');
    originalMode = String(meta.mode || '');
    log('环境', JSON.stringify(meta));

    if (meta.mode !== 'solo') {
      await evalJS(`(setUiMode ? setUiMode('solo') : null)`);
      await sleep(800);
    }

    // 等后台空闲，避免和用户正在跑的任务互相干扰
    const idleStart = Date.now();
    while (Date.now() - idleStart < 120000) {
      const st = await apiState();
      if (!Array.isArray(st.streaming) || st.streaming.length === 0) break;
      log('等待已有流式任务结束…', st.streaming.length);
      await sleep(2000);
    }
    const st0 = await apiState();
    if (Array.isArray(st0.streaming) && st0.streaming.length) {
      throw new Error('应用仍有流式任务在跑，终止测试以免干扰');
    }

    // 清理历史遗留测试会话
    // 只清「空会话」：标题前缀不是安全条件，必须同时要求 msg_total=0。
    // 生产事故教训：不要用 PowerShell -like '[STREAM-TEST]*'（[] 是字符集）。
    const stale = (st0.sessions.sessions || []).filter((s) =>
      String(s.title || '').startsWith('[STREAM-TEST]')
      && Number(s.msg_total || 0) === 0);
    for (const s of stale) await deleteSession(s.id);
    if (stale.length) log('清理遗留测试会话', stale.length);

    if (SCENARIOS.includes(1)) {
      B = await createSession('[STREAM-TEST] switch-target');
      log('切换目标会话', B);
    }

    const summary = {};
    for (const scenario of SCENARIOS) {
      let valid = 0;
      let attempts = 0;
      const results = [];
      while (valid < ITERATIONS && attempts < ITERATIONS * 3) {
        attempts += 1;
        log(`场景 ${scenario} 第 ${valid + 1}/${ITERATIONS} 次（尝试 ${attempts}）`);
        const rec = await runIteration(scenario, valid + 1, attempts);
        results.push(rec);
        if (rec.valid) valid += 1;
        log(`  结果 ${rec.valid ? (rec.passed ? 'PASS' : 'FAIL') : 'INVALID'}`
          + ` baseline=${rec.baseline?.live ?? '-'} anomalies=${rec.anomalies.map((a) => a.type).join(',') || '-'}`
          + (rec.invalidReason ? ` reason=${rec.invalidReason}` : ''));
        await sleep(800);
      }
      const anomalies = results.filter((r) => r.valid && r.anomalies.length);
      summary[scenario] = {
        target: ITERATIONS,
        attempts,
        valid,
        invalid: attempts - valid,
        failed: anomalies.length,
        probability: valid ? Number((anomalies.length / valid).toFixed(4)) : null,
        types: anomalies.flatMap((r) => r.anomalies.map((a) => a.type))
          .reduce((acc, t) => { acc[t] = (acc[t] || 0) + 1; return acc; }, {}),
      };
      log('场景汇总', JSON.stringify(summary[scenario]));
    }

    const summaryDoc = {
      generatedAt: new Date().toISOString(),
      app: `http://127.0.0.1:${APP_PORT}/`,
      meta,
      prompt: PROMPT,
      iterations: ITERATIONS,
      thresholds: { stallMs: STALL_MS, observeBudgetMs: BUDGET_MS },
      scenarios: summary,
      raw: OUT_JSONL,
    };
    writeFileSync(OUT_BASE + '.json', JSON.stringify(summaryDoc, null, 2));
    log('汇总写入', OUT_BASE + '.json');
  } finally {
    // 恢复用户原来的会话与模式
    try {
      if (originalCurrent) {
        const st = await apiState();
        if ((st.sessions.sessions || []).some((s) => String(s.id) === originalCurrent)) {
          await evalJS(`(async () => {
            await fetch('/api/session/select', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', 'X-Auth-Token': TOKEN },
              body: JSON.stringify({ id: ${JSON.stringify(originalCurrent)} }),
            });
            const st = await fetch('/api/state', { headers: { 'X-Auth-Token': TOKEN } }).then((x) => x.json());
            applySessionsPayload(st.sessions, { keepCurrent: false });
            await selectSession(${JSON.stringify(originalCurrent)});
            return true;
          })()`);
          log('已恢复原会话', originalCurrent);
        }
      }
      if (originalMode && originalMode !== 'solo') {
        await evalJS(`(setUiMode ? setUiMode(${JSON.stringify(originalMode)}) : null)`);
      }
    } catch (e) {
      log('恢复原状态失败', e.message);
    }
    try {
      for (const id of [...created]) await deleteSession(id);
      if (B) await deleteSession(B, true);
    } catch (e) { /* ignore */ }
    try { other?.ws.close(); } catch { /* ignore */ }
    try { app?.ws.close(); } catch { /* ignore */ }
    try { browser.kill(); } catch { /* ignore */ }
    await sleep(300);
    try { rmSync(profile, { recursive: true, force: true }); } catch { /* ignore */ }
    log('测试结束', OUT_JSONL);
  }
}

main().catch((e) => {
  console.error('FATAL', e);
  process.exit(1);
});
