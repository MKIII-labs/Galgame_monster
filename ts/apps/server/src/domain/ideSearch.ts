/**
 * IDE 沙箱搜索（P3）：include / exclude / 大小写 / 正则 / 单文件范围 + 进度回调节流。
 *
 * - 先列出待扫描文件（应用 include/exclude、密钥过滤），再逐个读取，进度 = 已扫描 / 总数；
 * - 每个文件内按行匹配，最多保留 maxHits 条（默认 2000），供前端边搜边显示；
 * - hooks.onProgress 里可以 await（SSE 路由用它把数据刷出去并检查取消标记）。
 */
import { statSync } from "node:fs";
import { basename, join } from "node:path";
import { isSecretPath } from "./agent/approval.ts";
import { globToRegex } from "./agent/files.ts";
import { looksBinary, pySplitLines, readTextFile } from "./agent/io.ts";
import { loadEffectiveRules, matchRules } from "./agent/rules.ts";
import { relPath, resolvePath, walk } from "./agent/sandbox.ts";
type Dict = Record<string, unknown>;
export interface SearchHit {
  path: string;
  line: number;
  text: string;
}
export interface SearchOptions {
  query: string;
  regex?: boolean;
  caseSensitive?: boolean;
  include?: string;
  exclude?: string;
  path?: string;
  maxHits?: number;
  maxBytes?: number;
}
export interface SearchProgress {
  type: "progress";
  scanned: number;
  total: number;
  hits: number;
  matchedFiles: number;
}
export interface SearchHooks {
  onProgress?: (p: SearchProgress) => void | Promise<void>;
  shouldStop?: () => boolean;
}
export interface SearchResult {
  hits: SearchHit[];
  total: number;
  matchedFiles: string[];
  scanned: number;
  totalFiles: number;
  truncated: boolean;
  skipped: number;
}
const DEFAULT_MAX_HITS = 2000;
const DEFAULT_MAX_BYTES = 2 * 1024 * 1024;
/** 多个 glob 用空格 / 逗号 / 分号分隔。 */
export function splitGlobs(raw: unknown): RegExp[] {
  const text = String(raw ?? "").trim();
  if (!text) return [];
  return text.split(/[\s,;]+/).filter(Boolean).map((p) => globToRegex(p));
}
function matchesAny(rxs: RegExp[], rel: string, name: string): boolean {
  return rxs.some((rx) => rx.test(rel) || rx.test(name));
}
/** 编译查找表达式；非法正则在调用方转成 400 / 明确错误。 */
export function compileSearchRegex(query: string, regex: boolean, caseSensitive: boolean): RegExp {
  const src = regex ? query : query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(src, caseSensitive ? "g" : "gi");
}
interface Candidate {
  full: string;
  rel: string;
  name: string;
}
function collectCandidates(root: unknown, opts: SearchOptions): { list: Candidate[]; rulesAllowed: (rel: string) => boolean } {
  const include = splitGlobs(opts.include);
  const exclude = splitGlobs(opts.exclude);
  const [rules, rerr] = loadEffectiveRules(root);
  const rulesAllowed = (rel: string): boolean => {
    if (!isSecretPath(rel)) return true;
    return rerr === "" && matchRules(rules, [rel])[0] === "allow";
  };
  const list: Candidate[] = [];
  const pushDir = (entry: { dir: string; files: string[] }): void => {
    for (const fn of entry.files) {
      const full = join(entry.dir, fn);
      const rel = relPath(root, full);
      if (!rulesAllowed(rel)) continue;
      if (include.length && !matchesAny(include, rel, fn)) continue;
      if (exclude.length && matchesAny(exclude, rel, fn)) continue;
      list.push({ full, rel, name: fn });
    }
  };
  const rawPath = String(opts.path ?? "").trim();
  if (rawPath) {
    const target = resolvePath(root, rawPath, false, true);
    const st = statSync(target);
    if (st.isFile()) {
      const rel = relPath(root, target);
      const fn = rel.split("/").pop() ?? basename(target);
      if (rulesAllowed(rel) && !(exclude.length && matchesAny(exclude, rel, fn))) {
        list.push({ full: target, rel, name: fn });
      }
    } else if (st.isDirectory()) {
      for (const entry of walk(target)) pushDir(entry);
    }
  } else {
    for (const entry of walk(root)) pushDir(entry);
  }
  return { list, rulesAllowed };
}
export async function searchInSandbox(root: unknown, optsIn: SearchOptions, hooks: SearchHooks = {},): Promise<SearchResult> {
  const opts = optsIn || ({} as SearchOptions);
  const query = String(opts.query ?? "");
  const rx = compileSearchRegex(query, Boolean(opts.regex), Boolean(opts.caseSensitive));
  const maxHits = Math.max(1, Math.min(Number(opts.maxHits) || DEFAULT_MAX_HITS, 20000));
  const maxBytes = Math.max(1024, Number(opts.maxBytes) || DEFAULT_MAX_BYTES);
  const { list } = collectCandidates(root, opts);
  const hits: SearchHit[] = [];
  const matched = new Set<string>();
  let total = 0;
  let scanned = 0;
  let skipped = 0;
  let truncated = false;
  const emit = async (force = false): Promise<void> => {
    if (!hooks.onProgress) return;
    if (!force && scanned % 20 !== 0 && scanned !== list.length) return;
    await hooks.onProgress({
      type: "progress", scanned, total: list.length, hits: total, matchedFiles: matched.size,
    });
  };
  await emit(true);
  for (const c of list) {
    if (hooks.shouldStop?.()) break;
    scanned += 1;
    let text = "";
    try {
      const size = statSync(c.full).size;
      if (size > maxBytes) {
        skipped += 1;
        await emit();
        continue;
      }
      if (looksBinary(c.full)) {
        skipped += 1;
        await emit();
        continue;
      }
      text = readTextFile(c.full, maxBytes).text;
    } catch {
      skipped += 1;
      await emit();
      continue;
    }
    const lines = pySplitLines(text);
    let fileHit = false;
    for (let i = 0; i < lines.length; i += 1) {
      rx.lastIndex = 0;
      if (!rx.test(lines[i])) continue;
      total += 1;
      fileHit = true;
      if (hits.length < maxHits) {
        hits.push({ path: c.rel, line: i + 1, text: lines[i].trim().slice(0, 200) });
      } else {
        truncated = true;
      }
    }
    if (fileHit) matched.add(c.rel);
    await emit();
  }
  await emit(true);
  return {
    hits, total, matchedFiles: [...matched], scanned, totalFiles: list.length, truncated, skipped,
  };
}
export function searchResultToText(res: SearchResult): string {
  if (!res.hits.length) return "没有匹配";
  return res.hits.map((h) => `${h.path}:${h.line}: ${h.text}`).join("\n");
}
export function searchResultDict(res: SearchResult): Dict {
  return {
    hits: res.hits, total: res.total, files: res.matchedFiles, scanned: res.scanned,
    total_files: res.totalFiles, truncated: res.truncated, skipped: res.skipped,
  };
}
