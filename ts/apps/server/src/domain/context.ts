/**
 * 上下文占用估算
 * _context_parts / calibrate_ratio / session_context。
 *
 * 只实现 /api/state 需要的只读部分；压缩、摘要、微压缩不在本阶段。
 */
import type { Session } from "@gm/shared";
import { createHash } from "node:crypto";
import { refLine, isAudioAtt } from "./attachments.ts";
import {
  contextLimits, effectiveOutputCap, getApiConf, lightChatIsLocal, loadConfig,
} from "./config.ts";
import { compressMarksFor, findSession } from "./sessions.ts";
import { manualBlock, loadProfile } from "./profile.ts";
import { estimateTokens, pyRoundTo } from "./tokens.ts";
import { pyDumps } from "./llm/providers.ts";
import { looksLikeContextOverflow } from "./llm/text.ts";
import { quickChat } from "./llm/quick.ts";
import { roundsForTurn } from "./usage.ts";
import { isDict } from "@gm/shared/util";
import { intOr } from "@gm/shared/util";
type Dict = Record<string, unknown>;
const MSG_OVERHEAD = 4;
const IMAGE_TOKENS = 1600;
export const TOOL_MSG_PREFIX = "工具执行结果如下，请据此继续：";
export const UNTRUSTED_DATA_TAG = "untrusted_data";
function escapeXmlAttr(v: unknown): string {
  return String(v ?? "").replace(/[&<>"']/g, (c) => (
    { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" }[c] ?? c
  ));
}
/** 工具输出里的伪标签转义，避免内容自己闭合不可信数据边界。 */
function escapeUntrustedBody(s: string): string {
  return s.replace(/<\s*\/?\s*untrusted_data\b/gi, (m) => m.replace(/</g, "&lt;"));
}
/**
 * 工具结果统一包装：保留 TOOL_MSG_PREFIX 前缀（既有解析/折叠逻辑依赖它），
 * 在正文外增加 <untrusted_data> 边界与来源 / call_id 属性。
 */
export function formatToolResultMessage(name: unknown, callId: unknown, content: unknown): string {
  const tool = String(name ?? "").trim() || "unknown";
  const cid = String(callId ?? "").trim();
  const attrs = `source="tool" tool="${escapeXmlAttr(tool)}"` + (cid ? ` call_id="${escapeXmlAttr(cid)}"` : "");
  const body = escapeUntrustedBody(String(content ?? ""));
  return `${TOOL_MSG_PREFIX}\n<${UNTRUSTED_DATA_TAG} ${attrs}>\n${body}\n</${UNTRUSTED_DATA_TAG}>`;
}
/** 去掉工具结果消息的外层前缀与 untrusted_data 边界，供折叠摘要 / 统计使用。 */
export function unwrapToolResultContent(content: unknown): string {
  let body = String(content ?? "");
  if (body.startsWith(TOOL_MSG_PREFIX)) body = body.slice(TOOL_MSG_PREFIX.length).replace(/^\s+/, "");
  return body
    .replace(/^<\s*untrusted_data\b[^>]*>\s*/i, "")
    .replace(/\s*<\s*\/\s*untrusted_data\s*>\s*$/i, "")
    .trim();
}
/** 送进摘要的单条消息上限（防止单条超大附件再次撑爆窗口） */
export const COMPRESS_MSG_CHARS = 20000;
/** 连续失败达到上限后熔断一段时间 */
const COMPRESS_BREAKER_FAILS = 3;
const COMPRESS_BREAKER_SECS = 600;
/** 摘要请求自己超长时，按最旧丢一段再试的次数 */
const COMPRESS_PTL_RETRIES = 3;
/** 微压缩：上下文到 60% 预算后，对单条过大的工具结果做轻量摘要 */
const MICROCOMPACT_MIN_TOKENS = 3000;
const MICROCOMPACT_TRIGGER_RATIO = 0.6;
const MICROCOMPACT_KEEP_RECENT = 2;
const MICROCOMPACT_MAX_PER_PASS = 3;
const MICROCOMPACT_INPUT_CHARS = 12000;
const MICROCOMPACT_MAX_CHARS = 1200;
/** 压缩时至少保留的最近原文条数 */
const COMPRESS_KEEP_MIN = 8;
/** 按 token 预算保留时最多回溯多少条 */
const COMPRESS_KEEP_MAX = 60;
/** 保留最近约 25% 窗口的原文 */
export const COMPRESS_KEEP_RATIO = 0.25;
/** 最近几条 assistant 消息保留原文（更早的压成过程摘要） */
export const HISTORY_PROCESS_KEEP_TURNS = 2;
export const HISTORY_PROCESS_DIGEST = 240;
/** 原文保留区的推进粒度（水位线） */
export const HISTORY_REBUILD_STEP = 4;
const QUOTE_MAX_ONE = 4000;
const QUOTE_MAX_TOTAL = 12000;
const QUOTE_MAX_COUNT = 8;
/** Python str(x) 的近似：None → ""（调用方都按「空串」语义使用）。 */
function strOf(v: unknown): string {
  return v == null ? "" : String(v);
}
/** 对齐 Python 的 int()（None / 非法值按 fallback）。 */
/** Python int() 在「None / 空串 / 非整数字符串」上抛错 → 返回 NaN。 */
function strictInt(v: unknown): number {
  if (v === null || v === undefined || v === "") return NaN;
  if (typeof v === "boolean") return v ? 1 : 0;
  if (typeof v === "string" && !/^\s*[+-]?\d+\s*$/.test(v)) return NaN;
  const n = Number(v);
  return Number.isFinite(n) ? Math.trunc(n) : NaN;
}
export function summaryBlock(summary: unknown): string {
  return "以下是本次对话较早内容的摘要（原始消息已压缩）：\n" + strOf(summary);
}
export function quotesBlock(quotes: unknown): string {
  if (!Array.isArray(quotes)) return "";
  const items: Array<{ text: string; label: string }> = [];
  let total = 0;
  for (const q of quotes.slice(0, QUOTE_MAX_COUNT)) {
    let text = strOf(isDict(q) ? q["text"] : q).trim();
    if (!text) continue;
    if (text.length > QUOTE_MAX_ONE) text = text.slice(0, QUOTE_MAX_ONE) + "…（已截断）";
    if (total + text.length > QUOTE_MAX_TOTAL) break;
    total += text.length;
    const label = strOf(isDict(q) ? q["label"] : "").trim().slice(0, 24);
    items.push({ text, label });
  }
  if (!items.length) return "";
  const lines = items.map((q, i) => `${i + 1}. ${q.label ? `[来源：${q.label}] ` : ""}${q.text}`);
  return "【用户引用的原文】\n" + lines.join("\n");
}
/** 一条消息真正发给模型的文本：正文 + 图片描述 + 引用 + 附件正文 + 附件回看行。 */
export function msgText(m: Dict, refsHandle = false): string {
  let text: string = strOf(m["content"]);
  if (Array.isArray(m["content"])) {
    const parts: string[] = [];
    for (const p of m["content"] as unknown[]) {
      if (isDict(p)) {
        if (p["type"] === "text") parts.push(strOf(p["text"]));
        else if (p["type"] === "image_url") parts.push("[图片]");
      } else if (p) {
        parts.push(strOf(p));
      }
    }
    text = parts.join("\n");
  }
  if (m["vision"]) {
    text = text
      ? `${text}\n\n【图片内容】\n${strOf(m["vision"])}`
      : `【用户上传了一张图片】\n${strOf(m["vision"])}`;
  }
  const quotes = quotesBlock(m["quotes"]);
  if (quotes) text = text ? `${text}\n\n${quotes}` : quotes;
  const docs = Array.isArray(m["docs"]) ? (m["docs"] as unknown[]) : null;
  if (docs && docs.length) {
    for (const d of docs) {
      if (!isDict(d)) continue;
      const fn = strOf(d["name"] || "附件");
      if (isAudioAtt(fn, d["mime"])) {
        const note = "（音频文件未转写：请先转成文字，或用语音输入）";
        text = text ? `${text}\n\n【附件：${fn}】${note}` : `【用户上传了附件 ${fn}】${note}`;
        continue;
      }
      const body = strOf(d["text"]);
      if (body) {
        text = text ? `${text}\n\n【附件：${fn}】\n${body}` : `【用户上传了附件 ${fn}】\n${body}`;
      } else if (d["error"]) {
        const note = `（未能读取：${strOf(d["error"])}）`;
        text = text ? `${text}\n\n【附件：${fn}】${note}` : `【用户上传了附件 ${fn}】${note}`;
      }
    }
  } else if (m["doc_text"]) {
    const doc = isDict(m["doc"]) ? m["doc"] : {};
    const fn = strOf(doc["name"] || "附件");
    if (isAudioAtt(fn, doc["mime"])) {
      const note = "（音频文件未转写：请先转成文字，或用语音输入）";
      text = text ? `${text}\n\n【附件：${fn}】${note}` : `【用户上传了附件 ${fn}】${note}`;
    } else {
      text = text
        ? `${text}\n\n【附件：${fn}】\n${strOf(m["doc_text"])}`
        : `【用户上传了附件 ${fn}】\n${strOf(m["doc_text"])}`;
    }
  }
  for (const r of (m["refs"] as unknown[]) ?? []) {
    if (!isDict(r)) continue;
    const page = r["page"] ? ` 第 ${intOr(r["page"])} 页` : "";
    let head: string;
    if (r["start"]) {
      const sym = r["symbol"] ? ` · ${strOf(r["symbol"])}` : "";
      head = `【引用代码：${strOf(r["path"])}:${strOf(r["start"])}-${strOf(r["end"])}${sym}】`;
    } else {
      head = `【引用文件：${strOf(r["path"])}${page}】`;
    }
    if (refsHandle || r["slim"]) {
      const line = head + "（正文未内联；需要时用 read_file 按上面的路径与行号取回）";
      text = text ? `${text}\n\n${line}` : line;
      continue;
    }
    const body = strOf(r["text"] || `（未能读取：${strOf(r["warn"] || "未知原因")}）`);
    text = text ? `${text}\n\n${head}\n${body}` : `${head}\n${body}`;
  }
  const line = refLine(m);
  if (line) text = text ? `${text}\n${line}` : line;
  return text;
}
function msgTokens(m: Dict, refsHandle = false): number {
  let n = MSG_OVERHEAD + estimateTokens(msgText(m, refsHandle));
  const content = m["content"];
  if (Array.isArray(content)) n += IMAGE_TOKENS * content.filter((p) => isDict(p) && p["type"] === "image_url").length;
  return n;
}
function contextTextTokens(systemPrompt: string, summary: string, msgs: Dict[], refsHandleFrom: number | null = null,
): number {
  let n = 0;
  if (systemPrompt) n += MSG_OVERHEAD + estimateTokens(systemPrompt);
  if (summary) n += MSG_OVERHEAD + estimateTokens(summaryBlock(summary));
  msgs.forEach((m, i) => {
    n += msgTokens(m, refsHandleFrom !== null && i < refsHandleFrom);
  });
  return n;
}
function contextParts(systemPrompt: string, summary: string, msgs: Dict[], refsHandleFrom: number | null = null,): Dict {
  const parts: Dict = { system: 0, summary: 0, dialog: 0, attachment: 0, image: 0 };
  if (systemPrompt) parts["system"] = MSG_OVERHEAD + estimateTokens(systemPrompt);
  if (summary) parts["summary"] = MSG_OVERHEAD + estimateTokens(summaryBlock(summary));
  msgs.forEach((m, i) => {
    const handle = refsHandleFrom !== null && i < refsHandleFrom;
    const raw = m["content"] ?? "";
    let base: number;
    let extra: number;
    if (Array.isArray(raw)) {
      base = estimateTokens(msgText(m, handle));
      extra = 0;
    } else {
      base = estimateTokens(raw);
      extra = estimateTokens(msgText(m, handle)) - base;
    }
    parts["dialog"] = (parts["dialog"] as number) + MSG_OVERHEAD + base;
    if (extra > 0) parts["attachment"] = (parts["attachment"] as number) + extra;
  });
  return parts;
}
/** 省费模式下历史引用只留句柄（token_profile != quality）。 */
function refsHandleOn(cfg: Dict = loadConfig()): boolean {
  return String(cfg["token_profile"] ?? "balanced").toLowerCase() !== "quality";
}
/** 最后一条「真正的用户消息」的下标：它保留引用正文，更早的用句柄。 */
function refsInlineFrom(msgs: Dict[]): number | null {
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i];
    if (!isDict(m) || m["role"] !== "user") continue;
    if (strOf(m["content"]).startsWith(TOOL_MSG_PREFIX)) continue;
    return i;
  }
  return null;
}
export function calibrateRatio(sess: Dict, systemPrompt = ""): number {
  const msgs = (sess["messages"] as Dict[]) ?? [];
  const cut = intOr(sess["summary_upto"]);
  const refsHandle = refsHandleOn();
  let window = 0;
  try {
    window = contextLimits().limit;
  } catch {
    window = 0;
  }
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i];
    if (!isDict(m) || m["role"] !== "assistant") continue;
    const u = isDict(m["usage"]) ? m["usage"] : {};
    let promptTokens: unknown = u["last_prompt"];
    if (!promptTokens) {
      promptTokens = u["prompt"];
      if (window > 0 && intOr(promptTokens) > window * 1.2) continue;
    }
    if (!promptTokens || cut >= i || intOr(m["ctx_cut"], 0) !== cut) continue;
    const slice = msgs.slice(cut, i);
    const rf = refsHandle ? refsInlineFrom(slice) : null;
    const est = contextTextTokens(systemPrompt, strOf(sess["summary"]), slice, rf);
    if (est > 0) {
      const ratio = intOr(promptTokens) / est;
      if (ratio >= 0.2 && ratio <= 5) return ratio;
    }
  }
  return 1;
}
interface SessionContext {
  used: number;
  limit: number;
  reserve: number;
  remain: number;
  pct: number;
  ratio: number;
  compressed: boolean;
  unlimited: boolean;
  compress_marks: Dict[];
  parts: Dict;
}
export function sessionContext(sess: Dict, systemPrompt = "", extraTokens = 0, toolsExtra = 0,): SessionContext {
  const { limit, reserve } = contextLimits();
  const cut = intOr(sess["summary_upto"]);
  const summary = strOf(sess["summary"]);
  const msgs = ((sess["messages"] as Dict[]) ?? []).slice(cut);
  const rf = refsHandleOn() ? refsInlineFrom(msgs) : null;
  const est = contextTextTokens(systemPrompt, summary, msgs, rf);
  const ratio = calibrateRatio(sess, systemPrompt);
  const used = Math.trunc(est * ratio) + intOr(extraTokens) + intOr(toolsExtra);
  const remain = limit ? Math.max(0, limit - used) : 0;
  const pct = limit ? pyRoundTo((used * 100.0) / limit, 1) : 0.0;
  const parts = contextParts(systemPrompt, summary, msgs, rf);
  for (const k of Object.keys(parts)) parts[k] = Math.trunc((parts[k] as number) * ratio);
  parts["image"] = intOr(extraTokens);
  parts["tools"] = intOr(toolsExtra);
  return {
    used, limit, reserve, remain, pct, ratio: pyRoundTo(ratio, 3), compressed: Boolean(summary), unlimited: limit <= 0,
    compress_marks: compressMarksFor(sess), parts,
  };
}
/** 当前会话拼成的系统提示：/api/state 的 context 字段。
 *  大会话的 token 估算要扫全部消息（几十 MB），按内容签名缓存结果：
 *  签名用 sha1 覆盖影响估算的全部输入（实测 31 MB 约 5 ms），内容/摘要/配置不变就复用。 */
const CTX_CACHE = new Map<string, { sig: string; val: SessionContext }>();
function contextSignature(sess: Dict, profileBlock: string): string {
  const h = createHash("sha1");
  const msgs = Array.isArray(sess["messages"]) ? (sess["messages"] as Dict[]) : [];
  h.update(String(sess["summary_upto"] ?? ""));
  h.update("\u0000");
  h.update(String(sess["summary"] ?? ""));
  h.update("\u0000");
  h.update(profileBlock);
  try { h.update("\u0000" + JSON.stringify(contextLimits()) + "|" + String(refsHandleOn())); } catch { /* 忽略 */ }
  try { h.update("\u0000" + JSON.stringify(sess["compress_marks"] ?? [])); } catch { /* 忽略 */ }
  for (const m of msgs) {
    if (!isDict(m)) { h.update("\u0001"); continue; }
    const c = m["content"];
    h.update("\u0001" + String(m["role"] ?? ""));
    if (typeof c === "string") h.update(c);
    else if (c != null) { try { h.update(JSON.stringify(c)); } catch { /* 忽略 */ } }
    if (m["vision"]) h.update(String(m["vision"]));
    for (const k of ["quotes", "docs", "images", "usage"]) {
      if (m[k] != null) { try { h.update(JSON.stringify(m[k])); } catch { /* 忽略 */ } }
    }
    if (m["done_at"] != null) h.update(String(m["done_at"]));
  }
  return h.digest("hex");
}
export function currentContext(data: { current: string; sessions: Session[] },): SessionContext | null {
  const cur = findSession(data, (data && data.current) || "");
  if (!cur) return null;
  const sess = cur as Dict;
  const profileBlock = manualBlock(loadProfile());
  const sid = String(sess["id"] ?? "");
  const sig = contextSignature(sess, profileBlock);
  const hit = CTX_CACHE.get(sid);
  if (hit && hit.sig === sig) {
    return { ...hit.val, parts: { ...(hit.val.parts as Dict) } };
  }
  const val = sessionContext(sess, profileBlock);
  CTX_CACHE.set(sid, { sig, val });
  if (CTX_CACHE.size > 16) {
    const k = CTX_CACHE.keys().next().value;
    if (k !== undefined) CTX_CACHE.delete(k);
  }
  return { ...val, parts: { ...(val.parts as Dict) } };
}
export const FOLDED_MARK = "（较早的工具结果已折叠）";
const TOOL_HEAD_RE = /^【([^】]{1,40})】/;
const TARGET_PREFIXES = ["文件：", "命令：", "目录：", "URL:", "路径：", "工作目录："];
/** 消息列表的 token 估算（对齐 estimate_messages_tokens）。 */
export function estimateMessagesTokens(messages: Dict[]): number {
  return (messages ?? []).reduce((n, m) => n + msgTokens(m), 0);
}
/** 折叠旧工具结果时的摘要：工具名 + 目标 + 首尾 + 关键行。 */
export function foldSummary(text: unknown, foldChars = 240): string {
  const raw = String(text ?? "");
  const body = unwrapToolResultContent(raw);
  const m = TOOL_HEAD_RE.exec(body);
  const name = m ? m[1] : "工具";
  const lines = body.split(/\r\n|\n|\r/).map((ln) => ln.trim()).filter(Boolean);
  let out: string;
  if (name === "web_search") {
    const srcs = lines.filter((ln) => /^\[\d+\]\s/.test(ln)).slice(0, 8);
    out = `【web_search】已折叠，共 ${raw.length} 字；保留来源：${srcs.join("；") || "无"}`;
  } else {
    const target = lines.slice(0, 8).find((ln) => TARGET_PREFIXES.some((p) => ln.startsWith(p)))?.slice(0, 80) ?? "";
    const keys = lines.filter((ln) => ["错误", "失败", "退出码", "Error", "error"].some((k) => ln.includes(k)))
      .slice(0, 2);
    const head = lines.slice(0, 2).join(" ").slice(0, 100);
    const tail = lines.slice(-2).join(" ").slice(0, 100);
    const parts = [`【${name}】已折叠，共 ${raw.length} 字`];
    if (target) parts.push(target);
    if (head && head !== target) parts.push("开头：" + head);
    if (keys.length) parts.push("关键：" + keys.map((x) => x.slice(0, 70)).join("；"));
    if (tail && tail !== head) parts.push("结尾：" + tail);
    out = parts.join("；");
  }
  const cap = Math.trunc(Number(foldChars) || 0) || 240;
  return out.slice(0, Math.max(80, cap));
}
/**
 * 把较早的工具结果折成占位，直到回到预算内：对齐 context.trim_tool_results。
 * 返回被折叠的条数；stats.cursor 记录折叠点之后的下标。
 */
export function trimToolResults(messages: Dict[], budgetTokens: number, keepRecent = 2, foldChars = 240,
  targetTokens: number | null = null, startIndex = 0, stats: { cursor?: number } | null = null,): number {
  const isTool = (m: Dict): boolean => m && m["role"] === "user"
    && typeof m["content"] === "string" && (m["content"] as string).startsWith(TOOL_MSG_PREFIX);
  const already = (m: Dict): boolean => typeof m["content"] === "string"
    && (m["content"] as string).slice(0, 80).includes(FOLDED_MARK);
  const begin = Math.max(0, Math.trunc(Number(startIndex) || 0));
  const idxs: number[] = [];
  messages.forEach((m, i) => {
    if (i >= begin && isTool(m) && !already(m)) idxs.push(i);
  });
  const keep = Math.max(0, Math.trunc(Number(keepRecent) || 0));
  if (idxs.length <= keep) return 0;
  let total = estimateMessagesTokens(messages);
  if (total <= budgetTokens) return 0;
  let target = budgetTokens;
  if (targetTokens) target = Math.min(Math.trunc(targetTokens), Math.trunc(budgetTokens));
  target = Math.max(1, target);
  let dropped = 0;
  let lastIdx = -1;
  for (const i of (keep ? idxs.slice(0, -keep) : idxs)) {
    if (total <= target) break;
    const text = String(messages[i]["content"] ?? "");
    const placeholder = TOOL_MSG_PREFIX + "\n" + FOLDED_MARK + foldSummary(text, foldChars);
    total -= estimateTokens(text) - estimateTokens(placeholder);
    messages[i] = { role: "user", content: placeholder };
    dropped += 1;
    lastIdx = i;
  }
  if (stats && lastIdx >= 0) stats.cursor = lastIdx + 1;
  return dropped;
}
/** 工具 schema 的 token 估算（含每工具 8 token 的结构开销）。 */
export function toolsTokens(tools: unknown): number {
  if (!tools) return 0;
  if (Array.isArray(tools) && !tools.length) return 0;
  let raw: string;
  try {
    raw = pyDumps(tools);
  } catch {
    return 0;
  }
  const n = Array.isArray(tools) ? tools.length : 0;
  return estimateTokens(raw) + n * 8;
}
/** 省费模式下的「跨回合历史原文」预算；0 = 关闭。 */
export function workingSetTokens(cfg: Dict = loadConfig()): number {
  if (String(cfg["token_profile"] ?? "balanced").toLowerCase() === "quality") return 0;
  // 本地小模型窗口只有 8–12k，工作集对它没有意义
  if (lightChatIsLocal(cfg)) return 0;
  return Math.max(0, intOr(cfg["history_working_set_tokens"], 0));
}
/** 压缩切点不能越过「当前回合」：最后一条真正的用户消息及其之后永远保留原文。 */
export function clampKeepFrom(msgs: Dict[], cut: number, keepFrom: number): number {
  const cur = refsInlineFrom(msgs);
  if (cur !== null && cur > cut) return Math.min(keepFrom, cur);
  return keepFrom;
}
/** 会话压缩点之后的原文消息。 */
function sessionCut(s: Dict): Dict[] {
  const cut = intOr(s["summary_upto"]);
  return ((s["messages"] as Dict[]) ?? []).slice(cut);
}
/** 是不是回灌的工具结果消息。 */
export function isToolMsg(m: Dict): boolean {
  return !!m && m["role"] === "user" && typeof m["content"] === "string"
    && (m["content"] as string).startsWith(TOOL_MSG_PREFIX);
}
export function chatVisionOn(cfg: Dict): boolean {
  if (lightChatIsLocal(cfg)) return false;
  if (cfg["vision_prefer_api"]) return false;
  return Boolean(getApiConf("chat", cfg)[0]);
}
function msgImageCount(m: Dict, perMsg = 2): number {
  const imgs = Array.isArray(m["images"]) && (m["images"] as unknown[]).length
    ? (m["images"] as unknown[])
    : (isDict(m["image"]) ? [m["image"]] : []);
  return Math.min(Math.max(1, intOr(perMsg, 1)), imgs.length);
}
export function historyImageMsgs(msgs: Dict[], keep: number): Dict[] {
  if (keep <= 0) return [];
  const lastUser = refsInlineFrom(msgs);
  const cand: Dict[] = [];
  msgs.forEach((m, i) => {
    if (!isDict(m) || m["role"] !== "user") return;
    if (lastUser !== null && i >= lastUser) return;
    if (m["images"] || m["image"]) cand.push(m);
  });
  return cand.slice(-Math.trunc(keep));
}
/** 历史里会被重新附图的图片数量（供上下文估算补 IMAGE_TOKENS）。 */
function historyImageCount(s: Dict, keep: number, perMsg = 2): number {
  return historyImageMsgs(sessionCut(s), keep).reduce((n, m) => n + msgImageCount(m, perMsg), 0);
}
/** 当前会话「会被重发的历史原文」估算（压缩点之后的消息）。 */
export function historyTokens(s: Dict, cfg: Dict = loadConfig()): number {
  const msgs = sessionCut(s);
  const rf = refsHandleOn(cfg) ? refsInlineFrom(msgs) : null;
  let n = contextTextTokens("", "", msgs, rf);
  try {
    const keep = intOr(cfg["image_history_keep"], 0);
    if (keep > 0 && chatVisionOn(cfg)) n += IMAGE_TOKENS * historyImageCount(s, keep);
  } catch {
    /* 估算失败不影响主流程 */
  }
  return n;
}
/**
 * 按 token 预算决定压缩边界：从末尾往前累加，至少保留 COMPRESS_KEEP_MIN 条，
 * 最多回溯 COMPRESS_KEEP_MAX 条；边界向前对齐到发起工具调用的 assistant。
 */
export function keepFromByTokens(msgs: Dict[], cut: number, limit: number, keepRatio: number | null = null, calib = 1.0,
): number {
  let ratio = Number(keepRatio || COMPRESS_KEEP_RATIO);
  if (!Number.isFinite(ratio)) ratio = COMPRESS_KEEP_RATIO;
  ratio = Math.max(0.05, Math.min(0.6, ratio));
  let c = Number(calib || 1.0);
  if (!Number.isFinite(c)) c = 1.0;
  c = Math.max(0.2, Math.min(5.0, c));
  const budget = Math.max(1, Math.trunc(limit * ratio));
  const total = msgs.length;
  let used = 0;
  let i = total - 1;
  while (i >= cut) {
    const count = total - i;
    if (count > COMPRESS_KEEP_MAX) break;
    const t = msgTokens(msgs[i]) * c;
    if (count > COMPRESS_KEEP_MIN && used + t > budget) break;
    used += t;
    i -= 1;
  }
  let keepFrom = i + 1;
  let guard = 0;
  while (cut < keepFrom && keepFrom < total && isToolMsg(msgs[keepFrom]) && guard < 20) {
    guard += 1;
    let j = keepFrom - 1;
    // 必须允许 j 落到 cut：发起工具调用的 assistant 恰好就是 msgs[cut] 时，
    // 用 j > cut 会判成「找不到」，把 assistant 压进摘要却留下无主的 tool_result
    while (j >= cut && msgs[j]["role"] !== "assistant") j -= 1;
    if (j < cut || msgs[j]["role"] !== "assistant") break;
    keepFrom = j;
    if (keepFrom === cut) break;
  }
  return keepFrom <= cut ? cut : keepFrom;
}
/** 把模型输出拆成 [摘要, 记忆要点]；格式不符时整段当摘要。 */
export function splitSummary(text: unknown): [string, string[]] {
  let raw = String(text ?? "").trim();
  const points: string[] = [];
  const hit = raw.search(/【记忆要点】/);
  if (hit >= 0) {
    const body = raw.slice(hit + "【记忆要点】".length);
    raw = raw.slice(0, hit);
    for (const line0 of body.split(/\r\n|\r|\n/)) {
      const line = line0.trim().replace(/^[-*·]+/, "").trim();
      if (line && !["（无）", "(无)", "无"].includes(line)) points.push(line.slice(0, 200));
    }
  }
  raw = raw.replace(/^【摘要】\s*/, "").trim();
  return [raw.trim(), points.slice(0, 6)];
}
/** 手动压缩「保留最近多少」的预算（tokens）。 */
export function manualKeepBudget(msgs: Dict[], cut = 0, systemPrompt = "", cfg: Dict = loadConfig(),): number {
  let ws = 0;
  try {
    ws = workingSetTokens(cfg);
  } catch {
    ws = 0;
  }
  const slice = (msgs ?? []).slice(Math.trunc(Number(cut) || 0));
  const est = contextTextTokens(systemPrompt, "", slice);
  if (ws > 0) return Math.max(1, Math.min(ws, est));
  let limit = 0;
  try {
    limit = contextLimits(cfg).limit;
  } catch {
    limit = 0;
  }
  if (limit > 0) {
    const budget = Math.max(1, limit - effectiveOutputCap(limit, cfg));
    return Math.max(1, Math.min(budget, est));
  }
  return Math.max(1, est);
}
/** 把旧回合的「过程旁白」压成摘要，只保留最后一段（真正答案）。 */
export function compactHistoryAssistant(m: Dict, digestChars = HISTORY_PROCESS_DIGEST,): string | null {
  const blocks = Array.isArray(m["blocks"]) ? (m["blocks"] as unknown[]) : [];
  const texts = blocks.filter(isDict)
    .filter((b) => b["kind"] === "text").map((b) => strOf(b["text"]).trim())
    .filter(Boolean);
  if (texts.length < 2) return null;
  const content = strOf(m["content"]);
  // blocks 只覆盖了部分正文（V2 旧消息）→ 不压缩，避免丢内容
  if (content && texts.reduce((n, t) => n + t.length, 0) < content.length * 0.6) return null;
  let proc = texts.slice(0, -1).join(" ").replace(/\s+/g, " ").trim();
  if (proc.length > digestChars) {
    const half = Math.max(40, Math.trunc(digestChars / 2));
    proc = proc.slice(0, half).replace(/\s+$/, "") + "…"
      + proc.slice(-half).replace(/^\s+/, "");
  }
  return "【本回合过程摘要】" + proc + "\n\n" + texts[texts.length - 1];
}
/** 历史过程压缩配置：[保留最近几条, 摘要长度]。 */
export function historyCompactCfg(cfg: Dict = loadConfig()): [number, number] {
  const rawKeep = "history_process_keep_turns" in cfg
    ? cfg["history_process_keep_turns"] : HISTORY_PROCESS_KEEP_TURNS;
  const rawDigest = "history_process_digest" in cfg
    ? cfg["history_process_digest"] : HISTORY_PROCESS_DIGEST;
  const keep = strictInt(rawKeep);
  const digest = strictInt(rawDigest);
  return [Math.max(0, Number.isFinite(keep) ? keep : HISTORY_PROCESS_KEEP_TURNS),
    Math.max(0, Number.isFinite(digest) ? digest : HISTORY_PROCESS_DIGEST), ];
}
/** 原文保留区的推进粒度（水位线）；非法值回落到 4。 */
export function historyRebuildStep(cfg: Dict = loadConfig()): number {
  const n = strictInt(cfg["history_rebuild_step"]);
  if (!Number.isFinite(n)) return HISTORY_REBUILD_STEP;
  return Math.max(1, n || HISTORY_REBUILD_STEP);
}
/** 计算「保留原文」的 assistant 消息下标集合（水位线推进）。 */
export function assistantKeepSet(msgs: Dict[], keepTurns: unknown, step: unknown): Set<number> {
  const asst: number[] = [];
  (msgs ?? []).forEach((m, i) => {
    if (isDict(m) && m["role"] === "assistant") asst.push(i);
  });
  if (!asst.length) return new Set();
  const nKeep = strictInt(keepTurns);
  const nStep = strictInt(step);
  if (!Number.isFinite(nKeep) || !Number.isFinite(nStep)) return new Set(asst.slice(-2));
  const keep = Math.max(1, nKeep);
  const st = Math.max(1, nStep);
  if (st === 1) return new Set(asst.slice(-keep));
  const boundary = Math.trunc(asst.length / st) * st;
  return new Set(asst.slice(Math.max(0, boundary - keep)));
}
/** 本地小模型的压缩系统提示：只要求结构化要点。 */
const COMPRESS_SYSTEM_SMALL = "你是上下文压缩器。只输出中文结构化要点，不要寒暄、不要解释过程。"
  + "必须保留：文件路径、函数/命令名、错误原文、未完成事项、已做决定。"
  + "信息不足时写「(none)」，不要编造。";
const ANCHOR_PATH_SRC = "[A-Za-z0-9_./\\\\-]+\\.(?:py|js|mjs|cjs|ts|tsx|jsx|json|md|html|css|scss|"
  + "yaml|yml|toml|ini|cfg|sh|ps1|bat|rs|go|java|kt|c|h|cpp|hpp|cs|rb|php|"
  + "lua|sql|txt)\\b";
const ANCHOR_PATH_RE = new RegExp(ANCHOR_PATH_SRC, "g");
const ANCHOR_PATH_FULL = new RegExp("^(?:" + ANCHOR_PATH_SRC + ")$");
const ANCHOR_CALL_RE = /\b([A-Za-z_][A-Za-z0-9_.]{3,})\s*\(/g;
const ANCHOR_IDENT_RE = /\b([A-Za-z][A-Za-z0-9]*_[A-Za-z0-9_]+|[a-z][A-Za-z0-9]*[A-Z][A-Za-z0-9]*)\b/g;
const ANCHOR_ERR_RE = /(?:Error|Exception|Traceback|HTTP\s*\d{3}|退出码\s*\d+|exit code\s*\d+)[^\n]{0,100}/g;
const ANCHOR_ERR_HEAD = /^(?:Error|Exception|Traceback|HTTP\s*\d{3}|退出码\s*\d+|exit code\s*\d+)/;
const ANCHOR_STOP = new Set(["if", "for", "while", "print", "len", "str", "int", "list", "dict", "set",
  "open", "range", "return", "def", "function", "async", "await", "catch",
  "then", "map", "filter", "foreach", "push", "split", "join", "replace",
  "json", "string", "number", "object", "array", "console", "window", ]);
/** 提取「压缩后必须还能看到」的事实锚点：路径 / 调用名 / 错误串。 */
export function extractAnchors(text: unknown): string[] {
  const body = String(text ?? "");
  const out: string[] = [];
  const seen = new Set<string>();
  for (const rx of [ANCHOR_PATH_RE, ANCHOR_IDENT_RE, ANCHOR_CALL_RE, ANCHOR_ERR_RE]) {
    rx.lastIndex = 0;
    const takeGroup = rx === ANCHOR_IDENT_RE || rx === ANCHOR_CALL_RE;
    let m: RegExpExecArray | null = rx.exec(body);
    while (m) {
      const v = (takeGroup ? m[1] : m[0]).trim();
      if (!v || ANCHOR_STOP.has(v.toLowerCase()) || v.length < 4) {
        m = rx.exec(body);
        continue;
      }
      if (!seen.has(v)) {
        seen.add(v);
        out.push(v);
        if (out.length >= 200) return out;
      }
      m = rx.exec(body);
    }
  }
  return out;
}
/** 事实锚点权重：文件路径 / 错误串最贵，普通标识符只作参考。 */
function anchorWeight(anchor: string): number {
  try {
    if (ANCHOR_PATH_FULL.test(anchor)) return 3;
    if (ANCHOR_ERR_HEAD.test(anchor)) return 3;
  } catch {
    /* ignore */
  }
  return 1;
}
/** Python float() 的近似：None / 空串 / 非法值回落默认。 */
function pyFloat(v: unknown, fallback: number): number {
  if (v === null || v === undefined || v === "") return fallback;
  if (typeof v === "boolean") return v ? 1 : 0;
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}
/** Python `int(x or default)` 的近似：假值走默认，非法值也走默认。 */
function intOrFallback(v: unknown, fallback: number): number {
  if (!v) return fallback;
  const n = strictInt(v);
  return Number.isFinite(n) ? n : fallback;
}
/** 本地摘要的事实保留闸门：加权召回不足就回退主模型。 */
function summaryQualityOk(replayText: unknown, summary: unknown, pins: unknown, cfg: Dict = loadConfig(),): boolean {
  const anchors = extractAnchors(replayText);
  if (anchors.length < 8) return true;
  const text = String(summary ?? "") + "\n" + String(pins ?? "");
  let total = 0;
  let hit = 0;
  for (const a of anchors) {
    const w = anchorWeight(a);
    total += w;
    if (text.includes(a)) hit += w;
  }
  const need = pyFloat(cfg["hybrid_quality_gate"], 0.55);
  if (need <= 0) return true;
  return hit / (total || 1) >= need;
}
/** 从原文里抽「必须原样保留」的文件路径与错误串。 */
function criticalFacts(text: unknown): [string[], string[]] {
  const body = String(text ?? "");
  const paths: string[] = [];
  const errs: string[] = [];
  for (const m of body.matchAll(ANCHOR_PATH_RE)) {
    const v = m[0].trim();
    if (v && !paths.includes(v)) paths.push(v);
  }
  for (const m of body.matchAll(ANCHOR_ERR_RE)) {
    const v = m[0].trim();
    if (v && !errs.includes(v)) errs.push(v);
  }
  return [paths.slice(0, 40), errs.slice(0, 10)];
}
/** 本地摘要自动补一份「原文事实清单」：路径 / 错误串不依赖模型转述。 */
function augmentSummary(summary: unknown, replayText: unknown): string {
  const [paths, errs] = criticalFacts(replayText);
  const body = String(summary ?? "");
  const missP = paths.filter((p) => !body.includes(p));
  const missE = errs.filter((e) => !(body.includes(e) || (e.length >= 16 && body.includes(e.slice(0, 16)))),);
  if (!missP.length && !missE.length) return body;
  const out = [body.replace(/\s+$/, ""), "", "## 关键文件与错误（自动提取）"];
  for (const p of missP.slice(0, 30)) out.push("- `" + p + "`");
  for (const e of missE.slice(0, 8)) out.push("- `" + e.replace(/`/g, "") + "`");
  return out.join("\n");
}
/** 按 token 预算把回放消息切成若干块（本地 8k 上下文的安全线）。 */
function splitReplayChunks(replay: Dict[], limitTokens: number): string[] {
  const chunks: string[] = [];
  let cur: string[] = [];
  let curTokens = 0;
  for (const raw of replay ?? []) {
    const m = isDict(raw) ? raw : {};
    const text = strOf(m["content"]);
    if (!text) continue;
    const piece = (m["role"] === "assistant" ? "【assistant】" : "【user】") + text;
    const n = estimateTokens(piece);
    if (cur.length && curTokens + n > limitTokens) {
      chunks.push(cur.join("\n\n"));
      cur = [];
      curTokens = 0;
    }
    if (n > limitTokens) {
      // 单条就超预算：按字符硬切，保证本地不会 400
      const step = Math.max(1000, limitTokens * 3);
      for (let i = 0; i < piece.length; i += step) chunks.push(piece.slice(i, i + step));
      continue;
    }
    cur.push(piece);
    curTokens += n;
  }
  if (cur.length) chunks.push(cur.join("\n\n"));
  return chunks;
}
/** 压缩请求自己是不是被上游判成「上下文超长」。 */
export function isContextOverflowError(e: unknown): boolean {
  let text: string;
  if (typeof e === "string") text = e;
  else if (e && typeof e === "object" && "message" in e) {
    text = String((e as { message?: unknown }).message ?? "");
  } else {
    text = String(e ?? "");
  }
  const resp = (e as { response?: { text?: unknown } } | null)?.response;
  if (resp !== null && resp !== undefined) {
    try {
      text += "\n" + String(resp.text ?? "");
    } catch {
      /* ignore */
    }
  }
  return looksLikeContextOverflow(text);
}
// 连续压缩失败熔断：sid -> [连续失败次数, 熔断截止时间]
const COMPRESS_FAILS = new Map<string, [number, number]>();
/** 该会话是否处于「连续压缩失败」的熔断期。 */
export function compressBlocked(sid: unknown, nowSec = Date.now() / 1000): boolean {
  const id = String(sid ?? "");
  if (!id) return false;
  const rec = COMPRESS_FAILS.get(id);
  if (!rec) return false;
  if (nowSec < Number(rec[1] || 0)) return true;
  COMPRESS_FAILS.delete(id); // 熔断到期：重新允许尝试
  return false;
}
/** 记录一次压缩结果：成功清零，连续失败到上限后熔断一段时间。 */
export function noteCompressResult(sid: unknown, ok: boolean, nowSec = Date.now() / 1000,): void {
  const id = String(sid ?? "");
  if (!id) return;
  if (ok) {
    COMPRESS_FAILS.delete(id);
    return;
  }
  const rec = COMPRESS_FAILS.get(id) ?? [0, 0];
  rec[0] = Math.trunc(rec[0]) + 1;
  if (rec[0] >= COMPRESS_BREAKER_FAILS) {
    rec[1] = nowSec + COMPRESS_BREAKER_SECS;
    rec[0] = 0;
  }
  COMPRESS_FAILS.set(id, rec as [number, number]);
}
/** 结构化检查点提示词（对齐 context.COMPRESS_PROMPT）。 */
const COMPRESS_PROMPT = "请把下面这段较早的对话压缩成一份结构化检查点，让另一个模型能无损接续。\n"
  + "【摘要】正文严格按以下 Markdown 结构输出，每节都要有，空的写「(none)」：\n\n"
  + "## 主要请求与意图\n- [用户最初与变化后的目标；关键原话保留]\n\n"
  + "## 关键技术概念\n- [技术、框架、模式、约定]\n\n"
  + "## 文件与代码\n- [精确路径：为什么重要、关键改动/片段]\n\n"
  + "## 错误与修复\n- [错误原文：如何解决、用户反馈]\n\n"
  + "## 待办\n- [明确要求但还没做的]\n\n"
  + "## 当前工作\n- [检查点时正在做什么]\n\n"
  + "## 下一步\n- [最直接的下一步，或 (none)]\n\n"
  + "## 关键上下文\n- [决定与理由、约束、用户偏好、未决问题]\n\n"
  + "规则：保留精确文件路径、命令、错误串、标识符、数值、函数签名；"
  + "合并【已有摘要】时保留仍有效的事实、丢弃过时的、合并成一份；"
  + "不要逐句复述，不要加入原文没有的信息，不要提到这次压缩请求。\n\n"
  + "最后另起一段：\n"
  + "【记忆要点】\n"
  + "- 值得长期记住的结论，每条一行，最多 6 条；没有就写（无）";
/** 本地轻量模型用的短版压缩提示：结构少、token 预算低时更稳。 */
const COMPRESS_PROMPT_SMALL = "请把下面这段较早的对话压缩成一份接续检查点，只输出三节：\n\n"
  + "## 目标\n- [用户要做什么、当前目标]\n\n"
  + "## 事实锚点\n- [文件路径、函数 / 命令名、错误原文、已确认的决定；没有就写 (none)]\n\n"
  + "## 待办\n- [还没做完的事与下一步；没有就写 (none)]\n\n"
  + "规则：保留精确路径与错误串，不要编造，不要提到这次压缩请求。";
export interface ApiCompressOptions {
  apiKey: string;
  apiUrl: string;
  apiModel: string;
  systemPrompt?: string;
  lines?: string[];
  replay?: Dict[];
  sumTokens?: number;
  stop?: { isSet(): boolean } | null;
  useLight?: boolean;
  cfg?: Dict;
}
/**
 * 一次性摘要：主模型（或云端轻量模型）。
 * PTL retry：摘要请求自己超长时，按最旧丢 20% 回放消息再试，最多 3 次。
 */
export async function apiCompress(opts: ApiCompressOptions): Promise<string> {
  const base: Dict[] = [];
  if (opts.systemPrompt) base.push({ role: "system", content: opts.systemPrompt });
  if (opts.lines && opts.lines.length) {
    base.push({ role: "user", content: opts.lines.join("\n") });
  }
  let work = [...(opts.replay ?? [])];
  let lastErr: unknown = null;
  for (let attempt = 0; attempt <= COMPRESS_PTL_RETRIES; attempt += 1) {
    const req = [...base, ...work, { role: "user", content: COMPRESS_PROMPT }];
    try {
      return await quickChat({
        apiKey: opts.apiKey, apiUrl: opts.apiUrl, apiModel: opts.apiModel, messages: req,
        maxTokens: Math.max(256, Math.trunc(opts.sumTokens ?? 0)), source: "summary", useLight: opts.useLight !== false,
        stop: opts.stop ?? null, cfg: opts.cfg,
      });
    } catch (e) {
      lastErr = e;
      if (attempt < COMPRESS_PTL_RETRIES && work.length > 1 && isContextOverflowError(e)) {
        const drop = Math.max(1, Math.trunc(work.length * 0.2));
        work = work.slice(drop);
        continue;
      }
      break;
    }
  }
  console.log(`[压缩] 失败：${String(lastErr)}`);
  return "";
}
/** 多块摘要合并成一份；失败时退化为直接拼接。 */
async function mergeLocalSummaries(apiKey: string, apiUrl: string, apiModel: string, parts: string[], sumTokens: number,
  stop: { isSet(): boolean } | null,): Promise<string> {
  const body = parts.join("\n\n");
  const req: Dict[] = [{ role: "system", content: COMPRESS_SYSTEM_SMALL }, {
      role: "user", content: "【分块摘要】\n" + body
        + "\n\n请合并成一份同样结构的检查点，保留仍然有效的路径 / 错误 / 待办，去掉重复。\n\n"
        + COMPRESS_PROMPT_SMALL,
    }, ];
  try {
    const txt = await quickChat({
      apiKey, apiUrl, apiModel, messages: req, maxTokens: Math.min(800, sumTokens),
      source: "summary", timeoutSec: 120, tries: 1, useLight: true, stop,
    });
    return String(txt ?? "").trim() || body;
  } catch {
    return body;
  }
}
interface LocalCompressOptions {
  apiKey: string;
  apiUrl: string;
  apiModel: string;
  lines: string[];
  replay: Dict[];
  cfg: Dict;
  stop?: { isSet(): boolean } | null;
}
/** 本地小模型分块摘要；返回 null 表示需要回退主模型。 */
export async function localCompress(opts: LocalCompressOptions): Promise<string | null> {
  const { cfg } = opts;
  let chunkTokens = intOrFallback(cfg["hybrid_light_chunk_tokens"], 3500);
  chunkTokens = Math.max(800, Math.min(6000, chunkTokens));
  const sumTokens = intOrFallback(cfg["hybrid_summary_tokens"], 800);
  const pins = opts.lines.join("\n").slice(0, 4000);
  const chunks = splitReplayChunks(opts.replay, chunkTokens);
  if (!chunks.length) return null;
  const parts: string[] = [];
  for (const ch of chunks) {
    if (opts.stop?.isSet()) return null;
    const req: Dict[] = [{ role: "system", content: COMPRESS_SYSTEM_SMALL }, {
        role: "user", content: pins + "\n\n【待压缩的较早对话】\n" + ch + "\n\n" + COMPRESS_PROMPT_SMALL,
      }, ];
    let txt: string;
    try {
      txt = await quickChat({
        apiKey: opts.apiKey, apiUrl: opts.apiUrl, apiModel: opts.apiModel, messages: req,
        maxTokens: Math.min(700, sumTokens), source: "summary", timeoutSec: 120, tries: 1, useLight: true,
        stop: opts.stop ?? null,
      });
    } catch (e) {
      console.log(`[压缩] 本地分块失败：${String(e)}`);
      return null;
    }
    txt = String(txt ?? "").trim();
    if (!txt) return null;
    parts.push(txt);
  }
  let raw = parts.length === 1
    ? parts[0]
    : await mergeLocalSummaries(opts.apiKey, opts.apiUrl, opts.apiModel, parts, sumTokens, opts.stop ?? null,);
  if (!raw) return null;
  const replayText = opts.replay.map((m) => strOf(isDict(m) ? m["content"] : "")).join("\n");
  // 路径 / 错误串由代码补齐，避免小模型把 `app/x.py` 转述成 `x.py`
  raw = augmentSummary(raw, replayText);
  if (!summaryQualityOk(replayText, raw, pins, cfg)) return null;
  return raw;
}
const MICRO_CACHE = new Map<string, string>();
const MICRO_CACHE_MAX = 128;
/** 单条工具结果的轻量摘要；按原文 hash 缓存，避免每轮重复调用。 */
async function microSummarize(text: string, opts: { cfg?: Dict; stop?: { isSet(): boolean } | null } = {},
): Promise<string> {
  const raw = String(text ?? "");
  if (!raw.trim()) return "";
  const key = createHash("sha1").update(raw, "utf8").digest("hex");
  const hit = MICRO_CACHE.get(key);
  if (hit) return hit;
  const [apiKey, apiUrl, apiModel] = getApiConf("chat", opts.cfg);
  if (!apiKey) return "";
  const prompt = "把下面这段工具结果压缩成供另一个模型继续工作的摘要。\n"
    + "只保留：错误信息、关键数值、文件路径与行号、执行过的命令、结论。\n"
    + "不要寒暄、不要解释、不要编造；不超过 600 字。\n\n"
    + raw.slice(0, MICROCOMPACT_INPUT_CHARS);
  let out: string;
  try {
    out = await quickChat({
      apiKey, apiUrl, apiModel, messages: [{ role: "user", content: prompt }], maxTokens: 500, source: "microcompact",
      timeoutSec: 45, tries: 1, useLight: true, stop: opts.stop ?? null, cfg: opts.cfg,
    });
  } catch (e) {
    console.log(`[微压缩] 摘要失败：${String(e)}`);
    return "";
  }
  out = String(out ?? "").trim();
  if (!out || out.length >= raw.length) return "";
  if (out.length > MICROCOMPACT_MAX_CHARS) out = out.slice(0, MICROCOMPACT_MAX_CHARS) + "…";
  if (MICRO_CACHE.size >= MICRO_CACHE_MAX) {
    const first = MICRO_CACHE.keys().next();
    if (!first.done) MICRO_CACHE.delete(first.value);
  }
  MICRO_CACHE.set(key, out);
  return out;
}
/**
 * 对齐 CC 的 microcompact：只压「单条过大的工具结果」，不动其它消息。
 * 只改本次请求的临时列表，不落库；返回被压缩的条数。
 */
export async function microcompactMessages(messages: Dict[], budgetTokens: number, cfg: Dict = loadConfig(),
  stop: { isSet(): boolean } | null = null,): Promise<number> {
  if (cfg["microcompact_enabled"] === false) return 0;
  // 本地小窗口：已有确定性折叠，别再加一次模型调用
  if (lightChatIsLocal(cfg)) return 0;
  const budget = Math.trunc(Number(budgetTokens) || 0);
  if (budget <= 0) return 0;
  let ratio = pyFloat(cfg["microcompact_trigger_ratio"] || MICROCOMPACT_TRIGGER_RATIO, NaN);
  let minTokens = intOrFallback(cfg["microcompact_min_tokens"] || MICROCOMPACT_MIN_TOKENS, NaN);
  if (!Number.isFinite(ratio) || !Number.isFinite(minTokens)) {
    ratio = MICROCOMPACT_TRIGGER_RATIO;
    minTokens = MICROCOMPACT_MIN_TOKENS;
  }
  if (estimateMessagesTokens(messages) < Math.max(1, Math.trunc(budget * ratio))) return 0;
  const idxs: number[] = [];
  messages.forEach((m, i) => {
    if (!isDict(m) || m["role"] !== "user") return;
    const c = m["content"];
    if (typeof c !== "string" || !c.startsWith(TOOL_MSG_PREFIX)) return;
    if (c.slice(0, 80).includes(FOLDED_MARK) || c.slice(0, 120).includes("【微压缩】")) return;
    idxs.push(i);
  });
  if (idxs.length <= MICROCOMPACT_KEEP_RECENT) return 0;
  const cand: number[] = [];
  for (const i of idxs.slice(0, idxs.length - MICROCOMPACT_KEEP_RECENT)) {
    if (stop?.isSet()) return 0;
    if (estimateTokens(messages[i]["content"] || "") >= minTokens) cand.push(i);
  }
  const picked = cand.slice(0, MICROCOMPACT_MAX_PER_PASS);
  let done = 0;
  for (const i of picked) {
    if (stop?.isSet()) break;
    const old = String(messages[i]["content"] ?? "");
    const summary = await microSummarize(old, { cfg, stop });
    if (!summary) continue;
    messages[i] = {...messages[i],
      content: TOOL_MSG_PREFIX + "\n【微压缩】\n" + summary,
    };
    done += 1;
  }
  if (done) console.log(`[微压缩] 已摘要 ${done} 条过大的工具结果`);
  return done;
}
/** 同步压缩失败时的兜底：保留 system 与最近消息，临时丢弃中间部分。 */
export function trimHistoryToBudget(messages: Dict[], budgetTokens: number,): [Dict[], number] {
  if (estimateMessagesTokens(messages) <= budgetTokens) return [messages, 0];
  const sysMsgs = messages.filter((m) => m["role"] === "system").slice(0, 1);
  const rest = messages.filter((m) => m["role"] !== "system");
  const keep: Dict[] = [];
  let used = estimateMessagesTokens(sysMsgs);
  for (let i = rest.length - 1; i >= 0; i -= 1) {
    const m = rest[i];
    const t = msgTokens(m);
    if (keep.length && used + t > budgetTokens) break;
    keep.push(m);
    used += t;
  }
  keep.reverse();
  const dropped = rest.length - keep.length;
  if (dropped <= 0) return [messages, 0];
  const note: Dict = {
    role: "user",
    content: `（提示：历史过长，本轮临时省略了较早的 ${dropped} 条消息；`
      + "它们仍保存在本地会话里，压缩成功后即可恢复。建议压缩历史或新建会话。）",
  };
  return [[...sysMsgs, note, ...keep], dropped];
}
/** 上下文超窗时的本地恢复：先折叠旧工具结果，再丢中间。 */
export function recoverOverflow(messages: Dict[], budgetTokens: number, foldChars = 240,): [Dict[], number, number] {
  const folded = trimToolResults(messages, budgetTokens, 1, foldChars);
  let out = messages;
  let dropped = 0;
  if (estimateMessagesTokens(out) > budgetTokens) [out, dropped] = trimHistoryToBudget(out, budgetTokens);
  return [out, folded, dropped];
}
/**
 * 对齐 CC 的 Reactive Compact：413 / 超窗后保留最后 4 条，其余紧急摘要。
 * 只作用于本次请求的临时列表，不落库。
 */
export async function reactiveCompact(messages: Dict[], opts: {
    keepLast?: number;
    stop?: { isSet(): boolean } | null;
    useLight?: boolean;
    cfg?: Dict;
  } = {},): Promise<[Dict[], number]> {
  const msgs = [...(messages ?? [])];
  const keepLast = Math.trunc(Number(opts.keepLast ?? 4) || 0);
  if (msgs.length <= keepLast + 1) return [messages, 0];
  const sysMsgs = msgs.length && msgs[0]["role"] === "system" ? [msgs[0]] : [];
  const body = msgs.slice(sysMsgs.length);
  if (body.length <= keepLast) return [messages, 0];
  let cut = body.length - keepLast;
  // 别把 tool_use / tool_result 拆开：tail 开头若是工具结果，往前带上对应的 assistant
  while (cut > 0 && isToolMsg(body[cut])) cut -= 1;
  if (cut <= 0) return [messages, 0];
  const old = body.slice(0, cut);
  const tail = body.slice(cut);
  if (old.reduce((n, m) => n + estimateTokens(String(m["content"] ?? "")), 0) < 300) return [messages, 0];
  const [apiKey, apiUrl, apiModel] = getApiConf("chat", opts.cfg);
  if (!apiKey) return [messages, 0];
  const sysText = sysMsgs.length ? String(sysMsgs[0]["content"] ?? "") : "";
  const raw = await apiCompress({
    apiKey, apiUrl, apiModel, systemPrompt: sysText, lines: [], replay: old,
    sumTokens: Math.max(512, Math.min(2048, old.length * 8)), stop: opts.stop ?? null, useLight: opts.useLight === true,
    cfg: opts.cfg,
  });
  if (!raw) return [messages, 0];
  const [summary] = splitSummary(raw);
  if (!summary) return [messages, 0];
  const note: Dict = {
    role: "user",
    content: `【上下文超窗，已紧急压缩较早的 ${old.length} 条消息；原文仍在本地会话里】\n`
      + summary.slice(0, 6000),
  };
  console.log(`[压缩] 413 应急压缩：${old.length} 条 → 摘要，保留最后 ${tail.length} 条`);
  return [[...sysMsgs, note, ...tail], old.length];
}
/** 压缩详情：摘要正文、压缩点、条数、时间。 */
export function summaryInfo(s: Dict): Dict {
  const msgs = (s["messages"] as unknown[]) ?? [];
  const cut = intOr(s["summary_upto"]);
  const text = String(s["summary"] ?? "");
  return {
    summary: text, upto: cut, compressed: cut, remaining: Math.max(0, msgs.length - cut), total: msgs.length,
    chars: text.length, tokens: estimateTokens(text), at: pyFloat(s["summary_at"] || 0, 0),
  };
}
/**
 * 最近一条「有逐轮明细」的助手回复的 token 明细。
 * 旧消息没有 rounds_detail 时去用量流水里按 done_at 反查；仍找不到才标 source="none"。
 */
export function lastInputDetail(s: Dict): Dict | null {
  const msgs = (s["messages"] as unknown[]) ?? [];
  let fallback: Dict | null = null;
  for (let i = msgs.length - 1; i >= 0; i -= 1) {
    const m = msgs[i];
    if (!isDict(m) || m["role"] !== "assistant") continue;
    const u = m["usage"];
    if (!isDict(u) || !Object.keys(u).length) continue;
    const t = isDict(m["timing"]) ? (m["timing"] as Dict) : {};
    let rd = Array.isArray(t["rounds_detail"]) ? (t["rounds_detail"] as unknown[]) : [];
    let source = "message";
    if (!rd.length) {
      rd = roundsForTurn(m["done_at"], intOr(t["rounds"]), {
        sessionId: String(s["id"] ?? ""),
      });
      source = rd.length ? "usage_log" : "none";
    }
    const item: Dict = {
      index: i, at: pyFloat(m["done_at"] || 0, 0), usage: u, rounds: intOr(t["rounds"]), total_ms: intOr(t["total_ms"]),
      rounds_detail: rd, source,
    };
    if (rd.length) return item;
    if (!fallback) fallback = item;
  }
  return fallback;
}
