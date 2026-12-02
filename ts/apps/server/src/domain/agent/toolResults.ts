/**
 * 工具结果治理：对齐 app/api/chat.py 的 _dedupe_tool_result / 超长结果截断 /
 * read_tool_result。
 *
 * 句柄 = "r" + 内容 sha1 前 10 位（同样内容重试不换号），只活本次请求。
 */
import { createHash } from "node:crypto";
import * as spill from "./spill.ts";

export const TOOL_RESULT_MAX = 30000;
export const TOOL_RESULT_HEAD = 4000;
export const TOOL_RESULT_TAIL = 1000;
export const TOOL_STORE_MAX = 6;
export const TOOL_READ_CHUNK = 12000;

export type SeenMap = Map<string, [number, string]>;
export interface ToolStore {
  handles: Map<string, { name: string; text: string }>;
}

function sha1(text: string): string {
  return createHash("sha1").update(Buffer.from(text, "utf8")).digest("hex");
}

/** 相同内容的工具结果只回灌一份。 */
export function dedupeToolResult(
  seen: SeenMap,
  seq: number,
  name: string,
  text: string,
): [string, boolean] {
  if (!text || text.length < 200) return [text, false];
  const key = sha1(text);
  const prev = seen.get(key);
  if (prev) {
    return [`（与第 ${prev[0]} 次工具结果（${prev[1]}）完全相同，已省略 ${text.length} 字）`, true];
  }
  seen.set(key, [seq, name]);
  return [text, false];
}

/** 超过内联阈值时保头 + 保尾，并在中间留一个可精读的句柄。 */
export function truncateToolResult(
  store: ToolStore,
  text: string,
  dup: boolean,
  name = "",
  max = TOOL_RESULT_MAX,
  head = TOOL_RESULT_HEAD,
  tail = TOOL_RESULT_TAIL,
): string {
  if (!(max > 0) || text.length <= max) return text;
  let stub = "";
  if (!dup) {
    stub = "r" + sha1(text).slice(0, 10);
    store.handles.set(stub, { name, text });
    while (store.handles.size > TOOL_STORE_MAX) {
      const first = store.handles.keys().next().value;
      if (first === undefined) break;
      store.handles.delete(first);
    }
  }
  const tailText = tail > 0 ? text.slice(-tail) : "";
  const mid = Math.max(0, text.length - head - tailText.length);
  const hint = stub
    ? `；需要细节请调用 read_tool_result(handle="${stub}", start=..., end=...) 精读`
    : "";
  return text.slice(0, head)
    + `\n…（中间省略 ${mid} 字，共 ${text.length} 字；开头 ${head} 字与结尾 ${tailText.length} 字已回灌${hint}）\n`
    + tailText;
}

export function newToolStore(): ToolStore {
  return { handles: new Map() };
}

export interface ReadArgs {
  handle?: unknown;
  start?: unknown;
  end?: unknown;
  query?: unknown;
  mode?: unknown;
  ignore_case?: unknown;
  context?: unknown;
  max_hits?: unknown;
}

export interface ReadResult {
  text: string;
  brief: string;
  ok: boolean;
}

/** read_tool_result 的结果文本（不含外层 【工具名】前缀）。 */
export function readToolResult(
  store: ToolStore,
  args: ReadArgs,
  fallback: { name: string; text: string } | null = null,
): ReadResult {
  const handle = String(args.handle ?? "").trim();
  let item: { name: string; text: string } | undefined = store.handles.get(handle) ?? fallback ?? undefined;
  // 落盘句柄（sp_xxx）跨轮有效：本次请求的句柄里找不到时，回落到 data/spills。
  if (!item && spill.valid(handle)) {
    const text = spill.load(handle);
    if (text !== null) {
      const meta = spill.meta(handle);
      item = { name: String(meta?.["tool"] ?? "spill"), text };
    }
  }
  if (!item) {
    return {
      text: `【read_tool_result】句柄 ${handle || "（空）"} 不存在或已失效`
        + "（r1/r2 只在同一次请求内有效；落盘句柄 sp_xxx 跨轮有效）。",
      brief: "句柄不存在",
      ok: false,
    };
  }
  const q = String(args.query ?? "").trim();
  if (q) {
    const total = item.text.length;
    const useRegex = String(args.mode ?? "").toLowerCase() === "regex";
    const ignoreCase = Boolean(args.ignore_case);
    const context = Math.max(0, Math.trunc(Number(args.context ?? 2)) || 2);
    const maxHits = Math.max(1, Math.trunc(Number(args.max_hits ?? 20)) || 20);
    let re: RegExp;
    try {
      re = new RegExp(useRegex ? q : escapeRegExp(q), ignoreCase ? "gi" : "g");
    } catch (e) {
      return { text: `【read_tool_result】${(e as Error).message ?? e}`, brief: "查询失败", ok: true };
    }
    const lines = item.text.split(/\r\n|\n|\r/);
    const offsets: number[] = [];
    let pos = 0;
    for (const line of lines) {
      offsets.push(pos);
      pos += line.length + 1;
    }
    const hits: Array<{ line: number; offset: number; text: string; before: string[]; after: string[] }> = [];
    for (let i = 0; i < lines.length && hits.length < maxHits; i++) {
      re.lastIndex = 0;
      if (!re.test(lines[i])) continue;
      const lo = Math.max(0, i - context);
      const hi = Math.min(lines.length - 1, i + context);
      hits.push({
        line: i + 1,
        offset: offsets[i],
        text: lines[i],
        before: lines.slice(lo, i),
        after: lines.slice(i + 1, hi + 1),
      });
    }
    if (!hits.length) {
      return {
        text: `【read_tool_result】在 ${item.name || "工具结果"} 里没找到 ${JSON.stringify(q)}`
          + `（共 ${total} 字）。换关键词，或改用 start/end 分页读。`,
        brief: "没有命中",
        ok: true,
      };
    }
    const outLines = [
      `【read_tool_result】${item.name || "工具结果"}：${JSON.stringify(q)} 命中 ${hits.length} 处`
        + `（共 ${total} 字，显示前 ${hits.length} 处）；用 start=<偏移> 精读附近`,
    ];
    for (const h of hits) {
      const blk = [`L${h.line} [偏移 ${h.offset}] ${h.text}`];
      for (const x of h.before) blk.push("  ‹ " + x);
      for (const x of h.after) blk.push("  › " + x);
      outLines.push(blk.join("\n"));
    }
    let out = outLines.join("\n\n");
    if (out.length > TOOL_READ_CHUNK) out = out.slice(0, TOOL_READ_CHUNK) + "\n…（命中过多，已截断）";
    return { text: out, brief: `命中 ${hits.length} 处`, ok: true };
  }
  const total = item.text.length;
  let a = Math.trunc(Number(args.start ?? 0)) || 0;
  let b = Math.trunc(Number(args.end ?? 0)) || 0;
  a = Math.max(0, Math.min(a, total));
  if (b <= a) b = a + TOOL_READ_CHUNK;
  b = Math.min(total, b, a + TOOL_READ_CHUNK);
  return {
    text: `【read_tool_result】${item.name || "工具结果"} 第 ${a}–${b} 字 / 共 ${total} 字：\n`
      + item.text.slice(a, b),
    brief: `第 ${a}–${b} 字 / 共 ${total} 字`,
    ok: true,
  };
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
