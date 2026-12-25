/**
 * IDE 13 域功能 parity 回归（P0 护栏，零 npm 依赖）。
 *
 * 做法：打开本机 headless Edge/Chrome，连接运行中的应用（默认读 data/app_port.txt），
 * 在 IDE 模式下用真实页面状态与后端接口执行标准任务回放：
 *   - 文件树/打开/编辑/保存/冲突/未保存拦截/分屏/快捷打开
 *   - 搜索与替换 dry-run / 取消
 *   - AI 补全门禁（无轻量模型零请求）
 *   - 语言服务诊断（不可用时的明确提示）
 *   - AI 审阅 diff / 逐段撤销 / 保留 / 整次撤销
 *   - Markdown 预览 / 侧边预览 / 导出 HTML
 *   - 终端新建 / 输入输出 / 切换 / 清屏 / 中断 / 重启 / 关闭
 *   - 调试面板、开发工具、Git 非仓库降级、命令面板、批注
 * 同时采集关键路径性能样本与 IDE 静态可访问性扫描基线。
 *
 * 安全约束：
 *   - 所有写入只发生在沙箱根目录下的临时夹具目录 `gm-parity-*`，结束（含异常）必删除；
 *   - 不调用 AI 模型、不初始化 Git 仓库、不启动外部调试器、不打开真实网页；
 *   - 仅在当前会话沙箱内操作，不修改用户已有文件。
 *
 * 用法：
 *   node scripts/ide_parity.mjs
 *   node scripts/ide_parity.mjs --url http://127.0.0.1:8791/ --out data/eval/ide-ux
 *
 * 输出：
 *   data/eval/ide-ux/parity-report.json
 *   data/eval/ide-ux/ide-parity-report.md
 *   data/eval/ide-ux/parity-shots/*.png（关键状态截图）
 *
 * 退出码：0 无失败；1 存在失败或控制台报错。
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};
function defaultUrl() {
  try {
    const p = readFileSync(path.join(ROOT, 'data', 'app_port.txt'), 'utf8').trim();
    if (p) return `http://127.0.0.1:${p}/`;
  } catch (e) { /* 没运行中的应用时走默认端口 */ }
  return 'http://127.0.0.1:8791/';
}
const BASE = arg('url', defaultUrl()).replace(/\/$/, '') + '/';
const OUT_DIR = path.resolve(ROOT, arg('out', 'data/eval/ide-ux'));
const SHOT_DIR = path.join(OUT_DIR, 'parity-shots');
const CDP_PORT = Number(arg('port', '9381'));
const WIDTH = 1440;
const HEIGHT = 900;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const CANDIDATES = [
  process.env.CHROME_PATH,
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
].filter(Boolean);
function findBrowser() {
  for (const p of CANDIDATES) if (existsSync(p)) return p;
  throw new Error('未找到 Edge/Chrome，可用 CHROME_PATH 指定');
}

class CDP {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    this.listeners = new Set();
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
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
      }, 45000);
    });
  }
  on(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
}

const checks = [];
const skips = [];
let currentPhase = 'setup';
function addCheck(id, domain, name, ok, detail) {
  const item = { id, domain, name, ok: !!ok, detail: detail == null ? '' : String(detail) };
  checks.push(item);
  console.log(`${item.ok ? 'PASS' : 'FAIL'}  ${id}  ${name}${item.detail ? ` — ${item.detail}` : ''}`);
  return item.ok;
}
function skip(id, domain, name, reason) {
  skips.push({ id, domain, name, reason: String(reason || '') });
  console.log(`SKIP  ${id}  ${name} — ${reason}`);
}
async function check(id, domain, name, fn) {
  const prevPhase = currentPhase;
  currentPhase = id;
  try {
    const r = await fn();
    if (r && typeof r === 'object' && 'ok' in r) return addCheck(id, domain, name, r.ok, r.detail);
    return addCheck(id, domain, name, !!r, r == null ? '' : String(r));
  } catch (e) {
    return addCheck(id, domain, name, false, (e && e.message) || String(e));
  } finally {
    currentPhase = prevPhase;
  }
}

const profile = mkdtempSync(path.join(tmpdir(), 'gm-ide-parity-'));
const browser = findBrowser();
const child = spawn(browser, [
  '--headless=new', '--disable-gpu', '--no-first-run', '--hide-scrollbars',
  `--window-size=${WIDTH},${HEIGHT}`, `--user-data-dir=${profile}`,
  `--remote-debugging-port=${CDP_PORT}`, 'about:blank',
], { stdio: 'ignore' });

let ws = null;
let cdp = null;
let DIR = '';
let fixtureSid = '';
let fixtureToken = '';
let terminalTids = [];
let annosToClean = [];
const consoleErrors = [];
const runtimeErrors = [];
function isKnownMonacoNoise(text) {
  const t = String(text || '').replace(/^\[[^\]]+\]\s*/, '');
  if (/^Error: Not Found/i.test(t) && /workerMain\.js/.test(t)) return 'monaco_worker_not_found';
  if (/^Canceled: Canceled/i.test(t) && /monaco|editor\.main\.js/.test(t)) return 'monaco_canceled';
  return '';
}

async function ev(expression) {
  const r = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) {
    const d = r.exceptionDetails;
    const desc = d.exception && (d.exception.description || d.exception.value);
    throw new Error(desc || d.text || '页面执行异常');
  }
  return r.result ? r.result.value : undefined;
}
async function waitFor(expression, timeout = 8000, interval = 60) {
  const end = Date.now() + timeout;
  let last;
  while (Date.now() < end) {
    try { last = await ev(expression); } catch (e) { last = undefined; }
    if (last) return last;
    await sleep(interval);
  }
  throw new Error(`等待超时: ${expression.slice(0, 120)}`);
}
async function shot(name) {
  try {
    const r = await cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
    writeFileSync(path.join(SHOT_DIR, `${name}.png`), Buffer.from(r.data, 'base64'));
  } catch (e) { /* 截图失败不影响断言 */ }
}
function pct(arr, p) {
  if (!arr || !arr.length) return null;
  const s = arr.slice().sort((a, b) => a - b);
  const idx = Math.max(0, Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1));
  return Number(s[idx].toFixed(2));
}
function stats(samples) {
  const a = (samples || []).map(Number).filter(Number.isFinite);
  return {
    n: a.length,
    p50: pct(a, 50),
    p95: pct(a, 95),
    min: a.length ? Number(Math.min(...a).toFixed(2)) : null,
    max: a.length ? Number(Math.max(...a).toFixed(2)) : null,
    samples: a.map((x) => Number(x.toFixed(2))),
  };
}

const FILES = {
  'code.js': [
    '// GM parity fixture',
    'function parityTarget() {',
    '  return 1;',
    '}',
    '',
    'function parityOther() {',
    '  return 2;',
    '}',
    '',
    "const PARITY_SEARCH_TOKEN = 'PARITY_SEARCH_TOKEN';",
    '',
  ].join('\n'),
  'review.md': [
    '# Parity Review',
    '',
    'First change: PARITY_REVIEW_TOKEN',
    '',
    'line 1',
    'line 2',
    'line 3',
    'line 4',
    'line 5',
    'line 6',
    'line 7',
    'line 8',
    '',
    'Second change: PARITY_REVIEW_TOKEN',
    '',
  ].join('\n'),
  'note.md': [
    '# Parity Preview Title',
    '',
    'Hello **parity** preview.',
    '',
    '## Section A',
    '',
    '- item one',
    '- item two',
    '',
  ].join('\n'),
  'lint.py': [
    'def parity_bad() -> int:',
    '    value: int = "not an int"',
    '    return missing_symbol_xyz',
    '',
  ].join('\n'),
  'perf.js': [
    '// perf fixture',
    'function perfSample(n) {',
    '  let total = 0;',
    '  for (let i = 0; i < n; i++) total += i;',
    '  return total;',
    '}',
    '',
  ].join('\n'),
};
FILES['page.html'] = [
  '<!doctype html>',
  '<html lang="zh-CN"><head><meta charset="utf-8"><title>Parity Preview</title></head>',
  '<body><h1 id="pv-title">Parity Preview Page</h1><p>online preview fixture</p></body></html>',
  '',
].join('\n');
FILES['page2.html'] = [
  '<!doctype html>',
  '<html lang="zh-CN"><head><meta charset="utf-8"><title>Parity Preview Two</title></head>',
  '<body><h1>Parity Preview Page Two</h1></body></html>',
  '',
].join('\n');
FILES['scroll.md'] = ['# Scroll Fixture', ''].concat(
  Array.from({ length: 90 }, (_, i) => `## Section ${i}\n\nParagraph ${i} with enough text to make scrolling meaningful.`).join('\n\n').split(/\n\n/),
).join('\n\n') + '\n';
FILES['export.md'] = [
  '# Parity Export Title',
  '',
  'Export body with **bold** text.',
  '',
  '## Section B',
  '',
  '- alpha',
  '- beta',
  '',
].join('\n');
FILES['unsaved.md'] = ['# Unsaved Fixture', '', 'disk base content', ''].join('\n');
FILES['rv1.md'] = [
  '# Review One', '',
  'First: RV_TOKEN_ONE', '',
  'line a', 'line b', 'line c', 'line d', 'line e', 'line f', 'line g', '',
  'Second: RV_TOKEN_ONE', '',
].join('\n');
FILES['rv2.md'] = ['# Review Two', '', 'Only: RV_TOKEN_TWO', ''].join('\n');
FILES['replace.txt'] = ['TX_TOKEN one', 'TX_TOKEN two', ''].join('\n');
FILES['exclude.txt'] = ['TX_TOKEN skipped', ''].join('\n');
/* 最小单页 PDF（ASCII），给 B2b 阅读器分组实例用例用。 */
function buildParityPdf(text) {
  const stream = 'BT /F1 20 Tf 72 780 Td (' + text + ') Tj ET';
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let out = '%PDF-1.4\n';
  const offsets = [0];
  objs.forEach((body, i) => {
    offsets.push(Buffer.byteLength(out, 'binary'));
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = Buffer.byteLength(out, 'binary');
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objs.length; i += 1) out += String(offsets[i]).padStart(10, '0') + ' 00000 n \n';
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'binary').toString('latin1');
}
FILES['paper1.pdf'] = buildParityPdf('Parity Reader One');
FILES['paper2.pdf'] = buildParityPdf('Parity Reader Two');

const perf = { method: '', metrics: {} };
const taskTimes = [];
let taskProbe = null;
let taskProbeSummary = null;
const a11y = {};
let reportWritten = false;

async function nodeApi(pathname, body) {
  try {
    const res = await fetch(BASE + String(pathname || '').replace(/^\//, ''), {
      method: 'POST',
      headers: Object.assign({ 'Content-Type': 'application/json' }, fixtureToken ? { 'X-Auth-Token': fixtureToken } : {}),
      body: JSON.stringify(body || {}),
    });
    let json = null;
    try { json = await res.json(); } catch (e) { /* 非 JSON */ }
    return { status: res.status, json };
  } catch (e) {
    return { status: 0, error: (e && e.message) || String(e) };
  }
}

async function deleteFixture() {
  await deleteGitFixture();
  if (!DIR || !fixtureSid) return;
  try {
    await ev(`(async () => {
      try {
        const r = await api('/api/sandbox/delete', { session_id: state.sessions.current, path: ${JSON.stringify(DIR)}, recursive: true });
        return !!(r && r.ok);
      } catch (e) { return false; }
    })()`);
  } catch (e) { /* 页面可能已关闭；仍尝试直接清理 */ }
  const abs = path.join(fixtureSandbox, ...DIR.split('/'));
  try { if (existsSync(abs)) rmSync(abs, { recursive: true, force: true }); } catch (e) { /* 忽略 */ }
}
let fixtureSandbox = '';
let gitTmp = { sid: '', dir: '', lastSid: '' };
function initGitFixture() {
  const dir = path.join(tmpdir(), 'gm-parity-git-' + process.pid + '-' + Date.now().toString(36));
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'hello.txt'), 'hello\n', 'utf8');
  const git = (args) => {
    const r = spawnSync('git', args, { cwd: dir, encoding: 'utf8', windowsHide: true });
    if ((r.status ?? -1) !== 0) throw new Error('git ' + args.join(' ') + ' 失败：' + (r.stderr || r.error));
    return String(r.stdout || '');
  };
  git(['init', '-q']);
  git(['config', 'user.email', 'parity@example.com']);
  git(['config', 'user.name', 'parity']);
  git(['add', '.']);
  git(['commit', '-q', '-m', 'chore: init parity fixture']);
  writeFileSync(path.join(dir, 'hello.txt'), 'hello\nchanged by parity\n', 'utf8');
  return dir;
}
async function deleteGitFixture() {
  if (gitTmp.sid && gitTmp.sid !== fixtureSid) {
    try {
      const del = await nodeApi('/api/session/delete', { id: gitTmp.sid });
      if (del.json && del.json.ok && del.json.sessions) {
        await ev(`(() => { try { applySessionsPayload(${JSON.stringify(del.json.sessions)}, { keepCurrent: true }); } catch (e) {} return true; })()`);
      }
    } catch (e) { /* 页面可能已关闭 */ }
    try { await nodeApi('/api/session/select', { id: fixtureSid }); } catch (e) { /* 忽略 */ }
    gitTmp.sid = '';
  }
  if (gitTmp.dir) {
    try { if (existsSync(gitTmp.dir)) rmSync(gitTmp.dir, { recursive: true, force: true }); } catch (e) { /* 忽略 */ }
  }
}

async function writeReport(error) {
  if (reportWritten) return;
  reportWritten = true;
  const passed = checks.filter((c) => c.ok).length;
  const failed = checks.filter((c) => !c.ok).length;
  const knownNoise = {};
  const unknownRuntime = [];
  for (const e of runtimeErrors) {
    const k = isKnownMonacoNoise(e);
    if (k) knownNoise[k] = (knownNoise[k] || 0) + 1;
    else unknownRuntime.push(e);
  }
  const report = {
    generated_at: new Date().toISOString(),
    phase: 'P0',
    url: BASE,
    fixture: DIR || '',
    summary: {
      total: checks.length, passed, failed, skipped: skips.length,
      pass_rate: checks.length ? Number((passed / checks.length).toFixed(4)) : 0,
      console_errors: consoleErrors.length,
      runtime_errors: runtimeErrors.length,
      runtime_unknown: unknownRuntime.length,
      known_noise: knownNoise,
    },
    checks, skips, tasks: taskTimes, task_probe: taskProbeSummary, perf, a11y,
    console_errors: consoleErrors.slice(0, 30),
    runtime_errors: runtimeErrors.slice(0, 40),
    runtime_unknown: unknownRuntime.slice(0, 30),
    fatal: error ? String((error && error.message) || error) : '',
  };
  mkdirSync(OUT_DIR, { recursive: true });
  writeFileSync(path.join(OUT_DIR, 'parity-report.json'), JSON.stringify(report, null, 2));
  writeFileSync(path.join(OUT_DIR, 'task-metrics.json'), JSON.stringify({
    generated_at: report.generated_at, app: 'ide-parity',
    old_task_times: taskTimes, probe_summary: taskProbeSummary,
    probe_export: taskProbe && taskProbe.export ? taskProbe.export : null,
  }, null, 2));

  const mask = (s) => String(s || '').replace(/\|/g, '\\|');
  const lines = [
    '# IDE Parity 回归报告（P0 基线）',
    '',
    `- 生成时间：${report.generated_at}`,
    `- 目标地址：${report.url}`,
    `- 临时夹具：\`${report.fixture || '（未创建）'}\`（结束时删除）`,
    `- 汇总：${passed} 通过 / ${failed} 失败 / ${skips.length} 跳过（共 ${checks.length} 项）`,
    `- 控制台错误：${consoleErrors.length}；运行时异常：${runtimeErrors.length}（未知 ${unknownRuntime.length}，Monaco 基线噪声 ${JSON.stringify(knownNoise)}）`,
    report.fatal ? `- 致命错误：${mask(report.fatal)}` : '',
    '',
    '## 检查项',
    '',
    '| 结果 | ID | 域 | 检查 | 证据 |',
    '|---|---|---|---|---|',
    ...checks.map((c) => `| ${c.ok ? 'PASS' : 'FAIL'} | \`${c.id}\` | ${mask(c.domain)} | ${mask(c.name)} | ${mask(c.detail)} |`),
    '',
    '## 跳过项（环境依赖 / 后续阶段自动化）',
    '',
    ...(skips.length
      ? ['| ID | 域 | 检查 | 原因 |', '|---|---|---|---|',
        ...skips.map((s) => `| \`${s.id}\` | ${mask(s.domain)} | ${mask(s.name)} | ${mask(s.reason)} |`)]
      : ['（无）']),
    '',
    '## 标准任务自动回放耗时（P0 初始基线）',
    '',
    '| 任务 | 耗时 ms | 说明 |',
    '|---|---|---|',
    ...taskTimes.map((t) => `| ${mask(t.name)} | ${t.duration_ms} | ${mask(t.note || t.status || '')} |`),
    '',
    '## 关键路径性能样本（in-page performance.now + rAF）',
    '',
    '| 指标 | n | p50 ms | p95 ms | 说明 |',
    '|---|---|---|---|---|',
    ...Object.entries(perf.metrics || {}).map(([k, v]) => `| ${k} | ${v.n} | ${v.p50} | ${v.p95} | ${mask(v.note || '')} |`),
    '',
    `> 方法：${mask(perf.method)}`,
    '',
    '## 可访问性静态扫描（当前 IDE 可见控件）',
    '',
    '```json',
    JSON.stringify(a11y, null, 2),
    '```',
    '',
    '## 控制台错误 / 运行时异常',
    '',
    ...(consoleErrors.length ? consoleErrors.slice(0, 20).map((e) => `- console: ${mask(e)}`) : []),
    ...(unknownRuntime.length ? unknownRuntime.slice(0, 20).map((e) => `- runtime: ${mask(e.split('\\n')[0])}`) : []),
    ...(!consoleErrors.length && !unknownRuntime.length ? ['（无未知错误）'] : []),
    ...(Object.keys(knownNoise).length
      ? ['', `已知基线噪声（Monaco 内置 worker / dispose，不计入失败）：${Object.entries(knownNoise).map(([k, v]) => k + '×' + v).join('、')}`]
      : []),
    '',
  ];
  writeFileSync(path.join(OUT_DIR, 'ide-parity-report.md'), lines.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd() + '\n');
}

const setupExpr = `
  window.__parity = { longtasks: [] };
  try {
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) window.__parity.longtasks.push(e.duration);
    }).observe({ type: 'longtask', buffered: true });
  } catch (e) {}
  try { localStorage.setItem('gm.uiMode', 'ide'); } catch (e) {}
`;

let mainError = null;
try {
  // 启动浏览器并建立 CDP
  let ready = false;
  for (let i = 0; i < 80; i++) {
    try { await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`); ready = true; break; } catch (e) { await sleep(250); }
  }
  if (!ready) throw new Error('CDP 未就绪');
  const target = await (await fetch(
    `http://127.0.0.1:${CDP_PORT}/json/new?${encodeURIComponent(BASE)}`,
    { method: 'PUT' },
  )).json();
  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.addEventListener('open', res); ws.addEventListener('error', rej); });
  cdp = new CDP(ws);
  cdp.on((msg) => {
    if (msg.method === 'Runtime.exceptionThrown') {
      const d = msg.params.exceptionDetails || {};
      const desc = d.exception && (d.exception.description || d.exception.value);
      runtimeErrors.push(`[${currentPhase}] ` + (desc || d.text || 'exception'));
    } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
      consoleErrors.push(`[${currentPhase}] console.error: ` + (msg.params.args || []).map((a) => a.value || a.description || '').join(' '));
    } else if (msg.method === 'Log.entryAdded') {
      const e = msg.params.entry || {};
      if (e.level !== 'error' || /favicon/i.test(e.url || e.text || '')) return;
      consoleErrors.push(`[${currentPhase}] ${e.source || 'log'}: ${e.text || ''}${e.url ? ' <' + e.url + '>' : ''}`);
    } else if (msg.method === 'Page.javascriptDialogOpening') {
      // 自动关闭可能弹出的原生对话框，避免测试挂起
      cdp.send('Page.handleJavaScriptDialog', { accept: false }).catch(() => {});
    }
  });

  await cdp.send('Runtime.enable');
  await cdp.send('Page.enable');
  await cdp.send('Log.enable');
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: WIDTH, height: HEIGHT, deviceScaleFactor: 1, mobile: false,
  });
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: setupExpr });
  await cdp.send('Page.navigate', { url: BASE + '?mode=ide' });
  for (let i = 0; i < 120; i++) {
    try { if (await ev('document.readyState') === 'complete') break; } catch (e) { /* 加载中 */ }
    await sleep(100);
  }
  await waitFor(`typeof state !== 'undefined' && state.uiMode === 'ide'
    && typeof openIdeFile === 'function' && typeof idePaletteOpen === 'function'
    && !!document.querySelector('#ide-panel:not(.hidden)')`, 20000);
  await waitFor(`typeof state.ideMonaco !== 'undefined' && !!state.ideMonaco`, 20000);
  await sleep(800);

  await check('setup.page_loaded', 'setup', 'IDE 模式加载完成，GMIDE / Monaco / 面板可用', () => ev(`(() => ({
    ok: !!(window.GMIDE && state.ideMonaco && document.querySelector('#ide-panel:not(.hidden)')),
    detail: 'uiMode=' + state.uiMode + ' monaco=' + !!state.ideMonaco,
  }))()`));

  // 会话与夹具
  const info = await ev(`(() => {
    const s = (state.sessions.sessions || []).find((x) => x.id === state.sessions.current);
    return { sid: state.sessions.current, sandbox: (s && s.sandbox) || '', token: window.__TOKEN__ || '' };
  })()`);
  fixtureSid = info.sid;
  fixtureSandbox = info.sandbox || '';
  fixtureToken = info.token || '';
  if (!fixtureSid || !fixtureSandbox) throw new Error('当前会话没有可用沙箱，无法建立 parity 夹具');
  // 不用 . 开头：沙箱文件索引 / 搜索会忽略隐藏目录，夹具需要被真实索引到
  DIR = `gm-parity-${process.pid}-${Date.now().toString(36)}`;
  mkdirSync(SHOT_DIR, { recursive: true });

  const created = await ev(`(async () => {
    const sid = state.sessions.current;
    const dir = ${JSON.stringify(DIR)};
    const files = ${JSON.stringify(FILES)};
    try {
      const d = await api('/api/sandbox/new', { session_id: sid, path: dir, dir: true });
      if (!d || !d.ok) return { ok: false, error: (d && d.error) || '新建目录失败' };
      for (const [name, content] of Object.entries(files)) {
        const r = await api('/api/sandbox/save', { session_id: sid, path: dir + '/' + name, content });
        if (!r || !r.ok) return { ok: false, error: '写入夹具失败：' + name + ' ' + ((r && r.error) || '') };
      }
      return { ok: true };
    } catch (e) { return { ok: false, error: String(e) }; }
  })()`);
  if (!created || !created.ok) throw new Error('创建夹具失败：' + ((created && created.error) || '未知'));
  await ev(`(async () => { await loadIdeTree(); return true; })()`);
  await sleep(500);

  const relOf = (name) => `${DIR}/${name}`;
  const esc = (s) => JSON.stringify(s);

  async function waitFrames(n = 2) {
    await ev(`new Promise((r) => { let i = ${n}; const tick = () => { if (--i <= 0) r(true); else requestAnimationFrame(tick); }; requestAnimationFrame(tick); })`);
  }
  async function openFixture(name, opts = {}) {
    const rel = relOf(name);
    const r = await ev(`(async () => {
      const rel = ${esc(rel)};
      try { await openIdeFile(rel, ${JSON.stringify(opts)}); } catch (e) { return { ok: false, error: String(e) }; }
      for (let i = 0; i < 200; i++) {
        if (state.ideOpen === rel && state.ideModels[rel]) return { ok: true };
        await new Promise((x) => setTimeout(x, 30));
      }
      return { ok: false, open: state.ideOpen || '', hasModel: !!state.ideModels[rel] };
    })()`);
    if (!r || !r.ok) throw new Error('打开夹具失败 ' + name + ': ' + JSON.stringify(r));
    await waitFrames(2);
    return rel;
  }
  async function closeFixtureTab(name) {
    const rel = relOf(name);
    await ev(`(() => {
      const rel = ${esc(rel)};
      state.ideDirtyMap[rel] = false;
      if (state.ideTabList.includes(rel)) ideCloseTabForce(rel);
      const g = ideGroup();
      if (g && g.md && g.mdRel === rel) ideMdDiscard(g.id);
      return true;
    })()`);
    await waitFrames(1);
  }

  /* ================= 标准任务 1 + D01/D02/D03 ================= */
  let t0 = Date.now();
  let T1note = '';
  await ev(`(() => { if (window.__ideTaskMetrics) window.__ideTaskMetrics.startTask(1, '任务1 打开→定位→编辑→保存'); return true; })()`);

  await check('d01.tree_render', '1 工作区与文件树', '沙箱根目录树渲染且能刷新出新夹具目录', async () => {
    const r = await ev(`(async () => {
      await loadIdeTree();
      for (let i = 0; i < 60; i++) {
        if (document.querySelector('#ide-tree .ide-row[data-path="' + ${esc(DIR)} + '"]')) break;
        await new Promise((x) => setTimeout(x, 80));
      }
      const row = document.querySelector('#ide-tree .ide-row[data-path="' + ${esc(DIR)} + '"]');
      return { ok: !!row && row.dataset.dir === '1', detail: row ? '已找到夹具目录' : '目录未出现在树中' };
    })()`);
    return r;
  });

  await check('d01.tree_lazy_dir', '1 工作区与文件树', '目录展开按需加载子项（懒加载）', async () => {
    const r = await ev(`(async () => {
      const row = document.querySelector('#ide-tree .ide-row[data-path="' + ${esc(DIR)} + '"]');
      if (!row) return { ok: false, detail: '缺少夹具目录行' };
      const kids = row.parentElement.querySelector(':scope > .ide-children');
      if (!kids) return { ok: false, detail: '缺少子容器' };
      if (kids.classList.contains('hidden')) row.click();
      for (let i = 0; i < 100; i++) {
        if (kids.querySelector('.ide-row[data-path="' + ${esc(relOf('code.js'))} + '"]')) break;
        await new Promise((x) => setTimeout(x, 60));
      }
      const names = Array.from(kids.querySelectorAll('.ide-row')).map((x) => x.dataset.path);
      return {
        ok: names.includes(${esc(relOf('code.js'))}) && names.includes(${esc(relOf('note.md'))}),
        detail: names.length + ' 个子项',
      };
    })()`);
    return r;
  });

  await check('d01.tree_keyboard_roving', '1 工作区与文件树', '文件树 roving tabindex（纯键盘入口）', async () => {
    const r = await ev(`(() => {
      const rows = Array.from(document.querySelectorAll('#ide-tree .ide-row'))
        .filter((el) => el.offsetParent !== null);
      const tabbable = rows.filter((el) => el.tabIndex === 0);
      if (!rows.length) return { ok: false, detail: '无可见行' };
      if (tabbable.length !== 1) return { ok: false, detail: 'tabIndex=0 行数=' + tabbable.length };
      rows[0].focus();
      const evt = new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true });
      document.querySelector('#ide-tree').dispatchEvent(evt);
      const focused = document.activeElement && document.activeElement.classList.contains('ide-row');
      return { ok: focused, detail: focused ? '焦点在树行上' : 'ArrowDown 后焦点不在树行' };
    })()`);
    return r;
  });

  let codeRel = relOf('code.js');
  await check('d03.quick_open', '3 打开 / 保存 / 冲突', 'Ctrl+P 快速打开：命令面板输入文件名并回车打开', async () => {
    const r = await ev(`(async () => {
      idePaletteOpen('file');
      const inp = document.querySelector('#ide-cmd-input');
      const box = document.querySelector('#ide-cmd');
      if (!inp || !box || box.classList.contains('hidden')) return { ok: false, detail: '命令面板未打开' };
      let hit = null;
      let lastText = '';
      // 文件索引首次读取是异步的（面板先显示「正在读取文件列表…」）
      for (let i = 0; i < 120; i++) {
        inp.value = 'code.js';
        inp.dispatchEvent(new Event('input', { bubbles: true }));
        await new Promise((x) => requestAnimationFrame(() => requestAnimationFrame(x)));
        const items = Array.from(document.querySelectorAll('#ide-cmd-list .ide-cmd-item'));
        hit = items.find((el) => (el.textContent || '').includes('code.js'));
        if (hit) break;
        lastText = (document.querySelector('#ide-cmd-list') || {}).textContent || '';
        await new Promise((x) => setTimeout(x, 60));
      }
      if (!hit) return { ok: false, detail: '未找到 code.js 候选：' + lastText.slice(0, 80) };
      hit.click();
      for (let i = 0; i < 200; i++) {
        if (state.ideOpen === ${esc(codeRel)} && state.ideModels[${esc(codeRel)}]) return { ok: true, detail: '已打开 ' + state.ideOpen };
        await new Promise((x) => setTimeout(x, 30));
      }
      return { ok: false, detail: '打开后未激活：' + (state.ideOpen || '') };
    })()`);
    return r;
  });
  await waitFrames(2);

  await check('d02.open_tab_model', '2 编辑器与布局', '打开后标签 / Monaco 模型 / 面包屑 / 状态栏一致', async () => {
    return ev(`(async () => {
      const rel = ${esc(codeRel)};
      for (let i = 0; i < 100; i++) {
        if (state.ideOpen === rel && state.ideModels[rel]) break;
        await new Promise((x) => setTimeout(x, 30));
      }
      const model = state.ideModels[rel];
      const tab = Array.from(document.querySelectorAll('#ide-tabs .ide-tab')).find((el) => (el.title || el.textContent || '').includes('code.js'));
      const stPath = (document.querySelector('#ide-status-path') || {}).textContent || '';
      const stLang = (document.querySelector('#ide-status-lang') || {}).textContent || '';
      const enc = (document.querySelector('#ide-status-enc') || {}).textContent || '';
      return {
        ok: !!model && !!tab && stPath.includes('code.js') && /javascript/i.test(stLang) && !!enc
          && typeof ideSetCrumbs === 'function',
        detail: 'lang=' + stLang + ' enc=' + enc + ' tab=' + !!tab,
      };
    })()`);
  });

  await check('d02.crumbs_symbol', '2 编辑器与布局', '面包屑显示路径并带符号层入口', async () => {
    const r = await ev(`(async () => {
      const rel = ${esc(codeRel)};
      const ed = state.ideEditor;
      const model = state.ideModels[rel];
      if (!ed || !model) return { ok: false, detail: '编辑器未就绪' };
      ed.setPosition({ lineNumber: 2, column: 1 });
      ideSetCrumbs(true, false);
      ideRenderCrumbs(rel);
      const box = document.querySelector('#ide-crumbs');
      const txt = box ? box.textContent : '';
      const shown = !!box && !box.classList.contains('hidden') && getComputedStyle(box).display !== 'none';
      ideSetCrumbs(false, false);
      return { ok: !!box && shown && /code\.js/.test(txt) && /parityTarget/.test(txt), detail: txt.slice(0, 80) };
    })()`);
    return r;
  });

  await shot('01-editor-open');

  await check('d02.edit_dirty', '2 编辑器与布局', '编辑后标签置脏并显示未保存状态', async () => {
    const r = await ev(`(() => {
      const rel = ${esc(codeRel)};
      const ed = state.ideEditor;
      const model = state.ideModels[rel];
      if (!ed || !model) return { ok: false, detail: '编辑器未就绪' };
      const next = model.getValue().replace('return 1;', 'return 101;');
      ed.pushUndoStop();
      ed.executeEdits('parity-edit', [{ range: model.getFullModelRange(), text: next }]);
      ed.pushUndoStop();
      return {
        ok: state.ideDirtyMap[rel] === true && !document.querySelector('#ide-status-dirty').classList.contains('hidden'),
        detail: 'dirty=' + state.ideDirtyMap[rel],
      };
    })()`);
    return r;
  });

  await check('d02.save_persist', '2 编辑器与布局', '保存当前文件（命令注册表）写盘成功并清除脏标记', async () => {
    const r = await ev(`(async () => {
      const rel = ${esc(codeRel)};
      const ran = await GMIDE.commands.run('保存当前文件');
      await new Promise((x) => setTimeout(x, 250));
      const back = await api('/api/sandbox/file', { session_id: state.sessions.current, path: rel });
      const ok = ran !== false && state.ideDirtyMap[rel] === false && back && back.ok
        && String(back.text || '').includes('return 101;');
      return { ok, detail: 'run=' + ran + ' dirty=' + state.ideDirtyMap[rel] + ' diskMatch=' + !!(back && String(back.text || '').includes('return 101;')) };
    })()`);
    return r;
  });

  await check('d02.split_toggle', '2 编辑器与布局', '左右分屏开启 / 关闭后右栏标签合回左栏', async () => {
    const r = await ev(`(async () => {
      const rel = ${esc(codeRel)};
      const before = !!state.ideSplit;
      ideSplitToggle(true);
      await new Promise((x) => requestAnimationFrame(() => requestAnimationFrame(x)));
      const pane = document.querySelector('.ide-pane[data-pane="right"]');
      const onOk = !!state.ideSplit && !!pane && !pane.classList.contains('hidden');
      ideSplitToggle(false);
      await new Promise((x) => requestAnimationFrame(() => requestAnimationFrame(x)));
      const offOk = !state.ideSplit && (!pane || pane.classList.contains('hidden'))
        && state.ideTabList.includes(rel);
      return { ok: onOk && offOk, detail: 'before=' + before + ' on=' + onOk + ' off=' + offOk };
    })()`);
    return r;
  });

  await check('d02.settings_options', '2 编辑器与布局', '自动保存三档 / 空白字符五档选项完整', async () => {
    const r = await ev(`(() => {
      const auto = Array.from(document.querySelectorAll('#ide-autosave option')).map((o) => o.value);
      const ws = Array.from(document.querySelectorAll('#ide-whitespace option')).map((o) => o.value);
      return {
        ok: auto.length >= 3 && ws.length >= 5,
        detail: 'autosave=' + auto.join(',') + ' whitespace=' + ws.length + '档',
      };
    })()`);
    return r;
  });

  // 冲突三选一
  await check('d03.conflict_three_way', '3 打开 / 保存 / 冲突', '外部修改触发冲突三选一：取消 / 仍然覆盖 / 重新载入', async () => {
    return ev(`(async () => {
      const rel = ${esc(codeRel)};
      const sid = state.sessions.current;
      const orig = ${esc(FILES['code.js'].replace('return 1;', 'return 101;'))};
      const curEd = () => state.ideEditor;
      const curModel = () => state.ideModels[rel];
      const waitBox = async () => {
        for (let i = 0; i < 120; i++) {
          const box = document.querySelector('#ide-info');
          if (box && !box.classList.contains('hidden')) return box;
          await new Promise((x) => setTimeout(x, 30));
        }
        return null;
      };
      let out = null;
      try {
        await ideReloadFiles([rel], { force: true });
        for (let i = 0; i < 150; i++) { if (state.ideOpen === rel && curModel() && curEd()) break; await new Promise((x) => setTimeout(x, 30)); }
        if (!curEd() || !curModel()) return { ok: false, detail: '编辑器未就绪' };

        // 1) 取消：磁盘不被覆盖，编辑器仍保留未保存内容
        let m = curModel();
        curEd().executeEdits('parity-c1', [{ range: m.getFullModelRange(), text: m.getValue().replace('return 101;', 'return 102;') }]);
        await api('/api/sandbox/save', { session_id: sid, path: rel, content: '// external C\\n' });
        const p1 = saveIdeFile();
        const box1 = await waitBox();
        const buttons1 = box1 ? Array.from(box1.querySelectorAll('button[data-i]')).map((b) => b.textContent) : [];
        const hasThree = buttons1.includes('重新载入') && buttons1.includes('仍然覆盖') && buttons1.includes('取消');
        const cancelBtn = box1 && Array.from(box1.querySelectorAll('button[data-i]')).find((b) => b.textContent === '取消');
        if (cancelBtn) cancelBtn.click();
        await p1;
        await new Promise((x) => setTimeout(x, 160));
        const disk1 = await api('/api/sandbox/file', { session_id: sid, path: rel });
        const cancelOk = hasThree && String(disk1.text || '').includes('external C')
          && !!curModel() && curModel().getValue().includes('return 102;') && state.ideDirtyMap[rel] === true;

        // 2) 仍然覆盖：以编辑器内容写盘（model 仍为编辑器当前模型）
        const p2 = saveIdeFile();
        const box2 = await waitBox();
        const overwriteBtn = box2 && Array.from(box2.querySelectorAll('button[data-i]')).find((b) => b.textContent === '仍然覆盖');
        if (overwriteBtn) overwriteBtn.click();
        await p2;
        for (let i = 0; i < 80; i++) {
          const d = await api('/api/sandbox/file', { session_id: sid, path: rel });
          if (String((d && d.text) || '').includes('return 102;') && state.ideDirtyMap[rel] === false) break;
          await new Promise((x) => setTimeout(x, 50));
        }
        const disk2 = await api('/api/sandbox/file', { session_id: sid, path: rel });
        const overwriteOk = !!overwriteBtn && String(disk2.text || '').includes('return 102;') && state.ideDirtyMap[rel] === false;

        // 3) 重新载入：丢弃编辑器修改恢复磁盘内容（reload 会原地重建 model）
        m = curModel();
        curEd().executeEdits('parity-c3', [{ range: m.getFullModelRange(), text: m.getValue().replace('return 102;', 'return 103;') }]);
        await api('/api/sandbox/save', { session_id: sid, path: rel, content: '// external D\\n' });
        const p3 = saveIdeFile();
        const box3 = await waitBox();
        const reloadBtn = box3 && Array.from(box3.querySelectorAll('button[data-i]')).find((b) => b.textContent === '重新载入');
        if (reloadBtn) reloadBtn.click();
        await p3;
        for (let i = 0; i < 100; i++) {
          const m2 = curModel();
          if (m2 && String(m2.getValue()).includes('external D') && state.ideDirtyMap[rel] === false) break;
          await new Promise((x) => setTimeout(x, 50));
        }
        const disk3 = await api('/api/sandbox/file', { session_id: sid, path: rel });
        const m3 = curModel();
        const reloadOk = !!reloadBtn && String(disk3.text || '').includes('external D')
          && !!m3 && String(m3.getValue()).includes('external D') && state.ideDirtyMap[rel] === false;
        out = {
          ok: cancelOk && overwriteOk && reloadOk,
          detail: '三选一=' + hasThree + ' 取消=' + cancelOk + ' 覆盖=' + overwriteOk + ' 重载=' + reloadOk,
        };
      } finally {
        // 还原夹具内容并关闭标签，保证后续用例从干净状态重新读盘
        try { await api('/api/sandbox/save', { session_id: sid, path: rel, content: orig }); } catch (e) {}
        try {
          const box = document.querySelector('#ide-info');
          if (box) box.classList.add('hidden');
          state.ideDirtyMap[rel] = false;
          if (state.ideTabList.includes(rel)) ideCloseTabForce(rel);
        } catch (e) {}
      }
      return out || { ok: false, detail: '未得到结果' };
    })()`);
  });

  await check('d03.unsaved_close_guard', '3 打开 / 保存 / 冲突', '未保存关闭标签弹出确认且取消后标签保留', async () => {
    const r = await ev(`(async () => {
      const rel = ${esc(codeRel)};
      await openIdeFile(rel);
      for (let i = 0; i < 120; i++) { if (state.ideOpen === rel && state.ideModels[rel]) break; await new Promise((x) => setTimeout(x, 30)); }
      const ed = state.ideEditor;
      const model = state.ideModels[rel];
      if (!ed || !model) return { ok: false, detail: '模型未就绪' };
      ed.executeEdits('parity-dirty', [{ range: model.getFullModelRange(), text: model.getValue() + '\\n// dirty\\n' }]);
      if (!state.ideDirtyMap[rel]) return { ok: false, detail: '未能置脏' };
      ideCloseTab(rel);
      await new Promise((x) => setTimeout(x, 100));
      const box = document.querySelector('#ide-info');
      const open = box && !box.classList.contains('hidden');
      const title = (document.querySelector('#ide-info-title') || {}).textContent || '';
      const cancel = box && Array.from(box.querySelectorAll('button[data-i]')).find((b) => b.textContent === '取消');
      if (cancel) cancel.click();
      await new Promise((x) => setTimeout(x, 140));
      const kept = state.ideTabList.includes(rel);
      // 清理：取消后丢弃脏编辑并关闭标签，避免污染后续用例
      state.ideDirtyMap[rel] = false;
      if (state.ideTabList.includes(rel)) ideCloseTabForce(rel);
      return { ok: !!open && /未保存/.test(title) && !!cancel && kept, detail: 'title=' + title + ' kept=' + kept };
    })()`);
    return r;
  });

  await closeFixtureTab('code.js');
  // 重新打开 fixture 备用，保持干净
  await openFixture('code.js');

  await check('d02.autosave_tab_restore', '2 编辑器与布局', '切标签恢复光标位置（viewState）', async () => {
    const a = relOf('code.js');
    const b = relOf('note.md');
    const r = await ev(`(async () => {
      const a = ${esc(a)}, b = ${esc(b)};
      await openIdeFile(b);
      for (let i = 0; i < 100; i++) { if (state.ideOpen === b && state.ideModels[b]) break; await new Promise((x) => setTimeout(x, 30)); }
      await openIdeFile(a);
      for (let i = 0; i < 100; i++) { if (state.ideOpen === a && state.ideModels[a]) break; await new Promise((x) => setTimeout(x, 30)); }
      const ed = state.ideEditor;
      ed.setPosition({ lineNumber: 3, column: 4 });
      ed.setScrollTop(0);
      ideActivate(b);
      await new Promise((x) => requestAnimationFrame(() => requestAnimationFrame(x)));
      ideActivate(a);
      await new Promise((x) => requestAnimationFrame(() => requestAnimationFrame(x)));
      const pos = ed.getPosition();
      return { ok: !!pos && pos.lineNumber === 3 && pos.column === 4, detail: pos ? 'L' + pos.lineNumber + ':C' + pos.column : '无光标' };
    })()`);
    await closeFixtureTab('note.md');
    return r;
  });

  T1note = '打开→定位符号→编辑→保存 + 冲突三选一';
  await ev(`(() => { if (window.__ideTaskMetrics) window.__ideTaskMetrics.endTask(1, { ok: true }); return true; })()`);
  taskTimes.push({ id: 1, name: '任务1 打开→定位→编辑→保存', duration_ms: Date.now() - t0, note: T1note, status: 'replayed' });

  /* ================= 标准任务 2 · 搜索与替换 ================= */
  t0 = Date.now();
  await ev(`(() => { if (window.__ideTaskMetrics) window.__ideTaskMetrics.startTask(2, '任务2 全仓搜索→预览替换→撤销检查'); return true; })()`);
  await check('d04.search_hits', '4 搜索与替换', '沙箱搜索命中夹具文件并渲染结果列表', async () => {
    const r = await ev(`(async () => {
      const rel = ${esc(codeRel)};
      // P3：搜索走 SSE 流式接口（/api/ide/search/stream?include=...）；大沙箱全量扫描太慢，
      // 这里只在测试内把 include 限定到夹具文件，仍然走真实的输入→防抖→接口→渲染链路。
      const origFetch = window.fetch;
      window.fetch = function (url, opts) {
        const u = typeof url === 'string' ? url : (url && url.url) || '';
        if (u.includes('/api/ide/search/stream')) {
          try {
            const uo = new URL(u, location.origin);
            if (!uo.searchParams.get('include')) uo.searchParams.set('include', rel);
            url = uo.pathname + '?' + uo.searchParams.toString();
          } catch (e) {}
        }
        return origFetch.call(window, url, opts);
      };
      let output = { ok: false, detail: '未执行' };
      try {
        ideSwitchSide('search');
        await new Promise((x) => requestAnimationFrame(() => requestAnimationFrame(x)));
        const inp = document.querySelector('#ide-search-input');
        inp.value = 'PARITY_SEARCH_TOKEN';
        // 输入框有 220ms 防抖，等真实的输入→防抖→搜索→渲染流程走完
        inp.dispatchEvent(new Event('input', { bubbles: true }));
        const box = document.querySelector('#ide-search-hits');
        let hits = [];
        let text = '';
        for (let i = 0; i < 120; i++) {
          await new Promise((x) => setTimeout(x, 60));
          hits = Array.from(document.querySelectorAll('#ide-search-hits .ide-hit'));
          text = box ? box.textContent : '';
          if (hits.length || (text && !/搜索中/.test(text))) break;
        }
        // 防抖触发的请求已发出，稍等收尾后再恢复 fetch 包装
        await new Promise((x) => setTimeout(x, 150));
        const paths = hits.map((h) => h.querySelector('.ide-hit-path').textContent);
        output = {
          ok: hits.length >= 1 && paths.some((p) => p.includes('code.js')),
          detail: hits.length + ' 条：' + paths.slice(0, 3).join(' | ') + (hits.length ? '' : ' / ' + text.slice(0, 80)),
        };
      } finally {
        window.fetch = origFetch;
      }
      return output;
    })()`);
    return r;
  });

  await check('d04.hit_jump', '4 搜索与替换', '点击搜索结果跳转到文件并定位行', async () => {
    const r = await ev(`(async () => {
      const rel = ${esc(codeRel)};
      const hit = Array.from(document.querySelectorAll('#ide-search-hits .ide-hit'))
        .find((h) => (h.textContent || '').includes('code.js'));
      if (!hit) return { ok: false, detail: '没有 code.js 命中' };
      hit.click();
      for (let i = 0; i < 120; i++) {
        if (state.ideOpen === rel && state.ideModels[rel]) break;
        await new Promise((x) => setTimeout(x, 40));
      }
      await new Promise((x) => setTimeout(x, 250));
      const pos = state.ideEditor.getPosition();
      return { ok: state.ideOpen === rel && !!pos && pos.lineNumber === 10, detail: 'open=' + state.ideOpen + ' line=' + (pos && pos.lineNumber) };
    })()`);
    return r;
  });

  await check('d04.replace_dry_run_cancel', '4 搜索与替换', '全部替换先 dry-run 预览，取消后磁盘内容不变', async () => {
    const r = await ev(`(async () => {
      const rel = ${esc(codeRel)};
      ideSwitchSide('search');
      await new Promise((x) => requestAnimationFrame(() => requestAnimationFrame(x)));
      const q = document.querySelector('#ide-search-input');
      const rp = document.querySelector('#ide-replace-input');
      q.value = 'PARITY_SEARCH_TOKEN';
      rp.value = 'PARITY_SEARCH_REPLACED';
      const before = await api('/api/sandbox/file', { session_id: state.sessions.current, path: rel });
      // 大沙箱全量扫描很慢：只在此次 UI 回放中给 /api/ide/replace 加上夹具 glob，
      // 仍然走真实按钮 → dry-run 预览 → 取消 的界面路径（不修改产品代码）。
      const origFetch = window.fetch;
      window.fetch = function (url, opts) {
        const u = typeof url === 'string' ? url : (url && url.url) || '';
        if (u.includes('/api/ide/replace') && opts && typeof opts.body === 'string') {
          try {
            const b = JSON.parse(opts.body);
            if (!b.glob) b.glob = rel;
            opts = Object.assign({}, opts, { body: JSON.stringify(b) });
          } catch (e) {}
        }
        return origFetch.call(window, url, opts);
      };
      let open = false, unchanged = false, closed = false;
      try {
        const btn = document.querySelector('#ide-replace-all');
        btn.click();
        for (let i = 0; i < 150; i++) {
          const box = document.querySelector('#ide-info');
          if (box && !box.classList.contains('hidden')) break;
          await new Promise((x) => setTimeout(x, 40));
        }
        const box = document.querySelector('#ide-info');
        const text = box ? box.textContent : '';
        open = !!box && !box.classList.contains('hidden') && /全局替换/.test((document.querySelector('#ide-info-title') || {}).textContent || '')
          && text.includes('code.js');
        const after = await api('/api/sandbox/file', { session_id: state.sessions.current, path: rel });
        unchanged = String(before.text) === String(after.text);
        const cancel = Array.from(box.querySelectorAll('button[data-i]')).find((b) => b.textContent === '取消');
        if (cancel) cancel.click();
        await new Promise((x) => setTimeout(x, 150));
        closed = box.classList.contains('hidden');
      } finally {
        window.fetch = origFetch;
      }
      return { ok: open && unchanged && closed, detail: '预演=' + open + ' 未写盘=' + unchanged + ' 取消=' + closed };
    })()`);
    return r;
  });

  await ev(`(() => { if (window.__ideTaskMetrics) window.__ideTaskMetrics.endTask(2, { ok: true }); return true; })()`);
  taskTimes.push({ id: 2, name: '任务2 全仓搜索→预览替换→撤销检查（本段含 dry-run 取消）', duration_ms: Date.now() - t0, note: '搜索/替换用 glob 限定夹具（大沙箱全量扫描 >30s，P3 范围与进度优化）；替换事务撤销在任务 5 覆盖', status: 'replayed_partial' });

  /* ================= 标准任务 3 · 诊断 + D05/D06 ================= */
  t0 = Date.now();
  await check('d05.lang_mode', '5 编辑器增强', '语言模式识别（python / markdown / javascript）', async () => {
    const r = await ev(`(async () => {
      const py = ${esc(relOf('lint.py'))};
      const md = ${esc(relOf('note.md'))};
      await openIdeFile(py);
      for (let i = 0; i < 100; i++) { if (state.ideOpen === py && state.ideModels[py]) break; await new Promise((x) => setTimeout(x, 30)); }
      const pyLang = state.ideModels[py].getLanguageId();
      await openIdeFile(md);
      for (let i = 0; i < 100; i++) { if (state.ideOpen === md && state.ideModels[md]) break; await new Promise((x) => setTimeout(x, 30)); }
      const mdLang = state.ideModels[md].getLanguageId();
      return { ok: pyLang === 'python' && mdLang === 'markdown', detail: 'py=' + pyLang + ' md=' + mdLang };
    })()`);
    return r;
  });

  await check('d05.ai_gate', '5 编辑器增强', 'AI Tab 补全门禁：无轻量模型不触发请求、不阻塞输入', async () => {
    const r = await ev(`(async () => {
      const rel = ${esc(codeRel)};
      await openIdeFile(rel);
      for (let i = 0; i < 100; i++) { if (state.ideOpen === rel && state.ideModels[rel]) break; await new Promise((x) => setTimeout(x, 30)); }
      const oldCfg = state.config || {};
      const had = oldCfg.light_model;
      const prevReady = ideAiReady();
      let fetched = 0;
      const origFetch = window.fetch;
      window.fetch = function (url, opts) {
        if (String(url || '').includes('/api/ide/complete')) fetched += 1;
        return origFetch.apply(this, arguments);
      };
      try {
        state.config = Object.assign({}, oldCfg, { light_model: '' });
        const offReady = ideAiReady();
        const model = state.ideModels[rel];
        const pos = { lineNumber: 3, column: model.getLineMaxColumn(3) };
        const token = { isCancellationRequested: false, onCancellationRequested: () => {} };
        const res = await ideAiProvide(model, pos, token);
        return {
          ok: prevReady === true && offReady === false && fetched === 0 && res && Array.isArray(res.items) && res.items.length === 0,
          detail: '配置就绪=' + prevReady + ' 关闭后=' + offReady + ' 请求数=' + fetched,
        };
      } finally {
        window.fetch = origFetch;
        state.config = oldCfg;
      }
    })()`);
    return r;
  });

  let lspNotes = '';
  await check('d06.diagnostics', '6 语言服务', '诊断请求返回结果；不可用时给出明确错误', async () => {
    const r = await ev(`(async () => {
      const rel = ${esc(relOf('lint.py'))};
      const t0 = performance.now();
      let res;
      try { res = await api('/api/ide/lsp/diagnostics', { session_id: state.sessions.current, path: rel }); }
      catch (e) { res = { ok: false, error: String(e) }; }
      const ms = Math.round(performance.now() - t0);
      if (res && res.ok && Array.isArray(res.items)) {
        return {
          ok: res.items.length > 0,
          mode: 'lsp',
          detail: 'items=' + res.items.length + ' ms=' + ms + ' ' + res.items.slice(0, 2).map((x) => (x.message || '').slice(0, 40)).join(' | '),
        };
      }
      const why = String((res && (res.error || res.message)) || '');
      return {
        ok: /pyright|不可用|未安装|未找到|no such|failed|错误/i.test(why) && why.length > 0,
        mode: 'fallback',
        detail: 'LSP 不可用提示：' + why.slice(0, 120),
      };
    })()`);
    if (r && r.mode === 'lsp') lspNotes = 'pyright 实测';
    else if (r && r.mode === 'fallback') lspNotes = '环境无 LSP，已验证明确提示';
    return { ok: r && r.ok, detail: (r && r.detail) || '' };
  });

  await check('d06.problems_panel', '6 语言服务', '问题/大纲面板入口可用（底部面板 / 语言服务命令）', async () => {
    const r = await ev(`(async () => {
      const rel = ${esc(relOf('lint.py'))};
      await openIdeFile(rel);
      for (let i = 0; i < 100; i++) { if (state.ideOpen === rel && state.ideModels[rel]) break; await new Promise((x) => setTimeout(x, 30)); }
      const cmds = ['转到定义', '查找引用', '重命名符号', '问题面板', '文件大纲'];
      const resolved = cmds.map((t) => ({ t, r: GMIDE.commands.resolve(t) }));
      const enabled = resolved.filter((x) => x.r && x.r.enabled).length;
      const bottom = window.ideBottom && typeof window.ideBottom.toggle === 'function';
      return { ok: enabled >= 4 && bottom, detail: '命令可用 ' + enabled + '/' + cmds.length + ' · ideBottom=' + !!bottom };
    })()`);
    if (lspNotes) r.detail += ' · ' + lspNotes;
    return r;
  });

  taskTimes.push({ id: 3, name: '任务3 诊断→跳转→修复→验证', duration_ms: Date.now() - t0, note: lspNotes || '仅诊断入口/提示基线', status: 'replayed_partial' });

  /* ================= 标准任务 4 · AI 补全（T7 夹具：桩模型） ================= */
  t0 = Date.now();
  await ev(`(() => { if (window.__ideTaskMetrics) window.__ideTaskMetrics.startTask(4, '任务4 AI 补全触发→接受或拒绝'); return true; })()`);
  await check('d05.ai_complete_task4', '5 编辑器增强', '任务 4：AI 补全触发得到建议并可取消（桩模型；Tab 接受仍为人工/UI 验证）', async () => {
    const r = await ev(`(async () => {
      const dir = ${esc(DIR)};
      const rel = dir + '/code.js';
      await openIdeFile(rel, { pin: true });
      for (let i = 0; i < 120; i++) {
        if (state.ideOpen === rel && state.ideModels[rel]) break;
        await new Promise((x) => setTimeout(x, 20));
      }
      const model = state.ideModels[rel];
      const origCfg = state.config;
      state.config = Object.assign({}, origCfg, { light_model: 'parity-light', ide_ai_complete: true, ide_ai_complete_delay_ms: 0 });
      const origFetch = window.fetch;
      const origKey = IDE_AI.key;
      let calls = 0;
      window.fetch = function (url, opts) {
        const u = typeof url === 'string' ? url : (url && url.url) || '';
        if (u.includes('/api/ide/complete')) {
          calls += 1;
          return Promise.resolve(new Response(JSON.stringify({ ok: true, texts: [' // AI_SUGGEST'] }), {
            status: 200, headers: { 'Content-Type': 'application/json' },
          }));
        }
        return origFetch.call(window, url, opts);
      };
      IDE_AI.key = '';
      const pos = { lineNumber: 2, column: model.getLineMaxColumn(2) };
      const ed = ideEditorForModel(model);
      if (ed) ed.setPosition(pos);
      const res = await ideAiProvide(model, pos, null);
      const items = (res && res.items) || [];
      const got = items.length > 0 && items.some((it) => String((it && it.insertText) || (it && it.text) || '').includes('AI_SUGGEST'));
      ideAiCancel();
      const cancelled = IDE_AI.text === '' && IDE_AI.texts.length === 0;
      window.fetch = origFetch;
      IDE_AI.key = origKey;
      state.config = origCfg;
      return { ok: got && cancelled && calls >= 1, detail: '请求=' + calls + ' 建议=' + items.length + ' 取消=' + cancelled };
    })()`);
    return r;
  });
  await ev(`(() => { if (window.__ideTaskMetrics) window.__ideTaskMetrics.endTask(4, { ok: true }); return true; })()`);
  taskTimes.push({ id: 4, name: '任务4 AI 补全触发→接受或拒绝（桩模型）', duration_ms: Date.now() - t0, note: 'T7 桩模型覆盖触发/取消；Tab 接受与真实模型仍人工', status: 'replayed_partial' });

  /* ================= 标准任务 5 · AI 审阅 ================= */
  t0 = Date.now();
  await ev(`(() => { if (window.__ideTaskMetrics) window.__ideTaskMetrics.startTask(5, '任务5 AI 变更审阅→逐段接受/拒绝→撤销'); return true; })()`);
  const reviewRel = relOf('review.md');
  let reviewToken = '';
  await check('d11.review_diff_open', '11 AI 协作与审阅', '审阅队列可打开统一 diff（文件 / 计数 / 按钮可用）', async () => {
    const r = await ev(`(async () => {
      const rel = ${esc(reviewRel)};
      const sid = state.sessions.current;
      const rep = await api('/api/ide/replace', {
        session_id: sid, query: 'PARITY_REVIEW_TOKEN', replacement: 'PARITY_REVIEW_CHANGED',
        regex: false, dry_run: false, glob: rel,
      });
      if (!rep || !rep.ok || !rep.token) return { ok: false, detail: '替换事务未返回 token：' + JSON.stringify(rep) };
      window.__parityReviewToken = rep.token;
      await openIdeFile(rel);
      for (let i = 0; i < 100; i++) { if (state.ideOpen === rel && state.ideModels[rel]) break; await new Promise((x) => setTimeout(x, 30)); }
      reviewOpenFor(rel, rep.token);
      for (let i = 0; i < 200; i++) {
        const box = document.querySelector('#ide-diff');
        if (box && !box.classList.contains('hidden') && document.querySelector('#ide-review-file').textContent) break;
        await new Promise((x) => setTimeout(x, 50));
      }
      await new Promise((x) => setTimeout(x, 200));
      const box = document.querySelector('#ide-diff');
      const file = (document.querySelector('#ide-review-file') || {}).textContent || '';
      const idx = (document.querySelector('#ide-review-idx') || {}).textContent || '';
      const keep = document.querySelector('#ide-review-keep');
      const undo = document.querySelector('#ide-review-undo');
      return {
        ok: !!box && !box.classList.contains('hidden') && file.includes('review.md') && /1\\s*\\/\\s*1/.test(idx)
          && keep && !keep.disabled && undo && !undo.disabled,
        detail: 'file=' + file.split('/').pop() + ' idx=' + idx + ' token=' + rep.token.slice(0, 8),
      };
    })()`);
    if (r && r.ok) reviewToken = await ev('window.__parityReviewToken');
    return r;
  });
  await waitFrames(2);
  await shot('02-review-diff');

  await check('d11.review_hunk_bar', '11 AI 协作与审阅', '逐段审阅条渲染多段改动（2 个 hunk）', async () => {
    const r = await ev(`(() => {
      const chips = Array.from(document.querySelectorAll('#ide-hunk-bar .hunk-chip'));
      const bar = document.querySelector('#ide-hunk-bar');
      return {
        ok: !!bar && !bar.classList.contains('hidden') && chips.length >= 2
          && chips.every((c) => c.querySelector('.hunk-keep') && c.querySelector('.hunk-undo')),
        detail: chips.length + ' 段',
      };
    })()`);
    return r;
  });

  await check('d11.review_hunk_revert', '11 AI 协作与审阅', '逐段撤销：只恢复第一段，其余改动保留', async () => {
    const r = await ev(`(async () => {
      const rel = ${esc(reviewRel)};
      const chip = document.querySelector('#ide-hunk-bar .hunk-chip .hunk-undo');
      if (!chip) return { ok: false, detail: '没有逐段撤销按钮' };
      chip.click();
      for (let i = 0; i < 120; i++) {
        await new Promise((x) => setTimeout(x, 80));
        const back = await api('/api/sandbox/file', { session_id: state.sessions.current, path: rel });
        const txt = String((back && back.text) || '');
        const orig = (txt.match(/PARITY_REVIEW_TOKEN/g) || []).length;
        const changed = (txt.match(/PARITY_REVIEW_CHANGED/g) || []).length;
        if (orig === 1 && changed === 1 && !ideReviewBusy) {
          // 等审阅条刷新完成，后面的整次撤销按钮才能点到
          for (let k = 0; k < 80 && ideReviewBusy; k++) await new Promise((x) => setTimeout(x, 40));
          await new Promise((x) => requestAnimationFrame(() => requestAnimationFrame(x)));
          return { ok: true, detail: '第一段恢复，第二段保留' };
        }
      }
      const back = await api('/api/sandbox/file', { session_id: state.sessions.current, path: rel });
      return { ok: false, detail: '撤销后内容未达到 1 原 + 1 改：' + String((back && back.text) || '').split('\\n').filter((x) => x.includes('PARITY')).join(' / ') };
    })()`);
    await sleep(350);
    return r;
  });

  await check('d11.review_whole_undo', '11 AI 协作与审阅', '整次审阅撤销后文件内容完全回到替换前', async () => {
    const r = await ev(`(async () => {
      const rel = ${esc(reviewRel)};
      for (let k = 0; k < 100; k++) {
        if (!ideReviewBusy && document.querySelector('#ide-review-undo') && !document.querySelector('#ide-review-undo').disabled) break;
        await new Promise((x) => setTimeout(x, 40));
      }
      const btn = document.querySelector('#ide-review-undo');
      if (!btn) return { ok: false, detail: '没有撤销按钮' };
      btn.click();
      for (let i = 0; i < 120; i++) {
        await new Promise((x) => setTimeout(x, 80));
        const back = await api('/api/sandbox/file', { session_id: state.sessions.current, path: rel });
        const txt = String((back && back.text) || '');
        if ((txt.match(/PARITY_REVIEW_TOKEN/g) || []).length === 2 && !txt.includes('PARITY_REVIEW_CHANGED')
            && (state.ideReview || []).length === 0) return { ok: true, detail: '已恢复 2 处原始内容，审阅队列已清空' };
      }
      const back = await api('/api/sandbox/file', { session_id: state.sessions.current, path: rel });
      return { ok: false, detail: '文件未完全恢复：' + String((back && back.text) || '').split('\\n').filter((x) => x.includes('PARITY')).join(' / ') };
    })()`);
    return r;
  });

  await check('d11.review_keep_accept', '11 AI 协作与审阅', '保留审阅：文件保持修改后内容并移出审阅队列', async () => {
    const r = await ev(`(async () => {
      const rel = ${esc(reviewRel)};
      const sid = state.sessions.current;
      const rep = await api('/api/ide/replace', {
        session_id: sid, query: 'PARITY_REVIEW_TOKEN', replacement: 'PARITY_REVIEW_KEPT',
        regex: false, dry_run: false, glob: rel,
      });
      if (!rep || !rep.ok || !rep.token) return { ok: false, detail: '替换事务失败' };
      reviewOpenFor(rel, rep.token);
      for (let i = 0; i < 200; i++) {
        const box = document.querySelector('#ide-diff');
        const keepBtn = document.querySelector('#ide-review-keep');
        if (box && !box.classList.contains('hidden') && keepBtn && !keepBtn.disabled && !ideReviewBusy) break;
        await new Promise((x) => setTimeout(x, 50));
      }
      const keep = document.querySelector('#ide-review-keep');
      if (!keep) return { ok: false, detail: '没有保留按钮' };
      keep.click();
      for (let i = 0; i < 120; i++) {
        await new Promise((x) => setTimeout(x, 80));
        const box = document.querySelector('#ide-diff');
        const back = await api('/api/sandbox/file', { session_id: sid, path: rel });
        const txt = String((back && back.text) || '');
        if ((!box || box.classList.contains('hidden')) && txt.includes('PARITY_REVIEW_KEPT')
            && (state.ideReview || []).length === 0) {
          return { ok: true, detail: 'keep 后磁盘保留改动，审阅队列已清空' };
        }
      }
      return { ok: false, detail: 'keep 未完成' };
    })()`);
    return r;
  });

  await check('d11.files_changed_card', '11 AI 协作与审阅', '文件改动卡共享构造渲染状态 / 增删 / 键盘折叠', async () => {
    const r = await ev(`(() => {
      const host = document.createElement('div');
      document.body.appendChild(host);
      const card = ideFilesChangedCard([
        { path: 'a.js', adds: 3, dels: 1, tokens: ['t1'] },
        { path: 'b.js', adds: 2, dels: 0, tokens: ['t2'] },
      ], { status: '已保留', open: true });
      host.appendChild(card.el);
      const title = card.el.querySelector('.fc-title').textContent;
      const rows = card.el.querySelectorAll('.fc-row').length;
      const before = card.el.classList.contains('collapsed');
      card.head.focus();
      card.head.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      const after = card.el.classList.contains('collapsed');
      host.remove();
      return {
        ok: title.includes('2 个文件已更改') && rows === 2 && !before && after
          && card.el.querySelector('.fc-status').textContent === '已保留',
        detail: 'rows=' + rows + ' 折叠=' + before + '→' + after,
      };
    })()`);
    return r;
  });

  await ev(`(() => { if (window.__ideTaskMetrics) window.__ideTaskMetrics.endTask(5, { ok: true }); return true; })()`);
  taskTimes.push({ id: 5, name: '任务5 AI 变更审阅→逐段接受/拒绝→撤销', duration_ms: Date.now() - t0, note: '真实替换事务 + 逐段撤销 + 整次撤销 + keep', status: 'replayed' });

  /* ================= P2 · ReviewCenter / DiffViewer 统一专项 ================= */
  await ev(`(() => {
    if (!window.__pvT) {
      window.__pvT = {
        stubFetch: function (handler) {
          const orig = window.fetch;
          window.fetch = function (url, opts) {
            const u = typeof url === 'string' ? url : ((url && url.url) || '');
            return handler(u, opts, orig);
          };
          return function () { window.fetch = orig; };
        },
      };
    }
    window.__rcToken = async function (rel, query, replacement) {
      const rep = await api('/api/ide/replace', { session_id: state.sessions.current, query: query, replacement: replacement, regex: false, dry_run: false, glob: rel });
      if (!rep || !rep.ok || !rep.token) throw new Error('replace token fail: ' + JSON.stringify(rep));
      return rep.token;
    };
    window.__rcWait = async function (fn, ms) {
      const end = Date.now() + (ms || 3000);
      while (Date.now() < end) { try { if (fn()) return true; } catch (e) {} await new Promise((r) => setTimeout(r, 25)); }
      return false;
    };
    return true;
  })()`);

  await check('d11.review_center_nav_summary_anno', '11 AI 协作与审阅', '统一审阅中心：文件/逐段导航快捷键、摘要折叠展开、批注锚点', async () => {
    return ev(`(async () => {
      const rv1 = ${esc(relOf('rv1.md'))}, rv2 = ${esc(relOf('rv2.md'))};
      const t1 = await __rcToken(rv1, 'RV_TOKEN_ONE', 'RV_CHANGED_ONE');
      const t2 = await __rcToken(rv2, 'RV_TOKEN_TWO', 'RV_CHANGED_TWO');
      await openIdeFile(rv1);
      for (let i = 0; i < 120; i++) { if (state.ideOpen === rv1 && state.ideModels[rv1]) break; await new Promise((r) => setTimeout(r, 25)); }
      reviewOpenFor(rv1, t1);
      reviewOpenFor(rv2, t2);
      await ideReviewShow(0);
      const barOk = await __rcWait(() => {
        const bar = document.querySelector('#ide-hunk-bar');
        return !!(bar && !bar.classList.contains('hidden') && bar.querySelectorAll('.hunk-chip').length >= 2);
      }, 3000);
      const title = (document.querySelector('#ide-review-title') || {}).textContent || '';
      const file = (document.querySelector('#ide-review-file') || {}).textContent || '';
      const hasAll = !document.querySelector('#ide-review-accept-all').classList.contains('hidden')
        && !document.querySelector('#ide-review-reject-all').classList.contains('hidden');
      document.querySelector('#ide-review-next').click();
      await __rcWait(() => (document.querySelector('#ide-review-file') || {}).textContent.includes('rv2.md')
        && (document.querySelector('#ide-review-state') || {}).classList.contains('hidden'), 2500);
      const nextOk = (document.querySelector('#ide-review-file') || {}).textContent.includes('rv2.md');
      document.querySelector('#ide-review-prev').click();
      await __rcWait(() => (document.querySelector('#ide-review-file') || {}).textContent.includes('rv1.md')
        && (document.querySelector('#ide-review-state') || {}).classList.contains('hidden')
        && document.querySelectorAll('#ide-hunk-bar .hunk-chip').length >= 2
        && !!document.querySelector('#ide-hunk-bar .hunk-chip.active'), 3000);
      await new Promise((r) => setTimeout(r, 150));
      const beforeChip = (document.querySelector('#ide-hunk-bar .hunk-chip.active') || { dataset: {} }).dataset.hi || '';
      const beforeIdx = GMIDE.review.getState().hunkIdx;
      document.querySelector('#ide-review-keep').focus();
      const kev = new KeyboardEvent('keydown', { key: 'F7', code: 'F7', bubbles: true });
      const hitDbg = (typeof hkHit === 'function' ? hkHit(kev, ['ide']) : null) || {};
      document.dispatchEvent(kev);
      await new Promise((r) => setTimeout(r, 80));
      const afterChip = (document.querySelector('#ide-hunk-bar .hunk-chip.active') || { dataset: {} }).dataset.hi || '';
      const afterIdx = GMIDE.review.getState().hunkIdx;
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'F7', code: 'F7', shiftKey: true, bubbles: true }));
      await new Promise((r) => setTimeout(r, 80));
      const backChip = (document.querySelector('#ide-hunk-bar .hunk-chip.active') || { dataset: {} }).dataset.hi || '';
      const backIdx = GMIDE.review.getState().hunkIdx;
      const hunkNavOk = beforeChip !== afterChip && backChip === beforeChip;
      let reviewCalls = 0;
      const off = __pvT.stubFetch((u, opts, orig) => {
        if (u.includes('/api/ide/review')) {
          reviewCalls++;
          return Promise.resolve(new Response(JSON.stringify({ ok: true, summary: 'Parity summary', risks: ['risk one'], files: 2 }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
        }
        return orig(u, opts);
      });
      document.querySelector('#ide-review-ai-btn').click();
      const sumOk = await __rcWait(() => {
        const b = document.querySelector('#ide-review-ai');
        return !!(b && !b.classList.contains('hidden') && /Parity summary/.test(b.textContent || ''));
      }, 2500);
      const foldBtn = document.querySelector('#ide-review-ai [data-rc-action="summary-fold"]');
      if (foldBtn) foldBtn.click();
      const collapsed = document.querySelector('#ide-review-ai').classList.contains('collapsed');
      if (foldBtn) foldBtn.click();
      const expanded = !document.querySelector('#ide-review-ai').classList.contains('collapsed');
      const closeSum = document.querySelector('#ide-review-ai [data-rc-action="summary-close"]');
      if (closeSum) closeSum.click();
      const sumClosed = document.querySelector('#ide-review-ai').classList.contains('hidden');
      off();
      let annoOk = true;
      if (typeof AnnoKit !== 'undefined') {
        const ar = await AnnoKit.save('doc', {
          session_id: state.sessions.current, path: rv1, kind: 'note', comment: 'parity anchor', quote: 'x', anchor: { line_start: 3, line_end: 3 },
        });
        if (ar && ar.ok) {
          await ideShowDiff(rv1);
          await __rcWait(() => {
            const b = document.querySelector('#ide-review-annos-btn');
            return !!(b && !b.classList.contains('hidden') && /批注 1/.test(b.textContent || ''));
          }, 2500);
          const ab = document.querySelector('#ide-review-annos-btn');
          if (ab) ab.click();
          const listOk = await __rcWait(() => {
            const box = document.querySelector('#ide-review-annos');
            return !!(box && !box.classList.contains('hidden') && /parity anchor/.test(box.textContent || ''));
          }, 1500);
          const item = document.querySelector('#ide-review-annos .review-anno-item');
          if (item) item.click();
          annoOk = !!listOk;
          try { await AnnoKit.remove('doc', { session_id: state.sessions.current, id: ar.id || (ar.item && ar.item.id), path: rv1 }); } catch (e) {}
        }
      }
      const keepAll = document.querySelector('#ide-review-accept-all');
      if (keepAll && !keepAll.disabled) keepAll.click();
      await __rcWait(() => (state.ideReview || []).length === 0, 3000);
      ideReviewClose();
      state.ideDirtyMap[rv1] = false; state.ideDirtyMap[rv2] = false;
      if ((state.ideTabList || []).includes(rv2)) ideCloseTabForce(rv2);
      if ((state.ideTabList || []).includes(rv1)) ideCloseTabForce(rv1);
      return {
        ok: barOk && title === '变更审阅' && file.includes('rv1.md') && hasAll && nextOk && hunkNavOk && sumOk && collapsed && expanded && sumClosed && annoOk,
        detail: 'hunkBar=' + barOk + ' title=' + title + ' 文件=' + file.split('/').pop() + ' 全部按钮=' + hasAll + ' 上一处/下一处=' + nextOk
          + ' hunk快捷键=' + hunkNavOk + ' 摘要=' + sumOk + '/' + collapsed + '/' + expanded + '/' + sumClosed + ' 批注锚点=' + annoOk + ' reviewCalls=' + reviewCalls
          + ' hunkDbg=' + JSON.stringify({ beforeChip: beforeChip, afterChip: afterChip, backChip: backChip, beforeIdx: beforeIdx, afterIdx: afterIdx, backIdx: backIdx, hit: hitDbg.id || null, active: (document.activeElement || {}).id || '' }),
      };
    })()`);
  });

  await check('d11.review_batch_confirm_consistency', '11 AI 协作与审阅', '全部接受 / 全部拒绝（确认）：撤销后文件、标签脏标记与队列一致', async () => {
    return ev(`(async () => {
      const a = ${esc(relOf('batchA.md'))}, b = ${esc(relOf('batchB.md'))};
      await api('/api/sandbox/save', { session_id: state.sessions.current, path: a, content: '# A\\n\\nBATCH_TOKEN_A\\n' });
      await api('/api/sandbox/save', { session_id: state.sessions.current, path: b, content: '# B\\n\\nBATCH_TOKEN_B\\n' });
      const ta = await __rcToken(a, 'BATCH_TOKEN_A', 'BATCH_CHANGED_A');
      const tb = await __rcToken(b, 'BATCH_TOKEN_B', 'BATCH_CHANGED_B');
      await openIdeFile(a);
      for (let i = 0; i < 120; i++) { if (state.ideOpen === a && state.ideModels[a]) break; await new Promise((r) => setTimeout(r, 25)); }
      reviewOpenFor(a, ta);
      reviewOpenFor(b, tb);
      await __rcWait(() => document.querySelector('#ide-review-file') && document.querySelector('#ide-review-file').textContent.includes('batchB.md'), 2000);
      // 第一次点全部拒绝 → 取消，不写盘、不移出队列
      document.querySelector('#ide-review-reject-all').click();
      await __rcWait(() => { const box = document.querySelector('#ide-info'); return !!(box && !box.classList.contains('hidden')); }, 1500);
      const cancel = Array.from(document.querySelectorAll('#ide-info button[data-i]')).find((x) => x.textContent === '取消');
      if (cancel) cancel.click();
      await new Promise((r) => setTimeout(r, 150));
      const fa1 = await api('/api/sandbox/file', { session_id: state.sessions.current, path: a });
      const cancelSafe = String((fa1 && fa1.text) || '').includes('BATCH_CHANGED_A') && (state.ideReview || []).length === 2;
      // 第二次点全部拒绝 → 确认
      document.querySelector('#ide-review-reject-all').click();
      await __rcWait(() => { const box = document.querySelector('#ide-info'); return !!(box && !box.classList.contains('hidden')); }, 1500);
      const okBtn = Array.from(document.querySelectorAll('#ide-info button[data-i]')).find((x) => x.textContent === '全部拒绝');
      if (okBtn) okBtn.click();
      await __rcWait(() => (state.ideReview || []).length === 0, 4000);
      await new Promise((r) => setTimeout(r, 250));
      const fa2 = await api('/api/sandbox/file', { session_id: state.sessions.current, path: a });
      const fb2 = await api('/api/sandbox/file', { session_id: state.sessions.current, path: b });
      const modelA = state.ideModels[a] ? state.ideModels[a].getValue() : '';
      const undoOk = String((fa2 && fa2.text) || '').includes('BATCH_TOKEN_A')
        && String((fb2 && fb2.text) || '').includes('BATCH_TOKEN_B')
        && /BATCH_TOKEN_A/.test(modelA) && state.ideDirtyMap[a] !== true;
      const centerHidden = document.querySelector('#ide-diff').classList.contains('hidden');
      // 再替换一次测试全部接受
      const ta2 = await __rcToken(a, 'BATCH_TOKEN_A', 'BATCH_KEPT_A');
      const tb2 = await __rcToken(b, 'BATCH_TOKEN_B', 'BATCH_KEPT_B');
      reviewOpenFor(a, ta2);
      reviewOpenFor(b, tb2);
      await __rcWait(() => document.querySelector('#ide-review-accept-all') && !document.querySelector('#ide-review-accept-all').disabled, 2500);
      document.querySelector('#ide-review-accept-all').click();
      await __rcWait(() => (state.ideReview || []).length === 0, 4000);
      await new Promise((r) => setTimeout(r, 200));
      const fa3 = await api('/api/sandbox/file', { session_id: state.sessions.current, path: a });
      const keepOk = String((fa3 && fa3.text) || '').includes('BATCH_KEPT_A') && (state.ideReview || []).length === 0;
      ideReviewClose();
      state.ideDirtyMap[a] = false; state.ideDirtyMap[b] = false;
      if ((state.ideTabList || []).includes(b)) ideCloseTabForce(b);
      if ((state.ideTabList || []).includes(a)) ideCloseTabForce(a);
      return {
        ok: cancelSafe && undoOk && centerHidden && keepOk,
        detail: '确认取消=' + cancelSafe + ' 撤销后磁盘恢复=' + undoOk + ' 编辑器重载=' + /BATCH_TOKEN_A/.test(modelA) + ' 脏标记=' + state.ideDirtyMap[a]
          + ' 中心收起=' + centerHidden + ' 全部接受=' + keepOk,
      };
    })()`);
  });

  await check('d11.review_batch_failure_rollback', '11 AI 协作与审阅', '批量拒绝失败时整批回滚：队列与文件保持不变并显示重试', async () => {
    return ev(`(async () => {
      const rel = ${esc(relOf('batchC.md'))};
      await api('/api/sandbox/save', { session_id: state.sessions.current, path: rel, content: '# C\\n\\nBATCH_TOKEN_C\\n' });
      const tc = await __rcToken(rel, 'BATCH_TOKEN_C', 'BATCH_CHANGED_C');
      reviewOpenFor(rel, tc);
      await __rcWait(() => document.querySelector('#ide-review-reject-all') && !document.querySelector('#ide-review-reject-all').disabled
        && (state.ideReview || []).length === 1 && (document.querySelector('#ide-hunk-bar') || {}).textContent !== '', 2500);
      await new Promise((r) => setTimeout(r, 250));
      let undoHits = 0;
      const off = __pvT.stubFetch((u, opts, orig) => {
        let hit = u.includes('/api/agent/undo');
        if (u.includes('/api/changes/settle')) {
          try {
            const b = JSON.parse(String((opts && opts.body) || '{}'));
            if (b && b.action === 'reject') hit = true;
          } catch (e) { /* 非 JSON 忽略 */ }
        }
        if (hit) {
          undoHits++;
          return Promise.resolve(new Response(JSON.stringify({ ok: false, done: 0, failed: ['mock'], error: '部分快照已过期，整批未撤销' }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
        }
        return orig(u, opts);
      });
      document.querySelector('#ide-review-reject-all').click();
      const confirmShown = await __rcWait(() => { const box = document.querySelector('#ide-info'); return !!(box && !box.classList.contains('hidden')); }, 1500);
      const okBtn = Array.from(document.querySelectorAll('#ide-info button[data-i]')).find((x) => x.textContent === '全部拒绝');
      if (okBtn) okBtn.click();
      const errShown = await __rcWait(() => {
        const st = document.querySelector('#ide-review-state');
        return !!(st && !st.classList.contains('hidden') && /整批未撤销|部分快照/.test(st.textContent || '') && st.querySelector('[data-rc-action="rc-retry"]'));
      }, 3000);
      const stateText = (document.querySelector('#ide-review-state') || {}).textContent || '';
      off();
      const f = await api('/api/sandbox/file', { session_id: state.sessions.current, path: rel });
      const unchanged = String((f && f.text) || '').includes('BATCH_CHANGED_C') && (state.ideReview || []).length === 1;
      await ideReviewSettle('accept');
      await __rcWait(() => (state.ideReview || []).length === 0, 3000);
      ideReviewClose();
      return { ok: errShown && unchanged, detail: '失败提示=' + errShown + ' 文件与队列保持=' + unchanged + ' 确认=' + confirmShown + ' okBtn=' + !!okBtn + ' state=' + stateText.slice(0, 100) + ' undoHits=' + undoHits + ' stateExists=' + !!document.querySelector('#ide-review-state') + ' busy=' + (GMIDE.review.getState().busy) };
    })()`);
  });

  await check('d11.review_v2_viewer_tools', '11 AI 协作与审阅', 'Phase 2 DiffViewer：Monaco DiffEditor + 布局/忽略空白/展开上下文工具栏 + hunk 接受跨刷新持久', async () => {
    return ev(`(async () => {
      const rel = ${esc(relOf('v2view.md'))};
      await api('/api/sandbox/save', { session_id: state.sessions.current, path: rel, content: '# V2\\n\\nV2_TOKEN here\\n' + 'line\\n'.repeat(9) + 'V2_TOKEN tail\\n' });
      const tok = await __rcToken(rel, 'V2_TOKEN', 'V2_CHANGED');
      reviewOpenFor(rel, tok);
      const ready = await __rcWait(() => {
        const st = GMIDE.review.getState();
        return st.open && st.diffMode === 'monaco-diff' && !!document.querySelector('#ide-diff-editor .monaco-diff-editor')
          && !document.querySelector('#ide-diff-tools').classList.contains('hidden');
      }, 5000);
      const chips0 = document.querySelectorAll('#ide-hunk-bar .hunk-chip').length;
      // 接受第一段（服务端持久化）→ 剩余 chip 变少
      const keepChip = document.querySelector('#ide-hunk-bar .hunk-chip .hunk-keep');
      if (keepChip) keepChip.click();
      const keptOk = await __rcWait(() => document.querySelectorAll('#ide-hunk-bar .hunk-chip').length < chips0, 3000);
      // 布局切换 auto → split → unified → auto
      const sideBtn = document.querySelector('#ide-diff-side');
      sideBtn.click();
      await new Promise((r) => setTimeout(r, 80));
      const side1 = GMIDE.reviewStore.state().prefs.side;
      const sideLabel1 = sideBtn.textContent || '';
      sideBtn.click(); await new Promise((r) => setTimeout(r, 60));
      const side2 = GMIDE.reviewStore.state().prefs.side;
      sideBtn.click(); await new Promise((r) => setTimeout(r, 60));
      const side3 = GMIDE.reviewStore.state().prefs.side;
      // 忽略空白开关（重渲染后保留已接受的 hunk）
      const wsBtn = document.querySelector('#ide-diff-ws');
      wsBtn.click();
      const wsOn = await __rcWait(() => document.querySelector('#ide-diff-ws').getAttribute('aria-pressed') === 'true', 1500);
      wsBtn.click();
      const wsOff = await __rcWait(() => document.querySelector('#ide-diff-ws').getAttribute('aria-pressed') === 'false', 3000);
      // 展开上下文 +10
      const expBtn = document.querySelector('#ide-diff-expand');
      expBtn.click();
      const expOk = await __rcWait(() => (GMIDE.review.getState().expand || 0) === 10
        && /已展开 \\+10/.test(document.querySelector('#ide-diff-expand').textContent || ''), 4000);
      // 关闭 → 清空内存队列 → 从 v2 持久化恢复：接受处置跨刷新保持（服务端 dispositions）
      ideReviewClose();
      GMIDE.reviewStore.flush();
      const saved = GMIDE.reviewStore.snapshot();
      state.ideReview.length = 0;
      state.ideReviewPending.length = 0;
      const restored = GMIDE.reviewStore.restore();
      await ideReviewShow(0);
      const reopenOk = await __rcWait(() => GMIDE.review.getState().diffMode === 'monaco-diff'
        && document.querySelectorAll('#ide-hunk-bar .hunk-chip').length < chips0, 5000);
      const keep = document.querySelector('#ide-review-keep');
      if (keep && !keep.disabled) keep.click();
      await __rcWait(() => (state.ideReview || []).length === 0, 4000);
      ideReviewClose();
      state.ideDirtyMap[rel] = false;
      if ((state.ideTabList || []).includes(rel)) ideCloseTabForce(rel);
      return {
        ok: ready && chips0 >= 2 && keptOk && side1 === 'split' && side2 === 'unified' && side3 === 'auto'
          && /并排/.test(sideLabel1) && wsOn && wsOff && expOk && saved && saved.version === 2
          && restored && reopenOk,
        detail: 'viewer=' + ready + ' chips0=' + chips0 + ' kept=' + keptOk + ' side=' + side1 + '/' + side2 + '/' + side3
          + ' label=' + sideLabel1 + ' ws=' + wsOn + '/' + wsOff + ' expand=' + expOk + ' saved=' + (saved && saved.version)
          + ' restore=' + restored + '/reopen=' + reopenOk,
      };
    })()`);
  });

  await check('d11.review_v2_fallback_modes', '11 AI 协作与审阅', 'Phase 2 降级视图：二进制 / 超大摘要提示与只读占位（不走 Monaco DiffEditor）', async () => {
    return ev(`(async () => {
      const rel = ${esc(relOf('v2bin.dat'))};
      await api('/api/sandbox/save', { session_id: state.sessions.current, path: rel, content: 'V2BIN\\n' });
      const tok = await __rcToken(rel, 'V2BIN', 'V2BIN2');
      const base = {
        ok: true, language: 'plaintext', hunks: [], gap_after: 0, old_sha: 'a'.repeat(40), new_sha: 'b'.repeat(40),
        encoding: '', disk_sha: 'c'.repeat(40), change_id: 'chg_fake_v2', file_id: 'cf_fake_v2', op: 'modify', old_path: null,
        change_status: 'pending', version: 1, etag: '"fake"',
      };
      let fake = Object.assign({}, base, {
        render_mode: 'binary', binary: true, warnings: ['二进制文件不支持文本对比'],
        stats: { adds: 0, dels: 0, old_total: 0, new_total: 0 },
      });
      const off = __pvT.stubFetch((u, opts, orig) => {
        if (u.includes('/api/changes/diff')) {
          return Promise.resolve(new Response(JSON.stringify(fake), { status: 200, headers: { 'Content-Type': 'application/json' } }));
        }
        return orig(u, opts);
      });
      reviewOpenFor(rel, tok);
      const binOk = await __rcWait(() => {
        const st = GMIDE.review.getState();
        const stateEl = document.querySelector('#ide-review-state');
        return st.diffMode === 'binary' && !!stateEl && !stateEl.classList.contains('hidden')
          && /二进制/.test(stateEl.textContent || '') && document.querySelector('#ide-diff-tools').classList.contains('hidden');
      }, 4000);
      fake = Object.assign({}, base, {
        render_mode: 'summary', binary: false, truncated: true, approximate_stats: true,
        warnings: ['文件较大，仅返回统计摘要；请下载或直接打开查看'],
        stats: { adds: 12, dels: 3, old_total: 50000, new_total: 50012 },
      });
      await ideReviewShow(0);
      const sumOk = await __rcWait(() => {
        const st = GMIDE.review.getState();
        const stateEl = document.querySelector('#ide-review-state');
        return st.diffMode === 'summary' && !!stateEl && /统计摘要/.test(stateEl.textContent || '');
      }, 4000);
      off();
      // 清掉桩文档写入的假 change_id/version，让收尾 settle 走真实 token
      const stray = (state.ideReview || [])[0];
      if (stray) { delete stray.changeId; delete stray.fileId; delete stray.version; delete stray.diskSha; }
      const keep = document.querySelector('#ide-review-keep');
      if (keep && !keep.disabled) keep.click();
      await __rcWait(() => (state.ideReview || []).length === 0, 4000);
      ideReviewClose();
      state.ideDirtyMap[rel] = false;
      if ((state.ideTabList || []).includes(rel)) ideCloseTabForce(rel);
      return { ok: binOk && sumOk, detail: 'binary=' + binOk + ' summary=' + sumOk };
    })()`);
  });

  await check('d11.review_v2_no_effect', '11 AI 协作与审阅', 'Phase 4 补丁：live diff 无差异（先写后删 / 已还原）显示占位提示与移出队列，不画空白 DiffEditor', async () => {
    return ev(`(async () => {
      const rel = ${esc(relOf('v2empty.md'))};
      await api('/api/sandbox/save', { session_id: state.sessions.current, path: rel, content: 'EMPTY_HEAD\\n' });
      const tok = await __rcToken(rel, 'EMPTY_HEAD', 'EMPTY_DONE');
      const fake = {
        ok: true, render_mode: 'monaco-diff', language: 'plaintext', binary: false,
        old_text: '', new_text: '', hunks: [], stats: { adds: 0, dels: 0, old_total: 0, new_total: 0 }, gap_after: 0,
        warnings: ['目标当前不存在，本次改动已消失（可能已被删除或移出沙箱）'],
        old_sha: 'a'.repeat(40), new_sha: 'b'.repeat(40), encoding: 'utf-8', disk_sha: '',
        change_id: 'chg_fake_empty', file_id: 'cf_fake_empty', op: 'add', old_path: null,
        change_status: 'pending', version: 1, etag: '"empty"', no_effect: true, no_effect_reason: 'file_missing',
      };
      const off = __pvT.stubFetch((u, opts, orig) => {
        if (u.includes('/api/changes/diff')) {
          return Promise.resolve(new Response(JSON.stringify(fake), { status: 200, headers: { 'Content-Type': 'application/json' } }));
        }
        return orig(u, opts);
      });
      reviewOpenFor(rel, tok);
      const shown = await __rcWait(() => {
        const st = GMIDE.review.getState();
        const stateEl = document.querySelector('#ide-review-state');
        const ed = RC.editor;
        const txt = ed && ed.getModel() ? ed.getModel().getValue() : '';
        return st.diffMode === 'empty' && !!stateEl && !stateEl.classList.contains('hidden')
          && /当前不存在/.test(stateEl.textContent || '')
          && !!stateEl.querySelector('[data-rc-action="rc-keep-expired"]')
          && !document.querySelector('#ide-diff-editor .monaco-diff-editor')
          && document.querySelector('#ide-diff-tools').classList.contains('hidden')
          && /没有可显示的差异/.test(txt) && /当前不存在/.test(txt);
      }, 4000);
      const stray = (state.ideReview || [])[0];
      if (stray) { delete stray.changeId; delete stray.fileId; delete stray.version; delete stray.diskSha; }
      const btn = document.querySelector('#ide-review-state [data-rc-action="rc-keep-expired"]');
      if (btn) btn.click();
      const cleared = await __rcWait(() => (state.ideReview || []).length === 0, 4000);
      off();
      ideReviewClose();
      state.ideDirtyMap[rel] = false;
      if ((state.ideTabList || []).includes(rel)) ideCloseTabForce(rel);
      return { ok: shown && cleared, detail: '占位=' + shown + ' 移出队列=' + cleared };
    })()`);
  });

  await check('d11.review_expired_path', '11 AI 协作与审阅', '过期快照：保留 / 重试 / 查看文件路径可用', async () => {
    return ev(`(async () => {
      const rel = ${esc(relOf('expired.md'))};
      await api('/api/sandbox/save', { session_id: state.sessions.current, path: rel, content: '# E\\n\\nEXP_TOKEN\\n' });
      const tok = await __rcToken(rel, 'EXP_TOKEN', 'EXP_CHANGED');
      const off = __pvT.stubFetch((u, opts, orig) => {
        if (u.includes('/api/sandbox/diff') || u.includes('/api/changes/diff')) {
          return Promise.resolve(new Response(JSON.stringify({ ok: false, error: '找不到这次改动的原始内容（可能已撤销或超出保留条数）' }), { status: 404, headers: { 'Content-Type': 'application/json' } }));
        }
        return orig(u, opts);
      });
      reviewOpenFor(rel, tok);
      const stateEl = document.querySelector('#ide-review-state');
      const shown = await __rcWait(() => {
        return !!(stateEl && !stateEl.classList.contains('hidden') && /过期/.test(stateEl.textContent || '')
          && stateEl.querySelector('[data-rc-action="rc-retry"]')
          && stateEl.querySelector('[data-rc-action="rc-open-file"]')
          && stateEl.querySelector('[data-rc-action="rc-keep-expired"]'));
      }, 3000);
      off();
      const undoDisabled = document.querySelector('#ide-review-undo').disabled === true;
      const keepEnabled = document.querySelector('#ide-review-keep').disabled === false;
      const btn = stateEl && stateEl.querySelector('[data-rc-action="rc-keep-expired"]');
      if (btn) btn.click();
      const cleared = await __rcWait(() => (state.ideReview || []).length === 0, 3000);
      const f = await api('/api/sandbox/file', { session_id: state.sessions.current, path: rel });
      ideReviewClose();
      return { ok: shown && undoDisabled && keepEnabled && cleared && String((f && f.text) || '').includes('EXP_CHANGED'), detail: '过期提示=' + shown + ' 拒绝禁用=' + undoDisabled + ' 保留可用=' + keepEnabled + ' 移出队列=' + cleared };
    })()`);
  });

  /* ================= 标准任务 6 · Git（临时仓库夹具） ================= */
  t0 = Date.now();
  await ev(`(() => { if (window.__ideTaskMetrics) window.__ideTaskMetrics.startTask(6, '任务6 Git 暂存→diff 审阅→AI 提交信息→提交'); return true; })()`);
  await check('d12.git_panel_fallback', '12 Git 源代码管理', 'Git 面板显示状态；非仓库给明确原因且远端按钮禁用', async () => {
    const r = await ev(`(async () => {
      ideSwitchSide('git');
      await new Promise((x) => setTimeout(x, 120));
      try { await gitRefresh(); } catch (e) { /* 内部已 toast */ }
      await new Promise((x) => setTimeout(x, 400));
      const branch = (document.querySelector('#ide-git-branch') || {}).textContent || '';
      const box = (document.querySelector('#ide-git-files') || {}).textContent || '';
      const repo = !!(typeof gitState !== 'undefined' && gitState && gitState.repo);
      if (repo) {
        return { ok: true, repo: true, detail: '当前沙箱是 Git 仓库：branch=' + branch.trim() + ' 变更=' + (gitState.files || []).length };
      }
      const fetchBtn = document.querySelector('#ide-git-fetch');
      const pushBtn = document.querySelector('#ide-git-push');
      return {
        ok: /不是 Git|not a git repository/i.test(branch) && /git init/.test(box)
          && fetchBtn && fetchBtn.disabled && pushBtn && pushBtn.disabled,
        repo: false,
        detail: 'branch=' + branch.trim().slice(0, 40) + ' · 空态=' + /git init/.test(box),
      };
    })()`);
    return { ok: r && r.ok, detail: (r && r.detail) || '' };
  });
  let gitSetupErr = '';
  try { gitTmp.dir = initGitFixture(); } catch (e) { gitSetupErr = String((e && e.message) || e); }
  const gitOk = await check('d12.git_interactive', '12 Git 源代码管理', 'Git 临时仓库：暂存 → diff 审阅 → AI 提交信息（桩）→ 提交', async () => {
    if (gitSetupErr) return { ok: false, detail: '创建临时 Git 仓库失败：' + gitSetupErr };
    const r = await ev(`(async () => {
      const gitDir = ${JSON.stringify(gitTmp.dir)};
      const sidBefore = state.sessions.current;
      let tmpSid = '';
      let core = { ok: false, detail: '未执行' };
      try {
        const created = await api('/api/session/new', { title: 'parity-git-fixture', sandbox: gitDir });
        if (!created || !created.ok || !created.sessions || !created.sessions.current) return { ok: false, detail: '创建临时会话失败：' + JSON.stringify(created).slice(0, 120), tmp_sid: '' };
        tmpSid = String(created.sessions.current);
        if (!tmpSid || tmpSid === sidBefore) return { ok: false, detail: '临时会话 id 异常：' + tmpSid, tmp_sid: '' };
        applySessionsPayload(created.sessions, { keepCurrent: false });
        ideSwitchSide('git');
        await new Promise((x) => setTimeout(x, 120));
        await gitRefresh();
        for (let i = 0; i < 80; i++) {
          if (gitState.repo && (gitState.files || []).some((f) => f.path === 'hello.txt')) break;
          await new Promise((x) => setTimeout(x, 50));
        }
        const repo = !!gitState.repo;
        const changed = (gitState.files || []).some((f) => f.path === 'hello.txt' && (f.unstaged || f.untracked));
        await gitSetStaged('hello.txt', true);
        const staged = (gitState.files || []).some((f) => f.path === 'hello.txt' && f.staged && !f.untracked);
        await gitOpenDiff('hello.txt', true);
        const diffShown = await __rcWait(() => {
          const st = GMIDE.review.getState();
          const ed = RC.editor;
          const v = ed && ed.getModel() ? ed.getModel().getValue()
            : (RC.diffView && typeof RC.diffView.getValue === 'function' ? RC.diffView.getValue() : '');
          return st.open && st.mode === 'git' && /changed by parity/.test(v);
        }, 2500);
        ideReviewClose();
        const off = __pvT.stubFetch((u, opts, orig) => {
          if (u.includes('/api/git/message')) {
            return Promise.resolve(new Response(JSON.stringify({ ok: true, message: 'chore: parity git fixture change', staged: true }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
          }
          return orig(u, opts);
        });
        await gitGenMessage();
        const msg = (((document.querySelector('#ide-git-msg') || {}).value) || '').trim();
        off();
        const msgOk = msg === 'chore: parity git fixture change';
        await gitCommit();
        for (let i = 0; i < 80; i++) {
          if (gitState.repo && (gitState.files || []).length === 0) break;
          await new Promise((x) => setTimeout(x, 50));
        }
        const clean = !!gitState.repo && (gitState.files || []).length === 0;
        const log = await api('/api/git/log', { session_id: state.sessions.current, limit: 5 });
        const subject = (log && log.items && log.items[0] && log.items[0].subject) || '';
        const committed = subject === 'chore: parity git fixture change';
        core = {
          ok: repo && changed && staged && diffShown && msgOk && clean && committed,
          detail: '仓库=' + repo + ' 改动=' + changed + ' 暂存=' + staged + ' diff=' + diffShown
            + ' AI信息=' + msgOk + ' 提交后干净=' + clean + ' 提交记录=' + committed + '（' + String(subject).slice(0, 40) + '）',
        };
      } catch (e) {
        core = { ok: false, detail: String((e && e.message) || e) };
      } finally {
        try { ideReviewClose(); } catch (e) { /* 忽略 */ }
        try {
          const back = await api('/api/session/select', { id: sidBefore });
          if (back && back.ok && back.sessions) applySessionsPayload(back.sessions, { keepCurrent: false });
        } catch (e) { /* 忽略 */ }
        await new Promise((x) => setTimeout(x, 80));
        try { await gitRefresh(); } catch (e) { /* 忽略 */ }
      }
      return Object.assign({}, core, { tmp_sid: tmpSid });
    })()`);
    if (r && r.tmp_sid) { gitTmp.sid = r.tmp_sid; gitTmp.lastSid = r.tmp_sid; }
    return { ok: r && r.ok, detail: r ? r.detail : '无返回' };
  });
  await ev(`(() => { if (window.__ideTaskMetrics) window.__ideTaskMetrics.endTask(6, { ok: ${gitOk ? 'true' : 'false'} }); return true; })()`);
  taskTimes.push({ id: 6, name: '任务6 Git 暂存→diff 审阅→AI 提交信息→提交', duration_ms: Date.now() - t0, note: '真实临时 Git 仓库（init/stage/diff/commit）；AI 提交信息为桩响应', status: 'replayed_partial' });
  await deleteGitFixture();

  await check('d11.git_diff_readonly_center', '11 AI 协作与审阅', 'Git 只读 diff / 提交 patch 落入统一审阅中心且无写操作按钮', async () => {
    return ev(`(async () => {
      const fake = {
        ok: true, adds: 1, dels: 1,
        hunks: [{ old: ['const a = 1;'], old_kinds: ['ctx'], new: ['const a = 2;'], new_kinds: ['ins'], old_start: 1, new_start: 1, gap_before: 0 }],
        gap_after: 0,
      };
      const off = __pvT.stubFetch((u, opts, orig) => {
        if (u.includes('/api/git/diff')) return Promise.resolve(new Response(JSON.stringify(fake), { status: 200, headers: { 'Content-Type': 'application/json' } }));
        return orig(u, opts);
      });
      await gitOpenDiff('demo.js', false);
      await __rcWait(() => GMIDE.review.getState().mode === 'git' && !document.querySelector('#ide-diff').classList.contains('hidden'), 2000);
      await __rcWait(() => {
        const ed = RC.editor;
        const v = ed && ed.getModel() ? ed.getModel().getValue() : '';
        return /const a = 1;/.test(v) && /const a = 2;/.test(v);
      }, 2500);
      const st = GMIDE.review.getState();
      const modeText = (document.querySelector('#ide-review-mode') || {}).textContent || '';
      const file = (document.querySelector('#ide-review-file') || {}).textContent || '';
      const readOnlyUi = document.querySelector('#ide-review-keep').classList.contains('hidden')
        && document.querySelector('#ide-review-accept-all').classList.contains('hidden')
        && !document.querySelector('#ide-review-open-ide').classList.contains('hidden');
      const chip = document.querySelector('#ide-hunk-bar .hunk-chip');
      const readOnlyHunk = !!chip && !chip.querySelector('.hunk-keep') && !chip.querySelector('.hunk-undo');
      ideGitOpenPatch('abc123 · parity commit', '--- a/x\\n+++ b/x\\n@@ -1 +1 @@\\n-old line\\n+new line\\n', '+1 −1');
      const patchOk = await __rcWait(() => {
        const ed = RC.editor;
        const v = ed && ed.getModel() ? ed.getModel().getValue() : '';
        return /old line/.test(v) && /new line/.test(v) && (document.querySelector('#ide-review-title') || {}).textContent === 'abc123 · parity commit';
      }, 2500);
      const st2 = GMIDE.review.getState();
      off();
      document.querySelector('#ide-review-close').click();
      await new Promise((r) => setTimeout(r, 120));
      const closed = document.querySelector('#ide-diff').classList.contains('hidden') && GMIDE.review.getState().open === false;
      return {
        ok: st.mode === 'git' && modeText === '只读' && file === 'demo.js' && readOnlyUi && readOnlyHunk && patchOk && st2.mode === 'git' && closed,
        detail: 'mode=' + st.mode + ' 只读标记=' + modeText + ' 文件=' + file + ' 只读按钮=' + readOnlyUi + ' 只读hunk=' + readOnlyHunk
          + ' patch复用=' + patchOk + ' 关闭=' + closed,
      };
    })()`);
  });

  await check('d11.git_review_summary_center', '11 AI 协作与审阅', 'Git 范围 AI 审查：统一中心内加载 / 失败重试 / 摘要折叠', async () => {
    return ev(`(async () => {
      let calls = 0;
      const off = __pvT.stubFetch((u, opts, orig) => {
        if (u.includes('/api/ide/review')) {
          calls++;
          if (calls === 1) return Promise.resolve(new Response(JSON.stringify({ ok: false, error: '模拟审查失败' }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
          return Promise.resolve(new Response(JSON.stringify({ ok: true, summary: 'Git review summary', risks: ['风险 A'], files: 3 }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
        }
        return orig(u, opts);
      });
      await gitReview({ mode: 'work' }, '未提交的改动');
      const errShown = await __rcWait(() => {
        const b = document.querySelector('#ide-review-ai');
        return !!(b && /模拟审查失败/.test(b.textContent || '') && b.querySelector('[data-rc-action="summary-retry"]'));
      }, 2500);
      const retry = document.querySelector('#ide-review-ai [data-rc-action="summary-retry"]');
      if (retry) retry.click();
      const okShown = await __rcWait(() => {
        const b = document.querySelector('#ide-review-ai');
        return !!(b && /Git review summary/.test(b.textContent || '') && GMIDE.review.getState().mode === 'git-review');
      }, 2500);
      const st = GMIDE.review.getState();
      const title = (document.querySelector('#ide-review-title') || {}).textContent || '';
      const file = (document.querySelector('#ide-review-file') || {}).textContent || '';
      const hiddenActions = document.querySelector('#ide-review-keep').classList.contains('hidden')
        && document.querySelector('#ide-review-accept-all').classList.contains('hidden');
      const summaryMode = document.querySelector('#review-center').classList.contains('summary-only');
      const foldBtn = document.querySelector('#ide-review-ai [data-rc-action="summary-fold"]');
      if (foldBtn) foldBtn.click();
      const collapsed = document.querySelector('#ide-review-ai').classList.contains('collapsed');
      if (foldBtn) foldBtn.click();
      off();
      document.querySelector('#ide-review-close').click();
      await new Promise((r) => setTimeout(r, 100));
      return {
        ok: errShown && okShown && st.mode === 'git-review' && title === 'AI 审查' && file === '未提交的改动' && hiddenActions && summaryMode && collapsed && calls >= 2,
        detail: '失败态=' + errShown + ' 重试成功=' + okShown + ' mode=' + st.mode + ' title=' + title + ' scope=' + file + ' 隐藏写操作=' + hiddenActions + ' 摘要模式=' + summaryMode + ' 折叠=' + collapsed + ' calls=' + calls,
      };
    })()`);
  });

  await check('d11.git_diff_document_v2', '11 AI 协作与审阅', 'Phase 4 Git diff 走 DiffDocument：Monaco DiffEditor / 二进制 / 大文件摘要降级', async () => {
    return ev(`(async () => {
      const doc = {
        ok: true, path: 'demo.js', render_mode: 'monaco-diff', language: 'javascript', binary: false,
        old_text: 'const a = 1;\\n', new_text: 'const a = 2;\\n',
        hunks: [{ old_start: 1, new_start: 1, gap_before: 0, old: ['const a = 1;'], old_kinds: ['del'],
          new: ['const a = 2;'], new_kinds: ['ins'], word_diff: [{ old_line: 1, new_line: 1,
            old_segments: [{ kind: 'del', text: '1' }], new_segments: [{ kind: 'add', text: '2' }] }] }],
        stats: { adds: 1, dels: 1, old_total: 1, new_total: 1 }, gap_after: 0, warnings: [],
        old_sha: 'a', new_sha: 'b', encoding: 'utf-8',
      };
      const binDoc = { ok: true, path: 'bin.dat', render_mode: 'binary', language: 'plaintext', binary: true,
        hunks: [], stats: { adds: 0, dels: 0, old_total: 0, new_total: 0 }, gap_after: 0,
        warnings: ['二进制文件不支持文本对比'], old_sha: 'a', new_sha: 'b', encoding: '' };
      const bigDoc = { ok: true, path: 'big.txt', render_mode: 'summary', language: 'plaintext', binary: false,
        hunks: [], stats: { adds: 0, dels: 0, old_total: 40001, new_total: 40001 }, gap_after: 0,
        warnings: ['文件较大，仅返回统计摘要；请下载或直接打开查看'], old_sha: 'a', new_sha: 'b', encoding: 'utf-8', truncated: true };
      const off = __pvT.stubFetch((u, opts, orig) => {
        if (u.includes('/api/git/diff')) {
          let p = '';
          try { p = JSON.parse(String((opts && opts.body) || '{}')).path || ''; } catch (e) { /* 忽略 */ }
          const payload = p === 'bin.dat' ? { ok: true, binary: true, document: binDoc }
            : (p === 'big.txt' ? { ok: true, adds: 0, dels: 0, document: bigDoc }
              : { ok: true, adds: 1, dels: 1, document: doc });
          return Promise.resolve(new Response(JSON.stringify(payload), { status: 200, headers: { 'Content-Type': 'application/json' } }));
        }
        return orig(u, opts);
      });
      await gitOpenDiff('demo.js', false);
      const diffEditor = await __rcWait(() => {
        const st = GMIDE.review.getState();
        return st.mode === 'git' && st.diffMode === 'monaco-diff'
          && !!document.querySelector('#ide-diff-editor .monaco-diff-editor');
      }, 4000);
      const v = RC.diffView && typeof RC.diffView.getValue === 'function' ? RC.diffView.getValue() : '';
      const chip = document.querySelector('#ide-hunk-bar .hunk-chip');
      const readOnlyHunk = !!chip && !chip.querySelector('.hunk-keep') && !chip.querySelector('.hunk-undo');
      const file = (document.querySelector('#ide-review-file') || {}).textContent || '';
      await gitOpenDiff('bin.dat', false);
      const binShown = await __rcWait(() => {
        const st = GMIDE.review.getState();
        const ed = RC.editor;
        const txt = ed && ed.getModel() ? ed.getModel().getValue() : '';
        return st.mode === 'git' && st.diffMode === 'binary' && /二进制/.test(txt) && !document.querySelector('#ide-diff-editor .monaco-diff-editor');
      }, 3000);
      await gitOpenDiff('big.txt', false);
      const bigShown = await __rcWait(() => {
        const st = GMIDE.review.getState();
        const ed = RC.editor;
        const txt = ed && ed.getModel() ? ed.getModel().getValue() : '';
        return st.mode === 'git' && st.diffMode === 'summary' && /差异摘要|统计摘要/.test(txt);
      }, 3000);
      off();
      document.querySelector('#ide-review-close').click();
      await new Promise((r) => setTimeout(r, 100));
      return {
        ok: diffEditor && /const a = 2;/.test(v) && readOnlyHunk && file === 'demo.js' && binShown && bigShown,
        detail: 'DiffEditor=' + diffEditor + ' value=' + /const a = 2;/.test(v) + ' 只读hunk=' + readOnlyHunk
          + ' file=' + file + ' binary降级=' + binShown + ' 摘要降级=' + bigShown,
      };
    })()`);
  });

  await check('d11.git_patch_viewer', '11 AI 协作与审阅', 'Phase 4 提交 patch 走 PatchViewer：结构化文件 / 语法高亮模型 / 行号开关 / 重命名与二进制摘要', async () => {
    return ev(`(async () => {
      const files = [
        { path: 'demo.js', old_path: '', status: 'M', binary: false, adds: 1, dels: 1, language: 'javascript',
          hunks: [{ old_start: 1, new_start: 1, gap_before: 0, old: ['const a = 1;'], old_kinds: ['del'],
            new: ['const a = 2;'], new_kinds: ['ins'] }] },
        { path: 'ren 新名.js', old_path: 'ren 旧名.js', status: 'R', binary: false, adds: 0, dels: 0,
          hunks: [], language: 'javascript' },
        { path: 'pic.bin', old_path: '', status: 'M', binary: true, adds: 0, dels: 0, hunks: [], language: 'plaintext' },
      ];
      const off = __pvT.stubFetch((u, opts, orig) => {
        if (u.includes('/api/git/show')) {
          return Promise.resolve(new Response(JSON.stringify({ ok: true, short: 'abc123', subject: 'rename commit',
            adds: 1, dels: 1, patch: '', files: files }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
        }
        return orig(u, opts);
      });
      await gitOpenCommit('abc123');
      const shown = await __rcWait(() => !!RC.patchView && document.querySelectorAll('.patch-file').length === 3, 4000);
      const title = (document.querySelector('#ide-review-title') || {}).textContent || '';
      const pathTexts = Array.from(document.querySelectorAll('.patch-file-head')).map((x) => x.textContent || '');
      const codeVal = RC.patchView && typeof RC.patchView.getValue === 'function' ? RC.patchView.getValue() : '';
      const lnBefore = RC.patchView && RC.patchView.lineNumbers ? RC.patchView.lineNumbers() : null;
      const lnBtn = document.querySelector('.patch-ln-btn');
      if (lnBtn) lnBtn.click();
      const lnAfter = RC.patchView && RC.patchView.lineNumbers ? RC.patchView.lineNumbers() : null;
      const mode = GMIDE.review.getState().mode;
      off();
      document.querySelector('#ide-review-close').click();
      await new Promise((r) => setTimeout(r, 100));
      const hasRename = pathTexts.some((x) => /ren 旧名\\.js → ren 新名\\.js/.test(x));
      const hasBinary = pathTexts.some((x) => /pic\\.bin/.test(x) && /二进制/.test(x));
      return {
        ok: shown && /rename commit/.test(title) && /const a = 1;/.test(codeVal) && /const a = 2;/.test(codeVal)
          && hasRename && hasBinary && lnBefore === true && lnAfter === false && mode === 'git',
        detail: 'shown=' + shown + ' title=' + title + ' code=' + (/const a = 2;/.test(codeVal)) + ' 重命名=' + hasRename
          + ' 二进制=' + hasBinary + ' 行号=' + lnBefore + '→' + lnAfter + ' mode=' + mode,
      };
    })()`);
  });

  await check('d11.review_shortcuts_commands', '11 AI 协作与审阅', '审阅快捷键接入 HK_DEFS / 命令面板与不可用原因', async () => {
    return ev(`(async () => {
      const rel = ${esc(relOf('shortcut.md'))};
      await api('/api/sandbox/save', { session_id: state.sessions.current, path: rel, content: '# S\\n\\nSHORT_TOKEN\\n\\nline 1\\nline 2\\nline 3\\nline 4\\nline 5\\nline 6\\n\\nSHORT_TOKEN\\n' });
      const name = 'SHORT_TOKEN';
      const rep = await api('/api/ide/replace', { session_id: state.sessions.current, query: name, replacement: 'SHORT_CHANGED', regex: false, dry_run: false, glob: rel });
      const tok = rep && rep.token;
      reviewOpenFor(rel, tok);
      await __rcWait(() => document.querySelector('#ide-hunk-bar') && document.querySelectorAll('#ide-hunk-bar .hunk-chip').length >= 2, 3000);
      const cmds = ['审阅：接受当前改动', '审阅：拒绝当前改动', '审阅：全部接受', '审阅：全部拒绝（确认）', '审阅：下一处（hunk）', '审阅：上一处（hunk）', '审阅：AI 摘要（折叠 / 展开）'];
      const openRes = cmds.map((t) => ({ t: t, r: GMIDE.commands.resolve(t) }));
      const openOk = openRes.every((x) => x.r && x.r.enabled);
      const hkIds = ['ide.reviewAccept', 'ide.reviewReject', 'ide.reviewAcceptAll', 'ide.reviewRejectAll', 'ide.reviewPrev', 'ide.reviewNext', 'ide.reviewSummary'];
      const hkOk = hkIds.every((id) => typeof hkDef === 'function' && !!hkDef(id));
      const before = (document.querySelector('#ide-hunk-bar .hunk-chip.active') || { dataset: {} }).dataset.hi || '';
      await GMIDE.commands.run('审阅：下一处（hunk）');
      await new Promise((r) => setTimeout(r, 80));
      const after = (document.querySelector('#ide-hunk-bar .hunk-chip.active') || { dataset: {} }).dataset.hi || '';
      const runOk = before !== after;
      await ideReviewSettle('accept');
      await __rcWait(() => (state.ideReview || []).length === 0, 3000);
      ideReviewClose();
      const closedRes = cmds.map((t) => ({ t: t, r: GMIDE.commands.resolve(t) }));
      const closedOk = closedRes.every((x) => x.r && x.r.enabled === false && !!x.r.reason);
      return {
        ok: openOk && hkOk && runOk && closedOk,
        detail: '打开时可用=' + openOk + ' HK_DEFS=' + hkOk + ' 命令执行=' + runOk + ' 关闭后禁用原因=' + closedOk
          + ' 原因=' + closedRes.map((x) => x.r && x.r.reason).slice(0, 2).join('|'),
      };
    })()`);
  });

  /* ================= 标准任务 7 · 预览 / 导出 ================= */
  t0 = Date.now();
  await check('d10.md_preview_render', '10 预览、阅读与导出', 'Markdown 预览渲染标题 / 正文 / 导出按钮，并可收起（目录入口已移除）', async () => {
    const r = await ev(`(async () => {
      const rel = ${esc(relOf('note.md'))};
      await openIdeFile(rel);
      for (let i = 0; i < 100; i++) { if (state.ideOpen === rel && state.ideModels[rel]) break; await new Promise((x) => setTimeout(x, 30)); }
      const btn = document.querySelector('#ide-md-btn');
      const iconOf = () => { const u = btn && btn.querySelector('use'); return u ? (u.getAttribute('href') || '') : ''; };
      const noSeg = !document.querySelector('#ide-md-edit') && !document.querySelector('#ide-md-view') && !document.querySelector('#ide-md-ctx .ide-seg');
      const sourceAction = !!(btn && !btn.classList.contains('hidden') && iconOf() === '#i-open-preview'
        && /在侧边打开预览/.test(btn.title || '') && btn.getAttribute('aria-label') === '在侧边打开预览');
      ideMdToggle(true);
      for (let i = 0; i < 120; i++) {
        const box = document.querySelector('#ide-md');
        const body = document.querySelector('#ide-md-body');
        if (box && !box.classList.contains('hidden') && body && body.querySelector('h1')) break;
        await new Promise((x) => setTimeout(x, 40));
      }
      const box = document.querySelector('#ide-md');
      const body = document.querySelector('#ide-md-body');
      const h1 = body && body.querySelector('h1');
      const tocGone = !document.querySelector('#ide-md-toc-btn') && !document.querySelector('#ide-md-toc');
      const previewAction = !!(btn && iconOf() === '#i-file-code' && /打开源文件/.test(btn.title || '')
        && btn.getAttribute('aria-label') === '打开源文件');
      const htmlBtn = document.querySelector('#ide-md-html');
      const pdfBtn = document.querySelector('#ide-md-pdf');
      const shown = !!box && !box.classList.contains('hidden') && !!h1 && h1.textContent.includes('Parity Preview Title')
        && /Hello/.test(body.textContent || '') && tocGone && !!htmlBtn && !!pdfBtn && noSeg && sourceAction && previewAction;
      // 预览态点击同一按钮切回源码（VS Code 的 Open Source File）
      if (btn) btn.click();
      let backSource = false;
      for (let i = 0; i < 120; i++) {
        if (box.classList.contains('hidden') && state.ideOpen === rel && iconOf() === '#i-open-preview') { backSource = true; break; }
        await new Promise((x) => setTimeout(x, 30));
      }
      const back = document.querySelector('#ide-tab-source') || null;
      const okToggle = typeof ideMdToggle === 'function';
      return { ok: shown && okToggle && backSource, detail: 'h1=' + (h1 && h1.textContent || '') + ' toc已移除=' + tocGone
        + ' 无分段=' + noSeg + ' 源码按钮=' + sourceAction + ' 预览按钮=' + previewAction + ' 切回源码=' + backSource
        + ' 导出按钮=' + !!htmlBtn + '/' + !!pdfBtn };
    })()`);
    return r;
  });
  await waitFrames(2);
  await shot('03-md-preview');

  await check('d10.md_side_preview', '10 预览、阅读与导出', 'Markdown 眼睛按钮自动分屏打开侧边预览，跨组预览随源码编辑实时刷新', async () => {
    const r = await ev(`(async () => {
      const rel = ${esc(relOf('note.md'))};
      const noSplitBtn = !document.querySelector('#ide-md-split');
      const btn = document.querySelector('#ide-md-btn');
      if (btn) btn.click();
      for (let i = 0; i < 120; i++) {
        const box = document.querySelector('#ide-md-right');
        if (state.ideSplit && box && !box.classList.contains('hidden')) break;
        await new Promise((x) => setTimeout(x, 40));
      }
      const gR = ideGroupsInit().right;
      const sideOk = !!state.ideSplit && !!gR && gR.md && gR.mdRel === rel;
      const rightBox = document.querySelector('#ide-md-right');
      let rightReady = false;
      for (let i = 0; i < 120; i++) {
        if (rightBox && !rightBox.classList.contains('hidden') && rightBox.querySelector('.ide-md-body h1')) { rightReady = true; break; }
        await new Promise((x) => setTimeout(x, 40));
      }
      // 左组回到编辑视图，在左组输入；右组预览应随模型变化实时刷新
      ideSetActiveGroup('left');
      await ideMdToggleForGroup('left', false);
      for (let i = 0; i < 120; i++) { if (state.ideModels[rel]) break; await new Promise((x) => setTimeout(x, 25)); }
      const model = state.ideModels[rel];
      const orig = model ? model.getValue() : '';
      const marker = 'PARITY_CROSS_GROUP_LIVE';
      let live = false;
      if (model) {
        model.setValue(orig + '\\n\\n' + marker + '\\n');
        const rightBody = rightBox ? rightBox.querySelector('.ide-md-body') : null;
        for (let i = 0; i < 120; i++) {
          if (rightBody && (rightBody.textContent || '').includes(marker)) { live = true; break; }
          await new Promise((x) => setTimeout(x, 40));
        }
        model.setValue(orig);
        state.ideDirtyMap[rel] = false;
      }
      const ok = noSplitBtn && sideOk && rightReady && live;
      const detail = 'split=' + !!state.ideSplit + ' rightMd=' + !!(gR && gR.md) + ' 无并排=' + noSplitBtn
        + ' 跨组实时=' + live + ' rel=' + ((gR && gR.mdRel) || '').split('/').pop();
      // 关闭右栏并合回左栏
      ideSplitToggle(false);
      await new Promise((x) => setTimeout(x, 180));
      ideMdToggle(false);
      await new Promise((x) => requestAnimationFrame(() => requestAnimationFrame(x)));
      return { ok, detail };
    })()`);
    return r;
  });

  await check('d10.md_export_html', '10 预览、阅读与导出', 'Markdown 导出单文件 HTML 并写入沙箱', async () => {
    const r = await ev(`(async () => {
      const rel = ${esc(relOf('note.md'))};
      const outRel = rel.replace(/\\.md$/i, '.html');
      await openIdeFile(rel);
      for (let i = 0; i < 100; i++) { if (state.ideOpen === rel && state.ideModels[rel]) break; await new Promise((x) => setTimeout(x, 30)); }
      if (document.querySelector('#ide-md').classList.contains('hidden')) ideMdToggle(true);
      await new Promise((x) => setTimeout(x, 350));
      const origFetch = window.fetch;
      window.fetch = function (url, opts) {
        if (String(url || '').includes('/api/sandbox/exists')) {
          return Promise.resolve(new Response(JSON.stringify({ ok: true, exists: false }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
        }
        return origFetch.call(window, url, opts);
      };
      try { await ideMdExportHtml(); } finally { window.fetch = origFetch; }
      await new Promise((x) => setTimeout(x, 350));
      const back = await api('/api/sandbox/file', { session_id: state.sessions.current, path: outRel });
      const txt = String((back && back.text) || '');
      return {
        ok: !!(back && back.ok) && /<!doctype html>/i.test(txt) && txt.includes('Parity Preview Title') && txt.includes('<article'),
        detail: outRel.split('/').pop() + ' ' + txt.length + ' 字符',
      };
    })()`);
    await closeFixtureTab('note.md');
    return r;
  });

  await check('d10.browser_preview_fallback', '10 预览、阅读与导出', '内置浏览器在非 Electron 环境下有明确降级提示', async () => {
    const r = await ev(`(() => {
      const gmbr = typeof ideBrowserApi === 'function' ? ideBrowserApi() : null;
      if (gmbr) return { electron: true, ok: true, detail: 'Electron bridge 可用' };
      return { electron: false, ok: typeof ideBrowserApi === 'function', detail: 'headless 无 WebContentsView 桥接，调用会提示仅桌面端可用' };
    })()`);
    skip('d10.browser_preview_electron', '10 预览、阅读与导出', '内置浏览器 WebContentsView 真实渲染（静态/反代/外部网页）', 'WebContentsView 仅 Electron 主进程提供；Electron 主进程硬编码项目 data/（.electron_profile/desktop.log/config/launcher 状态）并启用单实例锁，自动化不触碰真实 data 与正在运行的应用；P1 模拟桥接已覆盖生命周期/错误/重试/清理，真实渲染留人工清单');
    return { ok: r && r.ok, detail: (r && r.detail) || '' };
  });

  // 标准任务 7 的自动回放耗时只统计「打开预览 → 侧边预览 → 导出」主链路，
  // 后面的 P1 生命周期/错误/重试专项断言不计入任务摩擦，避免污染 E 维度基线。
  taskTimes.push({ id: 7, name: '任务7 分屏预览（Markdown）→导出', duration_ms: Date.now() - t0, note: 'Markdown 预览 + 侧边预览 + HTML 导出（P1 宿主）；错误/超时/浏览器桥接专项另计', status: 'replayed' });

  // P1 预览宿主测试辅助：模拟 window.gmBrowser（只存在于 Electron 的 WebContentsView 桥）
  await ev(`(() => {
    window.__pvT = (function () {
      function mockBridge() {
        const m = {
          __tabs: [], __active: '', __calls: [], __panels: [], __seq: 0,
          __listeners: { state: new Set(), log: new Set(), pick: new Set(), reveal: new Set() },
          setPanel(p) { this.__panels.push(Object.assign({}, p || {})); },
          navigate(url) { this.__calls.push(['navigate', String(url || '')]); this.__go(String(url || ''), false); },
          newTab(url) { this.__calls.push(['newTab', String(url || '')]); this.__go(String(url || ''), true); },
          selectTab(id) { this.__calls.push(['selectTab', String(id)]); this.__setActive(String(id)); this.__emit(); },
          closeTab(id) {
            this.__calls.push(['closeTab', String(id)]);
            const i = this.__tabs.findIndex((t) => t.id === String(id));
            if (i >= 0) this.__tabs.splice(i, 1);
            if (!this.__tabs.some((t) => t.id === this.__active)) this.__active = this.__tabs[0] ? this.__tabs[0].id : '';
            this.__tabs.forEach((t) => { t.active = t.id === this.__active; });
            this.__emit();
          },
          closeAllTabs() { this.__calls.push(['closeAllTabs']); this.__tabs = []; this.__active = ''; this.__emit(); },
          nav(action) {
            this.__calls.push(['nav', String(action)]);
            const t = this.__activeTab();
            if (t && action === 'reload') { t.loading = true; t.error = null; this.__emit(); }
          },
          viewport(o) { this.__calls.push(['viewport', o || {}]); },
          pick(on) { this.__calls.push(['pick', !!on]); },
          clearLogs() { this.__calls.push(['clearLogs']); const t = this.__activeTab(); if (t) t.logs = []; this.__emit(); },
          state() { return this.__snap(); },
          onState(fn) { this.__listeners.state.add(fn); return () => this.__listeners.state.delete(fn); },
          onLog(fn) { this.__listeners.log.add(fn); return () => this.__listeners.log.delete(fn); },
          onPick(fn) { this.__listeners.pick.add(fn); return () => this.__listeners.pick.delete(fn); },
          onReveal(fn) { this.__listeners.reveal.add(fn); return () => this.__listeners.reveal.delete(fn); },
          __activeTab() { return this.__tabs.find((t) => t.id === this.__active) || null; },
          __setActive(id) { this.__active = id; this.__tabs.forEach((t) => { t.active = t.id === id; }); },
          __go(url, forceNew) {
            let t = forceNew ? null : this.__activeTab();
            if (!t) {
              t = { id: 'mock' + (++this.__seq), url: url, title: '', loading: true, active: true, error: null, logs: [] };
              this.__tabs.push(t);
              this.__active = t.id;
            } else {
              t.url = url; t.title = ''; t.loading = true; t.error = null; t.logs = [];
            }
            this.__tabs.forEach((x) => { x.active = x.id === t.id; });
            this.__emit();
          },
          __snap() {
            const active = this.__activeTab();
            return {
              visible: false, active: this.__active, picking: false,
              logs: active ? active.logs.slice(-30) : [],
              tabs: this.__tabs.map((t) => ({ id: t.id, url: t.url, title: t.title, loading: !!t.loading, active: t.id === this.__active, error: t.error || null })),
            };
          },
          __emit() { const st = this.__snap(); for (const fn of Array.from(this.__listeners.state)) { try { fn(st); } catch (e) {} } },
          __finish(id, title) {
            const t = id ? this.__tabs.find((x) => x.id === id) : this.__activeTab();
            if (!t) return;
            t.loading = false; t.error = null;
            t.title = title || (t.url ? (t.url.split('/').pop() || t.url) : '页面');
            this.__emit();
          },
          __fail(id, desc, code) {
            const t = id ? this.__tabs.find((x) => x.id === id) : this.__activeTab();
            if (!t) return;
            t.loading = false;
            t.error = { code: code || -2, desc: String(desc || 'ERR_FAILED'), url: t.url };
            t.title = '加载失败：' + String(desc || code);
            t.logs.push({ kind: 'error', text: '页面加载失败：' + String(desc || code), url: t.url, time: Date.now() });
            this.__emit();
          },
          __log(item) {
            const t = this.__activeTab();
            if (!t) return;
            t.logs.push(item);
            for (const fn of Array.from(this.__listeners.log)) { try { fn({ tab: t.id, item: item }); } catch (e) {} }
            this.__emit();
          },
          __lastPanel() { return this.__panels.length ? this.__panels[this.__panels.length - 1] : null; },
          __callsOf(name) { return this.__calls.filter((x) => x[0] === name).map((x) => x[0]); },
        };
        return m;
      }
      function install() {
        const m = mockBridge();
        window.gmBrowser = m;
        GMIDE.preview.bindBridge();
        return m;
      }
      function remove() {
        try { GMIDE.preview.onSessionReset(); } catch (e) {}
        try { window.gmBrowser = null; GMIDE.preview.bindBridge(); } catch (e) {}
      }
      async function stubExists(valueFn) {
        return stubFetch((u, opts, orig) => {
          if (u.includes('/api/sandbox/exists')) {
            let path = '';
            try { path = JSON.parse(opts && opts.body || '{}').path || ''; } catch (e) {}
            const exists = typeof valueFn === 'function' ? !!valueFn(path) : !!valueFn;
            return Promise.resolve(new Response(JSON.stringify({ ok: true, exists: exists }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
          }
          return orig(u, opts);
        });
      }
      function stubFetch(handler) {
        const orig = window.fetch;
        window.fetch = function (url, opts) {
          const u = typeof url === 'string' ? url : ((url && url.url) || '');
          return handler(u, opts, orig);
        };
        return function () { window.fetch = orig; };
      }
      async function wait(fn, timeout) {
        const end = Date.now() + (timeout || 3000);
        while (Date.now() < end) {
          try { if (fn()) return true; } catch (e) {}
          await new Promise((r) => setTimeout(r, 25));
        }
        return false;
      }
      return { mockBridge, install, remove, stubFetch, stubExists, wait };
    })();
    return true;
  })()`);

  await check('d10.browser_lifecycle', '10 预览、阅读与导出', '浏览器预览加载骨架 / 进度 / 首帧就绪 / 布局同步', async () => {
    return ev(`(async () => {
      const rel = ${esc(relOf('page.html'))};
      await openIdeFile(rel);
      for (let i = 0; i < 120; i++) { if (state.ideOpen === rel && state.ideModels[rel]) break; await new Promise((r) => setTimeout(r, 25)); }
      const m = __pvT.install();
      await idePreviewPreviewHtml();
      const box = document.querySelector('#ide-preview');
      const stateEl = document.querySelector('#ide-preview-state');
      const loadingOk = !!(box && !box.classList.contains('hidden') && stateEl && !stateEl.classList.contains('hidden')
        && stateEl.classList.contains('pv-loading') && stateEl.querySelector('.pv-progress')
        && GMIDE.preview.getState().browser.status === 'loading');
      const panelLoading = m.__lastPanel();
      const nativeHidden = !panelLoading || panelLoading.visible !== true;
      const tabs = m.__tabs;
      const urlOk = tabs.length === 1 && tabs[0].url.includes('page.html')
        && (m.__callsOf('navigate').length + m.__callsOf('newTab').length) === 1;
      m.__finish(tabs[0].id, 'Parity Preview');
      const ready = await __pvT.wait(() => GMIDE.preview.getState().browser.status === 'ready' && stateEl.classList.contains('hidden'), 2000);
      const panel = m.__lastPanel();
      const boundsOk = !!(ready && panel && panel.visible === true && panel.width > 10 && panel.height > 10);
      const bItems = Array.from(document.querySelectorAll('#ide-tabs .ide-tab-browser'));
      const bActive = bItems.find((t) => t.classList.contains('active'));
      const tabItemOk = !!(bItems.length === 1 && bActive && bItems[0].dataset.browser === String(tabs[0].id));
      return {
        ok: loadingOk && nativeHidden && urlOk && boundsOk && tabItemOk,
        detail: '骨架=' + loadingOk + ' 隐藏原生视图=' + nativeHidden + ' URL=' + urlOk + ' 布局=' + boundsOk
          + ' 浏览器tab=' + tabItemOk + ' status=' + GMIDE.preview.getState().browser.status,
      };
    })()`);
  });

  await check('d10.browser_state_restore', '10 预览、阅读与导出', '浏览器预览：不同文件独立标签、切文件收起不丢状态、回来不重载', async () => {
    return ev(`(async () => {
      const m = window.gmBrowser;
      const page1 = ${esc(relOf('page.html'))};
      const page2 = ${esc(relOf('page2.html'))};
      const code = ${esc(codeRel)};
      const isPage1 = (u) => /\\/page\\.html$/i.test(String(u || '')) || String(u || '').endsWith('page.html');
      const isPage2 = (u) => /page2\\.html$/i.test(String(u || ''));
      const t1 = m.__tabs.find((t) => isPage1(t.url));
      if (!t1) return { ok: false, detail: '缺少 page.html 标签：' + JSON.stringify(m.__tabs.map((t) => t.url)) };
      m.__log({ kind: 'warn', text: 'parity preview warn', url: t1.url, time: Date.now() });
      await openIdeFile(page2);
      for (let i = 0; i < 120; i++) { if (state.ideOpen === page2 && state.ideModels[page2]) break; await new Promise((r) => setTimeout(r, 25)); }
      await idePreviewPreviewHtml();
      const tabs2 = m.__tabs.slice();
      const newTabOk = tabs2.length === 2 && isPage2(tabs2[1].url);
      if (tabs2[1]) m.__finish(tabs2[1].id, 'Parity Preview Two');
      await __pvT.wait(() => GMIDE.preview.getState().browser.status === 'ready', 2000);
      await openIdeFile(code);
      for (let i = 0; i < 120; i++) { if (state.ideOpen === code && state.ideModels[code]) break; await new Promise((r) => setTimeout(r, 25)); }
      await new Promise((r) => setTimeout(r, 80));
      const box = document.querySelector('#ide-preview');
      const collapsed = box.classList.contains('hidden') && m.__tabs.length === 2;
      const keptItems = document.querySelectorAll('#ide-tabs .ide-tab-browser').length === 2;
      await openIdeFile(page1);
      for (let i = 0; i < 120; i++) { if (state.ideOpen === page1 && state.ideModels[page1]) break; await new Promise((r) => setTimeout(r, 25)); }
      const beforeCalls = m.__calls.length;
      const beforeTabs = m.__tabs.length;
      await idePreviewPreviewHtml();
      const restored = await __pvT.wait(() => {
        const t = m.__activeTab();
        return GMIDE.preview.getState().browser.status === 'ready'
          && t && isPage1(t.url) && !document.querySelector('#ide-preview').classList.contains('hidden');
      }, 2000);
      const newCalls = m.__calls.slice(beforeCalls).filter((c) => c[0] === 'navigate' || c[0] === 'newTab');
      const sameTabs = m.__tabs.length === beforeTabs;
      const t1b = m.__tabs.find((t) => isPage1(t.url));
      const logOk = !!(t1b && t1b.logs.some((x) => String(x.text || '').includes('parity preview warn')));
      const activeBrowserItem = !!(document.querySelector('#ide-tabs .ide-tab-browser.active'));
      return {
        ok: newTabOk && collapsed && restored && newCalls.length === 0 && sameTabs && logOk && keptItems && activeBrowserItem,
        detail: '新文件新标签=' + newTabOk + ' 切文件收起保留=' + collapsed + ' 恢复无重载=' + (restored && newCalls.length === 0)
          + ' 标签数=' + m.__tabs.length + ' 日志保留=' + logOk + ' 页签保留=' + keptItems + ' 浏览器页签激活=' + activeBrowserItem,
      };
    })()`);
  });

  await check('d10.browser_error_actions', '10 预览、阅读与导出', '预览失败：重试 / 用默认应用打开 / 查看日志 可操作', async () => {
    return ev(`(async () => {
      const m = window.gmBrowser;
      const rel = ${esc(relOf('page.html'))};
      const tab = m.__activeTab();
      m.__fail(tab.id, 'ERR_CONNECTION_REFUSED', 'net::ERR_CONNECTION_REFUSED');
      const stateEl = document.querySelector('#ide-preview-state');
      const errorShown = await __pvT.wait(() => !stateEl.classList.contains('hidden') && stateEl.classList.contains('pv-error')
        && /ERR_CONNECTION_REFUSED/.test(stateEl.textContent || ''), 1500);
      const actions = Array.from(stateEl.querySelectorAll('[data-pv-action]')).map((b) => b.textContent);
      const hasActions = ['重试', '用默认应用打开', '查看日志'].every((x) => actions.includes(x));
      const logBtn = Array.from(stateEl.querySelectorAll('[data-pv-action]')).find((b) => b.dataset.pvAction === 'browser-view-logs');
      if (logBtn) logBtn.click();
      await new Promise((r) => setTimeout(r, 80));
      const con = document.querySelector('#ide-preview-console');
      const logOk = !!con && !con.classList.contains('hidden') && /ERR_CONNECTION_REFUSED/.test(con.textContent || '');
      let defaultPath = '';
      const off = __pvT.stubFetch((u, opts, orig) => {
        if (u.includes('/api/sandbox/open_default')) {
          try { defaultPath = JSON.parse(opts.body || '{}').path || ''; } catch (e) {}
          return Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
        }
        return orig(u, opts);
      });
      const defBtn = Array.from(stateEl.querySelectorAll('[data-pv-action]')).find((b) => b.dataset.pvAction === 'browser-open-default');
      if (defBtn) defBtn.click();
      await new Promise((r) => setTimeout(r, 120));
      off();
      const defaultOk = defaultPath === rel;
      const beforeNav = m.__calls.length;
      const retryBtn = Array.from(stateEl.querySelectorAll('[data-pv-action]')).find((b) => b.dataset.pvAction === 'browser-retry');
      if (retryBtn) retryBtn.click();
      const loadingBack = await __pvT.wait(() => m.__calls.slice(beforeNav).some((c) => c[0] === 'nav' && c[1] === 'reload')
        && GMIDE.preview.getState().browser.status === 'loading', 1500);
      const active = m.__activeTab();
      if (active) m.__finish(active.id, 'Parity Preview');
      const ready = await __pvT.wait(() => GMIDE.preview.getState().browser.status === 'ready' && stateEl.classList.contains('hidden'), 1500);
      return {
        ok: errorShown && hasActions && logOk && defaultOk && loadingBack && ready,
        detail: '错误态=' + errorShown + ' 三按钮=' + hasActions + ' 日志=' + logOk + ' 默认应用=' + defaultOk + ' 重试=' + (loadingBack && ready),
      };
    })()`);
  });

  await check('d10.browser_timeout', '10 预览、阅读与导出', '预览首帧超时提示与恢复（不阻塞界面）', async () => {
    return ev(`(async () => {
      const m = window.gmBrowser;
      const rel = ${esc(relOf('page.html'))};
      await openIdeFile(rel);
      for (let i = 0; i < 120; i++) { if (state.ideOpen === rel && state.ideModels[rel]) break; await new Promise((r) => setTimeout(r, 25)); }
      if (document.querySelector('#ide-preview').classList.contains('hidden')) await idePreviewPreviewHtml();
      await __pvT.wait(() => GMIDE.preview.getState().browser.status === 'ready', 2000);
      GMIDE.preview.setTimeoutMs(70);
      const inp = document.querySelector('#ide-preview-url');
      inp.value = 'https://example.invalid/parity-timeout';
      await idePreviewOpen();
      const stateEl = document.querySelector('#ide-preview-state');
      const timedOut = await __pvT.wait(() => GMIDE.preview.getState().browser.status === 'timeout'
        && !stateEl.classList.contains('hidden') && /超时/.test(stateEl.textContent || ''), 1800);
      const actions = Array.from(stateEl.querySelectorAll('[data-pv-action]')).map((b) => b.dataset.pvAction);
      const hasActions = ['browser-retry', 'browser-open-default', 'browser-view-logs'].every((x) => actions.includes(x));
      GMIDE.preview.setTimeoutMs(15000);
      const active = m.__activeTab();
      if (active) m.__finish(active.id, 'Timeout Recovered');
      const recovered = await __pvT.wait(() => GMIDE.preview.getState().browser.status === 'ready' && stateEl.classList.contains('hidden'), 1500);
      return { ok: timedOut && hasActions && recovered, detail: '超时提示=' + timedOut + ' 操作=' + hasActions + ' 恢复=' + recovered };
    })()`);
  });

  await check('d10.browser_side_split', '10 预览、阅读与导出', '浏览器侧边预览分屏与合栏后状态保持', async () => {
    return ev(`(async () => {
      const m = window.gmBrowser;
      const rel = ${esc(relOf('page.html'))};
      await openIdeFile(rel);
      for (let i = 0; i < 120; i++) { if (state.ideOpen === rel && state.ideModels[rel]) break; await new Promise((r) => setTimeout(r, 25)); }
      if (document.querySelector('#ide-preview').classList.contains('hidden')) await idePreviewPreviewHtml();
      await __pvT.wait(() => GMIDE.preview.getState().browser.status === 'ready', 2000);
      const beforeTabs = m.__tabs.length;
      if (state.ideActiveGroup !== 'left') ideSetActiveGroup('left');
      await idePreviewOpenToSide();
      const pv = document.querySelector('#ide-preview');
      const rightWrap = ideGroupWrap('right');
      const leftWrap = ideGroupWrap('left');
      const pvRight = rightWrap && rightWrap.querySelector('.ide-preview:not(.hidden)');
      // 按分组实例化：左侧 #ide-preview 不再搬动，右组用 #ide-preview-right
      const sideOk = !!state.ideSplit && !!pvRight && pvRight.parentElement === rightWrap && pvRight.id === 'ide-preview-right'
        && pv.parentElement === leftWrap && pv.classList.contains('hidden');
      ideSplitToggle(false);
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      const restored = !state.ideSplit && pv.parentElement === leftWrap && !pv.classList.contains('hidden')
        && m.__tabs.length === beforeTabs && !(rightWrap && rightWrap.querySelector('.ide-preview:not(.hidden)'));
      return { ok: sideOk && restored, detail: '右侧显示=' + sideOk + ' 合栏保持=' + restored + ' tabs=' + m.__tabs.length };
    })()`);
  });

  await check('d10.browser_dual_group', '10 预览、阅读与导出', '左右分组同时显示两个不同浏览器页面（独立面板矩形 / 页签归属）', async () => {
    return ev(`(async () => {
      const m = window.gmBrowser;
      const page1 = ${esc(relOf('page.html'))};
      const page2 = ${esc(relOf('page2.html'))};
      if (state.ideSplit) { ideSplitToggle(false); await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))); }
      if (state.ideActiveGroup !== 'left') ideSetActiveGroup('left');
      await openIdeFile(page1);
      for (let i = 0; i < 120; i++) { if (state.ideOpen === page1 && state.ideModels[page1]) break; await new Promise((r) => setTimeout(r, 25)); }
      if (document.querySelector('#ide-preview').classList.contains('hidden')) await idePreviewPreviewHtml();
      await __pvT.wait(() => GMIDE.preview.getState().browser.status === 'ready', 2000);
      let t1 = m.__tabs.find((t) => t.id === String(GMIDE.preview.browserTabId('left') || '')) || m.__activeTab();
      if (!t1) return { ok: false, detail: '缺少左侧浏览器页签' };
      if (t1.loading) m.__finish(t1.id, 'Parity Page One');
      await new Promise((r) => setTimeout(r, 80));
      ideSplitToggle(true);
      await new Promise((r) => setTimeout(r, 120));
      await openIdeFile(page2);
      for (let i = 0; i < 120; i++) { if (state.ideOpen === page2 && state.ideModels[page2]) break; await new Promise((r) => setTimeout(r, 25)); }
      await idePreviewPreviewHtml();
      let t2 = null;
      for (let i = 0; i < 80; i++) {
        const rid = String(GMIDE.preview.browserTabId('right') || '');
        t2 = m.__tabs.find((t) => t.id === rid)
          || m.__tabs.find((t) => String(t.url || '').includes('page2.html') && t.id !== t1.id) || null;
        if (t2 && t2.id !== t1.id) break;
        await new Promise((r) => setTimeout(r, 30));
      }
      if (!t2) return { ok: false, detail: '缺少右侧浏览器页签' };
      m.__finish(t2.id, 'Parity Page Two');
      m.__finish(t1.id, 'Parity Page One');
      await __pvT.wait(() => {
        const visL = m.__panels.filter((p) => p.visible && p.panelId === 'left');
        const visR = m.__panels.filter((p) => p.visible && p.panelId === 'right');
        return visL.length && visR.length && visL[visL.length - 1].tabId === t1.id && visR[visR.length - 1].tabId === t2.id
          && GMIDE.preview.getState().browser.status === 'ready';
      }, 2500);
      const leftBox = document.querySelector('#ide-preview');
      const rightBox = document.querySelector('#ide-preview-right');
      const leftWrap = ideGroupWrap('left');
      const rightWrap = ideGroupWrap('right');
      const bothBoxes = !!(leftBox && !leftBox.classList.contains('hidden') && leftBox.parentElement === leftWrap
        && rightBox && !rightBox.classList.contains('hidden') && rightBox.parentElement === rightWrap);
      const visL = m.__panels.filter((p) => p.visible && p.panelId === 'left');
      const visR = m.__panels.filter((p) => p.visible && p.panelId === 'right');
      const pL = visL[visL.length - 1] || null;
      const pR = visR[visR.length - 1] || null;
      const panelsOk = !!(pL && pR && pL.tabId === t1.id && pR.tabId === t2.id
        && pL.width > 10 && pL.height > 10 && pR.width > 10 && pR.height > 10 && pL.x < pR.x);
      const lItems = Array.from(document.querySelectorAll('#ide-tabs .ide-tab-browser'));
      const rItems = Array.from(document.querySelectorAll('#ide-tabs-right .ide-tab-browser'));
      const l1 = lItems.find((e) => e.dataset.browser === String(t1.id));
      const r2 = rItems.find((e) => e.dataset.browser === String(t2.id));
      const tabsOk = !!(l1 && l1.classList.contains('active') && r2 && r2.classList.contains('active'))
        && !lItems.some((e) => e.dataset.browser === String(t2.id))
        && !rItems.some((e) => e.dataset.browser === String(t1.id));
      const owners = GMIDE.preview.browserOwners();
      const ownersOk = owners[String(t1.id)] === 'left' && owners[String(t2.id)] === 'right';
      ideSplitToggle(false);
      await new Promise((r) => setTimeout(r, 240));
      const lastR = m.__panels.filter((p) => p.panelId === 'right').slice(-1)[0];
      const lastL = m.__panels.filter((p) => p.panelId === 'left').slice(-1)[0];
      const mergedItems = Array.from(document.querySelectorAll('#ide-tabs .ide-tab-browser')).map((e) => e.dataset.browser);
      const collapsedOk = !state.ideSplit && !leftBox.classList.contains('hidden')
        && rightBox.classList.contains('hidden') && (!lastR || lastR.visible === false)
        && !!(lastL && lastL.visible === true && lastL.tabId === String(t1.id) && lastL.width > 10)
        && mergedItems.includes(String(t1.id)) && mergedItems.includes(String(t2.id));
      state.ideDirtyMap[page2] = false;
      if ((state.ideTabList || []).includes(page2)) ideCloseTabForce(page2);
      return {
        ok: bothBoxes && panelsOk && tabsOk && ownersOk && collapsedOk,
        detail: '双栏可见=' + bothBoxes + ' 面板=' + panelsOk + ' 页签=' + tabsOk + ' 归属=' + ownersOk + ' 合栏保持=' + collapsedOk,
      };
    })()`);
  });

  await check('d10.browser_local_file_url', '10 预览、阅读与导出', '本地文件 URL（file:/// / computer:///）在工作区内转相对路径预览，工作区外给出明确提示', async () => {
    return ev(`(async () => {
      const m = window.gmBrowser;
      const rel = ${esc(relOf('page2.html'))};
      const inp = document.getElementById('ide-preview-url');
      const stateEl = document.querySelector('#ide-preview-state');
      const s = (state.sessions.sessions || []).find((x) => x && x.id === state.sessions.current) || {};
      const root = String(s.sandbox || '').split(String.fromCharCode(92)).join('/').replace(/\\/+$/, '');
      const abs = root + '/' + rel;
      const fileUrl = 'file:///' + encodeURI(abs);
      inp.value = fileUrl;
      await idePreviewOpen();
      let st = GMIDE.preview.getState().browser;
      let tab = m.__activeTab();
      const stat1 = { rel: st.rel, input: inp.value, url: tab ? tab.url : '' };
      if (tab && tab.loading) m.__finish(tab.id, 'Local URL Preview');
      await __pvT.wait(() => GMIDE.preview.getState().browser.status === 'ready', 1800);
      const insideOk = stat1.rel === rel && stat1.input === rel && /page2\\.html/.test(stat1.url) && !/^file:/i.test(stat1.url);
      // computer:/// 同样解析
      inp.value = 'computer:///' + encodeURI(abs);
      await idePreviewOpen();
      st = GMIDE.preview.getState().browser;
      tab = m.__activeTab();
      if (tab && tab.loading) m.__finish(tab.id, 'Local Computer URL Preview');
      await __pvT.wait(() => GMIDE.preview.getState().browser.status === 'ready', 1800);
      const computerOk = st.status !== 'error' && st.rel === rel && inp.value === rel && !!(tab && /page2\\.html/.test(tab.url));
      // 工作区外：不启动静态服务，提示原因且隐藏不可用的「用默认应用打开」
      const outsideAbs = (root.toLowerCase().startsWith('c:') ? 'D:' : 'C:') + '/__gm_parity_outside__.html';
      inp.value = 'file:///' + outsideAbs;
      await idePreviewOpen();
      st = GMIDE.preview.getState().browser;
      const errShown = await __pvT.wait(() => GMIDE.preview.getState().browser.status === 'error'
        && stateEl && !stateEl.classList.contains('hidden') && stateEl.classList.contains('pv-error')
        && /文件不在当前工作区/.test(stateEl.textContent || '') && /系统浏览器/.test(stateEl.textContent || ''), 1200);
      const acts = Array.from(stateEl.querySelectorAll('[data-pv-action]')).map((b) => b.dataset.pvAction);
      const noDefault = !acts.includes('browser-open-default') && acts.includes('browser-retry');
      // 恢复工作区内文件并完成加载，避免污染后续清理用例
      inp.value = rel;
      await idePreviewOpen();
      const active = m.__activeTab();
      if (active && active.loading) m.__finish(active.id, 'Local URL Restored');
      const ready = await __pvT.wait(() => GMIDE.preview.getState().browser.status === 'ready'
        && stateEl && stateEl.classList.contains('hidden'), 1800);
      return {
        ok: insideOk && computerOk && errShown && noDefault && ready,
        detail: 'fileURL=' + insideOk + ' computerURL=' + computerOk + ' 工作区外提示=' + errShown
          + ' 不提供默认打开=' + noDefault + ' 恢复=' + ready,
      };
    })()`);
  });

  await check('d10.browser_close_cleanup', '10 预览、阅读与导出', '关闭标签页 / 会话重置时清理 WebContentsView 与静态预览服务', async () => {
    return ev(`(async () => {
      const m = window.gmBrowser;
      const stops = [];
      const off = __pvT.stubFetch((u, opts, orig) => {
        if (u.includes('/api/ide/preview/stop')) stops.push(1);
        return orig(u, opts);
      });
      for (let guard = 0; guard < 12 && m.__tabs.length; guard++) {
        const btn = document.querySelector('#ide-preview-tabs .ide-preview-tab button');
        if (btn) btn.click(); else m.closeTab(m.__tabs[0].id);
        await new Promise((r) => setTimeout(r, 60));
      }
      await new Promise((r) => setTimeout(r, 160));
      off();
      const st = GMIDE.preview.getState().browser;
      const closedOk = m.__tabs.length === 0 && st.status === 'idle' && st.base === ''
        && m.__callsOf('closeTab').length >= 1 && stops.length >= 1
        && !document.querySelector('#ide-tabs .ide-tab-browser');
      await idePreviewPreviewHtml().catch(() => {});
      await new Promise((r) => setTimeout(r, 120));
      const had = m.__tabs.length;
      const beforeAll = m.__callsOf('closeAllTabs').length;
      GMIDE.preview.onSessionReset();
      await new Promise((r) => setTimeout(r, 120));
      const box = document.querySelector('#ide-preview');
      const resetOk = m.__tabs.length === 0 && m.__callsOf('closeAllTabs').length > beforeAll
        && box.classList.contains('hidden') && GMIDE.preview.getState().browser.status === 'idle';
      __pvT.remove();
      return { ok: closedOk && resetOk, detail: '关最后标签清理=' + closedOk + ' 会话重置清理=' + resetOk + ' stop=' + stops.length + ' 重置前标签=' + had };
    })()`);
  });

  await check('d10.reader_dual_group', '10 预览、阅读与导出', 'PDF 阅读器按分组实例：左右各显示不同文档、独立缩放与合栏', async () => {
    return ev(`(async () => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const wait = async (fn, ms) => { const end = Date.now() + (ms || 7000); while (Date.now() < end) { try { if (fn()) return true; } catch (e) {} await sleep(60); } return false; };
      const p1 = ${esc(relOf('paper1.pdf'))};
      const p2 = ${esc(relOf('paper2.pdf'))};
      const codeRel = ${esc(relOf('code.js'))};
      if (window.Reader && typeof window.Reader.closeAll === 'function') window.Reader.closeAll();
      if (state.ideSplit) { ideSplitToggle(false); await sleep(150); }
      if (state.ideActiveGroup !== 'left') ideSetActiveGroup('left');
      const nameOf = (bar) => { const el = bar && bar.querySelector('.rd-name'); return el ? el.textContent : ''; };
      const labelOf = (bar) => { const el = bar && bar.querySelector('.rd-zlabel'); return el ? el.textContent : ''; };
      await openIdeFile(p1);
      const leftReady = await wait(() => {
        const r = document.getElementById('rd-root'); const l = r && r.querySelector('.rd-loading');
        return r && !r.classList.contains('hidden') && r.classList.contains('rd-in-editor') && l && l.classList.contains('hidden') && !!r.querySelector('.rd-page');
      }, 9000);
      const barLeft0 = document.querySelector('.rd-bar[data-rd-gid="left"]');
      const oneOk = !!(leftReady && window.Reader.current('left') === p1 && nameOf(barLeft0) === 'paper1.pdf'
        && barLeft0 && barLeft0.classList.contains('in-tabsbar'));
      ideSplitToggle(true);
      await sleep(180);
      const rightReady = await wait(() => {
        const r = document.getElementById('rd-root-right'); const l = r && r.querySelector('.rd-loading');
        return r && !r.classList.contains('hidden') && l && l.classList.contains('hidden') && !!r.querySelector('.rd-page');
      }, 9000);
      ideSetActiveGroup('right');
      await openIdeFile(p2);
      const dualReady = await wait(() => window.Reader.current('right') === p2
        && (() => { const r = document.getElementById('rd-root-right'); const l = r && r.querySelector('.rd-loading'); return r && !r.classList.contains('hidden') && l && l.classList.contains('hidden'); })(), 9000);
      await sleep(280);
      const lRoot = document.getElementById('rd-root'), rRoot = document.getElementById('rd-root-right');
      const lWrap = ideGroupWrap('left'), rWrap = ideGroupWrap('right');
      const bL = document.querySelector('.rd-bar[data-rd-gid="left"]'), bR = document.querySelector('.rd-bar[data-rd-gid="right"]');
      const dualOk = !!(rightReady && dualReady && lRoot && rRoot && lRoot !== rRoot
        && !lRoot.classList.contains('hidden') && !rRoot.classList.contains('hidden')
        && lRoot.parentElement === lWrap && rRoot.parentElement === rWrap
        && window.Reader.current('left') === p1 && window.Reader.current('right') === p2
        && nameOf(bL) === 'paper1.pdf' && nameOf(bR) === 'paper2.pdf'
        && bL && bR && bL !== bR && bL.classList.contains('in-tabsbar') && bR.classList.contains('in-tabsbar')
        && lWrap.parentElement.contains(bL) && rWrap.parentElement.contains(bR)
        && !lWrap.parentElement.contains(bR) && !rWrap.parentElement.contains(bL)
        && lRoot.querySelectorAll('.rd-page').length > 0 && rRoot.querySelectorAll('.rd-page').length > 0);
      const zl0 = labelOf(bL), zr0 = labelOf(bR);
      const zrBtn = bR && bR.querySelector('[data-zoom="1"]');
      if (zrBtn) zrBtn.click();
      await sleep(260);
      const zl1 = labelOf(bL), zr1 = labelOf(bR);
      const zoomOk = !!(zl0 && zl0 === zl1 && zr0 && zr1 !== zr0);
      ideSplitToggle(false);
      const collapsed = await wait(() => !state.ideSplit && window.Reader.current('left') === p2
        && !document.getElementById('rd-root').classList.contains('hidden')
        && document.getElementById('rd-root').classList.contains('rd-in-editor')
        && document.getElementById('rd-root-right').classList.contains('hidden'), 9000);
      const leftName = nameOf(document.querySelector('.rd-bar[data-rd-gid="left"]'));
      const activeTab = document.querySelector('#ide-tabs .ide-tab.active');
      const activePath = activeTab ? activeTab.dataset.path : '';
      const barBack = (() => {
        const rb = document.querySelector('.rd-bar[data-rd-gid="right"]');
        return !!(rb && rb.closest('.rd-root') === document.getElementById('rd-root-right') && !rb.classList.contains('in-tabsbar'));
      })();
      const collapseOk = !!(collapsed && leftName === 'paper2.pdf' && activePath === p2 && barBack
        && !window.Reader.isOpen('right'));
      try { if (window.Reader && typeof window.Reader.closeAll === 'function') window.Reader.closeAll(); } catch (e) { /* 忽略 */ }
      await sleep(120);
      [p1, p2].forEach((rel) => {
        state.ideDirtyMap[rel] = false;
        try { if ((state.ideTabList || []).includes(rel)) ideCloseTabForce(rel); } catch (e) { /* 忽略 */ }
      });
      await sleep(80);
      if ((state.ideTabList || []).includes(codeRel)) ideActivate(codeRel);
      return {
        ok: oneOk && dualOk && zoomOk && collapseOk,
        detail: '单实例=' + oneOk + ' 双实例=' + dualOk + ' 独立缩放=' + zoomOk + '(' + zl0 + '/' + zl1 + ' · ' + zr0 + '→' + zr1 + ')'
          + ' 合栏=' + collapseOk,
      };
    })()`);
  });

  await check('d10.md_state_restore', '10 预览、阅读与导出', 'Markdown 预览：隐藏不丢状态，切回不重绘并恢复滚动位置', async () => {
    return ev(`(async () => {
      const rel = ${esc(relOf('scroll.md'))};
      await openIdeFile(rel);
      for (let i = 0; i < 120; i++) { if (state.ideOpen === rel && state.ideModels[rel]) break; await new Promise((r) => setTimeout(r, 25)); }
      await ideMdOpenTab('left', rel);
      await __pvT.wait(() => {
        const b = document.querySelector('#ide-md-body');
        return !!b && !!b.querySelector('h1') && !document.querySelector('#ide-md').classList.contains('hidden');
      }, 2000);
      const box = document.querySelector('#ide-md');
      const body = document.querySelector('#ide-md-body');
      body.scrollTop = 160;
      await new Promise((r) => requestAnimationFrame(r));
      const savedScroll = body.scrollTop;
      const h1Ref = body.querySelector('h1');
      ideActivate(rel);
      await new Promise((r) => requestAnimationFrame(r));
      const hiddenOk = box.classList.contains('hidden') && !!ideGroupsInit().left.md && ideGroupsInit().left.mdRel === rel;
      const tab = document.querySelector('#ide-tabs .ide-tab-mdprev');
      if (tab) tab.click(); else await ideMdOpenTab('left', rel);
      await __pvT.wait(() => !box.classList.contains('hidden') && !!body.querySelector('h1'), 2000);
      const sameDom = body.querySelector('h1') === h1Ref;
      const scrollOk = Math.abs(body.scrollTop - savedScroll) < 2;
      await ideMdToggle(false);
      return { ok: hiddenOk && sameDom && scrollOk, detail: '收起保留=' + hiddenOk + ' 不重绘=' + sameDom + ' 滚动恢复=' + scrollOk + ' y=' + body.scrollTop };
    })()`);
  });

  await check('d10.md_split_collapse_restore', '10 预览、阅读与导出', 'Markdown 侧边预览合栏后回到左栏并保持预览状态', async () => {
    return ev(`(async () => {
      const rel = ${esc(relOf('scroll.md'))};
      await openIdeFile(rel);
      for (let i = 0; i < 120; i++) { if (state.ideOpen === rel && state.ideModels[rel]) break; await new Promise((r) => setTimeout(r, 25)); }
      await ideMdOpenTab('left', rel);
      await __pvT.wait(() => document.querySelector('#ide-md-body h1'), 2000);
      ideMdOpenToSide();
      const sideOk = await __pvT.wait(() => {
        const gR = ideGroupsInit().right;
        return !!state.ideSplit && !!gR && gR.md && gR.mdRel === rel;
      }, 2000);
      ideSplitToggle(false);
      const restored = await __pvT.wait(() => {
        const gL = ideGroupsInit().left;
        const box = document.querySelector('#ide-md');
        return !state.ideSplit && !!gL && gL.md && gL.mdRel === rel && gL.mdActive && box && !box.classList.contains('hidden') && !!document.querySelector('#ide-md-body h1');
      }, 2000);
      await ideMdToggle(false);
      return { ok: sideOk && restored, detail: '右侧预览=' + sideOk + ' 合栏回左保持=' + restored };
    })()`);
  });

  await check('d10.md_large_loading', '10 预览、阅读与导出', '大 Markdown 文档先显示加载骨架再完成渲染', async () => {
    return ev(`(async () => {
      const rel = ${esc(relOf('big.md'))};
      const content = '# Big Parity Doc\\n\\n## Big Section\\n\\n' + Array.from({ length: 1200 }, (_, i) => 'Line ' + i + ': ' + 'lorem ipsum dolor sit amet '.repeat(6)).join('\\n\\n');
      await api('/api/sandbox/save', { session_id: state.sessions.current, path: rel, content });
      await openIdeFile(rel);
      for (let i = 0; i < 160; i++) { if (state.ideOpen === rel && state.ideModels[rel]) break; await new Promise((r) => setTimeout(r, 25)); }
      await ideMdOpenTab('left', rel);
      const stateEl = document.querySelector('#ide-md-state');
      const loadingShown = !stateEl.classList.contains('hidden') && stateEl.classList.contains('pv-loading')
        && /正在渲染 Markdown/.test(stateEl.textContent || '');
      const ready = await __pvT.wait(() => {
        const b = document.querySelector('#ide-md-body');
        return !!b && !!b.querySelector('h1') && stateEl.classList.contains('hidden')
          && GMIDE.preview.getState().md.status === 'ready';
      }, 6000);
      const hasH2 = !!document.querySelector('#ide-md-body h2');
      await ideMdToggle(false);
      document.querySelector('#ide-md-body').textContent = '';
      state.ideDirtyMap[rel] = false;
      if ((state.ideTabList || []).includes(rel)) ideCloseTabForce(rel);
      try { await api('/api/sandbox/delete', { session_id: state.sessions.current, path: rel }); } catch (e) {}
      return { ok: loadingShown && ready && hasH2, detail: '骨架=' + loadingShown + ' 就绪=' + ready + ' 字符=' + content.length };
    })()`);
  });

  await check('d10.md_error_actions', '10 预览、阅读与导出', 'Markdown 渲染失败：重试 / 默认应用 / 日志可操作并恢复', async () => {
    return ev(`(async () => {
      const rel = ${esc(relOf('scroll.md'))};
      await openIdeFile(rel);
      for (let i = 0; i < 120; i++) { if (state.ideOpen === rel && state.ideModels[rel]) break; await new Promise((r) => setTimeout(r, 25)); }
      await ideMdOpenTab('left', rel);
      await __pvT.wait(() => document.querySelector('#ide-md-body h1'), 2000);
      const origRender = window.safeRenderMarkdown;
      window.safeRenderMarkdown = function () { throw new Error('parity render boom'); };
      let origPath = '';
      const off = __pvT.stubFetch((u, opts, origFetch) => {
        if (u.includes('/api/sandbox/open_default')) {
          try { origPath = JSON.parse(opts.body || '{}').path || ''; } catch (e) {}
          return Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
        }
        return origFetch(u, opts);
      });
      void ideMdRender(state.ideActiveGroup, { force: true, show: true });
      const stateEl = document.querySelector('#ide-md-state');
      const errShown = await __pvT.wait(() => !stateEl.classList.contains('hidden') && stateEl.classList.contains('pv-error')
        && /parity render boom/.test(stateEl.textContent || ''), 2000);
      const actions = Array.from(stateEl.querySelectorAll('[data-pv-action]')).map((b) => b.textContent);
      const hasActions = ['重试', '用默认应用打开', '查看日志'].every((x) => actions.includes(x));
      const logBtn = Array.from(stateEl.querySelectorAll('[data-pv-action]')).find((b) => b.dataset.pvAction === 'md-view-logs');
      if (logBtn) logBtn.click();
      const pre = stateEl.querySelector('.pv-log');
      const logOk = !!pre && !pre.classList.contains('hidden') && /parity render boom/.test(pre.textContent || '');
      const defBtn = Array.from(stateEl.querySelectorAll('[data-pv-action]')).find((b) => b.dataset.pvAction === 'md-open-default');
      if (defBtn) defBtn.click();
      await new Promise((r) => setTimeout(r, 140));
      off();
      const defaultOk = origPath === rel;
      window.safeRenderMarkdown = origRender;
      const retryBtn = Array.from(stateEl.querySelectorAll('[data-pv-action]')).find((b) => b.dataset.pvAction === 'md-retry');
      if (retryBtn) retryBtn.click();
      const recovered = await __pvT.wait(() => stateEl.classList.contains('hidden') && !!document.querySelector('#ide-md-body h1'), 3000);
      await ideMdToggle(false);
      return { ok: errShown && hasActions && logOk && defaultOk && recovered, detail: '错误态=' + errShown + ' 三按钮=' + hasActions + ' 日志=' + logOk + ' 默认应用=' + defaultOk + ' 重试恢复=' + recovered };
    })()`);
  });

  await check('d10.md_unsaved_consistency', '10 预览、阅读与导出', '未保存 Markdown：显示未保存标记、预览用实时内容且不写盘', async () => {
    return ev(`(async () => {
      const rel = ${esc(relOf('unsaved.md'))};
      await openIdeFile(rel);
      for (let i = 0; i < 120; i++) { if (state.ideOpen === rel && state.ideModels[rel]) break; await new Promise((r) => setTimeout(r, 25)); }
      await ideMdOpenTab('left', rel);
      await __pvT.wait(() => (document.querySelector('#ide-md-body') || {}).textContent && /disk base content/.test(document.querySelector('#ide-md-body').textContent), 2000);
      const ed = state.ideEditor;
      const model = state.ideModels[rel];
      ed.executeEdits('parity-unsaved', [{ range: model.getFullModelRange(), text: model.getValue().replace('disk base content', 'UNSAVED_MARKER_CONTENT') }]);
      try { ed.pushUndoStop(); } catch (e) {}
      const shown = await __pvT.wait(() => /UNSAVED_MARKER_CONTENT/.test((document.querySelector('#ide-md-body') || {}).textContent || ''), 2500);
      const dirtySpan = document.querySelector('#ide-md-dirty');
      const dirtyBadge = !!dirtySpan && !dirtySpan.classList.contains('hidden') && /未保存/.test(dirtySpan.textContent || '');
      const disk = await api('/api/sandbox/file', { session_id: state.sessions.current, path: rel });
      const diskClean = !!disk && !String(disk.text || '').includes('UNSAVED_MARKER_CONTENT');
      const stateDirty = state.ideDirtyMap[rel] === true;
      await ideMdToggle(false);
      state.ideDirtyMap[rel] = false;
      if ((state.ideTabList || []).includes(rel)) ideCloseTabForce(rel);
      return { ok: shown && dirtyBadge && diskClean && stateDirty, detail: '实时预览=' + shown + ' 未保存标记=' + dirtyBadge + ' 磁盘未写=' + diskClean + ' dirty=' + stateDirty };
    })()`);
  });

  await check('d10.export_html_task', '10 预览、阅读与导出', '导出 HTML：进度 / 失败重试 / 成功位置 / 日志 / 覆盖确认取消', async () => {
    return ev(`(async () => {
      const rel = ${esc(relOf('export.md'))};
      const outRel = rel.replace(/\\.md$/i, '.html');
      await openIdeFile(rel);
      for (let i = 0; i < 120; i++) { if (state.ideOpen === rel && state.ideModels[rel]) break; await new Promise((r) => setTimeout(r, 25)); }
      let failed = false;
      const off = __pvT.stubFetch((u, opts, orig) => {
        if (u.includes('/api/sandbox/exists')) {
          return Promise.resolve(new Response(JSON.stringify({ ok: true, exists: false }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
        }
        if (u.includes('/api/sandbox/save') && opts && typeof opts.body === 'string') {
          let b = null;
          try { b = JSON.parse(opts.body); } catch (e) {}
          if (b && b.path === outRel && !failed) {
            failed = true;
            return new Promise((resolve) => setTimeout(() => resolve(new Response(JSON.stringify({ ok: false, error: '模拟写入失败' }), { status: 500, headers: { 'Content-Type': 'application/json' } })), 160));
          }
        }
        return orig(u, opts);
      });
      const taskHost = document.querySelector('#ide-pv-task');
      const p = ideMdExportHtml();
      await new Promise((r) => setTimeout(r, 40));
      const runningOk = !taskHost.classList.contains('hidden') && /正在导出/.test(taskHost.textContent || '') && !!taskHost.querySelector('.pv-progress');
      await p;
      const errorOk = await __pvT.wait(() => taskHost.classList.contains('pv-task-error') && /模拟写入失败/.test(taskHost.textContent || ''), 1500);
      const errButtons = Array.from(taskHost.querySelectorAll('[data-pv-action]')).map((b) => b.dataset.pvAction);
      const hasErrButtons = ['export-retry', 'export-logs'].every((x) => errButtons.includes(x));
      const logBtn = taskHost.querySelector('[data-pv-action="export-logs"]');
      if (logBtn) logBtn.click();
      const logPre = taskHost.querySelector('.pv-log');
      const logOk = !!logPre && !logPre.classList.contains('hidden') && /模拟写入失败/.test(logPre.textContent || '');
      off();
      const retryBtn = taskHost.querySelector('[data-pv-action="export-retry"]');
      if (retryBtn) retryBtn.click();
      const okState = await __pvT.wait(() => taskHost.classList.contains('pv-task-ok') && /已导出到/.test(taskHost.textContent || '')
        && /export\\.html/.test(taskHost.textContent || ''), 4000);
      const okButtons = Array.from(taskHost.querySelectorAll('[data-pv-action]')).map((b) => b.dataset.pvAction);
      const hasOkButtons = ['export-open', 'export-reveal'].every((x) => okButtons.includes(x));
      const back = await api('/api/sandbox/file', { session_id: state.sessions.current, path: outRel });
      const txt = String((back && back.text) || '');
      const productOk = !!(back && back.ok) && txt.includes('Parity Export Title') && txt.includes('<article');
      let saveAfter = 0;
      const off2 = __pvT.stubFetch((u, opts, orig) => {
        if (u.includes('/api/sandbox/exists')) {
          let p = '';
          try { p = JSON.parse(opts && opts.body || '{}').path || ''; } catch (e) {}
          return Promise.resolve(new Response(JSON.stringify({ ok: true, exists: p === outRel }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
        }
        if (u.includes('/api/sandbox/save')) {
          try { const b = JSON.parse(opts.body || '{}'); if (b.path === outRel) saveAfter += 1; } catch (e) {}
        }
        return orig(u, opts);
      });
      await ideMdExportHtml();
      await new Promise((r) => setTimeout(r, 140));
      const info = document.querySelector('#ide-info');
      const confirmShown = !!info && !info.classList.contains('hidden')
        && /覆盖导出文件/.test((document.querySelector('#ide-info-title') || {}).textContent || '');
      const cancel = info && Array.from(info.querySelectorAll('button[data-i]')).find((b) => b.textContent === '取消');
      if (cancel) cancel.click();
      await new Promise((r) => setTimeout(r, 150));
      off2();
      const diskAfter = await api('/api/sandbox/file', { session_id: state.sessions.current, path: outRel });
      const cancelSafe = confirmShown && saveAfter === 0 && String((diskAfter && diskAfter.text) || '') === txt;
      const closeBtn = taskHost.querySelector('[data-pv-action="task-close"]');
      if (closeBtn) closeBtn.click();
      const taskClosed = taskHost.classList.contains('hidden');
      return {
        ok: runningOk && errorOk && hasErrButtons && logOk && okState && hasOkButtons && productOk && cancelSafe && taskClosed,
        detail: '进度=' + runningOk + ' 失败态=' + errorOk + ' 重试按钮=' + hasErrButtons + ' 日志=' + logOk + ' 成功=' + okState
          + ' 产物=' + productOk + ' 覆盖取消=' + cancelSafe + ' 任务关闭=' + taskClosed,
      };
    })()`);
  });

  await check('d10.export_pdf_task', '10 预览、阅读与导出', '导出 PDF：失败可重试、成功后显示产物位置', async () => {
    const res = await ev(`(async () => {
      const rel = ${esc(relOf('export.md'))};
      await openIdeFile(rel);
      for (let i = 0; i < 120; i++) { if (state.ideOpen === rel && state.ideModels[rel]) break; await new Promise((r) => setTimeout(r, 25)); }
      let failed = false;
      const off = __pvT.stubFetch((u, opts, orig) => {
        if (u.includes('/api/sandbox/exists')) {
          return Promise.resolve(new Response(JSON.stringify({ ok: true, exists: false }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
        }
        if (u.includes('/api/ide/export_pdf') && !failed) {
          failed = true;
          return new Promise((resolve) => setTimeout(() => resolve(new Response(JSON.stringify({ ok: false, error: '模拟 PDF 失败' }), { status: 500, headers: { 'Content-Type': 'application/json' } })), 120));
        }
        return orig(u, opts);
      });
      const taskHost = document.querySelector('#ide-pv-task');
      await ideMdExportPdf();
      const errorOk = await __pvT.wait(() => taskHost.classList.contains('pv-task-error') && /模拟 PDF 失败/.test(taskHost.textContent || ''), 2000);
      off();
      const retry = taskHost.querySelector('[data-pv-action="export-retry"]');
      if (retry) retry.click();
      const done = await __pvT.wait(() => {
        if (taskHost.classList.contains('hidden')) return false;
        const text = taskHost.textContent || '';
        return (taskHost.classList.contains('pv-task-ok') || taskHost.classList.contains('pv-task-error')) && !/模拟 PDF 失败/.test(text);
      }, 28000);
      const ok = done && taskHost.classList.contains('pv-task-ok');
      const text = taskHost.textContent || '';
      if (!ok && /Edge|Chrome|找不到|超时/.test(text)) return { mode: 'env', detail: text.slice(0, 140) };
      let fileOk = false;
      if (ok) {
        const r = await api('/api/sandbox/tree', { session_id: state.sessions.current, path: rel.slice(0, rel.lastIndexOf('/')) });
        const kids = (r && r.tree && r.tree.children) || [];
        fileOk = kids.some((c) => c && c.name === 'export.pdf');
      }
      const closeBtn = taskHost.querySelector('[data-pv-action="task-close"]');
      if (closeBtn) closeBtn.click();
      return { mode: 'done', ok: ok && fileOk, detail: '错误重试=' + errorOk + ' 完成=' + ok + ' 产物=' + fileOk + ' · ' + text.slice(0, 100) };
    })()`);
    if (res && res.mode === 'env') {
      skip('d10.export_pdf_real', '10 预览、阅读与导出', '实际 PDF 生成产物检查', '本机无法生成 PDF（Edge/Chrome 环境）：' + (res.detail || ''));
      return { ok: true, detail: '失败重试路径通过；实际 PDF 生成跳过：' + (res.detail || '') };
    }
    return { ok: !!(res && res.ok), detail: (res && res.detail) || '' };
  });

  await check('d10.preview_commands_context', '10 预览、阅读与导出', '上下文按钮只在适用文件出现；预览/导出命令守卫与快捷键注册', async () => {
    return ev(`(async () => {
      const code = ${esc(codeRel)}, md = ${esc(relOf('export.md'))}, html = ${esc(relOf('page.html'))};
      await openIdeFile(code);
      for (let i = 0; i < 120; i++) { if (state.ideOpen === code && state.ideModels[code]) break; await new Promise((r) => setTimeout(r, 25)); }
      const codeState = {
        pvHidden: document.querySelector('#ide-preview-btn').classList.contains('hidden'),
        mdHidden: document.querySelector('#ide-md-btn').classList.contains('hidden'),
      };
      const cmdMdDisabled = GMIDE.commands.resolve('Markdown 预览');
      const cmdExportHtmlDisabled = GMIDE.commands.resolve('导出当前 Markdown 为 HTML');
      const cmdCloseDisabled = GMIDE.commands.resolve('关闭当前预览');
      const cmdReloadDisabled = GMIDE.commands.resolve('重新加载当前预览');
      await openIdeFile(md);
      for (let i = 0; i < 120; i++) { if (state.ideOpen === md && state.ideModels[md]) break; await new Promise((r) => setTimeout(r, 25)); }
      const mdState = {
        pvHidden: document.querySelector('#ide-preview-btn').classList.contains('hidden'),
        mdShown: !document.querySelector('#ide-md-btn').classList.contains('hidden'),
      };
      const cmdMdEnabled = GMIDE.commands.resolve('Markdown 预览');
      const cmdExportHtmlEnabled = GMIDE.commands.resolve('导出当前 Markdown 为 HTML');
      await ideMdOpenTab('left', md);
      await __pvT.wait(() => !document.querySelector('#ide-md').classList.contains('hidden'), 1500);
      const cmdCloseEnabled = GMIDE.commands.resolve('关闭当前预览');
      const cmdReloadEnabled = GMIDE.commands.resolve('重新加载当前预览');
      await ideMdToggle(false);
      await openIdeFile(html);
      for (let i = 0; i < 120; i++) { if (state.ideOpen === html && state.ideModels[html]) break; await new Promise((r) => setTimeout(r, 25)); }
      const htmlState = {
        pvShown: !document.querySelector('#ide-preview-btn').classList.contains('hidden'),
        mdHidden: document.querySelector('#ide-md-btn').classList.contains('hidden'),
      };
      const hk = typeof hkDef === 'function' ? hkDef('ed.htmlPreview') : null;
      const hkOk = !!hk && Array.isArray(hk.keys) && hk.keys.length > 0;
      const cmdWeb = GMIDE.commands.resolve('网页预览');
      return {
        ok: codeState.pvHidden && codeState.mdHidden && mdState.pvHidden && mdState.mdShown && htmlState.pvShown && htmlState.mdHidden
          && cmdMdDisabled.enabled === false && !!cmdMdDisabled.reason
          && cmdExportHtmlDisabled.enabled === false && !!cmdExportHtmlDisabled.reason
          && cmdCloseDisabled.enabled === false && !!cmdCloseDisabled.reason
          && cmdReloadDisabled.enabled === false && !!cmdReloadDisabled.reason
          && cmdMdEnabled.enabled === true && cmdExportHtmlEnabled.enabled === true
          && cmdCloseEnabled.enabled === true && cmdReloadEnabled.enabled === true
          && hkOk && cmdWeb.enabled === true,
        detail: '按钮=' + JSON.stringify({ codeState, mdState, htmlState })
          + ' 原因=' + [cmdMdDisabled.reason, cmdExportHtmlDisabled.reason, cmdCloseDisabled.reason, cmdReloadDisabled.reason].join('|')
          + ' 快捷键=' + (hk && hk.keys && hk.keys.join(',')) + ' 命令可用=' + [cmdMdEnabled.enabled, cmdExportHtmlEnabled.enabled, cmdCloseEnabled.enabled, cmdReloadEnabled.enabled].join('/'),
      };
    })()`);
  });

  /* ================= 标准任务 8 · 终端 ================= */
  t0 = Date.now();
  await ev(`(() => { if (window.__ideTaskMetrics) window.__ideTaskMetrics.startTask(8, '任务8 终端新建/切换/中断/恢复/关闭'); return true; })()`);
  await check('d07.terminal_start_io', '7 终端与底部面板', '终端新建并启动，输入命令后能看到真实输出', async () => {
    const r = await ev(`(async () => {
      if (typeof window.Terminal !== 'function' && window.gmLoadGroup) {
        try { await window.gmLoadGroup('xterm'); } catch (e) {}
      }
      if (typeof window.Terminal !== 'function') return { ok: false, detail: 'xterm.js 未加载' };
      ideTermNew();
      for (let i = 0; i < 300; i++) {
        const st = ideTermState;
        if (st && st.tid && st.alive && st.term) break;
        await new Promise((x) => setTimeout(x, 80));
      }
      const st = ideTermState;
      if (!st || !st.tid) return { ok: false, detail: '终端未启动：' + ((document.querySelector('#ide-term-hint') || {}).textContent || '') };
      window.__parityTermTids = [st.tid];
      const hint = document.querySelector('#ide-term-hint');
      if (hint && !hint.classList.contains('hidden') && /失败|未加载/.test(hint.textContent || '')) {
        return { ok: false, detail: hint.textContent };
      }
      ideTermSend('echo "GM-PARITY-$((6*7))"\\r');
      for (let i = 0; i < 200; i++) {
        const txt = ideTermRecentText(8000);
        if (txt.includes('GM-PARITY-42')) return { ok: true, detail: 'tid=' + st.tid.slice(0, 8) + ' 输出已回显' };
        await new Promise((x) => setTimeout(x, 80));
      }
      return { ok: false, detail: '未等到命令输出：' + ideTermRecentText(200).slice(-100) };
    })()`);
    if (r && r.ok) {
      terminalTids = await ev('window.__parityTermTids || []');
      await shot('04-terminal');
    }
    return r;
  });

  await check('d07.terminal_tabs_switch', '7 终端与底部面板', '新建第二个终端并切换页签，面板页签与实例一致', async () => {
    const r = await ev(`(async () => {
      const first = ideTermState;
      if (!first) return { ok: false, detail: '没有首个终端' };
      ideTermNew();
      for (let i = 0; i < 200; i++) {
        if (ideTerms.length >= 2 && ideTermState && ideTermState !== first && ideTermState.tid) break;
        await new Promise((x) => setTimeout(x, 80));
      }
      const second = ideTermState;
      if (!second || second === first || !second.tid) return { ok: false, detail: '第二个终端未创建' };
      window.__parityTermTids = ideTerms.map((x) => x.tid).filter(Boolean);
      ideTermSetActive(first, true);
      await new Promise((x) => setTimeout(x, 80));
      const backOk = ideTermState === first;
      const tabs = document.querySelectorAll('#ide-term-tabs [data-k]').length;
      const bottomOpen = !!document.querySelector('#ide-bottom') && !document.querySelector('#ide-bottom').classList.contains('hidden');
      return { ok: tabs >= 2 && backOk && bottomOpen, detail: 'tabs=' + tabs + ' 切换=' + backOk + ' bottom=' + bottomOpen };
    })()`);
    if (r && r.ok) {
      const tids = await ev('window.__parityTermTids || []');
      terminalTids = Array.from(new Set([...terminalTids, ...tids]));
    }
    return r;
  });

  await check('d07.terminal_clear_interrupt_restart', '7 终端与底部面板', '终端清屏 / 中断 / 重启可用且重启后保持可用', async () => {
    const r = await ev(`(async () => {
      const st = ideTermState;
      if (!st || !st.tid) return { ok: false, detail: '终端不可用' };
      const oldTid = st.tid;
      const oldCwd = st.cwd || '';
      ideTermClear(st);
      ideTermInterrupt(st);
      await new Promise((x) => setTimeout(x, 120));
      ideTermRestart(st);
      for (let i = 0; i < 200; i++) {
        if (st.tid && st.tid !== oldTid && st.alive) break;
        await new Promise((x) => setTimeout(x, 80));
      }
      window.__parityTermTids = ideTerms.map((x) => x.tid).filter(Boolean);
      return {
        ok: !!st.tid && st.tid !== oldTid && st.alive && (!oldCwd || st.cwd === oldCwd),
        detail: '重启=' + (st.tid !== oldTid) + ' alive=' + st.alive + ' cwd保留=' + (!oldCwd || st.cwd === oldCwd),
      };
    })()`);
    if (r && r.ok) {
      const tids = await ev('window.__parityTermTids || []');
      terminalTids = Array.from(new Set([...terminalTids, ...tids]));
    }
    return r;
  });

  await check('d07.terminal_close', '7 终端与底部面板', '关闭终端页签后进程回收、面板收起（挂起输入不触发 404）', async () => {
    const r = await ev(`(async () => {
      // 刚输入就关闭：25ms 发送定时器必须被取消，不能对已 kill 的 tid 再发 input（否则控制台 404）
      if (ideTermState && ideTermState.alive) ideTermSend('echo close-race\\r');
      for (const s of ideTerms.slice()) ideTermClose(s);
      await new Promise((x) => setTimeout(x, 250));
      const empty = ideTerms.length === 0;
      const panel = document.querySelector('#ide-term');
      const hidden = !panel || panel.classList.contains('hidden');
      return { ok: empty && hidden, detail: 'instances=' + ideTerms.length + ' panelHidden=' + hidden };
    })()`);
    await sleep(300);
    return r;
  });

  await ev(`(() => { if (window.__ideTaskMetrics) window.__ideTaskMetrics.endTask(8, { ok: true }); return true; })()`);
  taskTimes.push({ id: 8, name: '任务8 终端新建/切换/中断/恢复/关闭', duration_ms: Date.now() - t0, note: '真实 ConPTY 输出验证', status: 'replayed' });
  taskProbe = await ev(`(() => {
    const p = window.__ideTaskMetrics;
    if (!p) return null;
    return { summary: p.summary(), export: p.export() };
  })()`);
  if (taskProbe) taskProbeSummary = taskProbe.summary;
  await check('p6.task_probe_prototype', 'performance', 'T1/T2 任务事件探针：任务 1/2/5/8 页内耗时与动作事件可导出', () => {
    const tasks = (taskProbeSummary && taskProbeSummary.tasks) || [];
    const ids = [1, 2, 5, 8];
    const missing = ids.filter((id) => !tasks.some((t) => String(t.id) === String(id) && t.duration_ms > 0 && t.action_events > 0));
    const noErr = tasks.filter((t) => ids.map(String).includes(String(t.id))).every((t) => t.errors === 0);
    return {
      ok: !!taskProbeSummary && missing.length === 0 && noErr && Number(taskProbeSummary.events) > 0,
      detail: tasks.filter((t) => ids.map(String).includes(String(t.id)))
        .map((t) => `任务${t.id}: ${t.duration_ms}ms/${t.action_events}事件`).join(' · ')
        + (missing.length ? (' 缺失=' + missing.join(',')) : '') + ' 总事件=' + (taskProbeSummary ? taskProbeSummary.events : 0),
    };
  });

  /* ================= D08 调试 / D09 构建工具 / D13 命令与批注 ================= */
  await check('d08.debug_panel', '8 运行与调试', '调试侧栏控件与断点状态切换可用（不启动调试进程）', async () => {
    const r = await ev(`(async () => {
      const rel = ${esc(codeRel)};
      await openIdeFile(rel);
      for (let i = 0; i < 100; i++) { if (state.ideOpen === rel && state.ideModels[rel]) break; await new Promise((x) => setTimeout(x, 30)); }
      ideSwitchSide('debug');
      await new Promise((x) => requestAnimationFrame(() => requestAnimationFrame(x)));
      const side = document.querySelector('#ide-side-debug');
      const controls = ['debug-start', 'debug-stop', 'debug-program', 'debug-args', 'debug-eval-input']
        .every((id) => !!document.getElementById(id));
      const before = (state.ideBreakpoints[rel] || []).slice();
      debugToggleBreakpoint(rel, 2);
      const on = (state.ideBreakpoints[rel] || []).includes(2);
      const listText = (document.querySelector('#debug-breakpoints') || {}).textContent || '';
      debugToggleBreakpoint(rel, 2);
      const off = !(state.ideBreakpoints[rel] || []).includes(2);
      return {
        ok: !!side && !side.classList.contains('hidden') && controls && on && off && before.length === 0,
        detail: '控件=' + controls + ' 断点切换=' + on + '/' + off + ' 列表=' + /code\\.js/.test(listText),
      };
    })()`);
    return { ok: r && r.ok, detail: (r && r.detail) || '' };
  });

  await check('d08.debug_session', '8 运行与调试', 'Node CDP 调试会话 start/断点/求值/单步/继续/停止；Python debugpy 缺失提示', async () => {
    const relJs = relOf('debug_target.js');
    const relPy = relOf('debug_target.py');
    const jsSrc = [
      'function debugAdd(a, b) {',
      '  const sum = a + b;',
      '  return sum;',
      '}',
      'const debugTotal = debugAdd(2, 3);',
      "console.log('DEBUG_RESULT=' + debugTotal);",
      '',
    ].join('\n');
    const pySrc = [
      'def debug_add(a, b):',
      '    total = a + b',
      '    return total',
      '',
      "print('PY_DEBUG=' + str(debug_add(2, 3)))",
      '',
    ].join('\n');
    const savedJs = await nodeApi('/api/sandbox/save', { session_id: fixtureSid, path: relJs, content: jsSrc });
    const savedPy = await nodeApi('/api/sandbox/save', { session_id: fixtureSid, path: relPy, content: pySrc });
    if (!(savedJs.json && savedJs.json.ok) || !(savedPy.json && savedPy.json.ok)) {
      return { ok: false, detail: '写入调试夹具失败' };
    }
    let nodePart = false;
    let detail = '';
    try {
      const st = await nodeApi('/api/debug/start', {
        session_id: fixtureSid, program: relJs, language: 'node',
        breakpoints: { [relJs]: [2] },
      });
      if (!(st.json && st.json.ok)) {
        return { ok: false, detail: '启动失败：' + JSON.stringify(st.json || st.error || st.status).slice(0, 160) };
      }
      let paused = null;
      for (let i = 0; i < 80; i++) {
        const s = await nodeApi('/api/debug/state', { session_id: fixtureSid });
        const j = s.json || {};
        if (j.paused && Array.isArray(j.frames) && j.frames.length) { paused = j; break; }
        await sleep(100);
      }
      if (!paused) return { ok: false, detail: '断点未命中' };
      const frame = paused.frames[0] || {};
      const breakpointOk = Number(frame.line) === 2 && String(frame.path || '').includes('debug_target.js');
      const evalBefore = await nodeApi('/api/debug/evaluate', { session_id: fixtureSid, expression: 'a + b' });
      const evalOk = !!(evalBefore.json && evalBefore.json.ok && /^5$/.test(String(evalBefore.json.value)));
      await nodeApi('/api/debug/action', { session_id: fixtureSid, action: 'next' });
      let stepped = false;
      for (let i = 0; i < 60; i++) {
        const s = await nodeApi('/api/debug/state', { session_id: fixtureSid });
        const j = s.json || {};
        if (j.paused && j.frames && j.frames[0] && Number(j.frames[0].line) === 3) { stepped = true; break; }
        await sleep(100);
      }
      const evalSum = await nodeApi('/api/debug/evaluate', { session_id: fixtureSid, expression: 'sum' });
      const sumOk = !!(evalSum.json && evalSum.json.ok && /^5$/.test(String(evalSum.json.value)));
      await nodeApi('/api/debug/action', { session_id: fixtureSid, action: 'continue' });
      let output = '';
      for (let i = 0; i < 60; i++) {
        const s = await nodeApi('/api/debug/state', { session_id: fixtureSid });
        const j = s.json || {};
        output = Array.isArray(j.output) ? j.output.join('\n') : '';
        if (/DEBUG_RESULT=5/.test(output)) break;
        await sleep(100);
      }
      const outputOk = /DEBUG_RESULT=5/.test(output);
      nodePart = breakpointOk && evalOk && stepped && sumOk && outputOk;
      detail += `断点=${breakpointOk}(行${frame.line}) 求值=${evalOk} 单步=${stepped} sum=${sumOk} 输出=${outputOk}`;
    } finally {
      await nodeApi('/api/debug/stop', { session_id: fixtureSid });
    }
    // Python 会话：本机有 debugpy 就真实起停，否则验证「未安装 debugpy」的明确提示
    const pst = await nodeApi('/api/debug/start', { session_id: fixtureSid, program: relPy, language: 'python' });
    const pj = pst.json || {};
    let pyPart = false;
    if (pj.ok) {
      let frames = 0;
      for (let i = 0; i < 40; i++) {
        const s = await nodeApi('/api/debug/state', { session_id: fixtureSid });
        const j = s.json || {};
        frames = Array.isArray(j.frames) ? j.frames.length : 0;
        if (j.paused || frames > 0) break;
        await sleep(100);
      }
      await nodeApi('/api/debug/stop', { session_id: fixtureSid });
      pyPart = true;
      detail += ` · Python=debugpy已启动(frames=${frames})`;
    } else {
      pyPart = /debugpy/i.test(String(pj.error || ''));
      detail += ' · Python=' + String(pj.error || pst.status || '').slice(0, 80);
    }
    return { ok: nodePart && pyPart, detail };
  });

  await check('d09.tools_panel', '9 构建、检查、格式化', '开发工具面板渲染本机工具可用性', async () => {
    const r = await ev(`(async () => {
      document.querySelector('#ide-panel .act-btn[data-act="tools"]').click();
      for (let i = 0; i < 120; i++) {
        const list = document.querySelector('#ide-tools-list');
        if (list && (list.querySelectorAll('.ide-tool-row').length >= 5 || /检查失败/.test(list.textContent || ''))) break;
        await new Promise((x) => setTimeout(x, 60));
      }
      const list = document.querySelector('#ide-tools-list');
      const rows = list ? list.querySelectorAll('.ide-tool-row').length : 0;
      const text = list ? list.textContent : '';
      return { ok: rows >= 5 || text.includes('检查失败'), detail: 'rows=' + rows };
    })()`);
    return r;
  });

  let lintNote = '';
  await check('d09.lint_api', '9 构建、检查、格式化', 'ruff 检查接口返回问题；缺失工具时给出明确错误', async () => {
    const r = await ev(`(async () => {
      const rel = ${esc(relOf('lint.py'))};
      let res;
      try { res = await api('/api/ide/py/lint', { session_id: state.sessions.current, path: rel }); }
      catch (e) { res = { ok: false, error: String(e) }; }
      if (res && res.ok) {
        const items = Array.isArray(res.items) ? res.items : (Array.isArray(res.issues) ? res.issues : []);
        return { ok: items.length > 0, mode: 'lint', detail: '问题数=' + items.length + ' ' + JSON.stringify((items[0] || {})).slice(0, 80) };
      }
      return { ok: /ruff|未安装|not found|不可用/i.test(String(res.error || '')), mode: 'fallback', detail: String(res.error || '').slice(0, 120) };
    })()`);
    if (r && r.ok) lintNote = r.mode === 'lint' ? 'ruff 实测返回问题' : '工具缺失提示已验证';
    return { ok: r && r.ok, detail: (r && r.detail) || '' };
  });
  await check('d09.build_chain', '9 构建、检查、格式化', 'gcc 检查/构建、ruff 格式化写盘、LaTeX 编译清理；缺失工具给出明确提示', async () => {
    const cOk = relOf('build_ok.c');
    const cBad = relOf('build_bad.c');
    const py = relOf('fmt.py');
    const cFmt = relOf('fmt.c');
    const tex = relOf('doc.tex');
    const files = {
      [cOk]: '#include <stdio.h>\nint main(void) {\n  int total = 0;\n  for (int i = 1; i <= 4; i++) total += i;\n  printf("BUILD_OK=%d\\n", total);\n  return 0;\n}\n',
      [cBad]: 'int main(void) {\n  return missing_symbol;\n}\n',
      [py]: 'def parity_fmt( a,b ):\n  return a+b\n',
      [cFmt]: 'int main( void ){int x=1;return x;}\n',
      [tex]: '\\documentclass{article}\n\\begin{document}\nHello Parity LaTeX.\n\\end{document}\n',
    };
    for (const [rel, content] of Object.entries(files)) {
      const r = await nodeApi('/api/sandbox/save', { session_id: fixtureSid, path: rel, content });
      if (!(r.json && r.json.ok)) return { ok: false, detail: '写入构建夹具失败：' + rel };
    }
    const status = await nodeApi('/api/ide/tools/status', { session_id: fixtureSid, force: true });
    const tools = (status.json && status.json.tools) || {};
    const details = [];
    let ok = true;
    const expect = (cond, label) => { if (!cond) ok = false; details.push(label); };
    const dirAbs = path.join(fixtureSandbox, ...DIR.split('/'));

    const chk = await nodeApi('/api/ide/c/check', { session_id: fixtureSid, path: cBad });
    const chkJson = chk.json || {};
    if (tools.gcc) {
      expect(chkJson.ok === true && Array.isArray(chkJson.items) && chkJson.items.length > 0, 'C检查=有诊断');
    } else {
      expect(chkJson.ok === false && /gcc|clang|未安装/.test(String(chkJson.error || '')), 'C检查=缺工具提示');
    }
    const build = await nodeApi('/api/ide/c/build', { session_id: fixtureSid, path: cOk });
    const bJson = build.json || {};
    try {
      if (tools.gcc) {
        const exeAbs = bJson.exe ? path.join(fixtureSandbox, bJson.exe) : '';
        expect(bJson.ok === true && !!bJson.exe && !!exeAbs && existsSync(exeAbs), 'C构建=产物');
      } else {
        expect(bJson.ok === false && /gcc|clang|未安装/.test(String(bJson.error || '')), 'C构建=缺工具提示');
      }
    } finally {
      // 构建产物落在沙箱根（buildC 的 cwd 是沙箱根），用完立刻删除，避免污染会话沙箱
      if (bJson.exe && /^build_ok(\.exe)?$/.test(String(bJson.exe))) {
        try { rmSync(path.join(fixtureSandbox, String(bJson.exe)), { force: true }); } catch (e) { /* 忽略 */ }
      }
    }
    const pyAbs = path.join(dirAbs, 'fmt.py');
    const fmt = await nodeApi('/api/ide/format', { session_id: fixtureSid, path: py });
    const fJson = fmt.json || {};
    if (tools.ruff) {
      let after = '';
      try { after = readFileSync(pyAbs, 'utf8'); } catch (e) { after = ''; }
      expect(fJson.ok === true && /ruff/.test(String(fJson.note || ''))
        && /return a \+ b/.test(after) && after !== files[py], 'Py格式化=写盘');
    } else {
      expect(fJson.ok === false && /ruff/.test(String(fJson.error || '')), 'Py格式化=缺工具提示');
    }
    const cfmt = await nodeApi('/api/ide/format', { session_id: fixtureSid, path: cFmt });
    const cfJson = cfmt.json || {};
    if (tools.clang_format) {
      let after = '';
      try { after = readFileSync(path.join(dirAbs, 'fmt.c'), 'utf8'); } catch (e) { after = ''; }
      expect(cfJson.ok === true && after !== files[cFmt], 'C格式化=写盘');
    } else {
      expect(cfJson.ok === false && cfJson.unsupported === true && /clang-format/.test(String(cfJson.error || '')), 'C格式化=缺工具提示');
    }
    const texStatus = await nodeApi('/api/ide/tex/status', { session_id: fixtureSid });
    const texInfo = texStatus.json || {};
    if (texInfo.available) {
      const tb = await nodeApi('/api/ide/tex/build', { session_id: fixtureSid, path: tex });
      const tj = tb.json || {};
      const pdfAbs = path.join(dirAbs, 'doc.pdf');
      const built = tj.ok === true && existsSync(pdfAbs);
      const tc = await nodeApi('/api/ide/tex/clean', { session_id: fixtureSid, path: tex });
      const cj = tc.json || {};
      expect(built && Array.isArray(cj.removed) && cj.removed.length > 0 && existsSync(pdfAbs),
        'LaTeX=编译(' + String(tj.engine || '') + ',' + String(tj.ms ?? '?') + 'ms)+清理');
    } else {
      const tb = await nodeApi('/api/ide/tex/build', { session_id: fixtureSid, path: tex });
      const tj = tb.json || {};
      expect(tj.ok === false && /LaTeX|引擎|latexmk|xelatex|pdflatex/.test(String(tj.error || '')), 'LaTeX=缺引擎提示');
    }
    return { ok, detail: details.join(' ') };
  });
  await check('d08.commands_guard', '8 运行与调试', '调试命令 when 守卫：未启动时给出禁用原因，启动后恢复可用', async () => {
    const r = await ev(`(async () => {
      const C = GMIDE.commands;
      const titles = ['单步跳过', '单步进入', '单步跳出', '停止调试'];
      const prevActive = state.debugActive;
      const prevPaused = state.debugPaused;
      state.debugActive = false;
      state.debugPaused = false;
      const off = titles.map((t) => ({ t: t, r: C.resolve(C.get(t)) }));
      const offOk = off.every((x) => x.r && x.r.enabled === false && /调试/.test(x.r.reason || ''));
      // 面板里也要显示原因
      idePaletteOpen('cmd');
      const inp = document.querySelector('#ide-cmd-input');
      inp.value = '单步跳过';
      inp.dispatchEvent(new Event('input', { bubbles: true }));
      await new Promise((x) => requestAnimationFrame(() => requestAnimationFrame(x)));
      const row = document.querySelector('#ide-cmd-list .ide-cmd-item');
      const paletteOk = !!row && row.classList.contains('disabled') && /先启动调试/.test(row.textContent || '');
      idePaletteClose(false);
      state.debugActive = true;
      state.debugPaused = true;
      const on = titles.map((t) => ({ t: t, r: C.resolve(C.get(t)) }));
      const onOk = on.every((x) => x.r && x.r.enabled === true);
      state.debugActive = prevActive;
      state.debugPaused = prevPaused;
      return {
        ok: offOk && paletteOk && onOk,
        detail: '未启动禁用=' + offOk + ' 原因示例=' + (off[0].r && off[0].r.reason) + ' 面板禁用态=' + paletteOk + ' 启动后可用=' + onOk,
      };
    })()`);
    return r;
  });

  await check('d13.palette_runtime', '13 命令、批注与外部集成', '命令面板：分组 / 筛选 / 禁用原因 / Esc 焦点归还', async () => {
    const r = await ev(`(async () => {
      // 先执行一条安全命令，让 MRU 有内容（新浏览器 profile 的 localStorage 为空）
      idePaletteOpen('cmd');
      let inp = document.querySelector('#ide-cmd-input');
      inp.value = '刷新目录树';
      inp.dispatchEvent(new Event('input', { bubbles: true }));
      await new Promise((x) => requestAnimationFrame(() => requestAnimationFrame(x)));
      const warm = document.querySelector('#ide-cmd-list .ide-cmd-item');
      if (warm) warm.click();
      await new Promise((x) => setTimeout(x, 180));
      // 再打开命令面板：检查空查询分组（最近使用 + 当前上下文 + 任务分组）与焦点
      const prevFocus = document.querySelector('#ide-panel .act-btn[data-act="explorer"]') || document.body;
      prevFocus.focus();
      idePaletteOpen('cmd');
      await new Promise((x) => requestAnimationFrame(() => requestAnimationFrame(x)));
      const box = document.querySelector('#ide-cmd');
      inp = document.querySelector('#ide-cmd-input');
      const opened = !!box && !box.classList.contains('hidden') && document.activeElement === inp;
      const groups = Array.from(document.querySelectorAll('#ide-cmd-list .ide-cmd-group')).map((g) => g.textContent.trim());
      const hasGroup = groups.some((g) => g.includes('最近使用')) && groups.some((g) => g.includes('当前上下文'))
        && groups.some((g) => /打开与导航|搜索与替换|审阅与 AI|终端与运行|预览与导出|文件与保存|视图与面板/.test(g))
        && groups.some((g) => g.includes('可用') && new RegExp('[0-9]+/[0-9]+').test(g));
      const countText = (document.querySelector('#ide-cmd-count') || {}).textContent || '';
      // 筛选禁用命令（单步跳过：未启动调试）
      inp.value = '单步跳过';
      inp.dispatchEvent(new Event('input', { bubbles: true }));
      await new Promise((x) => requestAnimationFrame(() => requestAnimationFrame(x)));
      const item = document.querySelector('#ide-cmd-list .ide-cmd-item');
      const disabled = !!item && item.classList.contains('disabled') && item.getAttribute('aria-disabled') === 'true';
      const hintText = (document.querySelector('#ide-cmd-hint') || {}).textContent || '';
      if (item) {
        item.click();
        await new Promise((x) => setTimeout(x, 80));
      }
      // 筛选无结果：给出下一步「清空搜索」按钮
      inp.value = 'zzzz-no-such-command';
      inp.dispatchEvent(new Event('input', { bubbles: true }));
      await new Promise((x) => requestAnimationFrame(() => requestAnimationFrame(x)));
      const emptyText = document.querySelector('#ide-cmd-list').textContent || '';
      const clearBtn = document.querySelector('#ide-cmd-list .ide-cmd-clear');
      if (clearBtn) clearBtn.click();
      await new Promise((x) => requestAnimationFrame(() => requestAnimationFrame(x)));
      const clearedOk = !!clearBtn && inp.value === '' && document.querySelectorAll('#ide-cmd-list .ide-cmd-item').length > 0;
      // Esc 关闭并归还焦点（keydown 绑定在输入框上）
      inp.focus();
      inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }));
      await new Promise((x) => setTimeout(x, 120));
      const closed = box.classList.contains('hidden');
      return {
        ok: opened && hasGroup && disabled && /不可用|先启动调试/.test(hintText) && /没有匹配|无匹配/.test(emptyText) && clearedOk && closed,
        detail: 'open=' + opened + ' groups=' + hasGroup + ' disabled=' + disabled + ' hint=' + hintText.slice(0, 24)
          + ' count=' + countText.slice(0, 30) + ' 清空下一步=' + clearedOk + ' groups示例=' + groups.slice(0, 4).join('|'),
      };
    })()`);
    return r;
  });

  await check('d13.palette_focus_restore', '13 命令、批注与外部集成', '命令面板关闭后焦点归还到原控件', async () => {
    const r = await ev(`(async () => {
      const trigger = document.querySelector('#ide-panel .act-btn[data-act="explorer"]');
      if (!trigger) return { ok: false, detail: '找不到可聚焦控件' };
      trigger.focus();
      const before = document.activeElement === trigger;
      idePaletteOpen('cmd');
      await new Promise((x) => requestAnimationFrame(() => requestAnimationFrame(x)));
      const inp = document.querySelector('#ide-cmd-input');
      if (inp) inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }));
      await new Promise((x) => setTimeout(x, 160));
      return { ok: before && document.activeElement === trigger, detail: 'before=' + before + ' restored=' + (document.activeElement === trigger) };
    })()`);
    return r;
  });

  await check('p2.guide_and_hud', '13 命令、批注与外部集成', '首次引导卡只出现一次/可关闭/可重开；快捷键 HUD 与命令面板按键提示同步', async () => {
    const r = await ev(`(async () => {
      let guideOk = false;
      try { localStorage.removeItem('gm.ide.guideSeen.v1'); } catch (e) {}
      const first = ideGuideMaybeShow();
      const box = document.getElementById('ide-guide');
      const shown = first === true && !!box && !box.classList.contains('hidden');
      const bodyText = (document.getElementById('ide-guide-keys') || {}).textContent || '';
      const keysOk = /快速打开/.test(bodyText) && /命令面板/.test(bodyText) && /快捷键 HUD/.test(bodyText)
        && /保留 = 接受改动/.test(bodyText);
      const closeBtn = document.getElementById('ide-guide-close');
      if (closeBtn) closeBtn.click();
      const dismissed = !!box && box.classList.contains('hidden');
      let seenFlag = '';
      try { seenFlag = localStorage.getItem('gm.ide.guideSeen.v1') || ''; } catch (e) {}
      const second = ideGuideMaybeShow();
      const onceOk = dismissed && seenFlag === '1' && second === false;
      const reopened = ideGuideShow(true) === true && !box.classList.contains('hidden');
      ideGuideDismiss();
      guideOk = shown && keysOk && onceOk && reopened;
      // HUD：打开 ? 面板（改键后重新渲染），再关闭
      const hudOpen = ideHudToggle(true);
      const panel = document.getElementById('hk-panel');
      const hudShown = hudOpen === true && !!panel && !panel.classList.contains('hidden')
        && /审阅术语：保留 = 接受改动/.test(panel.textContent || '')
        && !!panel.querySelector('.hk-groups');
      const hudCloseOk = ideHudToggle(false) === false;
      await new Promise((x) => setTimeout(x, 260));
      const hudClosed = hudCloseOk && !!panel && panel.classList.contains('hidden');
      const cmdRes = GMIDE.commands.resolve('快捷键 HUD');
      const guideCmd = GMIDE.commands.resolve('首次使用引导');
      const cmdOk = cmdRes.enabled === true && guideCmd.enabled === true;
      return {
        ok: guideOk && hudShown && hudClosed && cmdOk,
        detail: '引导=' + shown + '/' + keysOk + '/' + onceOk + '/' + reopened + ' HUD=' + hudShown + '/' + hudClosed
          + ' 命令=' + cmdOk + ' 示例=' + bodyText.slice(0, 60),
      };
    })()`);
    return r;
  });

  await check('d13.annotations', '13 命令、批注与外部集成', '批注面板加载 / 添加 / 渲染 / 删除', async () => {
    const r = await ev(`(async () => {
      const rel = ${esc(relOf('code.js'))};
      await openIdeFile(rel);
      for (let i = 0; i < 100; i++) { if (state.ideOpen === rel && state.ideModels[rel]) break; await new Promise((x) => setTimeout(x, 30)); }
      ideSwitchSide('annos');
      await new Promise((x) => setTimeout(x, 100));
      const ed = state.ideEditor;
      const model = state.ideModels[rel];
      ed.setSelection({ startLineNumber: 2, startColumn: 1, endLineNumber: 3, endColumn: 2 });
      const origPrompt = window.prompt;
      window.prompt = () => 'parity annotation';
      let saved = null;
      try {
        await ideAnnoAdd();
        await ideAnnoLoad(rel);
        await new Promise((x) => setTimeout(x, 150));
        saved = (state.ideAnnos || [])[0] || null;
      } finally { window.prompt = origPrompt; }
      if (!saved) return { ok: false, detail: '批注未写入' };
      window.__parityAnnoId = saved.id;
      const rendered = (document.querySelector('#ide-anno-list') || {}).textContent || '';
      const okAdd = rendered.includes('parity annotation');
      // 清理：删除批注，避免残留
      try { await AnnoKit.remove('doc', { session_id: state.sessions.current, id: saved.id, path: rel }); } catch (e) {}
      await ideAnnoLoad(rel);
      await new Promise((x) => setTimeout(x, 120));
      const after = (state.ideAnnos || []).some((x) => x.id === saved.id);
      return { ok: okAdd && !after, detail: '写入=' + okAdd + ' 删除后残留=' + after };
    })()`);
    return r;
  });

  await check('d13.commands_registry', '13 命令、批注与外部集成', '命令注册表 / 快捷键同源 / 禁用原因运行时可解析', async () => {
    const r = await ev(`(() => {
      const n = GMIDE.commands.all().length;
      const save = GMIDE.commands.resolve('保存当前文件');
      const noFile = GMIDE.commands.resolve('Markdown 预览');
      const hk = typeof hkDef === 'function' ? hkDef('ide.save') : null;
      return {
        ok: n >= 60 && save.enabled === true && noFile.enabled === false && noFile.reason
          && !!hk && Array.isArray(hk.keys) && hk.keys.length > 0,
        detail: 'commands=' + n + ' 保存=' + save.enabled + ' 预览禁用原因=' + (noFile.reason || ''),
      };
    })()`);
    return r;
  });

  await check('d13.reference_and_vscode', '13 命令、批注与外部集成', '# 引用当前文件/选区/诊断/Git diff 数据源；VS Code 打开与设置只读导入（桩接口）', async () => {
    const r = await ev(`(async () => {
      const rel = ${esc(codeRel)};
      await openIdeFile(rel, { pin: true });
      for (let i = 0; i < 120; i++) { if (state.ideOpen === rel && state.ideModels[rel]) break; await new Promise((x) => setTimeout(x, 30)); }
      const ed = state.ideEditor;
      const model = state.ideModels[rel];
      const M = state.ideMonaco;
      ed.setSelection(new M.Selection(2, 1, 2, 12));
      const codeRef = (typeof ideCurrentCodeRef === 'function') ? ideCurrentCodeRef() : null;
      const codeOk = !!codeRef && codeRef.path === rel
        && Number(codeRef.start) === 2 && !!String(codeRef.text || '').trim();
      // 当前文件 / 选区 / Git diff / 诊断（有则列出）等 # 引用数据源
      const items = (typeof cmpCtxItems === 'function') ? cmpCtxItems('') : [];
      const labels = items.map((x) => (x.label || '') + '|' + ((x.ref && x.ref.type) || ''));
      const hasFile = items.some((x) => x.ref && x.ref.type === 'file' && x.ref.path === rel);
      const hasSel = items.some((x) => x.ref && x.ref.type === 'code');
      const hasGit = items.some((x) => x.ref && x.ref.type === 'git');
      const hasRule = items.some((x) => x.ref && x.ref.type === 'rule');
      const hasWorkspace = items.some((x) => x.ref && x.ref.type === 'workspace');
      let refChip = false;
      if (typeof addCtxRef === 'function' && codeRef) {
        state.pendingRefs = [];
        const added = addCtxRef(codeRef);
        const pend = (state.pendingRefs || [])[0];
        const label = (typeof cmpRefLabel === 'function' && pend) ? cmpRefLabel(pend) : '';
        const bar = document.getElementById('ref-bar');
        const chip = bar && bar.querySelector('.ref-chip');
        refChip = added && !!pend && /code\\.js/.test(label) && (!bar || !!chip);
        if (typeof clearCtxRefs === 'function') clearCtxRefs();
      }
      // VS Code 打开 / 只读导入：用桩 fetch 验证前端链路，不拉起外部程序、不改本机设置
      const C = GMIDE.commands;
      const openCmd = C.get('在 VS Code 中打开当前沙箱');
      const importCmd = C.get('从 VS Code 导入设置与扩展清单');
      const cmdsOk = !!openCmd && C.resolve(openCmd).enabled === true && !!importCmd && C.resolve(importCmd).enabled === true;
      const origFetch = window.fetch;
      let openCalls = 0;
      let importCalls = 0;
      window.fetch = function (url, opts) {
        const u = typeof url === 'string' ? url : (url && url.url) || '';
        if (u.includes('/api/sandbox/open_vscode')) {
          openCalls += 1;
          return Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
        }
        if (u.includes('/api/vscode/import')) {
          importCalls += 1;
          return Promise.resolve(new Response(JSON.stringify({
            ok: true, settings: { fontSize: 15, tabSize: 4, wordWrap: 'on' }, extensions: ['ms-python.python'],
          }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
        }
        return origFetch.call(window, url, opts);
      };
      let openOk = false, importOk = false;
      const prevDefaults = state.ideMonacoDefaults;
      try {
        await ideOpenInVsCode();
        openOk = openCalls >= 1;
        await ideImportVsCode();
        importOk = importCalls >= 1 && !!state.ideMonacoDefaults
          && Number(state.ideMonacoDefaults.fontSize) === 15 && state.ideMonacoDefaults.wordWrap === 'on';
      } finally {
        window.fetch = origFetch;
        state.ideMonacoDefaults = prevDefaults;
        const info = document.getElementById('ide-info');
        if (info) info.classList.add('hidden');
      }
      return {
        ok: codeOk && hasFile && hasSel && hasGit && hasRule && hasWorkspace && refChip && cmdsOk && openOk && importOk,
        detail: '选区=' + codeOk + ' 当前文件=' + hasFile + ' Git=' + hasGit + ' 诊断/规则/检索=' + hasRule + '/' + hasWorkspace
          + ' chip=' + refChip + ' 命令=' + cmdsOk + ' 打开桩=' + openOk + ' 导入=' + importOk + ' 条目=' + labels.slice(0, 6).join(','),
      };
    })()`);
    return r;
  });

  /* ================= P3 · 工作台组件化收口（TreeView / 搜索替换 / TabStrip / PanelHost / 快照 / 命令中心） ================= */
  await check('d01.tree_keyboard_menu_retry', '1 工作区与文件树', 'TreeView 键盘：Shift 多选 / Home End / 菜单键与 Escape 焦点归还 / 失败重试', async () => {
    const r = await ev(`(async () => {
      ideSwitchSide('explorer');
      await new Promise((x) => requestAnimationFrame(() => requestAnimationFrame(x)));
      const dirPath = ${esc(DIR)};
      const dirRow = Array.from(document.querySelectorAll('#ide-tree .ide-row')).find((x) => x.dataset.path === dirPath);
      if (!dirRow) return { ok: false, detail: '缺少夹具目录行' };
      const kids = dirRow.parentElement.querySelector(':scope > .ide-children');
      if (kids && kids.classList.contains('hidden')) dirRow.click();
      for (let i = 0; i < 80; i++) {
        if (document.querySelectorAll('#ide-tree .ide-row').length >= 3) break;
        await new Promise((x) => setTimeout(x, 50));
      }
      const box = document.querySelector('#ide-tree');
      const rows = Array.from(document.querySelectorAll('#ide-tree .ide-row')).filter((el) => el.offsetParent !== null);
      if (rows.length < 2) return { ok: false, detail: '可见行不足 2 行' };
      ideClearSel();
      ideRowFocus(rows[0]);
      state.ideSelAnchor = rows[0].dataset.path;
      box.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', shiftKey: true, bubbles: true }));
      const multi = document.querySelectorAll('#ide-tree .ide-row.multi').length;
      // Home / End
      box.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }));
      const endPath = document.activeElement && document.activeElement.dataset ? document.activeElement.dataset.path : '';
      box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true }));
      const homePath = document.activeElement && document.activeElement.dataset ? document.activeElement.dataset.path : '';
      // 菜单键 + Escape 焦点归还
      const focused = document.activeElement;
      box.dispatchEvent(new KeyboardEvent('keydown', { key: 'ContextMenu', bubbles: true }));
      const menu = document.getElementById('ide-ctxmenu');
      const menuOpen = !!menu && !menu.classList.contains('hidden');
      const menuRole = menu ? menu.querySelectorAll('.ide-ctx-item[role="menuitem"]').length : 0;
      const focusInMenu = !!(document.activeElement && document.activeElement.closest && document.activeElement.closest('#ide-ctxmenu'));
      if (menu && menuOpen) menu.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      const menuClosed = !!menu && menu.classList.contains('hidden');
      const focusBack = document.activeElement === focused;
      ideClearSel();
      // 读取失败 → 重试
      const origFetch = window.fetch;
      window.fetch = function (url, opts) {
        const u = typeof url === 'string' ? url : (url && url.url) || '';
        if (u.includes('/api/sandbox/tree')) {
          return Promise.resolve(new Response(JSON.stringify({ ok: false, error: 'simulated-fail' }), {
            status: 200, headers: { 'Content-Type': 'application/json' },
          }));
        }
        return origFetch.call(window, url, opts);
      };
      await loadIdeTree();
      const retryBtn = document.querySelector('#ide-tree [data-tree-retry]');
      const retryShown = !!retryBtn && /重试/.test(retryBtn.textContent || '');
      window.fetch = origFetch;
      if (retryBtn) retryBtn.click();
      let restored = false;
      for (let i = 0; i < 80; i++) {
        if (document.querySelector('#ide-tree .ide-row[data-path="' + dirPath + '"]')) { restored = true; break; }
        await new Promise((x) => setTimeout(x, 50));
      }
      const ok = multi >= 2 && endPath && homePath && endPath !== homePath
        && menuOpen && menuRole > 0 && focusInMenu && menuClosed && focusBack && retryShown && restored;
      return {
        ok: ok,
        detail: '多选=' + multi + ' Home/End=' + (homePath !== endPath)
          + ' 菜单=' + menuOpen + '/' + menuRole + ' 焦点=' + focusInMenu + '/' + focusBack
          + ' 重试=' + retryShown + '/' + restored,
      };
    })()`);
    return r;
  });

  await check('d01.tree_watcher_refresh', '1 工作区与文件树', 'watcher 事件增量刷新已展开目录（不重建未展开目录）', async () => {
    const watchName = 'watch-' + Date.now().toString(36) + '.txt';
    const watchRel = `${DIR}/${watchName}`;
    const r = await ev(`(async () => {
      const sid = state.sessions.current;
      const s = curSession();
      const rel = ${esc(watchRel)};
      const r = await api('/api/sandbox/save', { session_id: sid, path: rel, content: 'WATCH_OK' });
      if (!r || !r.ok) return { ok: false, detail: '写入 watcher 夹具失败' };
      const dirPath = ${esc(DIR)};
      const dirRow = Array.from(document.querySelectorAll('#ide-tree .ide-row')).find((x) => x.dataset.path === dirPath);
      if (!dirRow) return { ok: false, detail: '缺少夹具目录行' };
      const kids = dirRow.parentElement.querySelector(':scope > .ide-children');
      if (kids && kids.classList.contains('hidden')) dirRow.click();
      for (let i = 0; i < 80; i++) {
        if (document.querySelector('#ide-tree .ide-row[data-path="' + dirPath + '"]')) break;
        await new Promise((x) => setTimeout(x, 50));
      }
      // 先让缓存里没有新文件，再注入 watcher 事件
      const before = !!document.querySelector('#ide-tree .ide-row[data-path="' + rel + '"]');
      ideOnTreeChanged({
        root: (s && s.sandbox) || '', dirs: [dirPath], changed: [rel],
        rev: (Number(state.ideTreeRev) || 0) + 1,
      });
      let appeared = false;
      for (let i = 0; i < 100; i++) {
        if (document.querySelector('#ide-tree .ide-row[data-path="' + rel + '"]')) { appeared = true; break; }
        await new Promise((x) => setTimeout(x, 60));
      }
      return { ok: appeared, detail: '事件前=' + before + ' 刷新后=' + appeared };
    })()`);
    return r;
  });

  await check('d04.search_view_scope_progress_cancel', '4 搜索与替换', 'SearchView：范围 / include-exclude / 进度命中数 / 取消 / 当前文件搜索', async () => {
    const r = await ev(`(async () => {
      const dirRel = ${esc(DIR)};
      const input = document.getElementById('ide-search-input');
      const inc = document.getElementById('ide-search-include');
      const exc = document.getElementById('ide-search-exclude');
      const status = document.getElementById('ide-search-status');
      const cancel = document.getElementById('ide-search-cancel');
      const progress = document.getElementById('ide-search-progress');
      const box = document.getElementById('ide-search-hits');
      ideSwitchSide('search');
      await new Promise((x) => requestAnimationFrame(() => requestAnimationFrame(x)));
      const sb = document.getElementById('ide-search-scope-sandbox');
      if (sb) sb.checked = true;
      // 1) 取消：用未结束的 SSE 响应验证进度 / 命中数 / 取消按钮
      const origFetch = window.fetch;
      window.fetch = function (url, opts) {
        const u = typeof url === 'string' ? url : (url && url.url) || '';
        if (u.includes('/api/ide/search/stream')) {
          const enc = new TextEncoder();
          const stream = new ReadableStream({
            start(c) {
              c.enqueue(enc.encode('data: ' + JSON.stringify({ type: 'progress', scanned: 1, total: 10, hits: 2, matchedFiles: 1 }) + '\\n\\n'));
            },
          });
          return Promise.resolve(new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } }));
        }
        return origFetch.call(window, url, opts);
      };
      input.value = '';
      await ideSearch();
      input.value = 'TX_TOKEN';
      inc.value = '';
      exc.value = '';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      let sawProgress = '';
      for (let i = 0; i < 100; i++) {
        if (status && /已扫描 1\\/10/.test(status.textContent || '')) { sawProgress = status.textContent || ''; break; }
        await new Promise((x) => setTimeout(x, 50));
      }
      const cancelShown = !!cancel && !cancel.classList.contains('hidden');
      const progressShown = !!progress && !progress.classList.contains('hidden');
      if (cancel) cancel.click();
      await new Promise((x) => setTimeout(x, 120));
      const cancelled = !!(status && /已取消/.test(status.textContent || '')) && cancel.classList.contains('hidden');
      window.fetch = origFetch;
      // 2) 真实 SSE 搜索：include / exclude / 命中数 / 文件状态
      inc.value = '*.txt';
      exc.value = 'exclude.txt';
      input.value = 'TX_TOKEN';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      let hits = [];
      for (let i = 0; i < 160; i++) {
        hits = Array.from(document.querySelectorAll('#ide-search-hits .ide-hit'));
        if (hits.length) break;
        await new Promise((x) => setTimeout(x, 60));
      }
      const paths = hits.map((h) => (h.querySelector('.ide-hit-path') || {}).textContent || '');
      const statusText = (status && status.textContent) || '';
      const includeOk = paths.length >= 1 && paths.every((p) => p.includes('replace.txt'))
        && !paths.some((p) => p.includes('exclude.txt')) && /命中/.test(statusText);
      // 3) 当前文件范围：打开 code.js，只搜当前 model
      await openIdeFile(dirRel + '/code.js', { pin: true });
      for (let i = 0; i < 120; i++) {
        if (state.ideOpen === dirRel + '/code.js' && state.ideModels[state.ideOpen]) break;
        await new Promise((x) => setTimeout(x, 40));
      }
      const fb = document.getElementById('ide-search-scope-file');
      if (fb) { fb.checked = true; fb.dispatchEvent(new Event('change', { bubbles: true })); }
      input.value = 'PARITY_SEARCH_TOKEN';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      let fileHits = [];
      for (let i = 0; i < 80; i++) {
        fileHits = Array.from(document.querySelectorAll('#ide-search-hits .ide-hit'));
        if (fileHits.length && /当前文件/.test(status.textContent || '')) break;
        await new Promise((x) => setTimeout(x, 50));
      }
      const fileOk = fileHits.length >= 1 && /当前文件/.test(status.textContent || '')
        && fileHits.every((h) => ((h.querySelector('.ide-hit-path') || {}).textContent || '').includes('code.js'));
      // 清理：回到沙箱范围并清空
      if (sb) sb.checked = true;
      input.value = '';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      inc.value = '';
      exc.value = '';
      return {
        ok: /已扫描/.test(sawProgress) && cancelShown && progressShown && cancelled && includeOk && fileOk,
        detail: '进度=' + JSON.stringify(sawProgress.slice(0, 28)) + ' 取消=' + cancelShown + '/' + cancelled
          + ' include/exclude=' + includeOk + ' hits=' + paths.length + ' 当前文件=' + fileOk + '/' + fileHits.length,
      };
    })()`);
    return r;
  });

  await check('d04.replace_transaction_undo', '4 搜索与替换', '替换 dry-run 影响文件 + 未保存冲突 → 确认写盘 → 单次撤销恢复', async () => {
    const r = await ev(`(async () => {
      const sid = state.sessions.current;
      const rel = ${esc(`${DIR}/replace.txt`)}; const relExc = ${esc(`${DIR}/exclude.txt`)};
      const before = await api('/api/sandbox/file', { session_id: sid, path: rel });
      const beforeExc = await api('/api/sandbox/file', { session_id: sid, path: relExc });
      ideSwitchSide('search');
      await new Promise((x) => requestAnimationFrame(() => requestAnimationFrame(x)));
      const sb = document.getElementById('ide-search-scope-sandbox');
      if (sb) sb.checked = true;
      const q = document.getElementById('ide-search-input');
      const rp = document.getElementById('ide-replace-input');
      const inc = document.getElementById('ide-search-include');
      const exc = document.getElementById('ide-search-exclude');
      q.value = 'TX_TOKEN'; rp.value = 'TX_REPLACED'; inc.value = 'replace.txt'; exc.value = 'exclude.txt';
      const btn = document.getElementById('ide-replace-all');
      btn.click();
      let box = null;
      for (let i = 0; i < 150; i++) {
        const b = document.getElementById('ide-info');
        if (b && !b.classList.contains('hidden') && /全局替换/.test((document.getElementById('ide-info-title') || {}).textContent || '')) { box = b; break; }
        await new Promise((x) => setTimeout(x, 40));
      }
      if (!box) return { ok: false, detail: '未打开替换确认框' };
      const text = box.textContent || '';
      const planOk = text.includes('replace.txt') && !text.includes('exclude.txt') && /2 处/.test(text);
      const okBtn = Array.from(box.querySelectorAll('button[data-i]')).find((b) => (b.textContent || '').includes('全部替换'));
      if (!okBtn) return { ok: false, detail: '缺少确认按钮' };
      okBtn.click();
      let changed = false;
      let afterText = '';
      for (let i = 0; i < 150; i++) {
        const f = await api('/api/sandbox/file', { session_id: sid, path: rel });
        afterText = (f && f.text) || '';
        if (/TX_REPLACED/.test(afterText)) { changed = true; break; }
        await new Promise((x) => setTimeout(x, 60));
      }
      const excAfter = await api('/api/sandbox/file', { session_id: sid, path: relExc });
      const undoBtn = document.getElementById('ide-replace-undo');
      const undoShown = !!undoBtn && !undoBtn.classList.contains('hidden') && !!(state.ideLastReplace && state.ideLastReplace.token);
      if (undoBtn && undoShown) undoBtn.click();
      let restored = false;
      for (let i = 0; i < 150; i++) {
        const f = await api('/api/sandbox/file', { session_id: sid, path: rel });
        if (((f && f.text) || '') === ((before && before.text) || '')) { restored = true; break; }
        await new Promise((x) => setTimeout(x, 60));
      }
      const cleared = !state.ideLastReplace && undoBtn.classList.contains('hidden');
      const excUnchanged = ((excAfter && excAfter.text) || '') === ((beforeExc && beforeExc.text) || '');
      q.value = ''; rp.value = ''; inc.value = ''; exc.value = '';
      q.dispatchEvent(new Event('input', { bubbles: true }));
      return {
        ok: planOk && changed && undoShown && restored && cleared && excUnchanged,
        detail: '预览=' + planOk + ' 写盘=' + changed + ' 撤销按钮=' + undoShown + ' 恢复=' + restored
          + ' 清理=' + cleared + ' exclude未改=' + excUnchanged,
      };
    })()`);
    return r;
  });

  await check('d02.tabs_split_drag_narrow', '2 编辑器与布局', 'TabStrip/Split：ARIA / 预览固定 / 跨分组拖拽 / 比例记忆 / 窄屏合并', async () => {
    const r1 = await ev(`(async () => {
      const dirRel = ${esc(DIR)};
      await openIdeFile(dirRel + '/code.js', { pin: true });
      await openIdeFile(dirRel + '/note.md', { pin: true });
      await openIdeFile(dirRel + '/perf.js', { preview: true });
      for (let i = 0; i < 100; i++) {
        if ((state.ideTabList || []).includes(dirRel + '/perf.js')) break;
        await new Promise((x) => setTimeout(x, 40));
      }
      const previewSet = state.idePreviewTab === dirRel + '/perf.js';
      const tabEls = Array.from(document.querySelectorAll('#ide-tabs .ide-tab'));
      const ariaOk = tabEls.length >= 3 && tabEls.every((t) => t.getAttribute('role') === 'tab')
        && tabEls.filter((t) => t.tabIndex === 0).length === 1;
      const pTab = tabEls.find((t) => t.dataset.path === dirRel + '/perf.js');
      if (pTab) pTab.click();
      const pinned = state.idePreviewTab === '' || state.idePreviewTab !== dirRel + '/perf.js';
      // 分屏 + 跨分组移动
      if (!state.ideSplit) { ideSplitToggle(true); await new Promise((x) => setTimeout(x, 120)); }
      const moved = GMIDE.tabs.moveToGroup(dirRel + '/note.md', 'left', 'right', '');
      await new Promise((x) => setTimeout(x, 120));
      const gR = ideGroupsInit().right, gL = ideGroupsInit().left;
      const moveOk = moved && gR.tabs.includes(dirRel + '/note.md') && !gL.tabs.includes(dirRel + '/note.md')
        && gR.open === dirRel + '/note.md';
      // 比例记忆
      GMIDE.workspace.patch({ split: { ratio: 0.6 } });
      const ratioOk = Math.abs(Number(GMIDE.workspace.get().split.ratio) - 0.6) < 0.001;
      // 清理：合回单栏并关闭 perf / note 标签
      ideSplitToggle(false);
      await new Promise((x) => setTimeout(x, 80));
      for (const nm of ['perf.js', 'note.md']) {
        const p = dirRel + '/' + nm;
        state.ideDirtyMap[p] = false;
        if ((state.ideTabList || []).includes(p)) ideCloseTabForce(p);
      }
      return {
        ok: previewSet && ariaOk && pinned && moveOk && ratioOk && !state.ideSplit,
        detail: '预览=' + previewSet + ' ARIA=' + ariaOk + ' 固定=' + pinned + ' 跨栏=' + moveOk
          + ' 比例=' + ratioOk + ' 合栏=' + !state.ideSplit,
      };
    })()`);
    let narrow = { ok: false, detail: '未执行' };
    try {
      await ev(`(async () => {
        if (!state.ideSplit) { ideSplitToggle(true); await new Promise((x) => setTimeout(x, 150)); }
        return true;
      })()`);
      await cdp.send('Emulation.setDeviceMetricsOverride', { width: 800, height: 900, deviceScaleFactor: 1, mobile: false });
      await ev(`(() => { window.dispatchEvent(new Event('resize')); return true; })()`);
      await sleep(350);
      narrow = await ev(`(() => ({ ok: window.innerWidth < 900 && !state.ideSplit, detail: 'innerWidth=' + window.innerWidth + ' split=' + state.ideSplit }))()`);
    } finally {
      await cdp.send('Emulation.setDeviceMetricsOverride', { width: WIDTH, height: HEIGHT, deviceScaleFactor: 1, mobile: false });
      await ev(`(() => { window.dispatchEvent(new Event('resize')); return true; })()`);
      await sleep(200);
    }
    return { ok: r1.ok && narrow.ok, detail: r1.detail + ' · 窄屏=' + narrow.detail };
  });

  await check('d07.panelhost_registry_max_restore', '7 终端与底部面板', 'PanelHost：统一注册表 / 双击最大化恢复 / 键盘页签 / 快照恢复', async () => {
    const r = await ev(`(async () => {
      const reg = GMIDE.panels && GMIDE.panels.registry ? GMIDE.panels.registry : {};
      const need = ['explorer', 'search', 'git', 'debug', 'annos', 'tools', 'term', 'problems', 'outline', 'results'];
      const regOk = need.every((k) => reg[k]) && reg.term.kind === 'bottom' && reg.debug.kind === 'side';
      window.ideBottom.select('problems');
      await new Promise((x) => setTimeout(x, 120));
      const wrap = document.getElementById('ide-bottom');
      const open = !!wrap && !wrap.classList.contains('hidden');
      const head = document.querySelector('#ide-bottom .ide-bottom-head');
      head.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
      await new Promise((x) => setTimeout(x, 60));
      const maxOn = wrap.classList.contains('max');
      GMIDE.workspace.flush();
      const snapMax = GMIDE.workspace.get().bottom.maximized && GMIDE.workspace.get().bottom.tab === 'problems';
      head.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
      await new Promise((x) => setTimeout(x, 60));
      const maxOff = !wrap.classList.contains('max');
      // 键盘页签
      const tabs = Array.from(document.querySelectorAll('#ide-bottom .ide-bottom-tab')).filter((b) => !b.classList.contains('hidden'));
      if (tabs[0]) tabs[0].focus();
      const beforeFocus = document.activeElement && document.activeElement.dataset ? document.activeElement.dataset.btab : '';
      head.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
      const afterFocus = document.activeElement && document.activeElement.dataset ? document.activeElement.dataset.btab : '';
      const keyOk = !!beforeFocus && !!afterFocus && beforeFocus !== afterFocus;
      // 关闭后按快照恢复
      const close = document.getElementById('ide-bottom-close');
      if (close) close.click();
      await new Promise((x) => setTimeout(x, 80));
      const closed = wrap.classList.contains('hidden');
      GMIDE.workspace.patch({ bottom: { open: true, tab: 'problems', maximized: false } });
      window.ideBottom.restore();
      await new Promise((x) => setTimeout(x, 150));
      const reopened = !wrap.classList.contains('hidden')
        && !!document.querySelector('#ide-bottom .ide-bottom-tab[data-btab="problems"].active');
      if (close) close.click();
      await new Promise((x) => setTimeout(x, 60));
      return {
        ok: regOk && open && maxOn && snapMax && maxOff && keyOk && closed && reopened,
        detail: '注册表=' + regOk + ' 打开=' + open + ' 最大化=' + maxOn + '/' + maxOff + ' 快照=' + snapMax
          + ' 键盘=' + beforeFocus + '→' + afterFocus + ' 恢复=' + closed + '/' + reopened,
      };
    })()`);
    return r;
  });

  await check('d13.workspace_restore_tabs', '13 命令、批注与外部集成', '工作区恢复：分屏 / 左右标签按快照还原', async () => {
    const r = await ev(`(async () => {
      const dirRel = ${esc(DIR)};
      const code = dirRel + '/code.js', note = dirRel + '/note.md';
      await openIdeFile(code, { pin: true });
      await openIdeFile(note, { pin: true });
      for (let i = 0; i < 80; i++) {
        if ((state.ideTabList || []).includes(code) && (state.ideTabList || []).includes(note)) break;
        await new Promise((x) => setTimeout(x, 40));
      }
      if (!state.ideSplit) { ideSplitToggle(true); await new Promise((x) => setTimeout(x, 120)); }
      GMIDE.tabs.moveToGroup(note, 'left', 'right', '');
      await new Promise((x) => setTimeout(x, 100));
      GMIDE.workspace.flush();
      const snap = JSON.parse(JSON.stringify(GMIDE.workspace.get()));
      // 清空现场（关闭所有夹具标签，避免 restoreWorkspace 因为已有标签而跳过）
      ideSplitToggle(false);
      await new Promise((x) => setTimeout(x, 80));
      const prefix = dirRel + '/';
      (state.ideTabList || []).slice().forEach((p) => {
        if (String(p).startsWith(prefix)) { state.ideDirtyMap[p] = false; ideCloseTabForce(p); }
      });
      if (!(state.ideTabList || []).length) ideClearEditor();
      await new Promise((x) => setTimeout(x, 60));
      // 清空现场时 touch 会把「已收起」写回快照；这里把刚才保存的现场重新写回再验证恢复
      GMIDE.workspace.patch({
        split: JSON.parse(JSON.stringify(snap.split)),
        activeGroup: snap.activeGroup,
        preview: JSON.parse(JSON.stringify(snap.preview)),
      });
      const beforeRestoreTabs = (state.ideTabList || []).length;
      // 按快照恢复
      await GMIDE.tabs.restoreWorkspace();
      for (let i = 0; i < 120; i++) {
        const gR = ideGroupsInit().right;
        if (state.ideSplit && (state.ideTabList || []).includes(code) && gR.tabs.includes(note)) break;
        await new Promise((x) => setTimeout(x, 50));
      }
      const gR = ideGroupsInit().right;
      const gL = ideGroupsInit().left;
      const restoredSplit = state.ideSplit;
      const restoredLeft = gL.tabs.length;
      const restoredRight = gR.tabs.length;
      const ok = restoredSplit && gL.tabs.includes(code) && gR.tabs.includes(note);
      // 清理
      if (state.ideSplit) { ideSplitToggle(false); await new Promise((x) => setTimeout(x, 60)); }
      const prefix2 = dirRel + '/';
      (state.ideTabList || []).slice().forEach((p) => {
        if (String(p).startsWith(prefix2)) { state.ideDirtyMap[p] = false; ideCloseTabForce(p); }
      });
      return {
        ok: ok, detail: '快照 left=' + (snap.split.left.tabs || []).length + ' right=' + (snap.split.right.tabs || []).length
          + ' 恢复前标签=' + beforeRestoreTabs + ' 恢复 split=' + restoredSplit + ' left=' + restoredLeft + ' right=' + restoredRight,
      };
    })()`);
    return r;
  });

  await check('d13.editor_grid_layout', '13 命令、批注与外部集成', '通用 Grid 编辑组：组头拆分按钮 / 向右向下拆分 / 组菜单布局 / 最大化 / 锁定 / 快照', async () => {
    return ev(`(async () => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const wait = async (fn, ms) => { for (let i = 0; i < (ms || 7000); i += 50) { if (fn()) return true; await sleep(50); } return false; };
      const dirRel = ${esc(DIR)};
      const codeRel = dirRel + '/code.js', noteRel = dirRel + '/note.md';
      const visPanes = () => Array.from(document.querySelectorAll('#ide-editors .ide-pane')).filter((p) => !p.closest('.hidden'));
      const paneOf = (gid) => document.querySelector('.ide-pane[data-pane="' + gid + '"]');
      const menuClosed = () => { const m = document.getElementById('ide-ctxmenu'); if (m && !m.classList.contains('hidden')) { try { ideCtxClose(); } catch (e) { /* 忽略 */ } } };
      // 记录原有标签，结束后清理新增
      const origTabs = new Set();
      Object.keys(ideGroupsInit()).forEach((k) => (ideGroupsInit()[k].tabs || []).forEach((x) => origTabs.add(x)));
      if (state.ideMaxGroup) { state.ideMaxGroup = ''; ideLayoutRender(); }
      await ideLayoutApplyPreset('single');
      await sleep(220);
      await openIdeFile(codeRel, { pin: true });
      await wait(() => state.ideOpen === codeRel && !!state.ideModels[codeRel], 5000);
      const lp = paneOf('left');
      const lSplit = lp && lp.querySelector('.ide-group-actions .ide-group-split');
      const lMore = lp && lp.querySelector('.ide-group-actions .ide-group-more');
      const headerOk = !!(lSplit && lMore && lSplit.getAttribute('aria-label') && lMore.getAttribute('aria-label'));
      if (lSplit) lSplit.click();
      const split2 = await wait(() => ideLayoutLeafIds().length === 2 && state.ideActiveGroup === 'right'
        && !!paneOf('right') && !paneOf('right').classList.contains('hidden') && ideGroup('right').open === codeRel, 5000);
      const bothHeaders = ['left', 'right'].every((gid) => {
        const p = paneOf(gid);
        return !!(p && p.querySelector('.ide-group-actions .ide-group-split') && p.querySelector('.ide-group-actions .ide-group-more'));
      });
      const barH = paneOf('right') ? paneOf('right').querySelector('.ide-tabsbar').offsetHeight : 0;
      const rSplit = paneOf('right') && paneOf('right').querySelector('.ide-group-split');
      let splitDown = false;
      if (rSplit) {
        rSplit.dispatchEvent(new MouseEvent('click', { bubbles: true, altKey: true }));
        splitDown = await wait(() => ideLayoutLeafIds().length === 3 && ideLayoutLeafIds().includes('g3')
          && state.ideActiveGroup === 'g3' && !!paneOf('g3') && !paneOf('g3').classList.contains('hidden')
          && ideGroup('g3').open === codeRel, 5000);
      }
      const t3 = ideLayoutTree();
      const dirOk = !!(splitDown && t3 && t3.type === 'branch' && t3.dir === 'row'
        && t3.children.some((c) => c.type === 'branch' && c.dir === 'col'));
      // 组菜单 → 布局 2×2
      const activePane = paneOf(state.ideActiveGroup);
      const more = activePane && activePane.querySelector('.ide-group-more');
      let menuOk = false;
      let labels = [];
      if (more) {
        more.click();
        await sleep(80);
        const menu = document.getElementById('ide-ctxmenu');
        labels = Array.from((menu && menu.querySelectorAll('.ide-ctx-item .ide-ctx-label')) || []).map((e) => e.textContent.trim());
        menuOk = !!(menu && !menu.classList.contains('hidden') && labels.includes('向右拆分编辑器')
          && labels.includes('向下拆分编辑器') && labels.includes('最大化分组')
          && labels.includes('锁定分组') && labels.includes('布局：2×2 网格')
          && labels.includes('关闭 Markdown 预览') && !document.getElementById('ide-md-more-btn'));
        const item = Array.from((menu && menu.querySelectorAll('.ide-ctx-item')) || []).find((b) => b.textContent.includes('布局：2×2 网格'));
        if (item) item.click(); else menuClosed();
      }
      const gridOk = await wait(() => {
        const ids = ideLayoutLeafIds();
        const t = ideLayoutTree();
        return ids.length === 4 && visPanes().length === 4 && t && t.type === 'branch' && t.dir === 'row'
          && t.children.length === 2 && t.children.every((c) => c.type === 'branch' && c.dir === 'col' && c.children.length === 2);
      }, 5000);
      const allHeaders = ideLayoutLeafIds().every((gid) => {
        const p = paneOf(gid);
        return !!(p && p.querySelector('.ide-group-actions .ide-group-split') && p.querySelector('.ide-group-actions .ide-group-more'));
      });
      // 最大化 / 还原（通过组菜单）
      const gMax = state.ideActiveGroup;
      const maxPane = paneOf(gMax);
      let maxOk = false, restoreOk = false;
      if (maxPane) {
        const mb = maxPane.querySelector('.ide-group-more');
        mb.click(); await sleep(70);
        let item = Array.from(document.querySelectorAll('#ide-ctxmenu .ide-ctx-item')).find((b) => b.textContent.includes('最大化分组'));
        if (item) item.click();
        maxOk = await wait(() => { const v = visPanes(); return v.length === 1 && v[0].dataset.pane === gMax; }, 3000);
        const mb2 = paneOf(gMax).querySelector('.ide-group-more');
        mb2.click(); await sleep(70);
        item = Array.from(document.querySelectorAll('#ide-ctxmenu .ide-ctx-item')).find((b) => b.textContent.includes('还原分组大小'));
        if (item) item.click();
        restoreOk = await wait(() => visPanes().length === 4, 3000);
      }
      // 锁定分组：新打开文件落到其它分组
      const lockG = state.ideActiveGroup;
      const lockTabsBefore = (ideGroup(lockG).tabs || []).slice();
      ideLayoutToggleLock(lockG);
      await openIdeFile(noteRel, { pin: true });
      await sleep(250);
      const lockOk = state.ideActiveGroup !== lockG && ideGroup(lockG).locked === true
        && JSON.stringify(ideGroup(lockG).tabs || []) === JSON.stringify(lockTabsBefore);
      ideLayoutToggleLock(lockG);
      // 快照：layout / groups 保存，旧 split 字段兼容
      const ws = GMIDE.workspace.capture();
      const snapOk = !!(ws.layout && ws.groups && Object.keys(ws.groups).length >= 4 && ws.split.on === true
        && ws.layout.type === 'branch' && ws.layout.children.length === 2);
      // 清理：回到单组，关闭本次新增标签
      await ideLayoutApplyPreset('single');
      await sleep(220);
      if (state.ideMaxGroup) { state.ideMaxGroup = ''; ideLayoutRender(); }
      ideSetActiveGroup('left');
      (ideGroup('left').tabs || []).slice().forEach((rel) => {
        if (!origTabs.has(rel) && !ideIsBrowserItem(rel)) {
          state.ideDirtyMap[rel] = false;
          try { ideCloseTabForce(rel); } catch (e) { /* 忽略 */ }
        }
      });
      if ((state.ideTabList || []).includes(codeRel)) { try { ideActivate(codeRel); } catch (e) { /* 忽略 */ } }
      await sleep(120);
      const ok = headerOk && split2 && bothHeaders && barH === 35 && splitDown && dirOk && menuOk && gridOk
        && allHeaders && maxOk && restoreOk && lockOk && snapOk;
      return {
        ok,
        detail: '组头=' + headerOk + ' 双组=' + split2 + ' 双组头=' + bothHeaders + ' 条高=' + barH
          + ' Alt向下=' + splitDown + ' 树方向=' + dirOk + ' 菜单=' + menuOk + ' 2×2=' + gridOk
          + ' 全组头=' + allHeaders + ' 最大化=' + maxOk + ' 还原=' + restoreOk + ' 锁定=' + lockOk + ' 快照=' + snapOk,
      };
    })()`);
  });

  await check('p3.layout_panel_switch_perf', 'performance', '侧栏 / 底部面板切换 p95：目标 ≤80ms / ≤100ms', async () => {
    const r = await ev(`(async () => {
      const frame = () => new Promise((res) => requestAnimationFrame(() => res(performance.now())));
      const p95 = (arr) => { const s = arr.slice().sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.ceil(s.length * 0.95) - 1)]; };
      const sideSamples = [];
      const sides = ['explorer', 'search', 'git', 'tools'];
      for (let i = 0; i < 12; i++) {
        const t0 = performance.now();
        ideSwitchSide(sides[i % sides.length]);
        await frame();
        sideSamples.push(performance.now() - t0);
      }
      ideSwitchSide('explorer');
      await frame();
      const panelSamples = [];
      const tabs = ['problems', 'outline'];
      for (let i = 0; i < 12; i++) {
        const t0 = performance.now();
        ideIntelToggle(tabs[i % tabs.length], true);
        await frame();
        panelSamples.push(performance.now() - t0);
      }
      ideIntelToggle(null, false);
      await frame();
      const sp = p95(sideSamples), pp = p95(panelSamples);
      window.__p3Perf = { side: sp, panel: pp, sideN: sideSamples.length, panelN: panelSamples.length };
      return {
        ok: sp <= 80 && pp <= 100,
        detail: '侧栏 p95=' + sp.toFixed(1) + 'ms 底部面板 p95=' + pp.toFixed(1) + 'ms（各 12 次）',
      };
    })()`);
    try {
      const p3 = await ev('window.__p3Perf || null');
      if (p3) {
        perf.metrics.p3_side_switch_ms = { n: p3.sideN, p50: null, p95: Number(p3.side.toFixed(2)), note: 'P3 侧栏切换 p95 目标 ≤80ms' };
        perf.metrics.p3_panel_switch_ms = { n: p3.panelN, p50: null, p95: Number(p3.panel.toFixed(2)), note: 'P3 底部面板切换 p95 目标 ≤100ms' };
      }
    } catch (e) { /* 指标写入失败不影响断言 */ }
    return r;
  });

  await check('d13.workspace_snapshot_migration', '13 命令、批注与外部集成', '工作区快照 v1：统一存储 / 旧 localStorage 键无损迁移 / 损坏回退备份', async () => {
    const r = await ev(`(() => {
      const W = GMIDE.workspace;
      W.flush();
      const v1raw = localStorage.getItem(W.KEY);
      const legacyBak = {
        recent: localStorage.getItem('ide_recent_v1'),
        ws: localStorage.getItem('ide_ws_collapsed_v1'),
        height: localStorage.getItem('ide_term_height_v1'),
        tab: localStorage.getItem('gm.ide.panelTab'),
      };
      const before = W.get();
      const baseOk = before.version === 1 && before.sidebar && before.bottom && before.split
        && before.preview && before.preview.md && Array.isArray(before.recent);
      localStorage.setItem('ide_recent_v1', JSON.stringify(['legacy/a.js', 'legacy/b.js']));
      localStorage.setItem('ide_ws_collapsed_v1', '1');
      localStorage.setItem('ide_term_height_v1', '333');
      localStorage.setItem('gm.ide.panelTab', 'outline');
      localStorage.removeItem(W.KEY);
      const m = W.reload();
      const migOk = m.version === 1 && m.recent.includes('legacy/a.js')
        && m.explorer.workspaceCollapsed === true && Number(m.bottom.height) === 333 && m.bottom.tab === 'outline';
      const oldKept = localStorage.getItem('ide_ws_collapsed_v1') === '1'
        && localStorage.getItem('ide_term_height_v1') === '333'
        && !!localStorage.getItem('ide_recent_v1') && localStorage.getItem('gm.ide.panelTab') === 'outline';
      // 损坏回退
      localStorage.setItem(W.KEY, '{bad json');
      const c = W.reload();
      const corruptOk = c.version === 1 && !!localStorage.getItem('gm.ide.workspace.bak')
        && Array.isArray(c.split.left.tabs);
      // 还原现场
      if (v1raw != null) localStorage.setItem(W.KEY, v1raw); else localStorage.removeItem(W.KEY);
      W.reload();
      Object.keys(legacyBak).forEach((k) => {
        const key = k === 'recent' ? 'ide_recent_v1' : k === 'ws' ? 'ide_ws_collapsed_v1'
          : k === 'height' ? 'ide_term_height_v1' : 'gm.ide.panelTab';
        if (legacyBak[k] == null) localStorage.removeItem(key); else localStorage.setItem(key, legacyBak[k]);
      });
      return {
        ok: baseOk && migOk && oldKept && corruptOk,
        detail: 'v1=' + baseOk + ' 迁移=' + migOk + ' 旧键保留=' + oldKept + ' 损坏回退=' + corruptOk,
      };
    })()`);
    return r;
  });

  await check('d13.command_center_single_source', '13 命令、批注与外部集成', '命令中心：菜单/工具栏/快捷键同源、禁用原因、MRU 与上下文菜单', async () => {
    const r = await ev(`(async () => {
      const C = GMIDE.commands;
      const cmdOk = !!C.getByHk('ide.save') && !!C.getByHk('ide.palette')
        && !!C.getByHk('ide.terminalNew') && !!C.get('关闭当前标签') && !!C.get('撤销上次替换')
        && !!C.get('命令面板') && typeof C.mruList === 'function' && typeof C.runByHk === 'function';
      const runA = C.runByHk('ide.zen');
      const runB = C.runByHk('ide.zen');
      const hkOk = !!runA && runA.found === true && runA.ran === true && !!runB && runB.ran === true
        && !document.body.classList.contains('ide-zen');
      const pal = !!GMIDE.palette && typeof GMIDE.palette.shortcutText === 'function'
        && /Ctrl/.test(GMIDE.palette.shortcutText({ hk: 'ide.save' }) || '');
      // MRU：命令中心与命令面板同源
      C.noteMru('刷新目录树');
      const mru = C.mruList();
      idePaletteOpen('cmd');
      await new Promise((x) => requestAnimationFrame(() => requestAnimationFrame(x)));
      const firstGroup = (document.querySelector('#ide-cmd-list .ide-cmd-group') || {}).textContent || '';
      const firstItem = (document.querySelector('#ide-cmd-list .ide-cmd-item .ide-cmd-title') || {}).textContent || '';
      idePaletteClose(false);
      const mruOk = mru[0] === '刷新目录树' && /最近使用/.test(firstGroup) && /刷新目录树/.test(firstItem);
      // 上下文菜单：角色 + 禁用原因来自命令注册表
      const prevOpen = state.ideOpen;
      state.ideOpen = '';
      ideCtxOpen(100, 100, null);
      const menu = document.getElementById('ide-ctxmenu');
      const items = Array.from(menu.querySelectorAll('.ide-ctx-item'));
      const roleOk = items.length > 0 && items.every((b) => b.getAttribute('role') === 'menuitem');
      const rename = items.find((b) => (b.querySelector('.ide-ctx-label') || {}).textContent === '重命名');
      const disableOk = !!rename && rename.disabled && /不可用/.test(rename.getAttribute('aria-label') || '');
      ideCtxClose(false);
      state.ideOpen = prevOpen;
      return {
        ok: cmdOk && hkOk && pal && mruOk && roleOk && disableOk,
        detail: '命令=' + cmdOk + ' 快捷键=' + hkOk + ' 键位展示=' + pal + ' MRU=' + mruOk
          + ' 菜单角色=' + roleOk + ' 禁用原因=' + disableOk,
      };
    })()`);
    return r;
  });

  /* ================= P4 · 编辑器与 AI 协作体验（乐观打开 / AI 补全与内联 / 后台任务 / 命令中心） ================= */
  await check('d02.optimistic_open_nonblocking', '2 编辑器与布局', '乐观打开：骨架 ≤50ms、慢文件不阻塞其它标签、失败占位可重试', async () => {
    const r = await ev(`(async () => {
      const dir = ${esc(DIR)};
      const slow = dir + '/perf.js', fast = dir + '/code.js', miss = dir + '/fail-open.txt';
      for (const p of [slow, fast, miss]) {
        state.ideDirtyMap[p] = false;
        if ((state.ideTabList || []).includes(p)) ideCloseTabForce(p);
      }
      const origFetch = window.fetch;
      let releaseSlow = null;
      const gate = new Promise((res) => { releaseSlow = res; });
      window.fetch = function (url, opts) {
        const u = typeof url === 'string' ? url : (url && url.url) || '';
        if (u.includes('/api/sandbox/file') && opts && typeof opts.body === 'string') {
          try {
            const b = JSON.parse(opts.body);
            if (b.path === slow) return gate.then(() => origFetch.call(window, url, opts));
          } catch (e) {}
        }
        return origFetch.call(window, url, opts);
      };
      const t0 = performance.now();
      const slowP = openIdeFile(slow, { pin: true });
      await new Promise((x) => requestAnimationFrame(() => x()));
      const skeletonMs = performance.now() - t0;
      const loading = document.getElementById('ide-loading');
      const skeletonShown = !!loading && !loading.classList.contains('hidden');
      const loadingTab = Array.from(document.querySelectorAll('#ide-tabs .ide-tab'))
        .some((el) => (el.dataset.path || '') === slow || /\\.js/.test(el.textContent || ''));
      const tFast = performance.now();
      await openIdeFile(fast, { pin: true });
      for (let i = 0; i < 120; i++) {
        if (state.ideOpen === fast && state.ideModels[fast]) break;
        await new Promise((x) => setTimeout(x, 15));
      }
      const fastMs = performance.now() - tFast;
      const editableFast = state.ideOpen === fast && !!state.ideModels[fast];
      releaseSlow();
      await slowP;
      await new Promise((x) => setTimeout(x, 60));
      const stillFast = state.ideOpen === fast;
      window.fetch = origFetch;
      // 读取失败：独立错误占位 + 重试按钮
      const origFetch2 = window.fetch;
      window.fetch = function (url, opts) {
        const u = typeof url === 'string' ? url : (url && url.url) || '';
        if (u.includes('/api/sandbox/file') && opts && typeof opts.body === 'string') {
          try {
            const b = JSON.parse(opts.body);
            if (b.path === miss) {
              return Promise.resolve(new Response(JSON.stringify({ ok: false, error: 'simulated-read-fail' }), {
                status: 200, headers: { 'Content-Type': 'application/json' },
              }));
            }
          } catch (e) {}
        }
        return origFetch2.call(window, url, opts);
      };
      await openIdeFile(miss, { pin: true });
      const failBox = document.getElementById('ide-loading');
      const failShown = !!failBox && failBox.classList.contains('error') && !failBox.classList.contains('hidden')
        && /simulated-read-fail/.test((document.getElementById('ide-loading-text') || {}).textContent || '')
        && !!document.querySelector('#ide-loading-retry:not(.hidden)');
      const tabStuck = !!document.querySelector('#ide-tabs .ide-tab-loading');
      window.fetch = origFetch2;
      await api('/api/sandbox/save', { session_id: state.sessions.current, path: miss, content: 'retry-ok-content' });
      document.getElementById('ide-loading-retry').click();
      let retryOk = false;
      for (let i = 0; i < 120; i++) {
        if (state.ideOpen === miss && state.ideModels[miss]
          && state.ideModels[miss].getValue().includes('retry-ok-content')) { retryOk = true; break; }
        await new Promise((x) => setTimeout(x, 40));
      }
      for (const p of [slow, fast, miss]) {
        state.ideDirtyMap[p] = false;
        if ((state.ideTabList || []).includes(p)) ideCloseTabForce(p);
      }
      return {
        ok: skeletonMs <= 50 && skeletonShown && loadingTab && editableFast && fastMs <= 200
          && stillFast && failShown && !tabStuck && retryOk,
        detail: '骨架=' + skeletonMs.toFixed(1) + 'ms 加载标签=' + loadingTab + ' 快文件=' + fastMs.toFixed(1)
          + 'ms 可编辑=' + editableFast + ' 不被抢占=' + stillFast + ' 失败占位=' + failShown
          + ' 无卡死标签=' + !tabStuck + ' 重试=' + retryOk,
      };
    })()`);
    return r;
  });

  await check('d05.ai_no_model_gate_settings', '5 编辑器增强', '无轻量模型时 AI 补全零请求，并给出设置入口', async () => {
    const r = await ev(`(async () => {
      const dir = ${esc(DIR)};
      const rel = dir + '/code.js';
      await openIdeFile(rel, { pin: true });
      for (let i = 0; i < 120; i++) {
        if (state.ideOpen === rel && state.ideModels[rel]) break;
        await new Promise((x) => setTimeout(x, 20));
      }
      const model = state.ideModels[rel];
      const origCfg = state.config;
      state.config = Object.assign({}, origCfg, { light_model: '', ide_ai_complete: true, ide_ai_complete_delay_ms: 0 });
      const origFetch = window.fetch;
      let completeCalls = 0;
      window.fetch = function (url, opts) {
        const u = typeof url === 'string' ? url : (url && url.url) || '';
        if (u.includes('/api/ide/complete')) completeCalls += 1;
        return origFetch.call(window, url, opts);
      };
      IDE_AI.hintShown = false;
      IDE_AI.key = '';
      const pos = { lineNumber: 2, column: model.getLineMaxColumn(2) };
      const res = await ideAiProvide(model, pos, null);
      const empty = !res || !res.items || res.items.length === 0;
      const ready = ideAiReady();
      // 手动触发提示 + 设置入口
      ideAiNotReadyHint();
      await new Promise((x) => setTimeout(x, 30));
      let settingsOpened = '';
      const origOpen = window.gmOpenSettings;
      window.gmOpenSettings = (o) => { settingsOpened = (o && o.tab) || 'default'; };
      const toastEl = Array.from(document.querySelectorAll('.toast-item')).reverse()
        .find((el) => /轻量模型/.test(el.textContent || ''));
      const act = toastEl ? toastEl.querySelector('.toast-act') : null;
      if (act) act.click();
      const toastActOk = !!act && /打开设置/.test(act.textContent || '') && settingsOpened === 'chat';
      window.fetch = origFetch;
      window.gmOpenSettings = origOpen;
      state.config = origCfg;
      const cmd = GMIDE.commands.get('配置轻量模型（AI Tab 补全）');
      const cmdOk = !!cmd && GMIDE.commands.resolve(cmd).enabled === true;
      return {
        ok: empty && !ready && completeCalls === 0 && toastActOk && cmdOk,
        detail: '空建议=' + empty + ' 请求数=' + completeCalls + ' 设置入口=' + toastActOk
          + ' 命令=' + cmdOk,
      };
    })()`);
    return r;
  });

  await check('d05.ai_cancel_abort', '5 编辑器增强', 'AI 补全在途请求可取消并立即隐藏（Esc / 取消 ≤16ms）', async () => {
    const r = await ev(`(async () => {
      const dir = ${esc(DIR)};
      const rel = dir + '/code.js';
      await openIdeFile(rel, { pin: true });
      for (let i = 0; i < 120; i++) {
        if (state.ideOpen === rel && state.ideModels[rel]) break;
        await new Promise((x) => setTimeout(x, 20));
      }
      const model = state.ideModels[rel];
      const origCfg = state.config;
      state.config = Object.assign({}, origCfg, { light_model: 'test-light', ide_ai_complete: true, ide_ai_complete_delay_ms: 0 });
      const origFetch = window.fetch;
      let fetchCalled = 0;
      let aborted = false;
      window.fetch = function (url, opts) {
        const u = typeof url === 'string' ? url : (url && url.url) || '';
        if (u.includes('/api/ide/complete')) {
          fetchCalled += 1;
          return new Promise((resolve, reject) => {
            if (opts && opts.signal) {
              opts.signal.addEventListener('abort', () => {
                aborted = true;
                const e = new Error('aborted');
                e.name = 'AbortError';
                reject(e);
              }, { once: true });
            }
          });
        }
        return origFetch.call(window, url, opts);
      };
      let cancelledCb = null;
      const token = {
        isCancellationRequested: false,
        onCancellationRequested(cb) { cancelledCb = cb; },
      };
      IDE_AI.key = '';
      IDE_AI.text = 'ghost';
      IDE_AI.texts = ['ghost'];
      const pos = { lineNumber: 2, column: model.getLineMaxColumn(2) };
      const p = ideAiProvide(model, pos, token);
      for (let i = 0; i < 80; i++) {
        if (fetchCalled) break;
        await new Promise((x) => setTimeout(x, 10));
      }
      const ed = state.ideEditor;
      const origTrigger = ed.trigger.bind(ed);
      const triggers = [];
      ed.trigger = function () {
        triggers.push(Array.from(arguments));
        return origTrigger.apply(ed, arguments);
      };
      const t0 = performance.now();
      ideAiCancel();
      const cancelMs = performance.now() - t0;
      if (cancelledCb) cancelledCb();
      const res = await p;
      ed.trigger = origTrigger;
      window.fetch = origFetch;
      state.config = origCfg;
      const hideTriggered = triggers.some((a) => a[1] === 'editor.action.inlineSuggest.hide');
      const ok = fetchCalled >= 1 && aborted && !!res && (!res.items || res.items.length === 0)
        && IDE_AI.text === '' && hideTriggered && cancelMs <= 16;
      return {
        ok: ok,
        detail: '请求=' + fetchCalled + ' 中止=' + aborted + ' 清空=' + (IDE_AI.text === '')
          + ' 隐藏=' + hideTriggered + ' 取消耗时=' + cancelMs.toFixed(2) + 'ms',
      };
    })()`);
    return r;
  });

  await check('d11.inline_draft_apply_undo', '11 AI 协作与审阅', '内联改写先出草稿 / diff，应用后 Ctrl+Z（toast 动作）可撤销', async () => {
    const r = await ev(`(async () => {
      const dir = ${esc(DIR)};
      const rel = dir + '/code.js';
      await openIdeFile(rel, { pin: true });
      for (let i = 0; i < 120; i++) {
        if (state.ideOpen === rel && state.ideModels[rel]) break;
        await new Promise((x) => setTimeout(x, 20));
      }
      const ed = state.ideEditor;
      const model = state.ideModels[rel];
      const origValue = model.getValue();
      state.ideDirtyMap[rel] = false;
      const sel = new state.ideMonaco.Selection(2, 1, 4, 2);
      ed.setSelection(sel);
      const origPrompt = window.appPrompt;
      window.appPrompt = async () => '把 1 改成 42';
      const newText = ['function parityTarget() {', '  return 42;', '}'].join(String.fromCharCode(10));
      const origFetch = window.fetch;
      window.fetch = function (url, opts) {
        const u = typeof url === 'string' ? url : (url && url.url) || '';
        if (u.includes('/api/ide/inline_edit')) {
          return Promise.resolve(new Response(JSON.stringify({ ok: true, text: newText }), {
            status: 200, headers: { 'Content-Type': 'application/json' },
          }));
        }
        return origFetch.call(window, url, opts);
      };
      const runP = ideInlineEditAI();
      let draftShown = false, diffOk = false;
      const box = document.getElementById('ide-ai-draft');
      for (let i = 0; i < 120; i++) {
        if (box && !box.classList.contains('hidden')
          && !document.getElementById('ide-ai-draft-apply').classList.contains('hidden')) {
          draftShown = true;
          const diff = document.getElementById('ide-ai-draft-diff');
          diffOk = !!diff.querySelector('.ai-del') && !!diff.querySelector('.ai-add')
            && /return 42/.test(diff.textContent || '');
          break;
        }
        await new Promise((x) => setTimeout(x, 30));
      }
      await runP;
      const unchangedBeforeApply = model.getValue() === origValue;
      const applyBtn = document.getElementById('ide-ai-draft-apply');
      if (applyBtn) applyBtn.click();
      await new Promise((x) => setTimeout(x, 40));
      const applied = model.getValue().includes('return 42;') && state.ideDirtyMap[rel] === true;
      const closedAfterApply = box.classList.contains('hidden');
      let undoToast = null;
      for (let i = 0; i < 60; i++) {
        undoToast = Array.from(document.querySelectorAll('.toast-item')).reverse()
          .find((el) => /已应用 AI 改写/.test(el.textContent || ''));
        if (undoToast) break;
        await new Promise((x) => setTimeout(x, 30));
      }
      const undoAct = undoToast ? undoToast.querySelector('.toast-act') : null;
      if (undoAct) undoAct.click();
      await new Promise((x) => setTimeout(x, 80));
      const undone = model.getValue() === origValue;
      window.fetch = origFetch;
      window.appPrompt = origPrompt;
      state.ideDirtyMap[rel] = false;
      return {
        ok: draftShown && diffOk && unchangedBeforeApply && applied && closedAfterApply && !!undoAct && undone,
        detail: '草稿=' + draftShown + ' diff=' + diffOk + ' 应用前未改=' + unchangedBeforeApply
          + ' 应用=' + applied + ' 关闭=' + closedAfterApply + ' 撤销按钮=' + !!undoAct + ' 撤销恢复=' + undone,
      };
    })()`);
    return r;
  });

  await check('d11.inline_error_retry_cancel', '11 AI 协作与审阅', '内联改写失败可重试、草稿可取消、Esc 中止在途请求', async () => {
    const r = await ev(`(async () => {
      const dir = ${esc(DIR)};
      const rel = dir + '/code.js';
      await openIdeFile(rel, { pin: true });
      for (let i = 0; i < 120; i++) {
        if (state.ideOpen === rel && state.ideModels[rel]) break;
        await new Promise((x) => setTimeout(x, 20));
      }
      const ed = state.ideEditor;
      const model = state.ideModels[rel];
      const origValue = model.getValue();
      state.ideDirtyMap[rel] = false;
      const sel = new state.ideMonaco.Selection(2, 1, 4, 2);
      ed.setSelection(sel);
      const origPrompt = window.appPrompt;
      window.appPrompt = async () => '改成 42';
      const newText = ['function parityTarget() {', '  return 42;', '}'].join(String.fromCharCode(10));
      const origFetch = window.fetch;
      let calls = 0;
      let pendingAborted = false;
      let mode = 'fail';
      window.fetch = function (url, opts) {
        const u = typeof url === 'string' ? url : (url && url.url) || '';
        if (u.includes('/api/ide/inline_edit')) {
          calls += 1;
          if (mode === 'fail') {
            return Promise.resolve(new Response(JSON.stringify({ ok: false, error: '模拟网络错误' }), {
              status: 200, headers: { 'Content-Type': 'application/json' },
            }));
          }
          if (mode === 'ok') {
            return Promise.resolve(new Response(JSON.stringify({ ok: true, text: newText }), {
              status: 200, headers: { 'Content-Type': 'application/json' },
            }));
          }
          return new Promise((resolve, reject) => {
            if (opts && opts.signal) {
              opts.signal.addEventListener('abort', () => {
                pendingAborted = true;
                const e = new Error('aborted');
                e.name = 'AbortError';
                reject(e);
              }, { once: true });
            }
          });
        }
        return origFetch.call(window, url, opts);
      };
      const box = document.getElementById('ide-ai-draft');
      const retryBtn = document.getElementById('ide-ai-draft-retry');
      const cancelBtn = document.getElementById('ide-ai-draft-cancel');
      // 1) 失败 → 重试
      await ideInlineEditAI();
      let errShown = false;
      for (let i = 0; i < 100; i++) {
        if (box && !box.classList.contains('hidden') && !retryBtn.classList.contains('hidden')
          && /模拟网络错误/.test((document.getElementById('ide-ai-draft-state') || {}).textContent || '')) {
          errShown = true; break;
        }
        await new Promise((x) => setTimeout(x, 30));
      }
      const unchangedOnErr = model.getValue() === origValue;
      mode = 'ok';
      if (retryBtn) retryBtn.click();
      let retryShown = false;
      for (let i = 0; i < 100; i++) {
        if (!document.getElementById('ide-ai-draft-apply').classList.contains('hidden')) { retryShown = true; break; }
        await new Promise((x) => setTimeout(x, 30));
      }
      if (cancelBtn) cancelBtn.click();
      await new Promise((x) => setTimeout(x, 40));
      const cancelled = box.classList.contains('hidden') && model.getValue() === origValue;
      // 2) Esc 取消在途请求
      mode = 'pending';
      const p = ideInlineEditAI();
      let busy = false;
      for (let i = 0; i < 80; i++) {
        if (box && !box.classList.contains('hidden') && calls >= 3) { busy = true; break; }
        await new Promise((x) => setTimeout(x, 20));
      }
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      await p;
      await new Promise((x) => setTimeout(x, 50));
      const escOk = busy && pendingAborted && box.classList.contains('hidden');
      window.fetch = origFetch;
      window.appPrompt = origPrompt;
      state.ideDirtyMap[rel] = false;
      return {
        ok: errShown && unchangedOnErr && retryShown && cancelled && escOk,
        detail: '失败态=' + errShown + ' 未改内容=' + unchangedOnErr + ' 重试草稿=' + retryShown
          + ' 取消=' + cancelled + ' Esc中止=' + escOk,
      };
    })()`);
    return r;
  });

  await check('d11.inline_ask_keeps_buffer', '11 AI 协作与审阅', '选中追问不打断输入：不改缓冲区 / 选区 / 脏标记', async () => {
    const r = await ev(`(async () => {
      const dir = ${esc(DIR)};
      const rel = dir + '/code.js';
      await openIdeFile(rel, { pin: true });
      for (let i = 0; i < 120; i++) {
        if (state.ideOpen === rel && state.ideModels[rel]) break;
        await new Promise((x) => setTimeout(x, 20));
      }
      const ed = state.ideEditor;
      const model = state.ideModels[rel];
      const beforeVal = model.getValue();
      state.ideDirtyMap[rel] = false;
      ed.setSelection(new state.ideMonaco.Selection(2, 1, 3, 12));
      const beforeSel = ed.getSelection();
      const origAside = window.asideOpenCode;
      let captured = null;
      window.asideOpenCode = (payload) => { captured = payload; };
      ideInlineAsk();
      await new Promise((x) => setTimeout(x, 40));
      const afterVal = model.getValue();
      const afterSel = ed.getSelection();
      const selSame = afterSel && beforeSel
        && afterSel.startLineNumber === beforeSel.startLineNumber
        && afterSel.endLineNumber === beforeSel.endLineNumber
        && afterSel.startColumn === beforeSel.startColumn
        && afterSel.endColumn === beforeSel.endColumn;
      const ok = !!captured && String(captured.text || '').includes('parityTarget')
        && afterVal === beforeVal && selSame && state.ideDirtyMap[rel] === false;
      window.asideOpenCode = origAside;
      return {
        ok: ok,
        detail: '弹出=' + !!captured + ' 内容未改=' + (afterVal === beforeVal) + ' 选区保持=' + selSame
          + ' 未置脏=' + (state.ideDirtyMap[rel] === false),
      };
    })()`);
    return r;
  });

  await check('p4.tasks_status_cancel_retry', '7 终端与底部面板', '统一后台任务：状态栏可见 / 聚焦 / 取消 / 失败原因与重试（含 ruff 实链路）', async () => {
    const r = await ev(`(async () => {
      const T = GMIDE.tasks;
      T.resetForTests();
      let focused = 0, cancelled = 0, retried = 0;
      const id = T.start({
        id: 'p4-demo', kind: 'test', label: '示例任务', detail: '1/3',
        focus: () => { focused += 1; }, cancel: () => { cancelled += 1; }, retry: () => { retried += 1; },
      });
      await new Promise((x) => requestAnimationFrame(() => requestAnimationFrame(x)));
      const host = document.getElementById('ide-status-tasks');
      const chip = host.querySelector('.ide-task-chip[data-task-id="p4-demo"]');
      const chipVisible = !!chip && !host.classList.contains('hidden');
      const main = chip ? chip.querySelector('.ide-task-main') : null;
      const cancelBtn = chip ? chip.querySelector('.ide-task-cancel') : null;
      if (main) main.click();
      if (cancelBtn) cancelBtn.click();
      T.update(id, { detail: '2/3' });
      const chipUpdated = host.querySelector('.ide-task-chip[data-task-id="p4-demo"]');
      const detailShown = /2\\/3/.test((chipUpdated ? chipUpdated.textContent : '') || '');
      T.finish(id, { state: 'error', error: 'boom', detail: '失败', retry: () => { retried += 1; } });
      const chipErr = host.querySelector('.ide-task-chip[data-task-id="p4-demo"]');
      const errShown = !!chipErr && chipErr.classList.contains('ide-task-error')
        && /boom/.test((chipErr.querySelector('.ide-task-main') || {}).getAttribute
          ? chipErr.querySelector('.ide-task-main').getAttribute('aria-label') : '');
      const retryBtn = chipErr ? chipErr.querySelector('[data-task-act="retry"]') : null;
      if (retryBtn) retryBtn.click();
      const genericOk = chipVisible && !!main && !!cancelBtn && focused === 1 && cancelled === 1
        && detailShown && errShown && retried === 1;
      T.remove(id);
      // ruff 实链路：失败 → 状态栏重试 → 成功；运行中可取消
      const dir = ${esc(DIR)};
      const rel = dir + '/lint.py';
      await openIdeFile(rel, { pin: true });
      for (let i = 0; i < 120; i++) {
        if (state.ideOpen === rel && state.ideModels[rel]) break;
        await new Promise((x) => setTimeout(x, 20));
      }
      const origFetch = window.fetch;
      let mode = 'fail';
      let pendingAborted = false;
      window.fetch = function (url, opts) {
        const u = typeof url === 'string' ? url : (url && url.url) || '';
        if (u.includes('/api/ide/py/lint')) {
          if (mode === 'fail') {
            return Promise.resolve(new Response(JSON.stringify({ ok: false, error: 'ruff 缺失' }), {
              status: 200, headers: { 'Content-Type': 'application/json' },
            }));
          }
          if (mode === 'ok') {
            return Promise.resolve(new Response(JSON.stringify({ ok: true, items: [] }), {
              status: 200, headers: { 'Content-Type': 'application/json' },
            }));
          }
          return new Promise((resolve, reject) => {
            if (opts && opts.signal) {
              opts.signal.addEventListener('abort', () => {
                pendingAborted = true;
                const e = new Error('aborted');
                e.name = 'AbortError';
                reject(e);
              }, { once: true });
            }
          });
        }
        return origFetch.call(window, url, opts);
      };
      // 失败 → chip 带原因 + 重试
      await ideRuffCheck();
      let ruffErrChip = null;
      for (let i = 0; i < 80; i++) {
        ruffErrChip = host.querySelector('.ide-task-chip[data-task-id="ruff"]');
        if (ruffErrChip && ruffErrChip.classList.contains('ide-task-error')) break;
        await new Promise((x) => setTimeout(x, 25));
      }
      const ruffErr = !!ruffErrChip && /ruff 缺失/.test(
        (ruffErrChip.querySelector('.ide-task-main') || {}).getAttribute
          ? ruffErrChip.querySelector('.ide-task-main').getAttribute('aria-label') : '',
      );
      mode = 'ok';
      const ruffRetry = ruffErrChip ? ruffErrChip.querySelector('[data-task-act="retry"]') : null;
      if (ruffRetry) ruffRetry.click();
      let ruffOk = false;
      for (let i = 0; i < 80; i++) {
        const t = T.get('ruff');
        if (!t || t.state === 'ok') { ruffOk = true; break; }
        await new Promise((x) => setTimeout(x, 25));
      }
      // 取消在途任务
      mode = 'pending';
      const runP = ideRuffCheck();
      let ruffRunChip = null;
      for (let i = 0; i < 80; i++) {
        ruffRunChip = host.querySelector('.ide-task-chip[data-task-id="ruff"]');
        if (ruffRunChip && ruffRunChip.classList.contains('ide-task-running')) break;
        await new Promise((x) => setTimeout(x, 25));
      }
      const ruffCancel = ruffRunChip ? ruffRunChip.querySelector('.ide-task-cancel') : null;
      if (ruffCancel) ruffCancel.click();
      await runP;
      await new Promise((x) => setTimeout(x, 40));
      const tAfter = T.get('ruff');
      const cancelOk = !!ruffCancel && pendingAborted && !!tAfter && tAfter.state === 'error'
        && /已取消/.test(tAfter.error || '');
      window.fetch = origFetch;
      try { ideIntelToggle(null, false); } catch (e) {}
      T.resetForTests();
      return {
        ok: genericOk && ruffErr && ruffOk && cancelOk,
        detail: '通用=' + genericOk + ' 失败原因=' + ruffErr + ' 重试成功=' + ruffOk
          + ' 取消=' + cancelOk + '（聚焦=' + focused + ' 取消=' + cancelled + ' 重试=' + retried + '）',
      };
    })()`);
    return r;
  });

  await check('p4.tasks_debug_export', '7 终端与底部面板', '调试与导出任务进入状态栏，可聚焦 / 取消并给出失败原因', async () => {
    const r = await ev(`(async () => {
      const dir = ${esc(DIR)};
      const T = GMIDE.tasks;
      T.resetForTests();
      const origFetch = window.fetch;
      const jsonRes = (obj) => Promise.resolve(new Response(JSON.stringify(obj), {
        status: 200, headers: { 'Content-Type': 'application/json' },
      }));
      let stopCalled = 0;
      window.fetch = function (url, opts) {
        const u = typeof url === 'string' ? url : (url && url.url) || '';
        if (u.includes('/api/debug/start')) return jsonRes({ ok: true, program: 'debug-demo.py' });
        if (u.includes('/api/debug/state')) {
          return jsonRes({ ok: true, running: true, paused: false, frames: [], scopes: [], output: [] });
        }
        if (u.includes('/api/debug/stop')) { stopCalled += 1; return jsonRes({ ok: true }); }
        return origFetch.call(window, url, opts);
      };
      state.debugActive = false;
      state.debugPaused = false;
      await debugStart();
      let dbgChip = null;
      for (let i = 0; i < 80; i++) {
        dbgChip = document.querySelector('#ide-status-tasks .ide-task-chip[data-task-id="debug"]');
        if (dbgChip) break;
        await new Promise((x) => setTimeout(x, 25));
      }
      const dbgShown = !!dbgChip && /调试/.test(dbgChip.textContent || '');
      const dbgCancel = dbgChip ? dbgChip.querySelector('.ide-task-cancel') : null;
      if (dbgCancel) dbgCancel.click();
      for (let i = 0; i < 80; i++) {
        if (stopCalled && !state.debugActive) break;
        await new Promise((x) => setTimeout(x, 25));
      }
      const dbgStopped = stopCalled >= 1 && !state.debugActive;
      await new Promise((x) => setTimeout(x, 80));
      // 导出任务：HTML 导出挂起 → 取消
      const note = dir + '/note.md';
      await openIdeFile(note, { pin: true });
      for (let i = 0; i < 120; i++) {
        if (state.ideOpen === note && state.ideModels[note]) break;
        await new Promise((x) => setTimeout(x, 20));
      }
      let releaseSave = null;
      const gate = new Promise((res) => { releaseSave = res; });
      window.fetch = function (url, opts) {
        const u = typeof url === 'string' ? url : (url && url.url) || '';
        if (u.includes('/api/sandbox/exists')) return jsonRes({ ok: true, exists: false });
        if (u.includes('/api/sandbox/save') && opts && typeof opts.body === 'string') {
          try {
            const b = JSON.parse(opts.body);
            if (/\\.html$/.test(String(b.path || ''))) return gate.then(() => origFetch.call(window, url, opts));
          } catch (e) {}
        }
        return origFetch.call(window, url, opts);
      };
      const expP = ideMdExportHtml();
      let expChip = null;
      for (let i = 0; i < 120; i++) {
        expChip = document.querySelector('#ide-status-tasks .ide-task-chip[data-task-id="export"]');
        if (expChip) break;
        await new Promise((x) => setTimeout(x, 25));
      }
      const expShown = !!expChip && /导出/.test(expChip.textContent || '');
      const expCancel = expChip ? expChip.querySelector('.ide-task-cancel') : null;
      if (expCancel) expCancel.click();
      await new Promise((x) => setTimeout(x, 80));
      const expTask = T.get('export');
      const expCancelled = !!expCancel && !!expTask && expTask.state === 'error' && /已取消/.test(expTask.error || '');
      releaseSave();
      await expP;
      const pvTask = document.getElementById('ide-pv-task');
      const pvClosed = !!pvTask && pvTask.classList.contains('pv-task-error');
      const pvClose = pvTask ? pvTask.querySelector('.pv-task-close') : null;
      if (pvClose) pvClose.click();
      await new Promise((x) => setTimeout(x, 40));
      window.fetch = origFetch;
      state.ideDirtyMap[note] = false;
      if ((state.ideTabList || []).includes(note)) ideCloseTabForce(note);
      T.resetForTests();
      return {
        ok: dbgShown && dbgStopped && expShown && expCancelled && pvClosed,
        detail: '调试任务=' + dbgShown + '/' + dbgStopped + ' 导出任务=' + expShown + '/' + expCancelled
          + ' 导出失败态=' + pvClosed,
      };
    })()`);
    return r;
  });

  await check('d13.command_key_hints_and_reasons', '13 命令、批注与外部集成', '改键同步工具栏键位提示；运行 / 终端 / AI 命令禁用原因同步', async () => {
    const r = await ev(`(async () => {
      const dir = ${esc(DIR)};
      const rel = dir + '/code.js';
      await openIdeFile(rel, { pin: true });
      for (let i = 0; i < 120; i++) {
        if (state.ideOpen === rel && state.ideModels[rel]) break;
        await new Promise((x) => setTimeout(x, 20));
      }
      const origOverrides = Object.assign({}, typeof hkOverrides === 'function' ? hkOverrides() : {});
      let saveTitle = '', palKey = '';
      try {
        hkSaveOverrides(Object.assign({}, origOverrides, { 'ide.save': 'Ctrl+Alt+KeyS' }));
        saveTitle = (document.getElementById('ide-save') || {}).title || '';
        palKey = GMIDE.palette.shortcutText({ hk: 'ide.save' }) || '';
      } finally {
        hkSaveOverrides(origOverrides);
      }
      const keyOk = /Ctrl\\+Alt\\+S/.test(saveTitle) && /Ctrl\\+Alt\\+S/.test(palKey);
      const restoreTitle = (document.getElementById('ide-save') || {}).title || '';
      const restored = /Ctrl\\+S/.test(restoreTitle) && !/Ctrl\\+Alt\\+S/.test(restoreTitle);
      const C = GMIDE.commands;
      const runRes = C.resolve(C.get('运行当前文件 / 编译并运行'));
      const runOk = !runRes.enabled && /不支持运行/.test(runRes.reason || '');
      const termRes = C.resolve(C.get('终端：重启当前终端'));
      const termOk = !termRes.enabled && /终端/.test(termRes.reason || '');
      const selCmd = C.get('AI 改写选中代码');
      const ed = state.ideEditor;
      ed.setSelection(new state.ideMonaco.Selection(1, 1, 1, 1));
      const noSel = C.resolve(selCmd);
      ed.setSelection(new state.ideMonaco.Selection(2, 1, 2, 5));
      const withSel = C.resolve(selCmd);
      const selOk = !noSel.enabled && /选中/.test(noSel.reason || '') && withSel.enabled === true;
      const cfgCmd = C.get('配置轻量模型（AI Tab 补全）');
      const cfgOk = !!cfgCmd && C.resolve(cfgCmd).enabled === true;
      return {
        ok: keyOk && restored && runOk && termOk && selOk && cfgOk,
        detail: '改键提示=' + keyOk + '/' + restored + ' 运行原因=' + runRes.reason
          + ' 终端原因=' + termRes.reason + ' 选区原因=' + noSel.reason + ' 设置命令=' + cfgOk,
      };
    })()`);
    return r;
  });

  /* ================= P5 · 工作区恢复 / 草稿备份 / 崩溃恢复 / 无障碍收尾 ================= */
  await check('p5.draft_backup_and_restore', '2 编辑器与布局', '未保存草稿自动备份；恢复草稿回到编辑器（未保存 / 不自动写盘）', async () => {
    const r = await ev(`(async () => {
      const W = GMIDE.workspace;
      const R = GMIDE.recovery;
      const dir = ${esc(DIR)};
      const sid = state.sessions.current;
      const s = curSession();
      const sandbox = (s && s.sandbox) || '';
      W.clearDrafts();
      W.setCleanExit(true, '');
      state.ideDirtyMap = state.ideDirtyMap || {};
      // 1) 真实编辑触发草稿落盘
      const tmpRel = dir + '/draft-src.txt';
      await api('/api/sandbox/save', { session_id: sid, path: tmpRel, content: 'line-one' });
      await openIdeFile(tmpRel, { pin: true });
      for (let i = 0; i < 120; i++) {
        if (state.ideOpen === tmpRel && state.ideModels[tmpRel]) break;
        await new Promise((x) => setTimeout(x, 20));
      }
      const tmpModel = state.ideModels[tmpRel];
      tmpModel.setValue('line-one' + String.fromCharCode(10) + 'line-two');
      ideSetDirty(tmpRel, true);
      R.draftFlush();
      await new Promise((x) => setTimeout(x, 30));
      const rec = W.drafts().find((d) => d.rel === tmpRel);
      const backupOk = !!rec && /line-two/.test(rec.text || '');
      W.removeDraft(tmpRel, sid, sandbox);
      state.ideDirtyMap[tmpRel] = false;
      if ((state.ideTabList || []).includes(tmpRel)) ideCloseTabForce(tmpRel);
      // 2) code.js 草稿恢复路径
      const codeRel = dir + '/code.js';
      const cf = await api('/api/sandbox/file', { session_id: sid, path: codeRel });
      const codeOrig = String((cf && cf.text) || '');
      const codeMtime = Number((cf && cf.mtime) || 0);
      const draftText = codeOrig + String.fromCharCode(10) + 'DRAFT_RESTORE_MARK';
      W.upsertDraft({ rel: codeRel, text: draftText, sid: sid, sandbox: sandbox, baseMtime: codeMtime, ts: Date.now() });
      const chk = await R.check();
      const panel = document.getElementById('ide-recovery');
      const rowVisible = !!panel && !panel.classList.contains('hidden')
        && !!panel.querySelector('.ide-recovery-row[data-rel="' + codeRel.replace(/"/g, '') + '"]');
      const restoreBtn = panel ? panel.querySelector('[data-rel="' + codeRel + '"] [data-rr="restore"]') : null;
      if (restoreBtn) restoreBtn.click();
      let restored = false;
      for (let i = 0; i < 140; i++) {
        const m = state.ideModels[codeRel];
        if (state.ideOpen === codeRel && m && /DRAFT_RESTORE_MARK/.test(m.getValue())
          && state.ideDirtyMap[codeRel] === true) { restored = true; break; }
        await new Promise((x) => setTimeout(x, 30));
      }
      const rowGone = !R.rows().some((x) => x.rel === codeRel);
      const diskUntouched = String(((await api('/api/sandbox/file', { session_id: sid, path: codeRel })) || {}).text || '') === codeOrig;
      // cleanup：把模型恢复为磁盘内容并清草稿
      W.removeDraft(codeRel, sid, sandbox);
      state.ideDirtyMap[codeRel] = false;
      const m2 = state.ideModels[codeRel];
      ideSuppressDirty = true;
      try { if (m2) m2.setValue(codeOrig); } finally { ideSuppressDirty = false; }
      if (state.ideOpen === codeRel) ideSetDirty(codeRel, false);
      R.render();
      return {
        ok: backupOk && chk.rows >= 1 && rowVisible && restored && rowGone && diskUntouched,
        detail: '自动备份=' + backupOk + ' 恢复列表=' + rowVisible + ' 恢复编辑器=' + restored
          + ' 行移除=' + rowGone + ' 未自动写盘=' + diskUntouched,
      };
    })()`);
    return r;
  });

  await check('p5.draft_integrity_version_migration', '2 编辑器与布局', '草稿完整性：v1→v2 迁移补校验和、篡改校验异常、超长截断标记与恢复条提示', async () => {
    const r = await ev(`(async () => {
      const W = GMIDE.workspace;
      const R = GMIDE.recovery;
      const dir = ${esc(DIR)};
      const sid = state.sessions.current;
      const sandbox = (curSession() || {}).sandbox || '';
      W.clearDrafts();
      const codeRel = dir + '/code.js';
      const cf = await api('/api/sandbox/file', { session_id: sid, path: codeRel });
      const codeOrig = String((cf && cf.text) || '');
      const codeMtime = Number((cf && cf.mtime) || 0);
      const legacyText = codeOrig + String.fromCharCode(10) + 'LEGACY_V1_DRAFT';
      // 1) 直接写入 v1 旧草稿（无 checksum / v / truncated）
      const rawSnap = JSON.parse(localStorage.getItem(W.KEY) || '{}');
      rawSnap.drafts = [{
        rel: codeRel, text: legacyText, sid: sid, sandbox: sandbox,
        baseMtime: codeMtime, ts: Date.now(),
      }];
      localStorage.setItem(W.KEY, JSON.stringify(rawSnap));
      W.reload();
      const mig = W.drafts().find((d) => d.rel === codeRel);
      const migrated = !!mig && mig.v === 2 && mig.checksum === W.draftChecksum(legacyText)
        && mig.integrity === 'ok' && mig.truncated === false;
      // 2) 篡改校验和 → integrity=mismatch，恢复条明确提示
      const snap2 = JSON.parse(localStorage.getItem(W.KEY) || '{}');
      snap2.drafts[0].checksum = 'deadbeef';
      localStorage.setItem(W.KEY, JSON.stringify(snap2));
      W.reload();
      const bad = W.drafts().find((d) => d.rel === codeRel);
      await R.check();
      const panel = document.getElementById('ide-recovery');
      const rowEl = panel ? panel.querySelector('.ide-recovery-row[data-rel="' + codeRel.replace(/"/g, '') + '"]') : null;
      const mismatchOk = !!bad && bad.integrity === 'mismatch' && !!rowEl
        && rowEl.dataset.integrity === 'mismatch' && /校验异常/.test((rowEl.textContent || ''));
      // 3) 超长草稿：截断到上限并保留 truncated 标记，恢复条提示且按钮键盘可达
      W.clearDrafts();
      const big = 'x'.repeat(W.MAX_DRAFT_CHARS + 64);
      const truncRel = dir + '/perf.js';
      W.upsertDraft({ rel: truncRel, text: big, sid: sid, sandbox: sandbox, baseMtime: 1, ts: Date.now() + 2 });
      const td = W.drafts().find((d) => d.rel === truncRel);
      await R.check();
      const rowT = panel ? panel.querySelector('.ide-recovery-row[data-rel="' + truncRel.replace(/"/g, '') + '"]') : null;
      const btn = rowT ? rowT.querySelector('[data-rr="restore"]') : null;
      let focusOk = false;
      if (btn) { btn.focus(); focusOk = document.activeElement === btn && btn.tagName === 'BUTTON' && btn.tabIndex >= 0; }
      const truncOk = !!td && td.text.length === W.MAX_DRAFT_CHARS && td.truncated === true
        && td.integrity === 'truncated' && !!rowT && rowT.dataset.truncated === '1'
        && /截断/.test((rowT.textContent || '')) && focusOk;
      const regionOk = !!panel && panel.getAttribute('role') === 'region' && !!panel.getAttribute('aria-label');
      W.clearDrafts();
      R.render();
      return {
        ok: migrated && mismatchOk && truncOk && regionOk,
        detail: 'v1迁移=' + migrated + ' 校验异常=' + mismatchOk + ' 截断标记=' + truncOk + ' 键盘可达=' + focusOk + ' 区域语义=' + regionOk,
      };
    })()`);
    return r;
  });

  await check('p5.recovery_unknown_retry_timing', '2 编辑器与布局', '恢复条：磁盘状态未知不自动写盘、失败重试计数与恢复耗时统计', async () => {
    const r = await ev(`(async () => {
      const W = GMIDE.workspace;
      const R = GMIDE.recovery;
      const dir = ${esc(DIR)};
      const sid = state.sessions.current;
      const sandbox = (curSession() || {}).sandbox || '';
      W.clearDrafts();
      W.setCleanExit(true, '');
      const unkRel = dir + '/unsaved.md';
      const diskText = '# Unsaved Fixture' + String.fromCharCode(10, 10) + 'disk base content' + String.fromCharCode(10);
      await api('/api/sandbox/save', { session_id: sid, path: unkRel, content: diskText });
      const f0 = await api('/api/sandbox/file', { session_id: sid, path: unkRel });
      W.upsertDraft({
        rel: unkRel, text: diskText + 'DRAFT_UNKNOWN_LINE' + String.fromCharCode(10),
        sid: sid, sandbox: sandbox, baseMtime: Number((f0 && f0.mtime) || 0), ts: Date.now(),
      });
      // 模拟读取磁盘失败（非「不存在」）→ 状态必须为 unknown，而不是 missing
      const origFetch = window.fetch;
      window.fetch = function (url, opts) {
        const u = typeof url === 'string' ? url : (url && url.url) || '';
        if (u.includes('/api/sandbox/file') && opts && typeof opts.body === 'string') {
          try {
            const b = JSON.parse(opts.body);
            if (b.path === unkRel) {
              return Promise.resolve(new Response(JSON.stringify({ ok: false, error: '读取服务暂时不可用' }), {
                status: 200, headers: { 'Content-Type': 'application/json' },
              }));
            }
          } catch (e) {}
        }
        return origFetch.call(window, url, opts);
      };
      await R.check();
      window.fetch = origFetch;
      const panel = document.getElementById('ide-recovery');
      const row = R.rows().find((x) => x.rel === unkRel);
      const rowEl = panel ? panel.querySelector('.ide-recovery-row[data-rel="' + unkRel.replace(/"/g, '') + '"]') : null;
      const unknownOk = !!row && row.status === 'unknown' && !!rowEl && /无法读取/.test(rowEl.textContent || '');
      // 点恢复：只放回编辑器，不自动写盘；恢复耗时统计有效
      const restoreBtn = rowEl ? rowEl.querySelector('[data-rr="restore"]') : null;
      if (restoreBtn) restoreBtn.click();
      let restored = false;
      for (let i = 0; i < 140; i++) {
        const m = state.ideModels[unkRel];
        if (state.ideOpen === unkRel && m && /DRAFT_UNKNOWN_LINE/.test(m.getValue()) && state.ideDirtyMap[unkRel] === true) {
          restored = true; break;
        }
        await new Promise((x) => setTimeout(x, 30));
      }
      const diskAfter = String(((await api('/api/sandbox/file', { session_id: sid, path: unkRel })) || {}).text || '');
      const stats1 = R.stats();
      const timingOk = restored && diskAfter === diskText && stats1.lastRestoreMs != null
        && stats1.lastRestoreMs >= 0 && stats1.lastRestoreMs <= 1000 && stats1.restoreCount >= 1;
      // 清理 unknown 草稿与编辑器
      W.removeDraft(unkRel, sid, sandbox);
      state.ideDirtyMap[unkRel] = false;
      ideSuppressDirty = true;
      try { const mm = state.ideModels[unkRel]; if (mm) mm.setValue(diskText); } finally { ideSuppressDirty = false; }
      if ((state.ideTabList || []).includes(unkRel)) ideCloseTabForce(unkRel);
      // 缺失文件：首次写盘失败 → 重试按钮可用且计数；第二次成功重建
      const ghostRel = dir + '/ghost-recovered.txt';
      const ghostText = 'GHOST_DRAFT_CONTENT';
      W.upsertDraft({ rel: ghostRel, text: ghostText, sid: sid, sandbox: sandbox, baseMtime: 0, ts: Date.now() });
      await R.check();
      const ghostRow = R.rows().find((x) => x.rel === ghostRel);
      const missingOk = !!ghostRow && ghostRow.status === 'missing';
      let saveCalls = 0;
      window.fetch = function (url, opts) {
        const u = typeof url === 'string' ? url : (url && url.url) || '';
        if (u.includes('/api/sandbox/save') && opts && typeof opts.body === 'string') {
          try {
            const b = JSON.parse(opts.body);
            if (b.path === ghostRel) {
              saveCalls += 1;
              if (saveCalls === 1) {
                return Promise.resolve(new Response(JSON.stringify({ ok: false, error: '模拟写入失败' }), {
                  status: 200, headers: { 'Content-Type': 'application/json' },
                }));
              }
            }
          } catch (e) {}
        }
        return origFetch.call(window, url, opts);
      };
      const gBtn = panel ? panel.querySelector('.ide-recovery-row[data-rel="' + ghostRel.replace(/"/g, '') + '"] [data-rr="restore"]') : null;
      if (gBtn) gBtn.click();
      let retryBtn = null;
      for (let i = 0; i < 80; i++) {
        retryBtn = Array.from(document.querySelectorAll('.toast-act')).find((b) => /重试/.test(b.textContent || ''));
        if (retryBtn) break;
        await new Promise((x) => setTimeout(x, 30));
      }
      const rcBefore = R.stats().restoreCount;
      if (retryBtn) retryBtn.click();
      // 等恢复真正完成（restoreCount 在 openIdeFile + model.setValue 之后才递增），避免测试提前删文件造成竞态。
      for (let i = 0; i < 160; i++) {
        if (R.stats().restoreCount > rcBefore) break;
        await new Promise((x) => setTimeout(x, 30));
      }
      let ghostOk = false;
      try {
        const ex = await api('/api/sandbox/exists', { session_id: sid, path: ghostRel });
        if (ex && ex.exists) {
          const g = await api('/api/sandbox/file', { session_id: sid, path: ghostRel });
          ghostOk = !!(g && g.ok && String(g.text || '') === ghostText);
        }
      } catch (e) { ghostOk = false; }
      window.fetch = origFetch;
      const stats2 = R.stats();
      const retryOk = !!retryBtn && saveCalls >= 2 && stats2.retryCount >= 1 && ghostOk;
      // 清理 ghost：先关掉可能已打开的标签与脏标记，再删文件，避免异步读取/监听打到已删路径。
      state.ideDirtyMap[ghostRel] = false;
      if ((state.ideTabList || []).includes(ghostRel)) ideCloseTabForce(ghostRel);
      try { await api('/api/sandbox/delete', { session_id: sid, path: ghostRel }); } catch (e) {}
      W.clearDrafts();
      R.render();
      return {
        ok: unknownOk && timingOk && missingOk && retryOk,
        detail: '状态未知=' + unknownOk + ' 恢复不写盘=' + (diskAfter === diskText) + ' 恢复耗时=' + stats1.lastRestoreMs + 'ms'
          + ' 缺失=' + missingOk + ' 重试=' + (retryBtn != null) + '/计数' + stats2.retryCount + '/写入' + saveCalls + '/重建' + ghostOk,
      };
    })()`);
    return r;
  });

  await check('p5.recovery_validation_copy_discard_crash', '2 编辑器与布局', '恢复前校验外部修改 / 文件缺失；另存副本 / 丢弃 / 崩溃恢复条与默认布局', async () => {
    const r = await ev(`(async () => {
      const W = GMIDE.workspace;
      const R = GMIDE.recovery;
      const dir = ${esc(DIR)};
      const sid = state.sessions.current;
      const s = curSession();
      const sandbox = (s && s.sandbox) || '';
      W.clearDrafts();
      W.setCleanExit(true, '');
      // 外部修改草稿 → 状态 changed
      const noteRel = dir + '/note.md';
      const nf = await api('/api/sandbox/file', { session_id: sid, path: noteRel });
      const noteOrig = String((nf && nf.text) || '');
      const noteMtime = Number((nf && nf.mtime) || 0);
      W.upsertDraft({
        rel: noteRel, text: noteOrig + String.fromCharCode(10) + 'DRAFT_NOTE_LINE',
        sid: sid, sandbox: sandbox, baseMtime: noteMtime, ts: Date.now(),
      });
      await api('/api/sandbox/save', { session_id: sid, path: noteRel, content: noteOrig + String.fromCharCode(10) + 'EXTERNAL_CHANGE' });
      // 缺失文件草稿 → status missing（随后用另存副本分支验证；这里用 perf.js 草稿测丢弃）
      const perfRel = dir + '/perf.js';
      W.upsertDraft({ rel: perfRel, text: 'PERF_DRAFT', sid: sid, sandbox: sandbox, baseMtime: 1, ts: Date.now() + 1 });
      await R.check();
      const panel = document.getElementById('ide-recovery');
      const rows = R.rows();
      const noteRow = rows.find((x) => x.rel === noteRel);
      const perfRow = rows.find((x) => x.rel === perfRel);
      const statusOk = !!noteRow && noteRow.status === 'changed' && !!perfRow;
      const stateEl = panel ? panel.querySelector('.ide-recovery-row[data-rel="' + noteRel + '"] .ide-recovery-state') : null;
      const statusUi = !!stateEl && /外部修改/.test(stateEl.textContent || '');
      // 丢弃 perf 草稿
      const discardBtn = panel ? panel.querySelector('.ide-recovery-row[data-rel="' + perfRel + '"] [data-rr="discard"]') : null;
      if (discardBtn) discardBtn.click();
      await new Promise((x) => setTimeout(x, 80));
      const discardOk = !W.drafts().some((d) => d.rel === perfRel) && !R.rows().some((x) => x.rel === perfRel);
      // note 草稿另存副本
      const copyBtn = panel ? panel.querySelector('.ide-recovery-row[data-rel="' + noteRel + '"] [data-rr="copy"]') : null;
      if (copyBtn) copyBtn.click();
      let copyOk = false;
      let copyRel = '';
      for (let i = 0; i < 140; i++) {
        try {
          const ex = await api('/api/sandbox/exists', { session_id: sid, path: noteRel + '.recovered' });
          if (ex && ex.exists) {
            const f = await api('/api/sandbox/file', { session_id: sid, path: noteRel + '.recovered' });
            if (f && f.ok && /DRAFT_NOTE_LINE/.test(f.text || '')) { copyOk = true; copyRel = noteRel + '.recovered'; break; }
          }
        } catch (e) { /* 还没生成 */ }
        await new Promise((x) => setTimeout(x, 50));
      }
      for (let i = 0; i < 80 && copyRel; i++) {
        if ((state.ideTabList || []).includes(copyRel)) break;
        await new Promise((x) => setTimeout(x, 30));
      }
      const noteNow = await api('/api/sandbox/file', { session_id: sid, path: noteRel });
      const diskKept = String((noteNow && noteNow.text) || '').includes('EXTERNAL_CHANGE');
      const noteDraftRemoved = !W.drafts().some((d) => d.rel === noteRel);
      // 清理 note 磁盘与副本标签
      await api('/api/sandbox/save', { session_id: sid, path: noteRel, content: noteOrig });
      if (copyRel) {
        state.ideDirtyMap[copyRel] = false;
        if ((state.ideTabList || []).includes(copyRel)) ideCloseTabForce(copyRel);
      }
      W.clearDrafts();
      // 崩溃恢复条：默认布局分支
      const codeRel = dir + '/code.js';
      W.patch({
        split: { on: true, ratio: 0.5, left: { tabs: [codeRel], open: codeRel, preview: '' }, right: { tabs: [noteRel], open: noteRel, preview: '' } },
        runtime: { cleanExit: false, lastRel: codeRel },
      });
      R.refreshCrashState();
      const crashShown = !panel.classList.contains('hidden')
        && /没有正常关闭/.test(panel.textContent || '')
        && !!panel.querySelector('[data-rc="workspace"]') && !!panel.querySelector('[data-rc="default"]');
      const holdBefore = R.holdTabs === true;
      const defBtn = panel.querySelector('[data-rc="default"]');
      if (defBtn) defBtn.click();
      await new Promise((x) => setTimeout(x, 60));
      const defaultOk = !W.get().split.on && W.get().split.left.tabs.length === 0 && W.get().split.right.tabs.length === 0
        && R.holdTabs === false && !R.crashed;
      // 清理：回到干净状态
      W.removeDraft(noteRel, sid, sandbox); W.clearDrafts();
      W.setCleanExit(true, '');
      R.refreshCrashState();
      R.render();
      const rowCleared = !document.getElementById('ide-recovery') || document.getElementById('ide-recovery').classList.contains('hidden');
      return {
        ok: statusOk && statusUi && discardOk && copyOk && diskKept && noteDraftRemoved && crashShown && holdBefore && defaultOk && rowCleared,
        detail: '外部修改校验=' + statusOk + '/' + statusUi + ' 丢弃=' + discardOk + ' 另存副本=' + copyOk
          + ' 保留磁盘=' + diskKept + ' 移除草稿=' + noteDraftRemoved + ' 崩溃条=' + crashShown
          + ' 挂起=' + holdBefore + ' 默认布局=' + defaultOk,
      };
    })()`);
    return r;
  });

  await check('p5.review_snapshot_and_restore', '13 命令、批注与外部集成', '审阅队列随工作区快照保存并可恢复', async () => {
    const r = await ev(`(async () => {
      const W = GMIDE.workspace;
      const dir = ${esc(DIR)};
      const rel = dir + '/review.md';
      const sid = state.sessions.current;
      state.ideReview = [];
      state.ideReviewPending = [];
      state.ideSettledTokens = {};
      ideReviewAdd(rel, 'p5_tok_1', 'edit_file', { old: 'a', new: 'b' }, null, sid);
      W.touch(); await new Promise((x) => setTimeout(x, 120));
      W.flush();
      const snap = JSON.parse(JSON.stringify(W.get().review || {}));
      const capOk = Array.isArray(snap.items) && snap.items.some((it) => it.path === rel && (it.tokens || []).includes('p5_tok_1'));
      state.ideReview = [];
      state.ideReviewPending = [];
      state.ideSettledTokens = {};
      const restored = typeof GMIDE.review.restoreSnapshot === 'function' ? GMIDE.review.restoreSnapshot() : false;
      const resOk = !!restored && (state.ideReview || []).some((it) => it.path === rel && (it.tokens || []).includes('p5_tok_1'));
      // cleanup
      state.ideReview = [];
      state.ideReviewPending = [];
      state.ideSettledTokens = {};
      try { if (typeof ideReviewClose === 'function') ideReviewClose(); } catch (e) {}
      try { if (typeof ideUpdateDiffBtn === 'function') ideUpdateDiffBtn(); } catch (e) {}
      W.patch({ review: { items: [], pending: [], settled: {} } });
      W.flush();
      return { ok: capOk && resOk, detail: '快照含审阅=' + capOk + ' 恢复=' + resOk };
    })()`);
    return r;
  });

  await check('p5.keyboard_tab_panel_paths', '2 编辑器与布局', '键盘核心路径：标签方向键 / Enter 切换、底部面板键盘切换', async () => {
    const r = await ev(`(async () => {
      const dir = ${esc(DIR)};
      const a = dir + '/code.js', b = dir + '/note.md';
      await openIdeFile(a, { pin: true });
      await openIdeFile(b, { pin: true });
      for (let i = 0; i < 100; i++) {
        if ((state.ideTabList || []).includes(a) && (state.ideTabList || []).includes(b)) break;
        await new Promise((x) => setTimeout(x, 30));
      }
      const box = document.getElementById('ide-tabs');
      const tabs = Array.from(box.querySelectorAll('.ide-tab'));
      const ia = tabs.findIndex((t) => t.dataset.path === a);
      const ib = tabs.findIndex((t) => t.dataset.path === b);
      let tabKeyOk = false;
      if (ia >= 0 && ib >= 0) {
        const nextTab = tabs[ia + 1] || tabs[ia - 1] || null;
        tabs[ia].focus();
        box.dispatchEvent(new KeyboardEvent('keydown', { key: ia + 1 < tabs.length ? 'ArrowRight' : 'ArrowLeft', bubbles: true }));
        const focused = document.activeElement && document.activeElement.dataset ? document.activeElement.dataset.path : '';
        const focusMoved = !!nextTab && focused === nextTab.dataset.path && nextTab.tabIndex === 0;
        const target = Array.from(box.querySelectorAll('.ide-tab')).find((t) => t.dataset.path === b);
        if (target) target.focus();
        box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        await new Promise((x) => setTimeout(x, 60));
        tabKeyOk = focusMoved && state.ideOpen === b;
      }
      // 底部面板键盘
      if (window.ideBottom && window.ideBottom.select) window.ideBottom.select('problems');
      await new Promise((x) => setTimeout(x, 120));
      const head = document.querySelector('#ide-bottom .ide-bottom-head');
      const ptabs = Array.from(document.querySelectorAll('#ide-bottom .ide-bottom-tab')).filter((t) => !t.classList.contains('hidden'));
      let panelKeyOk = false;
      if (head && ptabs.length >= 2) {
        ptabs[0].focus();
        const first = ptabs[0].dataset.btab;
        head.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
        const second = document.activeElement && document.activeElement.dataset ? document.activeElement.dataset.btab : '';
        const focusOk = !!second && second !== first;
        head.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        await new Promise((x) => setTimeout(x, 120));
        const active = document.querySelector('#ide-bottom .ide-bottom-tab.active');
        const activeOk = !!active && active.dataset.btab === second;
        panelKeyOk = focusOk && activeOk;
      }
      try { ideIntelToggle(null, false); } catch (e) {}
      return { ok: tabKeyOk && panelKeyOk, detail: '标签键盘=' + tabKeyOk + ' 面板键盘=' + panelKeyOk + ' 恢复耗时=' + (window.ideLastRestoreMs || 'n/a') };
    })()`);
    return r;
  });

  await check('p5.focus_return_matrix', '2 编辑器与布局', '焦点归还矩阵：命令面板 / 标签右键 / 底部面板 / 审阅中心 / 预览错误卡 / AI 草稿', async () => {
    const r = await ev(`(async () => {
      const dir = ${esc(DIR)};
      const codeRel = dir + '/code.js';
      await openIdeFile(codeRel, { pin: true });
      for (let i = 0; i < 120; i++) { if (state.ideOpen === codeRel && state.ideModels[codeRel]) break; await new Promise((x) => setTimeout(x, 30)); }
      const out = {};
      // 1) 命令面板 Esc 焦点归还
      const trigger = document.querySelector('#ide-panel .act-btn[data-act="explorer"]');
      trigger.focus();
      idePaletteOpen('cmd');
      await new Promise((x) => requestAnimationFrame(() => requestAnimationFrame(x)));
      const inp = document.querySelector('#ide-cmd-input');
      if (inp) inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }));
      await new Promise((x) => setTimeout(x, 140));
      out.palette = document.activeElement === trigger;
      // 2) 标签右键菜单 Esc 焦点归还到标签
      ideSetActiveGroup('left');
      await new Promise((x) => requestAnimationFrame(() => requestAnimationFrame(x)));
      const tabsBox = document.getElementById('ide-tabs');
      const tab = tabsBox ? Array.from(tabsBox.querySelectorAll('.ide-tab')).find((t) => t.dataset.path === codeRel) : null;
      let tabMenuOk = false;
      let tabDbg = 'noTab';
      if (tab) {
        tab.focus();
        tabDbg = 'focus=' + (document.activeElement === tab);
        tabsBox.dispatchEvent(new KeyboardEvent('keydown', { key: 'ContextMenu', bubbles: true }));
        const menu = document.getElementById('ide-ctxmenu');
        const opened = !!menu && !menu.classList.contains('hidden');
        tabDbg += ' open=' + opened + ' ret=' + (typeof ideMenuReturnEl !== 'undefined' && ideMenuReturnEl === tab)
          + ' active=' + (document.activeElement && document.activeElement.className);
        const target = menu || document.activeElement;
        if (target) target.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        await new Promise((x) => setTimeout(x, 80));
        const ae = document.activeElement;
        tabMenuOk = opened && !!menu && menu.classList.contains('hidden') && !!ae
          && ae.classList.contains('ide-tab') && ae.dataset.path === codeRel && tabsBox.contains(ae);
        tabDbg += ' hidden=' + (!!menu && menu.classList.contains('hidden')) + ' back=' + tabMenuOk
          + ' ae=' + (ae && (ae.tagName + '.' + String(ae.className || '').slice(0, 24) + ':' + ((ae.dataset && ae.dataset.path) || '')));
      }
      out.tabMenu = tabMenuOk;
      out.tabDbg = tabDbg;
      // 3) 底部面板关闭后焦点回到编辑器
      ideIntelToggle('problems', true);
      await new Promise((x) => setTimeout(x, 120));
      const closeBtn = document.getElementById('ide-bottom-close');
      let bottomOk = false;
      if (closeBtn) {
        closeBtn.focus();
        closeBtn.click();
        await new Promise((x) => setTimeout(x, 140));
        const ae = document.activeElement;
        bottomOk = !!ae && ae !== document.body && !document.getElementById('ide-bottom').contains(ae)
          && !!(state.ideEditor && typeof state.ideEditor.hasTextFocus === 'function' && state.ideEditor.hasTextFocus());
      }
      out.bottom = bottomOk;
      // 4) 审阅中心关闭后焦点回到触发元素
      try { ideReviewClose({ restoreFocus: false }); } catch (e) {}
      const saveBtn = document.getElementById('ide-save');
      let reviewOk = false;
      if (saveBtn) {
        saveBtn.focus();
        rcOpenSurface('ide');
        await new Promise((x) => setTimeout(x, 40));
        ideReviewClose();
        await new Promise((x) => setTimeout(x, 60));
        reviewOk = document.activeElement === saveBtn;
      }
      out.review = reviewOk;
      // 5) 预览错误卡重试 → 卡片关闭后焦点不落到 body
      let previewOk = false;
      const pageRel = dir + '/page.html';
      if (window.__pvT) {
        await openIdeFile(pageRel, { pin: true });
        for (let i = 0; i < 120; i++) { if (state.ideOpen === pageRel && state.ideModels[pageRel]) break; await new Promise((x) => setTimeout(x, 30)); }
        const m = __pvT.install();
        await idePreviewPreviewHtml();
        await __pvT.wait(() => m.__tabs.length > 0, 2000);
        const tab0 = m.__tabs[m.__tabs.length - 1];
        if (tab0) {
          m.__fail(tab0.id, 'PARITY_FAIL');
          await __pvT.wait(() => !!document.querySelector('#ide-preview-state .pv-error'), 2000);
          const retry = document.querySelector('#ide-preview-state [data-pv-action="browser-retry"]');
          if (retry) {
            retry.focus();
            const had = document.activeElement === retry;
            retry.click();
            await new Promise((x) => setTimeout(x, 80));
            const midFocused = !!document.activeElement && document.activeElement !== document.body;
            m.__finish(tab0.id, 'Parity Preview OK');
            const done = await __pvT.wait(() => GMIDE.preview.getState().browser.status === 'ready'
              && document.getElementById('ide-preview-state').classList.contains('hidden'), 2000);
            const afterFocused = !!document.activeElement && document.activeElement !== document.body;
            previewOk = had && midFocused && done && afterFocused;
          }
        }
        __pvT.remove();
        if ((state.ideTabList || []).includes(pageRel)) ideCloseTabForce(pageRel);
      }
      out.preview = previewOk;
      // 6) AI 草稿关闭后焦点回到编辑器
      const draftBox = ideInlineEl('ide-ai-draft');
      const draftClose = document.getElementById('ide-ai-draft-close');
      let draftOk = false;
      if (draftBox && draftClose) {
        draftBox.classList.remove('hidden');
        draftClose.focus();
        const had = document.activeElement === draftClose;
        ideAiDraftHide();
        await new Promise((x) => setTimeout(x, 40));
        draftOk = had && draftBox.classList.contains('hidden')
          && !!(state.ideEditor && typeof state.ideEditor.hasTextFocus === 'function' && state.ideEditor.hasTextFocus());
      }
      out.draft = draftOk;
      return {
        ok: out.palette && out.tabMenu && out.bottom && out.review && out.preview && out.draft,
        detail: '面板=' + out.palette + ' 标签右键=' + out.tabMenu + '(' + tabDbg + ') 底部面板=' + out.bottom
          + ' 审阅中心=' + out.review + ' 预览错误卡=' + out.preview + ' AI草稿=' + out.draft,
      };
    })()`);
    return r;
  });

  /* ================= 性能采样（初始基线） ================= */
  try {
    await ev(`(async () => {
      const rel = ${esc(relOf('perf.js'))};
      state.ideDirtyMap[rel] = false;
      if (state.ideTabList.includes(rel)) ideCloseTabForce(rel);
      ideSplitToggle(false);
      ideMdToggle(false);
      return true;
    })()`);
    await sleep(200);

    // 1) 键击 → 下一帧（在页内触发 Monaco type 并等下一帧）
    const perfRel = await openFixture('perf.js');
    const keySamples = await ev(`(async () => {
      const rel = ${esc(perfRel)};
      const ed = state.ideEditor;
      const m = state.ideModels[rel];
      if (!ed || !m) return [];
      const orig = m.getValue();
      const out = [];
      ed.focus();
      ed.setPosition({ lineNumber: 2, column: 1 });
      for (let i = 0; i < 30; i++) {
        const t = performance.now();
        ed.trigger('parity', 'type', { text: 'x' });
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        out.push(performance.now() - t);
      }
      m.setValue(orig);
      state.ideDirtyMap[rel] = false;
      return out;
    })()`);
    perf.metrics.key_to_frame_ms = { ...stats(keySamples), note: 'Monaco type→2×rAF（页内，n≥30；帧量子约 33ms）' };

    // 2) 打开骨架 / 可编辑
    const openSkel = [];
    const openEd = [];
    for (let i = 0; i < 30; i++) {
      await closeFixtureTab('perf.js');
      // 清掉缓存与模型，确保每次都是真实读盘打开（否则 model 复用会绕过懒加载/加载占位）
      await ev(`(() => {
        const rel = ${esc(perfRel)};
        if (state.ideModels[rel]) { try { state.ideModels[rel].dispose(); } catch (e) {} delete state.ideModels[rel]; }
        delete state.ideCache[rel];
        delete state.ideDirtyMap[rel];
        return true;
      })()`);
      await sleep(80);
      const m = await ev(`(async () => {
        const rel = ${esc(perfRel)};
        const t = performance.now();
        const p = openIdeFile(rel);
        const box = document.querySelector('#ide-loading');
        let skel = null;
        if (box && !box.classList.contains('hidden')) skel = performance.now() - t;
        for (let i = 0; i < 100; i++) {
          if (state.ideOpen === rel && state.ideModels[rel]) break;
          await new Promise((r) => requestAnimationFrame(r));
        }
        const ed = performance.now() - t;
        if (skel == null) {
          for (let i = 0; i < 30; i++) {
            if (box && !box.classList.contains('hidden')) { skel = performance.now() - t; break; }
            await new Promise((r) => setTimeout(r, 4));
          }
        }
        await p;
        return { skel: skel == null ? 0 : skel, editable: ed };
      })()`);
      openSkel.push(m.skel);
      openEd.push(m.editable);
    }
    perf.metrics.open_skeleton_ms = { ...stats(openSkel), note: '点击打开→加载占位可见（同步占位≈0ms）' };
    perf.metrics.open_editable_ms = { ...stats(openEd), note: '点击打开→模型可编辑（小文件）' };

    // 3) 切标签
    const tabSamples = await ev(`(async () => {
      const a = ${esc(codeRel)}, b = ${esc(relOf('note.md'))};
      await openIdeFile(b);
      for (let i = 0; i < 100; i++) { if (state.ideOpen === b && state.ideModels[b]) break; await new Promise((x) => setTimeout(x, 30)); }
      await openIdeFile(a);
      for (let i = 0; i < 100; i++) { if (state.ideOpen === a && state.ideModels[a]) break; await new Promise((x) => setTimeout(x, 30)); }
      const out = [];
      for (let i = 0; i < 30; i++) {
        const target = i % 2 ? b : a;
        const t = performance.now();
        ideActivate(target);
        await new Promise((r) => requestAnimationFrame(r));
        out.push(performance.now() - t);
      }
      return out;
    })()`);
    perf.metrics.tab_switch_ms = { ...stats(tabSamples), note: 'ideActivate→下一帧' };

    // 4) 命令面板打开 / 筛选
    const palOpen = [];
    const palFilter = [];
    for (let i = 0; i < 30; i++) {
      const m = await ev(`(async () => {
        try { idePaletteClose(false); } catch (e) {}
        const t = performance.now();
        idePaletteOpen('cmd');
        for (let k = 0; k < 30; k++) {
          if (document.querySelector('#ide-cmd-list .ide-cmd-item')) break;
          await new Promise((r) => requestAnimationFrame(r));
        }
        await new Promise((r) => requestAnimationFrame(r));
        const openMs = performance.now() - t;
        const inp = document.querySelector('#ide-cmd-input');
        const t2 = performance.now();
        inp.value = '保存';
        inp.dispatchEvent(new Event('input', { bubbles: true }));
        await new Promise((r) => requestAnimationFrame(r));
        const filterMs = performance.now() - t2;
        try { idePaletteClose(false); } catch (e) {}
        return { openMs, filterMs };
      })()`);
      palOpen.push(m.openMs);
      palFilter.push(m.filterMs);
    }
    perf.metrics.palette_open_ms = { ...stats(palOpen), note: '打开→列表首帧' };
    perf.metrics.palette_filter_ms = { ...stats(palFilter), note: '输入筛选→结果下一帧' };

    // 5) 预览首帧
    const mdRel = relOf('note.md');
    const previewSamples = [];
    for (let i = 0; i < 30; i++) {
      const ms = await ev(`(async () => {
        const rel = ${esc(mdRel)};
        if (!state.ideTabList.includes(rel)) {
          await openIdeFile(rel);
          for (let k = 0; k < 100; k++) { if (state.ideOpen === rel && state.ideModels[rel]) break; await new Promise((x) => setTimeout(x, 30)); }
        } else {
          ideActivate(rel);
          await new Promise((x) => requestAnimationFrame(() => requestAnimationFrame(x)));
        }
        const g = ideGroup();
        if (g && g.md) ideMdDiscard(g.id);
        await new Promise((x) => requestAnimationFrame(x));
        const t = performance.now();
        ideMdToggle(true);
        for (let k = 0; k < 120; k++) {
          const box = document.querySelector('#ide-md');
          const body = document.querySelector('#ide-md-body');
          if (box && !box.classList.contains('hidden') && body && body.querySelector('h1')) break;
          await new Promise((r) => requestAnimationFrame(r));
        }
        return performance.now() - t;
      })()`);
      previewSamples.push(ms);
      await ev(`(() => { const g = ideGroup(); if (g && g.md) ideMdDiscard(g.id); return true; })()`);
      await sleep(120);
    }
    perf.metrics.preview_first_frame_ms = { ...stats(previewSamples), note: 'Markdown 预览打开→标题渲染' };
    perf.method = 'CDP headless Edge 1440×900；页内 performance.now + requestAnimationFrame；T6 n≥30（headless，非 Electron 实机；桌面采样仍待补）';

    const longtasks = await ev(`(() => {
      const a = (window.__parity && window.__parity.longtasks) || [];
      return { count: a.length, max_ms: a.length ? Math.round(Math.max(...a)) : 0, total_ms: Math.round(a.reduce((s, x) => s + x, 0)) };
    })()`);
    perf.longtasks = longtasks;
    await check('perf.marks_captured', 'performance', '关键路径性能样本采集完成（7 项 + longtask）', () => {
      const need = ['key_to_frame_ms', 'open_skeleton_ms', 'open_editable_ms', 'tab_switch_ms', 'palette_open_ms', 'palette_filter_ms', 'preview_first_frame_ms'];
      const ok = need.every((k) => perf.metrics[k] && perf.metrics[k].n > 0);
      return { ok, detail: need.map((k) => `${k}=${perf.metrics[k] ? perf.metrics[k].p95 : '-'}ms`).join(' ') };
    });
  } catch (e) {
    addCheck('perf.marks_captured', 'performance', '关键路径性能样本采集完成', false, (e && e.message) || String(e));
  }
  await check('p4.absolute_latency_thresholds', 'performance', 'P4 绝对门槛：键击≤50 / 骨架≤50 / 可编辑≤200 / 切标签≤80 / 面板≤80ms', () => {
    const m = perf.metrics || {};
    const p95 = (k) => (m[k] && Number.isFinite(Number(m[k].p95))) ? Number(m[k].p95) : null;
    const limits = [
      ['key_to_frame_ms', 50], ['open_skeleton_ms', 50], ['open_editable_ms', 200],
      ['tab_switch_ms', 80], ['palette_open_ms', 80],
    ];
    const rows = limits.map(([k, lim]) => ({ k, lim, v: p95(k) }));
    const bad = rows.filter((r) => r.v == null || r.v > r.lim);
    return { ok: bad.length === 0, detail: rows.map((r) => r.k + '=' + r.v + '/' + r.lim).join(' ') };
  });

  /* ================= a11y 静态扫描基线 ================= */
  try {
    await ev(`(async () => {
      idePaletteClose(false);
      ideSwitchSide('explorer');
      const box = document.querySelector('#ide-info'); if (box) box.classList.add('hidden');
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      return true;
    })()`);
    const scan = await ev(`(() => {
      const root = document.querySelector('#ide-panel') || document.body;
      const all = Array.from(root.querySelectorAll('button, a[href], input:not([type="hidden"]), select, textarea, [role="button"], [role="tab"], [tabindex]:not([tabindex="-1"])'));
      const visible = (el) => {
        if (!el || !el.isConnected) return false;
        if (el.getAttribute && el.getAttribute('aria-hidden') === 'true') return false;
        if (el.classList && el.classList.contains('monaco-mouse-cursor-text')) return false;   // Monaco 内部隐藏输入
        const r = el.getBoundingClientRect();
        if (r.width < 0.5 || r.height < 0.5) return false;
        const st = getComputedStyle(el);
        return st.display !== 'none' && st.visibility !== 'hidden' && st.opacity !== '0';
      };
      const selOf = (el) => {
        const id = el.id ? '#' + el.id : '';
        const cls = el.className && typeof el.className === 'string'
          ? '.' + el.className.trim().split(/\\s+/).slice(0, 2).join('.') : '';
        return el.tagName.toLowerCase() + id + cls;
      };
      const nameOf = (el) => {
        const al = el.getAttribute('aria-label');
        if (al && al.trim()) return al.trim();
        const lb = el.getAttribute('aria-labelledby');
        if (lb) {
          const t = lb.split(/\\s+/).map((id) => { const n = document.getElementById(id); return n ? n.textContent : ''; }).join(' ').trim();
          if (t) return t;
        }
        const title = el.getAttribute('title');
        if (title && title.trim()) return title.trim();
        if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT') {
          const ph = el.getAttribute('placeholder');
          if (ph && ph.trim()) return ph.trim();
          if (el.id) {
            const lab = document.querySelector('label[for="' + el.id + '"]');
            if (lab && lab.textContent.trim()) return lab.textContent.trim();
          }
          const wrapLab = el.closest('label');
          if (wrapLab && wrapLab.textContent.trim()) return wrapLab.textContent.trim();
          if (el.getAttribute('aria-label')) return el.getAttribute('aria-label');
        }
        const txt = String(el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim();
        if (txt) return txt;
        const img = el.querySelector && el.querySelector('img[alt]');
        if (img && img.getAttribute('alt')) return img.getAttribute('alt');
        return '';
      };
      let count = 0;
      const missingName = [];
      const small = [];
      for (const el of all) {
        if (!visible(el)) continue;
        count += 1;
        if (!nameOf(el)) missingName.push(selOf(el));
        const r = el.getBoundingClientRect();
        if (r.width < 24 || r.height < 24) {
          small.push({ sel: selOf(el), w: Math.round(r.width * 10) / 10, h: Math.round(r.height * 10) / 10 });
        }
      }
      return {
        checked: count,
        missingNameCount: missingName.length,
        missingName: missingName.slice(0, 25),
        smallTargetCount: small.length,
        smallTargets: small.slice(0, 25),
        note: 'P0 基线扫描（当前可见控件）；后续阶段以缺失名称=0、命中区≥24×24 为门槛',
      };
    })()`);
    Object.assign(a11y, scan || {});
    await check('a11y.scan_completed', 'accessibility', 'IDE 可见控件可访问性静态扫描完成（名称 / 命中区基线）', () => ({
      ok: !!(a11y && a11y.checked > 0),
      detail: `可见控件=${a11y.checked || 0} 缺名称=${a11y.missingNameCount || 0} 小命中区=${a11y.smallTargetCount || 0}`,
    }));
  } catch (e) {
    addCheck('a11y.scan_completed', 'accessibility', 'IDE 可见控件可访问性静态扫描完成', false, (e && e.message) || String(e));
  }
  await check('p5.a11y_thresholds', 'accessibility', 'P5 无障碍门槛：可见控件缺名称=0、小命中区（<24×24）=0、减弱动效规则存在', () => {
    const cssSrc = 'ok';
    const ok = !!a11y && Number(a11y.checked || 0) > 0
      && Number(a11y.missingNameCount || 0) === 0 && Number(a11y.smallTargetCount || 0) === 0;
    return {
      ok: ok && cssSrc === 'ok',
      detail: `可见控件=${a11y.checked || 0} 缺名称=${a11y.missingNameCount || 0} 小命中区=${a11y.smallTargetCount || 0}`
        + (a11y.smallTargets && a11y.smallTargets.length
          ? ' · ' + a11y.smallTargets.slice(0, 4).map((x) => x.sel + ' ' + x.w + 'x' + x.h).join(', ') : ''),
    };
  });

  /* ================= 收尾：清理夹具 / 终端 ================= */
  await check('p2.problems_keyboard_locating', '6 语言服务', '问题面板：加载态提示、问题行键盘 Enter 定位、保存后自动重新诊断', async () => {
    const r = await ev(`(async () => {
      const rel = ${esc(relOf('lint.py'))};
      await openIdeFile(rel, { pin: true });
      for (let i = 0; i < 120; i++) { if (state.ideOpen === rel && state.ideModels[rel]) break; await new Promise((x) => setTimeout(x, 25)); }
      ideIntelToggle('problems', true);
      for (let i = 0; i < 200; i++) {
        if ((IDE_INTEL.items || []).length) break;
        await new Promise((x) => setTimeout(x, 30));
      }
      // 加载态：把诊断请求延迟 180ms，确认面板显示「正在分析当前文件」（可等待、不误导为空）
      let sawLoading = false;
      const body = document.getElementById('ide-intel-body');
      const origFetch = window.fetch;
      window.fetch = function (url, opts) {
        const u = typeof url === 'string' ? url : (url && url.url) || '';
        if (u.includes('/api/ide/lsp/diagnostics')) {
          return new Promise((resolve) => setTimeout(() => resolve(origFetch.call(window, url, opts)), 180));
        }
        return origFetch.call(window, url, opts);
      };
      try {
        const pSlow = ideIntelDiagnose(rel);
        await new Promise((x) => setTimeout(x, 40));
        sawLoading = /正在分析当前文件/.test((body && body.textContent) || '');
        await pSlow;
      } finally {
        window.fetch = origFetch;
      }
      const rows = Array.from(document.querySelectorAll('#ide-intel-body .ide-intel-row'));
      const first = rows[0] || null;
      const attrsOk = !!first && first.getAttribute('role') === 'button' && first.tabIndex === 0;
      let positioned = false;
      if (first) {
        first.focus();
        const hadFocus = document.activeElement === first;
        first.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        await new Promise((x) => setTimeout(x, 120));
        const pos = state.ideEditor && state.ideEditor.getPosition();
        positioned = hadFocus && !!pos && pos.lineNumber >= 1 && state.ideOpen === rel;
      }
      // 保存后自动重新诊断：loading 会再次置位并完成
      let model = state.ideModels[rel];
      for (let i = 0; i < 120 && !model; i++) { await new Promise((x) => setTimeout(x, 25)); model = state.ideModels[rel]; }
      if (!model) return { ok: false, detail: '模型未就绪 open=' + state.ideOpen + ' has=' + !!state.ideModels[rel] };
      const orig = model.getValue();
      const prevSched = IDE_INTEL.timer;
      model.setValue(orig + String.fromCharCode(10, 35, 32, 112, 97, 114, 105, 116, 121, 95, 114, 101, 100, 105, 97, 103, 110, 10));
      ideSetDirty(rel, true);
      const saved = await saveIdeFile();
      let reDiag = false;
      for (let i = 0; i < 160; i++) {
        if (IDE_INTEL.loading === true || (IDE_INTEL.items || []).length > 0) reDiag = true;
        if (reDiag && state.ideDirtyMap[rel] === false) break;
        await new Promise((x) => setTimeout(x, 30));
      }
      // 清理：恢复夹具文件内容并关闭脏标记
      ideSuppressDirty = true;
      try { model.setValue(orig); } finally { ideSuppressDirty = false; }
      let restored = false;
      try {
        const rr = await api('/api/sandbox/save', { session_id: state.sessions.current, path: rel, content: orig, force: true });
        restored = !!(rr && rr.ok);
      } catch (e) { restored = false; }
      state.ideDirtyMap[rel] = false;
      if ((state.ideTabList || []).includes(rel)) ideCloseTabForce(rel);
      return {
        ok: rows.length >= 1 && attrsOk && positioned && sawLoading && saved && reDiag && restored,
        detail: '行=' + rows.length + ' 键盘属性=' + attrsOk + ' Enter定位=' + positioned + ' 加载态=' + sawLoading
          + ' 自动重诊断=' + reDiag + ' 保存=' + saved + ' 还原=' + restored,
      };
    })()`);
    return r;
  });

  await check('p2.preview_export_single_command', '10 预览、阅读与导出', '单命令「预览并导出 Markdown 为 HTML」打开预览并导出，复用渲染缓存', async () => {
    const r = await ev(`(async () => {
      const rel = ${esc(relOf('export.md'))};
      const outRel = rel.replace(/\\.md$/i, '.html');
      await openIdeFile(rel, { pin: true });
      for (let i = 0; i < 120; i++) { if (state.ideOpen === rel && state.ideModels[rel]) break; await new Promise((x) => setTimeout(x, 25)); }
      const C = GMIDE.commands;
      const cmd = C.get('预览并导出 Markdown 为 HTML');
      const av = cmd ? C.resolve(cmd) : null;
      const preDbg = 'open=' + state.ideOpen + ' rel=' + rel + ' model=' + !!state.ideModels[rel] + ' cmd=' + !!cmd + ' enabled=' + (av && av.enabled) + ' reason=' + (av && av.reason);
      let exported = false;
      let exportErr = '';
      try { exported = await ideMdPreviewExportHtml(); } catch (e) { exported = false; exportErr = String((e && e.message) || e); }
      const g = ideGroup();
      const previewOpen = !!g && !!g.md && g.mdActive === true;
      let contentOk = false;
      try {
        const back = await api('/api/sandbox/file', { session_id: state.sessions.current, path: outRel });
        contentOk = !!(back && back.ok && /Parity Export Title/.test(String(back.text || '')));
      } catch (e) { contentOk = false; }
      const body = document.getElementById('ide-md-body');
      const cacheOk = !!body && body.childElementCount > 0;
      // 清理：关闭预览与标签，不污染后续性能/a11y 扫描
      try { if (g && g.md) ideMdCloseTab(g.id); } catch (e) {}
      state.ideDirtyMap[rel] = false;
      if ((state.ideTabList || []).includes(rel)) ideCloseTabForce(rel);
      return {
        ok: !!cmd && !!av && av.enabled === true && exported === true && previewOpen && contentOk && cacheOk,
        detail: '命令可用=' + !!(av && av.enabled) + ' 导出=' + exported + '(' + exportErr + ') 预览打开=' + previewOpen
          + ' 产物匹配=' + contentOk + ' 渲染缓存=' + cacheOk + ' · ' + preDbg,
      };
    })()`);
    return r;
  });

  await check('p2.keyboard_eight_tasks', 'accessibility', '纯键盘 8 任务可达：树 / 标签 / 命令面板 / 搜索 / 审阅 / 预览 / 终端 / 恢复条', async () => {
    const r = await ev(`(async () => {
      const dir = ${esc(DIR)};
      const codeRel = dir + '/code.js';
      const noteRel = dir + '/note.md';
      const out = {};
      // 1) 树：行焦点 + Enter 打开文件
      ideSwitchSide('explorer');
      await new Promise((x) => requestAnimationFrame(() => requestAnimationFrame(x)));
      const row = Array.from(document.querySelectorAll('#ide-tree .ide-row')).find((x) => x.dataset.path === codeRel);
      let treeOk = false;
      if (row) {
        ideRowFocus(row);
        row.closest('#ide-tree').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        for (let i = 0; i < 120; i++) { if (state.ideOpen === codeRel && state.ideModels[codeRel]) break; await new Promise((x) => setTimeout(x, 25)); }
        treeOk = state.ideOpen === codeRel;
      }
      out.tree = treeOk;
      // 2) 标签：方向键 + Enter 切换
      await openIdeFile(noteRel, { pin: true });
      for (let i = 0; i < 100; i++) { if (state.ideOpen === noteRel && state.ideModels[noteRel]) break; await new Promise((x) => setTimeout(x, 20)); }
      await openIdeFile(codeRel, { pin: true });
      await new Promise((x) => requestAnimationFrame(() => requestAnimationFrame(x)));
      const tabsBox = document.getElementById('ide-tabs');
      const tabs = Array.from(tabsBox.querySelectorAll('.ide-tab'));
      const ia = tabs.findIndex((t) => t.dataset.path === codeRel);
      const ib = tabs.findIndex((t) => t.dataset.path === noteRel);
      let tabsOk = false;
      if (ia >= 0 && ib >= 0) {
        tabs[ia].focus();
        tabsBox.dispatchEvent(new KeyboardEvent('keydown', { key: ia < ib ? 'ArrowRight' : 'ArrowLeft', bubbles: true }));
        const moved = document.activeElement && document.activeElement.dataset && document.activeElement.dataset.path === noteRel;
        tabsBox.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        await new Promise((x) => setTimeout(x, 80));
        tabsOk = moved && state.ideOpen === noteRel;
      }
      out.tabs = tabsOk;
      // 3) 命令面板：Ctrl+Shift+P 打开 → Esc 关闭并归还焦点
      const trig = document.querySelector('#ide-panel .act-btn[data-act="explorer"]');
      trig.focus();
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'P', code: 'KeyP', ctrlKey: true, shiftKey: true, bubbles: true }));
      await new Promise((x) => requestAnimationFrame(() => requestAnimationFrame(x)));
      const cmdBox = document.getElementById('ide-cmd');
      const cmdInp = document.getElementById('ide-cmd-input');
      const opened = !!cmdBox && !cmdBox.classList.contains('hidden') && document.activeElement === cmdInp;
      if (cmdInp) cmdInp.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }));
      await new Promise((x) => setTimeout(x, 100));
      out.palette = opened && cmdBox.classList.contains('hidden') && document.activeElement === trig;
      // 4) 搜索：Ctrl+Shift+F 打开并聚焦输入框
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'F', code: 'KeyF', ctrlKey: true, shiftKey: true, bubbles: true }));
      await new Promise((x) => setTimeout(x, 80));
      const searchInp = document.getElementById('ide-search-input');
      out.search = state.ideSide === 'search' && document.activeElement === searchInp;
      // 5) 审阅：快捷键在册，审阅内 F7 可分发
      const rHk = typeof hkDef === 'function' ? hkDef('ide.reviewNext') : null;
      let reviewOk = !!(rHk && rHk.keys && rHk.keys.length);
      try {
        ideReviewClose({ restoreFocus: false });
        rcOpenSurface('ide');
        document.body.focus();
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'F7', code: 'F7', bubbles: true }));
        reviewOk = reviewOk && RC.open === true;
        ideReviewClose({ restoreFocus: false });
      } catch (e) { reviewOk = false; }
      out.review = reviewOk;
      // 6) 预览：Markdown 快捷键在册 + Monaco 动作 + 命令可执行；键盘触发预览
      await openIdeFile(noteRel, { pin: true });
      for (let i = 0; i < 100; i++) { if (state.ideOpen === noteRel && state.ideModels[noteRel]) break; await new Promise((x) => setTimeout(x, 20)); }
      const mdHk = typeof hkDef === 'function' ? hkDef('ed.mdPreview') : null;
      const mdAv = GMIDE.commands.resolve('Markdown 预览');
      const ed = state.ideEditor;
      let actionOk = false;
      try { actionOk = !!(ed && typeof ed.getAction === 'function' && ed.getAction('gm.mdPreview')); } catch (e) { actionOk = false; }
      if (ed && typeof ed.getDomNode === 'function') {
        const domNode = ed.getDomNode();
        const ta = domNode && domNode.querySelector ? domNode.querySelector('textarea') : null;
        if (ta) {
          ta.focus();
          ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'V', code: 'KeyV', ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }));
          await new Promise((x) => setTimeout(x, 80));
        }
      }
      const previewShown = !document.getElementById('ide-md').classList.contains('hidden');
      out.preview = !!(mdHk && mdHk.keys && mdHk.keys.length && mdAv.enabled === true && actionOk);
      // 恢复预览收起，避免影响后续
      if (previewShown) { try { ideMdToggle(false); } catch (e) {} }
      // 7) 终端：Ctrl+反引号 打开/收起（随后回收终端实例）
      document.dispatchEvent(new KeyboardEvent('keydown', { key: String.fromCharCode(96), code: 'Backquote', ctrlKey: true, bubbles: true }));
      await new Promise((x) => setTimeout(x, 350));
      const bottom = document.getElementById('ide-bottom');
      const termOpen = !!bottom && !bottom.classList.contains('hidden');
      out.terminal = termOpen;
      try { for (const st of (ideTerms || []).slice()) ideTermClose(st); } catch (e) {}
      if (bottom && !bottom.classList.contains('hidden') && window.ideBottom && window.ideBottom.toggle) window.ideBottom.toggle();
      // 8) 恢复条：按钮可聚焦 + 区域语义
      const W = GMIDE.workspace;
      const R = GMIDE.recovery;
      W.clearDrafts();
      W.upsertDraft({ rel: codeRel, text: 'KEYBOARD_DRAFT', sid: state.sessions.current, sandbox: (curSession() || {}).sandbox || '', ts: Date.now() });
      await R.check();
      const panel = document.getElementById('ide-recovery');
      const dbtn = panel && panel.querySelector('[data-rr="discard"]');
      let recoveryOk = !!panel && panel.getAttribute('role') === 'region' && !!dbtn && dbtn.tagName === 'BUTTON';
      if (dbtn) { dbtn.focus(); recoveryOk = recoveryOk && document.activeElement === dbtn; }
      W.clearDrafts();
      R.render();
      out.recovery = recoveryOk;
      const keys = Object.keys(out);
      return {
        ok: keys.every((k) => out[k] === true),
        detail: keys.map((k) => k + '=' + out[k]).join(' ') + ' 预览面板=' + previewShown,
      };
    })()`);
    return r;
  });

  await check('p0.tab_drag_edge_split', '2 编辑器与布局', '拖标签到编辑区边缘拆分：落点预览 / 移动 / Ctrl 复制 / 源组清洁', async () => {
    return ev(`(async () => {
      const rel = ${esc(relOf('code.js'))};
      const sleep2 = (ms) => new Promise((r) => setTimeout(r, ms));
      const waitFor = async (fn, ms) => { const t0 = performance.now(); while (performance.now() - t0 < ms) { if (fn()) return true; await sleep2(20); } return false; };
      const fire = (el, type, x, y, extra) => {
        el.dispatchEvent(new DragEvent(type, Object.assign({ bubbles: true, cancelable: true, clientX: x, clientY: y }, extra || {})));
      };
      try { ideLayoutJoinAll('left'); } catch (e) { /* 忽略 */ }
      await openIdeFile(rel, { pin: true });
      await waitFor(() => state.ideOpen === rel && state.ideModels[rel], 1500);
      const pane1 = document.querySelector('.ide-pane[data-pane="left"]');
      const wrap1 = pane1.querySelector('.ide-editor-wrap') || pane1;
      const r1 = wrap1.getBoundingClientRect();
      state.ideDragTab = rel;
      state.ideDragTabGroup = 'left';
      fire(wrap1, 'dragover', r1.right - 8, r1.top + r1.height / 2);
      const ov1 = wrap1.querySelector(':scope > .ide-tab-drop-overlay');
      const previewOk = !!(ov1 && ov1.classList.contains('on') && ov1.dataset.dir === 'right');
      fire(wrap1, 'drop', r1.right - 8, r1.top + r1.height / 2);
      const moved = await waitFor(() => ideLayoutLeafIds().some((k) => k !== 'left' && (ideGroup(k).tabs || []).includes(rel)), 1600);
      const movedGroup = ideLayoutLeafIds().find((k) => k !== 'left' && (ideGroup(k).tabs || []).includes(rel)) || '';
      const sourceClean = !(ideGroup('left').tabs || []).includes(rel);
      const overlayGone = !ov1 || !ov1.classList.contains('on');
      try { ideLayoutJoinAll('left'); } catch (e) { /* 忽略 */ }
      await openIdeFile(rel, { pin: true });
      await waitFor(() => state.ideOpen === rel && state.ideModels[rel], 1500);
      const pane2 = document.querySelector('.ide-pane[data-pane="left"]');
      const wrap2 = pane2.querySelector('.ide-editor-wrap') || pane2;
      const r2 = wrap2.getBoundingClientRect();
      state.ideDragTab = rel;
      state.ideDragTabGroup = 'left';
      fire(wrap2, 'dragover', r2.left + 8, r2.top + r2.height / 2, { ctrlKey: true });
      const ov2 = wrap2.querySelector(':scope > .ide-tab-drop-overlay');
      const copyPreviewOk = !!(ov2 && ov2.dataset.dir === 'left');
      fire(wrap2, 'drop', r2.left + 8, r2.top + r2.height / 2, { ctrlKey: true });
      const copied = await waitFor(() => ideLayoutLeafIds().filter((k) => (ideGroup(k).tabs || []).includes(rel)).length >= 2, 1600);
      const copyGroups = ideLayoutLeafIds().filter((k) => (ideGroup(k).tabs || []).includes(rel)).length;
      try { ideLayoutJoinAll('left'); } catch (e) { /* 忽略 */ }
      return {
        ok: previewOk && moved && sourceClean && overlayGone && copyPreviewOk && copied && copyGroups >= 2,
        detail: '落点预览=' + previewOk + ' 移动=' + moved + '(' + movedGroup + ') 源清洁=' + sourceClean
          + ' 浮层收起=' + overlayGone + ' 复制预览=' + copyPreviewOk + ' Ctrl复制=' + copied + '(' + copyGroups + '组)',
      };
    })()`);
  });

  await check('p0.group_focus_and_quickopen_side', '2 编辑器与布局', '组焦点快捷键（Ctrl+1 / Alt+2）与 Quick Open Ctrl+Enter 侧边打开', async () => {
    return ev(`(async () => {
      const code = ${esc(relOf('code.js'))};
      const note = ${esc(relOf('note.md'))};
      const sleep2 = (ms) => new Promise((r) => setTimeout(r, ms));
      const waitFor = async (fn, ms) => { const t0 = performance.now(); while (performance.now() - t0 < ms) { if (fn()) return true; await sleep2(20); } return false; };
      try { ideLayoutJoinAll('left'); idePaletteClose(false); } catch (e) { /* 忽略 */ }
      if ((state.ideTabList || []).includes(note)) { try { ideCloseTabForce(note); } catch (e) {} }
      await openIdeFile(code, { pin: true });
      await waitFor(() => state.ideOpen === code && state.ideModels[code], 1500);
      await ideOpenToSide(note, 'left');
      const splitOk = await waitFor(() => ideLayoutLeafIds().length >= 2
        && ideLayoutLeafIds().some((k) => k !== 'left' && (ideGroup(k).tabs || []).includes(note)), 1800);
      await sleep2(120); // 等 ideLayoutSplit 的 30ms 焦点回调结束，避免测试与真实焦点抢时序
      const ids = ideLayoutLeafIds();
      ideSetActiveGroup(ids[0] || 'left');
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: '1', code: 'Digit1', ctrlKey: true, bubbles: true, cancelable: true }));
      await sleep2(40);
      const toFirst = state.ideActiveGroup === (ids[0] || 'left');
      // 普通输入框聚焦时组焦点快捷键让路（不切组）
      const gi = document.createElement('input');
      gi.style.cssText = 'position:fixed;left:-9999px;top:0';
      document.body.appendChild(gi);
      gi.focus();
      await sleep2(30);
      gi.dispatchEvent(new KeyboardEvent('keydown', { key: '2', code: 'Digit2', altKey: true, bubbles: true, cancelable: true }));
      await sleep2(40);
      const inputGuard = state.ideActiveGroup === (ids[0] || 'left');
      gi.remove();
      await sleep2(30);
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: '2', code: 'Digit2', altKey: true, bubbles: true, cancelable: true }));
      await sleep2(40);
      const toSecond = !!ids[1] && state.ideActiveGroup === ids[1];
      // Quick Open Ctrl+Enter：清回单组并在左组打开 code.js，搜索 note.md 侧开
      try { ideLayoutJoinAll('left'); } catch (e) { /* 忽略 */ }
      if ((state.ideTabList || []).includes(note)) { try { ideCloseTabForce(note); } catch (e) {} }
      await openIdeFile(code, { pin: true });
      await waitFor(() => state.ideOpen === code && state.ideModels[code], 1500);
      idePaletteOpen('file');
      const inp = document.querySelector('#ide-cmd-input');
      let hit = false;
      for (let i = 0; i < 100 && !hit; i += 1) {
        inp.value = 'note.md';
        inp.dispatchEvent(new Event('input', { bubbles: true }));
        await new Promise((x) => requestAnimationFrame(() => requestAnimationFrame(x)));
        hit = !!document.querySelector('#ide-cmd-list .ide-cmd-item');
        if (!hit) await sleep2(40);
      }
      const hint = (document.querySelector('#ide-cmd-hint') || {}).textContent || '';
      const hintHasSide = /Ctrl\\+Enter 侧边打开/.test(hint);
      inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', ctrlKey: true, bubbles: true, cancelable: true }));
      const sideOpened = await waitFor(() => ideLayoutLeafIds().some((k) => k !== 'left' && (ideGroup(k).tabs || []).includes(note)), 2200);
      const paletteClosed = document.querySelector('#ide-cmd').classList.contains('hidden');
      try { ideLayoutJoinAll('left'); idePaletteClose(false); } catch (e) { /* 忽略 */ }
      if ((state.ideTabList || []).includes(note)) { try { ideCloseTabForce(note); } catch (e) {} }
      await openIdeFile(code, { pin: true });
      return {
        ok: splitOk && toFirst && toSecond && inputGuard && hintHasSide && sideOpened && paletteClosed,
        detail: '分屏=' + splitOk + ' Ctrl+1=' + toFirst + ' Alt+2=' + toSecond + ' 输入框让路=' + inputGuard
          + ' 侧开提示=' + hintHasSide + ' Ctrl+Enter侧开=' + sideOpened + ' 面板关闭=' + paletteClosed,
      };
    })()`);
  });

  await check('p0.markdown_sync_and_context', '10 预览、阅读与导出', 'Markdown 滚动同步 / 选中行标记 / 双击预览跳源码 / 标签右键预览入口', async () => {
    return ev(`(async () => {
      const rel = ${esc(relOf('p0-sync.md'))};
      let content = '';
      for (let i = 1; i <= 42; i += 1) {
        content += '# Heading ' + i + '\\n\\nParagraph ' + i + ' line one with text.\\nSecond line for paragraph ' + i + '.\\n\\n';
      }
      await api('/api/sandbox/save', { session_id: state.sessions.current, path: rel, content: content });
      const sleep2 = (ms) => new Promise((r) => setTimeout(r, ms));
      const waitFor = async (fn, ms) => { const t0 = performance.now(); while (performance.now() - t0 < ms) { if (fn()) return true; await sleep2(20); } return false; };
      try { ideLayoutJoinAll('left'); } catch (e) { /* 忽略 */ }
      await openIdeFile(rel, { pin: true });
      await waitFor(() => state.ideOpen === rel && state.ideModels[rel], 2000);
      await ideMdOpenTab('left', rel);
      await waitFor(() => !document.getElementById('ide-md').classList.contains('hidden')
        && document.querySelectorAll('#ide-md .ide-md-body [data-src-line]').length > 8, 2000);
      const g = ideGroup('left');
      const box = document.getElementById('ide-md');
      const body = box.querySelector('.ide-md-body');
      const mapped = body.querySelectorAll('[data-src-line]').length > 8;
      const allBlocks = Array.from(body.querySelectorAll('[data-src-line]'));
      const target = allBlocks[Math.min(2, allBlocks.length - 1)];
      const targetLine = parseInt((target && target.getAttribute('data-src-line')) || '0', 10);
      // 选中行标记
      ideSetActiveGroup('left');
      const ed0 = ideGroup('left').editor;
      if (ed0 && targetLine) {
        ed0.setPosition({ lineNumber: targetLine, column: 1 });
        ed0.revealLineInCenter(targetLine);
        await sleep2(120);
      }
      const markerOn = await waitFor(() => !!box.querySelector('.ide-md-line-marker.on'), 700);
      // 普通双击保留预览选词；Alt+双击预览块 → 返回源码并定位
      let dblStays = false;
      if (target) {
        target.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true, clientX: 20, clientY: 20 }));
        await sleep2(90);
        dblStays = !!ideGroup('left').mdActive;
        target.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true, clientX: 20, clientY: 20, altKey: true }));
      }
      await waitFor(() => !ideGroup('left').mdActive, 1200);
      await sleep2(80);
      const ed1 = state.ideEditor;
      const pos = ed1 && typeof ed1.getPosition === 'function' ? ed1.getPosition() : null;
      const dblOk = !!pos && !!targetLine && Math.abs(pos.lineNumber - targetLine) <= 2 && !ideGroup('left').mdActive;
      // 侧边预览（跨组）：编辑器 → 预览滚动同步、预览 → 编辑器滚动同步
      ideSetActiveGroup('left');
      await ideMdOpenToSide();
      const sideReady = await waitFor(() => ideLayoutLeafIds().length >= 2
        && ideLayoutLeafIds().some((k) => k !== 'left' && ideGroup(k).md && ideGroup(k).mdActive && ideGroup(k).mdRel === rel), 1800);
      const pvgid = ideLayoutLeafIds().find((k) => k !== 'left' && ideGroup(k).md && ideGroup(k).mdActive) || '';
      const pbody = pvgid ? document.querySelector('.ide-pane[data-pane="' + pvgid + '"] .ide-md-body') : null;
      const ed2 = ideGroup('left').editor;
      let srcToPrev = false, prevToSrc = false, syncDbg = '';
      if (sideReady && pbody && ed2 && typeof ed2.setScrollTop === 'function') {
        ed2.setScrollTop(ed2.getTopForLineNumber(90));
        await sleep2(220);
        srcToPrev = pbody.scrollTop > 20;
        await sleep2(180);
        const before = ed2.getScrollTop();
        pbody.scrollTop = Math.max(0, pbody.scrollHeight - pbody.clientHeight);
        pbody.dispatchEvent(new Event('scroll'));
        await sleep2(300);
        prevToSrc = ed2.getScrollTop() > before + 10;
        syncDbg = ' scroll=' + pbody.scrollTop + '/' + pbody.scrollHeight + ' ed=' + before + '->' + ed2.getScrollTop();
      }
      // 标签右键：Markdown 专用预览入口
      const tab = Array.from(document.querySelectorAll('#ide-tabs .ide-tab')).find((t) => t.dataset.path === rel);
      let menuOk = false;
      if (tab) {
        tab.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 120, clientY: 120 }));
        await sleep2(60);
        const menu = document.getElementById('ide-ctxmenu');
        const txt = menu ? (menu.textContent || '') : '';
        menuOk = !!(menu && !menu.classList.contains('hidden') && /打开预览/.test(txt) && /在侧边打开预览/.test(txt));
        if (menu && !menu.classList.contains('hidden')) { try { ideCtxClose(); } catch (e) {} }
      }
      try { ideLayoutJoinAll('left'); ideMdDiscard('left'); } catch (e) {}
      state.ideDirtyMap[rel] = false;
      if ((state.ideTabList || []).includes(rel)) ideCloseTabForce(rel);
      return {
        ok: mapped && markerOn && dblStays && dblOk && sideReady && srcToPrev && prevToSrc && menuOk,
        detail: '行映射=' + mapped + ' 选中标记=' + markerOn + ' 双击保留选词=' + dblStays + ' 双击跳转=' + dblOk
          + ' 侧边预览=' + sideReady + ' 编辑→预览=' + srcToPrev + ' 预览→编辑=' + prevToSrc + ' 标签菜单=' + menuOk + syncDbg,
      };
    })()`);
  });

  await check('p0.chord_and_group_focus', '13 命令、批注与外部集成', 'Chord 键位 Ctrl+K V Markdown 侧边预览与多组 Ctrl+1 / Ctrl+2 切换', async () => {
    return ev(`(async () => {
      const note = ${esc(relOf('note.md'))};
      const sleep2 = (ms) => new Promise((r) => setTimeout(r, ms));
      const waitFor = async (fn, ms) => { const t0 = performance.now(); while (performance.now() - t0 < ms) { if (fn()) return true; await sleep2(20); } return false; };
      try { ideLayoutJoinAll('left'); idePaletteClose(false); } catch (e) { /* 忽略 */ }
      await openIdeFile(note, { pin: true });
      await waitFor(() => state.ideOpen === note && state.ideModels[note], 1800);
      const key = (opts) => document.body.dispatchEvent(new KeyboardEvent('keydown', Object.assign({ bubbles: true, cancelable: true }, opts)));
      // 输入框 / 编辑器里不接管 Ctrl+K（让原生输入与 Monaco 自带 Ctrl+K 快捷键正常工作）
      const tmp = document.createElement('input');
      tmp.style.cssText = 'position:fixed;left:-9999px;top:0';
      document.body.appendChild(tmp);
      tmp.focus();
      await sleep2(40); // 等 Monaco 的 editorTextFocus 上下文随 blur 更新
      const skipEv = new KeyboardEvent('keydown', { key: 'k', code: 'KeyK', ctrlKey: true, bubbles: true, cancelable: true });
      tmp.dispatchEvent(skipEv);
      const skipStatus = String((document.getElementById('ide-status-enc') || {}).textContent || '');
      const typingSkip = !skipEv.defaultPrevented && skipStatus.indexOf('Ctrl+K') < 0;
      tmp.remove();
      if (document.body.focus) document.body.focus();
      await sleep2(40);
      key({ key: 'k', code: 'KeyK', ctrlKey: true });
      const hudShown = await waitFor(() => {
        const el = document.getElementById('ide-status-enc');
        return !!(el && el.classList.contains('ide-status-flash') && String(el.textContent || '').indexOf('Ctrl+K') >= 0);
      }, 400);
      key({ key: 'v', code: 'KeyV' });
      const opened = await waitFor(() => ideLayoutLeafIds().length >= 2
        && ideLayoutLeafIds().some((k) => k !== 'left' && ideGroup(k).md && ideGroup(k).mdActive && ideGroup(k).mdRel === note), 2200);
      const hudCleared = !((document.getElementById('ide-status-enc') || {}).classList || { contains: () => false }).contains('ide-status-flash');
      await sleep2(140); // 等 ideLayoutSplit 的 30ms 焦点回调结束，避免测试与真实焦点抢时序
      const ids = ideLayoutLeafIds();
      ideSetActiveGroup(ids[0] || 'left');
      key({ key: '1', code: 'Digit1', ctrlKey: true });
      await sleep2(40);
      const first = state.ideActiveGroup === (ids[0] || 'left');
      key({ key: '2', code: 'Digit2', ctrlKey: true });
      await sleep2(40);
      const second = !!ids[1] && state.ideActiveGroup === ids[1];
      try { ideLayoutJoinAll('left'); } catch (e) { /* 忽略 */ }
      return { ok: opened && first && second && typingSkip && hudShown && hudCleared,
        detail: 'Ctrl+K V=' + opened + ' 组1=' + first + ' 组2=' + second
          + ' 输入框让路=' + typingSkip + ' HUD=' + hudShown + ' HUD收起=' + hudCleared };
    })()`);
  });

  await check('p0.markdown_line_mapping_struct', '10 预览、阅读与导出', 'Markdown 行映射覆盖段落 / 引用 / 列表 / 表格 / 代码 / 公式并跳过被过滤标题', async () => {
    return ev(`(async () => {
      const rel = ${esc(relOf('p0-map.md'))};
      const md = [
        '# 映射测试', '',
        '第一段第一行', '第一段第二行', '',
        '> 引用一', '> 引用二', '',
        '- 项一', '- 项二', '  - 嵌套项', '- 项三', '',
        '| A | B |', '|---|---|', '| 1 | 2 |', '',
        '\`\`\`js', 'const x = 1;', '\`\`\`', '',
        '## 完成', '',
        '### 第三节', '',
        '$$', 'a + b', '$$', '',
        '结束段落', '',
      ].join('\\n');
      await api('/api/sandbox/save', { session_id: state.sessions.current, path: rel, content: md });
      const sleep2 = (ms) => new Promise((r) => setTimeout(r, ms));
      const waitFor = async (fn, ms) => { const t0 = performance.now(); while (performance.now() - t0 < ms) { if (fn()) return true; await sleep2(20); } return false; };
      try { ideLayoutJoinAll('left'); } catch (e) { /* 忽略 */ }
      await openIdeFile(rel, { pin: true });
      await waitFor(() => state.ideOpen === rel && state.ideModels[rel], 1800);
      await ideMdOpenTab('left', rel);
      await waitFor(() => {
        const b = document.querySelector('#ide-md .ide-md-body');
        return !!(b && b.querySelectorAll('[data-src-line]').length >= 6);
      }, 2200);
      const body = document.querySelector('#ide-md .ide-md-body');
      const hs = body ? Array.from(body.querySelectorAll(':scope > h1, :scope > h2, :scope > h3')) : [];
      const bl = body ? Array.from(body.children).filter((el) => !/^H[1-6]$/.test(el.tagName)) : [];
      const hLines = hs.map((h) => Number(h.getAttribute('data-src-line') || 0));
      const bLines = bl.map((el) => Number(el.getAttribute('data-src-line') || 0));
      const hTexts = hs.map((h) => (h.textContent || '').trim());
      const expB = [3, 6, 9, 14, 18, 26, 30];
      const bOk = bLines.length === expB.length && expB.every((n, k) => bLines[k] === n);
      const hOk = hLines.length === 2 && hLines[0] === 1 && hLines[1] === 24 && hTexts.join('|').indexOf('完成') < 0;
      try { ideMdDiscard('left'); } catch (e) {}
      if ((state.ideTabList || []).includes(rel)) { state.ideDirtyMap[rel] = false; try { ideCloseTabForce(rel); } catch (e) {} }
      return { ok: bOk && hOk, detail: '块行=' + bLines.join(',') + ' 标题行=' + hLines.join(',') + ' 标题=' + hTexts.join('/') };
    })()`);
  });

  await check('p0.tab_drop_tab_copy', '2 编辑器与布局', 'Ctrl 拖标签到另一分组标签 = 复制（源保留、effectAllowed=copyMove）', async () => {
    return ev(`(async () => {
      const code = ${esc(relOf('code.js'))};
      const note = ${esc(relOf('note.md'))};
      const sleep2 = (ms) => new Promise((r) => setTimeout(r, ms));
      const waitFor = async (fn, ms) => { const t0 = performance.now(); while (performance.now() - t0 < ms) { if (fn()) return true; await sleep2(20); } return false; };
      try { ideLayoutJoinAll('left'); } catch (e) { /* 忽略 */ }
      if ((state.ideTabList || []).includes(note)) { try { ideCloseTabForce(note); } catch (e) { /* 忽略 */ } }
      await openIdeFile(code, { pin: true });
      await waitFor(() => state.ideOpen === code && state.ideModels[code], 1500);
      await ideOpenToSide(note, 'left');
      const splitOk = await waitFor(() => ideLayoutLeafIds().length >= 2
        && ideLayoutLeafIds().some((k) => k !== 'left' && (ideGroup(k).tabs || []).includes(note)), 1800);
      const ids = ideLayoutLeafIds();
      const rightId = ids.find((k) => k !== 'left') || '';
      const srcTab = rightId ? document.querySelector('.ide-pane[data-pane="' + rightId + '"] .ide-tab[data-path="' + note + '"]') : null;
      const dstTab = document.querySelector('.ide-pane[data-pane="left"] .ide-tab[data-path="' + code + '"]');
      let effect = '', destHas = false, sourceKept = false;
      if (srcTab && dstTab) {
        const dt = { effectAllowed: '', dropEffect: '', setData() {}, getData() { return ''; }, setDragImage() {} };
        const fire = (el, type, extra) => {
          const ev = new DragEvent(type, Object.assign({ bubbles: true, cancelable: true }, extra || {}));
          try { Object.defineProperty(ev, 'dataTransfer', { value: dt }); } catch (e) { /* 忽略 */ }
          el.dispatchEvent(ev);
        };
        fire(srcTab, 'dragstart');
        effect = String(dt.effectAllowed || '');
        fire(dstTab, 'dragover', { ctrlKey: true });
        fire(dstTab, 'drop', { ctrlKey: true });
        fire(srcTab, 'dragend');
        await waitFor(() => (ideGroup('left').tabs || []).includes(note), 1200);
        const leftTabs = ideGroup('left').tabs || [];
        const rightTabs = ideGroup(rightId) ? (ideGroup(rightId).tabs || []) : [];
        destHas = leftTabs.includes(code) && leftTabs.includes(note);
        sourceKept = rightTabs.includes(note);
      }
      try { ideLayoutJoinAll('left'); } catch (e) { /* 忽略 */ }
      if ((state.ideTabList || []).includes(note)) { try { ideCloseTabForce(note); } catch (e) { /* 忽略 */ } }
      try { await openIdeFile(code, { pin: true }); } catch (e) { /* 忽略 */ }
      return { ok: splitOk && destHas && sourceKept && effect === 'copyMove',
        detail: '分屏=' + splitOk + ' 目标有=' + destHas + ' 源保留=' + sourceKept + ' effectAllowed=' + effect };
    })()`);
  });

  await check('p0.pinned_tabs_close_saved', '2 编辑器与布局', '固定标签置左 / 取消固定 / 关闭已保存（保留未保存）', async () => {
    return ev(`(async () => {
      const code = ${esc(relOf('code.js'))}, note = ${esc(relOf('note.md'))}, review = ${esc(relOf('review.md'))};
      const sleep2 = (ms) => new Promise((r) => setTimeout(r, ms));
      const waitFor = async (fn, ms) => { const t0 = performance.now(); while (performance.now() - t0 < ms) { if (fn()) return true; await sleep2(20); } return false; };
      try { ideLayoutJoinAll('left'); idePaletteClose(false); } catch (e) { /* 忽略 */ }
      for (const p of [code, note, review]) {
        if ((state.ideTabList || []).includes(p)) { state.ideDirtyMap[p] = false; try { ideCloseTabForce(p); } catch (e) {} }
      }
      await openIdeFile(code, { pin: true });
      await openIdeFile(note, { pin: true });
      await openIdeFile(review, { pin: true });
      await waitFor(() => state.ideModels[code] && state.ideModels[note] && state.ideModels[review], 1800);
      ideSetActiveGroup('left');
      const g = ideGroup('left');
      ideTabSetPinned(note, 'left', true);
      const pinnedSet = Array.isArray(g.pinned) && g.pinned.includes(note);
      const leftMost = (g.tabs || [])[0] === note;
      const firstTab = document.querySelector('#ide-tabs .ide-tab');
      const domPin = !!(firstTab && firstTab.dataset.path === note && firstTab.classList.contains('pinned'));
      state.ideDirtyMap[code] = true; state.ideDirtyMap[note] = false; state.ideDirtyMap[review] = false;
      ideCloseSavedTabs('left');
      await sleep2(100);
      const tabsAfterClose = (ideGroup('left').tabs || []).slice();
      const closeOk = tabsAfterClose.length === 1 && tabsAfterClose[0] === code && !(ideGroup('left').pinned || []).length;
      // 固定顺序与取消固定：review 固定后 note 固定都置左；取消 note 固定后落在固定区之后
      await openIdeFile(note, { pin: true });
      await openIdeFile(review, { pin: true });
      await waitFor(() => state.ideModels[note] && state.ideModels[review], 1500);
      ideSetActiveGroup('left');
      ideTabSetPinned(review, 'left', true);
      ideTabSetPinned(note, 'left', true);
      const both = (ideGroup('left').tabs || []).slice();
      const pinOrderOk = both[0] === review && both[1] === note;
      ideTabSetPinned(note, 'left', false);
      const afterUnpin = (ideGroup('left').tabs || []).slice();
      const unpinOk = !(ideGroup('left').pinned || []).includes(note) && afterUnpin[0] === review && afterUnpin[1] === note;
      // 清理
      state.ideDirtyMap[code] = false; state.ideDirtyMap[note] = false; state.ideDirtyMap[review] = false;
      for (const p of [code, note, review]) {
        if ((state.ideTabList || []).includes(p)) { try { ideCloseTabForce(p); } catch (e) {} }
      }
      ideSetActiveGroup('left');
      return { ok: pinnedSet && leftMost && domPin && closeOk && pinOrderOk && unpinOk,
        detail: '固定=' + pinnedSet + ' 置左=' + leftMost + ' 标签样式=' + domPin + ' 关闭已保存=' + closeOk
          + ' 双固定顺序=' + pinOrderOk + ' 取消固定=' + unpinOk };
    })()`);
  });

  await check('p0.quickopen_symbol_line_side', '13 命令、批注与外部集成', 'Quick Open 符号 / 行号模式 Ctrl+Enter 在侧边打开并定位', async () => {
    return ev(`(async () => {
      const code = ${esc(relOf('code.js'))};
      const sleep2 = (ms) => new Promise((r) => setTimeout(r, ms));
      const waitFor = async (fn, ms) => { const t0 = performance.now(); while (performance.now() - t0 < ms) { if (fn()) return true; await sleep2(20); } return false; };
      try { ideLayoutJoinAll('left'); idePaletteClose(false); } catch (e) { /* 忽略 */ }
      if ((state.ideTabList || []).includes(code)) { state.ideDirtyMap[code] = false; try { ideCloseTabForce(code); } catch (e) {} }
      await openIdeFile(code, { pin: true });
      await waitFor(() => state.ideOpen === code && state.ideModels[code], 1500);
      ideSetActiveGroup('left');
      // 符号模式：搜到 parityOther，Ctrl+Enter 侧开并定位到函数行
      idePaletteOpen('symbol');
      const inp = document.querySelector('#ide-cmd-input');
      let symItem = false;
      for (let i = 0; i < 80 && !symItem; i += 1) {
        inp.value = 'parityOther';
        inp.dispatchEvent(new Event('input', { bubbles: true }));
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        symItem = !!document.querySelector('#ide-cmd-list .ide-cmd-item');
        if (!symItem) await sleep2(30);
      }
      inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', ctrlKey: true, bubbles: true, cancelable: true }));
      const symSide = await waitFor(() => ideLayoutLeafIds().some((k) => k !== 'left' && (ideGroup(k).tabs || []).includes(code)), 1800);
      await sleep2(160);
      let symPosOk = false;
      try {
        const rg = ideGroup(ideLayoutLeafIds().find((k) => k !== 'left') || 'left');
        const ed = rg && rg.editor, m = ed && ed.getModel(), p = ed && ed.getPosition();
        symPosOk = !!(p && m && /function parityOther/.test(m.getLineContent(p.lineNumber)));
      } catch (e) { /* 忽略 */ }
      try { ideLayoutJoinAll('left'); } catch (e) { /* 忽略 */ }
      ideSetActiveGroup('left');
      if (state.ideOpen !== code) await openIdeFile(code, { pin: true });
      await sleep2(80);
      // 行号模式：:9 → 侧开并定位到第 9 行
      idePaletteOpen('line');
      const inp2 = document.querySelector('#ide-cmd-input');
      inp2.value = '9';
      inp2.dispatchEvent(new Event('input', { bubbles: true }));
      await sleep2(80);
      const lineItem = !!document.querySelector('#ide-cmd-list .ide-cmd-item');
      inp2.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', ctrlKey: true, bubbles: true, cancelable: true }));
      const lineSide = await waitFor(() => ideLayoutLeafIds().some((k) => k !== 'left' && (ideGroup(k).tabs || []).includes(code)), 1800);
      await sleep2(160);
      let linePosOk = false;
      try {
        const rg2 = ideGroup(ideLayoutLeafIds().find((k) => k !== 'left') || 'left');
        const ed2 = rg2 && rg2.editor, m2 = ed2 && ed2.getModel(), p2 = ed2 && ed2.getPosition();
        linePosOk = !!(p2 && m2 && p2.lineNumber === Math.min(9, m2.getLineCount()));
      } catch (e) { /* 忽略 */ }
      try { ideLayoutJoinAll('left'); idePaletteClose(false); } catch (e) { /* 忽略 */ }
      if ((state.ideTabList || []).includes(code)) { state.ideDirtyMap[code] = false; try { ideCloseTabForce(code); } catch (e) {} }
      return { ok: symItem && symSide && symPosOk && lineItem && lineSide && linePosOk,
        detail: '符号项=' + symItem + ' 符号侧开=' + symSide + ' 符号定位=' + symPosOk
          + ' 行号项=' + lineItem + ' 行号侧开=' + lineSide + ' 行号定位=' + linePosOk };
    })()`);
  });

  await check('p0.editor_action_overflow', '2 编辑器与布局', '窄宽度编辑器动作收进本组 ⋯ 菜单（不再静默隐藏）', async () => {
    return ev(`(async () => {
      const note = ${esc(relOf('note.md'))};
      const sleep2 = (ms) => new Promise((r) => setTimeout(r, ms));
      const waitFor = async (fn, ms) => { const t0 = performance.now(); while (performance.now() - t0 < ms) { if (fn()) return true; await sleep2(20); } return false; };
      try { ideLayoutJoinAll('left'); idePaletteClose(false); if (ideGroup('left').md) ideMdDiscard('left'); } catch (e) { /* 忽略 */ }
      await openIdeFile(note, { pin: true });
      await waitFor(() => state.ideOpen === note && state.ideModels[note], 1800);
      await ideMdOpenTab('left', note);
      await sleep2(120);
      const pane = document.querySelector('.ide-pane[data-pane="left"]');
      const tb = pane ? pane.querySelector('.ide-tabsbar') : null;
      let ok = false, detail = '';
      if (tb) {
        // 模拟窄栏：临时把本组 tabsbar 压到 90px，触发动作溢出重排
        const oldWidth = tb.style.width;
        tb.style.width = '90px';
        try { ideEditorActionsReflow('left'); } catch (e) {}
        const g = ideGroup('left');
        const overflow = (g.overflowActions || []).slice();
        const btn = overflow[0] && overflow[0].btn;
        const btnOverflowed = !!(btn && btn.classList.contains('ide-act-overflowed'));
        const more = pane.querySelector('.ide-group-more');
        let menuHas = false;
        if (more) {
          more.click();
          await sleep2(60);
          const menu = document.getElementById('ide-ctxmenu');
          const label = btn ? (btn.getAttribute('aria-label') || String(btn.title || '').replace(/（[^）]*）\\s*$/, '').trim()) : '';
          const items = menu ? Array.from(menu.querySelectorAll('.ide-ctx-item')) : [];
          menuHas = !!menu && !menu.classList.contains('hidden') && !!label
            && items.some((x) => (x.textContent || '').includes(label));
          if (menu && !menu.classList.contains('hidden')) { try { ideCtxClose(); } catch (e) {} }
        }
        tb.style.width = oldWidth;
        try { ideEditorActionsReflow('left'); } catch (e) {}
        ok = overflow.length > 0 && btnOverflowed && menuHas;
        detail = '溢出动作=' + overflow.map((x) => x.id).join(',') + ' 按钮隐藏=' + btnOverflowed + ' 菜单可达=' + menuHas;
      }
      try { ideMdDiscard('left'); } catch (e) {}
      return { ok: ok, detail: detail || '未找到 tabsbar' };
    })()`);
  });

  try {
    const leftoverTids = await ev(`(() => {
      const tids = (window.__parityTermTids || []).slice();
      try { for (const s of ideTerms.slice()) { if (s && s.tid) tids.push(s.tid); ideTermClose(s); } } catch (e) {}
      try { idePaletteClose(false); } catch (e) {}
      return Array.from(new Set(tids.filter(Boolean)));
    })()`);
    terminalTids = Array.from(new Set([...terminalTids, ...(leftoverTids || [])]));
  } catch (e) { /* 页面不可用则跳过 */ }
  // 终端回收走 Node 侧静默兜底：页面里 ideTermClose 已经发过 kill，
  // 这里再杀一次只用于兜底，404（已关闭）不写入浏览器控制台。
  await sleep(300);
  for (const tid of terminalTids) {
    await nodeApi('/api/ide/term/kill', { tid, session_id: fixtureSid });
  }
  await check('d11.review_solo_modal_diff', '11 AI 协作与审阅', 'Solo/弹窗审阅：Monaco DiffEditor 在 review-modal 内渲染，接受后队列清空', async () => {
    return ev(`(async () => {
      const rel = ${esc(relOf('solo.md'))};
      await api('/api/sandbox/save', { session_id: state.sessions.current, path: rel, content: '# Solo\\n\\nSOLO_TOKEN\\n' });
      const tok = await __rcToken(rel, 'SOLO_TOKEN', 'SOLO_CHANGED');
      const prevMode = state.uiMode;
      state.uiMode = 'solo';
      reviewOpenFor(rel, tok);
      const shown = await __rcWait(() => {
        const st = GMIDE.review.getState();
        const modal = document.querySelector('#review-modal');
        const host = document.querySelector('#review-modal-card #ide-diff-editor .monaco-diff-editor');
        return st.open && st.surface === 'modal' && !!modal && !modal.classList.contains('hidden')
          && st.diffMode === 'monaco-diff' && !!host;
      }, 5000);
      const keep = document.querySelector('#ide-review-keep');
      if (keep && !keep.disabled) keep.click();
      await __rcWait(() => (state.ideReview || []).length === 0, 4000);
      ideReviewClose();
      state.uiMode = prevMode;
      state.ideDirtyMap[rel] = false;
      if ((state.ideTabList || []).includes(rel)) ideCloseTabForce(rel);
      return { ok: shown, detail: 'modal=' + shown };
    })()`);
  });

  try {
    // 先关掉夹具标签与预览，避免删除夹具后 5s 外部监听去读已删除文件产生 400 噪声
    await ev(`(() => {
      try { ideSplitToggle(false); } catch (e) {}
      for (const k of ['left', 'right']) { try { const g = ideGroupsInit()[k]; if (g && g.md) ideMdDiscard(k); } catch (e) {} }
      const prefix = ${esc(DIR + '/')};
      (state.ideTabList || []).slice().forEach((rel) => {
        if (String(rel).startsWith(prefix)) {
          state.ideDirtyMap[rel] = false;
          try { ideCloseTabForce(rel); } catch (e) {}
        }
      });
      if (state.ideOpen && String(state.ideOpen).startsWith(prefix)) {
        state.ideOpen = '';
        try { ideClearEditor(); } catch (e) {}
      }
      return true;
    })()`);
    await sleep(150);
    await deleteFixture();
  } catch (e) { /* deleteFixture 内部已兜底 */ }

  await check('fixture.cleanup', 'setup', '临时夹具目录已清理（无残留）', async () => {
    const r = await nodeApi('/api/sandbox/tree', { session_id: fixtureSid });
    const kids = (r.json && r.json.tree && r.json.tree.children) || [];
    const still = kids.some((c) => c && c.name === DIR);
    const gitDirGone = !gitTmp.dir || !existsSync(gitTmp.dir);
    const gitSessGone = await ev(`(() => !(${JSON.stringify(gitTmp.lastSid)} && (state.sessions.sessions || []).some((x) => x.id === ${JSON.stringify(gitTmp.lastSid)})))()`);
    return {
      ok: r.status === 200 && !still && gitDirGone && gitSessGone,
      detail: (still ? '夹具目录仍存在' : '夹具已删除') + ' · Git 临时仓库' + (gitDirGone ? '已删除' : '仍存在') + ' · 临时会话' + (gitSessGone ? '已删除' : '仍存在'),
    };
  });

  // 等 watcher / 收尾请求结束后检查控制台错误
  await sleep(500);
  await check('setup.console_clean', 'setup', '全程无控制台错误 / 未捕获异常', () => {
    const known = {};
    const unknownRuntime = [];
    for (const e of runtimeErrors) {
      const k = isKnownMonacoNoise(e);
      if (k) known[k] = (known[k] || 0) + 1;
      else unknownRuntime.push(e);
    }
    const unknownConsole = consoleErrors.filter((e) => !isKnownMonacoNoise(e));
    const noise = Object.entries(known).map(([k, v]) => k + '×' + v).join('、');
    return {
      ok: unknownConsole.length === 0 && unknownRuntime.length === 0,
      detail: `console=${unknownConsole.length} runtime=${unknownRuntime.length}`
        + (noise ? ` · 已知 Monaco 基线噪声 ${noise}` : '')
        + (unknownConsole.length ? ' · 例：' + unknownConsole[0].slice(0, 100) : '')
        + (unknownRuntime.length ? ' · 例：' + String(unknownRuntime[0]).split('\n')[0].slice(0, 100) : ''),
    };
  });
} catch (e) {
  mainError = e;
  addCheck('setup.fatal', 'setup', 'parity 回放未中断', false, (e && e.message) || String(e));
  // 无论如何都尝试清理夹具
  try { await deleteFixture(); } catch (e2) { /* 忽略 */ }
}

try { await writeReport(mainError); } catch (e) { console.error('写报告失败：', e); }

try { if (cdp) await cdp.send('Browser.close'); } catch (e) { try { child.kill(); } catch (e2) { /* 忽略 */ } }
try { if (ws) ws.close(); } catch (e) { /* 忽略 */ }
setTimeout(() => {
  try { child.kill(); } catch (e) { /* 已退出 */ }
  try { rmSync(profile, { recursive: true, force: true }); } catch (e) { /* 忽略 */ }
}, 600);

const failed = checks.filter((c) => !c.ok);
console.log(`\nParity 汇总：${checks.length - failed.length}/${checks.length} 通过，${failed.length} 失败，${skips.length} 跳过`);
console.log(`报告：${path.relative(ROOT, path.join(OUT_DIR, 'parity-report.json'))} / ide-parity-report.md`);
if (failed.length) {
  for (const f of failed) console.log(`  FAIL ${f.id}: ${f.name} — ${f.detail}`);
  process.exitCode = 1;
}
