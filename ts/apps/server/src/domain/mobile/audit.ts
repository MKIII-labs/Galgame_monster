/**
 * 移动端审计日志（对齐 app/mobile/audit.py）：追加写 JSONL，5MB 滚动一份；
 * 按字段名脱敏，不记正文与密钥。
 */
import { appendFileSync, readFileSync, renameSync, statSync } from "node:fs";
import type { Dict } from "./types.ts";
import { AUDIT_FILE, ensureDir } from "./common.ts";

const MAX_BYTES = 5 * 1024 * 1024;
const MAX_STR = 300;
const SECRET_KEYS = [
  "secret", "ticket", "token", "password", "private", "proof",
  "signature", "api_key", "auth",
];

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

function localTime(d = new Date()): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} `
    + `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function clean(key: string, value: unknown): unknown {
  const k = key.toLowerCase();
  if (SECRET_KEYS.some((s) => k.includes(s))) return "[redacted]";
  if (typeof value === "string") {
    return value.length <= MAX_STR ? value : value.slice(0, MAX_STR) + "…";
  }
  if (typeof value === "number" || typeof value === "boolean" || value === null
    || value === undefined) {
    return value ?? null;
  }
  return String(value).slice(0, MAX_STR);
}

/** 追加一条审计。失败静默（审计不能反过来阻断业务）。 */
export function record(action: string, fields: Dict = {}): Dict {
  const now = new Date();
  const item: Dict = {
    ts: now.getTime() / 1000,
    time: localTime(now),
    action: String(action).slice(0, 64),
  };
  for (const [k, v] of Object.entries(fields)) item[k] = clean(k, v);
  try {
    ensureDir();
    try {
      if (statSync(AUDIT_FILE).size > MAX_BYTES) renameSync(AUDIT_FILE, AUDIT_FILE + ".1");
    } catch {
      /* 文件不存在 / 滚动失败：继续写 */
    }
    appendFileSync(AUDIT_FILE, JSON.stringify(item) + "\n", "utf8");
  } catch {
    /* 审计失败不影响业务 */
  }
  return item;
}

/** 读取最近 limit 条（新的在前）。 */
export function tail(limit = 200): Dict[] {
  let lines: string[];
  try {
    lines = readFileSync(AUDIT_FILE, "utf8").split(/\r?\n/);
  } catch {
    return [];
  }
  const out: Dict[] = [];
  const n = Math.max(1, Math.trunc(Number(limit) || 200));
  for (const raw of lines.slice(-n)) {
    if (!raw.trim()) continue;
    try {
      out.push(JSON.parse(raw) as Dict);
    } catch {
      /* 跳过坏行 */
    }
  }
  out.reverse();
  return out;
}
