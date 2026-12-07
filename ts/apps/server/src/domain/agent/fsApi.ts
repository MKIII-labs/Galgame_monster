/**
 * IDE 文件操作：对齐 app/agent/io_utils.py 的 read_text / read_bytes / write_text
 * 与 app/agent/sandbox.py 的 tree / ensure_entry / delete_entry，以及 base.rename_entry。
 *
 * 只做文件读写与目录树；鉴权/会话由 API 层负责。
 */
import {
  cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync,
  rmdirSync, rmSync, statSync, unlinkSync, writeFileSync,
} from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { basename, dirname, join, resolve, sep } from "node:path";
import iconv from "iconv-lite";
import { DATA_DIR } from "@gm/shared";
import { build as buildDiff } from "../diffview.ts";
import { cleanSandbox } from "../agent.ts";
import { fmtSize, looksBinary, readTextFile } from "./io.ts";
import { SandboxError, isDirectory, realPath, relPath, resolvePath } from "./sandbox.ts";
import { bindTreeInvalidator } from "./undoStore.ts";

type Dict = Record<string, unknown>;

export const IMAGE_MIME: Record<string, string> = {
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
  ".gif": "image/gif", ".webp": "image/webp", ".bmp": "image/bmp",
  ".ico": "image/x-icon", ".avif": "image/avif",
  ".svg": "image/svg+xml",
};
export const MAX_IMAGE_BYTES = 12 * 1024 * 1024;
export const TREE_TTL = 12.0;
const BLOCKED_SEGMENTS = new Set([
  ".git", ".venv", "venv", "node_modules", "__pycache__",
  ".browser_profile", ".idea", ".vscode",
]);

/** 按扩展名返回图片 MIME；非图片返回 null。 */
export function imageMime(rel: unknown): string | null {
  const s = String(rel ?? "");
  const idx = s.lastIndexOf(".");
  if (idx < 0) return null;
  return IMAGE_MIME[s.slice(idx).toLowerCase()] ?? null;
}

function sandboxRoot(sandbox: unknown): string {
  const root = realPath(cleanSandbox(sandbox));
  if (!sandbox || !isDirectory(root)) {
    throw new SandboxError("沙箱目录不存在或未设置：" + (cleanSandbox(sandbox) || "（空）"));
  }
  return root;
}

function normRel(rel: unknown): string {
  return String(rel ?? "").trim().replace(/\\/g, "/");
}

/** 读取图片等二进制文件的原始字节（用于预览），带沙箱校验与大小上限。 */
export function readBytes(
  sandbox: unknown,
  rel: unknown,
  limit = MAX_IMAGE_BYTES,
): [Buffer, number] {
  const p = resolvePath(sandbox, rel);
  if (isDirectory(p)) throw new SandboxError("这是目录，不是文件");
  if (!existsSync(p)) throw new SandboxError("文件不存在：" + String(rel ?? ""));
  const size = statSync(p).size;
  if (size > limit) {
    throw new SandboxError(`文件过大（${(size / 1048576.0).toFixed(1)} MB），暂不支持预览`);
  }
  return [readFileSync(p), size];
}

export interface EditorFile {
  text: string;
  encoding: string;
  size: number;
  truncated: boolean;
  mtime: number;
}

/** 读一个文本文件（用于编辑器），容忍 UTF-8 / GBK 等编码。 */
export function readText(sandbox: unknown, rel: unknown): EditorFile {
  const p = resolvePath(sandbox, rel);
  if (isDirectory(p)) throw new SandboxError("这是目录，不是文件");
  if (!existsSync(p)) throw new SandboxError("文件不存在：" + String(rel ?? ""));
  if (looksBinary(p)) throw new SandboxError("这是二进制文件，无法在编辑器里打开");
  const info = readTextFile(p, 2 * 1024 * 1024);
  let mtime = 0;
  try {
    mtime = statSync(p).mtimeMs / 1000;
  } catch {
    mtime = 0;
  }
  return {
    text: info.text, encoding: info.enc, size: info.size,
    truncated: info.truncated, mtime,
  };
}

function writeEnc(p: string): string {
  if (existsSync(p) && !isDirectory(p)) {
    try {
      const info = readTextFile(p, 0);
      if (["utf-8", "utf-8-sig", "gb18030"].includes(info.enc)) return info.enc;
    } catch {
      /* ignore */
    }
  }
  return "utf-8";
}

function encodeText(text: string, enc: string): Buffer {
  if (enc === "utf-8-sig") {
    return Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(text, "utf8")]);
  }
  const label = enc === "utf-8(replace)" ? "utf-8" : enc;
  if (label === "utf-8") return Buffer.from(text, "utf8");
  try {
    return iconv.encode(text, label);
  } catch {
    return Buffer.from(text, "utf8");
  }
}

export interface WriteTextResult {
  encoding: string;
  path: string;
  mtime: number;
  conflict?: boolean;
}

/** 保存文本到文件（保持原编码；base_mtime 不一致时返回 conflict，不覆盖）。 */
export function writeText(
  sandbox: unknown,
  rel: unknown,
  content: unknown,
  baseMtime: unknown = null,
): WriteTextResult {
  const p = resolvePath(sandbox, rel);
  if (isDirectory(p)) throw new SandboxError("目标是目录，不能写入");
  const enc = writeEnc(p);
  if (baseMtime !== null && baseMtime !== undefined && existsSync(p)) {
    let cur: number | null = null;
    try {
      cur = statSync(p).mtimeMs / 1000;
    } catch {
      cur = null;
    }
    const expect = Number(baseMtime);
    if (cur !== null && Number.isFinite(expect) && Math.abs(cur - expect) > 1e-6) {
      return {
        encoding: enc, path: relPath(sandboxRoot(sandbox), p),
        conflict: true, mtime: cur,
      };
    }
  }
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, encodeText(content == null ? "" : String(content), enc));
  let mtime = 0;
  try {
    mtime = statSync(p).mtimeMs / 1000;
  } catch {
    mtime = 0;
  }
  return { encoding: enc, path: relPath(sandboxRoot(sandbox), p), mtime };
}

// ---------------- 目录树 ----------------

interface TreeKey {
  root: string;
  maxEntries: number;
  maxDepth: number;
}

const TREE_CACHE = new Map<string, { at: number; data: Dict }>();

function keyOf(k: TreeKey): string {
  return `${k.root}\u0000${k.maxEntries}\u0000${k.maxDepth}`;
}

/** 写 / 删 / 移动之后清掉目录树缓存（root=null 时全清）。 */
export function invalidateTree(root: unknown = null): void {
  if (!root) {
    TREE_CACHE.clear();
    return;
  }
  const target = realPath(String(root));
  for (const k of [...TREE_CACHE.keys()]) {
    if (k.startsWith(target + "\u0000")) TREE_CACHE.delete(k);
  }
}

function buildTree(root: string, maxEntries: number, maxDepth: number): Dict {
  const dataDir = realPath(DATA_DIR).toLowerCase();
  const count = { n: 0 };
  const walk = (dir: string, depth: number): Dict[] => {
    let names: string[] = [];
    try {
      names = readdirSync(dir).sort();
    } catch {
      return [];
    }
    const dirs: string[] = [];
    const files: string[] = [];
    for (const name of names) {
      if (BLOCKED_SEGMENTS.has(name) || count.n >= maxEntries) continue;
      const full = join(dir, name);
      let st;
      try {
        st = lstatSync(full);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) continue;
      if (resolve(full).toLowerCase() === dataDir) continue;
      count.n += 1;
      if (st.isDirectory()) dirs.push(name);
      else files.push(name);
    }
    const out: Dict[] = [];
    for (const name of dirs) {
      const node: Dict = { name, dir: true, children: [] };
      if (depth < maxDepth) node["children"] = walk(join(dir, name), depth + 1);
      out.push(node);
    }
    for (const name of files) {
      let size = 0;
      try {
        size = statSync(join(dir, name)).size;
      } catch {
        size = 0;
      }
      out.push({ name, dir: false, size });
    }
    return out;
  };
  return { root, children: walk(root, 0), truncated: count.n >= maxEntries };
}

/** 沙箱目录树（嵌套结构），跳过禁止目录与本项目 data/。 */
export function tree(sandbox: unknown, maxEntries = 2000, maxDepth = 6): Dict {
  const root = sandboxRoot(sandbox);
  const key: TreeKey = { root, maxEntries: Math.trunc(maxEntries), maxDepth: Math.trunc(maxDepth) };
  const k = keyOf(key);
  const now = Date.now() / 1000;
  const hit = TREE_CACHE.get(k);
  if (hit && now - hit.at < TREE_TTL) return hit.data;
  const data = buildTree(root, key.maxEntries, key.maxDepth);
  TREE_CACHE.set(k, { at: now, data });
  while (TREE_CACHE.size > 8) {
    const first = TREE_CACHE.keys().next();
    if (first.done) break;
    TREE_CACHE.delete(first.value);
  }
  return data;
}

// ---------------- 新建 / 重命名 / 删除 ----------------

/** 新建空文件或空目录（已存在则报错）。 */
export function ensureEntry(sandbox: unknown, rel: unknown, isDir = false): boolean {
  const p = resolvePath(sandbox, rel);
  if (existsSync(p)) throw new SandboxError("已存在：" + String(rel ?? ""));
  if (isDir) {
    mkdirSync(p, { recursive: false });
  } else {
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, "");
  }
  return true;
}

/** 删除文件或目录；recursive=true 时连同目录内容一起删。 */
export function deleteEntry(sandbox: unknown, rel: unknown, recursive = false): boolean {
  const p = resolvePath(sandbox, rel);
  if (p === sandboxRoot(sandbox)) throw new SandboxError("不能删除沙箱根目录");
  if (isDirectory(p)) {
    if (recursive) {
      rmSync(p, { recursive: true, force: true });
          return true;
    }
    let names: string[] = [];
    try {
      names = readdirSync(p);
    } catch {
      names = [];
    }
    if (names.length) throw new SandboxError("目录非空，请先删除里面的内容");
    rmdirSync(p);
      return true;
  }
  if (!existsSync(p)) throw new SandboxError("不存在：" + String(rel ?? ""));
  unlinkSync(p);
  return true;
}

/** 在同一目录内重命名。 */
export function renameEntry(sandbox: unknown, rel: unknown, newName: unknown): boolean {
  const name = String(newName ?? "").trim();
  if (!name || name.includes("/") || name.includes("\\") || name === "." || name === "..") {
    throw new SandboxError("新名称不合法");
  }
  const src = resolvePath(sandbox, rel);
  const parentRel = dirname(normRel(rel));
  const dstRel = parentRel && parentRel !== "." ? join(parentRel, name) : name;
  const dst = resolvePath(sandbox, dstRel);
  if (existsSync(dst)) throw new SandboxError("目标已存在：" + name);
  renameSync(src, dst);
  return true;
}

export { fmtSize, sep };

// ---------------- 移动 / 复制 / 资源管理器 / VS Code ----------------

function normCase(p: string): string {
  return resolve(p).toLowerCase();
}

/** 把文件 / 目录移动到另一个目录（目标已存在则拒绝）。 */
export function moveEntry(
  sandbox: unknown,
  from: unknown,
  toDir: unknown,
): { path: string; unchanged?: boolean } {
  const srcRel = String(from ?? "").trim();
  if (!srcRel) throw new SandboxError("缺少 from");
  const sAbs = resolvePath(sandbox, srcRel);
  const dAbs = resolvePath(sandbox, String(toDir ?? "").trim() || ".");
  if (!existsSync(sAbs)) throw new SandboxError("源文件不存在");
  if (!isDirectory(dAbs)) throw new SandboxError("目标不是目录");
  const name = basename(sAbs.replace(/[\\/]+$/, ""));
  const target = join(dAbs, name);
  if (normCase(target) === normCase(sAbs)) {
    return { path: relPath(sandbox, sAbs), unchanged: true };
  }
  if (isDirectory(sAbs) && normCase(dAbs).startsWith(normCase(sAbs) + sep)) {
    throw new SandboxError("不能把目录移动到它自己的子目录里");
  }
  if (existsSync(target)) {
    const err = new SandboxError("目标位置已有同名文件");
    (err as Error & { status?: number }).status = 409;
    throw err;
  }
  try {
    try {
      renameSync(sAbs, target);
    } catch {
      cpSync(sAbs, target, { recursive: isDirectory(sAbs) });
      rmSync(sAbs, { recursive: true, force: true });
    }
  } catch (e) {
    throw new SandboxError("移动失败：" + (e as Error).message);
  }
  return { path: relPath(sandbox, target) };
}

/** 目标已存在时按 VS Code 的规则加后缀：a.txt → a copy.txt / a copy 2.txt。 */
function uniqueCopyTarget(dAbs: string, name: string, srcAbs: string, isDir: boolean): string {
  const taken = (p: string): boolean =>
    existsSync(p) || normCase(p) === normCase(srcAbs);
  const target = join(dAbs, name);
  if (!taken(target)) return target;
  const dot = name.lastIndexOf(".");
  const [stem, ext] = isDir || dot <= 0 ? [name, ""] : [name.slice(0, dot), name.slice(dot)];
  for (let i = 1; i < 1000; i += 1) {
    const suffix = i === 1 ? " copy" : ` copy ${i}`;
    const p = join(dAbs, stem + suffix + ext);
    if (!taken(p)) return p;
  }
  throw new SandboxError("同名副本过多");
}

/** 复制文件 / 目录到另一个目录；目标同名自动改名，绝不覆盖。 */
export function copyEntry(
  sandbox: unknown,
  from: unknown,
  toDir: unknown,
  newName: unknown = "",
): { path: string; renamed: boolean } {
  const srcRel = String(from ?? "").trim();
  if (!srcRel) throw new SandboxError("缺少 from");
  const name = String(newName ?? "").trim();
  if (name && (name.includes("/") || name.includes("\\") || name === "." || name === "..")) {
    throw new SandboxError("名称不合法");
  }
  const sAbs = resolvePath(sandbox, srcRel);
  const dAbs = resolvePath(sandbox, String(toDir ?? "").trim() || ".");
  if (!existsSync(sAbs)) throw new SandboxError("源文件不存在");
  if (normCase(sAbs) === normCase(sandboxRoot(sandbox))) {
    throw new SandboxError("不能复制沙箱根目录");
  }
  if (!isDirectory(dAbs)) throw new SandboxError("目标不是目录");
  const isDir = isDirectory(sAbs);
  if (isDir && (normCase(dAbs) === normCase(sAbs)
    || normCase(dAbs).startsWith(normCase(sAbs) + sep))) {
    throw new SandboxError("不能把目录复制到它自己的子目录里");
  }
  const baseName = name || basename(sAbs.replace(/[\\/]+$/, ""));
  const target = uniqueCopyTarget(dAbs, baseName, sAbs, isDir);
  try {
    if (isDir) cpSync(sAbs, target, { recursive: true });
    else cpSync(sAbs, target);
  } catch (e) {
    throw new SandboxError("复制失败：" + (e as Error).message);
  }
  return { path: relPath(sandbox, target), renamed: basename(target) !== baseName };
}

/** 在系统文件管理器中定位文件 / 目录。 */
export function revealEntry(sandbox: unknown, rel: unknown): void {
  const raw = String(rel ?? "").trim();
  const target = raw ? resolvePath(sandbox, raw) : String(sandbox ?? "");
  if (!existsSync(target)) throw new SandboxError("路径不存在");
  try {
    if (process.platform === "win32") {
      // 注意：不要传 windowsHide —— Bun/Node 会把它映射成 STARTUPINFO 的 SW_HIDE，
      // Explorer 作为 GUI 进程会照做，结果进程起来了但窗口永远不可见（表现为「点了没反应」）。
      spawn("explorer", [`/select,${target}`], {
        cwd: String(sandbox ?? ""), detached: true, stdio: "ignore",
      }).unref();
    } else {
      const open = isDirectory(target) ? target : dirname(target);
      spawn("xdg-open", [open], {
        cwd: String(sandbox ?? ""), detached: true, stdio: "ignore",
      }).unref();
    }
  } catch (e) {
    throw new SandboxError("打开资源管理器失败：" + (e as Error).message);
  }
}

/** 定位 VS Code 的 code 命令（PATH 优先，其次常见安装目录）。 */
export function findVscodeCli(): string {
  const cmd = process.platform === "win32" ? "where" : "which";
  for (const name of ["code", "code.cmd"]) {
    const r = spawnSync(cmd, [name], { encoding: "utf8", windowsHide: true });
    const line = String(r.stdout ?? "").split(/\r?\n/).map((x) => x.trim()).find(Boolean);
    if (r.status === 0 && line) return line;
  }
  const la = process.env.LOCALAPPDATA ?? "";
  const pf = process.env.ProgramFiles ?? "";
  const pf86 = process.env["ProgramFiles(x86)"] ?? "";
  for (const base of [
    join(la, "Programs", "Microsoft VS Code"),
    join(pf, "Microsoft VS Code"),
    join(pf86, "Microsoft VS Code"),
  ]) {
    const p = join(base, "bin", "code.cmd");
    if (existsSync(p)) return p;
  }
  return "";
}

/** 用 VS Code 打开沙箱或其中某个文件。 */
export function openInVscode(sandbox: unknown, rel: unknown): void {
  const raw = String(rel ?? "").trim();
  const target = raw ? resolvePath(sandbox, raw) : String(sandbox ?? "");
  const cli = findVscodeCli();
  if (!cli) throw new SandboxError("未找到 VS Code 的 code 命令（请确认已安装 VS Code）");
  const run = (cmd: string, args: string[]): void => {
    spawn(cmd, args, {
      cwd: String(sandbox ?? ""), detached: true, stdio: "ignore", windowsHide: true,
    }).unref();
  };
  try {
    run(cli, [target]);
  } catch {
    try {
      run("cmd", ["/c", cli, target]);
    } catch (e) {
      throw new SandboxError("启动 VS Code 失败：" + (e as Error).message);
    }
  }
}

// ---------------- 按 hunk 撤销 ----------------

/** 按原文件的换行符切行：写回时不要把 CRLF 偷偷变成 LF。 */
function splitKeep(text: string): [string[], string] {
  if (text.includes("\r\n")) return [text.split("\r\n"), "\r\n"];
  if (text.includes("\r")) return [text.split("\r"), "\r"];
  return [text.split("\n"), "\n"];
}

/** 把选中的 hunk 恢复成改动前的内容；返回 [新文本, 错误说明]。 */
export function revertHunks(
  oldText: string,
  newText: string,
  indices: number[],
  context = 3,
): [string, string] {
  const d = buildDiff(oldText, newText, context, false);
  const hunks = d.hunks as unknown as Array<Record<string, unknown>>;
  const [lines, nl] = splitKeep(newText);
  const picked: Array<[number, number, string[]]> = [];
  for (const hi of [...new Set(indices)].sort((a, b) => a - b)) {
    if (hi < 0 || hi >= hunks.length) continue;
    const h = hunks[hi];
    const start = Math.max(0, (Number(h["new_start"] ?? 1) || 1) - 1);
    const want = (h["new"] as string[]) ?? [];
    const cur = lines.slice(start, start + want.length);
    if (JSON.stringify(cur) !== JSON.stringify(want)) {
      return ["", "这一段内容已经变化，请刷新审阅视图后重试"];
    }
    picked.push([start, want.length, (h["old"] as string[]) ?? []]);
  }
  if (!picked.length) return ["", "没有可撤销的改动段"];
  for (const [start, count, oldLines] of picked.sort((a, b) => b[0] - a[0])) {
    lines.splice(start, count, ...oldLines);
  }
  return [lines.join(nl), ""];
}

// 撤销后需要刷新目录树；用注册回调避免 undoStore ↔ fsApi 的模块循环依赖
bindTreeInvalidator(() => invalidateTree());
