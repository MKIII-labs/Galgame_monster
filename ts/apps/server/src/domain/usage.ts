/**
 * Token 用量流水与统计
 *
 * 流水存 SQLite（usage_events）；旧版 JSONL / 归档在首次启动时一次性导入，原文件保留。
 * 统计查询全部走 SQLite 聚合列 + 索引（不再逐条读取 data JSON），并对结果做短缓存；
 * 明细 / 导出按需分页，旧 JSONL 归档只参与汇总，不进入「最近调用」明细。
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { pyRound, pyRoundTo } from "./tokens.ts";
import { isDict as isDictLocal, pad2 } from "@gm/shared/util";
import { logStorageFailure } from "./logger.ts";
import { db, databaseFile } from "./db.ts";
type Dict = Record<string, unknown>;
const UNKNOWN_ENDPOINT = "未记录端点";
const UNKNOWN_MODEL = "未知模型";
const LEGACY_USAGE = "token_usage.jsonl";
const LEGACY_ARCHIVE = "token_usage.archive.jsonl";
const LEGACY_MARK = "legacy_jsonl_imported";
const EMPTY_SESSION = "__empty__";
let legacyCheckedFor = "";
function legacyPath(name: string): string {
  return resolve(dirname(databaseFile()), name);
}
function parseJsonl(path: string): Dict[] {
  let text = "";
  try {
    if (!existsSync(path)) return [];
    text = readFileSync(path, "utf8");
  } catch (e) {
    console.log(`[用量] 读取旧流水失败：${(e as Error).message}`);
    return [];
  }
  const rows: Dict[] = [];
  for (const line of text.split(/\r?\n/)) {
    const body = line.trim();
    if (!body) continue;
    try {
      const row = JSON.parse(body) as Dict;
      if (row && typeof row === "object" && !Array.isArray(row)) rows.push(row);
    } catch {
      /* 跳过坏行 */
    }
  }
  return rows;
}
function intOrZero(v: unknown): number {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? Math.trunc(n) : 0;
}
interface UsageCols {
  source: string; session_id: string; model: string;
  prompt: number; completion: number; total: number; cached: number;
  api: string; endpoint: string;
}
/** 把一条流水统一成 SQLite 聚合列；旧记录缺 total 时用输入+输出补齐。 */
function normalizeCols(entry: Dict, sourceFallback = "chat", sessionFallback = "", modelFallback = ""): UsageCols {
  const source = String(entry["source"] ?? sourceFallback ?? "chat").trim() || "chat";
  const prompt = intOrZero(entry["prompt"]);
  const completion = intOrZero(entry["completion"]);
  let total = intOrZero(entry["total"]);
  if (total <= 0 && prompt + completion > 0) total = prompt + completion;
  const cached = intOrZero(entry["cached"]);
  const explicitApi = String(entry["api"] ?? "").trim();
  const api = explicitApi || (source === "vision" ? "vision" : "chat");
  return {
    source,
    session_id: String(entry["session_id"] ?? sessionFallback ?? "").trim(),
    model: String(entry["model"] ?? modelFallback ?? "").trim() || UNKNOWN_MODEL,
    prompt, completion, total, cached, api,
    endpoint: String(entry["endpoint"] ?? "").trim(),
  };
}
function readMeta(key: string): Dict | null {
  try {
    const row = db().query("SELECT value FROM usage_meta WHERE key=?").get(key) as Dict | null;
    if (!row) return null;
    const parsed = JSON.parse(String(row["value"] ?? "{}")) as unknown;
    return isDictLocal(parsed) ? parsed as Dict : null;
  } catch {
    return null;
  }
}
function writeMeta(key: string, val: Dict): void {
  try {
    db().query("INSERT OR REPLACE INTO usage_meta(key,value) VALUES(?,?)").run(key, JSON.stringify(val));
  } catch {
    /* meta 写失败不影响统计 */
  }
}
function bumpUsageRev(): void {
  usageRev += 1;
  TODAY_CACHE.at = 0;
  if (QUERY_CACHE.size > 32) QUERY_CACHE.clear();
}
/** 首次启动把旧 JSONL 流水 / 归档一次性导入 SQLite；文件保留作只读备份。 */
export function importLegacyUsage(): void {
  try {
    const d = db();
    const marked = d.query("SELECT value FROM usage_meta WHERE key=?").get(LEGACY_MARK);
    if (marked) return;
    const count = d.query("SELECT COUNT(*) AS n FROM usage_events").get() as Dict | null;
    let importedEvents = 0;
    let importedMissingApi = 0;
    if (Number(count?.["n"] ?? 0) === 0) {
      const events = parseJsonl(legacyPath(LEGACY_USAGE));
      const ins = d.prepare("INSERT INTO usage_events(ts,source,session_id,model,prompt,completion,total,cached,api,endpoint,data) VALUES(?,?,?,?,?,?,?,?,?,?,?)");
      d.transaction(() => {
        for (const e of events) {
          const ts = Number(e["ts"] ?? 0);
          const c = normalizeCols(e);
          if (!String(e["api"] ?? "").trim()) importedMissingApi += 1;
          ins.run(Number.isFinite(ts) && ts > 0 ? ts : Date.now() / 1000, c.source, c.session_id,
            c.model, c.prompt, c.completion, c.total, c.cached, c.api, c.endpoint, JSON.stringify(e));
          importedEvents += 1;
        }
      })();
      const archived = parseJsonl(legacyPath(LEGACY_ARCHIVE));
      const insArchive = d.prepare("INSERT INTO usage_archive(bucket,data) VALUES(?,?)");
      d.transaction(() => {
        for (const a of archived) insArchive.run(String(a["bucket"] ?? ""), JSON.stringify(a));
      })();
    }
    if (importedEvents) {
      const prev = readMeta("usage_backfill_v1") || {};
      writeMeta("usage_backfill_v1", {
        at: Date.now(),
        rows: intOrZero(prev["rows"]) + importedEvents,
        missing_api: intOrZero(prev["missing_api"]) + importedMissingApi,
      });
    }
    d.query("INSERT OR REPLACE INTO usage_meta(key,value) VALUES(?,?)").run(LEGACY_MARK, String(Date.now() / 1000));
    bumpUsageRev();
  } catch (e) {
    logStorageFailure("usage", e);
  }
}
function ensureLegacy(): void {
  const file = databaseFile();
  if (legacyCheckedFor === file) return;
  legacyCheckedFor = file;
  importLegacyUsage();
}
export function roundsForTurn(doneAt: unknown, rounds = 0, opts: { window?: number; sessionId?: string } = {},): unknown[] {
  const win = opts.window ?? 8.0;
  const done = Number(doneAt ?? 0);
  if (!Number.isFinite(done) || done <= 0) return [];
  ensureLegacy();
  const params: Array<string | number> = [done - win, done + win];
  let sql = "SELECT data FROM usage_events WHERE ts BETWEEN ? AND ? AND source='chat'";
  if (opts.sessionId) {
    sql += " AND (session_id='' OR session_id=?)";
    params.push(String(opts.sessionId));
  }
  sql += " ORDER BY ts DESC, id DESC LIMIT 200";
  let rows: Dict[] = [];
  try {
    rows = db().query(sql).all(...params) as Dict[];
  } catch {
    return [];
  }
  for (const r of rows) {
    let e: Dict;
    try {
      e = JSON.parse(String(r["data"] ?? "{}")) as Dict;
    } catch {
      continue;
    }
    const ts = Number(e["ts"] ?? 0);
    if (!Number.isFinite(ts) || Math.abs(ts - done) > win) continue;
    const t = e["timing"];
    if (!t || typeof t !== "object" || Array.isArray(t)) continue;
    const tt = t as Dict;
    if (rounds) {
      const r2 = Number(tt["rounds"] ?? 0);
      if (Number.isFinite(r2) && r2 !== Math.trunc(rounds)) continue;
    }
    const rd = tt["rounds_detail"];
    if (Array.isArray(rd) && rd.length) return rd;
  }
  return [];
}
export function endpointOf(url: unknown): string {
  try {
    const u = new URL(String(url ?? "").trim());
    const host = String(u.host ?? "").toLowerCase();
    return host || UNKNOWN_ENDPOINT;
  } catch {
    return UNKNOWN_ENDPOINT;
  }
}
export function usageCounts(u: unknown): Dict | null {
  if (!u || typeof u !== "object" || Array.isArray(u)) return null;
  const row = u as Dict;
  if (!Object.keys(row).length) return null;
  const i = (v: unknown): number => {
    const n = Number(v ?? 0);
    return Number.isFinite(n) ? Math.trunc(n) : 0;
  };
  const p = i(row["prompt_tokens"] || row["input_tokens"]);
  const c = i(row["completion_tokens"] || row["output_tokens"]);
  const d = row["prompt_tokens_details"];
  const cached = i(row["prompt_cache_hit_tokens"])
    || i(d && typeof d === "object" && !Array.isArray(d) ? (d as Dict)["cached_tokens"] : 0);
  return { prompt: p, completion: c, total: i(row["total_tokens"]) || p + c, cached };
}
export function recordUsage(entry: Dict): void {
  try {
    ensureLegacy();
    const raw = Number(entry["ts"] ?? 0);
    const ts = Number.isFinite(raw) && raw > 0 ? raw : Date.now() / 1000;
    const c = normalizeCols(entry);
    db().query("INSERT INTO usage_events(ts,source,session_id,model,prompt,completion,total,cached,api,endpoint,data) VALUES(?,?,?,?,?,?,?,?,?,?,?)")
      .run(ts, c.source, c.session_id, c.model, c.prompt, c.completion, c.total, c.cached, c.api, c.endpoint, JSON.stringify(entry));
    bumpUsageRev();
  } catch (e) {
    logStorageFailure("usage", e);
  }
}
function loadUsageRows(table: string, order: string): Dict[] {
  ensureLegacy();
  let rows: Dict[] = [];
  try {
    rows = db().query(`SELECT data FROM ${table} ORDER BY ${order}`).all() as Dict[];
  } catch {
    return [];
  }
  const out: Dict[] = [];
  for (const r of rows) {
    try {
      const row = JSON.parse(String(r["data"] ?? "{}")) as Dict;
      if (row && typeof row === "object" && !Array.isArray(row)) out.push(row);
    } catch {
      /* 跳过坏行 */
    }
  }
  return out;
}
export function loadArchivedUsage(): Dict[] {
  return loadUsageRows("usage_archive", "id ASC");
}
export function recordLlmUsage(u: unknown, model: string, source: string, api = "chat", url = "",): void {
  const counts = usageCounts(u);
  if (!counts) return;
  recordUsage({ ts: Date.now() / 1000, source, api, endpoint: endpointOf(url), model, ...counts });
}
/** 读取全部流水（按写入顺序；兼容旧调用方与测试，聚合不再走它）。 */
export function loadUsage(): Dict[] {
  return loadUsageRows("usage_events", "ts ASC, id ASC");
}

// ============================================================
// 时间范围 / 过滤 / 聚合
// ============================================================
export type UsageGranularity = "hour" | "day" | "month";
export interface UsageFilters {
  model?: string; session_id?: string; source?: string; api?: string; endpoint?: string;
}
export interface UsageQueryParams extends UsageFilters {
  range?: string; from?: string; to?: string; granularity?: string;
  /** 兼容旧接口：mode=day|month + span */
  mode?: string; span?: number;
  daily_budget?: number; now_ms?: number;
}
export interface ResolvedUsageRange {
  key: string; from: number; to: number; from_date: string; to_date: string;
  granularity: UsageGranularity;
}
interface Bucket {
  prompt: number; completion: number; total: number; cached: number; calls: number;
}
function newBucket(): Bucket {
  return { prompt: 0, completion: 0, total: 0, cached: 0, calls: 0 };
}
function addToBucket(dst: Bucket, src: Partial<Bucket>): void {
  dst.prompt += intOrZero(src.prompt);
  dst.completion += intOrZero(src.completion);
  dst.total += intOrZero(src.total);
  dst.cached += intOrZero(src.cached);
  dst.calls += intOrZero(src.calls);
}
function sumSqlBucket(row: Dict | null | undefined): Bucket {
  return {
    prompt: intOrZero(row?.["prompt"]), completion: intOrZero(row?.["completion"]),
    total: intOrZero(row?.["total"]), cached: intOrZero(row?.["cached"]), calls: intOrZero(row?.["calls"]),
  };
}
function startOfLocalDay(ms: number): number {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}
function addDays(ms: number, n: number): number {
  const d = new Date(ms);
  d.setDate(d.getDate() + n);
  return d.getTime();
}
function localDateKey(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}
function parseYmd(raw: unknown): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(raw ?? "").trim());
  if (!m) return null;
  const y = Number(m[1]); const mo = Number(m[2]); const d = Number(m[3]);
  const dt = new Date(y, mo - 1, d);
  if (dt.getFullYear() !== y || dt.getMonth() !== mo - 1 || dt.getDate() !== d) return null;
  return dt.getTime();
}
function normGranularity(raw: unknown): UsageGranularity | "" {
  const g = String(raw ?? "").trim().toLowerCase();
  return g === "hour" || g === "day" || g === "month" ? g : "";
}
function makeRange(key: string, from: number, to: number, granularity: UsageGranularity): ResolvedUsageRange {
  return { key, from, to, from_date: localDateKey(from), to_date: localDateKey(to - 1), granularity };
}
/** 把接口参数解析成连续时间范围；兼容旧 mode/span；自定义区间 from/to 含起止日期。 */
export function resolveUsageRange(params: UsageQueryParams, nowMs = Date.now()): ResolvedUsageRange {
  const nowD = new Date(nowMs);
  const today = startOfLocalDay(nowMs);
  const rawKey = String(params.range ?? "").trim().toLowerCase();
  const hasCustom = rawKey === "custom" || (!!params.from && !!params.to);
  if (hasCustom) {
    const f = parseYmd(params.from);
    const t = parseYmd(params.to);
    let from = f ?? t ?? today;
    let to = t ?? f ?? today;
    if (to < from) { const tmp = from; from = to; to = tmp; }
    const end = addDays(to, 1);
    const days = Math.max(1, Math.round((end - from) / 86400000));
    let gran = normGranularity(params.granularity);
    if (!gran) gran = days <= 1 ? "hour" : (days > 120 ? "month" : "day");
    if (gran === "hour" && days > 1) gran = "day";
    return makeRange("custom", from, end, gran);
  }
  if (!rawKey && (params.mode || params.span)) {
    const mode = String(params.mode ?? "day").trim() === "month" ? "month" : "day";
    const span = Math.max(1, Math.min(intOrZero(params.span ?? 30) || 30, mode === "month" ? 120 : 366));
    if (mode === "month") {
      const from = new Date(nowD.getFullYear(), nowD.getMonth() - (span - 1), 1).getTime();
      const to = new Date(nowD.getFullYear(), nowD.getMonth() + 1, 1).getTime();
      return makeRange("legacy-month", from, to, "month");
    }
    const from = addDays(today, -(span - 1));
    const to = addDays(today, 1);
    return makeRange("legacy-day", from, to, "day");
  }
  const key = ["day", "week", "month", "last7", "last30", "last12m"].includes(rawKey) ? rawKey : "last7";
  if (key === "day") return makeRange("day", today, addDays(today, 1), "hour");
  if (key === "week") {
    const d = new Date(today);
    d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
    const from = d.getTime();
    return makeRange("week", from, addDays(from, 7), "day");
  }
  if (key === "month") {
    const from = new Date(nowD.getFullYear(), nowD.getMonth(), 1).getTime();
    const to = new Date(nowD.getFullYear(), nowD.getMonth() + 1, 1).getTime();
    return makeRange("month", from, to, "day");
  }
  if (key === "last12m") {
    const from = new Date(nowD.getFullYear(), nowD.getMonth() - 11, 1).getTime();
    const to = new Date(nowD.getFullYear(), nowD.getMonth() + 1, 1).getTime();
    return makeRange("last12m", from, to, "month");
  }
  const days = key === "last30" ? 30 : 7;
  const from = addDays(today, -(days - 1));
  return makeRange(key, from, addDays(today, 1), "day");
}
/** 用 JS 的本地时区偏移做 SQL 分桶，避免 SQLite localtime 与进程时区不一致（测试 / 容器）。 */
function localTzShiftSec(): number {
  return -new Date().getTimezoneOffset() * 60;
}
function bucketExpr(granularity: UsageGranularity, col = "ts"): string {
  const shifted = `${col} + ${localTzShiftSec()}`;
  if (granularity === "hour") return `strftime('%H', ${shifted}, 'unixepoch')`;
  if (granularity === "month") return `strftime('%Y-%m', ${shifted}, 'unixepoch')`;
  return `strftime('%Y-%m-%d', ${shifted}, 'unixepoch')`;
}
function bucketKeys(range: ResolvedUsageRange): string[] {
  if (range.granularity === "hour") return Array.from({ length: 24 }, (_, i) => pad2(i));
  if (range.granularity === "month") {
    const out: string[] = [];
    const d = new Date(range.from);
    d.setDate(1);
    const end = new Date(range.to);
    while (d.getTime() < end.getTime()) {
      out.push(`${d.getFullYear()}-${pad2(d.getMonth() + 1)}`);
      d.setMonth(d.getMonth() + 1);
    }
    return out;
  }
  const out: string[] = [];
  let cursor = range.from;
  let guard = 0;
  while (cursor < range.to && guard < 400) {
    out.push(localDateKey(cursor));
    cursor = addDays(cursor, 1);
    guard += 1;
  }
  return out;
}
function buildWhere(f: UsageFilters & { from: number; to: number }): { sql: string; params: Array<string | number> } {
  const parts = ["ts >= ?", "ts < ?"];
  const params: Array<string | number> = [f.from, f.to];
  const add = (col: string, raw?: string): void => {
    const val = String(raw ?? "").trim();
    if (!val) return;
    if (val === EMPTY_SESSION) {
      parts.push(`COALESCE(${col},'') = ''`);
      return;
    }
    parts.push(`${col} = ?`);
    params.push(val);
  };
  add("model", f.model);
  add("session_id", f.session_id);
  add("source", f.source);
  add("api", f.api);
  add("endpoint", f.endpoint);
  return { sql: parts.join(" AND "), params };
}
function filtersOf(p: UsageQueryParams): UsageFilters {
  return {
    model: p.model, session_id: p.session_id, source: p.source, api: p.api, endpoint: p.endpoint,
  };
}
function filterMatches(f: UsageFilters, row: { model: string; source: string; api: string; endpoint: string }): boolean {
  const eq = (want: string | undefined, got: string): boolean => {
    const v = String(want ?? "").trim();
    return !v || v === got;
  };
  const sess = String(f.session_id ?? "").trim();
  if (sess && sess !== EMPTY_SESSION) return false;    // 归档没有会话维度
  return eq(f.model, row.model) && eq(f.source, row.source) && eq(f.api, row.api) && eq(f.endpoint, row.endpoint);
}
// ---------- 短缓存 ----------
let usageRev = 0;
const QUERY_CACHE = new Map<string, { at: number; rev: number; data: unknown }>();
const QUERY_TTL_MS = 8000;
function cachedQuery<T>(key: string, ttlMs: number, fn: () => T): T {
  const now = Date.now();
  const hit = QUERY_CACHE.get(key);
  if (hit && hit.rev === usageRev && now - hit.at < ttlMs) return hit.data as T;
  const data = fn();
  if (QUERY_CACHE.size > 32) QUERY_CACHE.clear();
  QUERY_CACHE.set(key, { at: now, rev: usageRev, data });
  return data;
}
// ---------- 旧统计兼容：单次调用 / 重试 / 前缀观测 ----------
function percentiles(values: number[]): Dict {
  const vals = values.filter((v) => v).map((v) => Math.trunc(v)).sort((a, b) => a - b);
  if (!vals.length) return { count: 0, p50: 0, p90: 0, p95: 0, mean: 0, max: 0 };
  const at = (q: number): number => vals[Math.min(vals.length - 1, Math.trunc(vals.length * q))];
  return {
    count: vals.length, p50: at(0.5), p90: at(0.9), p95: at(0.95),
    mean: Math.trunc(vals.reduce((n, v) => n + v, 0) / vals.length), max: vals[vals.length - 1],
  };
}
function missSum(rows: Dict[]): Dict {
  const keys = ["cold", "new", "rebuild", "drift", "total"];
  const out: Dict = Object.fromEntries(keys.map((k) => [k, 0]));
  let turns = 0;
  for (const r of rows) {
    const m = isDictLocal(r["miss"]) ? (r["miss"] as Dict) : null;
    if (!m) continue;
    turns += 1;
    for (const k of keys) out[k] = intOrZero(out[k]) + intOrZero(m[k]);
  }
  out["turns"] = turns;
  return out;
}
function obsStats(rows: Dict[]): Dict {
  const turns = rows.filter(isDictLocal);
  if (!turns.length) {
    return {
      turns: 0, cold: 0, warm: 0, sys_changed: 0, avg_prefix_ratio: null, avg_reuse: null,
      fold: 0, fold_removed: 0, compress: 0, overflow: 0, subagent_tokens: 0, subagent_jobs: 0,
      levels: {}, miss_parts: missSum([]),
    };
  }
  const prefix = turns.map((r) => (isDictLocal(r["prefix"]) ? (r["prefix"] as Dict) : {}));
  const warm = prefix.filter((p) => p && !p["cold"]);
  const avg = (vals: number[]): number | null => (vals.length ? pyRoundTo(vals.reduce((n, v) => n + v, 0) / vals.length, 3) : null);
  const levels: Record<string, number> = {};
  for (const r of turns) {
    const b = isDictLocal(r["budget"]) ? (r["budget"] as Dict) : {};
    const lv = String(b["level"] !== null && b["level"] !== undefined ? b["level"] : 0);
    levels[lv] = (levels[lv] ?? 0) + 1;
  }
  const total = (key: string): number => turns.reduce((n, r) => n + intOrZero(r[key]), 0);
  const subagents = turns.map((r) => (isDictLocal(r["subagent"]) ? r["subagent"] as Dict : {}));
  return {
    turns: turns.length, cold: turns.length - warm.length, warm: warm.length,
    sys_changed: warm.filter((p) => p["sys_changed"]).length,
    avg_prefix_ratio: avg(warm.map((p) => Number(p["prefix_ratio"] ?? 0) || 0)),
    avg_reuse: avg(warm.map((p) => Number(p["reuse_ratio"] ?? 0) || 0)), fold: total("fold"),
    fold_removed: total("fold_removed"), compress: total("compress"), overflow: total("overflow"),
    subagent_tokens: subagents.reduce((n, s) => n + intOrZero(s["tokens"]), 0),
    subagent_jobs: subagents.reduce((n, s) => n + intOrZero(s["jobs"]), 0), levels, miss_parts: missSum(turns),
  };
}
function timingStatsFor(whereSql: string, whereParams: Array<string | number>): Dict {
  const key = `timing\u0000${whereSql}\u0000${whereParams.join("\u0001")}`;
  return cachedQuery(key, 15000, () => {
    let rows: Dict[] = [];
    try {
      rows = db().query(`SELECT data FROM usage_events WHERE ${whereSql} AND CASE WHEN json_valid(data) THEN json_extract(data,'$.timing') END IS NOT NULL`).all(...whereParams) as Dict[];
    } catch {
      rows = [];
    }
    const roundPrompts: number[] = [];
    const obsRows: Dict[] = [];
    let retryCount = 0;
    let retryRounds = 0;
    for (const r of rows) {
      let e: Dict;
      try { e = JSON.parse(String(r["data"] ?? "{}")) as Dict; } catch { continue; }
      const timing = isDictLocal(e["timing"]) ? (e["timing"] as Dict) : {};
      for (const d of (Array.isArray(timing["rounds_detail"]) ? timing["rounds_detail"] as unknown[] : [])) {
        if (!isDictLocal(d)) continue;
        const rp = intOrZero(d["prompt"]);
        if (rp > 0) roundPrompts.push(rp);
        const attempts = intOrZero(d["attempts"]);
        if (attempts > 0) {
          retryRounds += 1;
          retryCount += Math.max(0, attempts - 1);
        }
      }
      const obs = timing["obs"];
      if (isDictLocal(obs)) obsRows.push(obs as Dict);
    }
    return { call_stats: percentiles(roundPrompts), retry_stats: { retries: retryCount, rounds: retryRounds }, obs_stats: obsStats(obsRows) };
  });
}
function eventP95Threshold(whereSql: string, whereParams: Array<string | number>): number {
  try {
    const nRow = db().query(`SELECT COUNT(*) AS n FROM usage_events WHERE ${whereSql} AND total > 0`).get(...whereParams) as Dict | null;
    const n = intOrZero(nRow?.["n"]);
    if (!n) return 50000;
    const offset = Math.max(0, Math.min(n - 1, Math.floor((n - 1) * 0.95)));
    const row = db().query(`SELECT total FROM usage_events WHERE ${whereSql} AND total > 0 ORDER BY total ASC LIMIT 1 OFFSET ?`).get(...whereParams, offset) as Dict | null;
    const p95 = intOrZero(row?.["total"]);
    return Math.max(50000, p95 * 2);
  } catch {
    return 50000;
  }
}
interface ArchivedRow {
  bucket: string; model: string; source: string; api: string; endpoint: string;
  prompt: number; completion: number; total: number; cached: number; calls: number;
}
function archivedRowsFor(range: ResolvedUsageRange, filters: UsageFilters, keySet: Set<string>): ArchivedRow[] {
  if (range.granularity === "hour") return [];
  const out: ArchivedRow[] = [];
  for (const row of loadArchivedUsage()) {
    const rawBucket = String(row["bucket"] ?? "").trim();
    if (!rawBucket) continue;
    const bucket = range.granularity === "month" ? rawBucket.slice(0, 7) : rawBucket.slice(0, 10);
    if (!keySet.has(bucket)) continue;
    const source = String(row["source"] ?? "chat").trim() || "chat";
    const api = String(row["api"] ?? "").trim() || (source === "vision" ? "vision" : "chat");
    const endpoint = String(row["endpoint"] ?? "").trim() || UNKNOWN_ENDPOINT;
    const model = String(row["model"] ?? "").trim() || UNKNOWN_MODEL;
    if (!filterMatches(filters, { model, source, api, endpoint })) continue;
    const prompt = intOrZero(row["prompt"]);
    const completion = intOrZero(row["completion"]);
    const total = intOrZero(row["total"]) || prompt + completion;
    out.push({
      bucket, model, source, api, endpoint, prompt, completion, total, cached: intOrZero(row["cached"]),
      calls: Math.max(1, intOrZero(row["calls"])),
    });
  }
  return out;
}
function previousRangeOf(range: ResolvedUsageRange, labels: string[]): ResolvedUsageRange {
  const n = Math.max(1, labels.length);
  if (range.granularity === "month") {
    const d = new Date(range.from);
    const from = new Date(d.getFullYear(), d.getMonth() - n, 1).getTime();
    return makeRange("prev", from, range.from, "month");
  }
  if (range.granularity === "hour") {
    return makeRange("prev", addDays(range.from, -1), range.from, "hour");
  }
  const from = addDays(range.from, -n);
  return makeRange("prev", from, range.from, "day");
}
function summaryForSql(whereSql: string, whereParams: Array<string | number>): Bucket {
  try {
    const row = db().query(`SELECT COUNT(*) AS calls, COALESCE(SUM(prompt),0) AS prompt, COALESCE(SUM(completion),0) AS completion, COALESCE(SUM(total),0) AS total, COALESCE(SUM(cached),0) AS cached FROM usage_events WHERE ${whereSql}`).get(...whereParams) as Dict | null;
    return sumSqlBucket(row);
  } catch {
    return newBucket();
  }
}
function forecastFor(nowMs: number, filters: UsageFilters): Dict {
  const d = new Date(nowMs);
  const monthFrom = new Date(d.getFullYear(), d.getMonth(), 1).getTime() / 1000;
  const monthTo = new Date(d.getFullYear(), d.getMonth() + 1, 1).getTime() / 1000;
  const daysInMonth = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
  const dayOfMonth = d.getDate();
  const base = { ...filters, from: monthFrom, to: monthTo };
  const w = buildWhere(base);
  const mtd = summaryForSql(w.sql, w.params).total;
  const prevMonthFrom = new Date(d.getFullYear(), d.getMonth() - 1, 1).getTime() / 1000;
  const prevMonthTo = monthFrom;
  const prevW = buildWhere({ ...filters, from: prevMonthFrom, to: prevMonthTo });
  const prevTotal = summaryForSql(prevW.sql, prevW.params).total;
  const prevPeriodEndMs = Math.min(
    new Date(d.getFullYear(), d.getMonth() - 1, 1 + dayOfMonth).getTime(),
    new Date(d.getFullYear(), d.getMonth(), 1).getTime(),
  ) / 1000;
  const prevSameW = buildWhere({ ...filters, from: prevMonthFrom, to: Math.max(prevMonthFrom + 1, prevPeriodEndMs) });
  const prevSame = summaryForSql(prevSameW.sql, prevSameW.params).total;
  const projected = Math.round((mtd / Math.max(1, dayOfMonth)) * daysInMonth);
  const deltaPct = prevSame > 0 ? Math.round(((mtd - prevSame) * 1000) / prevSame) / 10 : null;
  return {
    month: `${d.getFullYear()}-${pad2(d.getMonth() + 1)}`, mtd_total: mtd, days_elapsed: dayOfMonth,
    days_in_month: daysInMonth, projected, prev_month_total: prevTotal,
    prev_same_period_total: prevSame, delta_pct: deltaPct,
  };
}
function peakAlertFor(nowMs: number, filters: UsageFilters, dailyBudget: number): Dict {
  const today = startOfLocalDay(nowMs);
  const tw = buildWhere({ ...filters, from: today / 1000, to: addDays(today, 1) / 1000 });
  const todayTotal = summaryForSql(tw.sql, tw.params).total;
  const sevenFrom = addDays(today, -7);
  const sw = buildWhere({ ...filters, from: sevenFrom / 1000, to: today / 1000 });
  const sevenTotal = summaryForSql(sw.sql, sw.params).total;
  const avgDaily = Math.round(sevenTotal / 7);
  const budget = Math.max(0, intOrZero(dailyBudget));
  let level = "ok";
  let text = "";
  if (budget > 0 && todayTotal >= budget) { level = "danger"; text = `今日用量 ${todayTotal.toLocaleString()} 已达/超过每日上限 ${budget.toLocaleString()} tokens`; }
  else if (budget > 0 && todayTotal >= budget * 0.8) { level = "warn"; text = `今日用量已达每日上限的 ${Math.round((todayTotal * 100) / budget)}%`; }
  else if (avgDaily > 0 && todayTotal > avgDaily * 2 && todayTotal >= 100000) { level = "warn"; text = `今日用量约为近 7 日日均的 ${(todayTotal / avgDaily).toFixed(1)} 倍`; }
  return { level, text, today_total: todayTotal, avg_daily: avgDaily, budget };
}
function usageOptions(): Dict {
  return cachedQuery("options", 30000, () => {
    const d = db();
    const list = (sql: string): string[] => {
      try { return (d.query(sql).all() as Dict[]).map((r) => String(r["k"] ?? "")).filter(Boolean); } catch { return []; }
    };
    const sessions: Array<{ id: string; calls: number; total: number }> = [];
    try {
      const rows = d.query("SELECT session_id AS id, COUNT(*) AS calls, COALESCE(SUM(total),0) AS total FROM usage_events GROUP BY session_id ORDER BY total DESC LIMIT 200").all() as Dict[];
      for (const r of rows) {
        sessions.push({ id: String(r["id"] ?? ""), calls: intOrZero(r["calls"]), total: intOrZero(r["total"]) });
      }
    } catch { /* ignore */ }
    return {
      models: list("SELECT model AS k, SUM(total) AS t FROM usage_events WHERE model<>'' GROUP BY model ORDER BY t DESC LIMIT 80"),
      sources: list("SELECT source AS k, SUM(total) AS t FROM usage_events WHERE source<>'' GROUP BY source ORDER BY t DESC LIMIT 200"),
      apis: list("SELECT api AS k, SUM(total) AS t FROM usage_events WHERE api<>'' GROUP BY api ORDER BY t DESC LIMIT 40"),
      endpoints: list("SELECT endpoint AS k, SUM(total) AS t FROM usage_events WHERE endpoint<>'' GROUP BY endpoint ORDER BY t DESC LIMIT 80"),
      sessions,
    };
  });
}
function qualityInfo(range: ResolvedUsageRange, filters: UsageFilters, where: { sql: string; params: Array<string | number> }, anomalies: Dict): Dict {
  const backfill = readMeta("usage_backfill_v1") || {};
  let missingSession = 0;
  let missingEndpoint = 0;
  try {
    const row = db().query(`SELECT COALESCE(SUM(CASE WHEN COALESCE(session_id,'')='' THEN 1 ELSE 0 END),0) AS ms, COALESCE(SUM(CASE WHEN COALESCE(endpoint,'')='' THEN 1 ELSE 0 END),0) AS me FROM usage_events WHERE ${where.sql}`).get(...where.params) as Dict | null;
    missingSession = intOrZero(row?.["ms"]);
    missingEndpoint = intOrZero(row?.["me"]);
  } catch { /* ignore */ }
  const archived = loadArchivedUsage().length;
  const notes: string[] = [];
  if (intOrZero(backfill["missing_api"]) > 0) {
    notes.push(`历史记录中有 ${intOrZero(backfill["missing_api"])} 条缺少接入通道，已按来源归为对话 / 视觉（可在明细中查看）。`);
  }
  if (missingSession > 0) notes.push(`当前范围有 ${missingSession} 条未关联会话的记录（轻量任务 / 旧记录），可用「未关联会话」单独筛选。`);
  if (archived > 0) notes.push(`旧版归档中有 ${archived} 条日级聚合记录，仅计入汇总，不进入调用明细。`);
  if (intOrZero(anomalies["inconsistent"]) > 0) notes.push(`当前范围有 ${intOrZero(anomalies["inconsistent"])} 条「合计 ≠ 输入 + 输出」，已在明细中标注为口径不一致。`);
  if (intOrZero(anomalies["cached_over"]) > 0) notes.push(`当前范围有 ${intOrZero(anomalies["cached_over"])} 条缓存命中数大于输入，已标注异常。`);
  return {
    backfilled_rows: intOrZero(backfill["rows"]), legacy_missing_api: intOrZero(backfill["missing_api"]),
    missing_session: missingSession, missing_endpoint: missingEndpoint, archived_rows: archived,
    range_from: range.from_date, range_to: range.to_date, filters: filters, notes,
  };
}
/** 汇总 + 图表 + 分组 + 预测/预警/对比（SQL 聚合，带短缓存）。 */
export function queryUsage(params: UsageQueryParams = {}): Dict {
  ensureLegacy();
  const nowMs = Number(params.now_ms) || Date.now();
  const range = resolveUsageRange(params, nowMs);
  const filters = filtersOf(params);
  const cacheKey = `usage\u0000${JSON.stringify({ range, filters, budget: params.daily_budget ?? 0 })}`;
  return cachedQuery(cacheKey, QUERY_TTL_MS, () => {
    const keys = bucketKeys(range);
    const keySet = new Set(keys);
    const where = buildWhere({ ...filters, from: range.from / 1000, to: range.to / 1000 });
    const bexpr = bucketExpr(range.granularity);
    // 1) 时间桶 × 模型（同时汇总 summary / daily / series / by_model）
    const daily = new Map<string, Bucket>();
    const table = new Map<string, { bucket: string; model: string } & Bucket>();
    const byModel = new Map<string, Bucket>();
    const series: Record<string, Record<string, number>> = {};
    const models: string[] = [];
    const summary = newBucket();
    const addRow = (bucket: string, model: string, b: Partial<Bucket>): void => {
      if (!keySet.has(bucket)) return;
      const m = model || UNKNOWN_MODEL;
      addToBucket(summary, b);
      let d = daily.get(bucket);
      if (!d) { d = newBucket(); daily.set(bucket, d); }
      addToBucket(d, b);
      let bm = byModel.get(m);
      if (!bm) { bm = newBucket(); byModel.set(m, bm); }
      addToBucket(bm, b);
      if (!(m in series)) {
        series[m] = Object.fromEntries(keys.map((k) => [k, 0]));
        models.push(m);
      }
      series[m][bucket] = (series[m][bucket] || 0) + intOrZero(b.total);
      const tk = `${bucket}\u0000${m}`;
      let row = table.get(tk);
      if (!row) {
        row = { bucket, model: m, ...newBucket() };
        table.set(tk, row);
      }
      addToBucket(row, b);
    };
    try {
      const rows = db().query(`SELECT ${bexpr} AS bucket, COALESCE(NULLIF(model,''),'${UNKNOWN_MODEL}') AS model,
        COUNT(*) AS calls, COALESCE(SUM(prompt),0) AS prompt, COALESCE(SUM(completion),0) AS completion,
        COALESCE(SUM(total),0) AS total, COALESCE(SUM(cached),0) AS cached
        FROM usage_events WHERE ${where.sql} GROUP BY bucket, model`).all(...where.params) as Dict[];
      for (const row of rows) {
        const bucket = String(row["bucket"] ?? "");
        if (!keySet.has(bucket)) continue;
        addRow(bucket, String(row["model"] ?? UNKNOWN_MODEL), sumSqlBucket(row));
      }
    } catch { /* 查询失败时保留空结构 */ }
    // 2) 维度分组
    const groupMap = (expr: string): Map<string, Bucket> => {
      const out = new Map<string, Bucket>();
      try {
        const rows = db().query(`SELECT ${expr} AS k, COUNT(*) AS calls, COALESCE(SUM(prompt),0) AS prompt,
          COALESCE(SUM(completion),0) AS completion, COALESCE(SUM(total),0) AS total,
          COALESCE(SUM(cached),0) AS cached FROM usage_events WHERE ${where.sql} GROUP BY k`).all(...where.params) as Dict[];
        for (const row of rows) out.set(String(row["k"] ?? ""), sumSqlBucket(row));
      } catch { /* ignore */ }
      return out;
    };
    const bySource = groupMap("COALESCE(NULLIF(source,''),'chat')");
    const byApi = groupMap("COALESCE(NULLIF(api,''),'chat')");
    const byEndpoint = groupMap(`COALESCE(NULLIF(endpoint,''),'${UNKNOWN_ENDPOINT}')`);
    const bySession = groupMap("COALESCE(session_id,'')");
    // 3) 旧版归档（仅汇总）
    let archivedCalls = 0;
    const archiveRows = archivedRowsFor(range, filters, keySet);
    for (const a of archiveRows) {
      archivedCalls += a.calls;
      addRow(a.bucket, a.model, a);
      const addDim = (map: Map<string, Bucket>, k: string): void => {
        let b = map.get(k); if (!b) { b = newBucket(); map.set(k, b); }
        addToBucket(b, a);
      };
      addDim(bySource, a.source); addDim(byApi, a.api); addDim(byEndpoint, a.endpoint);
    }
    // 4) 输出结构
    const dailyRows = keys.map((k) => ({ bucket: k, ...(daily.get(k) || newBucket()) }));
    const modelList = [...byModel.entries()].map(([model, b]) => ({ model, ...b })).sort((a, b) => b.total - a.total);
    const mapRows = (map: Map<string, Bucket>, field: string): Dict[] => [...map.entries()]
      .map(([k, v]) => ({ [field]: k, ...v })).sort((a, b) => intOrZero(b["total"]) - intOrZero(a["total"]));
    const rows = [...table.values()].map((r) => ({ bucket: r.bucket, model: r.model, prompt: r.prompt, completion: r.completion, total: r.total, cached: r.cached, calls: r.calls }))
      .sort((a, b) => (a.bucket === b.bucket ? 0 : a.bucket < b.bucket ? 1 : -1) || (a.model === b.model ? 0 : a.model < b.model ? 1 : -1));
    const bySourceObj = Object.fromEntries(bySource);
    const timing = timingStatsFor(where.sql, where.params);
    // 5) 对比（等长上一周期）
    const prevRange = previousRangeOf(range, keys);
    const prevKeys = bucketKeys(prevRange);
    const prevDaily = new Map<string, number>();
    try {
      const pw = buildWhere({ ...filters, from: prevRange.from / 1000, to: prevRange.to / 1000 });
      const prow = db().query(`SELECT ${bucketExpr(prevRange.granularity)} AS bucket, COALESCE(SUM(total),0) AS total FROM usage_events WHERE ${pw.sql} GROUP BY bucket`).all(...pw.params) as Dict[];
      for (const r of prow) prevDaily.set(String(r["bucket"] ?? ""), intOrZero(r["total"]));
    } catch { /* ignore */ }
    const currentSeries = labelsDaily(dailyRows);
    const previousSeries = prevKeys.map((k) => prevDaily.get(k) || 0);
    const prevTotal = previousSeries.reduce((n, v) => n + v, 0);
    const compare = {
      from: prevRange.from_date, to: prevRange.to_date, total: prevTotal,
      delta_pct: prevTotal > 0 ? Math.round(((summary.total - prevTotal) * 1000) / prevTotal) / 10 : null,
      current: currentSeries, previous: previousSeries,
    };
    // 6) 预测 / 预警 / 异常
    const forecast = forecastFor(nowMs, filters);
    const peakAlert = peakAlertFor(nowMs, filters, intOrZero(params.daily_budget));
    const threshold = eventP95Threshold(where.sql, where.params);
    let anomalies: Dict = { outlier: 0, inconsistent: 0, cached_over: 0, missing_meta: 0, zero_total: 0 };
    try {
      const arow = db().query(`SELECT
        COALESCE(SUM(CASE WHEN total >= ? THEN 1 ELSE 0 END),0) AS outlier,
        COALESCE(SUM(CASE WHEN prompt + completion > 0 AND total != prompt + completion THEN 1 ELSE 0 END),0) AS inconsistent,
        COALESCE(SUM(CASE WHEN prompt > 0 AND cached > prompt THEN 1 ELSE 0 END),0) AS cached_over,
        COALESCE(SUM(CASE WHEN COALESCE(model,'') IN ('','${UNKNOWN_MODEL}') OR COALESCE(endpoint,'')='' THEN 1 ELSE 0 END),0) AS missing_meta,
        COALESCE(SUM(CASE WHEN total <= 0 THEN 1 ELSE 0 END),0) AS zero_total
        FROM usage_events WHERE ${where.sql}`).get(threshold, ...where.params) as Dict | null;
      anomalies = { outlier: intOrZero(arow?.["outlier"]), inconsistent: intOrZero(arow?.["inconsistent"]),
        cached_over: intOrZero(arow?.["cached_over"]), missing_meta: intOrZero(arow?.["missing_meta"]),
        zero_total: intOrZero(arow?.["zero_total"]) };
    } catch { /* ignore */ }
    // 7) derived
    const active = dailyRows.filter((d) => d.calls);
    let peak: Dict | null = null;
    for (const d of active) if (!peak || intOrZero(d.total) > intOrZero(peak["total"])) peak = d;
    const avgActive = active.length ? Math.trunc(pyRound(summary.total / active.length)) : 0;
    if (peakAlert.level === "ok" && peak && active.length >= 2 && avgActive > 0) {
      const pt = intOrZero(peak["total"]);
      if (pt >= 100000 && pt >= avgActive * 2.5) {
        peakAlert.level = "warn";
        peakAlert.text = `区间峰值 ${String(peak["bucket"])} 用量 ${pt.toLocaleString()}，约为日均的 ${(pt / avgActive).toFixed(1)} 倍`;
      }
    }
    const pct = (a: number, b: number): number | null => (b ? pyRoundTo((a * 100.0) / b, 1) : null);
    const derived = {
      hit_rate: pct(summary.cached, summary.prompt), avg_call: summary.calls ? Math.trunc(pyRound(summary.total / summary.calls)) : 0,
      avg_active: avgActive, active: active.length,
      peak: peak ? { bucket: peak["bucket"], total: intOrZero(peak["total"]) } : null,
      forecast, peak_alert: peakAlert, anomaly_threshold: threshold, anomalies, archived_calls: archivedCalls,
    };
    const quality = qualityInfo(range, filters, where, anomalies);
    return {
      mode: range.granularity === "month" ? "month" : "day",
      granularity: range.granularity, span: keys.length,
      range: { key: range.key, from: range.from_date, to: range.to_date, start_ts: Math.trunc(range.from / 1000), end_ts: Math.trunc(range.to / 1000), granularity: range.granularity },
      labels: keys, models: modelList.map((m) => m.model), series,
      daily: dailyRows, summary, derived, rows,
      by_model: modelList,
      by_source: bySourceObj, by_task: mapRows(bySource, "source"),
      by_endpoint: mapRows(byEndpoint, "endpoint"), by_api: mapRows(byApi, "api"),
      by_session: mapRows(bySession, "session_id").slice(0, 100),
      calls: [], calls_total: summary.calls,
      call_stats: timing.call_stats, retry_stats: timing.retry_stats, obs_stats: timing.obs_stats,
      compare, data_quality: quality, options: usageOptions(), filters,
    };
  });
}
function labelsDaily(dailyRows: Array<{ total?: unknown }>): number[] {
  return dailyRows.map((r) => intOrZero(r.total));
}
/** 旧调用兼容：mode=day|month + span 的聚合。 */
export function aggregateUsage(mode = "day", span = 30, _callLimit = 200): Dict {
  return queryUsage({ mode, span });
}
export interface UsageCallsParams extends UsageQueryParams {
  page?: number; page_size?: number; sort?: string; order?: string;
}
/** 分页 + 排序 + 过滤的调用明细；异常行附标注。 */
export function usageCallsPage(params: UsageCallsParams = {}): Dict {
  ensureLegacy();
  const nowMs = Number(params.now_ms) || Date.now();
  const range = resolveUsageRange(params, nowMs);
  const filters = filtersOf(params);
  const where = buildWhere({ ...filters, from: range.from / 1000, to: range.to / 1000 });
  const page = Math.max(1, intOrZero(params.page) || 1);
  const pageSize = Math.max(1, Math.min(200, intOrZero(params.page_size) || 50));
  const sort = ["ts", "prompt", "completion", "total", "cached", "model", "source", "api", "endpoint"].includes(String(params.sort || "")) ? String(params.sort) : "ts";
  const order = String(params.order || "").toLowerCase() === "asc" ? "ASC" : "DESC";
  let total = 0;
  let rows: Dict[] = [];
  try {
    total = intOrZero((db().query(`SELECT COUNT(*) AS n FROM usage_events WHERE ${where.sql}`).get(...where.params) as Dict | null)?.["n"]);
    rows = db().query(`SELECT id, ts, source, session_id, model, prompt, completion, total, cached, api, endpoint
      FROM usage_events WHERE ${where.sql} ORDER BY ${sort} ${order}, id ${order} LIMIT ? OFFSET ?`).all(...where.params, pageSize, (page - 1) * pageSize) as Dict[];
  } catch { rows = []; }
  const threshold = eventP95Threshold(where.sql, where.params);
  const calls = rows.map((r) => {
    const prompt = intOrZero(r["prompt"]); const completion = intOrZero(r["completion"]);
    const totalTok = intOrZero(r["total"]); const cached = intOrZero(r["cached"]);
    const model = String(r["model"] ?? "") || UNKNOWN_MODEL;
    const endpoint = String(r["endpoint"] ?? "");
    const flags: Array<{ code: string; label: string }> = [];
    if (totalTok >= threshold && totalTok >= 50000) flags.push({ code: "outlier", label: `单次用量偏高（阈值 ${threshold}）` });
    if (prompt + completion > 0 && totalTok !== prompt + completion) flags.push({ code: "inconsistent", label: "合计与输入+输出不一致" });
    if (prompt > 0 && cached > prompt) flags.push({ code: "cached_over", label: "缓存命中数大于输入" });
    if (model === UNKNOWN_MODEL || !endpoint) flags.push({ code: "missing_meta", label: "历史记录元数据缺失" });
    if (totalTok <= 0) flags.push({ code: "zero", label: "无有效用量" });
    return {
      id: intOrZero(r["id"]), ts: Number(r["ts"]) || 0, source: String(r["source"] ?? "chat"),
      session_id: String(r["session_id"] ?? ""), model, api: String(r["api"] ?? "chat") || "chat",
      endpoint, prompt, completion, total: totalTok, cached, flags,
    };
  });
  return {
    ok: true, calls, total, page, page_size: pageSize, pages: Math.max(1, Math.ceil(total / pageSize)),
    sort, order: order === "ASC" ? "asc" : "desc", anomaly_threshold: threshold,
    range: { key: range.key, from: range.from_date, to: range.to_date, granularity: range.granularity },
  };
}
function csvCell(value: unknown): string {
  const text = String(value ?? "");
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}
/** 导出当前筛选条件下的用量明细 CSV（含 BOM，Excel 可直接打开）。 */
export function usageExportCsv(params: UsageCallsParams = {}): string {
  ensureLegacy();
  const nowMs = Number(params.now_ms) || Date.now();
  const range = resolveUsageRange(params, nowMs);
  const filters = filtersOf(params);
  const where = buildWhere({ ...filters, from: range.from / 1000, to: range.to / 1000 });
  let rows: Dict[] = [];
  try {
    rows = db().query(`SELECT id, ts, source, session_id, model, prompt, completion, total, cached, api, endpoint
      FROM usage_events WHERE ${where.sql} ORDER BY ts DESC, id DESC`).all(...where.params) as Dict[];
  } catch { rows = []; }
  const threshold = eventP95Threshold(where.sql, where.params);
  const fmtTs = (sec: number): string => {
    const d = new Date(sec * 1000);
    return isNaN(d.getTime()) ? "" : `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
  };
  const lines = ["时间,来源/任务,会话,模型,接入通道,端点,输入,输出,合计,缓存命中,异常标注"];
  for (const r of rows) {
    const prompt = intOrZero(r["prompt"]); const completion = intOrZero(r["completion"]);
    const total = intOrZero(r["total"]); const cached = intOrZero(r["cached"]);
    const model = String(r["model"] ?? "") || UNKNOWN_MODEL;
    const endpoint = String(r["endpoint"] ?? "");
    const flags: string[] = [];
    if (total >= threshold && total >= 50000) flags.push("单次用量偏高");
    if (prompt + completion > 0 && total !== prompt + completion) flags.push("合计不一致");
    if (prompt > 0 && cached > prompt) flags.push("缓存数异常");
    if (model === UNKNOWN_MODEL || !endpoint) flags.push("元数据缺失");
    if (total <= 0) flags.push("无有效用量");
    lines.push([
      csvCell(fmtTs(Number(r["ts"]) || 0)), csvCell(r["source"] ?? "chat"), csvCell(r["session_id"] ?? ""),
      csvCell(model), csvCell(r["api"] ?? "chat"), csvCell(endpoint), prompt, completion, total, cached, csvCell(flags.join("；")),
    ].join(","));
  }
  return "\uFEFF" + lines.join("\r\n") + "\r\n";
}
const TODAY_CACHE: { at: number; total: number } = { at: 0, total: 0 };
/** 今天已经用掉的 token（SQL 汇总；带短缓存，避免每轮请求都扫全量流水）。 */
export function todayTotal(ttl = 60): number {
  ensureLegacy();
  const now = Date.now() / 1000;
  if (now - TODAY_CACHE.at < ttl) return TODAY_CACHE.total;
  const todayStart = startOfLocalDay(now * 1000);
  const tomorrow = addDays(todayStart, 1);
  let total = 0;
  try {
    const row = db().query("SELECT COALESCE(SUM(total),0) AS t FROM usage_events WHERE ts>=? AND ts<?").get(todayStart / 1000, tomorrow / 1000) as Dict | null;
    total = intOrZero(row?.["t"]);
  } catch { total = 0; }
  const todayKey = localDateKey(todayStart);
  for (const r of loadArchivedUsage()) {
    if (String(r["bucket"] ?? "") !== todayKey) continue;
    total += intOrZero(r["total"]);
  }
  TODAY_CACHE.at = now;
  TODAY_CACHE.total = total;
  return total;
}
