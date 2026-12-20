/**
 * 代码库检索（TS 版）：BM25 关键词 + 本地 embedding 语义召回（混合排序）。
 *
 * 对齐 app/codeindex.py 的扫描 / 分块 / 状态 / 重建 / 结构化检索：
 * - 只索引沙箱内文本文件，遵守 .gitignore 与依赖目录；
 * - 按顶层定义切段、按行数切块（带重叠），块里保留相对路径 + 符号名；
 * - 索引按「沙箱根 + 文件签名」持久化到 data/codeindex/<sha1>.json；
 * - 向量由 domain/embed.ts 的常驻 Python 辅助进程生成，模型缺失时自动退回 BM25。
 */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { DATA_DIR } from "@gm/shared";
import { cleanSandbox } from "./agent.ts";
import { isSecretPath } from "./agent/approval.ts";
import { realPath } from "./agent/sandbox.ts";
import { loadConfig } from "./config.ts";
import { cosine, embedQuery, embedTexts, modelReady } from "./embed.ts";
import { intOf } from "@gm/shared/util";
type Dict = Record<string, unknown>;
export const INDEX_VERSION = 4;
export const INDEX_DIR = join(DATA_DIR, "codeindex");
const CHUNK_LINES = 80;
const CHUNK_OVERLAP = 10;
const CHUNK_MAX_CHARS = 4000;
const MAX_FILE_BYTES = 512 * 1024;
const MAX_FILES = 5000;
const MAX_CHUNKS = 12000;
const HARD_MAX_FILES = 20000;
const HARD_MAX_CHUNKS = 50000;
/** 单份磁盘索引超过这个大小视为旧版异常缓存，不加载（避免同步 parse 卡死）。 */
const MAX_CACHE_BYTES = 200 * 1024 * 1024;
const BUILD_SLICE_MS = 12;
const SCAN_TTL = 8.0;
const MIN_SCORE = 0.34;
const EMBED_BATCH = 32;
/** 向量只覆盖前 N 段：再大的仓库用 BM25 兜底，避免索引文件无限膨胀。 */
const EMBED_MAX_CHUNKS = 8000;
const IGNORE_DIRS = new Set([".git", ".hg", ".svn", "node_modules", "__pycache__", ".venv", "venv",
  ".tox", ".mypy_cache", ".pytest_cache", ".ruff_cache", "dist", "build",
  "target", "out", ".next", ".nuxt", ".cache", ".idea", ".vs",
  ".gm-tmp", "coverage", ".turbo", ".svelte-kit", ".parcel-cache", ".pnpm-store", ".yarn", ]);
const CODE_EXT = new Set([".py", ".pyw", ".js", ".mjs", ".cjs", ".jsx", ".ts", ".tsx", ".vue",
  ".css", ".scss", ".sass", ".less", ".html", ".htm", ".json", ".md", ".txt",
  ".yml", ".yaml", ".toml", ".ini", ".cfg", ".conf", ".sh", ".ps1", ".bat",
  ".sql", ".java", ".kt", ".c", ".h", ".cc", ".cpp", ".hpp", ".go", ".rs", ".php", ".rb", ".lua", ".xml", ".csv", ".env",
]);
const ALLOW_NO_EXT = new Set(["Makefile", "makefile", "Dockerfile", "Rakefile", "Gemfile", "Procfile", "LICENSE", "README",
]);
const WORD_RE = /[A-Za-z_][A-Za-z0-9_]*|\d+|[\u4e00-\u9fff]+/g;
const CAMEL_RE = /[A-Z]+(?![a-z])|[A-Z]?[a-z]+|\d+/g;
const SYMBOL_RE = /^\s*(?:export\s+)?(?:async\s+)?(?:def|class|function|fn|func|struct|interface|trait|enum|type)\s+([A-Za-z_$][\w$]*)|^\s*(?:(?:public|private|protected|internal|static|final|abstract|synchronized|native|virtual|override|async|const|extern|inline)\s+)+[A-Za-z_][\w:<>[\],.?*&]*\s+([A-Za-z_$][\w$]*)\s*\(|^\s*(?:public|private|protected|internal)\s+(?:class|interface|enum|struct)\s+([A-Za-z_$][\w$]*)/;
interface ChunkMeta extends Dict {
  path: string;
  start: number;
  end: number;
  text: string;
  symbol: string;
}
interface IndexData {
  sig: string;
  meta: ChunkMeta[];
  files: Record<string, [number, number]>;
  indexed: number;
  /** 与 meta 一一对应的 512 维向量；模型不可用时缺省。 */
  emb?: number[][];
}
interface JobState extends Dict {
  state: "running" | "ready" | "error";
  files: number;
  chunks: number;
  indexed: number;
  error: string;
  done: number;
  total: number;
}
const CACHE = new Map<string, IndexData>();
const JOBS = new Map<string, JobState>();
const WALK_CACHE = new Map<string, { at: number; stamp: string; limit: number; files: Array<[string, string]> }>();
// ---------------------------------------------------------------- 分词 / BM25
function tokens(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(WORD_RE)) {
    const w = m[0];
    if (/^[\x00-\x7f]/.test(w)) {
      for (const part of w.split("_")) {
        for (const t of part.matchAll(CAMEL_RE)) out.push(t[0]);
      }
    } else {
      for (const ch of Array.from(w)) out.push(ch);
      const chars = Array.from(w);
      for (let i = 0; i < chars.length - 1; i += 1) out.push(chars[i] + chars[i + 1]);
    }
  }
  return out.filter(Boolean).map((t) => t.toLowerCase());
}
interface Bm25 {
  docs: Array<[Map<string, number>, number]>;
  df: Map<string, number>;
  n: number;
  avg: number;
}
function bm25Index(meta: ChunkMeta[]): Bm25 {
  const docs: Array<[Map<string, number>, number]> = [];
  const df = new Map<string, number>();
  for (const m of meta) {
    const toks = tokens(`${m.path}\n${m.text}`);
    const tf = new Map<string, number>();
    for (const t of toks) tf.set(t, (tf.get(t) ?? 0) + 1);
    docs.push([tf, toks.length]);
    for (const t of tf.keys()) df.set(t, (df.get(t) ?? 0) + 1);
  }
  const n = docs.length;
  const avg = n ? docs.reduce((sum, [, len]) => sum + len, 0) / n : 0;
  return { docs, df, n, avg: avg || 1 };
}
function bm25Scores(bm: Bm25, query: string): number[] {
  const qs = new Set(tokens(query));
  const out = new Array<number>(bm.n).fill(0);
  if (!qs.size || !bm.n) return out;
  const k1 = 1.2;
  const b = 0.75;
  bm.docs.forEach(([tf, dl], i) => {
    let s = 0;
    for (const w of qs) {
      const f = tf.get(w);
      if (!f) continue;
      const df = bm.df.get(w) ?? 0;
      const idf = Math.log(1.0 + (bm.n - df + 0.5) / (df + 0.5));
      s += idf * f * (k1 + 1.0) / (f + k1 * (1.0 - b + b * dl / bm.avg));
    }
    out[i] = s;
  });
  return out;
}
// ---------------------------------------------------------------- 扫描 / 分块
function limits(): Dict {
  let c: Dict = {};
  try {
    c = loadConfig();
  } catch {
    c = {};
  }
  // 0 / 非法值按默认上限；同时设硬顶，避免误配成“不限”把索引撑爆。
  const cap = (key: string, fb: number, hard: number): number => {
    const raw = intOf(c[key] ?? fb, fb);
    return Math.min(raw > 0 ? raw : fb, hard);
  };
  const kbRaw = intOf(c["codeindex_max_file_kb"] ?? (MAX_FILE_BYTES / 1024), MAX_FILE_BYTES / 1024);
  return {
    enabled: c["codeindex_enabled"] !== false,
    max_files: cap("codeindex_max_files", MAX_FILES, HARD_MAX_FILES),
    max_chunks: cap("codeindex_max_chunks", MAX_CHUNKS, HARD_MAX_CHUNKS),
    max_file_bytes: Math.max(16, Math.min(kbRaw, 2048)) * 1024,
  };
}
function fnmatch(name: string, pat: string): boolean {
  let re = "";
  for (const ch of pat) {
    if (ch === "*") re += ".*";
    else if (ch === "?") re += ".";
    else if ("[".includes(ch)) re += ch;
    else if ("]".includes(ch)) re += ch;
    else re += ch.replace(/[.+^${}()|\\]/g, "\\$&");
  }
  try {
    return new RegExp(`^${re}$`, process.platform === "win32" ? "i" : "").test(name);
  } catch {
    return false;
  }
}
function gitignorePatterns(root: string): string[] {
  const out: string[] = [];
  try {
    for (const raw of readFileSync(join(root, ".gitignore"), "utf8").split(/\r?\n/)) {
      const line = raw.trim();
      if (!line || line.startsWith("#") || line.startsWith("!")) continue;
      out.push(line.replace(/^\//, ""));
    }
  } catch {
    /* 没有 .gitignore */
  }
  return out;
}
function ignored(rel: string, patterns: string[]): boolean {
  if (!patterns.length) return false;
  const base = rel.split("/").pop() ?? rel;
  for (const pat of patterns) {
    const p = pat.replace(/\/+$/, "");
    if (pat.endsWith("/") && (rel === p || rel.startsWith(p + "/"))) return true;
    if (fnmatch(rel, p) || fnmatch(base, p)) return true;
    if (rel.startsWith(p + "/")) return true;
  }
  return false;
}
function walkFiles(root: string, force = false, limit = MAX_FILES): Array<[string, string]> {
  const now = Date.now() / 1000;
  let stamp = "";
  try {
    const st = statSync(root);
    stamp = `${st.mtimeMs}|${st.size}`;
  } catch {
    stamp = "";
  }
  const hit = WALK_CACHE.get(root);
  if (!force && hit && now - hit.at < SCAN_TTL && hit.stamp === stamp && hit.limit === limit) return hit.files;
  const patterns = gitignorePatterns(root);
  const out: Array<[string, string]> = [];
  const visit = (dir: string): void => {
    if (out.length >= limit) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (out.length >= limit) return;
      if (ent.isDirectory()) {
        if (IGNORE_DIRS.has(ent.name) || ent.name.startsWith(".git")
          || ent.name.startsWith(".gm-tmp")) continue;
        visit(join(dir, ent.name));
        continue;
      }
      if (!ent.isFile()) continue;
      const ext = /\.[^.]+$/.exec(ent.name)?.[0].toLowerCase() ?? "";
      if (ext && !CODE_EXT.has(ext)) continue;
      if (!ext && !ALLOW_NO_EXT.has(ent.name)) continue;
      const full = join(dir, ent.name);
      const rel = relative(root, full).split(sep).join("/");
      if (ignored(rel, patterns)) continue;
      out.push([full, rel]);
    }
  };
  visit(root);
  WALK_CACHE.set(root, { at: now, stamp, limit, files: out });
  return out;
}
function scan(root: string, force = false): Array<[string, string, number, number]> {
  const lim = limits();
  if (!lim["enabled"]) return [];
  const maxFiles = intOf(lim["max_files"]);
  const out: Array<[string, string, number, number]> = [];
  for (const [full, rel] of walkFiles(root, force, maxFiles)) {
    if (out.length >= maxFiles) break;
    let st;
    try {
      st = statSync(full);
    } catch {
      continue;
    }
    if (st.size <= 0 || st.size > intOf(lim["max_file_bytes"])) continue;
    out.push([full, rel, st.size, Math.trunc(st.mtimeMs)]);
  }
  out.sort((a, b) => a[2] - b[2]);
  return out;
}
function symbolOf(line: string): string {
  const m = SYMBOL_RE.exec(line || "");
  if (!m) return "";
  return m[1] || m[2] || m[3] || "";
}
function chunkFile(full: string, rel: string): ChunkMeta[] {
  let raw: Buffer;
  try {
    raw = readFileSync(full);
  } catch {
    return [];
  }
  if (raw.subarray(0, 4096).includes(0)) return [];
  const lines = raw.toString("utf8").replace(/\r\n/g, "\n").split("\n");
  const bounds: Array<[number, number]> = [];
  let start = 0;
  for (let i = 0; i < lines.length; i += 1) {
    if (i > start + 8 && SYMBOL_RE.test(lines[i])) {
      bounds.push([start, i]);
      start = i;
    }
  }
  if (start < lines.length) bounds.push([start, lines.length]);
  const out: ChunkMeta[] = [];
  const step = Math.max(1, CHUNK_LINES - CHUNK_OVERLAP);
  for (const [s, e] of bounds) {
    for (let cstart = s; cstart < Math.max(s + 1, e); cstart += step) {
      const cend = Math.min(e, cstart + CHUNK_LINES);
      const text = lines.slice(cstart, cend).join("\n").trim();
      if (!text) continue;
      const symbol = symbolOf(lines[cstart] ?? "");
      out.push({ path: rel, start: cstart + 1, end: cend, text: text.slice(0, CHUNK_MAX_CHARS), symbol });
      if (cend >= e) break;
    }
  }
  return out;
}
function signature(files: Array<[string, string, number, number]>): string {
  const h = createHash("sha1");
  const lim = limits();
  h.update(`${INDEX_VERSION}|${CHUNK_LINES}|${CHUNK_OVERLAP}|${CHUNK_MAX_CHARS}`
    + `|${intOf(lim["max_files"])}|${intOf(lim["max_chunks"])}|${intOf(lim["max_file_bytes"])}`, "utf8");
  for (const item of files) {
    h.update(`${item[1]}|${item[2]}|${item[3]}\n`, "utf8");
  }
  return h.digest("hex");
}
// ---------------------------------------------------------------- 索引持久化
function cachePath(root: string): string {
  const key = createHash("sha1").update(root.toLowerCase(), "utf8").digest("hex").slice(0, 16);
  return join(INDEX_DIR, key + ".json");
}
function loadDisk(root: string): IndexData | null {
  try {
    const fp = cachePath(root);
    if (statSync(fp).size > MAX_CACHE_BYTES) return null;
    const data = JSON.parse(readFileSync(fp, "utf8")) as Dict;
    if (intOf(data["version"]) !== INDEX_VERSION) return null;
    if (!Array.isArray(data["meta"])) return null;
    const emb = Array.isArray(data["emb"]) ? (data["emb"] as number[][]) : undefined;
    return {
      sig: String(data["sig"] ?? ""), meta: data["meta"] as ChunkMeta[],
      files: (data["files"] ?? {}) as Record<string, [number, number]>, indexed: intOf(data["indexed"]),
      ...(emb && emb.length && emb.length <= (data["meta"] as unknown[]).length ? { emb } : {}),
    };
  } catch {
    return null;
  }
}
function saveDisk(root: string, idx: IndexData): void {
  try {
    mkdirSync(INDEX_DIR, { recursive: true });
    const fp = cachePath(root);
    const tmp = `${fp}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify({
      version: INDEX_VERSION, sig: idx.sig, meta: idx.meta, files: idx.files, indexed: idx.indexed,
      ...(idx.emb ? { emb: idx.emb } : {}),
    }), "utf8");
    renameSync(tmp, fp);
  } catch {
    /* 缓存写失败不影响检索 */
  }
}
const EMBED_JOBS = new Set<string>();
function metaText(m: ChunkMeta): string {
  return `${m.path}\n${m.text}`;
}
/** 后台给索引补向量；失败保持 BM25 可用，不抛异常。 */
function scheduleEmbeddings(root: string, idx: IndexData): void {
  if (!modelReady() || EMBED_JOBS.has(root)) return;
  const want = Math.min(idx.meta.length, EMBED_MAX_CHUNKS);
  if (!want || (idx.emb && idx.emb.length >= want)) return;
  EMBED_JOBS.add(root);
  void (async () => {
    try {
      const meta = idx.meta.slice(0, want);
      const out: number[][] = new Array(meta.length);
      for (let i = 0; i < meta.length; i += EMBED_BATCH) {
        const part = meta.slice(i, i + EMBED_BATCH);
        const vecs = await embedTexts(part.map(metaText));
        if (!vecs || vecs.length !== part.length) return; // 模型不可用：保持 BM25
        for (let k = 0; k < vecs.length; k += 1) out[i + k] = vecs[k];
      }
      if (CACHE.get(root) !== idx) return; // 期间已重建，别覆盖新索引
      idx.emb = out;
      saveDisk(root, idx);
    } catch {
      /* 向量是增强项，失败静默 */
    } finally {
      EMBED_JOBS.delete(root);
    }
  })();
}
function build(files: Array<[string, string, number, number]>, sig: string): IndexData {
  const maxChunks = intOf(limits()["max_chunks"]);
  const meta: ChunkMeta[] = [];
  const manifest: Record<string, [number, number]> = {};
  let indexed = 0;
  for (const [full, rel, size, mtime] of files) {
    manifest[rel] = [size, mtime];
    const got = chunkFile(full, rel);
    if (got.length) {
      indexed += 1;
      meta.push(...got);
    }
    if (maxChunks && meta.length >= maxChunks) {
      meta.length = maxChunks;
      break;
    }
  }
  return { sig, meta: meta.slice(0, maxChunks || meta.length), files: manifest, indexed };
}
/** 后台分片构建：每 BUILD_SLICE_MS 让出事件循环一次，避免大仓库卡死服务。 */
async function buildChunked(root: string, files: Array<[string, string, number, number]>, sig: string,
): Promise<IndexData> {
  const maxChunks = intOf(limits()["max_chunks"]);
  const meta: ChunkMeta[] = [];
  const manifest: Record<string, [number, number]> = {};
  const total = files.length;
  let indexed = 0;
  let done = 0;
  let last = Date.now();
  for (const [full, rel, size, mtime] of files) {
    manifest[rel] = [size, mtime];
    const got = chunkFile(full, rel);
    if (got.length) {
      indexed += 1;
      meta.push(...got);
    }
    done += 1;
    if (maxChunks && meta.length >= maxChunks) {
      meta.length = maxChunks;
      break;
    }
    if (Date.now() - last >= BUILD_SLICE_MS) {
      JOBS.set(root, {
        state: "running", files: total, chunks: meta.length, indexed, error: "", done, total,
      });
      await new Promise((r) => setTimeout(r, 0));
      last = Date.now();
    }
  }
  return { sig, meta: meta.slice(0, maxChunks || meta.length), files: manifest, indexed };
}
function getIndex(root: string, force = false): { idx: IndexData; total: number; indexed: number } {
  const files = scan(root, force);
  const sig = signature(files);
  const cached = CACHE.get(root);
  if (!force && cached && cached.sig === sig) {
    return { idx: cached, total: files.length, indexed: cached.indexed };
  }
  const old = force ? null : loadDisk(root);
  const idx = old && old.sig === sig ? old : build(files, sig);
  CACHE.set(root, idx);
  if (idx !== old) saveDisk(root, idx);
  scheduleEmbeddings(root, idx);
  return { idx, total: files.length, indexed: idx.indexed };
}
/** 只读已有内存 / 磁盘索引；签名不符或缺失时返回 null，交给后台重建，绝不在这里同步 build。 */
function cachedIndex(root: string): { idx: IndexData; total: number; indexed: number } | null {
  const files = scan(root);
  const sig = signature(files);
  const cached = CACHE.get(root);
  if (cached && cached.sig === sig) return { idx: cached, total: files.length, indexed: cached.indexed };
  const old = loadDisk(root);
  if (old && old.sig === sig) {
    CACHE.set(root, old);
    scheduleEmbeddings(root, old);
    return { idx: old, total: files.length, indexed: old.indexed };
  }
  return null;
}
// ---------------------------------------------------------------- 状态 / 重建
function status(root: string): JobState | Dict {
  const job = JOBS.get(root);
  if (job && job.state === "running") return { ...job };
  const idx = CACHE.get(root);
  if (idx) {
    return {
      state: "ready", files: Object.keys(idx.files).length, chunks: idx.meta.length, indexed: idx.indexed, error: "",
    };
  }
  if (job && job.state === "error") return { ...job };
  return { state: "idle", files: 0, chunks: 0, indexed: 0, error: "" };
}
function runJob(root: string): void {
  try {
    const { idx, total, indexed } = getIndex(root, true);
    JOBS.set(root, {
      state: "ready", files: total, chunks: idx.meta.length, indexed, error: "", done: total, total,
    });
  } catch (e) {
    JOBS.set(root, {
      state: "error", files: 0, chunks: 0, indexed: 0, error: (e as Error).message, done: 0, total: 0,
    });
  }
}
async function runJobAsync(root: string): Promise<void> {
  try {
    const files = scan(root, true);
    const idx = await buildChunked(root, files, signature(files));
    CACHE.set(root, idx);
    saveDisk(root, idx);
    scheduleEmbeddings(root, idx);
    JOBS.set(root, {
      state: "ready", files: files.length, chunks: idx.meta.length, indexed: idx.indexed,
      error: "", done: files.length, total: files.length,
    });
  } catch (e) {
    JOBS.set(root, {
      state: "error", files: 0, chunks: 0, indexed: 0, error: (e as Error).message, done: 0, total: 0,
    });
  }
}
export function reindex(root: string, background = true): Dict {
  const cur = JOBS.get(root);
  if (cur && cur.state === "running") return { ...cur };
  JOBS.set(root, {
    state: "running", files: 0, chunks: 0, indexed: 0, error: "", done: 0, total: 0,
  });
  if (!background) {
    runJob(root);
    return status(root) as Dict;
  }
  void (async () => {
    await new Promise((r) => setTimeout(r, 0));
    await runJobAsync(root);
  })();
  return status(root) as Dict;
}
export function sandboxRoot(sandbox: unknown): string {
  const raw = cleanSandbox(sandbox);
  const root = realPath(raw);
  let isDir = false;
  try {
    isDir = Boolean(raw) && statSync(root).isDirectory();
  } catch {
    isDir = false;
  }
  if (!isDir) throw new Error(`沙箱目录不存在或未设置：${raw || "（空）"}`);
  return root;
}
export function statusFor(root: string): Dict {
  return status(root) as Dict;
}
export function limitsInfo(): Dict {
  return limits();
}
// ---------------------------------------------------------------- 检索
export interface SearchOptions {
  limit?: unknown;
  path?: unknown;
  pattern?: unknown;
}
/** search_code 的结果过滤：path 限定目录/文件，pattern 按正则匹配路径或正文。 */
export function searchFilter(opts: SearchOptions = {},): (meta: { path?: unknown; text?: unknown }) => boolean {
  const rawPath = String(opts.path ?? "").trim()
    .replace(/\\/g, "/").replace(/^\.?\//, "").replace(/\/+$/, "").toLowerCase();
  let rx: RegExp | null = null;
  const pat = String(opts.pattern ?? "").trim();
  if (pat) {
    try {
      rx = new RegExp(pat);
    } catch {
      rx = new RegExp(pat.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
    }
  }
  if (!rawPath && !rx) return () => true;
  return (meta) => {
    const p = String(meta.path ?? "").replace(/\\/g, "/").toLowerCase();
    if (rawPath && p !== rawPath && !p.startsWith(rawPath + "/")) return false;
    if (rx) {
      if (rx.global || rx.sticky) rx.lastIndex = 0;
      const ok = rx.test(p) || rx.test(String(meta.text ?? ""));
      if (rx.global || rx.sticky) rx.lastIndex = 0;
      if (!ok) return false;
    }
    return true;
  };
}
/** 结构化检索结果（IDE 语义搜索用）：[{path,start,end,symbol,score,keyword,snippet}]。 */
export function searchItems(sandbox: unknown, query: unknown, opts: SearchOptions = {}): Dict {
  const q = String(query ?? "").trim();
  if (!q) return { items: [], error: "请提供 query" };
  let root: string;
  try {
    root = sandboxRoot(sandbox);
  } catch (e) {
    return { items: [], error: `沙箱不可用：${(e as Error).message}` };
  }
  let limit = intOf(opts.limit, 20);
  limit = Math.max(1, Math.min(limit, 50));
  const job = status(root);
  if (job["state"] === "running") {
    return { items: [], building: true, status: job };
  }
  if (!limits()["enabled"]) return { items: [], total: 0, indexed: 0, chunks: 0, fallback: true };
  const got = cachedIndex(root);
  if (!got) {
    reindex(root, true);
    return { items: [], building: true, status: status(root) };
  }
  const { idx, total, indexed } = got;
  if (!idx.meta.length) {
    return { items: [], total, indexed, chunks: 0, fallback: true };
  }
  const bm = bm25Index(idx.meta);
  const sparse = bm25Scores(bm, q);
  const n = idx.meta.length;
  const match = searchFilter(opts);
  const matched = Array.from({ length: n }, (_v, i) => i).filter((i) => match(idx.meta[i]));
  const cand = Math.min(matched.length, Math.max(limit * 10, 60));
  const picked: Dict[] = [];
  const seen = new Map<string, number>();
  const order = matched.sort((a, b) => sparse[b] - sparse[a] || a - b)
    .slice(0, cand);
  for (const i of order) {
    const meta = idx.meta[i];
    if (isSecretPath(meta.path)) continue;
    if ((seen.get(meta.path) ?? 0) >= 2) continue;
    if (!(sparse[i] > 0)) continue;
    seen.set(meta.path, (seen.get(meta.path) ?? 0) + 1);
    const snippet = meta.text.split("\n").slice(0, 12).join("\n");
    picked.push({
      path: meta.path, start: meta.start, end: meta.end, symbol: meta.symbol || "",
      score: Math.round(sparse[i] * 1000) / 1000, keyword: true, snippet,
    });
    if (picked.length >= limit) break;
  }
  return { items: picked, total, indexed, chunks: n, fallback: true };
}
function identifierQuery(q: string): boolean {
  return /^[\sA-Za-z0-9_.$/\\-]+$/.test(q);
}
function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}
/** 语义 + 关键词混合检索（IDE / 主聊天用）；向量不可用时自动回退 BM25。 */
export async function searchItemsAsync(sandbox: unknown, query: unknown, opts: SearchOptions = {},): Promise<Dict> {
  const q = String(query ?? "").trim();
  if (!q) return { items: [], error: "请提供 query" };
  const base = searchItems(sandbox, q, opts);
  if (base["error"] || base["building"] || !base["chunks"]) return base;
  let root: string;
  try {
    root = sandboxRoot(sandbox);
  } catch {
    return base;
  }
  const idx = CACHE.get(root);
  if (!idx) return base;
  const n = idx.meta.length;
  if (!n) return base;
  const total = base["total"];
  const indexed = base["indexed"];
  const qv = idx.emb && idx.emb.length ? await embedQuery(q) : null;
  if (!qv) return { ...base, fallback: true };
  let limit = intOf(opts.limit, 20);
  limit = Math.max(1, Math.min(limit, 50));
  const bm = bm25Index(idx.meta);
  const sparse = bm25Scores(bm, q);
  const emb = idx.emb!;
  const dense = idx.meta.map((_m, i) => (i < emb.length ? cosine(emb[i], qv) : 0));
  const match = searchFilter(opts);
  const matched = Array.from({ length: n }, (_v, i) => i).filter((i) => match(idx.meta[i]));
  const cand = Math.min(matched.length, Math.max(limit * 10, 60));
  const byDense = matched.slice().sort((a, b) => dense[b] - dense[a] || a - b)
    .slice(0, cand);
  const bySparse = matched.slice().sort((a, b) => sparse[b] - sparse[a] || a - b)
    .slice(0, cand);
  // RRF 融合：稠密管概念，BM25 管标识符 / 字面量；纯标识符查询给 BM25 更高权重
  const wSparse = identifierQuery(q) ? 1.6 : 1.0;
  const fused = new Map<number, number>();
  byDense.forEach((i, r) => fused.set(i, (fused.get(i) ?? 0) + 1 / (60 + r + 1)));
  bySparse.forEach((i, r) => fused.set(i, (fused.get(i) ?? 0) + wSparse / (60 + r + 1)));
  const qTokens = new Set(tokens(q));
  const pathHits = new Map<number, number>();
  for (const i of [...fused.keys()]) {
    const path = idx.meta[i].path.toLowerCase();
    let hits = 0;
    for (const t of qTokens) if (t.length >= 2 && path.includes(t)) hits += 1;
    pathHits.set(i, hits);
    if (hits) fused.set(i, (fused.get(i) ?? 0) + 0.02 * Math.min(hits, 3));
    const sym = String(idx.meta[i].symbol || "").toLowerCase();
    if (sym && qTokens.has(sym)) fused.set(i, (fused.get(i) ?? 0) + 0.08);
  }
  const ordered = [...fused.entries()].sort((a, b) => b[1] - a[1] || a[0] - b[0]);
  const picked: Dict[] = [];
  const seen = new Map<string, number>();
  for (const [i] of ordered) {
    const meta = idx.meta[i];
    if (isSecretPath(meta.path)) continue;
    if ((seen.get(meta.path) ?? 0) >= 2) continue;
    if (!(dense[i] >= MIN_SCORE || sparse[i] > 0 || (pathHits.get(i) ?? 0))) continue;
    seen.set(meta.path, (seen.get(meta.path) ?? 0) + 1);
    picked.push({
      path: meta.path, start: meta.start, end: meta.end, symbol: meta.symbol || "", score: round3(dense[i]),
      keyword: sparse[i] > 0, snippet: meta.text.split("\n").slice(0, 12).join("\n"),
    });
    if (picked.length >= limit) break;
  }
  return { items: picked, total, indexed, chunks: n, fallback: false, semantic: true };
}
