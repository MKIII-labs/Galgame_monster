/**
 * 插件管理器（管理面）：逐函数对齐 app/plugin_manager.py。
 *
 * 插件形态（都在 data/plugins/）：
 * - 目录包：`<id>/plugin.json` + `entry`（默认 plugin.py）
 * - 老式单文件：`<id>.py`
 *
 * 安全边界（与 Python 版一致）：
 * - 插件是任意 Python 代码，安装/启用都必须由用户在界面上确认；默认总开关关闭。
 * - 安装只接受：内置源、本地目录、zip、https 市场地址、https Git 仓库；
 *   不执行安装脚本，zip 条目拒绝绝对路径 / 盘符 / `..`，源目录里的软链一律拒绝。
 * - 启停与安装都只写文件 + config，运行时加载需要重启进程。
 *
 * 运行时：B 方案下插件仍由 Python 进程加载执行，TS 侧只保留接口。
 * 默认 runner 是 `pythonPluginRunner`（转发给 pluginHost 的 Python 子进程宿主）：
 * 生产环境默认启用；`NODE_ENV=test`（bun test）或 GM_PLUGIN_HOST=0 时关闭，
 * 避免单元测试随手拉起解释器 / 真的加载未知插件。需要时也可调用
 * usePythonPluginRunner() 显式接线。
 */
import { createHash } from "node:crypto";
import {
  copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync,
  readdirSync, realpathSync, rmSync, statSync, unlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { DATA_DIR, RESOURCES_DIR, ROOT } from "@gm/shared";
import { unzipSync } from "fflate";
import { loadConfig, saveConfig } from "./config.ts";
import * as pluginHost from "./pluginHost.ts";
import { capability, getCapability } from "./capabilities.ts";

type Dict = Record<string, unknown>;

export const PLUGIN_DIR = join(DATA_DIR, "plugins");
export const BUILTIN_DIR = join(RESOURCES_DIR, "plugins");
const CATALOG_FILE = join(BUILTIN_DIR, "catalog.json");
const MAX_FILES = 300;
const MAX_BYTES = 20 * 1024 * 1024;
const README_LIMIT = 8000;
const GIT_TIMEOUT = 90_000;
const ID_RE = /^[A-Za-z0-9_-]{1,40}$/;

/** TS 侧没有 Python 插件运行时时的统一提示。 */
export const RUNTIME_UNMIGRATED = "未迁移：Python 插件运行时（B 方案下插件仍由 Python 进程加载执行）";

function str(v: unknown): string {
  return v == null ? "" : String(v);
}

function isDict(v: unknown): v is Dict {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function isDir(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** 相对仓库根展示；不在根内时保留绝对路径（对齐 Python 版 _rel 的兜底）。 */
function relOf(path: string): string {
  const r = relative(ROOT, path);
  return r.startsWith("..") ? path.replace(/\\/g, "/") : r.split("\\").join("/");
}

function safeId(pid: unknown): string {
  const s = str(pid).trim();
  return ID_RE.test(s) ? s : "";
}

function realOrSelf(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/** 归一化后判断是否位于插件目录内（先解析软链，防止删除时被软链带出目录）。 */
function insidePluginDir(path: string): boolean {
  const norm = (s: string): string => s.replace(/[\\/]+$/, "");
  const root = norm(realOrSelf(PLUGIN_DIR));
  const p = norm(realOrSelf(path));
  return p === root || p.startsWith(root + "\\") || p.startsWith(root + "/");
}

function readManifest(dir: string): Dict | null {
  const fp = join(dir, "plugin.json");
  if (!isFile(fp)) return null;
  try {
    const meta = JSON.parse(readFileSync(fp, "utf8")) as unknown;
    return isDict(meta) ? meta : null;
  } catch {
    return null;
  }
}

/** 单文件插件没有 manifest：用模块 docstring 第一行当描述，不执行代码。 */
function docSummary(path: string): string {
  try {
    const text = readFileSync(path, "utf8").slice(0, 20000);
    const m = /^\s*(?:#[^\n]*\n\s*)*(?:"""([\s\S]*?)"""|'''([\s\S]*?)''')/.exec(text);
    const doc = (m?.[1] ?? m?.[2] ?? "").trim();
    return doc ? doc.split(/\r?\n/)[0].slice(0, 120) : "";
  } catch {
    return "";
  }
}

/** entry 必须是插件目录内的 .py 文件（对齐 Python 版 _entry_of）。 */
function entryOf(dir: string, meta: Dict | null): string {
  const rel = str(meta?.["entry"] ?? "plugin.py").replace(/\\/g, "/").replace(/^\/+/, "");
  const root = resolve(dir);
  const target = resolve(dir, rel);
  if (!(target === root || target.startsWith(root + sep) || target.startsWith(root + "/"))) {
    return "";
  }
  if (!target.toLowerCase().endsWith(".py")) return "";
  return isFile(target) ? target : "";
}

// ------------------------------------------------------------ 运行时接口

export interface PluginRuntimeState {
  ok: boolean;
  error?: string;
  path?: string;
}

/**
 * 可注入的插件运行时。B 方案里插件由 Python 进程加载，TS 只负责管理面；
 * 需要执行时由调用方注入一个「调外部进程」的实现即可。
 */
export interface PluginRunner {
  /** 触发一次加载（对齐 capabilities.ids() 的副作用）。 */
  load?(): void;
  /** 本次进程实际加载过的插件：id -> 状态。 */
  loaded(): Record<string, PluginRuntimeState>;
  /** 执行插件工具；未实现时调用方拿到「未迁移」提示。 */
  run?(pid: string, tool: string, args: Dict): Promise<string>;
}

/**
 * 默认 runner：插件仍然由 Python 进程加载 / 执行，这里只做转发。
 * load() 是同步接口，所以把真正的加载放到后台；状态在下一次读取时可见。
 */
export const pythonPluginRunner: PluginRunner = {
  load(): void {
    try {
      const cfg = loadConfig();
      const disabled = Array.isArray(cfg["plugins_disabled"])
        ? cfg["plugins_disabled"].map((x) => str(x)) : [];
      void pluginHost.loadPlugins({ disabled });
    } catch {
      /* 后台加载失败只体现在 loaded() 的状态里 */
    }
  },
  loaded(): Record<string, PluginRuntimeState> {
    return pluginHost.cachedPluginStates();
  },
  run(pid: string, tool: string, args: Dict): Promise<string> {
    return pluginHost.runPluginTool(pid, tool, args);
  },
};

let runner: PluginRunner | null = process.env["NODE_ENV"] !== "test"
  && process.env["GM_PLUGIN_HOST"] !== "0"
  ? pythonPluginRunner : null;

/** 显式启用默认 Python 宿主 runner（等价于 setPluginRunner(pythonPluginRunner)）。 */
export function usePythonPluginRunner(): void {
  runner = pythonPluginRunner;
}

export function setPluginRunner(r: PluginRunner | null): void {
  runner = r;
}

/**
 * 把已加载插件的工具注册成能力（与 Python 版 _ensure_plugins 一致）。
 *
 * 只在启动时调用一次；插件启停后需要重启才生效。返回注册数量。
 */
export async function registerPluginCapabilities(): Promise<number> {
  if (!runner) return 0;
  const cfg = loadConfig();
  if (cfg["plugins_enabled"] !== true) return 0;
  const disabled = Array.isArray(cfg["plugins_disabled"])
    ? cfg["plugins_disabled"].map((x) => str(x)) : [];
  await pluginHost.loadPlugins({ disabled });
  const tools = await pluginHost.listPluginTools();
  let n = 0;
  for (const t of tools) {
    if (!t.id || getCapability(t.id) || getCapability(t.id.replace(/\./g, "_"))) continue;
    try {
      capability(t.id, t.description || `插件工具：${t.id}`, t.schema || {}, {
        permission: t.permission === "write" ? "write" : "read",
        chat: t.chat !== false,
      })((args) => pluginHost.runPluginTool(t.plugin, t.id, args));
      n += 1;
    } catch {
      /* 与单个插件加载失败一致：不影响其它工具 */
    }
  }
  return n;
}

/** 本次进程的插件加载状态；没有 runner 时为空（全部 pending）。 */
export function loadedPlugins(): Record<string, PluginRuntimeState> {
  if (!runner) return {};
  try {
    const out: Record<string, PluginRuntimeState> = {};
    for (const [k, v] of Object.entries(runner.loaded())) out[k] = { ...v };
    return out;
  } catch {
    return {};
  }
}

/** 触发一次加载；失败不影响列表展示（与 Python 版 try/except 一致）。 */
export function loadPlugins(): void {
  try {
    runner?.load?.();
  } catch {
    /* 加载失败只影响状态展示 */
  }
}

/** 执行插件工具：没有 runner 时明确返回未迁移，而不是静默成功。 */
export async function runPluginTool(pid: unknown, tool: unknown, args: Dict = {}): Promise<string> {
  if (!runner?.run) return RUNTIME_UNMIGRATED;
  try {
    return await runner.run(safeId(pid) || str(pid), str(tool), args);
  } catch (e) {
    return `插件执行失败：${(e as Error).message ?? e}`;
  }
}

// ------------------------------------------------------------ 清单

function item(pid: string, path: string, meta: Dict, disabled: Set<string>): Dict {
  const m = meta || {};
  const loaded = loadedPlugins();
  const enabled = !disabled.has(pid);
  let status: string;
  let note: string;
  if (!enabled) {
    status = "disabled";
    note = "已停用";
  } else if (loaded[pid]?.ok) {
    status = "loaded";
    note = "已加载";
  } else if (loaded[pid]) {
    status = "error";
    note = str(loaded[pid]?.error) || "加载失败";
  } else {
    status = "pending";
    note = "未加载（重启后生效）";
  }
  const dir = isDir(path);
  const entry = dir ? entryOf(path, m) : path;
  return {
    id: pid,
    name: str(m["name"]) || pid,
    description: str(m["description"]) || (dir ? "" : docSummary(path)),
    version: str(m["version"]),
    author: str(m["author"]),
    homepage: str(m["homepage"]),
    permissions: (Array.isArray(m["permissions"]) ? m["permissions"].map((x) => str(x)) : []).slice(0, 12),
    enabled,
    status,
    status_text: note,
    path: relOf(path),
    entry: entry ? relOf(entry) : "",
    kind: dir ? "package" : "file",
  };
}

export function listInstalled(): Dict {
  const cfg = loadConfig();
  const master = cfg["plugins_enabled"] === true;
  const disabled = new Set(
    (Array.isArray(cfg["plugins_disabled"]) ? cfg["plugins_disabled"] : []).map((x) => str(x)),
  );
  if (master) loadPlugins();
  const rows: Dict[] = [];
  if (!isDir(PLUGIN_DIR)) return { enabled: master, plugins: [], dir: PLUGIN_DIR };
  let names: string[];
  try {
    names = readdirSync(PLUGIN_DIR).sort();
  } catch {
    return { enabled: master, plugins: [], dir: PLUGIN_DIR };
  }
  for (const entry of names) {
    if (entry.startsWith("_")) continue;
    const full = join(PLUGIN_DIR, entry);
    if (isFile(full) && entry.toLowerCase().endsWith(".py")) {
      const pid = safeId(entry.replace(/\.py$/i, ""));
      if (pid) rows.push(item(pid, full, {}, disabled));
      continue;
    }
    if (!isDir(full)) continue;
    const meta = readManifest(full);
    if (meta === null) continue;
    const pid = safeId(entry);
    if (pid) rows.push(item(pid, full, meta, disabled));
  }
  return { enabled: master, plugins: rows, dir: PLUGIN_DIR };
}

export function detail(pid: unknown): Dict | null {
  const s = safeId(pid);
  if (!s) return null;
  const folder = join(PLUGIN_DIR, s);
  const filePath = join(PLUGIN_DIR, s + ".py");
  let base: string;
  let meta: Dict;
  if (isDir(folder)) {
    base = folder;
    meta = readManifest(folder) ?? {};
  } else if (isFile(filePath)) {
    base = filePath;
    meta = {};
  } else {
    return null;
  }
  const cfg = loadConfig();
  const disabled = new Set(
    (Array.isArray(cfg["plugins_disabled"]) ? cfg["plugins_disabled"] : []).map((x) => str(x)),
  );
  const row = item(s, base, meta, disabled);
  let readme = "";
  if (isDir(base)) {
    for (const name of ["README.md", "readme.md", "README.txt"]) {
      const p = join(base, name);
      if (!isFile(p)) continue;
      try {
        readme = readFileSync(p, "utf8").slice(0, README_LIMIT);
      } catch {
        readme = "";
      }
      break;
    }
    try {
      row["files"] = readdirSync(base).sort().slice(0, 40);
    } catch {
      row["files"] = [];
    }
  }
  row["readme"] = readme;
  return row;
}

// ------------------------------------------------------------ 启停

export function setEnabled(pid: unknown, on: boolean): string {
  const s = safeId(pid);
  if (!s) return "插件 id 不合法";
  const cfg = loadConfig();
  const off = new Set(
    (Array.isArray(cfg["plugins_disabled"]) ? cfg["plugins_disabled"] : []).map((x) => str(x)),
  );
  if (on) off.delete(s);
  else off.add(s);
  cfg["plugins_disabled"] = Array.from(off).sort();
  saveConfig(cfg);
  return "";
}

export function setMaster(on: boolean): string {
  const cfg = loadConfig();
  cfg["plugins_enabled"] = Boolean(on);
  saveConfig(cfg);
  return "";
}

// ------------------------------------------------------------ 安装

/** 统计文件数 / 体积；顺带拒绝软链（不跟随，避免拷进来历不明的目标）。 */
function scanTree(src: string): string {
  let files = 0;
  let total = 0;
  const visit = (dir: string): string => {
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      return "";
    }
    for (const name of names) {
      const p = join(dir, name);
      let st;
      try {
        st = lstatSync(p);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) return `插件目录里有软链（不允许）：${name}`;
      if (st.isDirectory()) {
        const err = visit(p);
        if (err) return err;
        continue;
      }
      total += st.size;
      files += 1;
      if (files > MAX_FILES) return `文件太多（超过 ${MAX_FILES} 个）`;
      if (total > MAX_BYTES) return `体积太大（超过 ${MAX_BYTES / 1024 / 1024} MB）`;
    }
    return "";
  };
  return visit(src);
}

/** 找到真正的插件根：允许 zip / 目录里多包一层。 */
function packageRoot(src: string): string {
  if (isFile(join(src, "plugin.json"))) return src;
  let subs: string[];
  try {
    subs = readdirSync(src)
      .filter((d) => !d.startsWith(".") && isDir(join(src, d)) && isFile(join(src, d, "plugin.json")))
      .map((d) => join(src, d));
  } catch {
    return "";
  }
  return subs.length === 1 ? subs[0] : "";
}

function enableAfterInstall(pid: string): void {
  const cfg = loadConfig();
  cfg["plugins_disabled"] = (Array.isArray(cfg["plugins_disabled"]) ? cfg["plugins_disabled"] : [])
    .map((x) => str(x)).filter((x) => x !== pid);
  saveConfig(cfg);
}

/** 从本地目录安装一个目录包。返回 [id, 错误]。 */
export function installDir(src: unknown): [string | null, string] {
  const root = packageRoot(resolve(str(src)));
  if (!root) return [null, "目录里没有 plugin.json"];
  const meta = readManifest(root);
  if (meta === null) return [null, "plugin.json 解析失败"];
  const err = scanTree(root);
  if (err) return [null, err];
  if (!entryOf(root, meta)) return [null, "plugin.json 的 entry 指向的文件不存在"];
  const pid = safeId(meta["id"] ?? basename(root));
  if (!pid) return [null, "插件 id 不合法（只能用字母 / 数字 / _ / -）"];
  const dst = join(PLUGIN_DIR, pid);
  if (existsSync(dst) || existsSync(dst + ".py")) {
    return [null, `已经安装过同名插件：${pid}`];
  }
  try {
    mkdirSync(PLUGIN_DIR, { recursive: true });
    // dereference：与 Python shutil.copytree 默认跟随软链的语义一致（软链已在上一步被拒）
    cpSync(root, dst, { recursive: true, dereference: true });
  } catch (e) {
    return [null, `安装失败：${(e as Error).message}`];
  }
  enableAfterInstall(pid);
  return [pid, ""];
}

/** 安装老式单文件插件 data/plugins/<id>.py。 */
export function installFile(path: unknown): [string | null, string] {
  const src = resolve(str(path));
  if (!isFile(src) || !src.toLowerCase().endsWith(".py")) {
    return [null, "只支持 .py 单文件插件"];
  }
  const pid = safeId(basename(src).replace(/\.py$/i, ""));
  if (!pid) return [null, "插件文件名不合法（只能用字母 / 数字 / _ / -）"];
  const dst = join(PLUGIN_DIR, pid + ".py");
  if (existsSync(dst) || existsSync(join(PLUGIN_DIR, pid))) {
    return [null, `已经安装过同名插件：${pid}`];
  }
  try {
    mkdirSync(PLUGIN_DIR, { recursive: true });
    copyFileSync(src, dst);
  } catch (e) {
    return [null, `安装失败：${(e as Error).message}`];
  }
  enableAfterInstall(pid);
  return [pid, ""];
}

/** zip 条目名是否越界：绝对路径 / 盘符 / `..` / 空名。 */
function badZipName(raw: string): boolean {
  const name = raw.replace(/\\/g, "/");
  if (!name || name.includes("\0")) return true;
  if (name.startsWith("/") || /^[A-Za-z]:/.test(name)) return true;
  return name.split("/").includes("..");
}

export function installZip(path: unknown): [string | null, string] {
  const src = resolve(str(path));
  if (!isFile(src) || !src.toLowerCase().endsWith(".zip")) {
    return [null, "只支持 .zip 插件包"];
  }
  let entries: Record<string, Uint8Array>;
  try {
    entries = unzipSync(new Uint8Array(readFileSync(src)));
  } catch (e) {
    return [null, `解压失败：${(e as Error).message}`];
  }
  const all = Object.keys(entries);
  if (all.length > MAX_FILES) return [null, `压缩包文件太多（超过 ${MAX_FILES} 个）`];
  let total = 0;
  for (const raw of all) {
    if (badZipName(raw)) return [null, `压缩包里有越界路径：${raw}`];
    if (!raw.replace(/\\/g, "/").endsWith("/")) total += entries[raw].length;
  }
  if (total > MAX_BYTES) return [null, `压缩包解压后太大（超过 ${MAX_BYTES / 1024 / 1024} MB）`];
  const tmp = mkdtempSync(join(tmpdir(), "gm-plugin-"));
  try {
    // fflate 只按普通文件落盘，不会生成软链；这里再按 entry 名做一次越界校验。
    for (const raw of all) {
      const name = raw.replace(/\\/g, "/");
      if (name.endsWith("/")) continue;
      const dest = resolve(tmp, ...name.split("/"));
      if (!(dest === resolve(tmp) || dest.startsWith(resolve(tmp) + sep) || dest.startsWith(resolve(tmp) + "/"))) {
        return [null, `压缩包里有越界路径：${raw}`];
      }
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, entries[raw]);
    }
    return installDir(tmp);
  } catch (e) {
    return [null, `解压失败：${(e as Error).message}`];
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/** 从市场索引里的 https 地址下载 zip 并安装（校验大小 / sha256 后再复用 installZip）。 */
export async function installUrl(url: unknown, sha256 = "", size: unknown = 0): Promise<[string | null, string]> {
  const raw = str(url).trim();
  if (!raw.toLowerCase().startsWith("https://")) return [null, "只支持 https:// 的下载地址"];
  const wantSha = str(sha256).trim().toLowerCase();
  const n = Number(size ?? 0);
  if (!Number.isInteger(n)) return [null, "插件大小声明不合法"];
  const wantSize = n;
  const tmp = mkdtempSync(join(tmpdir(), "gm-plugin-dl-"));
  try {
    // 最多 20 MB，直接读进内存即可，不必边下边落盘。
    const res = await fetch(raw, { signal: AbortSignal.timeout(30_000) });
    if (!res.ok) return [null, `下载失败：HTTP ${res.status}`];
    if (!str(res.url).toLowerCase().startsWith("https://")) {
      return [null, "下载地址被重定向到非 https"];
    }
    const path = join(tmp, "plugin.zip");
    const digest = createHash("sha256");
    let total = 0;
    const chunks: Uint8Array[] = [];
    const body = res.body?.getReader();
    if (body) {
      for (;;) {
        const { done, value } = await body.read();
        if (done) break;
        if (!value?.length) continue;
        total += value.length;
        if (total > MAX_BYTES) return [null, `下载内容超过 ${MAX_BYTES / 1024 / 1024} MB`];
        digest.update(value);
        chunks.push(value);
      }
    }
    if (wantSize && total !== wantSize) {
      return [null, `文件大小与索引不一致（${total} ≠ ${wantSize}）`];
    }
    const hex = digest.digest("hex");
    if (wantSha && hex !== wantSha) return [null, "sha256 校验失败，已放弃安装"];
    writeFileSync(path, Buffer.concat(chunks.map((c) => Buffer.from(c))));
    return installZip(path);
  } catch (e) {
    return [null, `下载失败：${(e as Error).message}`];
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

export async function installGit(url: unknown): Promise<[string | null, string]> {
  const raw = str(url).trim();
  // 只接受 https:// 的公开地址（正则已排除携带凭据的 user@host）。
  if (!/^https:\/\/[A-Za-z0-9.-]+\//.test(raw) || (raw.split("://")[1] ?? "").split("/")[0]?.includes("@")) {
    return [null, "只支持 https:// 的公开 Git 地址"];
  }
  const tmp = mkdtempSync(join(tmpdir(), "gm-plugin-git-"));
  try {
    const proc = Bun.spawn({
      cmd: ["git", "clone", "--depth", "1", "--", raw, tmp],
      stdout: "pipe",
      stderr: "pipe",
    });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        proc.kill();
      } catch {
        /* 进程可能已退出 */
      }
    }, GIT_TIMEOUT);
    const code = await proc.exited;
    clearTimeout(timer);
    if (timedOut) return [null, "git clone 超时"];
    if (code !== 0) {
      const err = (await new Response(proc.stderr as ReadableStream).text()).trim().slice(0, 300);
      return [null, `git clone 失败：${err || code}`];
    }
    return installDir(tmp);
  } catch (e) {
    return [null, `git 不可用：${(e as Error).message}`];
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

export function installBuiltin(pid: unknown): [string | null, string] {
  const s = safeId(pid);
  if (!s) return [null, "插件 id 不合法"];
  const src = join(BUILTIN_DIR, s);
  if (!isFile(join(src, "plugin.json"))) return [null, "内置源里没有这个插件"];
  return installDir(src);
}

// ------------------------------------------------------------ 卸载

export function uninstall(pid: unknown): string {
  const s = safeId(pid);
  if (!s) return "插件 id 不合法";
  const folder = join(PLUGIN_DIR, s);
  const filePath = join(PLUGIN_DIR, s + ".py");
  const target = isDir(folder) ? folder : (isFile(filePath) ? filePath : "");
  if (!target) return "没有安装这个插件";
  if (!insidePluginDir(target)) return "拒绝删除：路径不在插件目录下";
  try {
    if (isDir(target)) rmSync(target, { recursive: true, force: true });
    else unlinkSync(target);
  } catch (e) {
    return `删除失败：${(e as Error).message}`;
  }
  const cfg = loadConfig();
  cfg["plugins_disabled"] = (Array.isArray(cfg["plugins_disabled"]) ? cfg["plugins_disabled"] : [])
    .map((x) => str(x)).filter((x) => x !== s);
  saveConfig(cfg);
  return "";
}

// ------------------------------------------------------------ 内置目录

export function catalog(): Dict[] {
  let data: Dict = {};
  if (isFile(CATALOG_FILE)) {
    try {
      const parsed = JSON.parse(readFileSync(CATALOG_FILE, "utf8")) as unknown;
      data = isDict(parsed) ? parsed : {};
    } catch {
      data = {};
    }
  }
  const items = Array.isArray(data["items"]) ? data["items"] as unknown[] : [];
  const installed = new Set(
    ((listInstalled()["plugins"] as Dict[] | undefined) ?? []).map((p) => str(p["id"])),
  );
  const out: Dict[] = [];
  for (const it of items) {
    if (!isDict(it)) continue;
    const pid = safeId(it["id"]);
    if (!pid) continue;
    if (!isFile(join(BUILTIN_DIR, pid, "plugin.json"))) continue;
    out.push({
      id: pid,
      name: str(it["name"]) || pid,
      description: str(it["description"]),
      version: str(it["version"]),
      author: str(it["author"]),
      permissions: (Array.isArray(it["permissions"]) ? it["permissions"].map((x) => str(x)) : []).slice(0, 12),
      installed: installed.has(pid),
    });
  }
  return out;
}

// ------------------------------------------------------------ MCP（只读摘要 + 开关）

export function mcpSummary(): Dict {
  const cfg = loadConfig();
  const servers: Dict[] = [];
  for (const s of (Array.isArray(cfg["mcp_servers"]) ? cfg["mcp_servers"] as unknown[] : [])) {
    if (!isDict(s)) continue;
    servers.push({
      name: str(s["name"]),
      transport: str(s["transport"]) || "stdio",
      command: str(s["command"]),
      url: str(s["url"]),
      enabled: s["enabled"] !== false,
    });
  }
  return {
    enabled: cfg["mcp_enabled"] === true,
    tool_mode: str(cfg["mcp_tool_mode"]) || "lazy",
    servers,
  };
}

export function mcpSetMaster(on: boolean): void {
  const cfg = loadConfig();
  cfg["mcp_enabled"] = Boolean(on);
  saveConfig(cfg);
  mcpReset();
}

export function mcpSetEnabled(name: string, on: boolean): string {
  const cfg = loadConfig();
  let hit = false;
  for (const s of (Array.isArray(cfg["mcp_servers"]) ? cfg["mcp_servers"] as unknown[] : [])) {
    if (isDict(s) && str(s["name"]) === name) {
      s["enabled"] = Boolean(on);
      hit = true;
    }
  }
  if (!hit) return "没有这个 MCP 服务器";
  saveConfig(cfg);
  mcpReset();
  return "";
}

/** 对齐 Python 版 _mcp_reset：TS 侧没有 MCP 连接池，留空。 */
function mcpReset(): void {
  /* 未迁移：MCP 客户端在 Python 进程 */
}
