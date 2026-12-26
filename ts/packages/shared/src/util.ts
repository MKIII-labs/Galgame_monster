/**
 * 通用小工具：各 domain 模块原先各自复制了一份相同实现，统一放这里。
 */
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
export function isDict(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}
/** 日志/异常兜底用的错误文本：优先堆栈，对象退化为 JSON。 */
export function errorText(err: unknown): string {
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
export function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}
export function isDir(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}
export function asStr(v: unknown): string {
  return v === null || v === undefined ? "" : String(v);
}
export function arrOf(v: unknown): any[] {
  return Array.isArray(v) ? v : [];
}
/** 数组原样返回；null/undefined 返回空数组；标量包成单元素数组。 */
export function toList(v: unknown): any[] {
  if (Array.isArray(v)) return v;
  return v === null || v === undefined ? [] : [v];
}
export function intOf(v: unknown, fallback = 0): number {
  const n = Number(v);
  return Number.isFinite(n) ? Math.trunc(n) : fallback;
}
/** Number() 口径的数值解析：不截断，非有限值回落 fallback。 */
export function numOf(v: unknown, fallback = 0): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}
/** 空值（null/undefined/空串）回落 fallback，其余按 Number() 截断。 */
export function toInt(v: unknown, fallback = 0): number {
  if (v === null || v === undefined || v === "") return fallback;
  return intOf(v, fallback);
}
/** parseInt 口径的整数解析（与 Number() 口径区分：保留调用方原语义）。 */
export function intOr(v: unknown, fallback = 0): number {
  if (typeof v === "number" && Number.isFinite(v)) return Math.trunc(v);
  const n = Number.parseInt(String(v ?? ""), 10);
  return Number.isFinite(n) ? n : fallback;
}
/** 严格整数解析：仅接受有限数字、布尔、严格整数文本；不接受 "12.5" / "12abc"。 */
export function intStrict(v: unknown, fallback = 0): number {
  if (typeof v === "boolean") return v ? 1 : 0;
  if (typeof v === "number") return Number.isFinite(v) ? Math.trunc(v) : fallback;
  const s = String(v ?? "").trim();
  if (!/^[+-]?\d+$/.test(s)) return fallback;
  const n = Number.parseInt(s, 10);
  return Number.isFinite(n) ? n : fallback;
}
/** 严格整数解析到 number|null（拒绝小数与夹带字符）。 */
export function intOrNull(v: unknown): number | null {
  if (typeof v === "number") return Number.isFinite(v) ? Math.trunc(v) : null;
  const text = String(v ?? "").trim();
  if (!/^[+-]?\d+$/.test(text)) return null;
  const n = Number(text);
  return Number.isFinite(n) ? n : null;
}
export function clip(text: unknown, n: number): string {
  const t = String(text ?? "");
  return t.length <= n ? t : t.slice(0, Math.max(0, n - 1)) + "…";
}
/** 先 trim 再截断（超出时保留 n-1 字符 + …，尾部空白去掉）。 */
export function clipTrim(text: unknown, n: number): string {
  const t = String(text ?? "").trim();
  if (t.length <= n) return t;
  return t.slice(0, Math.max(0, n - 1)).trimEnd() + "…";
}
const SID_UNSAFE = /[^A-Za-z0-9_-]/g;
/** 会话 id 落盘安全化：只保留字母数字、下划线和连字符。 */
export function safeSid(sid: unknown, fallback = ""): string {
  const s = String(sid ?? "").trim().replace(SID_UNSAFE, "_").slice(0, 80);
  return s || fallback;
}
export function pad2(n: number): string {
  return String(n).padStart(2, "0");
}
/** 当前时间（秒）；传入 now 时直接返回，便于测试注入。 */
export function nowSec(now?: number): number {
  return now === undefined ? Date.now() / 1000 : now;
}
/** 单调时钟秒数，用于测量耗时。 */
export function monoNowSec(): number {
  return performance.now() / 1000;
}
/** YYYYMMDD<sep>HHMMSS 本地时间戳（备份 / 分享文件命名共用）。 */
export function compactStamp(d = new Date(), sep = "-"): string {
  return `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}`
    + `${sep}${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`;
}
/** YYYY-MM-DD HH:MM:SS 本地时间。 */
export function localStamp(d = new Date()): string {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} `
    + `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}
/** 错误对象的可读文本（不带堆栈）。 */
export function errorMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
/** 转义正则元字符，供 new RegExp 拼装字面量。 */
export function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
/** 可等待的毫秒延时。 */
export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
/** 深比较 JSON 值（对象键顺序无关）。 */
export function jsonEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((v, i) => jsonEqual(v, b[i]));
  }
  if (isDict(a) || isDict(b)) {
    if (!isDict(a) || !isDict(b)) return false;
    const ka = Object.keys(a);
    if (ka.length !== Object.keys(b).length) return false;
    return ka.every((k) => k in b && jsonEqual(a[k], b[k]));
  }
  return false;
}
/** Python json.dumps(ensure_ascii=False) 近似；sortKeys 对齐 sort_keys=True。 */
export function pyDumps(v: unknown, opts: { sortKeys?: boolean; nanNull?: boolean } = {}): string {
  if (v === null || v === undefined) return "null";
  if (v === true) return "true";
  if (v === false) return "false";
  if (typeof v === "number") return Number.isFinite(v) ? String(v) : (opts.nanNull ? "null" : "NaN");
  if (typeof v === "string") return JSON.stringify(v);
  if (Array.isArray(v)) return "[" + v.map((x) => pyDumps(x, opts)).join(", ") + "]";
  if (isDict(v)) {
    const keys = opts.sortKeys ? Object.keys(v).sort() : Object.keys(v);
    return "{" + keys.map((k) => JSON.stringify(k) + ": " + pyDumps(v[k], opts)).join(", ") + "}";
  }
  return JSON.stringify(v);
}
/** Python int() 严格口径：None / 空串 / 非整数字符串返回 NaN。 */
export function pyIntStrict(v: unknown): number {
  if (v === null || v === undefined || v === "") return NaN;
  if (typeof v === "boolean") return v ? 1 : 0;
  if (typeof v === "string" && !/^\s*[+-]?\d+\s*$/.test(v)) return NaN;
  const n = Number(v);
  return Number.isFinite(n) ? Math.trunc(n) : NaN;
}
/** 本地路径 → file:// URL（处理盘符、空格与非 ASCII）。 */
export function fileUrl(path: unknown): string {
  let p = resolve(String(path ?? "")).replace(/\\/g, "/");
  if (!p.startsWith("/")) p = "/" + p;
  const out: string[] = [];
  for (const ch of p) {
    if (/^[\p{L}\p{N}]$/u.test(ch) || "/:-._~".includes(ch)) {
      out.push(ch);
      continue;
    }
    for (const b of Buffer.from(ch, "utf8")) out.push("%" + b.toString(16).toUpperCase().padStart(2, "0"));
  }
  return "file://" + out.join("");
}
/** 仅在内容变化时写文本文件（桥接脚本等）；失败静默，由子进程报错。 */
export function syncTextFile(dir: string, name: string, text: string): void {
  try {
    mkdirSync(dir, { recursive: true });
    const p = resolve(dir, name);
    let old = "";
    try {
      old = readFileSync(p, "utf8");
    } catch {
      old = "";
    }
    if (old !== text) writeFileSync(p, text, "utf8");
  } catch {
    /* 写不进去时由子进程报错，父进程仍可继续 */
  }
}
/** 写入桥接目录的 tools.json（catalog 为 null 时跳过）。 */
export function writeToolsJson(dir: string, catalog: unknown[] | null): void {
  if (catalog === null) return;
  try {
    writeFileSync(resolve(dir, "tools.json"), JSON.stringify({ tools: catalog }), "utf8");
  } catch {
    /* ignore */
  }
}
/** 并发映射：最多 workers 个协程按索引顺序处理，结果按原顺序返回。 */
export async function mapPool<T, R>(
  items: readonly T[], workers: number, maxWorkers: number, fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const out: R[] = new Array(items.length);
  const limit = Math.min(Math.max(1, workers), items.length, maxWorkers);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const idx = next;
      next += 1;
      out[idx] = await fn(items[idx] as T);
    }
  };
  await Promise.all(Array.from({ length: limit }, () => worker()));
  return out;
}
export interface SpawnCaptureResult {
  stdout: Buffer;
  stderr: Buffer;
  code: number | null;
  timedOut: boolean;
  error: string;
}
/** 跑一次性子进程并收集 stdout/stderr；超时 kill，Windows 下不弹控制台窗口。 */
export function spawnCapture(cmd: string, args: string[], timeoutSec: number): Promise<SpawnCaptureResult> {
  return new Promise<SpawnCaptureResult>((resolvePromise) => {
    let settled = false;
    let timedOut = false;
    const done = (r: SpawnCaptureResult): void => {
      if (settled) return;
      settled = true;
      resolvePromise(r);
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(cmd, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    } catch (e) {
      done({
        stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), code: null, timedOut: false, error: (e as Error).message,
      });
      return;
    }
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout?.on("data", (chunk: Buffer) => out.push(Buffer.from(chunk)));
    child.stderr?.on("data", (chunk: Buffer) => err.push(Buffer.from(chunk)));
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill();
      } catch {
        /* ignore */
      }
    }, Math.max(1, timeoutSec) * 1000);
    child.on("error", (e: Error) => {
      clearTimeout(timer);
      done({
        stdout: Buffer.concat(out), stderr: Buffer.concat(err), code: null, timedOut, error: e.message,
      });
    });
    child.on("close", (code: number | null) => {
      clearTimeout(timer);
      done({
        stdout: Buffer.concat(out), stderr: Buffer.concat(err), code, timedOut, error: "",
      });
    });
  });
}
