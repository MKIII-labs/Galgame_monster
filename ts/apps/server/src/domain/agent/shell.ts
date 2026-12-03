/**
 * Agent 持久 shell：对齐 app/agent/tools_exec.py 的 `_t_shell` 与 app/terminal.py。
 *
 * 每个会话一个独立终端（key = `${sid}:agent`），与 IDE 面板的终端互不干扰；
 * 模型读写的是「绝对偏移」，所以只要记住上次读到哪里，就能增量取输出。
 * 终端实现走 `domain/terminal.ts`：有 ConPTY 用真 PTY，没有则降级为管道模式。
 */
import {
  cleanOutput, cmdEnv, SHELL_WAIT_DEFAULT, SHELL_WAIT_MAX, shellIdle,
} from "./exec.ts";
import {
  dropTerminalBySid, getTerminalBySid, SHELL_AGENT, startTerminal, TerminalError,
} from "../terminal.ts";
import { available as sandboxAvailable } from "../sandboxWin.ts";
import { loadConfig } from "../config.ts";

type Dict = Record<string, unknown>;

/** 每个会话记住「上次读到的绝对偏移」；close 时丢弃。 */
const SHELL_OFF = new Map<string, number>();
/** 每个会话只提示一次「持久 shell 未沙箱化」。 */
const SHELL_WARNED = new Set<string>();

function isolationNote(key: string): string {
  if (SHELL_WARNED.has(key)) return "";
  let enabled = true;
  try {
    enabled = loadConfig()["agent_os_sandbox"] !== false;
  } catch {
    enabled = true;
  }
  if (!enabled || !sandboxAvailable()) return "";
  SHELL_WARNED.add(key);
  return "⚠ 持久 shell 运行在普通 PowerShell 子进程里，未启用 AppContainer；"
    + "需要 OS 级隔离时请改用 run_command。\n\n";
}
/** 同一 key 的调用串行化（Python 用 _SHELL_LOCK，这里用 promise 链）。 */
const CHAINS = new Map<string, Promise<unknown>>();

export interface ShellOptions {
  /** 会话 id；没有时直接报错（与 Python 的 caps.sid 一致）。 */
  sid?: unknown;
  /** 停止信号：轮询期间发现已停止就提前返回。 */
  stop?: { isSet(): boolean } | null;
}

function serialize<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = CHAINS.get(key) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  CHAINS.set(key, next.then(() => undefined, () => undefined));
  return next;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function isDict(v: unknown): v is Dict {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function strOf(v: unknown): string {
  return v == null ? "" : String(v);
}

function intOf(v: unknown, fallback: number): number {
  const n = Number(v);
  return Number.isFinite(n) ? Math.trunc(n) : fallback;
}

/** 持久 shell 的一个动作：run / read / interrupt / input / status / close。 */
async function runOnce(sandbox: string, args: Dict, sid: string, stop: ShellOptions["stop"]): Promise<string> {
  const action = strOf(args["action"] || "run").trim().toLowerCase();
  const key = sid + ":agent";
  if (action === "close") {
    SHELL_OFF.delete(key);
    dropTerminalBySid(key);
    return "已关闭 shell";
  }
  if (action === "status") {
    const t = getTerminalBySid(key);
    if (!t) return "终端未启动（还没有执行过 run）";
    const snap = t.snapshot(0);
    const tail = cleanOutput(snap.text.slice(-4000)).slice(-1200);
    return isolationNote(key) + "终端状态：" + (snap.alive ? "运行中" : "已退出")
      + "\n工作目录：" + (snap.cwd || sandbox)
      + "\n缓冲偏移：" + snap.off
      + (snap.truncated ? "（缓冲区已滚动，以下为当前全部）" : "")
      + "\n最近输出：\n" + (tail || "（空）");
  }
  if (!["run", "read", "interrupt", "input"].includes(action)) {
    return "❌ action 只能是 run / read / interrupt / close / input / status";
  }
  let t;
  try {
    t = startTerminal(key, sandbox, { env: cmdEnv(), shell: SHELL_AGENT });
  } catch (e) {
    if (e instanceof TerminalError) return "❌ " + e.message;
    throw e;
  }
  const first = !SHELL_OFF.has(key);
  if (first && action === "run") {
    // 首次创建：等提示符出现再写命令，否则命令可能发在 PowerShell 就绪之前
    const deadline = Date.now() + 6000;
    while (Date.now() < deadline && !t.snapshot(0).text) {
      await sleep(150);
    }
  }
  let off = SHELL_OFF.get(key);
  const nowOff = t.snapshot(0).off;
  if (off === undefined || off > nowOff) {
    // 首次使用，或旧进程被回收后偏移已经失效：从当前末尾开始读
    off = nowOff;
    SHELL_OFF.set(key, off);
  }
  if (action === "interrupt") {
    return t.interrupt() ? "已发送 Ctrl+C" : "❌ 发送 Ctrl+C 失败";
  }
  if (action === "read") {
    const snap = t.snapshot(off);
    SHELL_OFF.set(key, snap.off);
    return cleanOutput(snap.text) || "（没有新输出）";
  }
  if (action === "input") {
    let text = strOf(args["text"]);
    if (!text) return "❌ input 需要 text（要写入终端的字符）";
    if (args["enter"] !== false && !text.endsWith("\r") && !text.endsWith("\n")) {
      text += "\r";
    }
    if (!t.write(text)) return "❌ 写入终端失败（进程可能已退出，请重新 run）";
    return "已向终端写入 " + text.length + " 个字符"
      + (text.endsWith("\r") ? "（含回车）" : "") + "。用 read 或 status 查看输出。";
  }
  const command = strOf(args["command"]).trim();
  if (!command) return "❌ run 需要 command";
  if (!t.write(command + "\r")) return "❌ shell 进程已退出，请重新执行（会自动重建）";
  let wait = intOf(args["wait"] || SHELL_WAIT_DEFAULT, SHELL_WAIT_DEFAULT);
  wait = Math.max(1, Math.min(wait, SHELL_WAIT_MAX));
  const deadline = Date.now() + wait * 1000;
  let got = "";
  let snap = t.snapshot(off);
  while (Date.now() < deadline) {
    if (stop?.isSet()) break;
    snap = t.snapshot(off);
    if (snap.text) {
      got += snap.text;
      off = snap.off;
    }
    // 回到提示符 = 命令跑完了；否则继续等到 wait 上限（慢命令先回显后输出）
    if (got && shellIdle(got)) break;
    await sleep(250);
  }
  SHELL_OFF.set(key, off);
  let body = cleanOutput(got);
  if (!body) {
    return isolationNote(key) + "（命令已发送，" + wait + " 秒内没有输出；可能没被终端接收。"
      + "请重试一次，或用 action=read 继续取输出）";
  }
  if (Date.now() >= deadline && got) {
    body += "\n\n（命令可能仍在运行：用 read 继续取输出，interrupt 中断）";
  }
  return isolationNote(key) + body;
}

/** 执行一次持久 shell 调用；失败（缺少会话 id 等）返回以 ❌ 开头的文本。 */
export async function runShell(
  sandbox: unknown,
  argsIn: unknown,
  options: ShellOptions = {},
): Promise<string> {
  const sid = strOf(options.sid).trim();
  if (!sid) return "❌ shell 需要会话 id（caps.sid）";
  const root = strOf(sandbox).trim();
  if (!root) return "❌ shell 需要先设置 Agent 沙箱目录";
  const args = isDict(argsIn) ? argsIn : {};
  return serialize(sid + ":agent", () => runOnce(root, args, sid, options.stop));
}
