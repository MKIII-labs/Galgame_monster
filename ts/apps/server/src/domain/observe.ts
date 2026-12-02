/**
 * 通用观测：把「做过什么、结果如何」记成带时间的事件，供模型按需查询。
 * 对齐 app/observe.py：不绑定领域，数学答题 / 聊天自述 / 工具反馈写同一张表。
 */
import { randomBytes } from "node:crypto";
import { getDb, initDb } from "./db.ts";
import { pyDumps } from "./llm/providers.ts";
import { pyRound } from "./tokens.ts";

type Dict = Record<string, unknown>;

export const MAX_SUBJECT = 40;
export const MAX_TOPIC = 60;
export const MAX_VALUE = 2000;
export const MAX_EVIDENCE = 600;
export const DEFAULT_DAYS = 14;
export const MAX_ROWS = 200;
export const PRUNE_DAYS = 180;
const PRUNE_EVERY = 3600;
let lastPrune = 0;

function clip(value: unknown, limit: number): string {
  return String(value ?? "").trim().slice(0, limit);
}

function dumps(value: unknown): string {
  if (typeof value === "string") return value;
  return pyDumps(value ?? {});
}

function loads(raw: unknown): Dict {
  try {
    const data = JSON.parse(String(raw ?? "{}")) as unknown;
    return data && typeof data === "object" && !Array.isArray(data) ? (data as Dict) : {};
  } catch {
    return {};
  }
}

function pyInt(v: unknown, fallback: number): number {
  if (typeof v === "number" && Number.isFinite(v)) return Math.trunc(v);
  if (typeof v === "string" && /^[+-]?\d+$/.test(v.trim())) return parseInt(v.trim(), 10);
  return fallback;
}

function rowOf(item: Dict, now: number): unknown[] {
  return [
    "o_" + randomBytes(6).toString("hex"),
    clip(item["session_id"], 64),
    clip(item["source"], 24) || "chat",
    clip(item["subject"], MAX_SUBJECT),
    clip(item["kind"], 24) || "attempt",
    clip(item["topic"], MAX_TOPIC),
    clip(dumps(item["value"]), MAX_VALUE) || "{}",
    clip(item["evidence"], MAX_EVIDENCE),
    now,
  ];
}

/** 写一条观测；失败返回 false（不能影响主流程）。 */
export function record(item: Dict): boolean {
  return recordMany([{ ...item }]);
}

/** 批量写入。 */
export function recordMany(items: unknown): boolean {
  const rows = (Array.isArray(items) ? items : [])
    .filter((it): it is Dict => !!it && typeof it === "object" && !Array.isArray(it))
    .map((it) => rowOf(it, Date.now() / 1000));
  if (!rows.length) return false;
  try {
    initDb();
    const db = getDb();
    const stmt = db.prepare(
      "INSERT INTO observations"
      + " (id, session_id, source, subject, kind, topic, value, evidence, created_at)"
      + " VALUES (?,?,?,?,?,?,?,?,?)",
    );
    const tx = db.transaction(() => {
      for (const r of rows) stmt.run(...(r as never[]));
    });
    tx();
    maybePrune();
    return true;
  } catch (e) {
    console.log(`[观测] 写入失败：${(e as Error).message}`);
    return false;
  }
}

/** 按时间倒序取事件；subject / topic 是精确匹配。 */
export function recent(
  daysIn: unknown = DEFAULT_DAYS,
  subjectIn: unknown = "",
  topicIn: unknown = "",
  limitIn: unknown = MAX_ROWS,
): Dict[] {
  let days = pyInt(daysIn, DEFAULT_DAYS);
  let limit = pyInt(limitIn, MAX_ROWS);
  days = Math.max(1, Math.min(days, 365));
  limit = Math.max(1, Math.min(limit, MAX_ROWS));
  const subject = String(subjectIn ?? "").trim();
  const topic = String(topicIn ?? "").trim();
  let sql = "SELECT id, session_id, source, subject, kind, topic, value, evidence, created_at"
    + " FROM observations WHERE created_at >= ?";
  const args: unknown[] = [Date.now() / 1000 - days * 86400];
  if (subject) {
    sql += " AND subject = ?";
    args.push(clip(subject, MAX_SUBJECT));
  }
  if (topic) {
    sql += " AND topic = ?";
    args.push(clip(topic, MAX_TOPIC));
  }
  sql += " ORDER BY created_at DESC LIMIT ?";
  args.push(limit);
  try {
    initDb();
    return getDb().query(sql).all(...(args as never[])) as Dict[];
  } catch (e) {
    console.log(`[观测] 查询失败：${(e as Error).message}`);
    return [];
  }
}

export function query(days = DEFAULT_DAYS, subject = "", topic = "", limit = 50): Dict {
  const rows = recent(days, subject, topic, limit);
  return { days, count: rows.length, items: rows };
}

/** 按学科 / 主题聚合成结构化数据（学习观测面板用）。 */
export function summary(
  daysIn: unknown = DEFAULT_DAYS,
  subject: unknown = "",
  topic: unknown = "",
  limit: unknown = MAX_ROWS,
): Dict {
  const days = Math.max(1, Math.min(pyInt(daysIn, DEFAULT_DAYS), 365));
  const rows = recent(daysIn, subject, topic, limit);
  const groups = new Map<string, Dict>();
  for (const r of rows) {
    const sub = String(r["subject"] ?? "");
    const top = String(r["topic"] ?? "");
    const key = sub + "\u0000" + top;
    let g = groups.get(key);
    if (!g) {
      g = {
        subject: sub, topic: top, attempts: 0, graded: 0, correct: 0,
        last: 0, sources: {} as Dict,
      };
      groups.set(key, g);
    }
    g["attempts"] = Number(g["attempts"]) + 1;
    g["last"] = Math.max(Number(g["last"]), Number(r["created_at"] ?? 0) || 0);
    const src = String(r["source"] ?? "") || "chat";
    const sources = g["sources"] as Dict;
    sources[src] = Number(sources[src] ?? 0) + 1;
    const data = loads(r["value"]);
    if (typeof data["correct"] === "boolean") {
      g["graded"] = Number(g["graded"]) + 1;
      if (data["correct"]) g["correct"] = Number(g["correct"]) + 1;
    }
  }
  const ordered = [...groups.values()].sort((a, b) => {
    const la = Number(a["last"]);
    const lb = Number(b["last"]);
    if (la !== lb) return lb - la;
    return Number(b["attempts"]) - Number(a["attempts"]);
  });
  for (const g of ordered) {
    const graded = Number(g["graded"]);
    g["accuracy"] = graded ? pyRound((100 * Number(g["correct"])) / graded) : null;
  }
  const graded = ordered.reduce((s, g) => s + Number(g["graded"]), 0);
  const correct = ordered.reduce((s, g) => s + Number(g["correct"]), 0);
  const subjects = new Set(
    ordered.map((g) => String(g["subject"] ?? "")).filter(Boolean),
  );
  return {
    days,
    count: rows.length,
    subjects: subjects.size,
    graded,
    correct,
    accuracy: graded ? pyRound((100 * correct) / graded) : null,
    last: ordered.length ? Math.max(...ordered.map((g) => Number(g["last"]))) : 0,
    groups: ordered,
    items: rows,
  };
}

/** 压缩成给模型的几行摘要。 */
export function brief(
  queryText = "",
  days = DEFAULT_DAYS,
  maxTopics = 3,
  maxChars = 320,
): string {
  const rows = recent(days, "", "", MAX_ROWS);
  if (!rows.length) return "";
  const groups = new Map<string, Dict>();
  for (const r of rows) {
    const sub = String(r["subject"] ?? "");
    const top = String(r["topic"] ?? "");
    const key = sub + "\u0000" + top;
    let g = groups.get(key);
    if (!g) {
      g = { subject: sub, topic: top, attempts: 0, graded: 0, correct: 0, last: 0 };
      groups.set(key, g);
    }
    g["attempts"] = Number(g["attempts"]) + 1;
    g["last"] = Math.max(Number(g["last"]), Number(r["created_at"] ?? 0) || 0);
    const data = loads(r["value"]);
    if (typeof data["correct"] === "boolean") {
      g["graded"] = Number(g["graded"]) + 1;
      if (data["correct"]) g["correct"] = Number(g["correct"]) + 1;
    }
  }
  const q = String(queryText ?? "");
  const rank = (g: Dict): [number, number, number] => {
    const hit = q && ((g["subject"] && String(g["subject"]).includes(q))
      || (g["topic"] && String(g["topic"]).includes(q))) ? 1 : 0;
    return [hit, Number(g["attempts"]), Number(g["last"])];
  };
  const items = [...groups.values()].sort((a, b) => {
    const ra = rank(a);
    const rb = rank(b);
    for (let i = 0; i < 3; i += 1) {
      if (ra[i] !== rb[i]) return rb[i] - ra[i];
    }
    return 0;
  });
  const lines = [`【相关观测 · 近 ${Math.max(1, pyInt(days, DEFAULT_DAYS))} 天】`];
  for (const g of items.slice(0, Math.max(1, pyInt(maxTopics, 3)))) {
    const name = [g["subject"], g["topic"]].filter(Boolean).join(" / ") || "未分类";
    const graded = Number(g["graded"]);
    if (graded) {
      const rate = pyRound((100 * Number(g["correct"])) / Math.max(1, graded));
      lines.push(`${name}：${Number(g["attempts"])} 次，对 ${Number(g["correct"])}（${rate}%）`);
    } else {
      lines.push(`${name}：${Number(g["attempts"])} 条记录`);
    }
  }
  let text = lines.join("\n");
  if (items.reduce((s, g) => s + Number(g["graded"]), 0) < 3) {
    text += "\n（样本少于 3 次，结论仅供参考）";
  }
  return text.slice(0, maxChars);
}

/** 清理过期观测。失败静默。 */
export function prune(days = PRUNE_DAYS): boolean {
  try {
    const cutoff = Date.now() / 1000 - Math.max(1, pyInt(days, PRUNE_DAYS)) * 86400;
    initDb();
    getDb().query("DELETE FROM observations WHERE created_at < ?").run(cutoff);
    return true;
  } catch (e) {
    console.log(`[观测] 清理失败：${(e as Error).message}`);
    return false;
  }
}

/** 每小时最多清理一次，避免每次写入都扫表。 */
function maybePrune(): void {
  const now = Date.now() / 1000;
  if (now - lastPrune < PRUNE_EVERY) return;
  lastPrune = now;
  prune();
}
