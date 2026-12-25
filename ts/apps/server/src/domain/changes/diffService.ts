/**
 * 统一 DiffService（Phase 1B）。
 *
 * - 所有 diff 读取走同一套 DiffDocument：行级 hunk + 词级片段 + 编码/二进制/大小分级；
 * - 旧 `/api/sandbox/diff` 通过 legacyDiff() 适配旧响应，不改变前端行为；
 * - 新 `/api/changes/diff` 直接消费 DiffDocument；
 * - 纯函数为主，缓存由导出的小型 LRU（供 API 层按 changeId/fileId/options 复用）。
 */
import { createHash } from "node:crypto";
import { build as buildDiffView, MAX_LINES } from "../diffview.ts";
import { decodeDiffBuffer, MAX_DIFF_BYTES } from "../diffContent.ts";

export type Dict = Record<string, unknown>;
export type RenderMode = "monaco-diff" | "hunks" | "summary" | "binary";
export interface WordSeg {
  kind: "eq" | "add" | "del";
  text: string;
}
export interface WordDiffPair {
  old_line: number;
  new_line: number;
  old_segments: WordSeg[];
  new_segments: WordSeg[];
}
export interface DiffHunkDoc {
  /** 当前 diff 中的段序号（0 起；审阅处置按它定位）。 */
  index?: number;
  old_start: number;
  new_start: number;
  old: string[];
  new: string[];
  old_kinds: string[];
  new_kinds: string[];
  gap_before: number;
  word_diff?: WordDiffPair[];
  /** 已持久化的处置（accept 表示这段已被保留）。 */
  disposition?: "accept" | "reject";
}
export interface DiffDocument {
  ok: true;
  path: string;
  render_mode: RenderMode;
  language: string;
  binary: boolean;
  old_text?: string;
  new_text?: string;
  hunks: DiffHunkDoc[];
  stats: {
    adds: number;
    dels: number;
    old_total: number;
    new_total: number;
  };
  gap_after: number;
  warnings: string[];
  old_sha: string;
  new_sha: string;
  encoding: string;
  eol_changed?: boolean;
  truncated?: boolean;
  approximate_stats?: boolean;
}
export interface DiffOptions {
  context?: number;
  /** 额外上下文（±N 行）；与 context 叠加，限制在 0..500。 */
  expandContext?: number;
  ignoreWhitespace?: boolean;
  ignoreEol?: boolean;
  statOnly?: boolean;
  /** 词级片段开关，默认 true；大文件可关闭。 */
  wordDiff?: boolean;
  path?: string;
  language?: string;
}
export const MONACO_MAX_BYTES = 1024 * 1024;
export const MONACO_MAX_LINES = 20000;
export const HUNK_MAX_BYTES = 5 * 1024 * 1024;
export const HUNK_MAX_LINES = 40000;
const MAX_WORD_PAIRS = 1000;

function sha1(text: string | Buffer): string {
  return createHash("sha1").update(text).digest("hex");
}
function countLines(text: string): number {
  if (!text) return 0;
  const t = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  return t.split("\n").length;
}
const LANG_BY_EXT: Record<string, string> = {
  ".ts": "typescript", ".tsx": "typescript", ".js": "javascript", ".jsx": "javascript", ".mjs": "javascript",
  ".cjs": "javascript", ".json": "json", ".md": "markdown", ".markdown": "markdown", ".html": "html",
  ".htm": "html", ".css": "css", ".scss": "scss", ".less": "less", ".py": "python", ".go": "go",
  ".rs": "rust", ".java": "java", ".c": "c", ".h": "c", ".cpp": "cpp", ".hpp": "cpp", ".cs": "csharp",
  ".php": "php", ".rb": "ruby", ".sh": "shell", ".bat": "bat", ".ps1": "powershell", ".sql": "sql",
  ".yaml": "yaml", ".yml": "yaml", ".toml": "toml", ".xml": "xml", ".tex": "latex", ".vue": "html",
};
export function languageOf(path: unknown): string {
  const p = String(path ?? "").toLowerCase();
  const dot = p.lastIndexOf(".");
  if (dot < 0) return "plaintext";
  return LANG_BY_EXT[p.slice(dot)] || "plaintext";
}

/** hunk 内容指纹：不依赖行号/段序号，索引漂移后仍能匹配已处置记录。 */
export function hunkFingerprint(h: Pick<DiffHunkDoc, "old" | "new" | "old_kinds" | "new_kinds">): string {
  return sha1(JSON.stringify([h.old ?? [], h.new ?? [], h.old_kinds ?? [], h.new_kinds ?? []]));
}

function tokenize(s: string): string[] {
  try {
    return s.match(/[\p{L}\p{N}_]+|\s+|[^\p{L}\p{N}_\s]/gu) ?? [];
  } catch {
    return s.match(/[A-Za-z0-9_]+|\s+|[\s\S]/g) ?? [];
  }
}
function pushSeg(list: WordSeg[], kind: WordSeg["kind"], text: string): void {
  if (!text) return;
  const last = list[list.length - 1];
  if (last && last.kind === kind) last.text += text;
  else list.push({ kind, text });
}
/** 两行做词级 diff（LCS，token 乘积过大时退化为整行替换，避免卡顿）。 */
export function wordSegments(oldLine: string, newLine: string): { old_segments: WordSeg[]; new_segments: WordSeg[] } {
  const ea: WordSeg[] = [];
  const eb: WordSeg[] = [];
  if (oldLine === newLine) {
    pushSeg(ea, "eq", oldLine);
    pushSeg(eb, "eq", newLine);
    return { old_segments: ea, new_segments: eb };
  }
  const ta = tokenize(oldLine);
  const tb = tokenize(newLine);
  if (!ta.length || !tb.length || ta.length * tb.length > 120000) {
    pushSeg(ea, "del", oldLine);
    pushSeg(eb, "add", newLine);
    return { old_segments: ea, new_segments: eb };
  }
  const n = ta.length;
  const m = tb.length;
  const dp = new Int32Array((n + 1) * (m + 1));
  const at = (i: number, j: number): number => dp[i * (m + 1) + j];
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      dp[i * (m + 1) + j] = ta[i] === tb[j]
        ? at(i + 1, j + 1) + 1
        : Math.max(at(i + 1, j), at(i, j + 1));
    }
  }
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && ta[i] === tb[j]) {
      pushSeg(ea, "eq", ta[i]);
      pushSeg(eb, "eq", tb[j]);
      i += 1;
      j += 1;
    } else if (j < m && (i === n || at(i, j + 1) >= at(i + 1, j))) {
      pushSeg(eb, "add", tb[j]);
      j += 1;
    } else if (i < n) {
      pushSeg(ea, "del", ta[i]);
      i += 1;
    } else {
      break;
    }
  }
  return { old_segments: ea, new_segments: eb };
}
/** 给 hunk 内变更行补词级片段（按顺序配对；超上限只保留行级）。 */
function attachWordDiff(hunks: DiffHunkDoc[], enabled: boolean): void {
  if (!enabled) return;
  let pairsLeft = MAX_WORD_PAIRS;
  for (const h of hunks) {
    if (pairsLeft <= 0) break;
    const delIdx: number[] = [];
    const insIdx: number[] = [];
    for (let k = 0; k < h.old_kinds.length; k += 1) if (h.old_kinds[k] === "del") delIdx.push(k);
    for (let k = 0; k < h.new_kinds.length; k += 1) if (h.new_kinds[k] === "ins") insIdx.push(k);
    const pairs: WordDiffPair[] = [];
    const n = Math.max(delIdx.length, insIdx.length);
    for (let k = 0; k < n && pairsLeft > 0; k += 1) {
      const oi = delIdx[k];
      const ni = insIdx[k];
      const oldLine = oi !== undefined ? h.old[oi] ?? "" : "";
      const newLine = ni !== undefined ? h.new[ni] ?? "" : "";
      if (oi !== undefined && ni !== undefined) {
        const w = wordSegments(oldLine, newLine);
        pairs.push({
          old_line: h.old_start + oi, new_line: h.new_start + ni,
          old_segments: w.old_segments, new_segments: w.new_segments,
        });
      } else if (oi !== undefined) {
        pairs.push({
          old_line: h.old_start + oi, new_line: 0,
          old_segments: oldLine ? [{ kind: "del", text: oldLine }] : [], new_segments: [],
        });
      } else if (ni !== undefined) {
        pairs.push({
          old_line: 0, new_line: h.new_start + ni,
          old_segments: [], new_segments: newLine ? [{ kind: "add", text: newLine }] : [],
        });
      }
      pairsLeft -= 1;
    }
    if (pairs.length) h.word_diff = pairs;
  }
}
/** 末端退化统计（不跑匹配，仅公共前后缀），用于超大文件 summary 模式。 */
function approxStats(oldText: string, newText: string): { adds: number; dels: number; old_total: number; new_total: number } {
  const a = oldText.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
  const b = newText.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
  const oldTotal = oldText ? a.length : 0;
  const newTotal = newText ? b.length : 0;
  const la = oldText ? a : [];
  const lb = newText ? b : [];
  let pre = 0;
  while (pre < la.length && pre < lb.length && la[pre] === lb[pre]) pre += 1;
  let suf = 0;
  while (suf < la.length - pre && suf < lb.length - pre && la[la.length - 1 - suf] === lb[lb.length - 1 - suf]) suf += 1;
  return {
    adds: lb.length - pre - suf, dels: la.length - pre - suf, old_total: oldTotal, new_total: newTotal,
  };
}

function emptyDoc(path: string, options: DiffOptions, warning: string): DiffDocument {
  return {
    ok: true, path, render_mode: "binary", language: options.language || languageOf(path),
    binary: true, hunks: [], stats: { adds: 0, dels: 0, old_total: 0, new_total: 0 }, gap_after: 0,
    warnings: [warning], old_sha: "", new_sha: "", encoding: "",
  };
}

/** 文本 → DiffDocument（不做编码/二进制检测；调用方保证输入是文本）。 */
export function buildTextDocument(args: {
  oldText: string;
  newText: string;
  path?: string;
  options?: DiffOptions;
  oldSha?: string;
  newSha?: string;
  encoding?: string;
  oldBytes?: number;
  newBytes?: number;
}): DiffDocument {
  const options = args.options ?? {};
  const path = args.path || options.path || "";
  const language = options.language || args.options?.language || languageOf(path);
  const oldText = String(args.oldText ?? "");
  const newText = String(args.newText ?? "");
  const oldBytes = args.oldBytes ?? Buffer.byteLength(oldText, "utf8");
  const newBytes = args.newBytes ?? Buffer.byteLength(newText, "utf8");
  const oldLf = oldText.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const newLf = newText.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const eolChanged = oldText !== newText && oldLf === newLf;
  const warnings: string[] = [];
  const oldSha = args.oldSha || sha1(oldText);
  const newSha = args.newSha || sha1(newText);
  const encoding = args.encoding || "utf-8";
  const oldTotal = countLines(oldText);
  const newTotal = countLines(newText);
  const baseMode: RenderMode = (oldBytes > HUNK_MAX_BYTES || newBytes > HUNK_MAX_BYTES
    || oldTotal > HUNK_MAX_LINES || newTotal > HUNK_MAX_LINES) ? "summary"
    : (oldBytes > MONACO_MAX_BYTES || newBytes > MONACO_MAX_BYTES
      || oldTotal > MONACO_MAX_LINES || newTotal > MONACO_MAX_LINES) ? "hunks" : "monaco-diff";
  if (eolChanged) {
    warnings.push(options.ignoreEol ? "仅行尾（CRLF/LF）存在变化（已忽略）" : "仅行尾（CRLF/LF）发生变化");
  }
  if (options.statOnly || (options.ignoreEol && eolChanged)) {
    const st = eolChanged ? { adds: 0, dels: 0, old_total: oldTotal, new_total: newTotal } : approxStats(oldText, newText);
    return {
      ok: true, path, render_mode: baseMode, language, binary: false, hunks: [],
      stats: { adds: st.adds, dels: st.dels, old_total: st.old_total, new_total: st.new_total },
      gap_after: 0, warnings, old_sha: oldSha, new_sha: newSha, encoding,
      ...(eolChanged ? { eol_changed: true } : {}),
    };
  }
  if (baseMode === "summary") {
    warnings.push("文件较大，仅返回统计摘要；请下载或直接打开查看");
    const st = approxStats(oldText, newText);
    return {
      ok: true, path, render_mode: "summary", language, binary: false, hunks: [], stats: st, gap_after: 0,
      warnings, old_sha: oldSha, new_sha: newSha, encoding, truncated: true, approximate_stats: true,
    };
  }
  const baseCtx = Number.isFinite(Number(options.context)) ? Math.trunc(Number(options.context)) : 3;
  const extra = Number.isFinite(Number(options.expandContext)) ? Math.trunc(Number(options.expandContext)) : 0;
  const ctx = Math.max(0, Math.min(500, baseCtx + extra));
  const d = buildDiffView(oldText, newText, ctx, false, {
    ignoreWhitespace: options.ignoreWhitespace === true,
    maxLines: HUNK_MAX_LINES,
  });
  const hunks = d.hunks as DiffHunkDoc[];
  attachWordDiff(hunks, options.wordDiff !== false);
  if (baseMode === "hunks") warnings.push("文件较大，仅返回变更块（未返回完整原文）");
  const doc: DiffDocument = {
    ok: true, path, render_mode: baseMode, language, binary: false,
    ...(baseMode === "monaco-diff" ? { old_text: oldText, new_text: newText } : {}),
    hunks,
    stats: { adds: d.adds, dels: d.dels, old_total: d.old_total, new_total: d.new_total },
    gap_after: d.gap_after, warnings, old_sha: oldSha, new_sha: newSha, encoding,
    ...(eolChanged ? { eol_changed: true } : {}),
  };
  return doc;
}

/** 原始字节 → DiffDocument（二进制/编码/大小先判定）。 */
export function buildDocumentFromBuffers(oldBuf: Buffer | null, newBuf: Buffer | null,
  options: DiffOptions = {}): DiffDocument {
  const path = options.path || "";
  const ob = oldBuf ?? Buffer.alloc(0);
  const nb = newBuf ?? Buffer.alloc(0);
  if (ob.length > MAX_DIFF_BYTES || nb.length > MAX_DIFF_BYTES) {
    const binary = ob.subarray(0, 4096).includes(0) || nb.subarray(0, 4096).includes(0);
    if (binary) return emptyDoc(path, options, "二进制文件不支持文本对比");
    return {
      ok: true, path, render_mode: "summary", language: options.language || languageOf(path), binary: false,
      hunks: [], stats: { adds: 0, dels: 0, old_total: 0, new_total: 0 }, gap_after: 0,
      warnings: ["文件过大（超过 8MB），仅返回摘要；请直接打开查看"], old_sha: sha1(ob), new_sha: sha1(nb),
      encoding: "", truncated: true, approximate_stats: true,
    };
  }
  const oldRes = decodeDiffBuffer(ob);
  const newRes = decodeDiffBuffer(nb);
  if (!oldRes.ok || !newRes.ok) {
    const why = (!oldRes.ok ? oldRes.error : newRes.error) || "二进制文件不支持文本对比";
    return {
      ...emptyDoc(path, options, why),
      old_sha: sha1(ob), new_sha: sha1(nb),
    };
  }
  return buildTextDocument({
    oldText: oldRes.text, newText: newRes.text, path, options,
    oldSha: sha1(ob), newSha: sha1(nb), encoding: newRes.encoding || oldRes.encoding || "utf-8",
    oldBytes: ob.length, newBytes: nb.length,
  });
}

/** 旧 `/api/sandbox/diff` 兼容适配：继续返回旧字段与旧阈值行为。 */
export function legacyDiff(oldText: string, newText: string, context: unknown = 3, statOnly = false): {
  hunks: DiffHunkDoc[];
  adds: number;
  dels: number;
  old_total: number;
  new_total: number;
  gap_after: number;
} {
  return buildDiffView(oldText, newText, context, statOnly, { maxLines: MAX_LINES }) as {
    hunks: DiffHunkDoc[];
    adds: number;
    dels: number;
    old_total: number;
    new_total: number;
    gap_after: number;
  };
}

/** 写操作登记时快速计算增删统计/二进制/编码（用于 ChangeStore）。 */
export function analyzeBuffers(before: Buffer | null, after: Buffer | null): {
  adds: number;
  dels: number;
  binary: boolean;
  encoding: string;
  truncated: boolean;
} {
  const ob = before ?? Buffer.alloc(0);
  const nb = after ?? Buffer.alloc(0);
  if (ob.length > 2 * 1024 * 1024 || nb.length > 2 * 1024 * 1024) {
    const binary = ob.subarray(0, 4096).includes(0) || nb.subarray(0, 4096).includes(0);
    return { adds: 0, dels: 0, binary, encoding: "", truncated: true };
  }
  const oldRes = decodeDiffBuffer(ob);
  const newRes = decodeDiffBuffer(nb);
  if (!oldRes.ok || !newRes.ok) {
    return { adds: 0, dels: 0, binary: true, encoding: "", truncated: false };
  }
  try {
    const d = buildDiffView(oldRes.text, newRes.text, 0, true, { maxLines: 60000 });
    return {
      adds: d.adds, dels: d.dels, binary: false,
      encoding: newRes.encoding || oldRes.encoding || "utf-8", truncated: false,
    };
  } catch {
    return { adds: 0, dels: 0, binary: false, encoding: newRes.encoding || "", truncated: true };
  }
}

/** 小型 LRU：按调用方 key 缓存 DiffDocument / ETag（仅进程内，重启丢失无妨）。 */
interface CacheEntry {
  etag: string;
  doc: DiffDocument;
}
const DIFF_CACHE = new Map<string, CacheEntry>();
const CACHE_MAX = 64;
const CACHE_MAX_BYTES = 32 * 1024 * 1024;
let cacheBytes = 0;
function entryBytes(e: CacheEntry): number {
  let n = 256;
  if (e.doc.old_text) n += Buffer.byteLength(e.doc.old_text, "utf8");
  if (e.doc.new_text) n += Buffer.byteLength(e.doc.new_text, "utf8");
  for (const h of e.doc.hunks) n += (h.old.length + h.new.length) * 24;
  for (const h of e.doc.hunks) for (const w of h.word_diff ?? []) n += (w.old_segments.length + w.new_segments.length) * 24;
  return n;
}
export function diffCacheGet(key: string): CacheEntry | null {
  const hit = DIFF_CACHE.get(key);
  if (!hit) return null;
  DIFF_CACHE.delete(key);
  DIFF_CACHE.set(key, hit);
  return hit;
}
export function diffCacheSet(key: string, doc: DiffDocument, etag: string): void {
  const prev = DIFF_CACHE.get(key);
  if (prev) {
    cacheBytes -= entryBytes(prev);
    DIFF_CACHE.delete(key);
  }
  const entry = { etag, doc };
  const size = entryBytes(entry);
  if (size > CACHE_MAX_BYTES) return;
  DIFF_CACHE.set(key, entry);
  cacheBytes += size;
  while (DIFF_CACHE.size > CACHE_MAX || cacheBytes > CACHE_MAX_BYTES) {
    const first = DIFF_CACHE.keys().next().value as string | undefined;
    if (first === undefined) break;
    const old = DIFF_CACHE.get(first);
    DIFF_CACHE.delete(first);
    if (old) cacheBytes -= entryBytes(old);
  }
  if (cacheBytes < 0) cacheBytes = 0;
}
export function diffCacheClear(prefix = ""): void {
  if (!prefix) {
    DIFF_CACHE.clear();
    cacheBytes = 0;
    return;
  }
  for (const [k, v] of [...DIFF_CACHE.entries()]) {
    if (k.startsWith(prefix)) {
      DIFF_CACHE.delete(k);
      cacheBytes -= entryBytes(v);
    }
  }
  if (cacheBytes < 0) cacheBytes = 0;
}
export function diffCacheStats(): { entries: number; bytes: number } {
  return { entries: DIFF_CACHE.size, bytes: cacheBytes };
}
