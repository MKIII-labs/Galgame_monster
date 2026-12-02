/**
 * 联网搜索运行指标（P2）：JSONL 追加 + 汇总 P50/P95。
 * 对齐 app/search_stats.py。
 *
 * 只记录次数 / 延迟 / 命中 / 抓取条数，不记录 query 正文，避免把用户问题落盘。
 */
import {
  appendFileSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { DATA_DIR } from "@gm/shared";

type Dict = Record<string, unknown>;

export const FILE = join(DATA_DIR, "cache", "search_stats.jsonl");
export const MAX_BYTES = 2 * 1024 * 1024;

/** Python 的 round：.5 时取偶数，保证百分位索引和 Python 一致。 */
function pyRound(x: number): number {
  const floor = Math.floor(x);
  const diff = x - floor;
  if (Math.abs(diff - 0.5) < 1e-12) return floor % 2 === 0 ? floor : floor + 1;
  return Math.round(x);
}

function roundTo(x: number, digits: number): number {
  const p = 10 ** digits;
  return pyRound(x * p) / p;
}

/** 追加一条指标；写失败不能影响搜索。 */
export function record(entry: unknown): void {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return;
  const e: Dict = { ...(entry as Dict) };
  if (e["ts"] === undefined) e["ts"] = Date.now() / 1000;
  const line = JSON.stringify(e);
  try {
    mkdirSync(dirname(FILE), { recursive: true });
    appendFileSync(FILE, line + "\n", "utf8");
    if (statSync(FILE).size > MAX_BYTES) prune();
  } catch {
    /* 指标失败不能影响搜索 */
  }
}

/** 文件过大时只留最近 3000 条。 */
export function prune(): void {
  try {
    const lines = readFileSync(FILE, "utf8").split(/\r?\n/);
    const keep = lines.slice(-3000);
    const tmp = FILE + ".tmp";
    writeFileSync(tmp, keep.join("\n"), "utf8");
    renameSync(tmp, FILE);
  } catch {
    /* ignore */
  }
}

export function load(): Dict[] {
  try {
    const rows: Dict[] = [];
    for (const raw of readFileSync(FILE, "utf8").split(/\r?\n/)) {
      const line = raw.trim();
      if (!line) continue;
      try {
        const obj = JSON.parse(line) as unknown;
        if (obj && typeof obj === "object" && !Array.isArray(obj)) rows.push(obj as Dict);
      } catch {
        continue;
      }
    }
    return rows;
  } catch {
    return [];
  }
}

function pct(values: number[], p: number): number {
  if (!values.length) return 0;
  const vals = [...values].sort((a, b) => a - b);
  const idx = Math.min(vals.length - 1, Math.max(0, Math.trunc(pyRound((p / 100) * (vals.length - 1)))));
  return vals[idx];
}

function intOf(value: unknown): number | null {
  const n = Number(value ?? 0);
  return Number.isFinite(n) ? Math.trunc(n) : null;
}

export interface StatsSummary {
  count: number;
  p50_ms: number;
  p95_ms: number;
  avg_hits: number;
  avg_fetched: number;
  research_ratio: number;
  empty_rate: number;
}

export function summary(entries: unknown[] | null = null): StatsSummary {
  const rows = (entries === null || entries === undefined ? load() : entries)
    .filter((r): r is Dict => Boolean(r) && typeof r === "object" && !Array.isArray(r));
  if (!rows.length) {
    return {
      count: 0, p50_ms: 0, p95_ms: 0, avg_hits: 0,
      avg_fetched: 0, research_ratio: 0, empty_rate: 0,
    };
  }
  const ms: number[] = [];
  const hits: number[] = [];
  const fetched: number[] = [];
  let research = 0;
  let empty = 0;
  for (const r of rows) {
    const v = intOf(r["ms"]);
    if (v !== null) ms.push(v);
    const h = intOf(r["hits"]) ?? 0;
    hits.push(h);
    if (h <= 0) empty += 1;
    fetched.push(intOf(r["fetched"]) ?? 0);
    if (r["research"]) research += 1;
  }
  const n = rows.length;
  return {
    count: n,
    p50_ms: pct(ms, 50),
    p95_ms: pct(ms, 95),
    avg_hits: roundTo(hits.reduce((a, b) => a + b, 0) / n, 2),
    avg_fetched: roundTo(fetched.reduce((a, b) => a + b, 0) / n, 2),
    research_ratio: roundTo(research / n, 3),
    empty_rate: roundTo(empty / n, 3),
  };
}
