// 流式断点恢复端到端回归：真实 TS 服务 + 慢速 mock 上游 + 强杀重启 + 继续任务，
// 全部在临时数据目录运行，不触碰真实 data/。
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BUN = process.env.GM_BUN || [
  path.join(ROOT, 'runtime', 'bun', 'bun.exe'),
  path.join(ROOT, 'runtime', 'bun', 'bun'),
].find((p) => existsSync(p)) || (process.platform === 'win32' ? 'bun.exe' : 'bun');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const failures = [];
const check = (name, cond, detail = '') => {
  console.log((cond ? 'PASS ' : 'FAIL ') + name + (detail ? ' | ' + detail : ''));
  if (!cond) failures.push(name + (detail ? ': ' + detail : ''));
};

// 1) mock 上游：第一个请求慢流（~4.2s，用于中途强杀）；后续续写请求快流
let reqSeq = 0;
const server = http.createServer(async (req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', async () => {
    reqSeq += 1;
    const n = reqSeq;
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    const send = (txt) => {
      try {
        res.write(`data: ${JSON.stringify({ id: 'mock', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { content: txt }, finish_reason: null }] })}\n\n`);
      } catch { /* client gone */ }
    };
    const finish = () => {
      try {
        res.write(`data: ${JSON.stringify({ id: 'mock', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 } })}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
      } catch { /* ignore */ }
    };
    let aborted = false;
    res.on('close', () => { aborted = true; });
    if (n === 1) {
      for (let i = 1; i <= 60; i += 1) {
        if (aborted) return;
        send(`第${i}段。`);
        await sleep(70);
      }
      if (!aborted) finish();
    } else {
      for (const p of ['续写', '成功', '收尾。']) {
        if (aborted) return;
        send(p);
        await sleep(30);
      }
      if (!aborted) finish();
    }
  });
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const mockPort = server.address().port;

// 2) 临时数据目录（会话通过 /api/session/new 创建，保证事件日志有 session/created）
const tmp = mkdtempSync(path.join(tmpdir(), 'gm-ckpt-'));
const dataDir = path.join(tmp, 'data');
mkdirSync(path.join(dataDir, 'sessions'), { recursive: true });
mkdirSync(path.join(dataDir, 'session_store'), { recursive: true });
writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({
  theme: 'dark',
  chat_api_key: 'test-key',
  chat_url: `http://127.0.0.1:${mockPort}/v1`,
  chat_model: 'mock-model',
  chat_think_enabled: false,
  hybrid_mode: 'off',
  memory_enabled: false,
  reminders_enabled: false,
  reminder_system_enabled: false,
}));
writeFileSync(path.join(dataDir, 'user_profile.json'), JSON.stringify({ rules: [] }));

const TOKEN = 'ckpt-token';
function startServer() {
  const proc = spawn(BUN, ['run', 'apps/server/src/index.ts'], {
    cwd: path.join(ROOT, 'ts'),
    env: { ...process.env, GM_PORT: '0', GM_TOKEN: TOKEN, GM_DATA_DIR: dataDir },
    stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  let log = '';
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('启动超时\n' + log)), 45000);
    const onData = (d) => {
      log += d.toString();
      const m = /\[ts\] serving (\d+)/.exec(log);
      if (m) { clearTimeout(timer); resolve(Number(m[1])); }
    };
    proc.stdout.on('data', onData);
    proc.stderr.on('data', (d) => { log += d.toString(); });
    proc.on('exit', (code) => { clearTimeout(timer); reject(new Error(`服务提前退出 ${code}\n${log}`)); });
  });
  return { proc, ready };
}
function killHard(proc) {
  if (!proc || proc.exitCode !== null) return;
  if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
  else { try { proc.kill('SIGKILL'); } catch { /* ignore */ } }
}
const api = async (port, method, pathname, body) => {
  const res = await fetch(`http://127.0.0.1:${port}${pathname}`, {
    method, headers: { 'X-Auth-Token': TOKEN, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  try { return { status: res.status, json: JSON.parse(text) }; } catch { return { status: res.status, text }; }
};
let SID = '';
const readStored = () => {
  const raw = JSON.parse(readFileSync(path.join(dataDir, 'session_store', `${SID}.json`), 'utf8'));
  return { raw, sess: raw.session || raw };
};

let srv = null; let srv2 = null;
try {
  srv = startServer();
  const port = await srv.ready;
  const created = await api(port, 'POST', '/api/session/new', { title: '检查点测试' });
  const cs = created.json && created.json.sessions;
  SID = (cs && (cs.current || (cs.sessions && cs.sessions[0] && cs.sessions[0].id))) || '';
  check('创建会话', Boolean(SID), JSON.stringify(created.json || created).slice(0, 120));

  // 3) 流式请求（慢流）
  const chatRes = await fetch(`http://127.0.0.1:${port}/api/chat`, {
    method: 'POST', headers: { 'X-Auth-Token': TOKEN, 'Content-Type': 'application/json' },
    body: JSON.stringify({ session_id: SID, content: '测试流式断点' }),
  });
  check('chat SSE 200', chatRes.status === 200, String(chatRes.status));
  let streamed = '';
  const reader = chatRes.body.getReader();
  const dec = new TextDecoder();
  const deadline = Date.now() + 6000;
  while (Date.now() < deadline) {
    const { value } = await Promise.race([reader.read(), sleep(300).then(() => ({ value: null }))]);
    if (value) streamed += dec.decode(value, { stream: true });
    if (streamed.includes('第6段')) break;
  }
  check('收到流式正文', streamed.includes('第1段') && streamed.includes('第6段'), streamed.slice(-90).replace(/\n/g, ' '));
  await sleep(1900);   // 跨过一个节流窗口（首个 chunk 立即写 + 1.5s 后再写）

  const active = await api(port, 'GET', '/api/system/active');
  check('active 计数=1', active.json && active.json.count === 1 && active.json.streaming.includes(SID), JSON.stringify(active.json));
  const prep = await api(port, 'POST', '/api/system/prepare-exit', {});
  check('prepare-exit ok/flushed=1', prep.json && prep.json.ok === true && prep.json.flushed === 1 && prep.json.active === 1, JSON.stringify(prep.json));

  // 4) 强杀（此时 mock 60 段还在流中）
  killHard(srv.proc);
  await sleep(500);
  try { await chatRes.body?.cancel(); } catch { /* ignore */ }

  const evPath = path.join(dataDir, 'sessions', SID, 'events.jsonl');
  const evText = existsSync(evPath) ? readFileSync(evPath, 'utf8') : '';
  check('事件日志含 _progress + 节流增量', evText.includes('"_progress":true') && evText.includes('message/append_content'), 'len=' + evText.length);

  // 5) 重启：startupRecover 2s 延迟 + 可能的前置初始化
  srv2 = startServer();
  const port2 = await srv2.ready;
  let last = {};
  let rec = null;
  for (let i = 0; i < 30; i += 1) {
    await sleep(400);
    rec = readStored();
    const msgs = rec.sess.messages || [];
    last = msgs[msgs.length - 1] || {};
    if (last.role === 'assistant' && !last._progress) break;
  }
  const recoveredText = String(last.content || '');
  check('恢复后最后一条是 assistant', last.role === 'assistant', JSON.stringify(last).slice(0, 120));
  check('恢复后正文保留（第1段+第10段以上）', recoveredText.includes('第1段') && recoveredText.includes('第10段'), recoveredText.slice(-70));
  check('恢复后清除 _progress', last._progress === undefined, String(last._progress));
  check('恢复后标记 interrupted', last.interrupted === true);
  check('恢复后 end_reason.kind=resume', last.end_reason && last.end_reason.kind === 'resume', JSON.stringify(last.end_reason));
  check('恢复后 resume_pending=true', rec.sess.resume_pending === true, String(rec.sess.resume_pending));

  // 6) 点「继续任务」：continue+resume
  const contRes = await fetch(`http://127.0.0.1:${port2}/api/chat`, {
    method: 'POST', headers: { 'X-Auth-Token': TOKEN, 'Content-Type': 'application/json' },
    body: JSON.stringify({ session_id: SID, continue: true, resume: true }),
  });
  const contText = await contRes.text();
  check('继续任务 SSE 完成', contText.includes('"type":"done"') || contText.includes('续写'), contText.slice(-140).replace(/\n/g, ' '));
  await sleep(500);
  await api(port2, 'POST', '/api/system/prepare-exit', {});
  await sleep(800);
  const after = readStored();
  const lasts = after.sess.messages || [];
  const last2 = lasts[lasts.length - 1] || {};
  const finalText = String(last2.content || '');
  check('继续后正文=前段+续写', finalText.includes('第1段') && finalText.includes('续写成功'), finalText.slice(-80));
  check('继续后 _progress 清理', !lasts.some((m) => m && m._progress === true));
  check('继续后 resume_pending 清除', after.sess.resume_pending !== true, String(after.sess.resume_pending));
  check('继续后 end_reason 清空', last2.end_reason === undefined || last2.end_reason === null, JSON.stringify(last2.end_reason));

  console.log(failures.length ? 'FAILURES: ' + JSON.stringify(failures) : 'ALL CHECKPOINT E2E PASSED');
} catch (e) {
  console.error('E2E ERROR', e);
  failures.push('exception: ' + (e && e.message));
} finally {
  try { killHard(srv && srv.proc); } catch { /* ignore */ }
  try { killHard(srv2 && srv2.proc); } catch { /* ignore */ }
  try { server.close(); } catch { /* ignore */ }
  await sleep(150);
  try { rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch { /* ignore */ }
  process.exit(failures.length ? 1 : 0);
}
