/**
 * IDE 内置终端（对齐 app/terminal.py）：PTY + 环形缓冲 + 订阅队列。
 *
 * 优先用 Bun 1.4+ 自带的 `Bun.Terminal`（Windows 下为 ConPTY）；
 * 当前运行时没有 PTY 时**明确降级**为管道模式的持久 shell（sandboxWin.ShellSession），
 * 并在 snapshot / terminalMode() 里标出模式。降级模式的差异：
 * - 没有真正的窗口尺寸与 Ctrl+C（interrupt 会杀掉 shell 进程）；
 * - 不支持自定义 shell（固定用 SHELL_AGENT，无 profile）；
 * - 输出靠轮询快照转发，延迟约 120ms。
 * 与 Python 版的差异：没有 OS 沙箱（AppContainer）分支。
 */
import { randomBytes } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { SHELL_AGENT, ShellSession } from "./sandboxWin.ts";

export { SHELL_AGENT };

export const BUFFER_CHARS = 200_000;
export const IDLE_SECONDS = 2 * 3600;
export const MAX_TERMS = 8;
const SWEEP_MS = 300_000;
/** 降级（管道）模式轮询间隔：把新输出转成订阅事件。 */
const PIPE_POLL_MS = 120;

export type TerminalMode = "pty" | "pipe";

export class TerminalError extends Error {}

interface Pty {
  write(data: string | Uint8Array): void;
  resize(cols: number, rows: number): void;
  close(): void;
  readonly closed: boolean;
}

interface PtyCtor {
  new (opts: {
    cols: number;
    rows: number;
    data: (term: unknown, chunk: Uint8Array) => void;
  }): Pty;
}

function ptyCtor(): PtyCtor | null {
  const ctor = (Bun as unknown as { Terminal?: PtyCtor }).Terminal;
  return ctor ?? null;
}

/** 当前运行时能不能用真正的 PTY / ConPTY。 */
export function terminalAvailable(): boolean {
  return ptyCtor() !== null;
}

/** 实际会用的终端模式：pty（ConPTY）或 pipe（明确降级）。 */
export function terminalMode(): TerminalMode {
  return ptyCtor() ? "pty" : "pipe";
}

export interface TerminalSub {
  items: Array<string | null>;
  wake: (() => void) | null;
}

export interface Snapshot {
  text: string;
  off: number;
  truncated: boolean;
  alive: boolean;
  cwd: string;
  tid: string;
  /** pty = ConPTY；pipe = 无 PTY 时的降级实现。 */
  mode: TerminalMode;
}

function defaultShell(): string[] {
  if (process.platform === "win32") return ["powershell.exe", "-NoLogo"];
  return [process.env["SHELL"] || "/bin/sh", "-l"];
}

export class Terminal {
  sid: string;
  tid: string;
  cwd: string;
  startedAt: number;
  lastActive: number;
  alive = true;
  readonly mode: TerminalMode;
  private buf = "";
  private start = 0;
  private subs: TerminalSub[] = [];
  private pty: Pty | null = null;
  private proc: ReturnType<typeof Bun.spawn> | null = null;
  private pipe: ShellSession | null = null;
  private pipeOff = 0;
  private poller: ReturnType<typeof setInterval> | null = null;

  constructor(
    sid: string,
    sandbox: string,
    cols = 120,
    rows = 30,
    env?: Record<string, string> | null,
    shell?: string[] | null,
  ) {
    this.sid = sid;
    this.tid = "t_" + randomBytes(5).toString("hex");
    this.cwd = sandbox;
    this.startedAt = Date.now() / 1000;
    this.lastActive = this.startedAt;
    const ctor = ptyCtor();
    if (!ctor) {
      // 降级：没有 PTY 时用管道模式；shell 参数被忽略（固定 SHELL_AGENT）。
      this.mode = "pipe";
      this.pipe = new ShellSession(sid, sandbox, env ?? null, cols, rows);
      this.alive = this.pipe.alive;
      this.poller = setInterval(() => this.pumpPipe(), PIPE_POLL_MS);
      try {
        this.poller.unref?.();
      } catch {
        /* ignore */
      }
      return;
    }
    this.mode = "pty";
    this.pty = new ctor({
      cols: Math.max(20, Math.trunc(cols)),
      rows: Math.max(5, Math.trunc(rows)),
      data: (_term, chunk) => {
        this.append(Buffer.from(chunk).toString("utf8"));
      },
    });
    const merged = { ...process.env, ...(env ?? {}) } as Record<string, string>;
    this.proc = Bun.spawn(shell ?? defaultShell(), {
      cwd: sandbox,
      env: merged,
      terminal: this.pty,
    } as unknown as Parameters<typeof Bun.spawn>[1]);
    void this.proc.exited.then(() => {
      this.alive = false;
      this.broadcast(null);
    });
  }

  /** 降级模式：把管道 shell 的新输出转成 append / 死亡事件。 */
  private pumpPipe(): void {
    const p = this.pipe;
    if (!p) return;
    let snap;
    try {
      snap = p.snapshot(this.pipeOff);
    } catch {
      return;
    }
    this.pipeOff = snap.off;
    if (snap.text) this.append(snap.text);
    if (!snap.alive && this.alive) {
      this.alive = false;
      this.broadcast(null);
      this.stopPoller();
    }
  }

  private stopPoller(): void {
    if (!this.poller) return;
    try {
      clearInterval(this.poller);
    } catch {
      /* ignore */
    }
    this.poller = null;
  }


  // ---------------- 输出 ----------------

  private append(text: string): void {
    const cut = Math.max(0, this.buf.length + text.length - BUFFER_CHARS);
    if (cut > 0) {
      this.buf = (this.buf + text).slice(cut);
      this.start += cut;
    } else {
      this.buf += text;
    }
    this.broadcast(text);
  }

  private broadcast(text: string | null): void {
    for (const sub of [...this.subs]) {
      sub.items.push(text);
      const wake = sub.wake;
      sub.wake = null;
      if (wake) wake();
    }
  }

  /** 返回 since 之后的新增输出；已经滚出缓冲时给 truncated=True 并回吐全量。 */
  snapshot(since = 0): Snapshot {
    const total = this.start + this.buf.length;
    const from = Math.max(0, Math.trunc(since || 0));
    const truncated = from < this.start;
    const text = truncated ? this.buf : this.buf.slice(Math.max(0, from - this.start));
    return {
      text, off: total, truncated,
      alive: this.alive, cwd: this.cwdOf(this.buf), tid: this.tid, mode: this.mode,
    };
  }

  /** 从 PowerShell 提示符里读当前目录；读不到就返回启动目录。 */
  private cwdOf(buf: string): string {
    const tail = buf.slice(-4000);
    const re = /(?:^|\n)PS ([A-Za-z]:\\[^>\r\n]*)>/g;
    let last = "";
    for (const m of tail.matchAll(re)) last = m[1];
    return last ? last.trim() : this.cwd;
  }

  subscribe(): TerminalSub {
    const sub: TerminalSub = { items: [], wake: null };
    this.subs.push(sub);
    if (!this.alive) sub.items.push(null);
    return sub;
  }

  unsubscribe(sub: TerminalSub | null): void {
    if (!sub) return;
    const i = this.subs.indexOf(sub);
    if (i >= 0) this.subs.splice(i, 1);
  }

  // ---------------- 输入 ----------------

  write(text: string): boolean {
    if (!this.alive) return false;
    try {
      if (this.pipe) this.pipe.write(text);
      else this.pty?.write(text);
    } catch {
      return false;
    }
    this.lastActive = Date.now() / 1000;
    return true;
  }

  resize(cols: number, rows: number): boolean {
    const c = Math.max(20, Math.trunc(cols));
    const r = Math.max(5, Math.trunc(rows));
    try {
      if (this.pipe) this.pipe.resize(c, r);
      else this.pty?.resize(c, r);
      this.lastActive = Date.now() / 1000;
      return true;
    } catch {
      return false;
    }
  }

  /** 真 Ctrl+C：PTY 收到 ETX 会向前台进程发 SIGINT；降级模式只能杀进程。 */
  interrupt(): boolean {
    if (!this.alive) return false;
    try {
      if (this.pipe) {
        // 管道模式无法发 SIGINT：只能结束 shell，下一次 run 会重建。
        this.pipe.interrupt();
        this.alive = false;
        this.broadcast(null);
        this.stopPoller();
      } else {
        this.pty?.write("\u0003");
      }
      this.lastActive = Date.now() / 1000;
      return true;
    } catch {
      return false;
    }
  }

  kill(): void {
    this.alive = false;
    this.stopPoller();
    try {
      if (this.pipe) this.pipe.kill();
      else this.proc?.kill();
    } catch {
      /* ignore */
    }
    try {
      this.pty?.close();
    } catch {
      /* ignore */
    }
    this.broadcast(null);
  }

  clear(): boolean {
    this.start += this.buf.length;
    this.buf = "";
    return true;
  }
}

// ---------------------------------------------------------------- 管理

const TERMS = new Map<string, Terminal>();
const BY_SID = new Map<string, string>();

function dropOne(t: Terminal): void {
  t.kill();
  TERMS.delete(t.tid);
  if (BY_SID.get(t.sid) === t.tid) BY_SID.delete(t.sid);
}

export interface StartOptions {
  cols?: number;
  rows?: number;
  force?: boolean;
  fresh?: boolean;
  env?: Record<string, string> | null;
  shell?: string[] | null;
}

/** 取（或创建）该会话的终端；没有 PTY 时自动降级为管道模式。 */
export function startTerminal(sid: string, sandbox: string, opts: StartOptions = {}): Terminal {
  if (!sid || !sandbox || !existsSync(sandbox) || !statSync(sandbox).isDirectory()) {
    throw new TerminalError("沙箱目录不可用，请先选择目录");
  }
  const cols = Math.max(20, Math.min(500, Math.trunc(opts.cols ?? 120)));
  const rows = Math.max(5, Math.min(200, Math.trunc(opts.rows ?? 30)));
  const oldTid = BY_SID.get(sid);
  const old = oldTid ? TERMS.get(oldTid) : undefined;
  if (!opts.fresh) {
    if (old && old.alive && !opts.force) {
      old.resize(cols, rows);
      old.lastActive = Date.now() / 1000;
      return old;
    }
    if (old) dropOne(old);
  }
  if (TERMS.size >= MAX_TERMS) {
    throw new TerminalError(`同时最多打开 ${MAX_TERMS} 个终端，请先关闭一个`);
  }
  const t = new Terminal(sid, sandbox, cols, rows, opts.env ?? null, opts.shell ?? null);
  if (!t.alive) {
    throw new TerminalError("当前运行时既没有 PTY，也无法启动降级 shell");
  }
  TERMS.set(t.tid, t);
  // 新建的终端（含新页签 / 重启）就是该会话当前终端；旧页签仍留在 TERMS 里，
  // 不能因为 oldTid 存在就跳过映射，否则会留下按会话找不到的孤儿终端。
  BY_SID.set(sid, t.tid);
  return t;
}

export function getTerminal(tid: unknown): Terminal | null {
  return TERMS.get(String(tid ?? "")) ?? null;
}

/** 按会话取终端；不存在返回 null（不创建）。对齐 terminal.get_by_sid。 */
export function getTerminalBySid(sid: unknown): Terminal | null {
  const tid = BY_SID.get(String(sid ?? ""));
  return tid ? getTerminal(tid) : null;
}

/** 按会话关掉终端（Agent 的 shell close 用）。对齐 terminal.drop_by_sid。 */
export function dropTerminalBySid(sid: unknown): boolean {
  const tid = BY_SID.get(String(sid ?? ""));
  return tid ? dropTerminal(tid) : false;
}

export function dropTerminal(tid: unknown): boolean {
  const t = getTerminal(tid);
  if (!t) return false;
  dropOne(t);
  return true;
}

export function killAllTerminals(): void {
  const items = [...TERMS.values()];
  TERMS.clear();
  BY_SID.clear();
  for (const t of items) t.kill();
}

// 定期回收空闲 / 已退出的终端，避免进程堆积
const sweeper = setInterval(() => {
  const now = Date.now() / 1000;
  for (const t of [...TERMS.values()]) {
    if (!t.alive && now - t.lastActive > 600) dropOne(t);
    else if (now - t.lastActive > IDLE_SECONDS) dropOne(t);
  }
}, SWEEP_MS);
try {
  sweeper.unref?.();
} catch {
  /* ignore */
}

process.on("exit", () => {
  try {
    killAllTerminals();
  } catch {
    /* ignore */
  }
});
