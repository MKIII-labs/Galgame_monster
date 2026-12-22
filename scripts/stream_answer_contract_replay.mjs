/**
 * Agent 流式回答契约回放（P2 验收标准自动化）。
 *
 * 用合成 SSE（step / reasoning / delta / tool / finish / done+blocks）模拟一轮真实过程：
 *   - 流式任意时刻正文在过程折叠外可见，不依赖点击；
 *   - 点击过程筛选（思考 / 工具 / 异常）与收起折叠后，正文仍可见；
 *   - 首个正文 token → 收尾：正文容器身份不变、无 DOM 迁移、CLS 接近 0；
 *   - 阅读顺序：简洁过程头在正文前，过程折叠内不含正文文本；
 *   - 导出 __chatReach 指标（clicksToAnswer / scrollDistanceToAnswer / expandCount）。
 *
 * 用法：node scripts/stream_answer_contract_replay.mjs [--out <json>]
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
const OUT = path.resolve(ROOT, arg('out', 'docs/agent-output-ux-plan-20261219/answer-contract-metrics.json'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const BROWSERS = [
  process.env.CHROME_PATH, process.env.EDGE_PATH,
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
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

const ANSWER = '先给结论：今晚不专门解决“学不进去”，只做一件 3 分钟的事就收尾；'
  + '至于想拿 90 分，六门课在这个时间安排下不成立，能不能冲其中两门要先算清平时分与剩余复习小时。'
  + '今晚先把最后一步拉格朗日乘数的“梯度为什么垂直于等高线”看一遍：'
  + '对 f=x²+y² 在 (1,2) 处有 ∇f=(2,4)，等高线 x²+y²=5 的切向量 v=(2,-1)，'
  + '沿等高线走一小步的变量变化 ∇f·v = 2·2 + 4·(-1) = 0，所以函数值不变；'
  + '反过来 (2,4) 只能沿半径方向，也就是法向，这就解释了梯度为什么垂直于等高线。'
  + '看完就结束今天的复习，明天再继续；要判断哪两门能冲 90 分，我还需要各科平时分、当前讲次与练习题情况。';
const NARRATION = '读取完成，继续收尾交付。';
const TOOLS = [
  { tool: 'read_file', args: { path: 'note.txt' }, result: 'ok', ok: true, ms: 12 },
  { tool: 'finish', args: { summary: '完成' }, result: 'ok', ok: true, ms: 1 },
];
const BLOCKS = [
  { kind: 'reasoning', text: '先梳理结论与限制。', ts: 100 },
  { kind: 'text', text: ANSWER, role: 'answer', rv: 7, ts: 101 },
  { kind: 'tool', i: 0, ts: 102 },
  { kind: 'text', text: NARRATION, role: 'narration', rv: 7, ts: 103 },
  { kind: 'tool', i: 1, ts: 104 },
];

async function main() {
  const tmp = mkdtempSync(path.join(tmpdir(), 'gm-answer-contract-'));
  const dataDir = path.join(tmp, 'data');
  mkdirSync(path.join(dataDir, 'sessions'), { recursive: true });
  mkdirSync(path.join(dataDir, 'session_store'), { recursive: true });
  writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({ chat_context_limit: 128000, reminders_enabled: false, reminder_system_enabled: false }));
  writeFileSync(path.join(dataDir, 'user_profile.json'), JSON.stringify({ rules: [] }));
  const sid = 's_answer_contract';
  writeFileSync(path.join(dataDir, 'sessions', 'index.json'), JSON.stringify({ current: sid, order: [sid], deleted: [], saved_at: 1 }));
  writeFileSync(path.join(dataDir, 'session_store', `${sid}.json`), JSON.stringify({
    saved_at: 1,
    session: { id: sid, title: '回答契约回放', updated_at: 1, messages: [{ role: 'user', content: '帮我给今晚的复习收个尾。' }], use_memory: false, use_profile: false, scene: 'general', agent_enabled: true },
  }));
  let server = null, browserProc = null, ws = null;
  const errors = [];
  let out = {};
  try {
    const bun = findBun();
    server = spawn(bun.cmd, ['apps/server/src/index.ts'], {
      cwd: path.join(ROOT, 'ts'),
      env: { ...process.env, GM_PORT: '0', GM_TOKEN: 'answer-contract', GM_DATA_DIR: dataDir },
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
    const edgePort = 9250 + (process.pid % 200);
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
    // 安装 CLS 观察器并接管 /api/chat 为可控合成 SSE
    await ev(`(() => {
      window.__cls = { value: 0, entries: 0 };
      try {
        new PerformanceObserver((list) => {
          for (const e of list.getEntries()) {
            if (e.hadRecentInput) continue;
            window.__cls.value += Number(e.value) || 0;
            window.__cls.entries += 1;
          }
        }).observe({ type: 'layout-shift', buffered: true });
      } catch (e) {}
      window.__chatReach && window.__chatReach.reset && window.__chatReach.reset();
      window.__contract = { ctrl: null, resolve: null };
      const orig = window.fetch.bind(window);
      window.fetch = function (url, opts) {
        if (String(url) === '/api/chat') {
          const enc = new TextEncoder();
          const stream = new ReadableStream({
            start(c) {
              window.__contract.ctrl = {
                push: (ev) => { try { c.enqueue(enc.encode('data: ' + JSON.stringify(ev) + '\\n\\n')); } catch (e) {} },
                close: () => { try { c.close(); } catch (e) {} },
              };
            },
          });
          return Promise.resolve(new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } }));
        }
        return orig(url, opts);
      };
    })()`);
    await ev(`(() => {
      window.__contractRun = streamChat({ content: '帮我给今晚的复习收个尾。' }, null, null, { sid: ${JSON.stringify(sid)} })
        .finally(() => { window.__contractDone = true; });
      return true;
    })()`);
    await sleep(250);
    const push = async (evObj, wait = 60) => {
      await ev(`window.__contract.ctrl.push(${JSON.stringify(evObj)})`);
      await sleep(wait);
    };
    await push({ type: 'step', n: 1 }, 60);
    await push({ type: 'reasoning', text: '先梳理结论与限制。' }, 60);
    await push({ type: 'delta', text: ANSWER }, 150);
    await sleep(300);
    // 首个正文出现：记录容器与可见性
    const firstAnswer = JSON.parse(await ev(`(() => {
      const row = document.querySelector('#chat .msg.ai');
      const wrap = row && row.querySelector(':scope > .content-wrap');
      const nodes = wrap ? [...wrap.querySelectorAll(':scope > .content:not(.proc-text)')].filter((n) => String(n.textContent || '').trim()) : [];
      window.__ansNode = nodes[0] || null;
      const r = nodes[0] ? nodes[0].getBoundingClientRect() : null;
      const box = typeof chatBox === 'function' ? chatBox() : null;
      const br = box ? box.getBoundingClientRect() : null;
      return JSON.stringify({
        rect: r ? [Math.round(r.top), Math.round(r.bottom), Math.round(r.height)] : null,
        boxRect: br ? [Math.round(br.top), Math.round(br.bottom), Math.round(br.height)] : null,
        scroll: box ? [Math.round(box.scrollTop), Math.round(box.scrollHeight), Math.round(box.clientHeight)] : null,
        ans: nodes.length,
        visible: !!(nodes[0] && getComputedStyle(nodes[0]).display !== 'none' && r && r.height > 0),
        outsideFold: !!(nodes[0] && !nodes[0].closest('.process-fold')),
        placeholderGone: !wrap.querySelector('.answer-placeholder'),
        foldCollapsed: !!wrap.querySelector('.process-fold.collapsed'),
      });
    })()`));
    const reachBefore = JSON.parse(await ev(`JSON.stringify(window.__chatReach ? window.__chatReach.summary() : null)`));
    await push({ type: 'tool', name: 'read_file', args: { path: 'note.txt' } }, 60);
    await push({ type: 'tool_done', name: 'read_file', ok: true, ms: 12, result: 'ok' }, 60);
    await push({ type: 'delta', text: NARRATION }, 80);
    await push({ type: 'tool', name: 'finish', args: { summary: '完成' } }, 60);
    await push({ type: 'tool_done', name: 'finish', ok: true, ms: 1, result: 'ok' }, 60);
    await push({
      type: 'done',
      session_patch: { sid, msg_idx: 0, msg_total: 1, updated_at: Date.now() / 1000 },
      blocks: BLOCKS, tools: TOOLS,
      run_meta: { status: 'done', title: '收尾交付', steps: 2 },
      message: { role: 'assistant', content: ANSWER, blocks: BLOCKS, tools: TOOLS },
    }, 300);
    const afterDonePush = await ev(`(() => { const row = document.querySelector('#chat .msg.ai'); return JSON.stringify({ rows: document.querySelectorAll('#chat .msg.ai').length, done: !!(row && row._streamDone), live: !!(row && row.dataset.live), streams: Object.keys(state.streams || {}) }); })()`);
    await ev(`window.__contract.ctrl.close()`);
    for (let i = 0; i < 80; i += 1) {
      if (await ev(`!!window.__contractDone`)) break;
      await sleep(100);
    }
    await sleep(300);
    const afterWait = await ev(`(() => { const row = document.querySelector('#chat .msg.ai'); return JSON.stringify({ rows: document.querySelectorAll('#chat .msg.ai').length, done: !!(row && row._streamDone), live: !!(row && row.dataset.live), streams: Object.keys(state.streams || {}), doneFlag: !!window.__contractDone }); })()`);
    // 收尾后的状态 + 交互（筛选 / 折叠不隐藏正文）+ 指标
    const after = JSON.parse(await ev(`(() => {
      const row = document.querySelector('#chat .msg.ai');
      const wrap = row && row.querySelector(':scope > .content-wrap');
      const nodes = wrap ? [...wrap.querySelectorAll(':scope > .content')] : [];
      const ans = nodes.filter((n) => !n.classList.contains('proc-text') && String(n.textContent || '').trim());
      const fold = wrap ? wrap.querySelector(':scope > .process-fold') : null;
      const cur = ans[0] || null;
      const notes = nodes.filter((n) => n.classList.contains('proc-text') && n.classList.contains('proc-note'));
      const visible = (el) => {
        if (!el) return false;
        const r = el.getBoundingClientRect();
        return getComputedStyle(el).display !== 'none' && r.height > 0;
      };
      const before = visible(cur);
      const answerInFold = !!(cur && cur.closest('.process-fold'));
      const foldTextNodes = fold ? fold.querySelectorAll('.content').length : 0;
      let vThink = false, vTool = false, vError = false, vCollapsed = false;
      if (fold) {
        const clickFilter = (label) => {
          const b = [...fold.querySelectorAll('.run-filter-btn')].find((x) => (x.textContent || '').trim().startsWith(label));
          if (b) b.click();
        };
        clickFilter('思考'); vThink = visible(cur);
        clickFilter('工具'); vTool = visible(cur);
        clickFilter('异常'); vError = visible(cur);
        clickFilter('全部');
        fold.classList.add('collapsed'); vCollapsed = visible(cur);
      }
      const order = wrap ? [...wrap.children].map((n) => n.className || '').filter(Boolean).slice(0, 5) : [];
      const firstIsFold = !!(wrap && wrap.children[0] && wrap.children[0].classList.contains('process-fold'));
      const childrenAnswerBeforeFold = !!(wrap && cur && fold && (cur.compareDocumentPosition(fold) & Node.DOCUMENT_POSITION_FOLLOWING));
      return JSON.stringify({
        rowFound: !!row, rowCount: document.querySelectorAll('#chat .msg.ai').length,
        chatChildren: wrap && wrap.parentNode ? [...wrap.parentNode.children].map((n) => n.className || '').slice(0, 6) : [],
        streams: window.state && state.streams ? Object.keys(state.streams) : [],
        sameNode: !!window.__ansNode && cur === window.__ansNode,
        sameParent: !!(window.__ansNode && cur && window.__ansNode.parentNode === cur.parentNode),
        connected: !!(cur && cur.isConnected),
        answerCount: ans.length,
        noteCount: notes.length,
        noteCompact: notes.every((n) => !!n.querySelector('.proc-note-head') && !!n.querySelector('.proc-note-body')),
        visibleBefore: before, answerInFold, foldTextNodes,
        vThink, vTool, vError, vCollapsed,
        firstIsFold, childrenAnswerBeforeFold, order,
        cls: window.__cls ? Number(window.__cls.value.toFixed(5)) : null,
        clsEntries: window.__cls ? window.__cls.entries : 0,
      });
    })()`));
    // 真实展开一次过程折叠，验证指标 expandCount 可统计
    await ev(`(() => {
      const fold = document.querySelector('#chat .msg.ai .process-fold');
      const head = fold && fold.querySelector('.process-fold-head');
      if (head) head.click();
      return true;
    })()`);
    await sleep(120);
    const reachAfter = JSON.parse(await ev(`JSON.stringify(window.__chatReach ? window.__chatReach.summary() : null)`));
    const checks = {
      firstAnswerVisible: firstAnswer.ans === 1 && firstAnswer.visible && firstAnswer.outsideFold && firstAnswer.placeholderGone,
      defaultCollapsed: firstAnswer.foldCollapsed === true,
      filtersKeepAnswer: after.visibleBefore && after.vThink && after.vTool && after.vError,
      collapseKeepsAnswer: after.vCollapsed === true,
      answerContainerStable: after.sameNode && after.sameParent && after.connected,
      noAnswerInFold: after.answerInFold === false && after.foldTextNodes === 0,
      readingOrderStatusFirst: after.firstIsFold === true && after.childrenAnswerBeforeFold === false,
      procNoteOutsideCompact: after.noteCount === 1 && after.noteCompact === true,
      clsNearZero: after.cls != null && after.cls <= 0.05,
      reachMetrics: !!(reachBefore && reachBefore.answerVisibleTurns === 1
        && reachBefore.clicksToAnswer.total === 0 && reachBefore.scrollDistanceToAnswer.average != null
        && reachBefore.scrollDistanceToAnswer.average <= 4
        && reachAfter && reachAfter.expandCount >= 1),
      noConsoleErrors: errors.length === 0,
    };
    const pass = Object.values(checks).every(Boolean);
    out = {
      captured_at: new Date().toISOString(),
      fixture: { answer_chars: ANSWER.length, blocks: BLOCKS.length },
      checks, pass,
      firstAnswer, after, afterDonePush, afterWait,
      reachBefore, reachAfter,
      consoleErrors: errors,
    };
    mkdirSync(path.dirname(OUT), { recursive: true });
    writeFileSync(OUT, JSON.stringify(out, null, 2) + '\n', 'utf8');
    console.log((pass ? '回答契约回放：PASS' : '回答契约回放：FAIL') + ' → ' + path.relative(ROOT, OUT));
    console.log(JSON.stringify({ checks, answerStable: after.sameNode, cls: after.cls, reach: reachBefore && {
      clicks: reachBefore.clicksToAnswer.average, scrollDistance: reachBefore.scrollDistanceToAnswer.average,
      expandsBefore: reachBefore.expandCount, expandsAfter: reachAfter && reachAfter.expandCount,
    } }));
    if (!pass) {
      console.log('firstAnswer=', JSON.stringify(firstAnswer));
      console.log('after=', JSON.stringify(after));
      console.log('reach=', JSON.stringify({ reachBefore, reachAfter }));
      console.log('errors=', errors);
      process.exitCode = 1;
    }
  } catch (e) {
    out = { error: String(e && e.stack || e), consoleErrors: errors };
    console.error(JSON.stringify(out, null, 2));
    process.exitCode = 1;
  } finally {
    try { ws?.close(); } catch { /* ignore */ }
    try { browserProc?.kill(); } catch { /* ignore */ }
    try { server?.kill(); } catch { /* ignore */ }
    try { rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}
main().catch((e) => { console.error(e && e.stack ? e.stack : String(e)); process.exit(1); });
