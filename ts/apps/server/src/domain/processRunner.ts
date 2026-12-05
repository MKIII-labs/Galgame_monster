/**
 * 异步子进程执行：替代请求热路径里的 spawnSync，避免长命令卡住整个事件循环。
 *
 * - 统一超时 / 输出上限 / 中止信号；超时会杀掉进程；
 * - stdout / stderr 以 Buffer 返回（git status 的 -z 输出需要按字节解析）；
 * - 启动失败（如 ENOENT）不抛异常，放在 error 字段里由调用方转成业务错误。
 */
import { spawn, spawnSync } from "node:child_process";

export interface ProcessResult {
  code: number | null;
  ok: boolean;
  stdout: Buffer;
  stderr: Buffer;
  timedOut: boolean;
  truncated: boolean;
  /** 启动失败原因；ENOENT 表示找不到可执行文件。 */
  error: string;
  ms: number;
}

export interface ProcessOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  input?: string | Buffer;
  timeoutMs?: number;
  maxBytes?: number;
  signal?: AbortSignal;
  /** 超时 / 中止时连子进程树一起杀（Windows 用 taskkill /T）。 */
  killTree?: boolean;
}

export function runProcess(
  exe: string,
  args: string[],
  opts: ProcessOptions = {},
): Promise<ProcessResult> {
  const started = Date.now();
  const maxBytes = Math.max(1024, Math.trunc(opts.maxBytes ?? 16 * 1024 * 1024));
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(exe, args, {
        cwd: opts.cwd,
        env: opts.env ?? process.env,
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (e) {
      resolve({
        code: null, ok: false, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0),
        timedOut: false, truncated: false, error: (e as Error).message,
        ms: Date.now() - started,
      });
      return;
    }

    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let outLen = 0;
    let errLen = 0;
    let truncated = false;
    let timedOut = false;
    let spawnError = "";
    let settled = false;

    const kill = (): void => {
      if (opts.killTree && child.pid && process.platform === "win32") {
        try {
          spawnSync("taskkill", ["/T", "/F", "/PID", String(child.pid)], {
            windowsHide: true, stdio: "ignore",
          });
          return;
        } catch {
          /* 回落普通 kill */
        }
      }
      try {
        child.kill("SIGKILL");
      } catch {
        /* ignore */
      }
    };
    const timer = opts.timeoutMs && opts.timeoutMs > 0
      ? setTimeout(() => {
        timedOut = true;
        kill();
      }, opts.timeoutMs)
      : null;
    const onAbort = (): void => kill();
    if (opts.signal) {
      if (opts.signal.aborted) kill();
      else opts.signal.addEventListener("abort", onAbort, { once: true });
    }

    child.stdout?.on("data", (chunk: Buffer) => {
      if (outLen >= maxBytes) {
        truncated = true;
        return;
      }
      const take = chunk.subarray(0, maxBytes - outLen);
      out.push(take);
      outLen += take.length;
      if (take.length < chunk.length) truncated = true;
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (errLen >= maxBytes) {
        truncated = true;
        return;
      }
      const take = chunk.subarray(0, maxBytes - errLen);
      err.push(take);
      errLen += take.length;
      if (take.length < chunk.length) truncated = true;
    });
    child.on("error", (e: NodeJS.ErrnoException) => {
      spawnError = e.code === "ENOENT" ? "ENOENT" : (e.message || String(e));
    });
    child.on("close", (code: number | null) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      resolve({
        code,
        ok: code === 0 && !timedOut && !spawnError,
        stdout: Buffer.concat(out, outLen),
        stderr: Buffer.concat(err, errLen),
        timedOut,
        truncated,
        error: spawnError,
        ms: Date.now() - started,
      });
    });

    if (opts.input !== undefined) child.stdin?.write(opts.input);
    child.stdin?.end();
  });
}
