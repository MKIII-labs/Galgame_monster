/**
 * Git 薄封装（Phase 4 统一异步版）。
 *
 * 三条约束：一律 `--relative`（沙箱可能只是仓库子目录）、一律 `-- .` 限定范围、
 * 不允许交互（GIT_TERMINAL_PROMPT=0）。
 *
 * Phase 4 变化：
 * - 所有入口一律 async（走 processRunner 的 spawn），不再保留 spawnSync 镜像实现；
 * - 路径解析统一用 `--name-status -z` / status `--porcelain=v2 -z`，支持空格 / 中文 / 引号 / 重命名；
 * - diffFile / showCommit 产出统一 DiffDocument（或结构化 hunk），前端不再按纯文本猜分类；
 * - diffText 附带结构化 entries（逐文件 hunks / 二进制 / 统计），供 AI 审阅与 DiffViewer 共用。
 */
import { closeSync, openSync, readSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";
import { realPath } from "./agent/sandbox.ts";
import { runProcess } from "./processRunner.ts";
import { buildDocumentFromBuffers, languageOf, type DiffDocument } from "./changes/diffService.ts";
import { MAX_DIFF_BYTES } from "./diffContent.ts";
import { isDir, isFile } from "@gm/shared/util";
type Dict = Record<string, unknown>;
export const TIMEOUT = 20;
export const MAX_FILES = 500;
const MAX_TEXT_BYTES = 2 * 1024 * 1024;
export const MAX_CONTEXT = 200;
export class GitError extends Error {}
function pyRepr(v: string): string {
  return "'" + String(v).replace(/\\/g, "\\\\").replace(/'/g, "\\'") + "'";
}
/** 跑一次 git，返回 [退出码, stdout(Buffer), stderr(去空白文本)]。 */
async function run(root: string, args: string[], timeout = TIMEOUT, stdinBytes?: string | Buffer,
): Promise<[number, Buffer, string]> {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" };
  const res = await runProcess("git", ["-c", "core.quotepath=false", ...args], {
    cwd: root, env, input: stdinBytes, timeoutMs: timeout * 1000, maxBytes: 64 * 1024 * 1024,
  });
  if (res.error === "ENOENT") throw new GitError("找不到 git 命令，请先安装 Git 并加入 PATH");
  if (res.timedOut) throw new GitError(`git 命令超时（${timeout}s）：${args.join(" ")}`);
  if (res.error) throw new GitError(res.error);
  return [res.code ?? -1, res.stdout, res.stderr.toString("utf8").trim()];
}
/** 二进制（含 NUL）返回 null；超过 2MB 先截断（仅旧 patch / 外链文本用）。 */
function textOf(raw: Buffer): string | null {
  let buf = raw;
  if (buf.length > MAX_TEXT_BYTES) buf = buf.subarray(0, MAX_TEXT_BYTES);
  if (buf.includes(0)) return null;
  return buf.toString("utf8");
}
function normCase(p: string): string {
  return process.platform === "win32" ? p.toLowerCase() : p;
}
/** 把用户 / 模型给的相对路径收敛到沙箱内；越界直接拒绝。 */
function safeRel(root: string, raw: unknown): string {
  const rel = String(raw ?? "").trim().replace(/\\/g, "/");
  if (!rel || rel.startsWith("/") || isAbsolute(rel)) throw new GitError("路径必须是沙箱内的相对路径：" + pyRepr(rel));
  const rootReal = realPath(root);
  const target = realPath(join(root, ...rel.split("/")));
  const back = relative(rootReal, target);
  if (back.startsWith("..") || isAbsolute(back)) throw new GitError("路径越界：" + rel);
  if (target === rootReal) throw new GitError("这是仓库根目录，不是文件");
  return rel;
}
/** 返回 {ok, root, reason}；root 是仓库根（可能与沙箱不同）。 */
export async function repoInfo(root: unknown): Promise<{ ok: boolean; root: string; reason: string }> {
  const r = String(root ?? "");
  if (!r || !isDir(r)) return { ok: false, root: "", reason: "沙箱目录不存在" };
  const [code, out, err] = await run(r, ["rev-parse", "--show-toplevel"]);
  if (code !== 0) return { ok: false, root: "", reason: err || "当前目录不是 Git 仓库" };
  return { ok: true, root: out.toString("utf8").trim(), reason: "" };
}
/** git 输出是「仓库根相对」的，这里换算成「沙箱相对」。 */
function remap(root: string, toplevel: string, path: string): string {
  if (!path) return path;
  if (normCase(join(toplevel)) === normCase(join(root))) return path;
  const full = join(toplevel, ...path.split("/"));
  return relative(root, full).replace(/\\/g, "/");
}
interface GitEntry extends Dict {
  path: string;
  x: string;
  y: string;
  staged: boolean;
  unstaged?: boolean;
  untracked: boolean;
  status: string;
}
function label(flag: string): string {
  return ({ M: "M", A: "A", D: "D", R: "R", C: "C", U: "U", T: "T" } as Dict)[flag]
    ? flag : "?";
}
function entry(path: string, xy: string): GitEntry {
  const x = xy.length > 0 ? xy[0] : " ";
  const y = xy.length > 1 ? xy[1] : " ";
  const staged = ![" ", ".", "?", "!"].includes(x);
  const unstaged = ![" ", ".", "?", "!"].includes(y);
  return {
    path, x, y, staged, unstaged, untracked: false, status: label(staged ? x : y),
  };
}
async function remotes(root: string): Promise<string[]> {
  const [code, out] = await run(root, ["remote"]);
  if (code !== 0) return [];
  return out.toString("utf8").split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
}
async function upstream(root: string): Promise<string> {
  const [code, out] = await run(root, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"]);
  return code === 0 ? out.toString("utf8").trim() : "";
}
interface StatusParts {
  branch: string;
  ahead: number;
  behind: number;
  files: GitEntry[];
}
/** 按 NUL 切 Buffer，再逐段按 utf8 解码（路径可能含非 UTF-8 字节）。 */
function zParts(out: Buffer): Buffer[] {
  const parts: Buffer[] = [];
  let start = 0;
  for (let k = 0; k < out.length; k += 1) {
    if (out[k] === 0) {
      parts.push(out.subarray(start, k));
      start = k + 1;
    }
  }
  if (start < out.length) parts.push(out.subarray(start));
  return parts;
}
/** 解析 `--porcelain=v2 -z --branch` 的输出。 */
function parseStatusOutput(root: string, toplevel: string, out: Buffer): StatusParts {
  let branch = "";
  let ahead = 0;
  let behind = 0;
  const files: GitEntry[] = [];
  const parts = zParts(out);
  let i = 0;
  while (i < parts.length) {
    const raw = parts[i];
    i += 1;
    if (!raw || !raw.length) continue;
    const line = raw.toString("utf8");
    if (line.startsWith("# branch.head ")) {
      branch = line.slice("# branch.head ".length).trim();
      continue;
    }
    if (line.startsWith("# branch.ab ")) {
      const ab = line.slice("# branch.ab ".length).split(/\s+/);
      ahead = Number.parseInt(String(ab[0] ?? "").replace(/^\+/, ""), 10) || 0;
      behind = Number.parseInt(String(ab[1] ?? "").replace(/^-/, ""), 10) || 0;
      continue;
    }
    if (line.startsWith("#")) continue;
    if (line.startsWith("1 ")) {
      const seg = line.split(" ");
      if (seg.length < 9) continue;
      const xy = seg[1];
      const path = remap(root, toplevel, seg.slice(8).join(" "));
      files.push(entry(path, xy));
    } else if (line.startsWith("2 ")) {
      const seg = line.split(" ");
      if (seg.length < 10) continue;
      const xy = seg[1];
      const path = remap(root, toplevel, seg.slice(9).join(" "));
      const item = entry(path, xy);
      item["renamed"] = true;
      if (i < parts.length) {
        item["orig"] = remap(root, toplevel, parts[i].toString("utf8"));
        i += 1;
      }
      files.push(item);
    } else if (line.startsWith("u ")) {
      const seg = line.split(" ");
      if (seg.length >= 11) files.push(entry(remap(root, toplevel, seg.slice(10).join(" ")), "UU"));
    } else if (line.startsWith("? ")) {
      const path = remap(root, toplevel, line.slice(2));
      files.push({
        path, x: "?", y: "?", staged: false, untracked: true, status: "U",
      });
    }
    if (files.length >= MAX_FILES) break;
  }
  return { branch, ahead, behind, files };
}
const STATUS_ARGS = ["status", "--porcelain=v2", "-z", "--branch", "--untracked-files=all", "--", ".", ];
/** 解析 `--porcelain=v2 -z --branch`，返回分支信息与文件列表。 */
export async function status(root: string): Promise<Dict> {
  const info = await repoInfo(root);
  if (!info.ok) {
    return {
      ok: false, repo: false, reason: info.reason, files: [], branch: "", ahead: 0, behind: 0,
    };
  }
  const [code, out, err] = await run(root, STATUS_ARGS);
  if (code !== 0) throw new GitError(err || "git status 失败");
  const parts = parseStatusOutput(root, info.root, out);
  const [remotesList, upstreamName] = await Promise.all([remotes(root), upstream(root)]);
  return {
    ok: true, repo: true, reason: "", files: parts.files,
    branch: parts.branch || "(detached)", ahead: parts.ahead, behind: parts.behind,
    remotes: remotesList, upstream: upstreamName, capped: parts.files.length >= MAX_FILES,
  };
}
/** git show 的原始字节：不存在 / 失败返回 null（不做截断，由调用方按大小分级）。 */
async function showBytes(root: string, spec: string): Promise<Buffer | null> {
  const [code, out] = await run(root, ["show", spec]);
  if (code !== 0) return null;
  return out;
}
function clampContext(v: unknown, def = 3): number {
  const n = Number(v);
  return Math.max(0, Math.min(Number.isFinite(n) && n ? n : def, MAX_CONTEXT));
}
function summaryDocument(path: string, binary: boolean, warning: string): DiffDocument {
  if (binary) {
    return {
      ok: true, path, render_mode: "binary", language: languageOf(path), binary: true, hunks: [],
      stats: { adds: 0, dels: 0, old_total: 0, new_total: 0 }, gap_after: 0,
      warnings: ["二进制文件不支持文本对比"], old_sha: "", new_sha: "", encoding: "",
    };
  }
  return {
    ok: true, path, render_mode: "summary", language: languageOf(path), binary: false, hunks: [],
    stats: { adds: 0, dels: 0, old_total: 0, new_total: 0 }, gap_after: 0,
    warnings: [warning], old_sha: "", new_sha: "", encoding: "", truncated: true, approximate_stats: true,
  };
}
/** 大文件在工作区侧只看前 4KB 判二进制，不整份读入内存。 */
function headLooksBinary(abs: string): boolean {
  let fd: number | null = null;
  try {
    fd = openSync(abs, "r");
    const buf = Buffer.alloc(4096);
    const n = readSync(fd, buf, 0, 4096, 0);
    return buf.subarray(0, n).includes(0);
  } catch {
    return false;
  } finally {
    if (fd !== null) { try { closeSync(fd); } catch { /* ignore */ } }
  }
}
function diffResponseFromDoc(rel: string, doc: DiffDocument): Dict {
  const stats = doc.stats;
  return {
    ok: true, path: rel, binary: doc.binary,
    old: doc.old_text ?? "", new: doc.new_text ?? "",
    hunks: doc.hunks, adds: stats.adds, dels: stats.dels,
    old_total: stats.old_total, new_total: stats.new_total, gap_after: doc.gap_after,
    render_mode: doc.render_mode, warnings: doc.warnings, document: doc,
  };
}
/** 返回与 /api/sandbox/diff 同构的 diff，并附带统一 DiffDocument（document 字段）。 */
export async function diffFile(root: string, relIn: unknown, staged = false, context: unknown = 3,
): Promise<Dict> {
  const rel = safeRel(root, relIn);
  const ctx = clampContext(context);
  const absPath = join(root, ...rel.split("/"));
  let oldBuf: Buffer | null = null;
  let newBuf: Buffer | null = null;
  let oversized = false;
  let oversizedBinary = false;
  if (staged) {
    const a = await showBytes(root, "HEAD:./" + rel);
    const b = await showBytes(root, ":./" + rel);
    if ((a && a.length > MAX_DIFF_BYTES) || (b && b.length > MAX_DIFF_BYTES)) {
      oversized = true;
      oversizedBinary = Boolean((a && a.subarray(0, 4096).includes(0)) || (b && b.subarray(0, 4096).includes(0)));
    } else {
      oldBuf = a;
      newBuf = b;
    }
  } else {
    let idx = await showBytes(root, ":./" + rel);
    if (idx === null) idx = await showBytes(root, "HEAD:./" + rel);
    if (idx && idx.length > MAX_DIFF_BYTES) {
      oversized = true;
      oversizedBinary = idx.subarray(0, 4096).includes(0);
    } else {
      oldBuf = idx;
      if (isFile(absPath)) {
        let st: ReturnType<typeof statSync> | null = null;
        try { st = statSync(absPath); } catch { st = null; }
        if (st && st.size > MAX_DIFF_BYTES) {
          oversized = true;
          oversizedBinary = oversizedBinary || headLooksBinary(absPath);
        } else {
          try { newBuf = await readFile(absPath); } catch { newBuf = null; }
        }
      }
    }
  }
  if (oversized) {
    return diffResponseFromDoc(rel, summaryDocument(rel, oversizedBinary, "文件过大（超过 8MB），仅返回摘要；请直接打开查看"));
  }
  const doc = buildDocumentFromBuffers(oldBuf, newBuf, { path: rel, context: ctx });
  return diffResponseFromDoc(rel, doc);
}
const LOG_ARGS = (n: number): string[] => ["log", "-n", String(n), "--pretty=format:%h%x09%ad%x09%an%x09%s", "--date=short",
];
function parseLog(out: Buffer): Dict[] {
  const items: Dict[] = [];
  for (const line of out.toString("utf8").split(/\r?\n/)) {
    const seg = line.split("\t");
    if (seg.length >= 4) {
      items.push({ hash: seg[0], date: seg[1], author: seg[2], subject: seg.slice(3).join("\t") });
    }
  }
  return items;
}
/** 最近的提交记录。 */
export async function log(root: string, limitIn: unknown = 20): Promise<Dict> {
  const n = Math.max(1, Math.min(Number(limitIn) || 20, 100));
  const [code, out, err] = await run(root, LOG_ARGS(n));
  if (code !== 0) return { ok: false, error: err || "读取提交历史失败", items: [] };
  return { ok: true, error: "", items: parseLog(out) };
}
// ---------------- 分支保护 / 文本上限 ----------------
/** 分支名只接受保守字符集，避免被拼成命令行选项或越界引用。 */
function cleanBranch(nameIn: unknown): string {
  const name = String(nameIn ?? "").trim();
  if (!name || name.length > 120) throw new GitError("分支名不能为空且不能超过 120 字符");
  if (name.startsWith("-") || name.includes("..") || !/^[A-Za-z0-9._/\-]+$/.test(name)) {
    throw new GitError("分支名不合法：" + pyRepr(name));
  }
  return name;
}
/** 分支名 / HEAD 系列 / 十六进制提交号：只接受这三种形态。 */
function refName(nameIn: unknown, def = "HEAD"): string {
  const raw = String(nameIn || def).trim() || def;
  if (/^(HEAD([~^]\d*)*|[0-9a-fA-F]{4,40})$/.test(raw)) return raw;
  return cleanBranch(raw);
}
function capText(textIn: unknown, maxChars: unknown): [string, boolean] {
  let cap = 60000;
  const n = Number(maxChars ?? 0);
  if (Number.isFinite(n)) cap = Math.max(1000, Math.min(Math.trunc(n), 400000));
  else cap = 60000;
  const text = String(textIn ?? "");
  if (text.length <= cap) return [text, false];
  return [text.slice(0, cap) + "\n…（diff 已截断）", true];
}
/** 解析 `--name-status -z`：`M\0path\0` 或 `R100\0old\0new\0`。 */
export function parseNameStatus(out: Buffer): Array<{ status: string; oldPath: string; path: string }> {
  const parts = zParts(out).map((b) => b.toString("utf8"));
  const res: Array<{ status: string; oldPath: string; path: string }> = [];
  let i = 0;
  while (i < parts.length) {
    const raw = (parts[i] ?? "").trim();
    i += 1;
    if (!raw) continue;
    const status = raw[0];
    if (status === "R" || status === "C") {
      const oldPath = parts[i] ?? "";
      const next = parts[i + 1] ?? "";
      i += 2;
      res.push({ status, oldPath, path: next });
    } else {
      res.push({ status, oldPath: "", path: parts[i] ?? "" });
      i += 1;
    }
  }
  return res;
}
export interface PatchHunk {
  old_start: number;
  new_start: number;
  old: string[];
  new: string[];
  old_kinds: string[];
  new_kinds: string[];
  gap_before: number;
}
/** 把 unified diff 的单个文件块解析成结构化 hunks / 二进制 / 增删统计。 */
export function parsePatchChunk(chunk: string): {
  binary: boolean; adds: number; dels: number; hunks: PatchHunk[];
} {
  const lines = String(chunk ?? "").replace(/\r\n/g, "\n").split("\n");
  let binary = false;
  let adds = 0;
  let dels = 0;
  const hunks: PatchHunk[] = [];
  let cur: PatchHunk | null = null;
  for (const ln of lines) {
    if (ln.startsWith("Binary files ") || ln === "GIT binary patch") { binary = true; continue; }
    if (ln.startsWith("@@")) {
      const m = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(ln);
      if (!m) { cur = null; continue; }
      cur = {
        old_start: Number(m[1]) || 1, new_start: Number(m[2]) || 1,
        old: [], new: [], old_kinds: [], new_kinds: [], gap_before: 0,
      };
      hunks.push(cur);
      continue;
    }
    if (!cur) continue;
    if (ln.startsWith("\\")) continue;
    if (ln.startsWith("+")) {
      cur.new.push(ln.slice(1));
      cur.new_kinds.push("ins");
      adds += 1;
    } else if (ln.startsWith("-")) {
      cur.old.push(ln.slice(1));
      cur.old_kinds.push("del");
      dels += 1;
    } else if (ln.startsWith(" ")) {
      const text = ln.slice(1);
      cur.old.push(text);
      cur.old_kinds.push("ctx");
      cur.new.push(text);
      cur.new_kinds.push("ctx");
    }
  }
  let prevOldEnd = 1;
  for (const h of hunks) {
    h.gap_before = Math.max(0, h.old_start - prevOldEnd);
    prevOldEnd = h.old_start + h.old.length;
  }
  return { binary, adds, dels, hunks };
}
function splitPatchChunks(text: string): string[] {
  return String(text ?? "").split(/(?=^diff --git )/m).filter((c) => c.trim());
}
export interface GitFileEntry {
  path: string;
  old_path: string;
  status: string;
  binary: boolean;
  adds: number;
  dels: number;
  hunks: PatchHunk[];
  patch: string;
  language: string;
}
/** 工作区 / 暂存区的 unified diff 文本（未跟踪文件手工生成新文件补丁）。 */
export async function patchFile(root: string, relIn: unknown, staged = false): Promise<Dict> {
  const rel = safeRel(root, relIn);
  const args = ["diff", "--no-color", "--unified=3"];
  if (staged) args.push("--cached");
  args.push("--", rel);
  const [code, out, err] = await run(root, args);
  if (code !== 0) throw new GitError(err || "读取补丁失败");
  const text = out.toString("utf8");
  if (text.trim()) return { ok: true, path: rel, binary: false, patch: text };
  const absPath = join(root, ...rel.split("/"));
  if (!staged && isFile(absPath)) {
    let raw: Buffer;
    try { raw = await readFile(absPath); } catch { raw = Buffer.alloc(0); }
    const body = textOf(raw);
    if (body === null) return { ok: true, path: rel, binary: true, patch: "" };
    const lines = body.replace(/\r\n/g, "\n").split("\n");
    if (lines.length && lines[lines.length - 1] === "") lines.pop();
    const head = `diff --git a/${rel} b/${rel}\nnew file mode 100644\n`
      + `--- /dev/null\n+++ b/${rel}\n@@ -0,0 +1,${lines.length} @@\n`;
    return {
      ok: true, path: rel, binary: false, patch: head + lines.map((ln) => "+" + ln).join("\n") + "\n",
    };
  }
  return { ok: true, path: rel, binary: false, patch: "" };
}
/** 未跟踪文件 git diff 不输出，逐个手工生成「新文件」补丁。 */
async function untrackedPatches(root: string): Promise<string[]> {
  const out: string[] = [];
  let st: Dict;
  try {
    st = await status(root);
  } catch {
    return out;
  }
  for (const f of ((st["files"] ?? []) as Dict[])) {
    if (!f["untracked"]) continue;
    try {
      const p = await patchFile(root, f["path"]);
      if (p["patch"]) out.push(String(p["patch"]));
    } catch {
      continue;
    }
  }
  return out;
}
/** 把 name-status 与 patch 块按顺序配对成结构化文件条目。 */
function entriesFromDiff(ns: Array<{ status: string; oldPath: string; path: string }>, chunks: string[],
): GitFileEntry[] {
  return ns.map((meta, idx) => {
    const chunk = chunks[idx] || "";
    const parsed = parsePatchChunk(chunk);
    return {
      path: meta.path, old_path: meta.oldPath, status: meta.status, binary: parsed.binary,
      adds: parsed.adds, dels: parsed.dels, hunks: parsed.hunks, patch: chunk, language: languageOf(meta.path),
    };
  });
}
async function untrackedEntries(root: string, known: Set<string>): Promise<GitFileEntry[]> {
  const out: GitFileEntry[] = [];
  let st: Dict;
  try { st = await status(root); } catch { return out; }
  for (const f of ((st["files"] ?? []) as Dict[])) {
    if (!f["untracked"]) continue;
    const path = String(f["path"] ?? "");
    if (!path || known.has(path)) continue;
    let patch = "";
    let binary = false;
    try {
      const p = await patchFile(root, path);
      binary = Boolean(p["binary"]);
      patch = String(p["patch"] ?? "");
    } catch {
      continue;
    }
    const parsed = parsePatchChunk(patch);
    out.push({
      path, old_path: "", status: "A", binary: binary || parsed.binary,
      adds: parsed.adds, dels: parsed.dels, hunks: parsed.hunks, patch, language: languageOf(path),
    });
  }
  return out;
}
/**
 * 给 AI 审阅用的 diff 文本 + 结构化文件条目。
 * scope = work 未提交改动（含未跟踪文件）/ commit 单个提交 / branch base...head。
 */
export async function diffText(root: string, scopeIn: unknown = "work", revIn: unknown = "", baseIn: unknown = "",
  headIn: unknown = "HEAD", maxChars: unknown = 60000,
): Promise<Dict> {
  let scope = String(scopeIn || "work").toLowerCase();
  let label = "";
  let rawText = "";
  let ns: Array<{ status: string; oldPath: string; path: string }> = [];
  let chunks: string[] = [];
  let extraEntries: GitFileEntry[] = [];
  if (scope === "commit") {
    const rev = String(revIn ?? "").trim();
    if (!/^[0-9a-fA-F]{4,40}$/.test(rev)) throw new GitError("提交号不合法：" + pyRepr(rev));
    const [code, out, err] = await run(root, ["show", "--no-color", "--relative", "--unified=3", "--format=", rev, "--", ".", ]);
    label = "提交 " + rev.slice(0, 12);
    if (code !== 0) throw new GitError(err || "读取提交失败");
    rawText = out.toString("utf8");
    const [ncode, nout, nerr] = await run(root, ["show", "--name-status", "-z", "--format=", "--relative", rev, "--", ".", ]);
    if (ncode !== 0) throw new GitError(nerr || "读取提交差异失败");
    ns = parseNameStatus(nout);
    chunks = splitPatchChunks(rawText);
  } else if (scope === "branch") {
    const b = refName(baseIn, "");
    const h = refName(headIn, "HEAD");
    const [code, out, err] = await run(root, [
      "diff", "--no-color", "--relative", "--unified=3", `${b}...${h}`, "--", ".",
    ]);
    label = `${b}...${h}`;
    if (code !== 0) throw new GitError(err || "读取分支差异失败");
    rawText = out.toString("utf8");
    const [ncode, nout, nerr] = await run(root, [
      "diff", "--name-status", "-z", "--relative", `${b}...${h}`, "--", ".",
    ]);
    if (ncode !== 0) throw new GitError(nerr || "读取分支差异失败");
    ns = parseNameStatus(nout);
    chunks = splitPatchChunks(rawText);
  } else {
    scope = "work";
    const [code, out, err] = await run(root, ["diff", "--no-color", "--relative", "--unified=3", "HEAD", "--", ".", ]);
    if (code !== 0) throw new GitError(err || "读取未提交改动失败");
    rawText = out.toString("utf8");
    const [ncode, nout, nerr] = await run(root, ["diff", "--name-status", "-z", "--relative", "HEAD", "--", ".", ]);
    if (ncode !== 0) throw new GitError(nerr || "读取未提交改动失败");
    ns = parseNameStatus(nout);
    chunks = splitPatchChunks(rawText);
    const known = new Set(ns.map((x) => x.path));
    extraEntries = await untrackedEntries(root, known);
    if (extraEntries.length) {
      const extra = extraEntries.map((x) => x.patch).filter(Boolean).join("\n");
      if (extra) rawText = (rawText.replace(/\s+$/, "") + "\n" + extra).trim();
    }
    label = "未提交的改动";
  }
  const entries = [...entriesFromDiff(ns, chunks), ...extraEntries];
  const files = entries.map((e) => e.path).filter(Boolean);
  const [capped, truncated] = capText(rawText, maxChars);
  return {
    ok: true, scope, label, text: capped, files: [...new Set(files)].sort(), entries, truncated,
  };
}
// ---------------- 写操作（stage / commit / 分支 / stash…） ----------------
/** 只接受 HEAD 系列或十六进制提交号；不接受任意 rev 表达式。 */
function cleanRev(revIn: unknown): string {
  const rev = String(revIn || "HEAD").trim();
  if (!/^(HEAD([~^]\d*)*|[0-9a-fA-F]{4,40})$/.test(rev)) throw new GitError("提交号不合法：" + pyRepr(rev));
  return rev;
}
function pathsOf(root: string, relsIn: unknown): string[] {
  const rels = Array.isArray(relsIn) ? relsIn : [];
  return rels.map((r) => safeRel(root, r));
}
/** 执行并检查退出码。 */
export async function stage(root: string, relsIn: unknown): Promise<Dict> {
  const paths = pathsOf(root, relsIn);
  if (!paths.length) throw new GitError("缺少要暂存的文件");
  const [code, , err] = await run(root, ["add", "--", ...paths]);
  if (code !== 0) throw new GitError(err || "git add 失败");
  return { ok: true, count: paths.length };
}
export async function unstage(root: string, relsIn: unknown): Promise<Dict> {
  const paths = pathsOf(root, relsIn);
  if (!paths.length) throw new GitError("缺少要取消暂存的文件");
  let [code, , err] = await run(root, ["restore", "--staged", "--", ...paths]);
  if (code !== 0) [code, , err] = await run(root, ["reset", "-q", "HEAD", "--", ...paths]);
  if (code !== 0) throw new GitError(err || "取消暂存失败");
  return { ok: true, count: paths.length };
}
export async function commit(root: string, message: unknown, relsIn: unknown = null, addAll = false): Promise<Dict> {
  let msg = String(message ?? "").trim();
  if (!msg) throw new GitError("提交信息不能为空");
  if (msg.length > 4000) msg = msg.slice(0, 4000);
  if (addAll) {
    const [code, , err] = await run(root, ["add", "-A", "--", "."]);
    if (code !== 0) throw new GitError(err || "git add -A 失败");
  } else if (Array.isArray(relsIn) && relsIn.length) {
    await stage(root, relsIn);
  }
  const [code, out, err] = await run(root, ["commit", "-F", "-"], TIMEOUT, msg);
  if (code !== 0) throw new GitError(err || "git commit 失败（可能没有已暂存的改动）");
  const [hcode, hout] = await run(root, ["rev-parse", "--short", "HEAD"]);
  return {
    ok: true, hash: hcode === 0 ? hout.toString("utf8").trim() : "", summary: out.toString("utf8").trim().slice(-800),
  };
}
/** 丢弃工作区改动：已跟踪文件 restore，未跟踪文件直接清理。 */
export async function discard(root: string, relsIn: unknown): Promise<Dict> {
  const paths = pathsOf(root, relsIn);
  if (!paths.length) throw new GitError("缺少要丢弃改动的文件");
  const [, out] = await run(root, ["ls-files", "--", ...paths]);
  const trackedSet = new Set(out.toString("utf8").split(/\r?\n/).filter(Boolean));
  const tracked = paths.filter((p) => trackedSet.has(p));
  const untracked = paths.filter((p) => !trackedSet.has(p));
  if (tracked.length) {
    const [code, , err] = await run(root, ["restore", "--worktree", "--", ...tracked]);
    if (code !== 0) throw new GitError(err || "撤销改动失败");
  }
  if (untracked.length) {
    const [code, , err] = await run(root, ["clean", "-f", "--", ...untracked]);
    if (code !== 0) throw new GitError(err || "删除未跟踪文件失败");
  }
  return {
    ok: true, count: paths.length, tracked: tracked.length, untracked: untracked.length,
  };
}
/** 删除已跟踪文件（git rm），删除动作会进入暂存区。 */
export async function rmFiles(root: string, relsIn: unknown): Promise<Dict> {
  const paths = pathsOf(root, relsIn);
  if (!paths.length) throw new GitError("缺少要删除的文件");
  const [code, , err] = await run(root, ["rm", "-f", "--", ...paths]);
  if (code !== 0) throw new GitError(err || "删除文件失败");
  return { ok: true, count: paths.length };
}
/** 清理未跟踪文件 / 目录（git clean -fd）。rels 为空时清理整个沙箱。 */
export async function cleanUntracked(root: string, relsIn: unknown = null): Promise<Dict> {
  const paths = Array.isArray(relsIn) && relsIn.length ? pathsOf(root, relsIn) : [];
  const args = ["clean", "-f", "-d"];
  if (paths.length) args.push("--", ...paths);
  const [code, out, err] = await run(root, args);
  if (code !== 0) throw new GitError(err || "清理未跟踪文件失败");
  return { ok: true, count: paths.length, output: out.toString("utf8").slice(-2000) };
}
/** 回退到某个提交。hard 会丢工作区改动，调用方必须先确认。 */
export async function resetRepo(root: string, revIn: unknown = "HEAD", modeIn: unknown = "soft"): Promise<Dict> {
  const mode = String(modeIn || "soft").toLowerCase();
  if (!["soft", "mixed", "hard"].includes(mode)) throw new GitError("reset 模式只能是 soft / mixed / hard");
  const rev = cleanRev(revIn);
  const [code, , err] = await run(root, ["reset", "--" + mode, rev]);
  if (code !== 0) throw new GitError(err || "git reset 失败");
  return { ok: true, mode, rev };
}
/** 反向提交某个历史提交（不改写历史，最安全）。 */
export async function revertCommit(root: string, revIn: unknown): Promise<Dict> {
  const rev = String(revIn ?? "").trim();
  if (!/^[0-9a-fA-F]{4,40}$/.test(rev)) throw new GitError("提交号不合法：" + pyRepr(rev));
  const [code, , err] = await run(root, ["revert", "--no-edit", rev]);
  if (code !== 0) throw new GitError(err || "撤回提交失败（可能有冲突，请先解决）");
  return { ok: true, rev };
}
/** 修改最后一次提交的信息（不动文件内容）。 */
export async function amendCommit(root: string, message: unknown): Promise<Dict> {
  let msg = String(message ?? "").trim();
  if (!msg) throw new GitError("提交信息不能为空");
  if (msg.length > 4000) msg = msg.slice(0, 4000);
  const [code, out, err] = await run(root, ["commit", "--amend", "-F", "-"], TIMEOUT, msg);
  if (code !== 0) throw new GitError(err || "修改提交信息失败");
  const [hcode, hout] = await run(root, ["rev-parse", "--short", "HEAD"]);
  return {
    ok: true, hash: hcode === 0 ? hout.toString("utf8").trim() : "", summary: out.toString("utf8").trim().slice(-800),
  };
}
/** 本地分支列表（含当前分支与上游）。 */
export async function branches(root: string): Promise<Dict> {
  const [code, out, err] = await run(root, ["branch", "--format=%(refname:short)%09%(HEAD)%09%(upstream:short)", ]);
  if (code !== 0) throw new GitError(err || "读取分支失败");
  const items: Dict[] = [];
  for (const line of out.toString("utf8").split(/\r?\n/)) {
    const seg = line.split("\t");
    if (!seg.length || !seg[0]) continue;
    items.push({
      name: seg[0], current: seg.length > 1 && seg[1].trim() === "*", upstream: seg.length > 2 ? seg[2] : "",
    });
  }
  const cur = String(items.find((b) => b["current"])?.["name"] ?? "");
  return { ok: true, items, current: cur };
}
/** 切换分支（优先 switch，老版本 git 回落 checkout）。 */
export async function checkoutBranch(root: string, nameIn: unknown): Promise<Dict> {
  const name = cleanBranch(nameIn);
  let [code, , err] = await run(root, ["switch", name]);
  if (code !== 0) [code, , err] = await run(root, ["checkout", name]);
  if (code !== 0) throw new GitError(err || "切换分支失败");
  return { ok: true, branch: name };
}
export async function branchCreate(root: string, nameIn: unknown, startIn: unknown = ""): Promise<Dict> {
  const name = cleanBranch(nameIn);
  const args = ["branch", name];
  if (String(startIn ?? "").trim()) args.push(cleanRev(startIn));
  const [code, , err] = await run(root, args);
  if (code !== 0) throw new GitError(err || "新建分支失败");
  return { ok: true, branch: name };
}
/** 删除本地分支。未合并的分支必须显式 force。 */
export async function branchDelete(root: string, nameIn: unknown, force = false): Promise<Dict> {
  const name = cleanBranch(nameIn);
  const [code, , err] = await run(root, ["branch", force ? "-D" : "-d", name]);
  if (code !== 0) {
    if (!force && err.toLowerCase().includes("not fully merged")) throw new GitError("分支还没合并；确认要删除请用强制删除");
    throw new GitError(err || "删除分支失败");
  }
  return { ok: true, branch: name };
}
export async function branchRename(root: string, oldIn: unknown, newIn: unknown): Promise<Dict> {
  const from = cleanBranch(oldIn);
  const to = cleanBranch(newIn);
  const [code, , err] = await run(root, ["branch", "-m", from, to]);
  if (code !== 0) throw new GitError(err || "重命名分支失败");
  return { ok: true, from, to };
}
/** stash / stash pop / stash list / stash drop。 */
export async function stash(root: string, actionIn: unknown = "push", message: unknown = ""): Promise<Dict> {
  const action = String(actionIn || "push").toLowerCase();
  let args: string[];
  if (action === "push") {
    args = ["stash", "push", "-u"];
    if (message) args.push("-m", String(message).slice(0, 200));
  } else if (action === "pop") {
    args = ["stash", "pop"];
  } else if (action === "list") {
    args = ["stash", "list"];
  } else if (action === "drop") {
    args = ["stash", "drop"];
  } else {
    throw new GitError("stash 动作只能是 push / pop / list / drop");
  }
  const [code, out, err] = await run(root, args);
  if (code !== 0) throw new GitError(err || "stash 失败");
  return { ok: true, action, output: out.toString("utf8").slice(-2000) };
}
/** 本地标签列表（按创建时间倒序）。 */
export async function tags(root: string): Promise<Dict> {
  const [code, out, err] = await run(root, ["for-each-ref", "--sort=-creatordate",
    "--format=%(refname:short)%09%(objectname:short)%09%(creatordate:short)", "refs/tags", ]);
  if (code !== 0) throw new GitError(err || "读取标签失败");
  const items: Dict[] = [];
  for (const line of out.toString("utf8").split(/\r?\n/)) {
    const seg = line.split("\t");
    if (seg.length && seg[0]) {
      items.push({
        name: seg[0], hash: seg.length > 1 ? seg[1] : "", date: seg.length > 2 ? seg[2] : "",
      });
    }
  }
  return { ok: true, items };
}
export async function tagCreate(root: string, nameIn: unknown, revIn: unknown = "", messageIn: unknown = ""): Promise<Dict> {
  const name = cleanBranch(nameIn);
  const rev = String(revIn ?? "").trim() ? cleanRev(revIn) : "";
  const msg = String(messageIn ?? "").trim();
  let args: string[];
  if (msg) args = ["tag", "-a", name, "-m", msg.slice(0, 500), ...(rev ? [rev] : [])];
  else args = ["tag", name, ...(rev ? [rev] : [])];
  const [code, , err] = await run(root, args);
  if (code !== 0) throw new GitError(err || "创建标签失败");
  return { ok: true, name };
}
export async function tagDelete(root: string, nameIn: unknown): Promise<Dict> {
  const name = cleanBranch(nameIn);
  const [code, , err] = await run(root, ["tag", "-d", name]);
  if (code !== 0) throw new GitError(err || "删除标签失败");
  return { ok: true, name };
}
/** 带分支图的提交历史（ASCII 图由 git 生成，前端只按列展示）。 */
export async function graphLog(root: string, limitIn: unknown = 60): Promise<Dict> {
  const n = Math.max(1, Math.min(Number(limitIn) || 60, 200));
  const [code, out, err] = await run(root, ["log", "--graph", "--all", "--no-color", "--date=short", "-n", String(n),
    "--pretty=format:%x1f%h%x09%ad%x09%an%x09%s%x09%d", ]);
  if (code !== 0) return { ok: false, error: err || "读取提交历史失败", items: [] };
  const items: Dict[] = [];
  for (const line of out.toString("utf8").split("\n")) {
    const at = line.indexOf("\u001f");
    if (at < 0) continue;
    const graph = line.slice(0, at);
    const seg = line.slice(at + 1).split("\t");
    if (seg.length < 4) continue;
    items.push({
      graph: graph.replace(/\s+$/, ""), hash: seg[0], date: seg[1], author: seg[2], subject: seg[3],
      refs: seg.length > 4 ? seg[4].trim() : "",
    });
  }
  return { ok: true, error: "", items };
}
/** 生成提交信息用的 diff：优先暂存区，没有暂存改动就用工作区。 */
export async function commitPatch(root: string, maxChars: unknown = 40000): Promise<Dict> {
  let [code, out, err] = await run(root, ["diff", "--cached", "--no-color", "--relative", "--unified=3", "--", ".", ]);
  if (code !== 0) throw new GitError(err || "读取暂存改动失败");
  let text = out.toString("utf8");
  const staged = Boolean(text.trim());
  if (!staged) {
    [code, out, err] = await run(root, ["diff", "--no-color", "--relative", "--unified=3", "HEAD", "--", ".", ]);
    if (code !== 0) throw new GitError(err || "读取工作区改动失败");
    text = out.toString("utf8");
    const extra = await untrackedPatches(root);
    if (extra.length) text = (text.replace(/\s+$/, "") + "\n" + extra.join("\n")).trim();
  }
  const [capped, truncated] = capText(text, maxChars);
  return { ok: true, text: capped, staged, truncated };
}
/** 给模型写提交信息时参考（最近 10 条 subject）。 */
export async function lastCommitMessage(root: string): Promise<string> {
  const r = await log(root, 10);
  if (!r["ok"]) return "";
  return ((r["items"] ?? []) as Dict[]).map((x) => "- " + String(x["subject"] ?? "")).join("\n");
}
/** 单个提交的元信息 + patch + 结构化文件条目（供 PatchViewer / 审阅中心使用）。 */
export async function showCommit(root: string, revIn: unknown, contextIn: unknown = 3): Promise<Dict> {
  const rev = String(revIn ?? "").trim();
  if (!/^[0-9a-fA-F]{4,40}$/.test(rev)) throw new GitError("提交号不合法：" + pyRepr(rev));
  const ctx = clampContext(contextIn);
  const [code, out, err] = await run(root, ["show", "--no-color", "--date=short", "--pretty=format:%H%x09%h%x09%an%x09%ad%x09%s",
    `--unified=${ctx}`, rev,
  ]);
  if (code !== 0) throw new GitError(err || "读取提交失败");
  const text = out.toString("utf8");
  const nl = text.indexOf("\n");
  const head = nl >= 0 ? text.slice(0, nl) : text;
  const body = nl >= 0 ? text.slice(nl + 1) : "";
  const seg = head.split("\t");
  const [ncode, nout, nerr] = await run(root, ["show", "--name-status", "-z", "--format=", "--relative", rev, ]);
  if (ncode !== 0) throw new GitError(nerr || "读取提交差异失败");
  const ns = parseNameStatus(nout);
  const files = entriesFromDiff(ns, splitPatchChunks(body));
  let adds = 0;
  let dels = 0;
  for (const f of files) { adds += f.adds; dels += f.dels; }
  return {
    ok: true, hash: seg[0] ?? rev, short: seg.length > 1 ? seg[1] : rev.slice(0, 7), author: seg.length > 2 ? seg[2] : "",
    date: seg.length > 3 ? seg[3] : "", subject: seg.length > 4 ? seg[4] : "", patch: body, adds, dels, files,
  };
}
/** fetch / pull / push。 */
export async function syncRepo(root: string, actionIn: unknown = "fetch", branchIn: unknown = "", force = false,
  timeout = 180,
): Promise<Dict> {
  const action = String(actionIn || "fetch").toLowerCase();
  if (!["fetch", "pull", "push"].includes(action)) throw new GitError("同步动作只能是 fetch / pull / push");
  let out: Buffer;
  let err = "";
  if (action === "fetch") {
    [out, err] = await needOkOut(root, ["fetch", "--all", "--prune"], timeout, "拉取远端信息失败");
  } else if (action === "pull") {
    [out, err] = await needOkOut(root, ["pull", "--no-edit"], timeout, "拉取并合并失败");
  } else {
    let b = String(branchIn ?? "").trim();
    if (!b) {
      const [c, o] = await run(root, ["symbolic-ref", "--short", "HEAD"]);
      b = c === 0 ? o.toString("utf8").trim() : "";
    }
    if (b) b = cleanBranch(b);
    const hasUpstream = Boolean(await upstream(root));
    const args = ["push"];
    if (force) args.push("--force-with-lease");
    if (b) args.push(...(hasUpstream ? [] : ["-u"]), "origin", b);
    [out, err] = await needOkOut(root, args, timeout, "推送到远端失败");
  }
  return {
    ok: true, action, output: (out.toString("utf8") + "\n" + err).trim().slice(-4000),
  };
}
/** 需要保留 stderr 作为输出的同步类操作：返回 [stdout, stderr]。 */
async function needOkOut(root: string, args: string[], timeout: number, fallback: string): Promise<[Buffer, string]> {
  const [code, out, err] = await run(root, args, timeout);
  if (code !== 0) throw new GitError(err || fallback);
  return [out, err];
}
