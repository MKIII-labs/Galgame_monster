/**
 * Agent 流式中途「单折叠时间线」回放验收。
 *
 * 用合成 SSE（step / reasoning / delta / tool / plan / finish）模拟多步 agent 输出，
 * 检查中途（未 done）的 DOM：
 *   - 整轮只有一条进行中的过程折叠，不再堆多张同名「已完成」折叠卡；
 *   - 每步旁白降级进折叠成为 .proc-text（文字不丢），不是空白正文段；
 *   - 标题保持计划目标（不被「第 N 步」覆盖），阶段链只有一份；
 *   - 最后一段正文 / finish 之后仍是正文，不被吞进折叠。
 *
 * 用法：node scripts/stream_single_fold_replay.mjs
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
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

const GOAL = '给肖佳昊（初三物理，2027 深圳中考）出新的一套数学、物理检测卷并转成可打印 PDF，沿用既有格式与脚本';
const fixture = {
  saved_at: 1,
  session: {
    id: 's_stream_replay', title: '流式单折叠回放', updated_at: 1,
    use_memory: true, use_profile: true, scene: 'general', sandbox: 'C:/tmp', agent_enabled: true,
    messages: [{ role: 'user', content: '帮我给肖佳昊出几张数学、物理卷子，检测卷就行' }],
  },
};

async function main() {
  const tmp = mkdtempSync(path.join(tmpdir(), 'gm-stream-fold-'));
  const dataDir = path.join(tmp, 'data');
  mkdirSync(path.join(dataDir, 'sessions'), { recursive: true });
  mkdirSync(path.join(dataDir, 'session_store'), { recursive: true });
  writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({
    chat_context_limit: 128000, reminders_enabled: false, reminder_system_enabled: false,
  }));
  writeFileSync(path.join(dataDir, 'sessions', 'index.json'), JSON.stringify({
    current: 's_stream_replay', order: ['s_stream_replay'], deleted: [], saved_at: 1,
  }));
  writeFileSync(path.join(dataDir, 'session_store', 's_stream_replay.json'), JSON.stringify(fixture));

  let server = null; let browserProc = null; let ws = null;
  try {
    const bun = findBun();
    server = spawn(bun.cmd, ['apps/server/src/index.ts'], {
      cwd: path.join(ROOT, 'ts'),
      env: { ...process.env, GM_PORT: '0', GM_TOKEN: 'stream-fold-replay', GM_DATA_DIR: dataDir },
      shell: bun.shell, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let log = '';
    const port = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('服务启动超时\n' + log)), 60000);
      server.stdout.on('data', (d) => {
        log += d.toString();
        const m = /serving (\d+)/.exec(log);
        if (m) { clearTimeout(timer); resolve(Number(m[1])); }
      });
      server.stderr.on('data', (d) => { log += d.toString(); });
      server.on('exit', (code) => { clearTimeout(timer); reject(new Error(`服务提前退出（${code}）\n${log}`)); });
    });
    const browser = findBrowser();
    const profile = mkdtempSync(path.join(tmpdir(), 'gm-stream-fold-edge-'));
    const edgePort = 9900 + (process.pid % 150);
    browserProc = spawn(browser, [
      '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
      '--disable-extensions', `--user-data-dir=${profile}`, `--remote-debugging-port=${edgePort}`,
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
    const errors = [];
    cdp.on((msg) => {
      if (msg.method === 'Runtime.exceptionThrown') {
        errors.push(String(msg.params.exceptionDetails.exception?.description || msg.params.exceptionDetails.text));
      } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
        errors.push('console: ' + msg.params.args.map((a) => a.value || a.description || '').join(' '));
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
    // 用可手动推事件的假 SSE 替换 /api/chat，其余接口照常走真服务
    await evalJs(`(() => {
      window.__sim = { ctrl: null };
      const orig = window.fetch.bind(window);
      window.fetch = function (url, opts) {
        if (String(url) === '/api/chat') {
          const enc = new TextEncoder();
          const stream = new ReadableStream({
            start(c) {
              window.__sim.ctrl = {
                push: (ev) => { try { c.enqueue(enc.encode('data: ' + JSON.stringify(ev) + '\\n\\n')); } catch (e) {} },
              };
            },
          });
          return Promise.resolve(new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } }));
        }
        return orig(url, opts);
      };
    })()`);
    await evalJs(`(() => { window.__simRun = streamChat({ content: '帮我给肖佳昊出几张数学、物理卷子，检测卷就行' }, null, null, { sid: 's_stream_replay' }); })()`);
    await sleep(300);
    const placeholderStart = JSON.parse(await evalJs(`(() => {
      const row = document.querySelector('#chat .msg.ai');
      const p = row && row.querySelector('.answer-placeholder');
      return JSON.stringify({
        exists: !!p,
        visible: !!(p && getComputedStyle(p).display !== 'none' && p.getBoundingClientRect().height > 0),
        text: p && p.querySelector('.ap-text') ? p.querySelector('.ap-text').textContent : '',
      });
    })()`));
    const push = async (ev, wait = 50) => {
      await evalJs(`window.__sim.ctrl.push(${JSON.stringify(ev)})`);
      await sleep(wait);
    };
    const inspect = async () => JSON.parse(await evalJs(`(() => {
      const row = document.querySelector('#chat .msg.ai');
      const wrap = row.querySelector(':scope > .content-wrap');
      const folds = [...wrap.querySelectorAll(':scope > .process-fold')];
      const contents = [...wrap.querySelectorAll(':scope > .content')];
      return JSON.stringify({
        foldCount: folds.length,
        foldCollapsed: folds[0] ? folds[0].classList.contains('collapsed') : null,
        headerSummary: folds[0] && folds[0].querySelector('.process-fold-summary') ? folds[0].querySelector('.process-fold-summary').textContent.trim() : '',
        hasPlaceholder: !!wrap.querySelector('.answer-placeholder'),
        olderFolds: wrap.querySelectorAll(':scope > .process-fold.is-older').length,
        doneFolds: wrap.querySelectorAll(':scope > .process-fold.done').length,
        statuses: folds.map((f) => ((f.querySelector('.process-fold-status') || {}).textContent || '').trim()),
        titles: folds.map((f) => ((f.querySelector('.process-fold-title') || {}).textContent || '').trim()),
        titleIsGoal: folds.every((f) => ((f.querySelector('.process-fold-title') || {}).textContent || '').indexOf('给肖佳昊') === 0),
        phaseCounts: folds.map((f) => f.querySelectorAll('.phase-step').length),
        toolCounts: folds.map((f) => f.querySelectorAll('.tool-card').length),
        narrCount: wrap.querySelectorAll('.process-fold .proc-text').length,
        narrTexts: [...wrap.querySelectorAll('.process-fold .proc-text')].map((x) => (x.textContent || '').trim()),
        visibleContents: contents.filter((n) => {
          const r = n.getBoundingClientRect();
          return getComputedStyle(n).display !== 'none' && r.height > 0 && (n.textContent || '').trim();
        }).map((n) => (n.textContent || '').replace(/\\s+/g, ' ').trim()),
        liveBar: ((wrap.querySelector('.live-bar .live-text') || {}).textContent || '').trim(),
      });
    })()`));

    await push({
      type: 'plan', goal: GOAL,
      milestones: [
        { id: 'M1', title: '摸清肖佳昊现有材料与出卷格式' },
        { id: 'M2', title: '出数学、物理检测卷' },
        { id: 'M3', title: '转 PDF 并校验交付' },
      ],
      steps: [
        { id: 'M1S1', milestone: 'M1', text: '查看资料目录', status: 'doing' },
        { id: 'M2S1', milestone: 'M2', text: '写数学物理检测卷', status: 'pending' },
        { id: 'M3S1', milestone: 'M3', text: '转 PDF 并校验', status: 'pending' },
      ],
      revision: 1,
    }, 120);
    const stepCount = 6;
    let thinkingState = null;
    for (let n = 1; n <= stepCount; n += 1) {
      await push({ type: 'step', n }, 60);
      await push({ type: 'reasoning', text: '思考第 ' + n + ' 步：先看材料再动手。' }, 30);
      if (n === 1) {
        await sleep(80);
        thinkingState = JSON.parse(await evalJs(`(() => {
          const row = document.querySelector('#chat .msg.ai');
          const wrap = row.querySelector(':scope > .content-wrap');
          const fold = wrap.querySelector('.process-fold');
          const p = wrap.querySelector('.answer-placeholder');
          return JSON.stringify({
            placeholderVisible: !!(p && getComputedStyle(p).display !== 'none' && p.getBoundingClientRect().height > 0),
            placeholderText: p && p.querySelector('.ap-text') ? p.querySelector('.ap-text').textContent : '',
            foldCollapsed: fold ? fold.classList.contains('collapsed') : null,
            headerSummary: fold && fold.querySelector('.process-fold-summary') ? fold.querySelector('.process-fold-summary').textContent.trim() : '',
          });
        })()`));
      }
      await push({ type: 'delta', text: '旁白第 ' + n + ' 步：确认格式和进度。' }, 60);
      const tools = n % 2 === 0 ? 2 : 1;
      for (let k = 0; k < tools; k += 1) {
        await push({ type: 'tool', name: 'read_file', args: { path: 'file_' + n + '_' + k + '.md' } }, 30);
        await push({ type: 'tool_done', name: 'read_file', ok: true, ms: 20, result: 'ok' }, 30);
      }
    }
    await push({ type: 'step', n: stepCount + 1 }, 60);
    await push({ type: 'reasoning', text: '开始收尾。' }, 60);
    await sleep(1200);
    const mid = await inspect();
    // P0：流式正文始终在过程折叠外；过程筛选 / 折叠不影响正文；过滤横栏只有一个「跳到回答 ↓」
    const p0Raw = await evalJs(`(() => {
      const row = document.querySelector('#chat .msg.ai');
      const wrap = row.querySelector(':scope > .content-wrap');
      const fold = row._flowWrap || wrap.querySelector('.process-fold');
      const countVisible = () => [...wrap.querySelectorAll(':scope > .content')].filter((n) => {
        const r = n.getBoundingClientRect();
        return getComputedStyle(n).display !== 'none' && r.height > 0 && (n.textContent || '').trim();
      }).length;
      const before = countVisible();
      applyRunFilter(fold, 'think'); const afterThink = countVisible();
      applyRunFilter(fold, 'tool'); const afterTool = countVisible();
      applyRunFilter(fold, 'error'); const afterError = countVisible();
      applyRunFilter(fold, 'all'); const afterAll = countVisible();
      fold.classList.add('collapsed');
      const afterCollapse = countVisible();
      fold.classList.remove('collapsed');
      const jumps = [...fold.querySelectorAll('.run-jump')].map((b) => (b.textContent || '').trim());
      const label = ((fold.querySelector('.run-filter-label') || {}).textContent || '').trim();
      const foot = ((fold.querySelector('.run-foot-text') || {}).textContent || '').trim();
      const inFold = wrap.querySelectorAll('.process-fold .content').length;
      return JSON.stringify({ before, afterThink, afterTool, afterError, afterAll, afterCollapse, jumps, label, foot, inFold });
    })()`);
    const p0 = JSON.parse(String(p0Raw));
    // P1：手动展开过程后，新步骤不抢滚动位置，只在折叠上提示「有新步骤」
    const p1Open = JSON.parse(await evalJs(`(() => {
      const row = document.querySelector('#chat .msg.ai');
      const fold = row._flowWrap;
      const head = fold.querySelector('.process-fold-head');
      fold.classList.add('collapsed');
      head.click();
      return JSON.stringify({ open: !fold.classList.contains('collapsed'), paused: typeof pauseProcessFollow === 'function' });
    })()`));
    await sleep(250);
    const boxBefore = await evalJs(`(() => { const b = chatBox(); return b ? b.scrollTop : 0; })()`);
    await push({ type: 'step', n: stepCount + 2 }, 80);
    await push({ type: 'reasoning', text: '第 8 步新思考：继续检查。' }, 80);
    await sleep(120);
    const p1After = JSON.parse(await evalJs(`(() => {
      const row = document.querySelector('#chat .msg.ai');
      const wrap = row.querySelector(':scope > .content-wrap');
      const fold = row._flowWrap || wrap.querySelector('.process-fold');
      const b = chatBox();
      const badge = fold.querySelector(':scope > .proc-new-steps');
      return JSON.stringify({
        badge: badge ? (badge.textContent || '').trim() : '',
        boxTop: b ? b.scrollTop : 0,
        open: !fold.classList.contains('collapsed'),
      });
    })()`));
    await evalJs(`(() => {
      const row = document.querySelector('#chat .msg.ai');
      const fold = row._flowWrap;
      const badge = fold.querySelector(':scope > .proc-new-steps');
      if (badge) badge.click();
      return true;
    })()`);
    await sleep(100);
    const badgeGone = await evalJs(`(() => {
      const row = document.querySelector('#chat .msg.ai');
      return !row._flowWrap.querySelector(':scope > .proc-new-steps');
    })()`);
    // 最后一段正文（随后 finish 声明收尾）应保持正文，不被吞进折叠
    await push({ type: 'delta', text: '最终答案：四份检测卷已经做好，放在资料库目录里。' }, 500);
    await push({ type: 'tool', name: 'finish', args: { summary: '完成' } }, 80);
    await push({ type: 'tool_done', name: 'finish', ok: true, ms: 1, result: 'ok' }, 500);
    const tail = await inspect();

    const narrKept = mid.narrTexts.filter((t) => t.indexOf('旁白第 ') >= 0).length;
    const visibleNarr = mid.visibleContents.filter((t) => t.indexOf('旁白第 ') >= 0).length;
    const checks = {
      singleFoldMid: mid.foldCount === 1,
      noOlderDoneMid: mid.olderFolds === 0 && mid.doneFolds === 0,
      runningMid: mid.statuses[0] === '进行中',
      titleGoal: mid.titleIsGoal,
      singlePhaseChain: mid.phaseCounts[0] === 3,
      toolCountMid: mid.toolCounts[0] === (stepCount + Math.floor(stepCount / 2)),
      narrationKept: narrKept === 0 && visibleNarr === stepCount,
      noBlankAnswerMid: mid.visibleContents.length >= stepCount,
      answerOutsideFold: p0.inFold === 0 && p0.before === mid.visibleContents.length,
      filtersKeepAnswer: p0.afterThink === p0.before && p0.afterTool === p0.before
        && p0.afterError === p0.before && p0.afterAll === p0.before,
      collapseKeepsAnswer: p0.afterCollapse === p0.before,
      singleJumpToAnswer: p0.jumps.length === 1 && p0.jumps[0] === '跳到回答 ↓',
      filterLabelScoped: p0.label === '过程筛选',
      footCountsClear: /工具步骤 9 · 思考 6/.test(p0.foot) && !/共 0 步/.test(p0.foot),
      defaultCollapsedMid: mid.foldCollapsed === true && thinkingState && thinkingState.foldCollapsed === true,
      headerActionLive: !!thinkingState.headerSummary || !!mid.headerSummary,
      placeholderBeforeAnswer: placeholderStart.exists && placeholderStart.visible && /回答将显示在这里/.test(placeholderStart.text)
        && thinkingState && thinkingState.placeholderVisible === true
        && /回答将显示在这里/.test(thinkingState.placeholderText)
        && /第 1 步|正在|思考|处理/.test(thinkingState.placeholderText),
      placeholderGoneAfterAnswer: mid.hasPlaceholder === false,
      manualOpenNoScrollSteal: p1Open.open && p1After.open && Math.abs(p1After.boxTop - boxBefore) <= 2,
      newStepsBadge: /有新步骤/.test(p1After.badge),
      badgeDismissOnClick: badgeGone === true,
      finalAnswerVisible: tail.visibleContents.some((t) => t.indexOf('最终答案') >= 0),
      finalNotInFold: !tail.narrTexts.some((t) => t.indexOf('最终答案') >= 0),
      stillSingleFold: tail.foldCount === 1,
      noConsoleErrors: errors.length === 0,
    };
    const pass = Object.values(checks).every(Boolean);
    console.log((pass ? '流式单折叠回放：PASS' : '流式单折叠回放：FAIL') + '\n' + JSON.stringify(checks));
    if (!pass) {
      console.log('mid=', JSON.stringify(mid));
      console.log('p0=', JSON.stringify(p0));
      console.log('tail=', JSON.stringify(tail));
      console.log('errors=', errors);
      process.exitCode = 1;
    }
  } finally {
    try { if (ws) ws.close(); } catch { /* ignore */ }
    try { if (browserProc) browserProc.kill(); } catch { /* ignore */ }
    try { if (server) server.kill(); } catch { /* ignore */ }
  }
}
main().catch((e) => { console.error(e); process.exit(1); });
