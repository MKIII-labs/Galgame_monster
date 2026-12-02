/**
 * 引用语义校验（P2，可选）：小模型判断 claim 是否被引用证据支持。
 * 对齐 app/search_verify.py。
 *
 * 只在设置里打开 `search_cite_nli` 时调用；默认关闭，避免每次带引用的回答
 * 都多一次模型调用。解析失败 / 模型不可用时返回空列表（不阻断回答）。
 */
import { getApiConf, loadConfig } from "./config.ts";
import { quickChat } from "./llm/quick.ts";

type Dict = Record<string, unknown>;

export const MAX_CLAIMS = 5;
export const MAX_EVIDENCE = 800;

const PROMPT = [
  "你是引用核对器。给定若干条 claim 与它引用的来源原文片段，判断每条 claim 是否被原文支持。",
  "只输出 JSON 数组，不要解释，不要 Markdown 围栏：",
  '[{"i":1,"ok":true,"why":"原文直接写了..."},{"i":2,"ok":false,"why":"原文没有这个数字"}]',
  "判据：",
  "- 原文没有的数字 / 版本 / 价格 / 结论 → ok=false；",
  "- 原文是概括性表述、claim 没有歪曲 → ok=true；",
  "- 拿不准 → ok=false（宁可让模型改引，也不要放过无依据结论）。",
].join("\n");

export interface Verdict {
  i: number;
  ok: boolean;
  why: string;
}

function asStr(v: unknown): string {
  return v === null || v === undefined ? "" : String(v);
}

function extractJson(text: unknown): unknown {
  const s = asStr(text).trim().replace(/^```(?:json)?\s*|\s*```$/gi, "");
  const a = s.indexOf("[");
  const b = s.lastIndexOf("]");
  if (a < 0 || b <= a) return null;
  try {
    return JSON.parse(s.slice(a, b + 1)) as unknown;
  } catch {
    return null;
  }
}

/** 把模型输出解析成 [{i, ok, why}]；无法解析返回 []。 */
export function parseVerdicts(text: unknown, n: number): Verdict[] {
  const arr = extractJson(text);
  if (!Array.isArray(arr)) return [];
  const out: Verdict[] = [];
  for (const row of arr) {
    if (!row || typeof row !== "object" || Array.isArray(row)) continue;
    const r = row as Dict;
    const raw = r["i"];
    let i: number;
    if (typeof raw === "number" && Number.isFinite(raw)) {
      i = Math.trunc(raw);
    } else if (typeof raw === "string" && /^\s*[+-]?\d+\s*$/.test(raw)) {
      i = Number.parseInt(raw.trim(), 10);
    } else {
      continue;
    }
    if (i < 1 || i > n) continue;
    let ok = r["ok"];
    if (typeof ok === "string") {
      ok = ["true", "1", "yes", "ok", "支持"].includes(ok.trim().toLowerCase());
    }
    out.push({ i, ok: Boolean(ok), why: asStr(r["why"]).slice(0, 200) });
  }
  return out;
}

type ChatFn = (messages: Dict[], maxTokens: number) => Promise<string>;

async function defaultChat(messages: Dict[], maxTokens = 600): Promise<string> {
  try {
    const cfg = loadConfig();
    const [key, url, model] = getApiConf("chat", cfg);
    if (!key || !url) return "";
    return await quickChat({
      apiKey: key,
      apiUrl: url,
      apiModel: model,
      messages,
      maxTokens,
      source: "search-nli",
      timeoutSec: 20, // 对齐 Python 的读超时 (6, 20)
      tries: 1,
      useCache: false,
      useLight: true,
      cfg,
    });
  } catch {
    return "";
  }
}

/** items: [{i, claim, evidence}]；返回 [{i, ok, why}]。失败返回 []。 */
export async function verify(items: unknown[], chat: ChatFn | null = null): Promise<Verdict[]> {
  const rows: Array<{ i: number; claim: string; evidence: string }> = [];
  for (const it of (items ?? []).slice(0, MAX_CLAIMS)) {
    if (!it || typeof it !== "object" || Array.isArray(it)) continue;
    const row = it as Dict;
    const claim = asStr(row["claim"]);
    if (!claim.trim()) continue;
    rows.push({
      i: rows.length + 1,
      claim: claim.slice(0, 400),
      evidence: asStr(row["evidence"]).slice(0, MAX_EVIDENCE),
    });
  }
  if (!rows.length) return [];
  const messages: Dict[] = [
    { role: "system", content: PROMPT },
    { role: "user", content: JSON.stringify(rows) },
  ];
  let raw: string;
  try {
    raw = await (chat ?? defaultChat)(messages, 600);
  } catch {
    return [];
  }
  return parseVerdicts(raw, rows.length);
}
