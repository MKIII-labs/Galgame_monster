/**
 * 写类文件工具。
 *
 * 只做「执行 + 写前快照」，审批与读前守卫由调用方（chat 主循环）负责。
 */
import { copyFileSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, statSync, unlinkSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { atomicWriteBuffer, detectEol, encodeText, normalizeEol, prepareTextWrite } from "../changes/textCodec.ts";
import { looksBinary, pySplitLines, readTextFile } from "./io.ts";
import { realPath, relPath, resolvePath } from "./sandbox.ts";
import type { UndoOp } from "./undoStore.ts";
import { isDict, isDir, isFile } from "@gm/shared/util";
type Dict = Record<string, unknown>;
interface WriteResult {
  text: string;
  undo: UndoOp[] | null;
}
/** 记录文件原状，供撤销用（对齐 undo._snap）。 */
export function snap(path: string): UndoOp {
  if (isDir(path)) return { kind: "restore_dir", path, existed: true };
  if (isFile(path)) {
    return { kind: "restore", path, existed: true, data: readFileSync(path) };
  }
  return { kind: "restore", path, existed: false, data: Buffer.alloc(0) };
}
/** 覆盖或创建整个文件。 */
export function writeFile(root: unknown, args: unknown): WriteResult {
  const a = isDict(args) ? args : {};
  const p = resolvePath(root, a["path"]);
  if (isDir(p)) return { text: "目标是目录，不能写入：" + relPath(root, p), undo: null };
  const raw = a["content"];
  if (raw === null || raw === undefined) return { text: "缺少 content 参数", undo: null };
  const content = String(raw);
  const prep = prepareTextWrite(p, content);
  if (!prep.ok || !prep.buf) return { text: `❌ ${prep.error || "无法写入"}：${relPath(root, p)}`, undo: null };
  const parent = dirname(p);
  if (parent) mkdirSync(parent, { recursive: true });
  const undoOp = prep.existed && prep.rawBefore
    ? { kind: "restore" as const, path: p, existed: true, data: prep.rawBefore }
    : { kind: "restore" as const, path: p, existed: false, data: Buffer.alloc(0) };
  atomicWriteBuffer(p, prep.buf);
  const existed = prep.existed;
  const lines = pySplitLines(content);
  const tail = lines.slice(0, 40)
    .map((s, i) => `${i + 1} | ${s}`)
    .join("\n");
  const text = `已${existed ? "覆盖" : "创建"} ${relPath(root, p)}`
    + `（${lines.length} 行，${Buffer.byteLength(content, "utf8")} 字节）\n`
    + tail + (lines.length > 40 ? "\n…（略）" : "");
  return { text, undo: [undoOp] };
}
function countOccurrences(text: string, needle: string): number {
  if (!needle) return text.length + 1; // Python str.count("") 的语义
  let count = 0;
  let idx = text.indexOf(needle);
  while (idx >= 0) {
    count += 1;
    idx = text.indexOf(needle, idx + needle.length);
  }
  return count;
}
/** 替换唯一一处文本；不唯一 / 找不到时拒绝。 */
function editFile(root: unknown, args: unknown): WriteResult {
  const a = isDict(args) ? args : {};
  const p = resolvePath(root, a["path"]);
  if (!isFile(p)) return { text: "文件不存在：" + relPath(root, p), undo: null };
  const oldRaw = a["old"];
  const newRaw = a["new"];
  if (oldRaw === null || oldRaw === undefined || newRaw === null || newRaw === undefined) {
    return { text: "缺少 old / new 参数", undo: null };
  }
  if (looksBinary(p)) return { text: "❌ 这是二进制文件，不能用文本方式编辑：" + relPath(root, p), undo: null };
  const oldRawText = String(oldRaw);
  const { text, enc } = readTextFile(p, 0);
  const eol = detectEol(text);
  const newText = normalizeEol(String(newRaw), eol);
  let oldText = oldRawText;
  let cnt = countOccurrences(text, oldText);
  if (cnt === 0 && eol !== "mixed" && eol !== "lf") {
    const alt = normalizeEol(oldRawText, eol);
    if (alt !== oldRawText) {
      oldText = alt;
      cnt = countOccurrences(text, oldText);
    }
  }
  if (cnt === 0) {
    return {
      text: "未找到要替换的内容（注意 old 必须是原文，且不含行号前缀）：\n" + oldRawText.slice(0, 200), undo: null,
    };
  }
  if (cnt > 1) {
    return { text: `old 在多处出现（${cnt} 处），请给出更长的唯一片段`, undo: null };
  }
  const undoOp = snap(p);
  // 函数式替换：newText 按字面写入，不把 $& / $$ / $' 当特殊替换模式
  const body = text.replace(oldText, () => newText);
  writeEncoded(p, body, enc);
  const add = pySplitLines(newText).length;
  const del = pySplitLines(oldText).length;
  return { text: `已修改 ${relPath(root, p)}（−${del} 行 / +${add} 行）`, undo: [undoOp] };
}
/** 建目录（已存在时报错）。 */
function makeDir(root: unknown, args: unknown): WriteResult {  const a = isDict(args) ? args : {};
  const p = resolvePath(root, a["path"]);
  if (isDir(p)) return { text: "目录已存在：" + relPath(root, p), undo: null };
  if (isFile(p)) return { text: "同名文件已存在：" + relPath(root, p), undo: null };
  try {
    mkdirSync(p, { recursive: true });
  } catch (e) {
    return { text: "创建目录失败：" + ((e as Error).message ?? e), undo: null };
  }
  return { text: "已创建目录：" + relPath(root, p), undo: [{ kind: "rmdir", path: p }] };
}
/** 一次替换多处文本（原子：任一处失败都不写盘）。 */
function multiEdit(root: unknown, args: unknown): WriteResult {
  const a = isDict(args) ? args : {};
  const p = resolvePath(root, a["path"]);
  if (!isFile(p)) return { text: "文件不存在：" + relPath(root, p), undo: null };
  const edits = a["edits"];
  if (!Array.isArray(edits) || !edits.length) {
    return { text: "❌ multi_edit 需要 edits 数组（每项 {old, new, replace_all?}）", undo: null };
  }
  if (edits.length > 50) {
    return { text: `❌ 一次最多 50 处修改（当前 ${edits.length} 处），请分批`, undo: null };
  }
  if (looksBinary(p)) return { text: "❌ 这是二进制文件，不能用文本方式编辑：" + relPath(root, p), undo: null };
  const { text, enc } = readTextFile(p, 0);
  const eol = detectEol(text);
  let out = text;
  const rows: string[] = [];
  for (let i = 0; i < edits.length; i++) {
    const e = edits[i];
    const label = i + 1;
    if (!isDict(e)) return { text: `❌ 第 ${label} 处不是对象（需要 {old, new}）`, undo: null };
    if (!("old" in e) || !("new" in e)) {
      return { text: `❌ 第 ${label} 处缺少 old / new`, undo: null };
    }
    let oldText = normalizeEol(String(e["old"]), eol);
    const newText = normalizeEol(String(e["new"]), eol);
    if (!oldText) {
      return {
        text: `❌ 第 ${label} 处 old 为空；要插入内容请把它并进相邻的 old/new`,
        undo: null,
      };
    }
    let cnt = countOccurrences(out, oldText);
    if (cnt === 0 && eol !== "mixed" && eol !== "lf") {
      const alt = normalizeEol(String(e["old"]), eol);
      if (alt !== oldText) { oldText = alt; cnt = countOccurrences(out, oldText); }
    }
    if (cnt === 0) {
      return {
        text: `❌ 第 ${label} 处未找到要替换的内容（old 必须是原文，且不含行号前缀）：\n`
          + String(e["old"]).slice(0, 200), undo: null,
      };
    }
    if (cnt > 1 && !e["replace_all"]) {
      return {
        text: `❌ 第 ${label} 处 old 出现 ${cnt} 次；请给出更长的唯一片段，`
          + "或显式传 replace_all=true", undo: null,
      };
    }
    let n = 1;
    if (e["replace_all"]) {
      out = out.split(oldText).join(newText);
      n = cnt;
    } else {
      out = out.replace(oldText, () => newText);
    }
    rows.push(`第 ${label} 处：${n} 处替换，−${pySplitLines(oldText).length} 行 / `
      + `+${pySplitLines(newText).length} 行`);
  }
  if (out === text) return { text: "文件内容没有变化：" + relPath(root, p), undo: null };
  const undoOp = snap(p);
  writeEncoded(p, out, enc);
  return {
    text: `已修改 ${relPath(root, p)}（${rows.length} 处）\n${rows.join("\n")}`,
    undo: [undoOp],
  };
}
const PATCH_HUNK_RE = /^@@\s+-(\d+)(?:,(\d+))?\s+\+(\d+)(?:,(\d+))?\s+@@/;
type Hunk = [number, number, string[], string[]];
function parsePatchHunks(patch: unknown): Hunk[] {
  const lines = String(patch ?? "").replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
  const hunks: Hunk[] = [];
  let i = 0;
  while (i < lines.length) {
    const m = PATCH_HUNK_RE.exec(lines[i]);
    if (!m) {
      i += 1;
      continue;
    }
    const oldStart = Number.parseInt(m[1], 10);
    const newStart = Number.parseInt(m[3], 10);
    i += 1;
    const old: string[] = [];
    const neu: string[] = [];
    while (i < lines.length) {
      const line = lines[i];
      if (PATCH_HUNK_RE.test(line)) break;
      if (line.startsWith("\\ No newline")) {
        i += 1;
        continue;
      }
      if (!line) break;
      const tag = line[0];
      if (tag === " ") {
        old.push(line.slice(1));
        neu.push(line.slice(1));
      } else if (tag === "-") old.push(line.slice(1));
      else if (tag === "+") neu.push(line.slice(1));
      else break;
      i += 1;
    }
    if (!old.length && !neu.length) throw new Error(`第 ${i + 1} 行起的 hunk 没有内容`);
    hunks.push([oldStart, newStart, old, neu]);
  }
  if (!hunks.length) throw new Error("没有找到 @@ -a,b +c,d @@ 形式的 hunk");
  return hunks;
}
function findPatchBlock(lines: string[], block: string[], hint: number): number {
  const n = block.length;
  if (!n) return Math.max(0, Math.min(hint, lines.length));
  const lo = Math.max(0, hint - 80);
  const hi = Math.min(lines.length - n, hint + 80);
  for (let start = lo; start <= hi; start++) {
    let ok = true;
    for (let k = 0; k < n; k++) {
      if (lines[start + k] !== block[k]) {
        ok = false;
        break;
      }
    }
    if (ok) return start;
  }
  const hits: number[] = [];
  for (let start = 0; start <= lines.length - n; start++) {
    let ok = true;
    for (let k = 0; k < n; k++) {
      if (lines[start + k] !== block[k]) {
        ok = false;
        break;
      }
    }
    if (ok) hits.push(start);
  }
  if (hits.length === 1) return hits[0];
  if (hits.length > 1) throw new Error(`补丁上下文匹配到 ${hits.length} 处，无法确定位置`);
  return -1;
}
/** 应用 unified diff（单文件，@@ hunk 形式）；任一 hunk 失败都不写盘。 */
export function applyPatch(root: unknown, args: unknown): WriteResult {
  const a = isDict(args) ? args : {};
  const p = resolvePath(root, a["path"]);
  if (!isFile(p)) return { text: "文件不存在：" + relPath(root, p), undo: null };
  if (looksBinary(p)) return { text: "❌ 这是二进制文件，不能用补丁编辑：" + relPath(root, p), undo: null };
  const patch = String(a["patch"] ?? "");
  if (!patch.trim()) {
    return { text: "❌ apply_patch 需要 patch（unified diff，含 @@ hunk）", undo: null };
  }
  let hunks: Hunk[];
  try {
    hunks = parsePatchHunks(patch);
  } catch (e) {
    return { text: "❌ 补丁解析失败：" + ((e as Error).message ?? e), undo: null };
  }
  const { text, enc } = readTextFile(p, 0);
  const norm = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const trailing = norm.endsWith("\n");
  let lines = norm.split("\n");
  if (trailing) lines = lines.slice(0, -1);
  try {
    for (const [oldStart, , old, neu] of [...hunks].reverse()) {
      const idx = findPatchBlock(lines, old, Math.max(0, oldStart - 1));
      if (idx < 0) throw new Error(`第 ${oldStart} 行附近找不到 hunk 的上下文`);
      lines.splice(idx, old.length, ...neu);
    }
  } catch (e) {
    return { text: "❌ 补丁未应用（文件未改动）：" + ((e as Error).message ?? e), undo: null };
  }
  let out = lines.join("\n") + (trailing ? "\n" : "");
  if (text.includes("\r\n")) out = out.replace(/\n/g, "\r\n");
  if (out === text) return { text: "文件内容没有变化：" + relPath(root, p), undo: null };
  const undoOp = snap(p);
  writeEncoded(p, out, enc);
  return { text: `已应用补丁：${relPath(root, p)}（${hunks.length} 个 hunk）`, undo: [undoOp] };
}
/** 移动 / 重命名（目标已存在时拒绝）。 */
function moveFile(root: unknown, args: unknown): WriteResult {
  const a = isDict(args) ? args : {};
  const src = resolvePath(root, a["from"]);
  const dst = resolvePath(root, a["to"]);
  if (!existsSyncAny(src)) return { text: "源不存在：" + relPath(root, src), undo: null };
  if (existsSyncAny(dst)) return { text: "目标已存在，拒绝覆盖：" + relPath(root, dst), undo: null };
  const parent = dirname(dst);
  if (parent) mkdirSync(parent, { recursive: true });
  try {
    renameSync(src, dst);
  } catch (e) {
    return { text: "移动失败：" + ((e as Error).message ?? e), undo: null };
  }
  return {
    text: `已移动：${relPath(root, src)} → ${relPath(root, dst)}`,
    undo: [{ kind: "move_back", src, dst }],
  };
}
/** 复制文件（默认不覆盖）。 */
function copyFile(root: unknown, args: unknown): WriteResult {
  const a = isDict(args) ? args : {};
  const src = resolvePath(root, a["from"]);
  let dst = resolvePath(root, a["to"]);
  if (!isFile(src)) return { text: "❌ 源文件不存在：" + relPath(root, src), undo: null };
  if (isDir(dst)) dst = join(dst, basename(src));
  if (existsSyncAny(dst)) {
    const ow = String(a["overwrite"] ?? "").trim().toLowerCase();
    if (!["1", "true", "yes", "on"].includes(ow)) {
      return { text: `❌ 目标已存在：${relPath(root, dst)}；需要覆盖请传 overwrite=true`, undo: null };
    }
    if (isDir(dst)) return { text: "❌ 目标是目录：" + relPath(root, dst), undo: null };
  }
  const parent = dirname(dst);
  if (parent) mkdirSync(parent, { recursive: true });
  const undoOp = snap(dst);
  copyFileSync(src, dst);
  return {
    text: `已复制：${relPath(root, src)} → ${relPath(root, dst)}（${statSync(dst).size} 字节）`,
    undo: [undoOp],
  };
}
/** 删除文件 / 空目录。 */
function deleteFile(root: unknown, args: unknown): WriteResult {
  const a = isDict(args) ? args : {};
  const p = resolvePath(root, a["path"]);
  if (p === realRoot(root)) return { text: "不能删除沙箱根目录", undo: null };
  if (isDir(p)) {
    let names: string[] = [];
    try {
      names = readdirSync(p);
    } catch {
      names = [];
    }
    if (names.length) return { text: "目录非空，拒绝删除（请先逐个删除其中的文件）", undo: null };
    try {
      rmdirSync(p);
    } catch (e) {
      return { text: "删除目录失败：" + ((e as Error).message ?? e), undo: null };
    }
    return { text: "已删除空目录：" + relPath(root, p), undo: [{ kind: "mkdir", path: p }] };
  }
  if (!isFile(p)) return { text: "文件不存在：" + relPath(root, p), undo: null };
  const undoOp = snap(p);
  try {
    unlinkSync(p);
  } catch (e) {
    return { text: "删除失败：" + ((e as Error).message ?? e), undo: null };
  }
  return { text: "已删除文件：" + relPath(root, p), undo: [undoOp] };
}
/** 工具名 → 实现（未知返回 null）。 */
/** 编辑 .ipynb 的单个单元格（replace / insert / delete）。 */
function notebookEdit(root: unknown, args: unknown): WriteResult {
  const a = isDict(args) ? args : {};
  const p = resolvePath(root, a["path"]);
  if (!isFile(p)) return { text: "文件不存在：" + relPath(root, p), undo: null };
  if (!p.toLowerCase().endsWith(".ipynb")) {
    return { text: "❌ notebook_edit 只支持 .ipynb 文件", undo: null };
  }
  const op = String(a["operation"] ?? a["action"] ?? "").trim().toLowerCase();
  if (!["replace", "insert", "delete"].includes(op)) {
    return { text: "❌ operation 只能是 replace / insert / delete", undo: null };
  }
  if (looksBinary(p)) return { text: "❌ 这是二进制文件，不能用 notebook_edit 编辑：" + relPath(root, p), undo: null };
  const file = readTextFile(p, 0);
  const rawText = file.text;
  const fileEol = detectEol(rawText);
  let nb: unknown;
  try {
    nb = JSON.parse(rawText);
  } catch (e) {
    return { text: "❌ notebook JSON 解析失败：" + (e as Error).message, undo: null };
  }
  const nbDict = isDict(nb) ? nb : {};
  const cells = nbDict["cells"];
  if (!Array.isArray(cells)) {
    return { text: "❌ 不是合法的 notebook：缺少 cells 数组", undo: null };
  }
  let idx = -1;
  const cellId = String(a["cell_id"] ?? "").trim();
  if (cellId) {
    for (let k = 0; k < cells.length; k += 1) {
      const c = cells[k];
      if (isDict(c) && String(c["id"] ?? "") === cellId) {
        idx = k;
        break;
      }
    }
    if (idx < 0) return { text: `❌ 找不到 cell_id=${cellId} 的单元格`, undo: null };
  } else {
    const ci = a["cell_index"];
    if (ci !== null && ci !== undefined) {
      const n = Number(ci);
      if (!Number.isFinite(n) || (typeof ci === "string" && !/^\s*[+-]?\d+\s*$/.test(ci))) {
        return { text: "❌ cell_index 必须是整数", undo: null };
      }
      idx = Math.trunc(n);
      if (idx < 0) idx += cells.length;
      if (!(idx >= 0 && idx < cells.length)) {
        return {
          text: `❌ cell_index 越界：当前共 ${cells.length} 个单元格（0–${cells.length - 1}）`,
          undo: null,
        };
      }
    }
  }
  if ((op === "replace" || op === "delete") && idx < 0) {
    return { text: `❌ ${op} 需要 cell_id 或 cell_index`, undo: null };
  }
  let what = "";
  if (op === "delete") {
    const removed = cells.splice(idx, 1)[0];
    const ctype = isDict(removed) ? String(removed["cell_type"] ?? "") : "";
    what = `第 ${idx} 个单元格（${ctype || "unknown"}）`;
  } else if (op === "replace") {
    const src = a["source"];
    if (!(typeof src === "string" || Array.isArray(src))) {
      return { text: "❌ replace 需要 source（字符串或字符串数组）", undo: null };
    }
    if (Array.isArray(src) && src.some((x) => typeof x !== "string")) {
      return { text: "❌ source 数组里的每一项都必须是字符串", undo: null };
    }
    const cell = isDict(cells[idx]) ? (cells[idx] as Dict) : {};
    cell["source"] = src;
    if (a["cell_type"]) cell["cell_type"] = String(a["cell_type"]);
    cells[idx] = cell;
    what = `第 ${idx} 个单元格`;
  } else {
    let src: unknown = a["source"];
    if (src === null || src === undefined) src = "";
    if (!(typeof src === "string" || Array.isArray(src))) {
      return { text: "❌ insert 的 source 必须是字符串或字符串数组", undo: null };
    }
    const ctype = String(a["cell_type"] ?? "code").trim() || "code";
    const cell: Dict = { cell_type: ctype, metadata: {}, source: src };
    if (ctype === "code") {
      cell["execution_count"] = null;
      cell["outputs"] = [];
    }
    let pos: number;
    if (cellId) pos = idx + 1;
    else if (a["cell_index"] !== null && a["cell_index"] !== undefined) {
      pos = Math.max(0, Math.min(idx, cells.length));
    } else pos = cells.length;
    cells.splice(pos, 0, cell);
    what = `第 ${pos} 个位置（${ctype}）`;
  }
  let out = JSON.stringify(nb, null, 1);
  if (rawText.endsWith("\n")) out += "\n";
  out = normalizeEol(out, fileEol);
  const undoOp = snap(p);
  writeEncoded(p, out, file.enc);
  const opText = ({ replace: "修改", insert: "插入", delete: "删除" } as Dict)[op] as string;
  return {
    text: `已${opText} ${relPath(root, p)} 的 ${what}（当前共 ${cells.length} 个单元格）`,
    undo: [undoOp],
  };
}
export function runWriteTool(root: unknown, name: string, args: unknown): WriteResult | null {
  if (name === "write_file") return writeFile(root, args);
  if (name === "edit_file") return editFile(root, args);
  if (name === "make_dir") return makeDir(root, args);
  if (name === "multi_edit") return multiEdit(root, args);
  if (name === "apply_patch") return applyPatch(root, args);
  if (name === "move_file") return moveFile(root, args);
  if (name === "copy_file") return copyFile(root, args);
  if (name === "delete_file") return deleteFile(root, args);
  if (name === "notebook_edit") return notebookEdit(root, args);
  return null;
}
/** 统一写盘：保持原编码（utf-8 / utf-8-sig / gb18030）；原子写避免半写文件。 */
function writeEncoded(p: string, body: string, enc: string): void {
  atomicWriteBuffer(p, encodeText(body, enc));
}
function existsSyncAny(p: string): boolean {
  try {
    statSync(p);
    return true;
  } catch {
    return false;
  }
}
function realRoot(root: unknown): string {
  return realPath(String(root ?? ""));
}
