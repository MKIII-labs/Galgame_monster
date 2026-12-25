/**
 * IDE 全局替换（跨文件）。
 *
 * - dry_run=true（默认）只算方案：每个文件改几处 + 前后对照，不写盘
 * - dry_run=false 才写：写前 snap 快照，写后登记 undo（与 Agent 写操作共用撤销栈）
 * - 只处理 UTF-8 文本：非 UTF-8 / 二进制 / 超大文件一律跳过并计数
 * - 密钥文件按规则过滤（与搜索、读取保持一致）
 * 上限：一次最多 200 个文件 / 2000 处。
 */
import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { atomicWriteBuffer, detectEol, encodeText, normalizeEol } from "./changes/textCodec.ts";
import { decodeDiffBuffer } from "./diffContent.ts";
import { isSecretPath } from "./agent/approval.ts";
import { invalidateTree } from "./agent/fsApi.ts";
import { loadEffectiveRules, matchRules } from "./agent/rules.ts";
import { relPath, walk } from "./agent/sandbox.ts";
import { registerUndo } from "./agent/undoStore.ts";
import type { UndoOp } from "./agent/undoStore.ts";
import { snap } from "./agent/writeTools.ts";
import { splitGlobs } from "./ideSearch.ts";
type Dict = Record<string, unknown>;
export const MAX_FILES = 200;
const MAX_MATCHES = 2000;
export const MAX_BYTES = 2 * 1024 * 1024;
const PREVIEW_PER_FILE = 3;
function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
/** 编译查找表达式；语法错误由调用方转成 400。 */
export function buildFindRegex(query: string, regex: boolean, caseSensitive: boolean): RegExp {
  return new RegExp(regex ? query : escapeRegExp(query), caseSensitive ? "g" : "gi");
}
function preview(text: string, rx: RegExp, replacement: string): Dict[] {
  const out: Dict[] = [];
  const seen = new Set<number>();
  const re = new RegExp(rx.source, rx.flags.includes("g") ? rx.flags : rx.flags + "g");
  for (const m of text.matchAll(re)) {
    const idx = m.index ?? 0;
    const lineNo = text.slice(0, idx).split("\n").length;
    if (seen.has(lineNo)) continue;
    seen.add(lineNo);
    const start = text.lastIndexOf("\n", idx - 1) + 1;
    const endIdx = text.indexOf("\n", idx + m[0].length);
    const end = endIdx < 0 ? text.length : endIdx;
    const before = text.slice(start, end);
    const lineRx = new RegExp(rx.source, rx.flags.includes("i") ? "gi" : "g");
    const after = before.replace(lineRx, () => replacement);
    out.push({
      line: lineNo, before: before.trim().slice(0, 200), after: after.trim().slice(0, 200),
    });
    if (out.length >= PREVIEW_PER_FILE) break;
  }
  return out;
}
function rollback(undoOps: UndoOp[]): void {
  for (const op of [...undoOps].reverse()) {
    if (op.kind !== "restore") continue;
    try {
      if (op.existed) writeFileSync(op.path, op.data ?? Buffer.alloc(0));
      else if (existsSync(op.path)) rmSync(op.path, { force: true });
    } catch {
      /* 回滚失败只能吞掉 */
    }
  }
}
interface ReplaceOptions {
  sid: string;
  sandbox: string;
  query: string;
  regex: boolean;
  caseSensitive: boolean;
  replacement: string;
  glob: string;
  exclude?: string;
  dryRun: boolean;
}
export function replaceInSandbox(opts: ReplaceOptions): Dict {
  const { sid, sandbox } = opts;
  const rx = buildFindRegex(opts.query, opts.regex, opts.caseSensitive);
  const includeRxs = splitGlobs(opts.glob);
  const excludeRxs = splitGlobs(opts.exclude ?? "");
  const [rules, rerr] = loadEffectiveRules(sandbox);
  const hits: Array<{ full: string; rp: string; newText: string; enc: string; n: number; preview: Dict[] }> = [];
  let skipped = 0;
  let total = 0;
  for (const entry of walk(sandbox)) {
    if (hits.length >= MAX_FILES || total >= MAX_MATCHES) break;
    for (const fn of entry.files) {
      if (hits.length >= MAX_FILES || total >= MAX_MATCHES) break;
      const full = join(entry.dir, fn);
      const rp = relPath(sandbox, full);
      if (includeRxs.length && !includeRxs.some((gx) => gx.test(rp) || gx.test(fn))) continue;
      if (excludeRxs.length && excludeRxs.some((gx) => gx.test(rp) || gx.test(fn))) continue;
      // 密钥文件不参与：否则「搜索 + 替换」能把密钥摸出来
      if (isSecretPath(rp) && !(rerr === "" && matchRules(rules, [rp])[0] === "allow")) continue;
      let raw: Buffer;
      try {
        if (statSync(full).size > MAX_BYTES) {
          skipped += 1;
          continue;
        }
        raw = readFileSync(full);
      } catch {
        continue;
      }
      const dec = decodeDiffBuffer(raw);
      if (!dec.ok || dec.binary) {
        skipped += 1;
        continue;
      }
      const text = dec.text;
      const eol = detectEol(text);
      const replacement = normalizeEol(opts.replacement, eol);
      let n = 0;
      const newText = text.replace(rx, () => {
        n += 1;
        return replacement;
      });
      if (!n) continue;
      total += n;
      hits.push({ full, rp, newText, enc: dec.encoding || "utf-8", n, preview: preview(text, rx, opts.replacement) });
    }
  }
  const plan = hits.map((h) => ({ path: h.rp, count: h.n, preview: h.preview }));
  const truncated = hits.length >= MAX_FILES || total >= MAX_MATCHES;
  if (opts.dryRun) {
    return {
      ok: true, dry_run: true, total, files: plan, skipped, truncated,
    };
  }
  const undoOps: UndoOp[] = [];
  const written: Dict[] = [];
  try {
    for (const h of hits) {
      undoOps.push(snap(h.full));
      atomicWriteBuffer(h.full, encodeText(h.newText, h.enc));
      written.push({ path: h.rp, count: h.n });
    }
  } catch (e) {
    rollback(undoOps);
    throw new Error(`写入失败：${(e as Error).message}`);
  }
  invalidateTree(sandbox);
  const token = registerUndo(sid, undoOps, "全局替换", sandbox, { _actor: "ide", _tool: "replace" });
  return {
    ok: true, total, files: written, token, skipped, truncated,
  };
}
