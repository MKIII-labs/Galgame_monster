/**
 * 正文 → passage 级证据（P0）：对齐 app/search_evidence.py。
 *
 * 网页正文前几千字常常是导航 / 版权 / 推荐位。这里按标题与空行切块，
 * 按查询词命中数挑段落，保留原文行号，供提示词标注「第 x–y 行」，
 * 也为后续引用数字校验提供逐字引句。
 */
import { queryTerms } from "./searchRank.ts";

const HEAD_RE = /^\s{0,3}#{1,6}\s+\S/;
const SENT_RE = /(?<=[。！？!?；;])/;
const MAX_BLOCK = 700;

export interface EvidenceBlock {
  text: string;
  line_start: number;
  line_end: number;
}

export interface EvidenceItem {
  quote: string;
  line_start: number;
  line_end: number;
  score: number;
}

function asStr(v: unknown): string {
  return v === null || v === undefined ? "" : String(v);
}

/** 超长段落按句子切成 ~500 字的小块；行号沿用原行（页面通常一个段落一行）。 */
function splitOversize(text: string, lineNo: number): EvidenceBlock[] {
  const parts = text.split(SENT_RE).map((p) => p.trim()).filter(Boolean);
  const out: string[] = [];
  let buf = "";
  for (const p of parts) {
    if (buf && buf.length + p.length > 500) {
      out.push(buf);
      buf = p;
    } else {
      buf = buf ? (buf + " " + p).trim() : p;
    }
  }
  if (buf) out.push(buf);
  return out.map((x) => ({ text: x, line_start: lineNo, line_end: lineNo }));
}

/** 按标题 / 空行切块，返回 [{text, line_start, line_end}]。 */
function blocks(text: unknown): EvidenceBlock[] {
  const lines = asStr(text).split(/\r?\n/);
  const out: EvidenceBlock[] = [];
  let cur: string[] = [];
  let start = 0;

  const flush = (): void => {
    if (!cur.length) return;
    const body = cur.join("\n").trim();
    if (body) {
      if (body.length > MAX_BLOCK) out.push(...splitOversize(body, start));
      else out.push({ text: body, line_start: start, line_end: start + cur.length - 1 });
    }
    cur = [];
    start = 0;
  };

  lines.forEach((line, idx) => {
    const i = idx + 1;
    if (!line.trim()) {
      flush();
      return;
    }
    if (HEAD_RE.test(line) && cur.length) flush();
    if (!cur.length) start = i;
    cur.push(line);
  });
  flush();
  // 不合并短块：导航块本身没有查询词，排序时会自然沉底；
  // 合并反而会把「标题 + 正文」的行号糊在一起。
  return out;
}

function scoreBlock(block: EvidenceBlock, terms: Set<string>): number {
  const text = block.text.toLowerCase();
  if (!terms.size) return 1;
  let hit = 0;
  for (const t of terms) if (t && text.includes(t)) hit += 1;
  // 命中数为主，块长度做轻微加权（太短的块信息量不足）
  return hit * 10 + Math.min(text.length, 900) / 900;
}

/** 返回 [content, evidence]；content 供提示词用，evidence 带逐字引句与行号。 */
export function extractEvidence(
  text: unknown,
  query: unknown,
  maxChars: unknown = 2500,
  maxPassages: unknown = 3,
): [string, EvidenceItem[]] {
  const raw = asStr(text);
  if (!raw.trim()) return ["", []];
  let chars = Math.trunc(Number(maxChars ?? 2500));
  if (!Number.isFinite(chars)) chars = 2500;
  chars = Math.max(400, chars);
  let passages = Math.trunc(Number(maxPassages ?? 3));
  if (!Number.isFinite(passages)) passages = 3;
  passages = Math.max(1, Math.min(passages, 6));

  const terms = queryTerms(query);
  const list = blocks(raw);
  const scored = [...list].sort((a, b) => scoreBlock(b, terms) - scoreBlock(a, terms) || a.line_start - b.line_start);
  const picked: EvidenceBlock[] = [];
  let used = 0;
  for (const b of scored) {
    if (picked.length && used + b.text.length + 2 > chars) continue;
    picked.push(b);
    used += b.text.length + 2;
    if (picked.length >= passages) break;
  }
  if (!picked.length) {
    const content = raw.slice(0, chars);
    return [content, [{ quote: content.slice(0, 600), line_start: 1, line_end: 1, score: 0 }]];
  }
  picked.sort((a, b) => a.line_start - b.line_start);
  const content = picked.map((b) => b.text).join("\n\n").slice(0, chars);
  const evidence = picked.slice(0, 4).map((b) => ({
    quote: b.text.slice(0, 600),
    line_start: b.line_start,
    line_end: b.line_end,
    score: Math.round(scoreBlock(b, terms) * 100) / 100,
  }));
  return [content, evidence];
}
