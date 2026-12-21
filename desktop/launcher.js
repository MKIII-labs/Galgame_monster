// Galgame_monster 的 Electron 启动器：拉起 TS 后端与迁移网关，并维护端口、
// token、状态文件、日志与健康监控。
//
// 纯 Node 模块（不依赖 electron），既能被 desktop/main.js 直接调用，
// 也能在 node / bun 下单独测试。这里的文件约定（server.json / app_port.txt /
// open_request.json / app.log）与旧 main.py 保持一致，CLI 与提醒脚本无需改动。
const { spawn, spawnSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const TS_DIR = path.join(ROOT, 'ts');
const DATA_DIR = process.env.GM_DATA_DIR || path.join(ROOT, 'data');
const LOG_FILE = path.join(DATA_DIR, 'app.log');
const STATE_FILE = path.join(DATA_DIR, 'server.json');
const PORT_FILE = path.join(DATA_DIR, 'app_port.txt');
const OPEN_FILE = path.join(DATA_DIR, 'open_request.json');
const AUMID_FILE = path.join(DATA_DIR, 'aumid.txt');
const LOG_MAX_BYTES = 8 * 1024 * 1024;      // 启动时超过这个大小就把旧日志挪成 app.log.1
const START_TIMEOUT_MS = 45000;

// 用来判断旧实例是不是在跑旧代码；旧 main.py 用的是 main.py 等，这里换成本进程链路的文件。
const CODE_FILES = [
  'desktop/main.js', 'desktop/launcher.js',
  'ts/apps/server/src/index.ts', 'ts/apps/gateway/src/index.ts',
  'ts/apps/server/src/api/chat.ts', 'ts/apps/server/src/api/speech.ts',
  'ts/apps/server/src/domain/scheduler.ts',
  'web/markdown.js', 'web/chat.js', 'web/stream/stream-core.js',
];

let logReady = false;
let children = [];
let session = null;
let watchTimer = null;
let shuttingDown = false;
let stopping = false;

function isFile(p) {
  try { return fs.statSync(p).isFile(); } catch (e) { return false; }
}

function isDir(p) {
  try { return fs.statSync(p).isDirectory(); } catch (e) { return false; }
}

function pad2(n) { return String(n).padStart(2, '0'); }

function log(msg) {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    if (!logReady) {
      logReady = true;
      try {
        if (fs.statSync(LOG_FILE).size > LOG_MAX_BYTES) {
          fs.renameSync(LOG_FILE, LOG_FILE + '.1');   // 只在启动时轮转，运行中不搬
        }
      } catch (e) { /* 还没有日志文件 */ }
    }
    const d = new Date();
    const stamp = `[${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} `
      + `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}] `;
    fs.appendFileSync(LOG_FILE, stamp + String(msg) + '\n');
  } catch (e) { /* 写日志失败不影响启动 */ }
}

function codeStamp() {
  let latest = 0;
  for (const rel of CODE_FILES) {
    try {
      latest = Math.max(latest, fs.statSync(path.join(ROOT, rel)).mtimeMs / 1000);
    } catch (e) { /* 文件可能不存在 */ }
  }
  return latest;
}

function readState() {
  try {
    const data = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    return data && typeof data === 'object' && !Array.isArray(data) ? data : null;
  } catch (e) {
    return null;
  }
}

function writeState(port, token) {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(STATE_FILE, JSON.stringify({
      pid: process.pid,
      port: Number(port),
      token: String(token || ''),
      started: Date.now() / 1000,
      code_stamp: codeStamp(),
    }));
  } catch (e) {
    log('write state failed: ' + e.message);
  }
}

function clearState(force) {
  const st = readState();
  if (!force && st && Number(st.pid || 0) !== process.pid) return;
  try { fs.unlinkSync(STATE_FILE); } catch (e) { /* 已不存在 */ }
}

function readPreferredPort() {
  try {
    const port = Number.parseInt(fs.readFileSync(PORT_FILE, 'utf8').trim(), 10);
    return port >= 1024 && port <= 65535 ? port : 0;
  } catch (e) {
    return 0;
  }
}

function savePreferredPort(port) {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(PORT_FILE, String(Number(port)));
  } catch (e) { /* 记不住端口只影响 localStorage，不阻断启动 */ }
}

/** 能连上说明已有服务在监听；连接被拒/超时则视为可用（避开 TIME_WAIT 误判）。 */
function portFree(port) {
  return new Promise((resolve) => {
    if (!port) { resolve(true); return; }
    const sock = net.connect({ host: '127.0.0.1', port });
    let done = false;
    const finish = (free) => {
      if (done) return;
      done = true;
      sock.destroy();
      resolve(free);
    };
    sock.setTimeout(300, () => finish(true));
    sock.once('connect', () => finish(false));
    sock.once('error', () => finish(true));
  });
}

function readAumidFile() {
  try { return fs.readFileSync(AUMID_FILE, 'utf8').trim(); } catch (e) { return ''; }
}

function writeAumidFile(aumid) {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(AUMID_FILE, String(aumid || ''));
  } catch (e) {
    log('aumid file failed: ' + e.message);
  }
}

/** 解析右键菜单传入的 `--open <目录>`（也接受 `--open=<目录>`）。 */
function parseOpenArg(argv) {
  const list = Array.isArray(argv) ? argv : [];
  for (let i = 0; i < list.length; i += 1) {
    const a = String(list[i] || '');
    if (a === '--open' && i + 1 < list.length) return String(list[i + 1] || '');
    if (a.startsWith('--open=')) return a.slice('--open='.length);
  }
  return '';
}

/** 登记「用 Galgame Monster 打开这个目录」；TS 的 /api/state 会读取它。 */
function setOpenRequest(target) {
  if (!target) return;
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(OPEN_FILE, JSON.stringify({ path: target, ts: Date.now() / 1000 }));
    log(`pending open: ${target} (ok=True)`);
  } catch (e) {
    log('pending open failed: ' + e.message);
  }
}

function pathLookup(names) {
  const dirs = String(process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    for (const name of names) {
      const p = path.join(dir, name);
      if (isFile(p)) return p;
    }
  }
  return '';
}

/** 优先用发布包内置的 Bun，其次系统 PATH，最后 ~/.bun。 */
function findBun() {
  const override = process.env.GM_BUN || '';
  if (override && isFile(override)) return override;
  for (const name of ['bun.exe', 'bun']) {
    const p = path.join(ROOT, 'runtime', 'bun', name);
    if (isFile(p)) return p;
  }
  const fromPath = pathLookup(['bun.exe', 'bun']);
  if (fromPath) return fromPath;
  const home = os.homedir();
  for (const name of ['bun.exe', 'bun']) {
    const p = path.join(home, '.bun', 'bin', name);
    if (isFile(p)) return p;
  }
  return '';
}

function tsAvailable() {
  if (!findBun()) return false;
  if (!isFile(path.join(TS_DIR, 'apps', 'gateway', 'src', 'index.ts'))) return false;
  return isDir(path.join(TS_DIR, 'node_modules'));
}

function stopChild(proc) {
  if (!proc) return;
  if (proc.exitCode !== null || proc.signalCode !== null) return;
  try {
    if (process.platform === 'win32') {
      // 连同子进程一起结束，避免留下占着端口的孤儿进程
      spawnSync('taskkill', ['/PID', String(proc.pid), '/T', '/F'],
        { windowsHide: true, timeout: 10000, stdio: 'ignore' });
      try { proc.kill(); } catch (e) { /* 已退出 */ }
    } else {
      try { proc.kill('SIGTERM'); } catch (e) { /* 已退出 */ }
    }
  } catch (e) {
    try { proc.kill(); } catch (e2) { /* 已退出 */ }
  }
}

function stopTsChildren() {
  for (const proc of children.slice().reverse()) stopChild(proc);
  children = [];
}

/** 启动子进程并等它打印出端口；输出持续写进 app.log。成功返回 {proc, port}。 */
function startChild({ cmd, args, env, pattern, name, timeoutMs = START_TIMEOUT_MS }) {
  return new Promise((resolve) => {
    let proc;
    try {
      proc = spawn(cmd, args, {
        cwd: TS_DIR, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (e) {
      log(`[${name}] 启动失败：${e.message}`);
      resolve(null);
      return;
    }
    let port = 0;
    let finished = false;
    let exited = false;
    let timer = null;
    const finish = (result) => {
      if (finished) return;
      finished = true;
      if (timer) clearTimeout(timer);
      resolve(result);
    };
    const onLine = (line) => {
      const text = String(line || '').replace(/\r$/, '');
      if (text.trim()) log(`[${name}] ${text}`);
      if (!port) {
        const m = pattern.exec(text);
        if (m) port = Number.parseInt(m[1], 10) || 0;
      }
      if (port && !exited && !finished) finish({ proc, port });
    };
    const attach = (stream) => {
      if (!stream) return;
      let buf = '';
      stream.setEncoding('utf8');
      stream.on('data', (chunk) => {
        buf += chunk;
        let idx;
        while ((idx = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, idx);
          buf = buf.slice(idx + 1);
          onLine(line);
        }
      });
      stream.on('end', () => { if (buf) onLine(buf); });
      stream.on('error', () => { /* 子进程退出时管道关闭 */ });
    };
    attach(proc.stdout);
    attach(proc.stderr);

    proc.on('error', (err) => {
      log(`[${name}] 启动失败：${err.message}`);
      exited = true;
      finish(null);
    });
    proc.on('exit', (code) => {
      exited = true;
      if (!finished) {
        log(`[${name}] 启动即退出（code=${code}）`);
        finish(null);
      }
    });
    timer = setTimeout(() => {
      if (finished) return;
      log(`[${name}] 未在 ${Math.round(timeoutMs / 1000)} 秒内就绪（port=${port}, code=${proc.exitCode}）`);
      stopChild(proc);
      finish(null);
    }, timeoutMs);
  });
}

function childEnv(token) {
  const env = Object.assign({}, process.env, {
    GM_ROOT: ROOT,
    GM_DATA_DIR: DATA_DIR,
    GM_PORT: '0',
    GM_TOKEN: token,
  });
  for (const k of ['GM_TS_PORT', 'GM_TS_TOKEN', 'GM_GATEWAY_PORT', 'GM_PY_PORT', 'GM_PY_TOKEN']) {
    delete env[k];
  }
  return env;
}

/** 启动 TS 服务 + 迁移网关；成功返回 {tsProc, gwProc, tsPort, publicPort}，失败 null。 */
async function startTsStack(bindPort, token) {
  if (shuttingDown) return null;
  const bun = findBun();
  if (!bun) {
    log('[启动] 找不到可用的 Bun：runtime/bun、PATH、~/.bun 均未找到');
    return null;
  }
  const env = childEnv(token);
  const ts = await startChild({
    cmd: bun, args: ['run', 'apps/server/src/index.ts'], env,
    pattern: /serving (\d+)/, name: 'ts',
  });
  if (!ts) return null;
  if (shuttingDown) {
    stopChild(ts.proc);
    return null;
  }
  const gwEnv = Object.assign({}, env, {
    GM_GATEWAY_PORT: String(bindPort),
    GM_TS_PORT: String(ts.port),
    GM_TS_TOKEN: token,
  });
  const gw = await startChild({
    cmd: bun, args: ['run', 'apps/gateway/src/index.ts'], env: gwEnv,
    pattern: /\[gw\] serving (\d+)/, name: 'gw',
  });
  if (!gw) {
    stopChild(ts.proc);
    return null;
  }
  log(`[协作] TS=${ts.port} 网关=${gw.port}（Electron 启动器，不依赖 Python）`);
  children.push(ts.proc, gw.proc);
  return { tsProc: ts.proc, gwProc: gw.proc, tsPort: ts.port, publicPort: gw.port };
}

function isAlive(pid) {
  pid = Number(pid);
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e && e.code === 'EPERM';
  }
}

/** 用状态文件里的端口 + token 请求 /api/state，确认那个实例确实是我们的。 */
function isOurInstance(port, token) {
  return new Promise((resolve) => {
    if (!port) { resolve(false); return; }
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      resolve(ok);
    };
    const req = http.get({
      host: '127.0.0.1',
      port: Number(port),
      path: '/api/state',
      timeout: 1000,
      headers: token ? { 'X-Auth-Token': String(token) } : {},
    }, (res) => {
      res.resume();
      finish(res.statusCode === 200);
    });
    req.on('timeout', () => { req.destroy(); finish(false); });
    req.on('error', () => finish(false));
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function procExited(proc) {
  return !proc || proc.exitCode !== null || proc.signalCode !== null;
}

async function watchTick(opts) {
  if (shuttingDown || !session || session.dead || session.ticking) return;
  const s = session;
  if (!procExited(s.tsProc) && !procExited(s.gwProc)) return;
  s.ticking = true;
  try {
    // 阻塞等待期间可能被停掉，重新取一次会话
    if (s.dead) return;
    log(`[协作] 子进程退出：ts=${s.tsProc.exitCode} gw=${s.gwProc.exitCode}`);
    if (shuttingDown) return;
    if (s.restarted) {
      s.dead = true;
      log('[协作] 后端二次退出，无法自动恢复');
      if (typeof opts.onFatal === 'function') opts.onFatal('后端服务已退出，请重新启动应用。');
      return;
    }
    stopTsChildren();
    await sleep(1000);
    if (shuttingDown || session !== s) return;
    const next = await startTsStack(s.bindPort, s.token);
    if (!next) {
      s.dead = true;
      log('[协作] 自动重启失败');
      if (typeof opts.onFatal === 'function') opts.onFatal('后端服务自动重启失败，请重新启动应用。');
      return;
    }
    if (shuttingDown || session !== s) {
      stopTsChildren();
      return;
    }
    s.restarted = true;
    s.tsProc = next.tsProc;
    s.gwProc = next.gwProc;
    s.publicPort = next.publicPort;
    writeState(next.publicPort, s.token);
    log(`[协作] 已自动重启一轮：网关端口 ${next.publicPort}`);
    if (typeof opts.onRestarted === 'function') opts.onRestarted(next.publicPort);
  } finally {
    s.ticking = false;
  }
}

/**
 * 启动整套服务。返回 {ok, url, port, token, alreadyRunning?, message?}。
 * alreadyRunning 表示复用了已有实例（例如旧 main.py 仍在运行的过渡场景），
 * 此时本进程不持有子进程，stop() 不会动它。
 */
async function start(opts = {}) {
  shuttingDown = false;
  stopping = false;
  log(`start launcher (electron main process); pid=${process.pid}`);

  const st = readState();
  const oldPid = st ? Number(st.pid || 0) : 0;
  if (st && oldPid !== process.pid && isAlive(oldPid)) {
    const port = Number(st.port || 0);
    if (await isOurInstance(port, st.token)) {
      log(`already running pid=${oldPid} port=${port}; reuse existing backend`);
      return {
        ok: true, alreadyRunning: true,
        url: `http://127.0.0.1:${port}/`, port, token: String(st.token || ''),
      };
    }
    log(`stale state pid=${oldPid} port=${port}; removing`);
  }
  if (st) clearState(true);
  if (shuttingDown) return { ok: false, message: '启动已取消。' };

  if (!tsAvailable()) {
    const message = '无法启动 TS 后端：缺少 runtime/bun 或 ts/node_modules。\n'
      + '请先补齐运行依赖（发布包自带；源码开发需在 ts/ 目录执行 bun install）。';
    log(message);
    return { ok: false, message };
  }
  const preferred = readPreferredPort();
  const hint = preferred && await portFree(preferred) ? preferred : 0;
  const token = crypto.randomBytes(18).toString('base64url');
  log(`preferred port=${preferred} public_hint=${hint}`);
  if (shuttingDown) return { ok: false, message: '启动已取消。' };

  const stack = await startTsStack(hint, token);
  if (shuttingDown) {
    stopTsChildren();
    return { ok: false, message: '启动已取消。' };
  }
  if (!stack) return { ok: false, message: 'TS 后端启动失败，详见 data/app.log。' };

  savePreferredPort(stack.publicPort);
  writeState(stack.publicPort, token);
  log(`server listening on 127.0.0.1:${stack.publicPort} (ts)`);
  session = {
    bindPort: stack.publicPort,
    token,
    tsProc: stack.tsProc,
    gwProc: stack.gwProc,
    publicPort: stack.publicPort,
    restarted: false,
    ticking: false,
    dead: false,
  };
  watchTimer = setInterval(() => { watchTick(opts).catch(() => {}); }, 2000);
  return {
    ok: true,
    url: `http://127.0.0.1:${stack.publicPort}/`,
    port: stack.publicPort,
    token,
  };
}

/** 同步停止本进程启动的后端（退出流程里必须可靠、立刻完成）。 */
function stop() {
  if (stopping) return;
  stopping = true;
  shuttingDown = true;
  if (watchTimer) {
    clearInterval(watchTimer);
    watchTimer = null;
  }
  const s = session;
  session = null;
  if (!s) return;
  log('stopping backend (electron quit)');
  stopTsChildren();
  clearState();
  log('server stopped');
}

module.exports = {
  ROOT, TS_DIR, DATA_DIR, LOG_FILE, STATE_FILE, PORT_FILE, OPEN_FILE, AUMID_FILE,
  log, codeStamp, readState, writeState, clearState,
  readPreferredPort, portFree, savePreferredPort,
  findBun, tsAvailable, startTsStack, stopTsChildren,
  start, stop, setOpenRequest, parseOpenArg,
  readAumidFile, writeAumidFile,
};
