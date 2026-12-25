/**
 * Phase 0 基线与减量盘点：业务源码 LOC + 隔离后端关键路径延迟基线。
 *
 * 不触碰真实 data/，自动起临时 TS 服务并测：
 *   启动就绪、首屏 HTML、静态 JS（版本化 / 非版本化）、/api/state、/api/session/messages（大测试会话）。
 *
 * 用法：
 *   node scripts/phase0_baseline.mjs --out docs/phase0-2026-12-26/perf-baseline.json
 *   node scripts/phase0_baseline.mjs --skip-http
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};
const OUT = path.resolve(ROOT, arg('out', 'docs/phase0-2026-12-26/perf-baseline.json'));
const SKIP_HTTP = args.includes('--skip-http');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const round = (n, d = 2) => (n == null || !Number.isFinite(n) ? null : Number(n.toFixed(d)));

/* ---------------- 1. 业务源码 LOC 盘点 ---------------- */
function walk(base, rel, out) {
  const full = path.join(base, rel);
  let st;
  try { st = statSync(full); } catch { return; }
  if (st.isFile()) { out.push(full); return; }
  for (const ent of readdirSync(full, { withFileTypes: true })) {
    const p = path.join(full, ent.name);
    if (ent.isDirectory()) {
      if (/^(node_modules|vendor|generated|\.git|coverage|dist|runtime)$/.test(ent.name)) continue;
      const r = path.relative(ROOT, p).replace(/\\/g, '/');
      if (r === 'desktop/node_modules' || r === 'web/m') continue;
      walk(base, path.relative(base, p), out);
    } else out.push(p);
  }
}
function countLines(file) {
  return readFileSync(file, 'utf8').split(/\r?\n/).length;
}
const GROUPS = [
  ['TS 后端', ['ts/apps/server/src', 'ts/apps/gateway/src', 'ts/packages/shared/src'], /\.ts$/],
  ['Web 前端', ['web'], /\.(js|css|html)$/],
  ['桌面壳', ['desktop'], /^desktop\/(main|launcher|builtin-browser|preload)\.js$/],
  ['终端客户端', ['gm.js'], /^gm\.js$/],
];
const locFiles = [];
const groups = [];
const filesAll = new Set();
for (const [label, dirs, re] of GROUPS) {
  const files = [];
  for (const dir of dirs) walk(ROOT, dir, files);
  let lines = 0;
  for (const f of [...new Set(files)].sort()) {
    const rel = path.relative(ROOT, f).replace(/\\/g, '/');
    if (!re.test(rel)) continue;
    if (rel.startsWith('scripts/')) continue;
    if (filesAll.has(rel)) continue;
    filesAll.add(rel);
    const n = countLines(f);
    lines += n;
    locFiles.push({ group: label, file: rel, lines: n });
  }
  groups.push({ label, files: locFiles.filter((x) => x.group === label).length, lines });
}
const totalLines = groups.reduce((n, g) => n + g.lines, 0);
const loc = {
  scope: '业务源码：TS 后端（server/gateway/shared，不含 tests/tools/generated）+ Web 前端（js/css/html，不含 vendor、web/m）+ 桌面壳 + gm.js',
  generated_at: new Date().toISOString(),
  groups,
  total_files: locFiles.length,
  total_lines: totalLines,
  target_50pct_lines: Math.ceil(totalLines / 2),
  need_remove_lines: Math.floor(totalLines / 2),
  top_files: locFiles.slice().sort((a, b) => b.lines - a.lines).slice(0, 30),
};
const dirLines = new Map();
for (const f of locFiles) {
  const parts = f.file.split('/');
  const key = parts.length > 2 ? parts.slice(0, 2).join('/') : parts[0];
  dirLines.set(key, (dirLines.get(key) || 0) + f.lines);
}
loc.top_dirs = [...dirLines.entries()].map(([dir, lines]) => ({ dir, lines })).sort((a, b) => b.lines - a.lines).slice(0, 20);

/* ---------------- 2. 隔离服务 HTTP / 启动基线 ---------------- */
function findBun() {
  const candidates = [
    process.env.GM_BUN,
    path.join(ROOT, 'runtime', 'bun', 'bun.exe'),
    path.join(ROOT, 'runtime', 'bun', 'bun'),
  ].filter(Boolean);
  for (const p of candidates) if (existsSync(p)) return p;
  return process.platform === 'win32' ? 'bun.exe' : 'bun';
}
async function measure(fn, n = 20) {
  await fn();
  const times = [];
  let status = 200;
  for (let i = 0; i < n; i += 1) {
    const t0 = performance.now();
    const r = await fn();
    times.push(performance.now() - t0);
    status = r && typeof r.status === 'number' ? r.status : status;
  }
  times.sort((a, b) => a - b);
  const p = (q) => times[Math.min(times.length - 1, Math.floor((times.length - 1) * q))];
  return {
    n, status,
    mean_ms: round(times.reduce((a, b) => a + b, 0) / times.length),
    p50_ms: round(p(0.5)), p95_ms: round(p(0.95)), max_ms: round(times[times.length - 1]),
  };
}
async function httpBaseline() {
  const TOKEN = 'phase0-baseline-token';
  const tmpRoot = mkdtempSync(path.join(tmpdir(), 'gm-phase0-'));
  const dataDir = path.join(tmpRoot, 'data');
  mkdirSync(path.join(dataDir, 'sessions'), { recursive: true });
  mkdirSync(path.join(dataDir, 'session_store'), { recursive: true });
  writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({
    ui_mode: 'solo', theme: 'light', chat_api_key: 'test-key', chat_model: 'mock',
    chat_url: 'http://127.0.0.1:9/v1', search_enabled: false,
    reminders_enabled: false, reminder_system_enabled: false, memory_enabled: false,
  }), 'utf8');
  writeFileSync(path.join(dataDir, 'user_profile.json'), JSON.stringify({ rules: [] }), 'utf8');
  // 2000 条消息的合成大会话，测 /api/state 与 /api/session/messages
  const now = Date.now() / 1000;
  const messages = [];
  for (let i = 0; i < 2000; i += 1) {
    messages.push({
      role: i % 2 ? 'assistant' : 'user',
      content: `消息 ${i}：` + '性能基线测试内容。'.repeat(14),
      done_at: now,
      ...(i % 2 ? { blocks: [{ kind: 'text', text: `消息 ${i}：` + '性能基线测试内容。'.repeat(14) }] } : {}),
    });
  }
  const sid = 's_phase0_large';
  writeFileSync(path.join(dataDir, 'session_store', `${sid}.json`), JSON.stringify({
    saved_at: now, rev: 1,
    session: { id: sid, title: 'Phase0 大会话', updated_at: now, messages, use_memory: false, use_profile: false },
  }), 'utf8');
  writeFileSync(path.join(dataDir, 'sessions', 'index.json'), JSON.stringify({
    current: sid, order: [sid], deleted: [], saved_at: now,
  }), 'utf8');
  writeFileSync(path.join(dataDir, 'current_session.json'), JSON.stringify({ id: sid }), 'utf8');

  const bun = findBun();
  const tSpawn = performance.now();
  const proc = spawn(bun, ['run', 'apps/server/src/index.ts'], {
    cwd: path.join(ROOT, 'ts'),
    env: { ...process.env, GM_PORT: '0', GM_TOKEN: TOKEN, GM_DATA_DIR: dataDir },
    stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  let log = '';
  let readyMs = null;
  let port = 0;
  try {
    port = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('服务启动超时\n' + log)), 45000);
      const onData = (d) => {
        log += d.toString();
        const m = /\[ts\] serving (\d+)/.exec(log);
        if (m) {
          readyMs = performance.now() - tSpawn;
          clearTimeout(timer);
          resolve(Number(m[1]));
        }
      };
      proc.stdout.on('data', onData);
      proc.stderr.on('data', onData);
      proc.on('exit', (c) => { clearTimeout(timer); reject(new Error(`服务提前退出 ${c}\n${log}`)); });
    });
    const base = `http://127.0.0.1:${port}`;
    const headers = { 'X-Auth-Token': TOKEN, 'Content-Type': 'application/json' };
    const htmlRes = await fetch(base + '/', { headers });
    const html = await htmlRes.text();
    const chatVer = /\/static\/chat\.js\?v=([^"']+)/.exec(html)?.[1] || '';
    const results = {
      server_ready_ms: round(readyMs),
      startup_log_bytes: log.length,
      large_session_messages: messages.length,
      endpoints: {
        html_root: await measure(async () => { const r = await fetch(base + '/'); await r.text(); return r; }),
        static_chat_js_noversion: await measure(async () => { const r = await fetch(base + '/static/chat.js'); await r.text(); return r; }),
        static_chat_js_versioned: await measure(async () => {
          const r = await fetch(base + `/static/chat.js?v=${encodeURIComponent(chatVer)}`);
          await r.text();
          return r;
        }),
        api_state: await measure(async () => { const r = await fetch(base + '/api/state', { headers }); await r.text(); return r; }),
        api_session_messages: await measure(async () => {
          const r = await fetch(base + '/api/session/messages', {
            method: 'POST', headers,
            body: JSON.stringify({ session_id: sid, before: messages.length, limit: 60 }),
          });
          await r.text();
          return r;
        }),
      },
    };
    return results;
  } finally {
    try { proc.kill(); } catch { /* ignore */ }
    if (process.platform === 'win32' && proc.exitCode === null) {
      try {
        const { spawnSync } = await import('node:child_process');
        spawnSync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      } catch { /* ignore */ }
    }
    await sleep(150);
    try { rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* ignore */ }
  }
}

const report = { loc, http: null };
if (!SKIP_HTTP) {
  try { report.http = await httpBaseline(); } catch (e) { report.http = { error: String(e && e.message || e) }; }
}
mkdirSync(path.dirname(OUT), { recursive: true });
writeFileSync(OUT, JSON.stringify(report, null, 2), 'utf8');

console.log('Phase 0 基线');
for (const g of groups) console.log(`  ${g.label}: ${g.files} 文件 / ${g.lines} 行`);
console.log(`  合计: ${loc.total_files} 文件 / ${loc.total_lines} 行；50% 目标 <= ${loc.target_50pct_lines}（净减约 ${loc.need_remove_lines}）`);
if (report.http && report.http.endpoints) {
  console.log(`  服务启动: ${report.http.server_ready_ms} ms`);
  for (const [k, v] of Object.entries(report.http.endpoints)) {
    console.log(`  ${k}: p50 ${v.p50_ms}ms / p95 ${v.p95_ms}ms / max ${v.max_ms}ms (n=${v.n}, status=${v.status})`);
  }
} else if (report.http && report.http.error) {
  console.log('  HTTP 基线失败：' + report.http.error);
}
console.log(`输出：${path.relative(ROOT, OUT)}`);
