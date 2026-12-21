/**
 * 语音转写文本 AI 矫正（Phase 1 后端流水线）。
 *
 * 流程：确定性预处理/保护片段/词典检索 → 聊天模型输出结构化 edits
 *      → R2 规则校验 → 应用 edits/失败安全回退 → JSONL 日志。
 * 不依赖前端；旧 /api/stt/polish 的 {text} 请求仍兼容。
 */
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { DATA_DIR, writeJsonAsync } from "@gm/shared";
import { getApiConf, normalizeContent } from "./config.ts";

type Dict = Record<string, unknown>;

const MAX_RAW_CHARS = 4000;
const MAX_CONTEXT_CHARS = 3000;
const MAX_RECENT_MESSAGES = 4;
const MAX_RECENT_MESSAGE_CHARS = 400;
const MAX_GLOSSARY_INJECT = 30;
const DEFAULT_TIMEOUT_MS = 8000;
const LIGHT_CHANGE_RATIO = 0.15;
const STANDARD_CHANGE_RATIO = 0.35;
const LOG_FILE = "stt-polish.log";

export type PolishMode = "off" | "light" | "standard" | "deep";
export type PolishStatus = "applied" | "no_change" | "fallback";

export interface SpeechPolishRequest {
  request_id?: unknown;
  text?: unknown;
  raw_text?: unknown;
  mode?: unknown;
  context?: unknown;
  options?: unknown;
}

export interface SpeechEdit {
  start: number;
  end: number;
  from: string;
  to: string;
  type: string;
  confidence: number;
  evidence: string;
  reason: string;
  source: "deterministic" | "llm";
}

export interface SpeechPolishResult {
  ok: boolean;
  request_id: string;
  text: string;
  raw: string;
  corrected: string;
  edits: SpeechEdit[];
  overall_confidence: number;
  status: PolishStatus;
  fallback_reason: string;
  latency_ms: number;
  model: string;
  warnings: string[];
}

export interface GlossaryEntry {
  term: string;
  aliases: string[];
  type: string;
  locked: boolean;
  weight: number;
  source: string;
}

export interface ProtectedSpan {
  start: number;
  end: number;
  kind: string;
  text: string;
}

export interface RetrievedGlossary {
  entry: GlossaryEntry;
  score: number;
  matched: string;
  exact: boolean;
}

interface CleanContext {
  app_mode: string;
  language: string;
  input_before: string;
  input_after: string;
  selected_text: string;
  recent_messages: Array<{ role: string; content: string }>;
}

interface ModelPayload {
  edits: unknown[];
  overallConfidence: number | null;
}

class PolishFailure extends Error {
  reason: string;
  constructor(reason: string, message: string) {
    super(message);
    this.reason = reason;
  }
}

function isDict(v: unknown): v is Dict {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function clamp01(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return Math.max(0, Math.min(1, v));
}

function round3(v: number): number {
  return Math.round(v * 1000) / 1000;
}

function charLength(s: string): number {
  return Array.from(s).length;
}

function levenshtein(a: string, b: string): number {
  let x = Array.from(a);
  let y = Array.from(b);
  if (x.length > y.length) { const tmp = x; x = y; y = tmp; }
  if (x.length === 0) return y.length;
  let prev = new Array<number>(x.length + 1);
  let cur = new Array<number>(x.length + 1);
  for (let i = 0; i <= x.length; i += 1) prev[i] = i;
  for (let j = 1; j <= y.length; j += 1) {
    cur[0] = j;
    for (let i = 1; i <= x.length; i += 1) {
      const cost = x[i - 1] === y[j - 1] ? 0 : 1;
      cur[i] = Math.min((prev[i] ?? 0) + 1, (cur[i - 1] ?? 0) + 1, (prev[i - 1] ?? 0) + cost);
    }
    const tmp = prev;
    prev = cur;
    cur = tmp;
  }
  return prev[x.length] ?? 0;
}

/* ------------------------------------------------------------------ */
/* 保护片段                                                            */
/* ------------------------------------------------------------------ */

function addMatches(raw: string, re: RegExp, kind: string, out: ProtectedSpan[], group = 0): void {
  const flags = re.flags.includes("g") ? re.flags : `${re.flags}g`;
  const rx = new RegExp(re.source, flags);
  for (const m of raw.matchAll(rx)) {
    const text = group > 0 ? (m[group] ?? "") : (m[0] ?? "");
    if (!text) continue;
    let start = m.index ?? 0;
    if (group > 0) start += (m[0] ?? "").indexOf(text);
    out.push({ start, end: start + text.length, kind, text });
  }
}

const CHINESE_NUM_UNIT_RE = /[零〇一二两三四五六七八九十百千万亿]+(?:点[零〇一二三四五六七八九]+)?(?:年|月|日|号|点|岁|块钱|块|元|毛|角|分|%|％)/g;

function detectBaseProtectedSpans(raw: string): ProtectedSpan[] {
  const out: ProtectedSpan[] = [];
  addMatches(raw, /https?:\/\/[A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=%]+/g, "url", out);
  addMatches(raw, /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "email", out);
  addMatches(raw, /```[\s\S]*?```/g, "code", out);
  addMatches(raw, /`[^`\n]+`/g, "code", out);
  addMatches(raw, /[A-Za-z]:\\[^\s，。；！？、"'“”]+/g, "path", out);
  addMatches(raw, /\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)+/g, "path", out);
  addMatches(raw, /\b[A-Za-z][A-Za-z0-9_-]*\.[A-Za-z][A-Za-z0-9]{0,7}\b/g, "code", out);
  addMatches(raw, /\b[A-Za-z][A-Za-z0-9]*(?:_[A-Za-z0-9]+)+\b/g, "code", out);
  addMatches(raw, /\b[A-Z]{2,}[A-Z0-9]*\b/g, "code", out);
  addMatches(raw, /\d+(?:[.,]\d+)*%?/g, "number", out);
  addMatches(raw, /“[^”\n]*”|「[^」\n]*」|"[^"\n]*"/g, "quote", out);
  return out;
}

function mergeProtectedSpans(spans: ProtectedSpan[], raw = ""): ProtectedSpan[] {
  const sorted = [...spans].filter((s) => s.end > s.start).sort((a, b) => a.start - b.start || b.end - a.end);
  const out: ProtectedSpan[] = [];
  for (const s of sorted) {
    const last = out[out.length - 1];
    if (last && s.start < last.end) {
      if (s.end > last.end) {
        last.end = s.end;
      }
      last.kind = last.kind === s.kind ? last.kind : `${last.kind}+${s.kind}`;
    } else {
      out.push({ ...s });
    }
  }
  return out.map((s) => ({ ...s, text: raw ? raw.slice(s.start, s.end) : s.text }));
}

function findOccurrences(raw: string, needle: string): Array<{ start: number; end: number }> {
  if (!needle) return [];
  const out: Array<{ start: number; end: number }> = [];
  let pos = 0;
  while (pos <= raw.length) {
    const idx = raw.indexOf(needle, pos);
    if (idx < 0) break;
    out.push({ start: idx, end: idx + needle.length });
    pos = idx + needle.length;
  }
  return out;
}

/** 组装保护片段：基础模式 + 锁定词典词条 + 中文数字+单位。 */
export function buildProtectedSpans(raw: string, glossary: GlossaryEntry[] = []): ProtectedSpan[] {
  const spans = detectBaseProtectedSpans(raw);
  for (const m of raw.matchAll(CHINESE_NUM_UNIT_RE)) {
    const text = m[0];
    if (!text) continue;
    const start = m.index ?? 0;
    spans.push({ start, end: start + text.length, kind: "number", text });
  }
  for (const entry of glossary) {
    if (!entry.locked) continue;
    for (const term of [entry.term, ...entry.aliases]) {
      for (const occ of findOccurrences(raw, term)) {
        spans.push({ start: occ.start, end: occ.end, kind: "glossary_locked", text: term });
      }
    }
  }
  return mergeProtectedSpans(spans, raw);
}

/* ------------------------------------------------------------------ */
/* 词典                                                                */
/* ------------------------------------------------------------------ */

function normalizeGlossaryEntries(value: unknown): GlossaryEntry[] {
  let list: unknown = value;
  if (isDict(value) && Array.isArray(value["entries"])) list = value["entries"];
  if (!Array.isArray(list)) return [];
  const out: GlossaryEntry[] = [];
  for (const item of list) {
    if (!isDict(item)) continue;
    const term = String(item["term"] ?? "").trim();
    if (!term) continue;
    const rawAliases = item["aliases"];
    const aliases = Array.isArray(rawAliases)
      ? rawAliases.map((a) => String(a ?? "").trim()).filter((a) => a && a !== term)
      : [];
    const weightNum = Number(item["weight"]);
    out.push({
      term,
      aliases: [...new Set(aliases)],
      type: String(item["type"] ?? "term").trim() || "term",
      locked: item["locked"] === true,
      weight: Number.isFinite(weightNum) && weightNum > 0 ? weightNum : 1,
      source: String(item["source"] ?? "manual").trim() || "manual",
    });
  }
  return out;
}

const MAX_GLOSSARY_ENTRIES = 200;

/** 规整用户词典（兼容数组与 {entries:[...]}），超过上限截断。 */
export function normalizeGlossary(value: unknown): GlossaryEntry[] {
  return normalizeGlossaryEntries(value).slice(0, MAX_GLOSSARY_ENTRIES);
}

/** 保存用户词典（原子写）；载荷必须是数组或 {entries:[...]}。 */
export async function saveGlossary(
  value: unknown, filePath = join(DATA_DIR, "glossary.json"),
): Promise<{ ok: boolean; entries?: GlossaryEntry[]; error?: string }> {
  if (!Array.isArray(value) && !(isDict(value) && Array.isArray(value["entries"]))) {
    return { ok: false, error: "entries 必须是数组" };
  }
  const entries = normalizeGlossary(value);
  const ok = await writeJsonAsync(filePath, { entries }, 2, false);
  if (!ok) return { ok: false, error: "写入词典失败" };
  return { ok: true, entries };
}

export function loadGlossary(filePath = join(DATA_DIR, "glossary.json")): { entries: GlossaryEntry[]; warnings: string[] } {
  const warnings: string[] = [];
  if (!existsSync(filePath)) return { entries: [], warnings };
  try {
    const text = readFileSync(filePath, "utf8");
    const parsed = JSON.parse(text) as unknown;
    const entries = normalizeGlossaryEntries(parsed);
    if (!Array.isArray(parsed) && !(isDict(parsed) && Array.isArray(parsed["entries"]))) {
      warnings.push("glossary_format_invalid");
    }
    return { entries, warnings };
  } catch {
    warnings.push("glossary_read_failed");
    return { entries: [], warnings };
  }
}

function mergeGlossaryEntries(entries: GlossaryEntry[]): GlossaryEntry[] {
  const map = new Map<string, GlossaryEntry>();
  for (const e of entries) {
    const existing = map.get(e.term);
    if (!existing) {
      map.set(e.term, e);
      continue;
    }
    map.set(e.term, {
      ...existing,
      aliases: [...new Set([...existing.aliases, ...e.aliases])],
      locked: existing.locked || e.locked,
      weight: Math.max(existing.weight, e.weight),
    });
  }
  return [...map.values()];
}

function bestFuzzyWindow(raw: string, candidate: string): { sim: number; matched: string } {
  const c = Array.from(candidate);
  if (c.length < 2) return { sim: 0, matched: "" };
  const r = Array.from(raw);
  const minLen = Math.max(2, c.length - 1);
  const maxLen = Math.min(r.length, c.length + 1);
  let best = 0;
  let matched = "";
  for (let len = minLen; len <= maxLen; len += 1) {
    for (let i = 0; i + len <= r.length; i += 1) {
      const window = r.slice(i, i + len).join("");
      const dist = levenshtein(window, candidate);
      const sim = 1 - dist / Math.max(len, c.length);
      if (sim > best) {
        best = sim;
        matched = window;
      }
    }
  }
  return { sim: best, matched };
}

/** 按句检索 Top-K 最相关词典词条（字面/别名精确命中优先，其次字符相似度）。 */
export function retrieveGlossary(raw: string, entries: GlossaryEntry[], limit = MAX_GLOSSARY_INJECT): RetrievedGlossary[] {
  const out: RetrievedGlossary[] = [];
  for (const entry of entries) {
    let best: RetrievedGlossary = { entry, score: 0, matched: "", exact: false };
    const candidates = [entry.term, ...entry.aliases].filter(Boolean);
    for (const candidate of candidates) {
      if (raw.includes(candidate)) {
        const score = (candidate === entry.term ? 1.2 : 1.0) * entry.weight;
        if (score > best.score) best = { entry, score, matched: candidate, exact: true };
        continue;
      }
      const fuzzy = bestFuzzyWindow(raw, candidate);
      const threshold = charLength(candidate) <= 2 ? 0.8 : 0.6;
      if (fuzzy.sim >= threshold) {
        const score = 0.8 * fuzzy.sim * entry.weight;
        if (score > best.score) best = { entry, score, matched: fuzzy.matched, exact: false };
      }
    }
    if (best.score > 0) out.push(best);
  }
  out.sort((a, b) => b.score - a.score || a.entry.term.localeCompare(b.entry.term));
  return out.slice(0, Math.max(0, limit));
}

/* ------------------------------------------------------------------ */
/* 确定性预处理（空白 / 显式词典别名 / 保守 ITN）                       */
/* ------------------------------------------------------------------ */

const CN_DIGITS: Record<string, number> = {
  "零": 0, "〇": 0, "一": 1, "二": 2, "两": 2, "三": 3, "四": 4,
  "五": 5, "六": 6, "七": 7, "八": 8, "九": 9,
};
const CN_UNITS: Record<string, number> = { "十": 10, "百": 100, "千": 1000 };

function parseChineseNumber(input: string): number | null {
  if (!input) return null;
  const [intPart, decPart] = input.split("点");
  if (!intPart) return null;
  const hasUnit = /[十百千万亿]/.test(intPart);
  if (!hasUnit && Array.from(intPart).length > 1) return null;
  let total = 0;
  let section = 0;
  let number = 0;
  for (const ch of Array.from(intPart)) {
    if (ch in CN_DIGITS) {
      number = CN_DIGITS[ch] ?? 0;
    } else if (ch in CN_UNITS) {
      if (number === 0) number = 1;
      section += number * (CN_UNITS[ch] ?? 1);
      number = 0;
    } else if (ch === "万") {
      section += number;
      number = 0;
      if (section === 0) return null;
      total += section * 10000;
      section = 0;
    } else if (ch === "亿") {
      section += number;
      number = 0;
      if (section === 0) return null;
      total += section * 100000000;
      section = 0;
    } else {
      return null;
    }
  }
  const intValue = total + section + number;
  if (decPart !== undefined) {
    if (!decPart) return intValue;
    let dec = "";
    for (const ch of Array.from(decPart)) {
      if (!(ch in CN_DIGITS)) return null;
      dec += String(CN_DIGITS[ch] ?? 0);
    }
    return Number(`${intValue}.${dec}`);
  }
  return intValue;
}

function rangesOverlap(aStart: number, aEnd: number, bStart: number, bEnd: number): boolean {
  const aInsert = aStart === aEnd;
  const bInsert = bStart === bEnd;
  if (aInsert && bInsert) return aStart === bStart;
  if (aInsert) return bStart < aStart && aStart < bEnd;
  if (bInsert) return aStart < bStart && bStart < aEnd;
  return aStart < bEnd && bStart < aEnd;
}

function overlapsAny(start: number, end: number, spans: Array<{ start: number; end: number }>): boolean {
  return spans.some((s) => rangesOverlap(start, end, s.start, s.end));
}

function collectItnEdits(raw: string, baseProtected: ProtectedSpan[]): SpeechEdit[] {
  const edits: SpeechEdit[] = [];
  const used: Array<{ start: number; end: number }> = [...baseProtected];
  const push = (start: number, end: number, to: string, evidence: string): void => {
    if (end <= start) return;
    if (raw.slice(start, end) === to) return;
    if (overlapsAny(start, end, used)) return;
    edits.push({
      start, end, from: raw.slice(start, end), to,
      type: "itn", confidence: 0.99, evidence, reason: "确定性数字/日期规整",
      source: "deterministic",
    });
    used.push({ start, end });
  };
  const pushMatchGroup = (m: RegExpMatchArray, group: number, to: string, evidence: string): void => {
    const full = m[0] ?? "";
    const text = m[group] ?? "";
    const idx = full.indexOf(text);
    if (idx < 0) return;
    const start = (m.index ?? 0) + idx;
    push(start, start + text.length, to, evidence);
  };

  // 百分之三十 → 30%
  for (const m of raw.matchAll(/百分之([零〇一二两三四五六七八九十百千万亿点]+)/g)) {
    const n = parseChineseNumber(m[1] ?? "");
    if (n === null) continue;
    push(m.index ?? 0, (m.index ?? 0) + (m[0]?.length ?? 0), `${String(n)}%`, "rule:percent");
  }
  // 二零二六年 → 2026年（4 位逐字年份）
  for (const m of raw.matchAll(/([零〇一二三四五六七八九]{4})年/g)) {
    const digits = Array.from(m[1] ?? "").map((ch) => CN_DIGITS[ch]).filter((n) => n !== undefined) as number[];
    if (digits.length !== 4) continue;
    const year = Number(digits.join(""));
    if (year < 1900 || year > 2999) continue;
    pushMatchGroup(m, 1, String(year), "rule:year");
  }
  // 十二月 → 12月
  for (const m of raw.matchAll(/([一二三四五六七八九十]{1,3})月/g)) {
    const n = parseChineseNumber(m[1] ?? "");
    if (n === null || n < 1 || n > 12) continue;
    pushMatchGroup(m, 1, String(n), "rule:month");
  }
  // 二十一号/二十一日 → 21号 / 21日
  for (const m of raw.matchAll(/([一二三四五六七八九十]{1,3})([号日])/g)) {
    const n = parseChineseNumber(m[1] ?? "");
    if (n === null || n < 1 || n > 31) continue;
    pushMatchGroup(m, 1, String(n), "rule:day");
  }
  // 上午十点半 / 十点半 / 十点 → 时间（避免把“一点”当数量）
  for (const m of raw.matchAll(/(上午|下午|晚上|中午|早上|凌晨|明早|今晚)?([零〇一二两三四五六七八九十]{1,3})点(半|[零〇一二三四五六七八九十]{1,3}分?)?/g)) {
    const hour = parseChineseNumber(m[2] ?? "");
    if (hour === null || hour < 0 || hour > 24) continue;
    const hasPrefix = Boolean(m[1]);
    const hasSuffix = Boolean(m[3]);
    if (!hasPrefix && !hasSuffix && hour < 2) continue; // “一点”歧义
    pushMatchGroup(m, 2, String(hour), "rule:time");
  }
  // 金额：三万七千五百块钱 → 37500块钱（不处理裸“块”，避免“这一块”→“这1块”）
  for (const m of raw.matchAll(/([零〇一二两三四五六七八九十百千万亿]+(?:点[零〇一二三四五六七八九]+)?)(块钱|元|毛|角)/g)) {
    const full = m[0] ?? "";
    const idx = (m.index ?? 0) + full.length;
    if (raw.slice(idx, idx + 1) === "儿") continue;
    const n = parseChineseNumber(m[1] ?? "");
    if (n === null) continue;
    pushMatchGroup(m, 1, String(n), "rule:money");
  }
  return edits.sort((a, b) => a.start - b.start);
}

/** 生成确定性编辑（相对 raw 的偏移；不重叠）。 */
export function planDeterministicEdits(raw: string, glossary: GlossaryEntry[] = []): SpeechEdit[] {
  const baseProtected = detectBaseProtectedSpans(raw);
  const edits: SpeechEdit[] = [];

  // 1) 词典显式别名（alias -> term），只处理明确登记的别名
  const aliasPairs: Array<{ alias: string; term: string }> = [];
  for (const entry of glossary) {
    for (const alias of entry.aliases) {
      if (alias && alias !== entry.term) aliasPairs.push({ alias, term: entry.term });
    }
  }
  aliasPairs.sort((a, b) => b.alias.length - a.alias.length);
  for (const pair of aliasPairs) {
    for (const occ of findOccurrences(raw, pair.alias)) {
      if (overlapsAny(occ.start, occ.end, baseProtected)) continue;
      if (overlapsAny(occ.start, occ.end, edits)) continue;
      edits.push({
        start: occ.start, end: occ.end, from: pair.alias, to: pair.term,
        type: "term", confidence: 0.99, evidence: `glossary-alias:${pair.term}`,
        reason: "词典显式别名替换", source: "deterministic",
      });
    }
  }

  // 2) 保守 ITN（数字/日期/金额）
  for (const e of collectItnEdits(raw, baseProtected)) {
    if (overlapsAny(e.start, e.end, edits)) continue;
    edits.push(e);
  }

  // 3) 空白/零宽字符清理
  const pushWhitespace = (start: number, end: number, to: string, evidence: string): void => {
    if (overlapsAny(start, end, baseProtected)) return;
    if (overlapsAny(start, end, edits)) return;
    const from = raw.slice(start, end);
    if (from === to) return;
    edits.push({
      start, end, from, to, type: "format", confidence: 0.99, evidence,
      reason: "确定性空白清理", source: "deterministic",
    });
  };
  for (const m of raw.matchAll(/[\u200B-\u200D\uFEFF]/g)) {
    const s = m.index ?? 0;
    pushWhitespace(s, s + (m[0]?.length ?? 0), "", "rule:zero-width");
  }
  for (const m of raw.matchAll(/[ \t]{2,}/g)) {
    const s = m.index ?? 0;
    pushWhitespace(s, s + (m[0]?.length ?? 0), " ", "rule:whitespace");
  }
  return edits.sort((a, b) => a.start - b.start);
}

/* ------------------------------------------------------------------ */
/* 模型输出解析 / edits 校验 / 应用                                     */
/* ------------------------------------------------------------------ */

function extractJsonObject(text: string): Dict | null {
  const stripped = text.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
  const attempts: string[] = [stripped];
  const first = stripped.indexOf("{");
  const last = stripped.lastIndexOf("}");
  if (first >= 0 && last > first) attempts.push(stripped.slice(first, last + 1));
  for (const candidate of attempts) {
    try {
      const parsed = JSON.parse(candidate) as unknown;
      if (isDict(parsed)) return parsed;
    } catch {
      // 尝试下一段候选
    }
  }
  return null;
}

/** 从模型回复中解析 JSON 对象；失败返回 null。 */
export function extractModelPayload(content: string): ModelPayload | null {
  const obj = extractJsonObject(content);
  if (!obj) return null;
  const edits = obj["edits"];
  if (!Array.isArray(edits)) return null;
  const overall = Number(obj["overall_confidence"]);
  return {
    edits,
    overallConfidence: Number.isFinite(overall) ? clamp01(overall) : null,
  };
}

function normalizeEditType(rawType: unknown): string {
  const s = String(rawType ?? "").trim().toLowerCase();
  const map: Record<string, string> = {
    "同音": "homophone", "错别字": "homophone", "同音字": "homophone",
    "术语": "term", "专业词": "term",
    "语法": "grammar", "标点": "punct", "口癖": "filler",
    "数字": "itn", "格式": "format", "重写": "rewrite",
  };
  return map[s] ?? s;
}

const LIGHT_TYPES = new Set(["term", "homophone", "punct", "filler", "itn"]);
const STANDARD_TYPES = new Set(["term", "homophone", "punct", "filler", "itn", "grammar", "format"]);

function evidenceScore(evidence: string): number {
  const e = evidence.toLowerCase();
  if (e.includes("glossary") || e.includes("rule")) return 1;
  if (e.includes("context")) return 0.85;
  return 0.55;
}

function glossarySupportsEdit(from: string, to: string, evidence: string, glossary: GlossaryEntry[]): boolean {
  if (!glossary.length) return false;
  const evidenceLower = evidence.toLowerCase();
  for (const entry of glossary) {
    const names = [entry.term, ...entry.aliases].map((s) => s.trim()).filter(Boolean);
    for (const name of names) {
      if (name === from || name === to) return true;
      const nameLower = name.toLowerCase();
      const evidenceMentions = name.length >= 2 && evidenceLower.includes(nameLower);
      const toRelates = to.length >= 2 && (name.includes(to) || to.includes(name));
      if (evidenceMentions && toRelates) return true;
    }
  }
  return false;
}

function normalizeEdits(
  raw: string,
  rawEdits: unknown[],
  mode: "light" | "standard",
  protectedSpans: ProtectedSpan[],
  occupied: SpeechEdit[],
  glossary: GlossaryEntry[] = [],
): { edits: SpeechEdit[]; warnings: string[] } {
  const warnings: string[] = [];
  const allowed = mode === "light" ? LIGHT_TYPES : STANDARD_TYPES;
  const maxRatio = mode === "light" ? LIGHT_CHANGE_RATIO : STANDARD_CHANGE_RATIO;
  const maxChanged = Math.max(8, Math.ceil(raw.length * maxRatio));
  let changedSoFar = 0;
  const accepted: SpeechEdit[] = [];

  for (let i = 0; i < rawEdits.length; i += 1) {
    const item = rawEdits[i];
    if (!isDict(item)) { warnings.push(`reject_${i}:bad_struct`); continue; }
    const start = Number(item["start"]);
    const end = Number(item["end"]);
    const from = String(item["from"] ?? "");
    const to = String(item["to"] ?? "");
    const type = normalizeEditType(item["type"]);
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start || end > raw.length) {
      warnings.push(`reject_${i}:bad_offset`); continue;
    }
    if (raw.slice(start, end) !== from) { warnings.push(`reject_${i}:from_mismatch`); continue; }
    if (from === to) continue;
    if (!allowed.has(type)) { warnings.push(`reject_${i}:type_${type || "missing"}`); continue; }
    if (start === end && !to) continue;

    // 保护片段：替换/删除不能覆盖；插入不能落在保护片段内部
    let violates = false;
    for (const ps of protectedSpans) {
      if (start === end) {
        if (start > ps.start && start < ps.end) violates = true;
      } else if (start < ps.end && end > ps.start) {
        violates = true;
      }
      if (violates) break;
    }
    if (violates) { warnings.push(`reject_${i}:protected_span`); continue; }

    // 其他已有编辑（确定性/normalize 内已接受）
    let conflict = false;
    for (const occ of [...occupied, ...accepted]) {
      if (rangesOverlap(start, end, occ.start, occ.end)) { conflict = true; break; }
    }
    if (conflict) { warnings.push(`reject_${i}:overlap`); continue; }

    // 模型不能改数字（数值由确定性规则处理）
    if (/\d/.test(from) || /\d/.test(to)) { warnings.push(`reject_${i}:numeric`); continue; }

    // 整句重写类在 Phase 1 不支持
    if (type === "rewrite") { warnings.push(`reject_${i}:rewrite`); continue; }

    const evidenceRaw = String(item["evidence"] ?? "model");
    // 术语/同音替换必须有词典证据，避免模型凭空猜专业词（如“流失模型”→“识别模型”）
    if ((type === "term" || type === "homophone") && !glossarySupportsEdit(from, to, evidenceRaw, glossary)) {
      warnings.push(`reject_${i}:no_glossary_support`); continue;
    }

    const changed = Math.max(charLength(from), charLength(to));
    if (changedSoFar + changed > maxChanged) { warnings.push(`reject_${i}:change_ratio`); continue; }
    changedSoFar += changed;

    const confNum = Number(item["confidence"]);
    const modelConf = Number.isFinite(confNum) ? clamp01(confNum) : 0.5;
    const evidence = evidenceRaw.slice(0, 120);
    const reason = String(item["reason"] ?? "").slice(0, 240);
    const confidence = clamp01(0.65 * modelConf + 0.35 * evidenceScore(evidence));
    accepted.push({
      start, end, from, to, type, confidence, evidence, reason, source: "llm",
    });
  }

  accepted.sort((a, b) => a.start - b.start || a.end - b.end);
  return { edits: accepted, warnings };
}

/** 校验模型返回的原始 edits 列表（供单测与编排使用）。 */
export function validateModelEdits(
  raw: string,
  rawEdits: unknown[],
  mode: "light" | "standard",
  protectedSpans: ProtectedSpan[],
  occupied: SpeechEdit[] = [],
  glossary: GlossaryEntry[] = [],
): { edits: SpeechEdit[]; warnings: string[] } {
  return normalizeEdits(raw, rawEdits, mode, protectedSpans, occupied, glossary);
}

/** 将 edits 应用到原文；按 start 降序执行，不重叠 edits 的结果确定。 */
export function applyEdits(raw: string, edits: SpeechEdit[]): string {
  const sorted = [...edits].sort((a, b) => b.start - a.start || b.end - a.end);
  let out = raw;
  for (const e of sorted) {
    out = out.slice(0, e.start) + e.to + out.slice(e.end);
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* 脱敏 / 上下文 / 提示词                                              */
/* ------------------------------------------------------------------ */

const SENSITIVE_PATTERNS: RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{16,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bBearer\s+[A-Za-z0-9._-]{12,}\b/gi,
  /(?:api[_-]?key|access[_-]?token|secret[_-]?key|password|passwd)\s*[:=：]\s*["']?[A-Za-z0-9_\-./+=]{6,}/gi,
];

export function hasSensitiveText(text: string): boolean {
  return SENSITIVE_PATTERNS.some((re) => {
    re.lastIndex = 0;
    return re.test(text);
  });
}

export function redactSecrets(text: string): string {
  let out = text;
  for (const re of SENSITIVE_PATTERNS) {
    re.lastIndex = 0;
    out = out.replace(re, "[REDACTED]");
  }
  return out;
}

function buildCleanContext(rawCtx: unknown, allowContext: boolean, warnings: string[]): CleanContext | null {
  if (!isDict(rawCtx)) return null;
  const take = (key: string, max: number): string => {
    const v = rawCtx[key];
    if (typeof v !== "string") return "";
    const redacted = redactSecrets(v);
    if (redacted.length > max) warnings.push(`context_truncated:${key}`);
    return redacted.slice(0, max);
  };
  const appMode = typeof rawCtx["app_mode"] === "string" ? rawCtx["app_mode"].slice(0, 32) : "";
  const language = typeof rawCtx["language"] === "string" ? rawCtx["language"].slice(0, 16) : "";
  if (!allowContext) {
    return { app_mode: appMode, language, input_before: "", input_after: "", selected_text: "", recent_messages: [] };
  }
  let total = 0;
  const useBudget = (s: string): string => {
    if (!s) return "";
    const remain = Math.max(0, MAX_CONTEXT_CHARS - total);
    const out = s.slice(0, remain);
    total += out.length;
    if (out.length < s.length) warnings.push("context_truncated:total");
    return out;
  };
  const inputBefore = useBudget(take("input_before", 300));
  const inputAfter = useBudget(take("input_after", 300));
  const selected = useBudget(take("selected_text", 300));
  const recent: Array<{ role: string; content: string }> = [];
  const msgs = rawCtx["recent_messages"];
  if (Array.isArray(msgs)) {
    const tail = msgs.slice(-MAX_RECENT_MESSAGES);
    for (const m of tail) {
      if (!isDict(m)) continue;
      const role = m["role"] === "assistant" ? "assistant" : "user";
      const contentRaw = String(m["content"] ?? "");
      const content = useBudget(redactSecrets(contentRaw).slice(0, MAX_RECENT_MESSAGE_CHARS));
      if (content) recent.push({ role, content });
    }
  }
  return {
    app_mode: appMode, language, input_before: inputBefore,
    input_after: inputAfter, selected_text: selected, recent_messages: recent,
  };
}

const SYSTEM_PROMPT = [
  "你是“语音转写纠错器”，不是写作助手。只修正 ASR 转写中的明确错误，不翻译、不扩写、不总结、不解释。",
  "你必须只输出一个 JSON 对象，不要 Markdown 代码块、不要任何额外说明。JSON 结构：",
  "{\"edits\":[{\"start\":0,\"end\":0,\"from\":\"\",\"to\":\"\",\"type\":\"term|homophone|grammar|punct|itn|filler|format\",\"confidence\":0.0,\"reason\":\"\",\"evidence\":\"\"}],\"overall_confidence\":0.0,\"uncertain_spans\":[]}",
  "规则：",
  "1. start/end 是 raw_text 的 0-based 字符偏移，end 不包含；raw_text.slice(start,end) 必须严格等于 from；edits 不可重叠。",
  "2. 只修正：同音/错别字、术语、口癖/重复、补齐缺失的必要标点、数字写法、语法拼接。不要改变原意、语气、语言；不要新增未说出的内容；不要整句重写。",
  "3. 保护片段（protected_spans 中的 URL、邮箱、路径、代码标识符、数字、引号内容、锁定词条）不得修改；数字值不得改变。",
  "4. 有依据才改：术语/同音替换必须以 glossary 中的词条为依据，没有词典依据不要改术语/同音词；其他修改优先使用 glossary 与 context；没有依据或不确定就保持原样，可写入 uncertain_spans，禁止猜测。",
  "5. 补齐缺失标点：陈述句末尾补“。”，疑问句末尾补“？”，分句间必要时补“，”，不要给已有标点重复添加。",
  "6. mode=light 只允许小范围局部修正；mode=standard 允许有依据的语法/句子内修正。没有把握时宁可 edits 为空。",
  "7. 如果 raw_text 已经正确，edits 返回空数组。",
].join("\n");

function buildUserPayload(
  raw: string,
  mode: "light" | "standard",
  protectedSpans: ProtectedSpan[],
  glossary: GlossaryEntry[],
  context: CleanContext | null,
): string {
  const payload: Dict = {
    mode,
    raw_text: raw,
    protected_spans: protectedSpans.map((s) => ({ start: s.start, end: s.end, text: s.text, kind: s.kind })),
    glossary: glossary.map((g) => ({ term: g.term, aliases: g.aliases, type: g.type, locked: g.locked })),
    context: context ? {
      app_mode: context.app_mode,
      language: context.language,
      input_before: context.input_before,
      input_after: context.input_after,
      selected_text: context.selected_text,
      recent_messages: context.recent_messages,
    } : null,
  };
  return JSON.stringify(payload);
}

/* ------------------------------------------------------------------ */
/* 模型调用                                                            */
/* ------------------------------------------------------------------ */

function polishTimeoutMs(): number {
  const n = Number(process.env["GM_SPEECH_POLISH_TIMEOUT_MS"] ?? "");
  return Number.isFinite(n) && n >= 100 ? Math.min(60000, Math.floor(n)) : DEFAULT_TIMEOUT_MS;
}

async function chatOnce(
  apiKey: string, apiUrl: string, apiModel: string,
  messages: Array<{ role: string; content: string }>, timeoutMs: number,
): Promise<string> {
  const payload: Dict = { model: apiModel, stream: false, messages };
  let resp: Response;
  try {
    resp = await fetch(apiUrl, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json; charset=utf-8",
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    const name = (e as Error)?.name || "";
    if (name === "TimeoutError" || name === "AbortError") throw new PolishFailure("timeout", "模型请求超时");
    throw new PolishFailure("network_error", (e as Error)?.message || "网络请求失败");
  }
  if (!resp.ok) throw new PolishFailure("http_error", `模型接口返回 HTTP ${resp.status}`);
  let data: Dict;
  try {
    data = await resp.json() as Dict;
  } catch {
    throw new PolishFailure("bad_response", "模型接口返回非 JSON");
  }
  const choices = Array.isArray(data["choices"]) ? data["choices"] as Dict[] : [];
  const msg = choices[0]?.["message"];
  const content = normalizeContent(msg && typeof msg === "object" ? (msg as Dict)["content"] : "");
  if (!content.trim()) throw new PolishFailure("empty_reply", "模型返回空内容");
  return content;
}

async function requestModelPayload(
  apiKey: string, apiUrl: string, apiModel: string,
  systemPrompt: string, userPayload: string, timeoutMs: number,
): Promise<ModelPayload> {
  const base: Array<{ role: string; content: string }> = [
    { role: "system", content: systemPrompt },
    { role: "user", content: userPayload },
  ];
  const first = await chatOnce(apiKey, apiUrl, apiModel, base, timeoutMs);
  const parsed = extractModelPayload(first);
  if (parsed) return parsed;
  // 仅一次 JSON 修复重试
  const repair: Array<{ role: string; content: string }> = [
    ...base,
    { role: "assistant", content: first.slice(0, 4000) },
    { role: "user", content: "上一条回复不是合法 JSON。请只输出符合约定结构的 JSON 对象，不要 Markdown 代码块或解释。" },
  ];
  const second = await chatOnce(apiKey, apiUrl, apiModel, repair, timeoutMs);
  const repaired = extractModelPayload(second);
  if (!repaired) throw new PolishFailure("invalid_json", "模型未返回合法 JSON");
  return repaired;
}

/* ------------------------------------------------------------------ */
/* 日志                                                                */
/* ------------------------------------------------------------------ */

function appendPolishLog(result: SpeechPolishResult, mode: string): void {
  try {
    const line = JSON.stringify({
      ts: new Date().toISOString(),
      request_id: result.request_id,
      mode,
      status: result.status,
      fallback_reason: result.fallback_reason,
      latency_ms: result.latency_ms,
      model: result.model,
      raw_len: result.raw.length,
      corrected_len: result.corrected.length,
      edit_count: result.edits.length,
      edit_types: result.edits.map((e) => e.type),
      edit_sources: result.edits.map((e) => e.source),
      warnings: result.warnings,
    });
    appendFileSync(join(DATA_DIR, LOG_FILE), `${line}\n`, "utf8");
  } catch {
    /* 日志失败不影响矫正结果 */
  }
}

/* ------------------------------------------------------------------ */
/* 公开入口                                                            */
/* ------------------------------------------------------------------ */

function parseMode(value: unknown): PolishMode {
  const s = String(value ?? "").trim().toLowerCase();
  if (s === "off" || s === "light" || s === "standard" || s === "deep") return s;
  return "standard";
}

function makeFallback(
  id: string, raw: string, reason: string, t0: number, model: string,
  warnings: string[], status: PolishStatus = "fallback",
): SpeechPolishResult {
  return {
    ok: true,
    request_id: id,
    text: raw,
    raw,
    corrected: raw,
    edits: [],
    overall_confidence: 0,
    status,
    fallback_reason: reason,
    latency_ms: Math.round(performance.now() - t0),
    model,
    warnings,
  };
}

/** 对一次语音转写结果执行 AI 矫正（Phase 1 内核）。 */
export async function correctSpeech(body: SpeechPolishRequest): Promise<SpeechPolishResult> {
  const t0 = performance.now();
  const rawInput = typeof body.raw_text === "string" ? body.raw_text : (typeof body.text === "string" ? body.text : "");
  const raw = rawInput.trim();
  const requestId = typeof body.request_id === "string" && body.request_id.trim()
    ? body.request_id.trim().slice(0, 80) : randomUUID();
  const mode = parseMode(body.mode);
  const warnings: string[] = [];
  const [apiKey, apiUrl, apiModel] = getApiConf("chat");

  if (!raw) {
    const res: SpeechPolishResult = makeFallback(requestId, "", "", t0, apiModel, warnings, "no_change");
    res.overall_confidence = 1;
    appendPolishLog(res, mode);
    return res;
  }
  if (raw.length > MAX_RAW_CHARS) {
    warnings.push("raw_too_long");
    const res = makeFallback(requestId, raw, "too_long", t0, apiModel, warnings);
    appendPolishLog(res, mode);
    return res;
  }
  if (mode === "off") {
    const res = makeFallback(requestId, raw, "", t0, apiModel, warnings, "no_change");
    res.overall_confidence = 1;
    appendPolishLog(res, mode);
    return res;
  }
  if (mode === "deep") {
    warnings.push("deep_not_supported_in_phase1");
    const res = makeFallback(requestId, raw, "unsupported_mode", t0, apiModel, warnings);
    appendPolishLog(res, mode);
    return res;
  }
  if (!apiKey) {
    const res = makeFallback(requestId, raw, "no_api_key", t0, apiModel, warnings);
    appendPolishLog(res, mode);
    return res;
  }
  if (hasSensitiveText(raw)) {
    warnings.push("sensitive_input_redacted");
    const res = makeFallback(requestId, raw, "sensitive_input", t0, apiModel, warnings);
    appendPolishLog(res, mode);
    return res;
  }

  const options = isDict(body.options) ? body.options : {};
  const allowContext = options["allow_context"] !== false;
  const ctx = buildCleanContext(body.context, allowContext, warnings);
  const fromCtx = ctx && isDict(body.context) ? normalizeGlossaryEntries(body.context["glossary"]) : [];
  const fromFile = loadGlossary();
  warnings.push(...fromFile.warnings);
  const glossaryEntries = mergeGlossaryEntries([...fromFile.entries, ...fromCtx]);
  const glossaryTop = retrieveGlossary(raw, glossaryEntries, MAX_GLOSSARY_INJECT).map((r) => r.entry);

  const deterministicEdits = planDeterministicEdits(raw, glossaryEntries);
  const protectedForModel = mergeProtectedSpans([
    ...buildProtectedSpans(raw, glossaryEntries),
    ...deterministicEdits.map((e) => ({
      start: e.start, end: e.end, kind: "deterministic_rule", text: raw.slice(e.start, e.end),
    })),
  ], raw);
  // 只注入与当前句子相关的 Top-K 词典；不把整本词典塞进 prompt
  const promptGlossary = glossaryTop;
  const userPayload = buildUserPayload(raw, mode, protectedForModel, promptGlossary, ctx);
  const timeoutMs = polishTimeoutMs();

  let model: ModelPayload;
  try {
    model = await requestModelPayload(apiKey, apiUrl, apiModel, SYSTEM_PROMPT, userPayload, timeoutMs);
  } catch (e) {
    const reason = e instanceof PolishFailure ? e.reason : "unknown_error";
    warnings.push(`model_failed:${reason}`);
    const res = makeFallback(requestId, raw, reason, t0, apiModel, warnings);
    appendPolishLog(res, mode);
    return res;
  }

  const validated = normalizeEdits(raw, model.edits, mode, buildProtectedSpans(raw, glossaryEntries), deterministicEdits, glossaryEntries);
  warnings.push(...validated.warnings);
  const allEdits = [...deterministicEdits, ...validated.edits].sort((a, b) => a.start - b.start || b.end - a.end);
  const corrected = allEdits.length ? applyEdits(raw, allEdits) : raw;
  const editConfidence = allEdits.length
    ? allEdits.reduce((sum, e) => sum + e.confidence, 0) / allEdits.length
    : (model.overallConfidence ?? 1);
  const overall = allEdits.length
    ? round3(clamp01(0.6 * editConfidence + 0.4 * (model.overallConfidence ?? editConfidence)))
    : 1;
  const status: PolishStatus = corrected !== raw ? "applied" : "no_change";
  const res: SpeechPolishResult = {
    ok: true,
    request_id: requestId,
    text: corrected,
    raw,
    corrected,
    edits: allEdits,
    overall_confidence: overall,
    status,
    fallback_reason: "",
    latency_ms: Math.round(performance.now() - t0),
    model: apiModel,
    warnings,
  };
  appendPolishLog(res, mode);
  return res;
}

/** 兼容旧调用方：只返回修正后的文本；任何异常返回裁剪后的原文。 */
export async function polishSpeech(textInput: unknown): Promise<string> {
  const text = String(textInput ?? "").trim();
  if (!text) return "";
  try {
    const res = await correctSpeech({ text });
    return res.text;
  } catch {
    return text;
  }
}
