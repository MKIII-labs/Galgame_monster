/**
 * Phase 3 统一写入管线（WriteService）。
 *
 * 所有受支持写路径（Agent 写工具 / IDE 文件操作 / worktree 回写 / 文档与媒体生成）
 * 最终都通过这里统一完成：
 * - 文本写入：编码保持（UTF-8 / UTF-8-BOM / GB18030）、行尾保持、二进制拒绝、原子写；
 * - 并发校验：base_mtime / expectedSha 冲突时不写盘；
 * - 变更登记：一次操作一个 ChangeSet（可多文件），双写旧 undoStore 并保留兼容；
 * - 边界：run_command / shell / 外部编辑器 / Git 操作产生的改动不进入 ChangeSet，
 *   由 Git 面板或文件监听另行呈现。
 *
 * 回滚开关：GM_WRITE_SERVICE_V2=0 时 IDE 新增登记回退旧实现（不产生新 ChangeSet）。
 */
import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  copyEntry as fsCopyEntry, deleteEntry as fsDeleteEntry, ensureEntry as fsEnsureEntry,
  moveEntry as fsMoveEntry, renameEntry as fsRenameEntry, writeText as fsWriteText,
} from "../agent/fsApi.ts";
import { relPath, resolvePath, SandboxError } from "../agent/sandbox.ts";
import { registerUndo } from "../agent/undoStore.ts";
import type { UndoOp } from "../agent/undoStore.ts";
import { atomicWriteBuffer, prepareTextWrite, sha256Hex } from "./textCodec.ts";

type Dict = Record<string, unknown>;
const MAX_SNAPSHOT_FILES = 4000;
const MAX_SNAPSHOT_BYTES = 128 * 1024 * 1024;

/** 回滚开关：默认开启，GM_WRITE_SERVICE_V2=0 时新路径回退旧实现。 */
export function writeServiceV2Enabled(): boolean {
  return String(process.env.GM_WRITE_SERVICE_V2 ?? "").trim() !== "0";
}

export interface WriteCtx {
  sid: string;
  sandbox: string;
  actor?: string;
  tool?: string;
  turn?: number;
  source?: string;
  meta?: Dict;
}

function changeMeta(ctx: WriteCtx, action: string): Dict {
  const out: Dict = {
    _actor: ctx.actor || "ide",
    _tool: ctx.tool || action,
    source: ctx.source || "write_service",
  };
  if (Number.isFinite(Number(ctx.turn)) && Number(ctx.turn) > 0) out["_turn"] = Math.trunc(Number(ctx.turn));
  return { ...out, ...(ctx.meta ?? {}) };
}

function record(ctx: WriteCtx, ops: UndoOp[], label: string): string | null {
  if (!writeServiceV2Enabled()) return null;
  if (!ctx.sid || !ops.length) return null;
  return registerUndo(ctx.sid, ops, label, ctx.sandbox, changeMeta(ctx, ctx.tool || "write"));
}

function mtimeOf(abs: string): number {
  try { return statSync(abs).mtimeMs / 1000; } catch { return 0; }
}

function fileSnapOp(abs: string, raw: Buffer | null): UndoOp {
  if (raw !== null) return { kind: "restore", path: abs, existed: true, data: raw };
  return { kind: "restore", path: abs, existed: false, data: Buffer.alloc(0) };
}

function collectTree(absDir: string): { dirs: string[]; files: string[] } {
  const dirs: string[] = [];
  const files: string[] = [];
  let bytes = 0;
  const visit = (p: string): void => {
    let st: ReturnType<typeof lstatSync>;
    try { st = lstatSync(p); } catch { return; }
    if (st.isDirectory()) {
      dirs.push(p);
      let names: string[] = [];
      try { names = readdirSync(p); } catch { names = []; }
      for (const n of names) visit(join(p, n));
      return;
    }
    if (!st.isFile()) return;
    bytes += st.size;
    files.push(p);
    if (files.length > MAX_SNAPSHOT_FILES || bytes > MAX_SNAPSHOT_BYTES) {
      throw new SandboxError(`目录太大，无法登记完整撤销快照（上限 ${MAX_SNAPSHOT_FILES} 个文件 / ${MAX_SNAPSHOT_BYTES / 1048576} MB）`);
    }
  };
  visit(absDir);
  return { dirs, files };
}

/** 删除已有路径前的撤销 op：文件恢复原内容；目录重建目录 + 恢复全部文件。 */
function deleteOps(abs: string): UndoOp[] {
  let st: ReturnType<typeof lstatSync>;
  try { st = lstatSync(abs); } catch { return []; }
  if (st.isDirectory()) {
    const { dirs, files } = collectTree(abs);
    const ops: UndoOp[] = dirs.map((d) => ({ kind: "mkdir", path: d } as UndoOp));
    for (const f of files) {
      ops.push({ kind: "restore", path: f, existed: true, data: readFileSync(f) });
    }
    return ops;
  }
  return [fileSnapOp(abs, readFileSync(abs))];
}

/** 新建/复制出路径的撤销 op：文件删除；目录删文件再删空目录。 */
function createdOps(abs: string): UndoOp[] {
  let st: ReturnType<typeof lstatSync>;
  try { st = lstatSync(abs); } catch { return []; }
  if (st.isDirectory()) {
    const { dirs, files } = collectTree(abs);
    // 反向执行顺序：先删文件，再从深到浅删空目录
    const ops: UndoOp[] = dirs.map((d) => ({ kind: "rmdir", path: d } as UndoOp));
    for (const f of files) ops.push({ kind: "restore", path: f, existed: false, data: Buffer.alloc(0) });
    return ops;
  }
  return [fileSnapOp(abs, null)];
}

export interface SaveTextOptions {
  baseMtime?: unknown;
  expectedSha?: unknown;
  encoding?: string;
  label?: string;
}

export interface SaveTextResult {
  ok: boolean;
  conflict?: boolean;
  code?: string;
  error?: string;
  changed?: boolean;
  encoding?: string;
  eol?: string;
  path?: string;
  mtime?: number;
  sha?: string;
  token?: string | null;
}

/** IDE 保存（编码/行尾保持、冲突校验、原子写、变更登记）。 */
export function saveText(ctx: WriteCtx, rel: unknown, content: unknown, opts: SaveTextOptions = {}): SaveTextResult {
  if (!writeServiceV2Enabled()) {
    const r = fsWriteText(ctx.sandbox, rel, content, opts.baseMtime ?? null);
    if (r.conflict) return { ok: false, conflict: true, mtime: r.mtime, error: "文件已在磁盘上被修改" };
    return { ok: true, encoding: r.encoding, path: r.path, mtime: r.mtime, token: null };
  }
  const p = resolvePath(ctx.sandbox, rel);
  let isDir = false;
  try { isDir = statSync(p).isDirectory(); } catch { isDir = false; }
  if (isDir) throw new SandboxError("目标是目录，不能写入");
  const exists = existsSync(p);
  let curRaw: Buffer | null = null;
  if (exists) {
    try { curRaw = readFileSync(p); } catch (e) { throw new SandboxError("读取当前文件失败：" + (e as Error).message); }
  }
  const hasBaseMtime = opts.baseMtime !== null && opts.baseMtime !== undefined;
  if (hasBaseMtime && exists) {
    const expect = Number(opts.baseMtime);
    const cur = mtimeOf(p);
    if (Number.isFinite(expect) && Math.abs(cur - expect) > 1e-6) {
      return { ok: false, conflict: true, mtime: cur, error: "文件已在磁盘上被修改" };
    }
  }
  const wantSha = String(opts.expectedSha ?? "").trim().toLowerCase();
  if (wantSha) {
    const curSha = curRaw ? sha256Hex(curRaw) : "";
    if (wantSha !== curSha) {
      return {
        ok: false, conflict: true, code: "CONFLICT", mtime: mtimeOf(p),
        error: "文件已在磁盘上被修改（sha 不一致）",
      };
    }
  }
  const prep = prepareTextWrite(p, content == null ? "" : String(content), { encoding: opts.encoding });
  if (!prep.ok || !prep.buf) {
    return { ok: false, code: prep.code || "WRITE_FAILED", error: prep.error || "无法写入", mtime: mtimeOf(p) };
  }
  const relOut = relPath(ctx.sandbox, p);
  const sha = sha256Hex(prep.buf);
  if (curRaw && curRaw.equals(prep.buf)) {
    return { ok: true, changed: false, encoding: prep.encoding, eol: prep.eol, path: relOut, mtime: mtimeOf(p), sha, token: null };
  }
  atomicWriteBuffer(p, prep.buf);
  const op = fileSnapOp(p, curRaw);
  const token = record(ctx, [op], opts.label || ("保存：" + relOut));
  return {
    ok: true, changed: true, encoding: prep.encoding, eol: prep.eol,
    path: relOut, mtime: mtimeOf(p), sha, token,
  };
}

/** 新建空文件 / 空目录，并登记变更。 */
export function createEntry(ctx: WriteCtx, rel: unknown, isDir = false): { ok: true; token: string | null } {
  if (!writeServiceV2Enabled()) {
    fsEnsureEntry(ctx.sandbox, rel, isDir);
    return { ok: true, token: null };
  }
  const p = resolvePath(ctx.sandbox, rel);
  fsEnsureEntry(ctx.sandbox, rel, isDir);
  const op: UndoOp = isDir
    ? { kind: "rmdir", path: p }
    : fileSnapOp(p, null);
  const label = (isDir ? "新建目录：" : "新建文件：") + relPath(ctx.sandbox, p);
  const token = record(ctx, [op], label);
  return { ok: true, token };
}

/** 删除文件 / 目录（目录可递归），并登记可恢复的撤销快照。 */
export function deleteEntry(ctx: WriteCtx, rel: unknown, recursive = false): { ok: true; token: string | null } {
  if (!writeServiceV2Enabled()) {
    fsDeleteEntry(ctx.sandbox, rel, recursive);
    return { ok: true, token: null };
  }
  const p = resolvePath(ctx.sandbox, rel);
  if (!existsSync(p)) throw new SandboxError("不存在：" + String(rel ?? ""));
  const ops = deleteOps(p);
  fsDeleteEntry(ctx.sandbox, rel, recursive);
  const token = record(ctx, ops, "删除：" + relPath(ctx.sandbox, p));
  return { ok: true, token };
}

/** 重命名（同目录），登记 move_back 操作。 */
export function renameEntry(ctx: WriteCtx, rel: unknown, newName: unknown): { ok: true; token: string | null } {
  if (!writeServiceV2Enabled()) {
    fsRenameEntry(ctx.sandbox, rel, newName);
    return { ok: true, token: null };
  }
  const name = String(newName ?? "").trim();
  const src = resolvePath(ctx.sandbox, rel);
  const relNorm = String(rel ?? "").trim().replace(/\\/g, "/");
  const parentRel = dirname(relNorm);
  const dstRel = parentRel && parentRel !== "." ? join(parentRel, name) : name;
  const dst = resolvePath(ctx.sandbox, dstRel);
  fsRenameEntry(ctx.sandbox, rel, newName);
  const token = record(ctx, [{ kind: "move_back", src, dst }], `重命名：${relPath(ctx.sandbox, src)} → ${name}`);
  return { ok: true, token };
}

/** 移动到目录，登记 move_back 操作。 */
export function moveEntry(ctx: WriteCtx, from: unknown, toDir: unknown):
{ ok: true; path: string; unchanged?: boolean; token: string | null } {
  if (!writeServiceV2Enabled()) {
    const r = fsMoveEntry(ctx.sandbox, from, toDir);
    return { ok: true, ...r, token: null };
  }
  const src = resolvePath(ctx.sandbox, from);
  const r = fsMoveEntry(ctx.sandbox, from, toDir);
  if (r.unchanged) return { ok: true, ...r, token: null };
  const dst = resolvePath(ctx.sandbox, r.path);
  const token = record(ctx, [{ kind: "move_back", src, dst }], `移动：${relPath(ctx.sandbox, src)} → ${r.path}`);
  return { ok: true, ...r, token };
}

/** 复制到目录，登记新建目标（文件或整棵目录树）的撤销操作。 */
export function copyEntry(ctx: WriteCtx, from: unknown, toDir: unknown, newName: unknown = ""):
{ ok: true; path: string; renamed: boolean; token: string | null } {
  if (!writeServiceV2Enabled()) {
    const r = fsCopyEntry(ctx.sandbox, from, toDir, newName);
    return { ok: true, ...r, token: null };
  }
  const r = fsCopyEntry(ctx.sandbox, from, toDir, newName);
  const target = resolvePath(ctx.sandbox, r.path);
  const ops = createdOps(target);
  const token = record(ctx, ops, `复制：${String(from ?? "")} → ${r.path}`);
  return { ok: true, ...r, token };
}
