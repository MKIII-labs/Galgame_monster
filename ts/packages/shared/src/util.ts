/**
 * 通用小工具：各 domain 模块原先各自复制了一份相同实现，统一放这里。
 */
import { statSync } from "node:fs";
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
export function intOf(v: unknown, fallback = 0): number {
  const n = Number(v);
  return Number.isFinite(n) ? Math.trunc(n) : fallback;
}
/** parseInt 口径的整数解析（与 Number() 口径区分：保留调用方原语义）。 */
export function intOr(v: unknown, fallback = 0): number {
  if (typeof v === "number" && Number.isFinite(v)) return Math.trunc(v);
  const n = Number.parseInt(String(v ?? ""), 10);
  return Number.isFinite(n) ? n : fallback;
}
export function clip(text: unknown, n: number): string {
  const t = String(text ?? "");
  return t.length <= n ? t : t.slice(0, Math.max(0, n - 1)) + "…";
}
/** YYYYMMDD-HHMMSS 本地时间戳（备份 / 分享文件命名共用）。 */
export function compactStamp(d = new Date()): string {
  const p = (n: number): string => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}`
    + `-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}
