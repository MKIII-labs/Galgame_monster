/**
 * 轻量结构化日志：JSONL 落盘 + console 镜像。
 *
 * 只给关键路径（聊天异常、工具失败、持久化失败）用；不强制替换全仓 console.log。
 * 日志文件 `data/logs/app.log` 超过 4MB 滚动一份 `.1`；内存里保留最近错误摘要，
 * 供 /api/storage/usage 暴露给前端做故障提示。
 */
import { appendFileSync, mkdirSync, renameSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { DATA_DIR } from "@gm/shared";

export type LogLevel = "info" | "warn" | "error";

export interface LogContext {
  sid?: string;
  turn?: number;
  tool?: string;
  code?: string;
  [key: string]: unknown;
}

const MAX_BYTES = 4 * 1024 * 1024;
const RECENT_MAX = 20;

const recent: Array<Record<string, unknown>> = [];
let errorCount = 0;
let warnCount = 0;
let storageFailures = 0;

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

function append(row: Record<string, unknown>): void {
  const path = resolve(DATA_DIR, "logs", "app.log");
  try {
    mkdirSync(resolve(DATA_DIR, "logs"), { recursive: true });
    try {
      if (statSync(path).size > MAX_BYTES) renameSync(path, path + ".1");
    } catch {
      /* 文件不存在或滚动失败都不影响写日志 */
    }
    appendFileSync(path, JSON.stringify(row) + "\n", "utf8");
  } catch {
    /* 日志失败不能反过来影响主流程 */
  }
}

function writer(level: LogLevel, message: string, ctx: LogContext = {}, err?: unknown): void {
  const row: Record<string, unknown> = {
    ts: new Date().toISOString(), level, message, ...ctx,
  };
  if (err !== undefined) row["error"] = errorText(err);
  if (level === "error") {
    errorCount += 1;
    recent.push(row);
    if (recent.length > RECENT_MAX) recent.shift();
    console.error(`[${level}] ${message}`, ctx, err ?? "");
  } else if (level === "warn") {
    warnCount += 1;
    console.warn(`[${level}] ${message}`, ctx);
  } else {
    console.log(`[${level}] ${message}`, ctx);
  }
  append(row);
}

export function logInfo(message: string, ctx: LogContext = {}): void {
  writer("info", message, ctx);
}

export function logWarn(message: string, ctx: LogContext = {}): void {
  writer("warn", message, ctx);
}

export function logError(code: string, message: string, err?: unknown, ctx: LogContext = {}): void {
  writer("error", message, { ...ctx, code }, err);
}

/** 持久化失败单独计数：读写失败不应该只留一行 console。 */
export function logStorageFailure(scope: string, err: unknown, ctx: LogContext = {}): void {
  storageFailures += 1;
  logError("storage." + scope, `持久化失败：${scope}`, err, ctx);
}

export interface LogStats {
  errors: number;
  warns: number;
  storage_failures: number;
  recent: Array<Record<string, unknown>>;
}

export function logStats(): LogStats {
  return {
    errors: errorCount,
    warns: warnCount,
    storage_failures: storageFailures,
    recent: recent.slice(-5),
  };
}
