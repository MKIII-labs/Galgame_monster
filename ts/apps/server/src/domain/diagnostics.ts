/**
 * 诊断包：版本 / 环境 / 运行计数 + 最近日志（脱敏），供用户反馈与排障。
 *
 * 不包含：API Key、config.json 原文、对话正文、附件、会话事件流。
 * 日志按行截取尾部，再做一次凭证与用户目录脱敏；导出的 zip 只在内存里生成。
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { release } from "node:os";
import { resolve } from "node:path";
import { zipSync } from "fflate";
import { APP_VERSION, DATA_DIR, ROOT } from "@gm/shared";
import { loadConfig } from "./config.ts";
import { getDb, initDb } from "./db.ts";
import { logStats } from "./logger.ts";
import { gateStats } from "./agent/commandGate.ts";
import { loadSessions } from "./sessions.ts";

type Dict = Record<string, unknown>;

const MAX_LOG_CHARS = 256 * 1024;

/** 把日志里的凭证与用户名替换掉；保留足够排障的上下文。 */
export function redact(text: unknown): string {
  let s = String(text ?? "");
  s = s.replace(/(?:sk|pk|rk)-[A-Za-z0-9_-]{8,}/g, "***");
  s = s.replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, "$1***");
  s = s.replace(
    /((?:api[_-]?key|apiKey|access[_-]?token|token|secret|password)"?\s*[:=]\s*"?)[^\s"',}]{6,}/gi,
    "$1***",
  );
  s = s.replace(/([A-Za-z]:\\Users\\)[^\\\s"']+/gi, "$1***");
  return s;
}

function tail(path: string): string {
  try {
    if (!existsSync(path) || statSync(path).size <= 0) return "";
    const text = readFileSync(path, "utf8");
    return text.length > MAX_LOG_CHARS ? text.slice(-MAX_LOG_CHARS) : text;
  } catch {
    return "";
  }
}

function firstExisting(paths: string[]): string {
  for (const p of paths) {
    try {
      if (existsSync(p)) return p;
    } catch {
      /* ignore */
    }
  }
  return paths[0] as string;
}

function count(table: string): number {
  try {
    initDb();
    const row = getDb().query(`SELECT COUNT(*) AS n FROM ${table}`).get() as Dict | null;
    return Number(row?.["n"] ?? 0) || 0;
  } catch {
    return 0;
  }
}

function sessionCount(): number {
  try {
    const data = loadSessions(false) as { sessions?: unknown[] };
    return Array.isArray(data.sessions) ? data.sessions.length : 0;
  } catch {
    return 0;
  }
}

function stamp(d: Date): string {
  const p = (n: number): string => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_`
    + `${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

export function buildDiagnostics(
  streamObs: unknown = null,
): { name: string; bytes: Uint8Array } {
  const now = new Date();
  let cfg: Dict = {};
  try {
    cfg = loadConfig() ?? {};
  } catch {
    cfg = {};
  }
  const manifest = {
    app_version: APP_VERSION,
    generated_at: now.toISOString(),
    platform: `${process.platform} ${release()}`,
    bun: Bun.version,
    data_dir: redact(DATA_DIR),
    config: {
      chat_kind: String(cfg["chat_kind"] ?? ""),
      chat_model: String(cfg["chat_model"] ?? ""),
      hybrid_mode: String(cfg["hybrid_mode"] ?? "off"),
      light_model: String(cfg["light_model"] ?? ""),
      has_chat_key: Boolean(String(cfg["chat_api_key"] ?? "").trim()),
      has_search_key: Boolean(String(cfg["search_api_key"] ?? "").trim()),
    },
    counts: {
      sessions: sessionCount(),
      memory_items: count("memory_items"),
      usage_events: count("usage_events"),
      usage_archive: count("usage_archive"),
      trajectory_events: count("trajectory_events"),
      tool_trace: count("tool_trace"),
    },
    logs: logStats(),
    commands: gateStats(),
  };

  const mainLog = resolve(DATA_DIR, "app.log");
  const serverLog = resolve(DATA_DIR, "logs", "app.log");
  const desktopLog = firstExisting([
    resolve(DATA_DIR, "desktop.log"),
    resolve(ROOT, "data", "desktop.log"),
  ]);
  const files: Record<string, Uint8Array> = {
    "manifest.json": new TextEncoder().encode(JSON.stringify(manifest, null, 2)),
    "logs/app.log": new TextEncoder().encode(redact(tail(mainLog)) || "(empty)\n"),
    "logs/server.log": new TextEncoder().encode(redact(tail(serverLog)) || "(empty)\n"),
    "logs/desktop.log": new TextEncoder().encode(redact(tail(desktopLog)) || "(empty)\n"),
  };
  // 前端流式观测（window.__gmStreamObs）：定位空转 / 重试 / 回滚时最直接的一手数据
  if (Array.isArray(streamObs) && streamObs.length) {
    files["logs/stream_obs.json"] = new TextEncoder().encode(
      redact(JSON.stringify(streamObs.slice(-400), null, 2)),
    );
  }
  return {
    name: `Galgame_monster_diagnostics_${stamp(now)}.zip`,
    bytes: zipSync(files, { level: 6 }),
  };
}
