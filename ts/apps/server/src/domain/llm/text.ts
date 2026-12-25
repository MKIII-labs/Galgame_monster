/**
 * 正文清理 / 文本工具协议解析 / 上游错误分类：纯函数部分。
 * 只做解析与分类，不发请求、不执行工具。
 */
import { isKnownTool } from "../agent/registry.ts";
import { normalizeCall, parseCalls, type ToolCall } from "../agent/calls.ts";
import { pyDumps } from "./providers.ts";
import {
  DSML_CLOSE, DSML_OPEN, TOOL_FENCE,
} from "../agent/memoryExtractor.ts";
import { isDict } from "@gm/shared/util";
// ---- 正则（逐字对应 Python）----
const CALL_TAG_SRC =
  "<\\s*/?\\s*(?:tool|tool_calls?|tool\\s+calls|tool调用|parameter|invoke|function_calls)(?:\\s[^<>]{0,60})?\\s*/?>";
const PROTO_NAME_RE = /tool|parameter|invoke|function_calls|thinking|antml/i;
const TAG_SRC = "<\\s*(/?)\\s*([A-Za-z][\\w:.\\-\\u4e00-\\u9fff]*)((?:\\s[^<>]*?)?)\\s*(/?)\\s*>";
const ACTION_TAG_RE =
  /<\s*\/?\s*(?:run|read|edit|code|git|plan|agent|web|history|acceptance|finish)\b[^<>]{0,80}?\baction\s*=/i;
const DSML_RE = /(?:｜\s*){0,2}DSML(?:\s*｜){1,2}|\|\s*DSML\s*\||<\s*\/?\s*｜{1,2}\s*DS/i;
const FENCE_BLOCK_RE = /```[\s\S]*?```/g;
const FENCE_SRC = "^[ \\t]*(```|~~~)[ \\t]*([\\p{L}\\p{N}_+-]*)[ \\t]*$";
const FENCE_FLAGS = "gmu";
const FENCED_CALLS_RE = /```(?:json|tool)?\s*(\{[\s\S]*?\"calls\"[\s\S]*?\})\s*```\s*$/i;
const PROTO_PAIR_MAX = 2000;
/** 裸工具调用 JSON 回溯上限：只扫末尾窗口、最多尝试这么多个 '{'，避免长输出 O(n²)。 */
const BARE_CALLS_SCAN_MAX = 200_000;
const BARE_CALLS_TRY_MAX = 64;
function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
/** 正文里是否出现「看起来像工具调用、但运行时不会执行」的写法。 */
export function pseudoCallTagged(text: unknown): boolean {
  const s = String(text ?? "").replace(FENCE_BLOCK_RE, "");
  if (!s) return false;
  return new RegExp(CALL_TAG_SRC, "i").test(s) || ACTION_TAG_RE.test(s)
    || DSML_RE.test(s);
}
/** 删掉伪工具标签（含模型自演的工具结果）；短配对内容一并删掉。 */
export function stripUnknownTags(text: unknown): string {
  const s = String(text ?? "");
  if (!s.includes("<")) return s;
  const out: string[] = [];
  let pos = 0;
  const re = new RegExp(TAG_SRC, "g");
  let m: RegExpExecArray | null;
  while ((m = re.exec(s)) !== null) {
    if (m.index < pos) continue;
    const name = m[2];
    if (!PROTO_NAME_RE.test(name)) continue;
    if ((m[3] ?? "").includes("://")) continue;
    out.push(s.slice(pos, m.index));
    out.push("\n");
    pos = m.index + m[0].length;
    if (m[1] || m[4]) continue;
    const closeRe = new RegExp("<\\s*/\\s*" + escapeRe(name) + "\\s*>", "i");
    const cm = closeRe.exec(s.slice(pos));
    if (cm && cm.index <= PROTO_PAIR_MAX) pos += cm.index + cm[0].length;
  }
  out.push(s.slice(pos));
  return out.join("");
}
interface FenceSpan {
  start: number;
  bodyStart: number;
  bodyEnd: number;
  end: number;
  lang: string;
}
function fenceSearch(s: string, pos: number): {
  start: number; end: number; mark: string; lang: string;
} | null {
  const re = new RegExp(FENCE_SRC, FENCE_FLAGS);
  re.lastIndex = pos;
  const m = re.exec(s);
  if (!m) return null;
  return { start: m.index, end: m.index + m[0].length, mark: m[1], lang: m[2] ?? "" };
}
/** 切出代码围栏（未闭合的围栏延伸到文本末尾）。 */
export function fenceSpans(s: string): FenceSpan[] {
  const spans: FenceSpan[] = [];
  let pos = 0;
  for (;;) {
    const m = fenceSearch(s, pos);
    if (!m) break;
    let close = fenceSearch(s, m.end);
    while (close && close.mark !== m.mark) close = fenceSearch(s, close.end);
    if (close) {
      spans.push({
        start: m.start, bodyStart: m.end, bodyEnd: close.start, end: close.end, lang: m.lang.toLowerCase(),
      });
      pos = close.end;
    } else {
      spans.push({
        start: m.start, bodyStart: m.end, bodyEnd: s.length, end: s.length, lang: m.lang.toLowerCase(),
      });
      break;
    }
  }
  return spans;
}
/** 从 start 处的 { 或 [ 做括号配平，返回闭合符号之后的位置；失败返回 -1。 */
function jsonEnd(s: string, start: number): number {
  if (start >= s.length || !"[{".includes(s[start])) return -1;
  const stack: string[] = [];
  let inStr = false;
  let esc = false;
  for (let i = start; i < s.length; i++) {
    const ch = s[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === "{" || ch === "[") stack.push(ch === "{" ? "}" : "]");
    else if (ch === "}" || ch === "]") {
      if (!stack.length || stack[stack.length - 1] !== ch) return -1;
      stack.pop();
      if (!stack.length) return i + 1;
    }
  }
  return -1;
}
function callsOf(s: string, start: number): [ToolCall[] | null, number] {
  const end = jsonEnd(s, start);
  if (end < 0) return [null, -1];
  const calls = parseCalls(s.slice(start, end));
  return [calls.length ? calls : null, end];
}
function allKnown(calls: ToolCall[] | null): boolean {
  return Boolean(calls && calls.length) && (calls as ToolCall[]).every((c) => isKnownTool(c.tool));
}
interface Picked {
  start: number;
  end: number;
  calls: ToolCall[] | null;
}
// ---- DeepSeek DSML（invoke / parameter 形式）----
// 新版写法：
//   <｜｜DSML｜｜ invoke name="list_dir">
//   <｜｜DSML｜｜ parameter name="path" string="true">.</｜｜DSML｜｜ parameter>
//   </｜｜DSML｜｜ invoke>
// 旧版 `<｜｜DSML｜｜ calls>{JSON}</｜｜DSML｜｜>` 仍由 JSON 分支处理。
const DSML_BLOCK_SRC = "<\uff5c\uff5cDSML\uff5c\uff5c\\s*calls>([\\s\\S]*?)"
  + "(?:</\uff5c\uff5cDSML\uff5c\uff5c\\s*calls>|$)";
const DSML_INVOKE_SRC = "<\uff5c\uff5cDSML\uff5c\uff5c\\s*invoke\\s+name=\"([^\"]+)\"[^>]*>"
  + "([\\s\\S]*?)</\uff5c\uff5cDSML\uff5c\uff5c\\s*invoke>";
const DSML_PARAM_SRC = "<\uff5c\uff5cDSML\uff5c\uff5c\\s*parameter\\s+name=\"([^\"]+)\"([^>]*)>"
  + "([\\s\\S]*?)</\uff5c\uff5cDSML\uff5c\uff5c\\s*parameter>";
const DSML_TAG_RE = /<\/?\uff5c\uff5cDSML\uff5c\uff5c[^>]*>/g;
/** DSML parameter 的值：string="true" 原样取文本，其余先按 JSON 解析。 */
function dsmlValue(attrs: string, raw: string): unknown {
  if (/string\s*=\s*"true"/i.test(attrs)) return raw;
  const t = raw.trim();
  if (!t) return "";
  try {
    return JSON.parse(t);
  } catch {
    return raw;
  }
}
/** 从 DSML 正文（一串 invoke）里还原调用；未知工具由调用方丢弃。 */
function dsmlCalls(body: string): ToolCall[] {
  const out: ToolCall[] = [];
  const inv = new RegExp(DSML_INVOKE_SRC, "g");
  let m: RegExpExecArray | null;
  while ((m = inv.exec(body)) !== null) {
    const args: Record<string, unknown> = {};
    const pr = new RegExp(DSML_PARAM_SRC, "g");
    let pm: RegExpExecArray | null;
    while ((pm = pr.exec(m[2] ?? "")) !== null) {
      args[pm[1]] = dsmlValue(pm[2] ?? "", pm[3] ?? "");
    }
    const call = normalizeCall({ tool: m[1], args });
    if (call) out.push(call);
  }
  return out;
}
/** 摘掉正文里的工具调用，返回 [正文, 合并后的调用 JSON]。 */
export function extractTextCalls(text: unknown): [string, string] {
  const s = String(text ?? "");
  if (!s) return [s, ""];
  const spans = fenceSpans(s);
  const inFence = new Uint8Array(s.length);
  for (const sp of spans) {
    for (let i = sp.start; i < Math.min(sp.end, s.length); i++) inFence[i] = 1;
  }
  const picked: Picked[] = [];
  // ① 代码围栏里的调用
  for (const sp of spans) {
    if (!["", "tool", "json"].includes(sp.lang)) continue;
    const cand = s.slice(sp.bodyStart, sp.bodyEnd).trim();
    if (!cand || !"[{".includes(cand[0])) continue;
    const calls = parseCalls(cand);
    if (calls.length && allKnown(calls)) picked.push({ start: sp.start, end: sp.end, calls });
  }
  // ①.b DeepSeek DSML（invoke / parameter）：整块从正文摘掉；
  // 工具名都认识时作为可执行调用，否则只清理标记（由上层提醒模型改用原生调用）。
  const dsmlSpans: Array<[number, number]> = [];
  const dblock = new RegExp(DSML_BLOCK_SRC, "g");
  let dm: RegExpExecArray | null;
  while ((dm = dblock.exec(s)) !== null) {
    const body = dm[1] ?? "";
    const endPos = dm.index + dm[0].length;
    dsmlSpans.push([dm.index, endPos]);
    const calls = dsmlCalls(body);
    if (allKnown(calls)) picked.push({ start: dm.index, end: endPos, calls });
    else if (/<\/\uff5c\uff5cDSML\uff5c\uff5c\s*calls>/.test(dm[0])) {
      picked.push({ start: dm.index, end: endPos, calls: null });
    }
  }
  // 没有 <｜｜DSML｜｜ calls> 包裹的裸 invoke 序列
  const dinvoke = new RegExp(DSML_INVOKE_SRC, "g");
  let im: RegExpExecArray | null;
  while ((im = dinvoke.exec(s)) !== null) {
    const at = im.index;
    if (inFence[at]) continue;
    if (dsmlSpans.some(([a, b]) => at >= a && at < b)) continue;
    const endPos = at + im[0].length;
    const calls = dsmlCalls(im[0]);
    picked.push({ start: at, end: endPos, calls: allKnown(calls) ? calls : null });
  }
  // ② 标签块
  const tagRe = new RegExp(CALL_TAG_SRC, "gi");
  let tm: RegExpExecArray | null;
  while ((tm = tagRe.exec(s)) !== null) {
    let p = tm.index + tm[0].length;
    for (;;) {
      while (p < s.length && /\s/.test(s[p])) p++;
      const nxt = new RegExp(CALL_TAG_SRC, "i").exec(s.slice(p));
      if (!nxt || nxt.index !== 0) break;
      p += nxt[0].length;
    }
    let calls: ToolCall[] | null = null;
    let end = -1;
    if (p < s.length && "[{".includes(s[p])) [calls, end] = callsOf(s, p);
    if (calls) picked.push({ start: tm.index, end, calls });
    else if (end > 0) picked.push({ start: tm.index, end, calls: null });
    else picked.push({ start: tm.index, end: tm.index + tm[0].length, calls: null });
  }
  // ③ 行首裸 JSON（工具名必须真实存在）
  const bareRe = /^[ \t]*([\{\[])/gm;
  let bm: RegExpExecArray | null;
  while ((bm = bareRe.exec(s)) !== null) {
    const p = bm.index + bm[0].length - 1;
    if (inFence[p]) continue;
    const [calls, end] = callsOf(s, p);
    if (!calls || !allKnown(calls)) continue;
    picked.push({ start: p, end, calls });
  }
  if (!picked.length) return [s, ""];
  picked.sort((a, b) => (a.start - b.start) || ((b.end || 0) - (a.end || 0)));
  const out: string[] = [];
  let pos = 0;
  const merged: ToolCall[] = [];
  for (const it of picked) {
    if (it.start < pos) continue;
    out.push(s.slice(pos, it.start));
    if (!it.calls) {
      pos = it.end;
      continue;
    }
    merged.push(...it.calls);
    pos = it.end;
    for (;;) {
      let q = pos;
      while (q < s.length && /\s/.test(s[q])) q++;
      if (!s.startsWith("</", q)) break;
      const t = new RegExp(CALL_TAG_SRC, "i").exec(s.slice(q));
      if (!t || t.index !== 0) break;
      pos = q + t[0].length;
    }
  }
  out.push(s.slice(pos));
  const cleaned = out.join("");
  if (cleaned === s) return [s, ""];
  const block = merged.length ? pyDumps({ calls: merged }) : "";
  return [cleaned, block];
}
/** 把正文里的工具调用摘出来，返回 [正文, 控制块]。 */
export function extractBareCalls(text: unknown): [string, string] {
  const s0 = String(text ?? "");
  let [cleaned, block] = extractTextCalls(s0);
  cleaned = stripUnknownTags(cleaned);
  if (block) return [cleaned.trim(), block];
  let s = cleaned;
  const m = FENCED_CALLS_RE.exec(s);
  if (m) {
    block = m[1];
    const calls = parseCalls(block);
    if (calls.length && allKnown(calls)) return [s.slice(0, m.index).replace(/\s+$/, ""), block];
  }
  // 只回溯尾部一段窗口并限制尝试次数：模型输出很长时逐 '{' 做 JSON.parse 是 O(n²)，
  // 会卡住整个事件循环；真正的裸调用 JSON 都在正文末尾附近。
  const scanStart = Math.max(0, s.length - BARE_CALLS_SCAN_MAX);
  let tries = 0;
  for (let i = s.length - 1; i >= scanStart && tries < BARE_CALLS_TRY_MAX; i--) {
    if (s[i] !== "{") continue;
    tries += 1;
    const cand = s.slice(i).trim();
    let obj: unknown;
    try {
      obj = JSON.parse(cand);
    } catch {
      continue;
    }
    if (isDict(obj) && Array.isArray(obj["calls"])) {
      const calls = parseCalls(cand);
      if (calls.length && allKnown(calls)) return [s.slice(0, i).replace(/\s+$/, ""), cand];
    }
  }
  return [s, ""];
}
/** 兜底清理：去掉不该给用户看的控制标记。 */
export function stripControlMarkers(text: unknown): string {
  let s = String(text ?? "");
  for (const mark of [DSML_OPEN, DSML_CLOSE, TOOL_FENCE]) {
    if (mark) s = s.split(mark).join("");
  }
  // 新版 DSML 的 invoke / parameter 标签（含半截未闭合的）
  s = s.replace(DSML_TAG_RE, "");
  return stripUnknownTags(s);
}
// ---- 上游错误分类 ----
const CONTEXT_OVERFLOW_HINTS = ["context length", "context_length", "maximum context",
  "too many tokens", "exceeds the maximum", "context window"];
const BILLING_HINTS = ["insufficient balance", "insufficient_quota", "quota exceeded",
  "exceeded your current quota", "payment required", "billing", "余额不足", "欠费", "额度不足", "账户余额", "请充值"];
const RATE_HINTS = ["rate limit", "rate_limit", "too many requests", "overloaded",
  "overloaded_error", "限流", "请求过于频繁", "并发"];
const hasAny = (text: unknown, hints: string[]): boolean => {
  const t = String(text ?? "").toLowerCase();
  return hints.some((k) => t.includes(k));
};
export function looksLikeContextOverflow(text: unknown): boolean {
  return hasAny(text, CONTEXT_OVERFLOW_HINTS);
}
export function looksLikeBilling(text: unknown): boolean {
  return hasAny(text, BILLING_HINTS);
}
export function looksLikeRateLimit(text: unknown): boolean {
  return hasAny(text, RATE_HINTS);
}
/** 把上游错误压成一行。 */
export function shortError(text: unknown, n = 200): string {
  const t = String(text ?? "").split(/\s+/).filter(Boolean).join(" ");
  return t.slice(0, n) + (t.length > n ? "…" : "");
}
/** Python repr 的近似（只用于错误体是对象时的兜底文案）。 */
function pyRepr(v: unknown): string {
  if (v === null || v === undefined) return "None";
  if (v === true) return "True";
  if (v === false) return "False";
  if (typeof v === "number") return String(v);
  if (typeof v === "string") {
    const esc = v.replace(/\\/g, "\\\\").replace(/\n/g, "\\n").replace(/\r/g, "\\r").replace(/\t/g, "\\t");
    if (esc.includes("'") && !esc.includes('"')) return '"' + esc + '"';
    return "'" + esc.replace(/'/g, "\\'") + "'";
  }
  if (Array.isArray(v)) return "[" + v.map(pyRepr).join(", ") + "]";
  if (isDict(v)) {
    return "{" + Object.entries(v).map(([k, val]) => pyRepr(k) + ": " + pyRepr(val)).join(", ") + "}";
  }
  return String(v);
}
export function errorMessage(err: unknown): string {
  if (isDict(err)) {
    const inner = err["message"] || err["code"];
    if (!inner) return pyRepr(err);
    return typeof inner === "object" ? pyRepr(inner) : String(inner);
  }
  return String(err ?? "");
}
/** 错误体优先取 JSON 里的 message，取不到再用原文。 */
export function detailMessage(text: unknown): string {
  const raw = String(text ?? "").trim();
  try {
    const obj = JSON.parse(raw);
    if (isDict(obj)) return errorMessage(obj["error"] ?? obj);
  } catch {
    /* fallthrough */
  }
  return raw;
}
/** 解析 Retry-After（秒数；HTTP 日期按当前时间换算）。 */
export function parseRetryAfter(raw: unknown): number {
  const txt = String(raw ?? "").trim();
  if (!txt) return 0;
  const n = Number.parseFloat(txt);
  if (Number.isFinite(n)) return Math.max(0, Math.trunc(n));
  const t = Date.parse(txt);
  if (Number.isFinite(t)) return Math.max(0, Math.trunc((t - Date.now()) / 1000));
  return 0;
}
/** HTTP 非 2xx → [state, 用户能看懂的一句话]。 */
export function httpFailure(status: number, detailRaw: unknown): [string, string] {
  const detail = shortError(detailMessage(detailRaw));
  const tail = detail.trim() ? `：${detail}` : `：${shortError(detailRaw)}`;
  if (status === 401 || status === 403) {
    return ["auth", `🔑 API 密钥无效或无权限（HTTP ${status}）${tail}。请检查「设置 → 模型接入」里的密钥`];
  }
  if (status === 429) return ["rate_limit", `🚦 请求过于频繁被限流（HTTP 429）${tail}，稍后自动重试`];
  if (status >= 500) return ["server", `🔥 服务商服务端故障（HTTP ${status}），不是本地问题${tail}`];
  if (status === 404) return ["not_found", `🔗 接口地址不存在（HTTP 404），请检查 API 地址${tail}`];
  if (status === 400) return ["bad_request", `⚠️ 请求被上游拒绝（HTTP 400）${tail}`];
  return ["http", `上游返回 HTTP ${status}${tail}`];
}
