/**
 * 沙箱路径解析：对齐 app/agent/sandbox.py 的 resolve_path / _rel / _real。
 *
 * 读类工具（forRead=true）允许绝对路径读沙箱外，但禁止目录段（.git 等）与 data/；
 * 写类工具只接受沙箱内路径。相对路径一律只在沙箱内解析。
 */
import { existsSync, readdirSync, realpathSync, statSync } from "node:fs";
import type { Dirent } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { DATA_DIR } from "@gm/shared";
import { cleanSandbox } from "../agent.ts";

export class SandboxError extends Error {}

/** 禁止访问的目录段 */
export const BLOCKED_SEGMENTS = new Set([
  ".git", ".venv", "venv", "node_modules", "__pycache__",
  ".browser_profile", ".idea", ".vscode",
]);
/** 读类工具额外放行的目录段（写入 / 删除仍然禁止） */
export const READ_ONLY_SEGMENTS = new Set(["node_modules", ".venv", "venv", "__pycache__"]);

/** os.path.realpath(os.path.abspath(path)) 的近似实现。 */
export function realPath(path: string): string {
  const abs = resolve(path || ".");
  try {
    return realpathSync.native(abs);
  } catch {
    try {
      return realpathSync(abs);
    } catch {
      // 不存在 / 权限不足：尽量解析已存在的父目录（Python realpath 同款行为）
      const parent = dirname(abs);
      if (parent && parent !== abs) {
        try {
          return join(realpathSync.native(parent), abs.slice(parent.length).replace(/^[\\/]+/, ""));
        } catch {
          return abs;
        }
      }
      return abs;
    }
  }
}

function normRel(raw: unknown): string {
  return String(raw ?? "").trim().replace(/\\/g, "/");
}

function isDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function inWorktreeDir(target: string): boolean {
  try {
    const base = realPath(join(DATA_DIR, "worktrees"));
    return target === base || target.startsWith(base + sep);
  } catch {
    return false;
  }
}

function assertNotBlocked(target: string, forRead: boolean): void {
  for (const seg of target.replace(/\\/g, "/").split("/")) {
    if (BLOCKED_SEGMENTS.has(seg) && !(forRead && READ_ONLY_SEGMENTS.has(seg))) {
      throw new SandboxError("该目录被禁止访问：" + seg);
    }
  }
  const data = realPath(DATA_DIR);
  // data/worktrees 是子代理隔离工作区（用户代码副本），允许读写
  if (!inWorktreeDir(target) && (target === data || target.startsWith(data + sep))) {
    throw new SandboxError("data 目录被禁止访问（含密钥等运行数据）");
  }
}

/** 把路径解析成绝对路径；越界 / 禁止目录抛 SandboxError。
 *
 * `_allowOutside` 仅为兼容旧调用保留（对齐 Python：读类工具已默认允许沙箱外绝对路径）。
 */
export function resolvePath(
  sandbox: unknown,
  rel: unknown,
  _allowOutside = false,
  forRead = false,
): string {
  const rootRaw = cleanSandbox(sandbox);
  let raw = String(rel ?? "").trim().replace(/^"+|"+$/g, "").replace(/^'+|'+$/g, "");
  if (raw.toLowerCase().startsWith("file://")) raw = raw.slice(7);
  if (!rootRaw) {
    if (!forRead) {
      throw new SandboxError("尚未选择沙箱目录：写入 / 删除 / 执行命令前请先在工具栏选择目录。");
    }
    if (!(isAbsolute(raw) || (raw.length > 1 && raw[1] === ":"))) {
      throw new SandboxError("尚未选择沙箱目录：读取请用绝对路径，或先在工具栏选择工作目录。");
    }
    const target = realPath(raw);
    assertNotBlocked(target, forRead);
    const data = realPath(DATA_DIR);
    if (!inWorktreeDir(target) && (target === data || target.startsWith(data + sep))) {
      throw new SandboxError("data 目录被禁止访问（含密钥等运行数据）");
    }
    return target;
  }
  const root = realPath(rootRaw);
  if (!isDir(root)) throw new SandboxError("沙箱目录不存在或未设置：" + rootRaw);
  let target: string;
  if (isAbsolute(raw) || (raw.length > 1 && raw[1] === ":")) {
    target = realPath(raw);
    if (target !== root && !target.startsWith(root + sep)) {
      if (!forRead) throw new SandboxError("路径越出沙箱范围：" + raw);
      assertNotBlocked(target, forRead);
      return target;
    }
  } else {
    let norm = normRel(raw);
    const base = root.split(/[\\/]/).filter(Boolean).pop() ?? "";
    if (base && (norm === base || norm.startsWith(base + "/"))) {
      norm = norm.slice(base.length).replace(/^\/+/, "");
    }
    target = realPath(join(root, norm));
    if (target !== root && !target.startsWith(root + sep)) {
      // 把解析结果一并给出：模型不用反复换相对路径试探，直接用绝对路径即可
      throw new SandboxError(
        "路径越出沙箱范围：" + raw + "（实际解析为 " + target + "）。"
        + "相对路径只在沙箱内解析，不能用 .. 跳出；要读沙箱外的文件请直接用绝对路径。",
      );
    }
  }
  const parts = relative(root, target).replace(/\\/g, "/").split("/");
  for (const seg of parts) {
    if (BLOCKED_SEGMENTS.has(seg) && !(forRead && READ_ONLY_SEGMENTS.has(seg))) {
      throw new SandboxError("该目录被禁止访问：" + seg);
    }
  }
  const data = realPath(DATA_DIR);
  if (!inWorktreeDir(target) && (target === data || target.startsWith(data + sep))) {
    throw new SandboxError("data 目录被禁止访问（含密钥等运行数据）");
  }
  return target;
}

/** 展示用相对路径：统一用 "/"；沙箱为空时返回原路径。 */
export function relPath(root: unknown, path: string): string {
  const clean = String(root ?? "");
  if (!clean) return String(path ?? "");
  try {
    return relative(realPath(clean), path).replace(/\\/g, "/");
  } catch {
    return path;
  }
}

/** 判断目录是否真实存在（对齐 os.path.isdir）。 */
export function isDirectory(path: string): boolean {
  return existsSync(path) && isDir(path);
}

export interface WalkEntry {
  dir: string;
  dirs: string[];
  files: string[];
}

/** 遍历沙箱，跳过禁止目录与本项目 data 目录（对齐 _walk / os.walk）。 */
export function* walk(root: unknown): Generator<WalkEntry> {
  const rootReal = realPath(String(root ?? ""));
  const data = realPath(DATA_DIR);
  function* rec(dir: string): Generator<WalkEntry> {
    const here = realPath(dir);
    if (here === data || here.startsWith(data + sep)) return;
    let entries: Dirent[] = [];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    const dirs: string[] = [];
    const files: string[] = [];
    for (const ent of entries) {
      if (ent.isDirectory()) {
        if (!BLOCKED_SEGMENTS.has(ent.name)) dirs.push(ent.name);
      } else if (ent.isFile()) {
        files.push(ent.name);
      }
    }
    yield { dir, dirs, files };
    for (const name of dirs) yield* rec(join(dir, name));
  }
  yield* rec(rootReal);
}

