/**
 * 进程级异常兜底：单个未处理的 Promise / 回调异常不应让整个服务静默退出。
 *
 * - unhandledRejection：记录后继续服务；
 * - uncaughtException：记录后继续，但短时间内连续多次才判定为不可恢复并退出；
 * - 日志写到 `data/runtime-errors.log`（超过 2MB 滚动一份 .1），同时输出到 stderr。
 */
import { appendFileSync, mkdirSync, renameSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { DATA_DIR } from "@gm/shared";
import { activeSids } from "./chat/runtime.ts";

const MAX_LOG_BYTES = 2 * 1024 * 1024;
const UNCAUGHT_LIMIT = 5;
const UNCAUGHT_WINDOW_MS = 60_000;

const uncaughtAt: number[] = [];
let installed = false;

function errorText(err: unknown): string {
  if (err instanceof Error) return err.stack || err.message || String(err);
  if (err && typeof err === "object") {
    try {
      return JSON.stringify(err);
    } catch {
      return String(err);
    }
  }
  return String(err);
}

function appendLog(line: string): void {
  try {
    mkdirSync(DATA_DIR, { recursive: true });
    const path = resolve(DATA_DIR, "runtime-errors.log");
    try {
      if (statSync(path).size > MAX_LOG_BYTES) renameSync(path, path + ".1");
    } catch {
      /* 文件不存在或滚动失败都不影响记录 */
    }
    appendFileSync(path, line + "\n", "utf8");
  } catch {
    /* 日志失败不能反过来影响主流程 */
  }
}

/** 记录一次进程级异常；返回写入的文本（便于测试）。 */
export function reportRuntimeError(kind: string, err: unknown): string {
  const sids = activeSids();
  const line = `[${new Date().toISOString()}] ${kind}`
    + (sids.length ? ` active=${sids.join(",")}` : "")
    + `\n${errorText(err)}`;
  console.error("[运行时] " + line);
  appendLog(line);
  return line;
}

/**
 * 安装全局兜底。重复调用只生效一次。
 * `exit` 仅供测试注入，默认直接结束进程。
 */
export function installProcessGuards(opts: { exit?: (code: number) => void } = {}): void {
  if (installed) return;
  installed = true;
  process.on("unhandledRejection", (reason) => {
    reportRuntimeError("unhandledRejection", reason);
  });
  process.on("uncaughtException", (err) => {
    reportRuntimeError("uncaughtException", err);
    const now = Date.now();
    uncaughtAt.push(now);
    while (uncaughtAt.length && now - uncaughtAt[0] > UNCAUGHT_WINDOW_MS) uncaughtAt.shift();
    if (uncaughtAt.length > UNCAUGHT_LIMIT) {
      reportRuntimeError(
        "uncaughtException.fatal",
        new Error(`短时间连续 ${uncaughtAt.length} 次未捕获异常，进程退出`),
      );
      (opts.exit ?? ((code: number) => process.exit(code)))(1);
    }
  });
}
