#!/usr/bin/env bun
// gm —— 在终端里和 Galgame_monster 对话的 CLI 客户端。
//
// 它不是另一个后端：只是连上正在运行的应用（同一个 data/、同一套会话与沙箱），
// 把 SSE 事件渲染成终端文本。所以 GUI 里聊到一半，切到终端继续是同一个会话。
//
// 用法：
//     gm                          交互式（接着最近一次会话）
//     gm -p "帮我跑一下测试"       单次问答后退出
//     gm -n                       新建会话后进入交互
//     gm -l                       列出会话（编号可直接给 -s）
//     gm -s 3                     指定第 3 个会话
//     gm --start                  应用没在跑时先把它拉起来
//     gm -v                       显示思考过程与工具输出
//
// 交互式里的命令：/list /use N /new /stop /verbose /help /quit
"use strict";
const { spawn } = require("child_process");
const fs = require("fs");
const path = require("path");
const readline = require("readline");

const ROOT = __dirname;
const DATA_DIR = process.env.GM_DATA_DIR || path.join(ROOT, "data");
const STATE_FILE = path.join(DATA_DIR, "server.json");

const USE_COLOR = Boolean(process.stdout.isTTY) && !process.env.NO_COLOR;
function paint(code, text) {
  return USE_COLOR ? `\x1b[${code}m${text}\x1b[0m` : String(text);
}
const dim = (t) => paint("2", t);
const bold = (t) => paint("1", t);
const cyan = (t) => paint("36", t);
const green = (t) => paint("32", t);
const red = (t) => paint("31", t);
const yellow = (t) => paint("33", t);

class CliError extends Error {}

// ---------------------------------------------------------------- 交互输入

let rl = null;
let activeStream = null;
let streamInterrupted = false;

function getRl() {
  if (!rl) {
    rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
      terminal: Boolean(process.stdin.isTTY && process.stdout.isTTY),
    });
    rl.on("SIGINT", handleSigint);
  }
  return rl;
}

/** 问一行；输入结束（Ctrl+D / Ctrl+C）返回 null。 */
function ask(prompt) {
  return new Promise((resolve) => {
    const r = getRl();
    let done = false;
    const onClose = () => {
      if (done) return;
      done = true;
      r.removeListener("close", onClose);
      resolve(null);
    };
    r.once("close", onClose);
    r.question(prompt, (ans) => {
      if (done) return;
      done = true;
      r.removeListener("close", onClose);
      resolve(ans);
    });
  });
}

function handleSigint() {
  if (activeStream) {
    streamInterrupted = true;
    try { activeStream.abort(); } catch (e) { /* 已经结束 */ }
    return;
  }
  if (rl) {
    rl.close();
    return;
  }
  process.exit(130);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ---------------------------------------------------------------- 连接

function readRuntime() {
  let st;
  try {
    st = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
  } catch (e) {
    throw new CliError(`应用没有在运行（找不到 ${path.relative(ROOT, STATE_FILE)}）`);
  }
  const port = Number.parseInt(st && st.port, 10) || 0;
  const token = String((st && st.token) || "");
  if (!port) throw new CliError("runtime 文件里没有端口，请重启应用");
  if (!token) throw new CliError("runtime 文件里没有令牌：这个实例是旧版本，重启应用后再试");
  return { base: `http://127.0.0.1:${port}`, token };
}

/** Electron 窗口壳可执行文件（发布包只保留改好图标的 Galgame_monster.exe）。 */
function electronShell() {
  const dist = path.join(ROOT, "desktop", "node_modules", "electron", "dist");
  for (const name of ["Galgame_monster.exe", "electron.exe"]) {
    const p = path.join(dist, name);
    try {
      if (fs.statSync(p).isFile()) return p;
    } catch (e) { /* 继续找下一个 */ }
  }
  return "";
}

async function startApp() {
  const exe = electronShell();
  if (!exe) throw new CliError("找不到 Electron 窗口壳（desktop/node_modules/electron/dist）");
  const child = spawn(exe, [path.join(ROOT, "desktop", "main.js")], {
    cwd: ROOT, detached: true, stdio: "ignore",
  });
  child.unref();
  const deadline = Date.now() + 45000;
  while (Date.now() < deadline) {
    await sleep(500);
    try {
      return readRuntime();
    } catch (e) {
      if (!(e instanceof CliError)) throw e;
    }
  }
  throw new CliError("启动超时：应用没能在 45 秒内就绪");
}

function errText(e) {
  if (!e) return "未知错误";
  const code = e.cause && e.cause.code ? `（${e.cause.code}）` : "";
  return `${e.message || String(e)}${code}`;
}

class Client {
  constructor(base, token) {
    this.base = base;
    this.token = token;
  }

  async request(pathname, { body, method, timeoutMs = 60000 } = {}) {
    const headers = { "X-Auth-Token": this.token };
    const init = { method: method || (body !== undefined ? "POST" : "GET"), headers };
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    let timer = null;
    if (timeoutMs > 0) {
      const ctrl = new AbortController();
      init.signal = ctrl.signal;
      timer = setTimeout(() => ctrl.abort(), timeoutMs);
    }
    try {
      let res;
      try {
        res = await fetch(this.base + pathname, init);
      } catch (e) {
        throw new CliError(errText(e));
      }
      if (!res.ok) {
        let msg = "";
        try {
          const j = await res.json();
          msg = j.message || "";
        } catch (e) { /* 非 JSON 错误体 */ }
        throw new CliError(msg || `HTTP ${res.status}`);
      }
      const raw = await res.text();
      try {
        return JSON.parse(raw || "{}");
      } catch (e) {
        return {};
      }
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async state() {
    return this.request("/api/state", { timeoutMs: 20000 });
  }

  async sessions() {
    const payload = (await this.state()).sessions || {};
    return [payload.sessions || [], payload.current || ""];
  }

  async newSession() {
    const r = await this.request("/api/session/new", { body: {} });
    return String((r.sessions || {}).current || "");
  }

  async stop(sid) {
    return this.request("/api/stop", { body: { session_id: sid } });
  }

  /** 发一条消息，边收边打印。返回 done 事件；被 Ctrl+C 中断返回 null。 */
  async stream(sid, text, verbose = false, autoYes = false) {
    const payload = JSON.stringify({
      session_id: sid,
      content: text,
      think_enabled: true,
      think_level: "high",
      search_enabled: false,
    });
    const controller = new AbortController();
    activeStream = controller;
    streamInterrupted = false;

    let res;
    try {
      res = await fetch(this.base + "/api/chat", {
        method: "POST",
        headers: { "X-Auth-Token": this.token, "Content-Type": "application/json" },
        body: payload,
        signal: controller.signal,
      });
    } catch (e) {
      activeStream = null;
      if (streamInterrupted) {
        streamInterrupted = false;
        return null;
      }
      throw new CliError(errText(e));
    }
    if (!res.ok) {
      let msg = `HTTP ${res.status}`;
      try {
        const j = await res.json();
        msg = j.message || j.error || msg;
      } catch (e) { /* 非 JSON 错误体 */ }
      activeStream = null;
      throw new CliError(msg);
    }

    let thinkOpen = false;
    let wrote = false;
    let doneObj = {};
    const closeThink = () => {
      if (thinkOpen) {
        process.stdout.write("\n");
        thinkOpen = false;
      }
    };
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    let aborted = false;

    try {
      outer: while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let idx;
        while ((idx = buf.indexOf("\n")) >= 0) {
          const rawLine = buf.slice(0, idx).replace(/\r$/, "");
          buf = buf.slice(idx + 1);
          const line = rawLine.trim();
          if (!line.startsWith("data:")) continue;
          const data = line.slice(5).trim();
          if (!data) continue;
          let ev;
          try {
            ev = JSON.parse(data);
          } catch (e) {
            continue;
          }
          const kind = ev && ev.type;
          if (kind === "reasoning") {
            if (verbose) {
              if (!thinkOpen && !wrote) {
                process.stdout.write(dim("思考 … "));
                thinkOpen = true;
              }
              process.stdout.write(dim(String(ev.text || "")));
            }
          } else if (kind === "delta") {
            closeThink();
            process.stdout.write(String(ev.text || ""));
            wrote = true;
          } else if (kind === "tool") {
            closeThink();
            process.stdout.write("\n" + dim("  ⚙ " + String(ev.name || "tool") + argText(ev.args)));
          } else if (kind === "tool_done") {
            if (ev.ok === false) {
              process.stdout.write("\n" + red("  ✘ " + String(ev.name || "")) + "\n");
            } else if (verbose) {
              const ms = ev.ms ? ` · ${Number.parseInt(ev.ms, 10)}ms` : "";
              process.stdout.write("\n" + dim(`  ✔ ${String(ev.name || "")}${ms}`));
            }
          } else if (kind === "approval") {
            closeThink();
            await this.approval(ev, sid, autoYes);
          } else if (kind === "ask") {
            closeThink();
            await this.answer(ev);
          } else if (kind === "error") {
            closeThink();
            process.stdout.write("\n" + red(String(ev.message || "出错了")) + "\n");
          } else if (kind === "end_reason") {
            if (verbose && ev.reason) {
              process.stdout.write("\n" + dim("结束原因：" + String(ev.reason)));
            }
          } else if (kind === "done") {
            doneObj = ev;
            try { reader.cancel(); } catch (e) { /* 已关闭 */ }
            break outer;
          }
        }
      }
    } catch (e) {
      if (streamInterrupted) {
        aborted = true;
      } else if (e instanceof CliError) {
        throw e;
      } else {
        throw new CliError(errText(e));
      }
    } finally {
      activeStream = null;
    }

    if (aborted || streamInterrupted) {
      streamInterrupted = false;
      return null;
    }
    closeThink();
    if (!wrote && Object.keys(doneObj).length === 0) process.stdout.write(dim("（没有输出）"));
    process.stdout.write("\n");
    return doneObj;
  }

  async approval(ev, sid, autoYes) {
    const name = String((ev && ev.name) || "工具");
    const arg = argText(ev && ev.args);
    const reason = String((ev && ev.reason) || "");
    process.stdout.write("\n" + yellow(`需要确认：${name}${arg}`) + "\n");
    if (reason) process.stdout.write(dim("  " + reason) + "\n");
    let ok = autoYes;
    let remember = false;
    if (process.stdin.isTTY && !autoYes) {
      const ans = String((await ask("允许？[y]允许 / [n]拒绝 / [a]本轮都允许：")) || "").trim().toLowerCase();
      ok = ["y", "a", "yes"].includes(ans);
      remember = ["a", "always"].includes(ans);
    }
    await this.request("/api/agent/approve", {
      body: { session_id: sid, aid: ev && ev.aid, ok, remember, always: false },
      timeoutMs: 20000,
    });
    process.stdout.write(dim("  → " + (ok ? "已允许" : "已拒绝")) + "\n");
  }

  async answer(ev) {
    const qs = (ev && ev.questions) || [];
    const qid = ev && ev.qid;
    if (!qs.length || !qid) return;
    for (const q of qs) {
      process.stdout.write("\n" + cyan("AI 问：") + String((q && q.question) || "") + "\n");
    }
    if (!process.stdin.isTTY) {
      await this.request("/api/agent/ask/dismiss", { body: { qid }, timeoutMs: 20000 });
      process.stdout.write(dim("  → 非交互模式，交给 AI 自行决定") + "\n");
      return;
    }
    const answers = [];
    for (let i = 0; i < qs.length; i += 1) {
      answers.push(String((await ask("回答：")) || "").trim());
    }
    await this.request("/api/agent/answer", { body: { qid, answers }, timeoutMs: 20000 });
  }
}

/** 把工具参数压成一行预览。 */
function argText(args) {
  if (!args) return "";
  let s;
  try {
    s = JSON.stringify(args);
  } catch (e) {
    s = String(args);
  }
  s = s.replace(/\s+/g, " ").trim();
  return " · " + (s.length > 80 ? s.slice(0, 80) + "…" : s);
}

// ---------------------------------------------------------------- 会话

function pad2(n) { return String(n).padStart(2, "0"); }

function formatTime(sec) {
  const d = new Date(Number(sec) * 1000);
  return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function printSessions(sessions, current) {
  if (!sessions.length) {
    console.log(dim("（还没有会话）"));
    return;
  }
  sessions.forEach((s, i) => {
    const mark = s.id === current ? green("●") : " ";
    const title = String(s.title || "新对话").replace(/\n/g, " ");
    const ts = formatTime(s.updated_at || s.updated || 0);
    console.log(`${mark} ${String(i + 1).padStart(2)}. ${title.slice(0, 52)}  ${dim(ts)}`);
  });
}

function pickSession(sessions, current, arg) {
  if (!arg) {
    if (current) return current;
    return sessions.length ? sessions[0].id : "";
  }
  if (/^\d+$/.test(String(arg))) {
    const idx = Number.parseInt(arg, 10);
    if (idx >= 1 && idx <= sessions.length) return sessions[idx - 1].id;
  }
  for (const s of sessions) {
    if (s.id === arg) return arg;
  }
  throw new CliError(`找不到会话：${arg}（用 -l 看编号）`);
}

const HELP = `命令：
  /list        列出会话
  /use N       切到第 N 个会话
  /new         新建会话
  /stop        停止正在生成的回复
  /verbose     切换「显示思考与工具输出」
  /help        这份帮助
  /quit        退出（Ctrl+D 也行）`;

const USAGE = `用法：gm [选项]

选项：
  -p, --prompt TEXT   单次问答：发完这条就退出
  -n, --new           新建会话
  -l, --list          列出会话
  -s, --session ID    指定会话（编号或 id）
      --start         应用没在运行时先启动它
  -v, --verbose       显示思考过程与工具输出
      --yes           自动允许需要确认的工具（谨慎）
      --url URL       直接指定服务地址（默认读 data/server.json）
      --token TOKEN   直接指定令牌（配合 --url）`;

function parseArgs(argv) {
  const out = {
    prompt: undefined, newSession: false, list: false, session: undefined,
    start: false, verbose: false, yes: false, url: undefined, token: undefined, help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    let a = String(argv[i]);
    let inline;
    if (a.startsWith("--") && a.includes("=")) {
      const k = a.indexOf("=");
      inline = a.slice(k + 1);
      a = a.slice(0, k);
    }
    const next = () => {
      if (inline !== undefined) return inline;
      i += 1;
      if (i >= argv.length) throw new CliError(`参数 ${a} 缺少值`);
      return String(argv[i]);
    };
    if (a === "-p" || a === "--prompt") out.prompt = next();
    else if (a === "-n" || a === "--new") out.newSession = true;
    else if (a === "-l" || a === "--list") out.list = true;
    else if (a === "-s" || a === "--session") out.session = next();
    else if (a === "--start") out.start = true;
    else if (a === "-v" || a === "--verbose") out.verbose = true;
    else if (a === "--yes") out.yes = true;
    else if (a === "--url") out.url = next();
    else if (a === "--token") out.token = next();
    else if (a === "-h" || a === "--help") out.help = true;
    else throw new CliError(`未知参数：${a}（用 --help 查看用法）`);
  }
  return out;
}

async function main(argv) {
  const args = parseArgs(argv);
  if (args.help) {
    console.log(USAGE);
    return 0;
  }
  let base;
  let token;
  try {
    if (args.url && args.token) {
      base = args.url;
      token = args.token;
    } else {
      ({ base, token } = readRuntime());
    }
  } catch (e) {
    if (!(e instanceof CliError)) throw e;
    if (!args.start) throw e;
    ({ base, token } = await startApp());
  }

  const cli = new Client(base, token);
  let sessions;
  let current;
  [sessions, current] = await cli.sessions();

  if (args.list) {
    printSessions(sessions, current);
    return 0;
  }
  if (args.newSession) {
    current = await cli.newSession();
    [sessions, current] = await cli.sessions();
  }
  if (args.session) current = pickSession(sessions, current, args.session);
  if (!current) {
    current = await cli.newSession();
    [sessions, current] = await cli.sessions();
  }

  let verbose = Boolean(args.verbose);
  if (args.prompt !== undefined) {
    const done = await cli.stream(current, args.prompt, verbose, args.yes);
    return done === null ? 130 : 0;
  }

  const title = ((sessions.find((s) => s.id === current) || {}).title) || "新对话";
  console.log(dim(`已连接 ${base} · 会话：${title}`));
  console.log(dim("输入 /help 看命令，Ctrl+D 退出"));
  process.on("SIGINT", handleSigint);
  while (true) {
    const line = await ask(cyan("› "));
    if (line === null) {
      console.log();
      break;
    }
    const text = String(line).trim();
    if (!text) continue;
    if (text === "/quit" || text === "/exit" || text === "/q") break;
    if (text === "/help") {
      console.log(HELP);
      continue;
    }
    if (text === "/verbose") {
      verbose = !verbose;
      console.log(dim("思考/工具输出：" + (verbose ? "开" : "关")));
      continue;
    }
    if (text === "/list") {
      [sessions, current] = await cli.sessions();
      printSessions(sessions, current);
      continue;
    }
    if (text.startsWith("/use")) {
      const arg = text.slice(4).trim();
      [sessions, current] = await cli.sessions();
      try {
        current = pickSession(sessions, current, arg);
        const t = ((sessions.find((s) => s.id === current) || {}).title) || "";
        console.log(dim("已切到：" + (t || "新对话")));
      } catch (e) {
        if (e instanceof CliError) console.log(red(e.message));
        else throw e;
      }
      continue;
    }
    if (text === "/new") {
      current = await cli.newSession();
      console.log(dim("已新建会话"));
      continue;
    }
    if (text === "/stop") {
      try {
        await cli.stop(current);
        console.log(dim("已发送停止"));
      } catch (e) {
        if (e instanceof CliError) console.log(red(e.message));
        else throw e;
      }
      continue;
    }
    try {
      const done = await cli.stream(current, text, verbose, args.yes);
      if (done === null) {
        process.stdout.write("\n");
        try { await cli.stop(current); } catch (e) { /* 已停止 */ }
        console.log(dim("已中断"));
      }
    } catch (e) {
      if (e instanceof CliError) console.log(red("失败：" + e.message));
      else throw e;
    }
    try {
      [sessions, current] = await cli.sessions();
    } catch (e) {
      if (!(e instanceof CliError)) throw e;
    }
  }
  return 0;
}

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => {
    if (rl) {
      try { rl.close(); } catch (e) { /* 已关闭 */ }
      rl = null;
    }
    process.exitCode = code || 0;
  }).catch((e) => {
    if (rl) {
      try { rl.close(); } catch (e2) { /* 已关闭 */ }
      rl = null;
    }
    if (e instanceof CliError) process.stderr.write(red(e.message) + "\n");
    else process.stderr.write(red(String((e && e.stack) || e)) + "\n");
    process.exitCode = 1;
  });
}

module.exports = { Client, CliError, parseArgs, pickSession, readRuntime };
