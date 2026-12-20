/**
 * 服务端核心链路并发 / 极端输入压力测试（临时数据目录 + 本地假上游）。
 *
 * 覆盖：
 *  1. 同一会话并发生成 → 第二条 409；首条客户端断开后任务继续，attach 能回放并拿到 done；
 *  2. 带 turn_id 的停止：陈旧 turn 不影响当前轮；当前 turn 能真正停住并收尾；
 *  3. 突发并发 + 畸形输入（state / attach / stop / chat / sandbox / events SSE 开关）
 *     不产生 500、不崩溃，结束后无残留 active 流、无 runtime-errors。
 *
 * 用法：node scripts/stability_stress.mjs [--out <json>] [--keep]
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
};
const OUT = path.resolve(ROOT, arg('out', 'docs/stability-audit-20261220/stress-metrics.json'));
const KEEP = process.argv.includes('--keep');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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

/** 假上游：stream:true 发 SSE（约 2.7s），stream:false 回普通 JSON。 */
function startFakeUpstream() {
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => { raw += d; });
    req.on('end', () => {
      let body = {};
      try { body = JSON.parse(raw || '{}'); } catch { body = {}; }
      if (body.stream === false) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          id: 'chatcmpl-fake',
          choices: [{ message: { role: 'assistant', content: '假标题' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 },
        }));
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      const enc = (obj) => {
        try { res.write('data: ' + JSON.stringify(obj) + '\n\n'); } catch { /* 已断开 */ }
      };
      res.write('data: ' + JSON.stringify({ choices: [{ delta: { reasoning_content: '先想一想。' } }] }) + '\n\n');
      let n = 0;
      let closed = false;
      res.on('close', () => { closed = true; clearInterval(timer); });
      const timer = setInterval(() => {
        if (closed) { clearInterval(timer); return; }
        n += 1;
        if (n <= 18) {
          enc({ choices: [{ delta: { content: '段' + n + ' ' } }] });
          return;
        }
        clearInterval(timer);
        enc({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 20, completion_tokens: n, total_tokens: 20 + n } });
        try { res.write('data: [DONE]\n\n'); res.end(); } catch { /* 已断开 */ }
      }, 150);
    });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

/** 解析 SSE 响应，返回事件数组与关闭方法。 */
async function openSSE(res) {
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  let done = false;
  const events = [];
  const pump = (async () => {
    try {
      for (;;) {
        const r = await reader.read();
        if (r.done) break;
        buf += dec.decode(r.value, { stream: true });
        let at = buf.indexOf('\n\n');
        while (at >= 0) {
          const frame = buf.slice(0, at);
          buf = buf.slice(at + 2);
          for (const line of frame.split('\n')) {
            if (!line.startsWith('data:')) continue;
            const data = line.slice(5).trim();
            if (!data) continue;
            try { events.push(JSON.parse(data)); } catch { /* 忽略坏帧 */ }
          }
          at = buf.indexOf('\n\n');
        }
      }
    } catch { /* 被取消 */ }
    done = true;
  })();
  return {
    events,
    pump,
    async waitFor(pred, ms = 8000) {
      const end = Date.now() + ms;
      while (Date.now() < end) {
        if (events.some(pred)) return true;
        if (done && events.some(pred)) return true;
        await sleep(50);
      }
      return events.some(pred);
    },
    async close() {
      try { await reader.cancel(); } catch { /* ignore */ }
      await Promise.race([pump, sleep(500)]);
    },
  };
}

async function main() {
  const tmp = mkdtempSync(path.join(tmpdir(), 'gm-stability-stress-'));
  const dataDir = path.join(tmp, 'data');
  const sandbox = path.join(tmp, 'sandbox');
  mkdirSync(path.join(dataDir, 'sessions'), { recursive: true });
  mkdirSync(path.join(dataDir, 'session_store'), { recursive: true });
  mkdirSync(sandbox, { recursive: true });
  writeFileSync(path.join(sandbox, 'hello.txt'), 'hello stress\n');

  const fake = await startFakeUpstream();
  const SID = 's_stress';
  const TOKEN = 'stress-token';
  writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({
    chat_api_key: 'stress-key',
    chat_url: `http://127.0.0.1:${fake.port}`,
    chat_model: 'stress-model',
    chat_context_limit: 128000,
    reminders_enabled: false,
    reminder_system_enabled: false,
    storage_auto_prune: false,
    agent_enabled: false,
  }));
  writeFileSync(path.join(dataDir, 'sessions', 'index.json'), JSON.stringify({
    current: SID, order: [SID], deleted: [], saved_at: 1,
  }));
  writeFileSync(path.join(dataDir, 'session_store', `${SID}.json`), JSON.stringify({
    saved_at: 1,
    session: {
      id: SID, title: '压力测试', updated_at: 1,
      use_memory: false, use_profile: false, scene: 'general',
      sandbox, agent_enabled: false, messages: [],
    },
  }));

  let serverProc = null;
  const checks = {};
  const metrics = {};
  try {
    const bun = findBun();
    serverProc = spawn(bun.cmd, ['apps/server/src/index.ts'], {
      cwd: path.join(ROOT, 'ts'),
      env: { ...process.env, GM_PORT: '0', GM_TOKEN: TOKEN, GM_DATA_DIR: dataDir },
      shell: bun.shell, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let slog = '';
    const port = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('服务启动超时\n' + slog)), 60000);
      serverProc.stdout.on('data', (d) => {
        slog += d.toString();
        const m = /serving (\d+)/.exec(slog);
        if (m) { clearTimeout(timer); resolve(Number(m[1])); }
      });
      serverProc.stderr.on('data', (d) => { slog += d.toString(); });
      serverProc.on('exit', (code) => { clearTimeout(timer); reject(new Error(`服务提前退出（${code}）\n${slog}`)); });
    });
    const base = `http://127.0.0.1:${port}`;
    const headers = { 'Content-Type': 'application/json', 'X-Auth-Token': TOKEN };
    const api = (p, opts = {}) => fetch(base + p, { ...opts, headers: { ...headers, ...(opts.headers || {}) } });

    // 等启动维护（2s 延迟）避开干扰
    await sleep(500);
    const boot = await api('/api/state');
    checks.bootState = boot.status === 200;

    // ---------- 1. 并发生成 + 断线继续 + attach 回放 ----------
    const r1 = await api('/api/chat', {
      method: 'POST',
      body: JSON.stringify({ session_id: SID, content: '并发测试一', client_msg_id: 'turn-A', think_enabled: false }),
    });
    checks.chatFirstAccepted = r1.status === 200;
    const sse1 = await openSSE(r1);
    await sse1.waitFor((e) => e.type === 'delta' || e.type === 'reasoning', 5000);
    const r2 = await api('/api/chat', {
      method: 'POST',
      body: JSON.stringify({ session_id: SID, content: '并发测试二', client_msg_id: 'turn-B', think_enabled: false }),
    });
    checks.concurrentBusy409 = r2.status === 409;
    const busyBody = await r2.json().catch(() => ({}));
    checks.busyErrorField = busyBody.error === 'busy';
    // 模拟浏览器断开首条 SSE：任务应继续，attach 能回放
    await sse1.close();
    await sleep(200);
    const attach = await api('/api/chat/attach', {
      method: 'POST',
      body: JSON.stringify({ session_id: SID, since: 0 }),
    });
    checks.attachOk = attach.status === 200;
    let attachInfo = { events: 0, done: false, text: '', stopped: null };
    if (attach.ok && attach.body) {
      const sseA = await openSSE(attach);
      const gotDone = await sseA.waitFor((e) => e.type === 'done', 12000);
      await Promise.race([sseA.pump, sleep(800)]);
      const text = sseA.events.filter((e) => e.type === 'delta').map((e) => e.text || '').join('');
      const doneEv = sseA.events.find((e) => e.type === 'done') || null;
      attachInfo = { events: sseA.events.length, done: gotDone, textLen: text.length, stopped: doneEv ? !!doneEv.stopped : null };
      await sseA.close();
    }
    checks.disconnectContinuedViaAttach = attachInfo.done === true && attachInfo.events > 0 && attachInfo.textLen > 0;
    await sleep(200);
    const st1 = await (await api('/api/state')).json();
    checks.noActiveAfterFirstTurn = !(st1.streaming || []).includes(SID);
    const sessAfter = (st1.sessions?.sessions || []).find((s) => s.id === SID) || null;
    const lastMsg = sessAfter && Array.isArray(sessAfter.messages) && sessAfter.messages.length
      ? sessAfter.messages[sessAfter.messages.length - 1] : null;
    checks.assistantPersisted = !!(lastMsg && lastMsg.role === 'assistant' && String(lastMsg.content || '').includes('段'));
    metrics.firstTurn = { attachInfo, streaming: st1.streaming, lastRole: lastMsg && lastMsg.role };

    // ---------- 2. 停止：陈旧 turn 不生效；当前 turn 真正停住 ----------
    const r3 = await api('/api/chat', {
      method: 'POST',
      body: JSON.stringify({ session_id: SID, content: '停止测试', client_msg_id: 'turn-C', think_enabled: false }),
    });
    checks.chatStopTurnAccepted = r3.status === 200;
    const sse3 = await openSSE(r3);
    await sse3.waitFor((e) => e.type === 'delta' || e.type === 'reasoning', 5000);
    const stale = await (await api('/api/stop', {
      method: 'POST',
      body: JSON.stringify({ session_id: SID, turn_id: 'turn-stale' }),
    })).json();
    checks.staleStopNotApplied = stale.found === false && stale.pending === false
      && Number(stale.approvals_cancelled || 0) === 0 && Number(stale.asks_cancelled || 0) === 0;
    const stopAt = Date.now();
    const cur = await (await api('/api/stop', {
      method: 'POST',
      body: JSON.stringify({ session_id: SID, turn_id: 'turn-C' }),
    })).json();
    checks.currentStopApplied = cur.found === true;
    const stoppedDone = await sse3.waitFor((e) => e.type === 'done' && e.stopped === true, 6000);
    const stopElapsed = Date.now() - stopAt;
    await sse3.close();
    checks.stopEndsPromptly = stoppedDone && stopElapsed < 4000;
    const st2 = await (await api('/api/state')).json();
    checks.noActiveAfterStop = !(st2.streaming || []).includes(SID);
    metrics.stop = { stale, cur, stopElapsed, stoppedDone };

    // ---------- 3. 突发并发 + 异常输入 + events SSE 开关 ----------
    const burst = [];
    for (let i = 0; i < 60; i += 1) burst.push(api('/api/state'));
    for (let i = 0; i < 30; i += 1) burst.push(api('/api/pending'));
    for (let i = 0; i < 20; i += 1) {
      burst.push(api('/api/chat/attach', { method: 'POST', body: JSON.stringify({ session_id: 's_missing', since: 0 }) }));
    }
    for (let i = 0; i < 20; i += 1) {
      burst.push(api('/api/chat', { method: 'POST', body: JSON.stringify({ session_id: SID, content: '' }) }));
    }
    for (let i = 0; i < 20; i += 1) {
      burst.push(api('/api/stop', { method: 'POST', body: JSON.stringify({ session_id: SID, turn_id: 'nope-' + i }) }));
    }
    for (let i = 0; i < 20; i += 1) {
      burst.push(api('/api/sandbox/diff', { method: 'POST', body: JSON.stringify({ session_id: SID, path: 'hello.txt', undo: 'a_missing' }) }));
    }
    for (let i = 0; i < 20; i += 1) {
      burst.push(api('/api/sandbox/tree', { method: 'POST', body: JSON.stringify({ session_id: SID }) }));
    }
    const results = await Promise.allSettled(burst);
    let status500 = 0;
    let rejected = 0;
    const statuses = {};
    for (const r of results) {
      if (r.status !== 'fulfilled') { rejected += 1; continue; }
      const s = r.value.status;
      statuses[s] = (statuses[s] || 0) + 1;
      if (s >= 500) status500 += 1;
      await r.value.arrayBuffer().catch(() => {});
    }
    checks.burstNo5xx = status500 === 0;
    checks.burstNoReject = rejected === 0;
    checks.burstAllExpectedStatus = Object.keys(statuses).every((s) => ['200', '400', '404', '409', '429'].includes(s));

    // /api/events 开关风暴：连上→读首帧→立即取消
    const evResults = await Promise.all(Array.from({ length: 16 }, async () => {
      const ac = new AbortController();
      const r = await api('/api/events', { signal: ac.signal });
      const ok = r.ok;
      const reader = r.body.getReader();
      await reader.read();
      await reader.cancel();
      return ok;
    }).map((p) => p.catch(() => false)));
    checks.eventsSseStormOk = evResults.every(Boolean);

    const st3 = await (await api('/api/state')).json();
    checks.noResidualStreaming = (st3.streaming || []).length === 0;
    const alive = await api('/api/state');
    checks.serverAlive = alive.status === 200;
    await alive.arrayBuffer().catch(() => {});

    // 运行期异常日志应为空
    const runtimeLog = path.join(dataDir, 'runtime-errors.log');
    let runtimeBytes = 0;
    try { runtimeBytes = statSync(runtimeLog).size; } catch { runtimeBytes = 0; }
    checks.noRuntimeErrors = runtimeBytes === 0;
    metrics.burst = { total: burst.length, statuses, status500, rejected };

    // 端口占用：第二个实例应明确报错并以非 0 退出，而不是半启动 / 刷未捕获异常
    const data2 = path.join(tmp, 'data2');
    mkdirSync(data2, { recursive: true });
    const conflict = await new Promise((resolve) => {
      const p = spawn(bun.cmd, ['apps/server/src/index.ts'], {
        cwd: path.join(ROOT, 'ts'),
        env: { ...process.env, GM_PORT: String(port), GM_TOKEN: 'conflict', GM_DATA_DIR: data2 },
        shell: bun.shell, stdio: ['ignore', 'pipe', 'pipe'],
      });
      let out = '';
      const timer = setTimeout(() => { try { p.kill(); } catch { /* ignore */ } resolve({ code: null, out }); }, 15000);
      p.stdout.on('data', (d) => { out += d.toString(); });
      p.stderr.on('data', (d) => { out += d.toString(); });
      p.on('exit', (code) => { clearTimeout(timer); resolve({ code, out }); });
    });
    checks.portConflictCleanExit = conflict.code === 1
      && /启动失败/.test(conflict.out) && !/uncaughtException/.test(conflict.out);
    metrics.portConflict = { code: conflict.code, tail: String(conflict.out).slice(-240) };

    const pass = Object.values(checks).every(Boolean);
    const report = { ok: pass, time: new Date().toISOString(), checks, metrics };
    try {
      mkdirSync(path.dirname(OUT), { recursive: true });
      writeFileSync(OUT, JSON.stringify(report, null, 2));
    } catch { /* ignore */ }
    console.log((pass ? '并发压力测试：PASS' : '并发压力测试：FAIL') + '\n' + JSON.stringify(report, null, 2));
    if (!pass) {
      console.log('--- server log tail ---\n' + slog.slice(-2000));
      process.exitCode = 1;
    }
  } finally {
    try { if (serverProc) serverProc.kill(); } catch { /* ignore */ }
    try { fake.server.close(); } catch { /* ignore */ }
    if (!KEEP) {
      try { rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
