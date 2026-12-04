/**
 * 会话事实账本：从工作记忆的「文件与命令」章节提取稳定事实，
 * 在增量更新时对比前后值，找出被改写的条目。
 *
 * 目的不是替代工作记忆，而是给下一轮一个很短、明确的「哪些事实变了」提示，
 * 避免摘要 / 记忆 / 历史对话里同时存在两套说法。
 */
type Dict = Record<string, unknown>;

export interface SessionFact {
  key: string;
  value: string;
}

export interface FactConflict {
  key: string;
  before: string;
  after: string;
  at: number;
}

const MAX_FACTS = 200;
const MAX_CONFLICTS = 8;
const FACT_SECTION = /文件|命令/;

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function factParts(line: string): { key: string; value: string } {
  const body = line.replace(/^[-*]\s+/, "").trim();
  if (!body) return { key: "", value: "" };
  for (const sep of ["：", ":"]) {
    const i = body.indexOf(sep);
    if (i < 6) continue;
    const key = oneLine(body.slice(0, i)).slice(0, 80);
    const value = oneLine(body.slice(i + 1)) || oneLine(body);
    return { key, value };
  }
  const code = /`([^`]+)`/.exec(body);
  if (code && code[1].trim().length >= 3) {
    return { key: code[1].trim().slice(0, 80), value: oneLine(body) };
  }
  return { key: oneLine(body).slice(0, 48), value: oneLine(body) };
}

/** 只从「文件与命令」类章节提取，避免把目标 / 偏好当成会冲突的事实。 */
export function extractFacts(text: unknown): SessionFact[] {
  const out: SessionFact[] = [];
  let inSection = false;
  for (const raw of String(text ?? "").split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith("## ")) {
      inSection = FACT_SECTION.test(line.slice(3));
      continue;
    }
    if (!inSection || !line || line.startsWith("#")) continue;
    if (line.length < 8) continue;
    const { key, value } = factParts(line);
    if (!key || value.length < 2) continue;
    out.push({ key, value: value.slice(0, 300) });
    if (out.length >= MAX_FACTS) break;
  }
  return out;
}

/** 找出同一个 key 被改写的条目（只报值真的变了）。 */
export function diffFacts(
  before: SessionFact[], after: SessionFact[], at = Date.now() / 1000,
): FactConflict[] {
  const old = new Map(before.map((f) => [f.key, f.value]));
  const out: FactConflict[] = [];
  for (const f of after) {
    const prev = old.get(f.key);
    if (prev === undefined || prev === f.value) continue;
    out.push({ key: f.key, before: prev, after: f.value, at });
    if (out.length >= MAX_CONFLICTS) break;
  }
  return out;
}

function asFacts(v: unknown): SessionFact[] {
  if (!Array.isArray(v)) return [];
  const out: SessionFact[] = [];
  for (const raw of v) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const row = raw as Dict;
    const key = String(row["key"] ?? "").trim();
    const value = String(row["value"] ?? "").trim();
    if (key && value) out.push({ key, value });
  }
  return out;
}

/** 下一轮提示：最近 24 小时内被改写的事实，最多 5 条。 */
export function conflictBlock(s: Dict | null, nowSec = Date.now() / 1000): string {
  const v = (s ?? {})["session_memory_conflicts"];
  if (!Array.isArray(v) || !v.length) return "";
  const rows = v
    .filter((x): x is Dict => Boolean(x) && typeof x === "object" && !Array.isArray(x))
    .filter((x) => nowSec - Number(x["at"] ?? 0) <= 86400)
    .slice(0, 5);
  if (!rows.length) return "";
  const lines = rows.map((x) =>
    `- ${String(x["key"] ?? "")}：${String(x["before"] ?? "")} → ${String(x["after"] ?? "")}`);
  return "【记忆更新（同一事实以最新为准）】\n" + lines.join("\n");
}

export { asFacts };
