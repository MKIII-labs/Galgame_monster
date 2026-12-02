/**
 * JSON 读写：对应 Python 版 app/store.py 的 read_json / write_json /
 * clone_containers / new_id。
 *
 * 读：按 mtime 缓存，文件未变则不重复解析。
 * 写：同目录临时文件 + rename（失败重试），避免半截文件。
 */
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";

const CACHE_MAX = 64;
/** path -> { mtimeMs, data }（Map 的插入顺序即 LRU 顺序） */
const cache = new Map<string, { mtimeMs: number; data: unknown }>();
/** 常读大文件不参与淘汰（与 Python 的 _json_pinned 一致） */
const pinned = new Set<string>();

function block(ms: number): void {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    /* 写入重试窗口很短，自旋比引入异步更简单 */
  }
}

function remember(path: string, mtimeMs: number, data: unknown): void {
  cache.delete(path);
  cache.set(path, { mtimeMs, data });
  while (cache.size > CACHE_MAX) {
    let victim: string | undefined;
    for (const key of cache.keys()) {
      if (!pinned.has(key)) {
        victim = key;
        break;
      }
    }
    if (victim === undefined) break;
    cache.delete(victim);
  }
}

export function pinJson(path: string): void {
  pinned.add(path);
}

export function readJson<T = unknown>(path: string, fallback: T): T {
  let mtimeMs: number;
  try {
    mtimeMs = statSync(path).mtimeMs;
  } catch {
    cache.delete(path);
    return fallback;
  }
  const hit = cache.get(path);
  if (hit && hit.mtimeMs === mtimeMs) {
    cache.delete(path);
    cache.set(path, hit);
    return hit.data as T;
  }
  let data: T;
  try {
    data = JSON.parse(readFileSync(path, "utf8")) as T;
  } catch (err) {
    console.log(`[存储] 读取失败 ${path}：${(err as Error).message}`);
    return fallback;
  }
  remember(path, mtimeMs, data);
  return data;
}

/** 读一份可安全修改的副本（容器重建、标量共享），避免污染读缓存。 */
export function readJsonCopy<T>(path: string, fallback: T): T {
  return cloneContainers(readJson<T>(path, fallback));
}

export function writeJson(
  path: string,
  obj: unknown,
  indent: number | null = 2,
  rememberAfterWrite = true,
): boolean {
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(obj, null, indent ?? undefined), "utf8");
    let lastErr: unknown = null;
    for (let i = 0; i < 3; i++) {
      try {
        renameSync(tmp, path);
        lastErr = null;
        break;
      } catch (err) {
        lastErr = err;
        block(100 * 3 ** i);
      }
    }
    if (lastErr) throw lastErr;
  } catch (err) {
    console.log(`[存储] 写入失败 ${path}：${(err as Error).message}`);
    try {
      unlinkSync(tmp);
    } catch {
      /* ignore */
    }
    return false;
  }
  if (!rememberAfterWrite) {
    cache.delete(path);
    return true;
  }
  try {
    remember(path, statSync(path).mtimeMs, obj);
  } catch {
    cache.delete(path);
  }
  return true;
}

export function dropCache(path: string): void {
  cache.delete(path);
}

/** 复制容器、共享标量（对齐 Python clone_containers）。 */
export function cloneContainers<T>(obj: T): T {
  if (Array.isArray(obj)) return obj.map((v) => cloneContainers(v)) as unknown as T;
  if (obj && typeof obj === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
      out[k] = cloneContainers(v);
    }
    return out as T;
  }
  return obj;
}

export function newId(): string {
  return "s_" + randomUUID().replace(/-/g, "").slice(0, 12);
}
