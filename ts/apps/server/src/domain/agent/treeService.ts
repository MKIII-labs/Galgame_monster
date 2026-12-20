/**
 * 沙箱目录树服务（VS Code 路线）。
 *
 * ⚠️ 设计红线（2026-12-20 用户明确要求，禁止再改回去）：
 * - IDE 是文件管理器：沙箱里存在的文件 / 目录必须如实显示并允许查看、修改；
 *   **禁止**为了性能、体积或“防爆”重新加入 maxEntries / PER_DIR_MAX / maxDepth 等
 *   全局或单目录条数/深度上限，也不要用截断让兄弟目录变成空文件夹。
 * - **禁止**把 `.gm-tmp` 等真实目录从 IDE 目录树里隐藏，或后台自动删除用户可见文件。
 * - 目录过大时唯一允许的方向是懒加载 / 文件 watcher / 虚拟列表，不能靠藏文件解决。
 * - 仅保留既有安全边界：BLOCKED_SEGMENTS、本项目 data/ 目录与符号链接跳过。
 *
 * 实现要点：
 * - 每次只异步列一个目录（fs.promises.readdir），不在 Bun 单线程事件循环里同步递归整棵沙箱；
 * - 每个沙箱根挂一个递归 fs.watch，80ms 防抖后只失效受影响目录的缓存并推送 sandbox_tree；
 * - 扁平文件列表（快速打开 / # 引用）单独走异步遍历并缓存，同样随 watcher 失效。
 */
import { watch } from "node:fs";
import type { Dirent, FSWatcher } from "node:fs";
import * as fsp from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { DATA_DIR } from "@gm/shared";
import { cleanSandbox } from "../agent.ts";
import { publish } from "../eventsBus.ts";
import { BLOCKED_SEGMENTS, SandboxError, isDirectory, realPath } from "./sandbox.ts";
type Dict = Record<string, unknown>;
const DIR_TTL_MS = 2000;
const FLAT_TTL_MS = 30000;
const WATCH_DEBOUNCE_MS = 80;
const DIR_CACHE_MAX = 512;
const FLAT_CACHE_MAX = 32;
let _dataDirLower = "";
function dataDirLower(): string {
  if (!_dataDirLower) _dataDirLower = realPath(DATA_DIR).toLowerCase();
  return _dataDirLower;
}
function pathUnderDataBlocked(pathLower: string): boolean {
  const data = dataDirLower();
  if (!(pathLower === data || pathLower.startsWith(data + sep))) return false;
  // data/worktrees 是子代理隔离工作区（用户代码副本），允许访问
  const wt = realPath(join(DATA_DIR, "worktrees")).toLowerCase();
  return !(pathLower === wt || pathLower.startsWith(wt + sep));
}
function sandboxRoot(sandbox: unknown): string {
  const root = realPath(cleanSandbox(sandbox));
  if (!sandbox || !isDirectory(root)) throw new SandboxError("沙箱目录不存在或未设置：" + (cleanSandbox(sandbox) || "（空）"));
  return root;
}
/** 把前端传来的相对目录规范化；拒绝绝对路径、.. 与禁止目录段。 */
function normDirRel(rel: unknown): string {
  const raw = String(rel ?? "").trim().replace(/\\/g, "/");
  if (!raw || raw === ".") return "";
  if (raw.startsWith("/") || /^[A-Za-z]:/.test(raw)) throw new SandboxError("路径越出沙箱范围：" + raw);
  const parts = raw.replace(/\/+$/g, "").split("/").filter((p) => p && p !== ".");
  for (const seg of parts) {
    if (seg === "..") throw new SandboxError("路径越出沙箱范围：" + raw);
    if (BLOCKED_SEGMENTS.has(seg)) throw new SandboxError("该目录被禁止访问：" + seg);
  }
  return parts.join("/");
}
/** 校验目标目录真实存在、不是符号链接、且仍在沙箱内；返回真实绝对路径。 */
async function resolveDirAbs(root: string, rel: string): Promise<string> {
  const abs = rel ? join(root, ...rel.split("/")) : root;
  let st;
  try {
    st = await fsp.lstat(abs);
  } catch {
    throw new SandboxError("目录不存在：" + (rel || "."));
  }
  if (st.isSymbolicLink()) throw new SandboxError("不支持访问符号链接目录：" + rel);
  if (!st.isDirectory()) throw new SandboxError("不是目录：" + rel);
  const real = realPath(abs);
  const rl = real.toLowerCase();
  const rootL = root.toLowerCase();
  if (rl !== rootL && !rl.startsWith(rootL + sep)) throw new SandboxError("路径越出沙箱范围：" + rel);
  if (pathUnderDataBlocked(rl)) throw new SandboxError("data 目录被禁止访问（含密钥等运行数据）");
  return real;
}
interface DirCacheEntry {
  at: number;
  rev: number;
  data: Dict;
}
interface FlatCacheEntry {
  at: number;
  rev: number;
  files: string[];
}
const DIR_CACHE = new Map<string, DirCacheEntry>();
const FLAT_CACHE = new Map<string, FlatCacheEntry>();
interface WatchState {
  root: string;
  dataDir: string;
  watcher: FSWatcher | null;
  rev: number;
  pending: Set<string>;
  timer: ReturnType<typeof setTimeout> | null;
}
const WATCHERS = new Map<string, WatchState>();
function trimMap<T>(map: Map<string, T>, max: number): void {
  while (map.size > max) {
    const first = map.keys().next();
    if (first.done) break;
    map.delete(first.value);
  }
}
function clearFlatCache(root: string): void {
  const prefix = root + "\u0000";
  for (const k of [...FLAT_CACHE.keys()]) {
    if (k.startsWith(prefix)) FLAT_CACHE.delete(k);
  }
}
function invalidateRootCaches(root: string): void {
  const prefix = root + "\u0000";
  for (const k of [...DIR_CACHE.keys()]) {
    if (k.startsWith(prefix)) DIR_CACHE.delete(k);
  }
  clearFlatCache(root);
}
/** 相对路径是否需要忽略（禁止目录段 / data 目录 / 越界）。 */
function skipWatchPath(st: WatchState, rel: string): boolean {
  if (!rel) return false;
  const parts = rel.split("/");
  for (const seg of parts) {
    if (seg === ".." || BLOCKED_SEGMENTS.has(seg)) return true;
  }
  const absLower = resolve(join(st.root, ...parts)).toLowerCase();
  if (pathUnderDataBlocked(absLower)) return true;
  return false;
}
function queueChange(st: WatchState, raw: string): void {
  const rel = raw.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  if (skipWatchPath(st, rel)) return;
  st.pending.add(rel);
  if (st.timer) return;
  st.timer = setTimeout(() => {
    st.timer = null;
    flushChanges(st);
  }, WATCH_DEBOUNCE_MS);
  const t = st.timer as unknown as { unref?: () => void };
  if (typeof t.unref === "function") t.unref();
}
function flushChanges(st: WatchState): void {
  const changed = [...st.pending];
  st.pending.clear();
  if (!changed.length) return;
  st.rev += 1;
  const dirs = new Set<string>();
  let wholeRoot = false;
  for (const rel of changed) {
    if (!rel) {
      wholeRoot = true;
      continue;
    }
    const idx = rel.lastIndexOf("/");
    dirs.add(idx >= 0 ? rel.slice(0, idx) : "");
  }
  if (wholeRoot) {
    invalidateRootCaches(st.root);
    publish({
      type: "sandbox_tree", root: st.root, dirs: [""], changed: [""], rev: st.rev,
    });
    return;
  }
  // 父目录列表变了；被改名 / 删除的目录自身及其子树缓存一并清掉
  const prefix = st.root + "\u0000";
  for (const k of [...DIR_CACHE.keys()]) {
    if (!k.startsWith(prefix)) continue;
    const rel = k.slice(prefix.length);
    if (dirs.has(rel) || changed.some((c) => rel === c || rel.startsWith(c + "/"))) {
      DIR_CACHE.delete(k);
    }
  }
  clearFlatCache(st.root);
  publish({
    type: "sandbox_tree", root: st.root, dirs: [...dirs], changed, rev: st.rev,
  });
}
function startWatch(st: WatchState): void {
  if (st.watcher) return;
  try {
    const w = watch(st.root, { recursive: true, persistent: false }, (_event, filename) => {
      const raw = filename == null ? ""
        : (Buffer.isBuffer(filename) ? filename.toString("utf8") : String(filename));
      queueChange(st, raw);
    });
    w.on("error", () => {
      try { w.close(); } catch { /* ignore */ }
      if (st.watcher === w) st.watcher = null;
    });
    st.watcher = w;
  } catch {
    st.watcher = null;
  }
}
function watchState(root: string): WatchState {
  let st = WATCHERS.get(root);
  if (!st) {
    st = {
      root, dataDir: dataDirLower(), watcher: null, rev: 0, pending: new Set(), timer: null,
    };
    WATCHERS.set(root, st);
    startWatch(st);
  }
  return st;
}
/** 写 / 删 / 移动之后清掉目录树缓存（root=null 时全清）。 */
export function invalidateTree(root: unknown = null): void {
  if (!root) {
    DIR_CACHE.clear();
    FLAT_CACHE.clear();
    for (const st of WATCHERS.values()) st.rev += 1;
    return;
  }
  let target = "";
  try {
    target = realPath(String(root));
  } catch {
    target = resolve(String(root));
  }
  const targetLower = target.toLowerCase();
  const match = (p: string): boolean => {
    const pl = p.toLowerCase();
    return pl === targetLower || pl.startsWith(targetLower + sep);
  };
  for (const st of WATCHERS.values()) {
    if (match(st.root)) {
      invalidateRootCaches(st.root);
      st.rev += 1;
    }
  }
  for (const k of [...DIR_CACHE.keys()]) {
    const r = k.split("\u0000")[0] ?? "";
    if (match(r)) DIR_CACHE.delete(k);
  }
  for (const k of [...FLAT_CACHE.keys()]) {
    const r = k.split("\u0000")[0] ?? "";
    if (match(r)) FLAT_CACHE.delete(k);
  }
}
/** 关闭 watcher（测试清理 / 需要时释放句柄）；root=null 时全部关闭。 */
export function disposeTreeWatchers(root: unknown = null): void {
  if (!root) {
    for (const st of WATCHERS.values()) {
      if (st.timer) clearTimeout(st.timer);
      try { st.watcher?.close(); } catch { /* ignore */ }
    }
    WATCHERS.clear();
    return;
  }
  let target = "";
  try {
    target = realPath(String(root));
  } catch {
    target = resolve(String(root));
  }
  const targetLower = target.toLowerCase();
  for (const [k, st] of [...WATCHERS]) {
    const kl = k.toLowerCase();
    if (kl === targetLower || kl.startsWith(targetLower + sep)) {
      if (st.timer) clearTimeout(st.timer);
      try { st.watcher?.close(); } catch { /* ignore */ }
      WATCHERS.delete(k);
      invalidateRootCaches(k);
    }
  }
}
/** 列出一个目录的直接子项：目录在前、文件在后，各自按名称排序；不设任何条数上限。 */
async function listDir(abs: string, dataDir: string): Promise<Dict[]> {
  let entries: Dirent[] = [];
  try {
    entries = await fsp.readdir(abs, { withFileTypes: true });
  } catch {
    return [];
  }
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const dirs: string[] = [];
  const files: string[] = [];
  for (const ent of entries) {
    const name = ent.name;
    if (BLOCKED_SEGMENTS.has(name)) continue;
    if (ent.isSymbolicLink()) continue;
    const full = join(abs, name);
    if (resolve(full).toLowerCase() === dataDir) continue;
    if (ent.isDirectory()) dirs.push(name);
    else files.push(name);
  }
  const out: Dict[] = [];
  for (const name of dirs) out.push({ name, dir: true });
  for (const name of files) out.push({ name, dir: false });
  return out;
}
/** 当前沙箱目录树的修订号：每次 watcher 冲刷或显式失效都会递增。 */
export function treeRev(sandbox: unknown): number {
  const root = sandboxRoot(sandbox);
  return watchState(root).rev;
}
/** 懒加载一个目录的直接子项（rel="" 为沙箱根）；不递归、不截断。 */
export async function treeDir(sandbox: unknown, relRaw: unknown = ""): Promise<Dict> {
  const root = sandboxRoot(sandbox);
  const st = watchState(root);
  const rel = normDirRel(relRaw);
  const abs = await resolveDirAbs(root, rel);
  const key = root + "\u0000" + rel;
  const now = Date.now();
  const hit = DIR_CACHE.get(key);
  if (hit && hit.rev === st.rev && now - hit.at < DIR_TTL_MS) return hit.data;
  const revBefore = st.rev;
  const children = await listDir(abs, st.dataDir);
  const data: Dict = { root, path: rel, children, truncated: false };
  if (st.rev === revBefore) {
    DIR_CACHE.set(key, { at: Date.now(), rev: st.rev, data });
    trimMap(DIR_CACHE, DIR_CACHE_MAX);
  }
  return data;
}
/**
 * 异步遍历沙箱返回扁平文件列表（相对路径，"/" 分隔）。
 * depth=0 不限深度；depth=4 表示最多进入 4 层目录（与旧 # 引用行为一致）。
 */
export async function flatFiles(sandbox: unknown, depthRaw: unknown = 0): Promise<string[]> {
  const root = sandboxRoot(sandbox);
  const st = watchState(root);
  let maxDepth = 0;
  const n = Number(depthRaw);
  if (Number.isFinite(n) && n > 0) maxDepth = Math.trunc(n);
  const key = root + "\u0000" + maxDepth;
  const now = Date.now();
  const hit = FLAT_CACHE.get(key);
  if (hit && hit.rev === st.rev && now - hit.at < FLAT_TTL_MS) return hit.files;
  const revBefore = st.rev;
  const out: string[] = [];
  const walk = async (dir: string, rel: string, level: number): Promise<void> => {
    let entries: Dirent[] = [];
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    const files: string[] = [];
    const subdirs: Array<{ abs: string; rel: string }> = [];
    for (const ent of entries) {
      const name = ent.name;
      if (BLOCKED_SEGMENTS.has(name)) continue;
      if (ent.isSymbolicLink()) continue;
      const full = join(dir, name);
      if (resolve(full).toLowerCase() === st.dataDir) continue;
      const r = rel ? rel + "/" + name : name;
      if (ent.isDirectory()) {
        if (maxDepth <= 0 || level < maxDepth) subdirs.push({ abs: full, rel: r });
      } else {
        files.push(r);
      }
    }
    for (const sub of subdirs) await walk(sub.abs, sub.rel, level + 1);
    for (const f of files) out.push(f);
  };
  await walk(root, "", 0);
  const files = out;
  if (st.rev === revBefore) {
    FLAT_CACHE.set(key, { at: Date.now(), rev: st.rev, files });
    trimMap(FLAT_CACHE, FLAT_CACHE_MAX);
  }
  return files;
}
