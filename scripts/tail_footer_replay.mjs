/**
 * Run Footer（答案末尾收尾区）离线回放验收。
 *
 * 用一条包含复核未通过 / 文件改动 / 记忆 / 来源 / 用量 / 结束原因的样本消息，
 * 起临时 TS 服务 + 无头 Edge，检查历史回显与纯聊天降级，并验证展开 / 折叠 / 更多菜单。
 *
 * 用法：node scripts/tail_footer_replay.mjs [--out dir]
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
const OUT_DIR = path.resolve(ROOT, arg('out', 'docs/agent-output-tail-plan-20261220/replay'));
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

const criteria = [
  ['docs', true], ['files', true], ['backup', true], ['names', true], ['csv', true],
  ['mods', false], ['economy', false], ['version', false], ['saves', false], ['dup', false],
].map(([key, passed]) => ({ criterion: '检查项 ' + key, passed, evidence: passed ? '已核对' : '未核对' }));
const gaps = [
  '两条清单标「已部署」但归档里找不到的模组，未列出名称与位置',
  'Economy of 2077 的位置未确认',
  '游戏本体版本号与画质设置尚未写入备份说明',
  '当前在玩的存档还没有拷进 _存档',
  '跨目录真重复约 2.92 GiB 未给处理建议',
  '00_说明.md 的目录层级与当前实际目录不一致',
];
const tools = [];
for (let i = 0; i < 9; i += 1) {
  tools.push({
    tool: 'write_file', write: true, undo: 'tok' + i,
    args: { path: 'm' + i + '.md', content: 'line1\nline2\nline3' },
  });
}
const fixture = {
  saved_at: 1,
  session: {
    id: 's_tail_replay', title: 'Run Footer 回放', updated_at: 1,
    use_memory: true, use_profile: true, scene: 'general', sandbox: 'C:/tmp', agent_enabled: true,
    messages: [
      { role: 'user', content: '把 2077 模组备份按三层重组' },
      {
        role: 'assistant',
        content: '备份重组已收尾：`D:/Game/备份/2077` 现在是 `00_说明.md` + 三层目录。\n\n留给你处理的只有三项。',
        tools,
        sources: [
          { title: '模组清单', url: 'https://example.com/a', snippet: 'a' },
          { title: '备份说明', url: 'https://example.com/b', snippet: 'b' },
          { title: '版本对照', url: 'https://example.com/c', snippet: 'c' },
        ],
        memory: { applied: true, summary: '新增 2', scopes: ['本会话记忆', '用户画像'], undo: 'memtok', changed: { node_add: ['x'] } },
        acceptance_reviews: [{ passed: false, model: 'deepseek-flash', criteria, gaps, suggestions: ['先补清单'], next_action: '补齐 6 条差距后重跑验收' }],
        run_meta: { status: 'done', title: '2077 模组备份重组', duration_ms: 301100, reviews: { count: 1, passed: false }, steps: 41 },
        end_reason: {
          kind: 'done', title: '任务完成', summary: '重复摘要不应出现',
          left: ['当前在玩的存档还没拷进 _存档'], review: { passed: false },
          duration_ms: 301100, tool_calls: 41,
        },
        done_at: 1766000000,
        usage: { model: 'deepseek-flash', prompt: 3440289, completion: 59969, total: 3500258, cached: 3318912, last_prompt: 133136 },
        timing: { total_ms: 301100, rounds: 37, rounds_detail: Array.from({ length: 37 }, () => ({})) },
      },
      { role: 'user', content: '你好' },
      {
        role: 'assistant',
        content: '你好，有什么可以帮你？',
        usage: { model: 'deepseek-flash', prompt: 1200, completion: 20, total: 1220, cached: 900 },
        done_at: 1766000100,
        timing: { total_ms: 1200, rounds: 1, rounds_detail: [{}] },
      },
      { role: 'user', content: '复核通过的情况' },
      {
        role: 'assistant',
        content: '复核通过：所有改动与证据都齐了。',
        tools: tools.slice(0, 2),
        acceptance_reviews: [{
          passed: true, model: 'deepseek-flash',
          criteria: criteria.map((c) => ({ criterion: c.criterion, passed: true, evidence: '已核对' })),
          gaps: [], suggestions: [], next_action: '',
        }],
        run_meta: { status: 'done', title: '复核通过示例', duration_ms: 42000, reviews: { count: 1, passed: true }, steps: 8 },
        end_reason: { kind: 'done', title: '任务完成', summary: '复核通过', left: [], review: { passed: true }, duration_ms: 42000, tool_calls: 8 },
        done_at: 1766000200,
        usage: { model: 'deepseek-flash', prompt: 100000, completion: 1000, total: 101000, cached: 90000 },
        timing: { total_ms: 42000, rounds: 8, rounds_detail: Array.from({ length: 8 }, () => ({})) },
      },
      { role: 'user', content: '网络失败的情况' },
      {
        role: 'assistant',
        content: '写到一半网络断了。',
        tools: [{ tool: 'read_file', args: { path: 'a.md' } }],
        run_meta: { status: 'error', title: '网络失败示例', duration_ms: 12300 },
        end_reason: { kind: 'network', text: '网络连接中断，请重试', action: 'retry' },
        done_at: 1766000300,
        usage: { model: 'deepseek-flash', prompt: 50000, completion: 300, total: 50300, cached: 40000 },
        timing: { total_ms: 12300, rounds: 3, rounds_detail: Array.from({ length: 3 }, () => ({})) },
      },
    ],
  },
};

const INSPECT = `(() => {
  try {
    const rows = [...document.querySelectorAll('#chat .msg.ai')];
    const out = rows.map((row) => {
      const f = row.querySelector(':scope > .content-wrap > .run-footer');
      const wrap = row.querySelector(':scope > .content-wrap');
      const vis = (el) => !!(el && !el.hidden && getComputedStyle(el).display !== 'none');
      const detail = row.querySelector('.rf-review-detail');
      const ev = row.querySelector('.rf-evidence');
      return {
        hasFooter: !!f,
        footerClass: f ? f.className : '',
        footerCount: row.querySelectorAll('.run-footer').length,
        statusVisible: vis(row.querySelector('.rf-state')),
        actionsInside: row.querySelectorAll('.run-footer .rf-actions .msg-actions').length,
        state: (row.querySelector('.rf-state-text') || {}).textContent || '',
        stateClass: (row.querySelector('.rf-state') || {}).className || '',
        sub: (row.querySelector('.rf-state-sub') || {}).textContent || '',
        meta: (row.querySelector('.rf-meta-row') || {}).textContent || '',
        attnVisible: vis(row.querySelector('.rf-attention')),
        attnTitle: (row.querySelector('.rf-attn-title') || {}).textContent || '',
        attnMeta: (row.querySelector('.rf-attn-meta') || {}).textContent || '',
        gaps: [...row.querySelectorAll('.rf-gaps li')].map((x) => x.textContent.trim()),
        toggleText: (row.querySelector('[data-rf-review-toggle]') || {}).textContent || '',
        reviewDetailVisible: vis(detail),
        reviewCardCount: row.querySelectorAll('.rf-review-detail .review-card').length,
        stackReviewCards: row.querySelectorAll('.rf-evidence .review-card').length,
        attnActions: [...row.querySelectorAll('.rf-attn-actions .rf-act-btn')].map((b) => b.textContent.trim()),
        foldStatus: ((row.querySelector('.process-fold-status') || {}).textContent || '').trim(),
        tldr: row.querySelectorAll('.answer-tldr li').length,
        evidenceVisible: vis(ev),
        evidenceOpen: !!(ev && ev.open),
        chips: [...row.querySelectorAll('.rf-chip')].map((x) => x.textContent.replace(/\\s+/g, ' ').trim()),
        filesCard: row.querySelectorAll('.files-changed').length,
        memChip: row.querySelectorAll('.mem-chip').length,
        sourcesBlock: row.querySelectorAll('.run-evidence .sources').length,
        opsVisible: vis(row.querySelector('.rf-ops')),
        opsMain: (row.querySelector('.rf-ops-main') || {}).textContent || '',
        opsDone: (row.querySelector('[data-rf-done-at]') || {}).textContent || '',
        usageInPop: row.querySelectorAll('.rf-usage-pop .usage-line').length,
        popVisible: vis(row.querySelector('.rf-usage-pop')),
        closeTime: row.querySelectorAll('.end-note').length,
        footerHeight: f ? Math.round(f.getBoundingClientRect().height) : 0,
        footerScroll: f ? f.scrollWidth - f.clientWidth : null,
        zoneWidths: f ? [...f.children].map((n) => (n.className || '').split(' ')[0] + ':' + Math.round(n.getBoundingClientRect().width) + '/' + Math.round(n.scrollWidth)) : [],
        primaryActs: [...row.querySelectorAll('.rf-action-bar .rf-act-primary .msg-act')].map((b) => b.dataset.tip || b.getAttribute('aria-label') || ''),
        moreHidden: (row.querySelector('.rf-more-menu') || { classList: { contains: () => true } }).classList.contains('hidden'),
        menuItems: [...row.querySelectorAll('.rf-more-menu .msg-act')].map((b) => b.dataset.tip || b.getAttribute('aria-label') || ''),
        directActions: wrap ? wrap.querySelectorAll(':scope > .msg-actions').length : 0,
        directUsage: wrap ? wrap.querySelectorAll(':scope > .usage-line').length : 0,
        children: wrap ? [...wrap.children].map((n) => (n.className || '').split(' ')[0]).filter(Boolean) : [],
      };
    });
    const chat = document.querySelector('#chat');
    const cr = chat ? chat.getBoundingClientRect() : null;
    const wideEls = cr ? [...chat.querySelectorAll('*')].filter((el) => {
      return el.scrollWidth > el.clientWidth + 1 && el.clientWidth > 0;
    }).slice(0, 12).map((el) => ({
      cls: (el.className || '').toString().split(' ').slice(0, 2).join('.'),
      sw: el.scrollWidth, cw: el.clientWidth,
    })) : [];
    const overflowEls = cr ? [...chat.querySelectorAll('*')].filter((el) => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.right > cr.right + 1;
    }).slice(0, 12).map((el) => ({
      cls: (el.className || '').toString().split(' ').slice(0, 2).join('.'),
      tag: el.tagName,
      right: Math.round(el.getBoundingClientRect().right - cr.right),
      w: Math.round(el.getBoundingClientRect().width),
      text: (el.textContent || '').trim().slice(0, 24),
    })) : [];
    return JSON.stringify({
      rows: out,
      scrollOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      chatOverflow: chat ? chat.scrollWidth - chat.clientWidth : null,
      overflowEls,
      wideEls,
      chatClient: chat ? [chat.clientWidth, chat.scrollWidth] : null,
    });
  } catch (e) { return 'ERR ' + e.message + ' ' + e.stack; }
})()`;

async function main() {
  const tmp = mkdtempSync(path.join(tmpdir(), 'gm-tail-footer-'));
  const dataDir = path.join(tmp, 'data');
  mkdirSync(path.join(dataDir, 'sessions'), { recursive: true });
  mkdirSync(path.join(dataDir, 'session_store'), { recursive: true });
  mkdirSync(OUT_DIR, { recursive: true });
  writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({ chat_context_limit: 128000, reminders_enabled: false, reminder_system_enabled: false }));
  writeFileSync(path.join(dataDir, 'sessions', 'index.json'), JSON.stringify({ current: 's_tail_replay', order: ['s_tail_replay'], deleted: [], saved_at: 1 }));
  writeFileSync(path.join(dataDir, 'session_store', 's_tail_replay.json'), JSON.stringify(fixture));

  let server = null; let browserProc = null; let ws = null; let cdp = null;
  const errors = [];
  try {
    const bun = findBun();
    server = spawn(bun.cmd, ['apps/server/src/index.ts'], {
      cwd: path.join(ROOT, 'ts'),
      env: { ...process.env, GM_PORT: '0', GM_TOKEN: 'tail-replay', GM_DATA_DIR: dataDir },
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
    const profile = mkdtempSync(path.join(tmpdir(), 'gm-tail-edge-'));
    const edgePort = 9800 + (process.pid % 150);
    browserProc = spawn(browser, [
      '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
      '--disable-extensions', `--user-data-dir=${profile}`, `--remote-debugging-port=${edgePort}`,
      '--window-size=1440,1000', `http://127.0.0.1:${port}/`,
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
    await new Promise((res, rej) => { ws.addEventListener('open', res); ws.addEventListener('error', () => rej(new Error('WebSocket 连接失败'))); });
    cdp = new CDP(ws);
    cdp.on((msg) => {
      if (msg.method === 'Runtime.exceptionThrown') errors.push(String(msg.params.exceptionDetails.exception?.description || msg.params.exceptionDetails.text));
      else if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') errors.push('console: ' + msg.params.args.map((a) => a.value || a.description || '').join(' '));
    });
    await cdp.send('Runtime.enable');
    await cdp.send('Page.enable');
    await sleep(4200);
    const evalJs = async (expression) => {
      const r = await cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text || 'evaluate 失败');
      return r.result?.value;
    };
    const inspect = async (label) => {
      const raw = await evalJs(INSPECT);
      if (typeof raw !== 'string' || raw.startsWith('ERR ')) throw new Error(label + ': ' + raw);
      return JSON.parse(raw);
    };
    const shot = async (name) => {
      const r = await cdp.send('Page.captureScreenshot', { format: 'png' });
      writeFileSync(path.join(OUT_DIR, name), Buffer.from(r.data, 'base64'));
    };

    const desktop = await inspect('桌面');
    await shot('desktop.png');
    await evalJs(`(() => { const rows = document.querySelectorAll('#chat .msg.ai'); if (rows[1]) rows[1].scrollIntoView({ block: 'center' }); })()`);
    await sleep(250);
    await shot('desktop-purechat.png');
    // 交互：展开复核详情、证据区、用量明细、更多菜单
    const interactions = await evalJs(`(() => {
      const row = document.querySelector('#chat .msg.ai');
      const out = {};
      row.querySelector('[data-rf-review-toggle]').click();
      out.reviewOpen = !row.querySelector('.rf-review-detail').hidden;
      out.reviewCrit = row.querySelectorAll('.rf-review-detail .review-crit').length;
      row.querySelector('.rf-ev-summary').click();
      out.evidenceOpen = row.querySelector('.rf-evidence').open;
      out.filesVisible = !!row.querySelector('.rf-evidence .fc-list');
      row.querySelector('[data-rf-usage-toggle]').click();
      out.usageOpen = !row.querySelector('.rf-usage-pop').hidden;
      out.usageRows = row.querySelectorAll('.rf-usage-pop .ug-row').length;
      row.querySelector('.rf-more-btn').click();
      out.menuOpen = !row.querySelector('.rf-more-menu').classList.contains('hidden');
      out.menuCount = row.querySelectorAll('.rf-more-menu .msg-act').length;
      out.footerHeightExpanded = Math.round(row.querySelector('.run-footer').getBoundingClientRect().height);
      return JSON.stringify(out);
    })()`);
    const inter = JSON.parse(interactions);
    await sleep(220);
    await shot('desktop-expanded.png');
    // 模拟流式收尾路径：先建实时行、后补工具 / 复核 / 记忆 / 用量 / 操作条 / 结束原因
    const liveRaw = await evalJs(`(() => {
      const row = appendAi('流式收尾正文', '', undefined);
      row._raw = '流式收尾正文';
      row._tools = ${JSON.stringify(tools.slice(0, 1))};
      row._acceptanceReports = ${JSON.stringify([{ passed: false, model: 'deepseek-flash', criteria: criteria.slice(0, 4), gaps: gaps.slice(0, 2), suggestions: [], next_action: '补差距' }])};
      const u = ensureUsageEl(row);
      setUsage(u, { model: 'deepseek-flash', prompt: 1000, completion: 50, total: 1050, cached: 800 }, 1766000400, 3, { total_ms: 21000, rounds: 3, rounds_detail: [{}, {}, {}] }, 'done');
      const ev = ensureRunEvidence(row);
      ev.appendChild(buildMemoryChip({ applied: true, summary: '新增 1', scopes: ['本会话记忆'], undo: 'x1' }, undefined));
      row._wrap.appendChild(buildActions(row, () => row._raw, undefined, 'ai'));
      placeRunEvidence(row);
      applyRunEndReason(row, { kind: 'done', title: '任务完成', summary: '流式摘要', left: [], review: { passed: false }, duration_ms: 21000, tool_calls: 1 }, undefined, { timing: { total_ms: 21000 } });
      placeRunEvidence(row);
      const wrap = row._wrap;
      const out = {
        footer: wrap.querySelectorAll(':scope > .run-footer').length,
        state: (row.querySelector('.rf-state-text') || {}).textContent || '',
        sub: (row.querySelector('.rf-state-sub') || {}).textContent || '',
        attn: !row.querySelector('.rf-attention').hidden,
        chips: [...row.querySelectorAll('.rf-chip')].map((x) => x.textContent.replace(/\\s+/g, ' ').trim()),
        directActions: wrap.querySelectorAll(':scope > .msg-actions').length,
        actionsInside: row.querySelectorAll('.run-footer .rf-actions .msg-actions').length,
        directUsage: wrap.querySelectorAll(':scope > .usage-line').length,
        usageInPop: row.querySelectorAll('.rf-usage-pop .usage-line').length,
        meta: (row.querySelector('.rf-meta-row') || {}).textContent || '',
      };
      row.remove();
      return JSON.stringify(out);
    })()`);
    const live = JSON.parse(liveRaw);

    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
    await cdp.send('Page.reload', { ignoreCache: true });
    await sleep(4200);
    const mobile = await inspect('手机');
    await evalJs(`(() => { const f = document.querySelector('#chat .msg.ai .run-footer'); if (f) f.scrollIntoView({block:'center'}); })()`);
    await sleep(300);
    await shot('mobile.png');

    const first = desktop.rows[0] || {};
    const chatRow = desktop.rows[1] || {};
    const passRow = desktop.rows[2] || {};
    const failRow = desktop.rows[3] || {};
    const mFirst = mobile.rows[0] || {};
    const checks = {
      desktopSingleFooter: desktop.rows.length === 4
        && desktop.rows.every((r) => r.hasFooter && r.footerCount === 1),
      noLegacyTail: first.closeTime === 0 && first.directActions === 0 && first.directUsage === 0
        && first.footerCount === 1,
      outcomeAttention: first.state === '已完成' && /有 6 项待确认/.test(first.sub)
        && /is-warn/.test(first.stateClass) && first.attnVisible && /复核未通过/.test(first.attnTitle),
      gapsTop3: first.gaps.length === 4 && /还有 3 条差距/.test(first.gaps[3] || ''),
      toggleLabel: /查看全部 6 条/.test(first.toggleText),
      evidenceFolded: first.evidenceVisible && !first.evidenceOpen && first.chips.some((c) => /9 个文件/.test(c))
        && first.chips.some((c) => /记忆 \+2/.test(c)) && first.chips.some((c) => /来源 3/.test(c)),
      evidenceContained: first.filesCard === 1 && first.memChip === 1 && first.sourcesBlock === 1,
      opsCompact: first.opsVisible && /deepseek-flash/.test(first.opsMain) && /缓存命中 96\.5%/.test(first.opsMain)
        && first.usageInPop === 1 && !first.popVisible,
      primaryActions: first.primaryActs.length === 2 && first.primaryActs[0] === '复制' && first.primaryActs[1] === '分享'
        && first.moreHidden && first.menuItems.length >= 4,
      pureChatLiteTail: chatRow.hasFooter && /rf-chat/.test(chatRow.footerClass) && !chatRow.statusVisible
        && !chatRow.attnVisible && !chatRow.evidenceVisible && chatRow.actionsInside === 1
        && chatRow.directActions === 0 && chatRow.directUsage === 0 && chatRow.usageInPop === 1
        && chatRow.opsVisible && /deepseek-flash/.test(chatRow.opsMain),
      reviewPass: passRow.hasFooter && passRow.state === '已完成' && passRow.sub === ''
        && /is-ok/.test(passRow.stateClass) && !passRow.attnVisible
        && passRow.chips.some((c) => /复核 10\/10 通过/.test(c)) && passRow.stackReviewCards === 1,
      runFailed: failRow.hasFooter && failRow.state === '未完成' && /is-fail/.test(failRow.stateClass)
        && failRow.attnVisible && /本轮未完成/.test(failRow.attnTitle)
        && /网络连接中断/.test(failRow.attnMeta) && failRow.attnActions.includes('重试')
        && failRow.foldStatus === '已中断' && failRow.tldr === 0,
      interactions: inter.reviewOpen && inter.reviewCrit === 10 && inter.evidenceOpen && inter.filesVisible
        && inter.usageOpen && inter.usageRows >= 3 && inter.menuOpen && inter.menuCount >= 4,
      liveFinalize: live.footer === 1 && live.state === '已完成' && /有 2 项待确认/.test(live.sub)
        && live.attn && live.chips.some((c) => /记忆 \+1/.test(c)) && live.directActions === 0
        && live.actionsInside === 1 && live.directUsage === 0 && live.usageInPop === 1
        && /耗时 21 秒 · 3 次模型调用/.test(live.meta),
      mobileNoOverflow: mobile.scrollOverflow === 0 && mobile.chatOverflow === 0,
      mobileStructure: mFirst.hasFooter && mFirst.attnVisible && mFirst.evidenceVisible && mFirst.opsVisible,
      noConsoleErrors: errors.length === 0,
    };
    const pass = Object.values(checks).every(Boolean);
    const result = {
      captured_at: new Date().toISOString(),
      viewports: { desktop: { width: 1440, height: 1000 }, mobile: { width: 390, height: 844 } },
      checks, interactions: inter, liveFinalize: live, desktop, mobile, consoleErrors: errors, pass,
    };
    writeFileSync(path.join(OUT_DIR, 'result.json'), JSON.stringify(result, null, 2) + '\n', 'utf8');
    console.log(`Run Footer 回放：${pass ? 'PASS' : 'FAIL'}`);
    console.log(JSON.stringify(checks));
    if (!pass) {
      console.log('desktop row0:', JSON.stringify(first));
      console.log('desktop row1:', JSON.stringify(chatRow));
      console.log('desktop row2:', JSON.stringify(passRow));
      console.log('desktop row3:', JSON.stringify(failRow));
      console.log('mobile row0:', JSON.stringify(mFirst));
      console.log('mobile overflowEls:', JSON.stringify(mobile.overflowEls));
      console.log('mobile wideEls:', JSON.stringify(mobile.wideEls), 'chatClient:', JSON.stringify(mobile.chatClient));
      console.log('liveFinalize:', JSON.stringify(live));
      console.log('errors:', errors);
      process.exitCode = 1;
    }
  } finally {
    try { ws?.close(); } catch { /* ignore */ }
    try { browserProc?.kill(); } catch { /* ignore */ }
    try { server?.kill(); } catch { /* ignore */ }
    try { rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

main().catch((e) => { console.error(e && e.stack ? e.stack : String(e)); process.exit(1); });
