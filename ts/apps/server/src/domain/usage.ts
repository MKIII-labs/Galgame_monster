/**
 * Token 用量流水：对齐 app/usage.py 的 usage_counts / endpoint_of /
 * record_llm_usage / record_usage / load_usage（聚合统计留待 /api/usage）。
 *
 * 流水存 SQLite（usage_events），查询走索引；旧版 JSONL 在首次启动时
 * 一次性导入，原文件保留作只读备份，不再追加或轮转。
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { pyRound, pyRoundTo } from "./tokens.ts";
import { logStorageFailure } from "./logger.ts";
import { databaseFile, getDb, initDb } from "./db.ts";

type Dict = Record<string, unknown>;

export const UNKNOWN_ENDPOINT = "未记录端点";
/** 旧版 JSONL 流水 / 轮转归档：只在首次迁移时读取。 */
const LEGACY_USAGE = "token_usage.jsonl";
const LEGACY_ARCHIVE = "token_usage.archive.jsonl";

const LEGACY_MARK = "legacy_jsonl_imported";
let legacyCheckedFor = "";

function db() {
  initDb();
  return getDb();
}

/** 旧文件跟数据库同目录：测试用 configureDatabase 切库时也能读到对应夹具。 */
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

/** 首次启动把旧 JSONL 流水 / 归档一次性导入 SQLite；文件保留作只读备份。 */
export function importLegacyUsage(): void {
  try {
    const d = db();
    const marked = d.query("SELECT value FROM usage_meta WHERE key=?").get(LEGACY_MARK);
    if (marked) return;
    const count = d.query("SELECT COUNT(*) AS n FROM usage_events").get() as Dict | null;
    if (Number(count?.["n"] ?? 0) === 0) {
      const events = parseJsonl(legacyPath(LEGACY_USAGE));
      const ins = d.prepare(
        "INSERT INTO usage_events(ts,source,session_id,model,data) VALUES(?,?,?,?,?)",
      );
      d.transaction(() => {
        for (const e of events) {
          const ts = Number(e["ts"] ?? 0);
          ins.run(
            Number.isFinite(ts) ? ts : 0,
            String(e["source"] ?? "chat"),
            String(e["session_id"] ?? ""),
            String(e["model"] ?? ""),
            JSON.stringify(e),
          );
        }
      })();
      const archived = parseJsonl(legacyPath(LEGACY_ARCHIVE));
      const insArchive = d.prepare("INSERT INTO usage_archive(bucket,data) VALUES(?,?)");
      d.transaction(() => {
        for (const a of archived) {
          insArchive.run(String(a["bucket"] ?? ""), JSON.stringify(a));
        }
      })();
    }
    d.query("INSERT OR REPLACE INTO usage_meta(key,value) VALUES(?,?)")
      .run(LEGACY_MARK, String(Date.now() / 1000));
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

/**
 * 从用量流水找「结束时间匹配」的回合，返回 timing.rounds_detail。
 * 兼容旧消息：它们的 timing 里没有逐轮明细，只能靠 done_at 对齐。
 */
export function roundsForTurn(
  doneAt: unknown,
  rounds = 0,
  opts: { window?: number; sessionId?: string } = {},
): unknown[] {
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

/** 从接口地址提取服务商端点（域名小写）。 */
export function endpointOf(url: unknown): string {
  try {
    const u = new URL(String(url ?? "").trim());
    const host = String(u.host ?? "").toLowerCase();
    return host || UNKNOWN_ENDPOINT;
  } catch {
    return UNKNOWN_ENDPOINT;
  }
}

/** 把各家响应的 usage 统一成 {prompt, completion, total, cached}。 */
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
  return {
    prompt: p,
    completion: c,
    total: i(row["total_tokens"]) || p + c,
    cached,
  };
}

/** 追加一条用量记录（SQLite）。 */
export function recordUsage(entry: Dict): void {
  try {
    ensureLegacy();
    const ts = Number(entry["ts"] ?? 0);
    db().query(
      "INSERT INTO usage_events(ts,source,session_id,model,data) VALUES(?,?,?,?,?)",
    ).run(
      Number.isFinite(ts) && ts > 0 ? ts : Date.now() / 1000,
      String(entry["source"] ?? "chat"),
      String(entry["session_id"] ?? ""),
      String(entry["model"] ?? ""),
      JSON.stringify(entry),
    );
  } catch (e) {
    logStorageFailure("usage", e);
  }
}

/** 读取旧 JSONL 轮转归档的聚合行（只参与统计，不进「最近调用」明细）。 */
export function loadArchivedUsage(): Dict[] {
  ensureLegacy();
  let rows: Dict[] = [];
  try {
    rows = db().query("SELECT data FROM usage_archive ORDER BY id ASC").all() as Dict[];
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

/** 把一次模型响应的 usage 写入流水（缺失 usage 时静默跳过）。 */
export function recordLlmUsage(
  u: unknown,
  model: string,
  source: string,
  api = "chat",
  url = "",
): void {
  const counts = usageCounts(u);
  if (!counts) return;
  recordUsage({
    ts: Date.now() / 1000,
    source,
    api,
    endpoint: endpointOf(url),
    model,
    ...counts,
  });
}

/** 读取全部流水（按写入顺序）。 */
export function loadUsage(): Dict[] {
  ensureLegacy();
  let rows: Dict[] = [];
  try {
    rows = db().query("SELECT data FROM usage_events ORDER BY ts ASC, id ASC").all() as Dict[];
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

// ============================================================
// 聚合（对齐 usage.py 的 today_total / aggregate_usage）
// ============================================================

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function bucketKey(ts: number, mode: string): string {
  const d = new Date(ts * 1000);
  const ymd = `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  return mode === "month" ? ymd.slice(0, 7) : ymd;
}

/** 从今往前的连续时间桶（补全无数据的日期，折线图才连续）。 */
export function bucketKeys(mode: string, span: number): string[] {
  const now = new Date();
  const keys: string[] = [];
  if (mode === "month") {
    let y = now.getFullYear();
    let m = now.getMonth() + 1;
    for (let i = span - 1; i >= 0; i -= 1) {
      let mm = m - i;
      let yy = y;
      while (mm <= 0) {
        mm += 12;
        yy -= 1;
      }
      keys.push(`${String(yy).padStart(4, "0")}-${pad2(mm)}`);
    }
  } else {
    const base = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    for (let i = span - 1; i >= 0; i -= 1) {
      const d = new Date(base - i * 86400 * 1000);
      keys.push(`${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`);
    }
  }
  return keys;
}

function intOrZero(v: unknown): number {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? Math.trunc(n) : 0;
}

interface Bucket {
  prompt: number;
  completion: number;
  total: number;
  cached: number;
  calls: number;
}

function newBucket(): Bucket {
  return { prompt: 0, completion: 0, total: 0, cached: 0, calls: 0 };
}

function percentiles(values: number[]): Dict {
  const vals = values.filter((v) => v).map((v) => Math.trunc(v)).sort((a, b) => a - b);
  if (!vals.length) {
    return { count: 0, p50: 0, p90: 0, p95: 0, mean: 0, max: 0 };
  }
  const at = (q: number): number => vals[Math.min(vals.length - 1, Math.trunc(vals.length * q))];
  return {
    count: vals.length,
    p50: at(0.5),
    p90: at(0.9),
    p95: at(0.95),
    mean: Math.trunc(vals.reduce((n, v) => n + v, 0) / vals.length),
    max: vals[vals.length - 1],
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
      turns: 0, cold: 0, warm: 0, sys_changed: 0,
      avg_prefix_ratio: null, avg_reuse: null,
      fold: 0, fold_removed: 0, compress: 0, overflow: 0,
      subagent_tokens: 0, subagent_jobs: 0,
      levels: {}, miss_parts: missSum([]),
    };
  }
  const prefix = turns.map((r) => (isDictLocal(r["prefix"]) ? (r["prefix"] as Dict) : {}));
  const warm = prefix.filter((p) => p && !p["cold"]);
  const avg = (vals: number[]): number | null =>
    (vals.length ? pyRoundTo(vals.reduce((n, v) => n + v, 0) / vals.length, 3) : null);
  const levels: Record<string, number> = {};
  for (const r of turns) {
    const b = isDictLocal(r["budget"]) ? (r["budget"] as Dict) : {};
    const lv = String(b["level"] !== null && b["level"] !== undefined ? b["level"] : 0);
    levels[lv] = (levels[lv] ?? 0) + 1;
  }
  const total = (key: string): number =>
    turns.reduce((n, r) => n + intOrZero(r[key]), 0);
  const subagents = turns.map((r) => (isDictLocal(r["subagent"]) ? r["subagent"] as Dict : {}));
  return {
    turns: turns.length,
    cold: turns.length - warm.length,
    warm: warm.length,
    sys_changed: warm.filter((p) => p["sys_changed"]).length,
    avg_prefix_ratio: avg(warm.map((p) => Number(p["prefix_ratio"] ?? 0) || 0)),
    avg_reuse: avg(warm.map((p) => Number(p["reuse_ratio"] ?? 0) || 0)),
    fold: total("fold"),
    fold_removed: total("fold_removed"),
    compress: total("compress"),
    overflow: total("overflow"),
    subagent_tokens: subagents.reduce((n, s) => n + intOrZero(s["tokens"]), 0),
    subagent_jobs: subagents.reduce((n, s) => n + intOrZero(s["jobs"]), 0),
    levels,
    miss_parts: missSum(turns),
  };
}

function derived(summary: Dict, dailyRows: Array<Record<string, unknown>>): Dict {
  const prompt = intOrZero(summary["prompt"]);
  const total = intOrZero(summary["total"]);
  const calls = intOrZero(summary["calls"]);
  const active = dailyRows.filter((d) => d["calls"]);
  let peak: Record<string, unknown> | null = null;
  for (const d of active) {
    if (!peak || intOrZero(d["total"]) > intOrZero(peak["total"])) peak = d;
  }
  const pct = (a: number, b: number): number | null => (b ? pyRoundTo((a * 100.0) / b, 1) : null);
  return {
    hit_rate: pct(intOrZero(summary["cached"]), prompt),
    avg_call: calls ? Math.trunc(pyRound(total / calls)) : 0,
    avg_active: active.length ? Math.trunc(pyRound(total / active.length)) : 0,
    active: active.length,
    peak: peak ? { bucket: peak["bucket"], total: intOrZero(peak["total"]) } : null,
  };
}

function isDictLocal(v: unknown): v is Dict {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

/** 按天 / 月聚合用量。 */
export function aggregateUsage(mode = "day", span = 30, callLimit = 200): Dict {
  const keys = bucketKeys(mode, span);
  const keySet = new Set(keys);
  const models: string[] = [];
  const series: Record<string, Record<string, number>> = {};
  const table = new Map<string, Bucket>();
  const byModel = new Map<string, Bucket>();
  const bySource = new Map<string, Bucket>();
  const byEndpoint = new Map<string, Bucket>();
  const byApi = new Map<string, Bucket>();
  const daily: Record<string, Bucket> = Object.fromEntries(keys.map((k) => [k, newBucket()]));
  const summary = newBucket();
  const calls: Dict[] = [];
  const roundPrompts: number[] = [];
  const obsRows: Dict[] = [];
  let retryCount = 0;
  let retryRounds = 0;

  const bump = (
    map: Map<string, Bucket>, k: string,
    p: number, c: number, tot: number, cached: number, n = 1,
  ): void => {
    let it = map.get(k);
    if (!it) {
      it = newBucket();
      map.set(k, it);
    }
    it.prompt += p;
    it.completion += c;
    it.total += tot;
    it.cached += cached;
    it.calls += n;
  };

  let archivedCalls = 0;
  /** 把一行（流水或归档聚合）计入各个桶。 */
  const ingest = (
    key: string, model: string, source: string, api: string, endpoint: string,
    p: number, c: number, tot: number, cached: number, n: number,
  ): void => {
    if (!(model in series)) {
      series[model] = Object.fromEntries(keys.map((k) => [k, 0]));
      models.push(model);
    }
    series[model][key] += tot;

    const tkey = `${key}\u0000${model}`;
    bump(table, tkey, p, c, tot, cached, n);
    bump(byModel, model, p, c, tot, cached, n);
    bump(bySource, source, p, c, tot, cached, n);
    bump(byEndpoint, endpoint, p, c, tot, cached, n);
    bump(byApi, api, p, c, tot, cached, n);
    const day = daily[key];
    day.prompt += p;
    day.completion += c;
    day.total += tot;
    day.cached += cached;
    day.calls += n;
    summary.prompt += p;
    summary.completion += c;
    summary.total += tot;
    summary.cached += cached;
    summary.calls += n;
  };

  // 轮转归档的聚合行：只参与统计，不进「最近调用」明细
  for (const r of loadArchivedUsage()) {
    const key = String(r["bucket"] ?? "");
    if (!keySet.has(key)) continue;
    const n = Math.max(1, intOrZero(r["calls"]));
    archivedCalls += n;
    ingest(
      key,
      String(r["model"] || "未知模型"),
      String(r["source"] || "chat"),
      String(r["api"] || "chat").trim() || "chat",
      String(r["endpoint"] || "").trim() || UNKNOWN_ENDPOINT,
      intOrZero(r["prompt"]),
      intOrZero(r["completion"]),
      intOrZero(r["total"] || (intOrZero(r["prompt"]) + intOrZero(r["completion"]))),
      intOrZero(r["cached"]),
      n,
    );
  }

  for (const r of loadUsage()) {
    const ts = Number(r["ts"] ?? 0);
    if (!Number.isFinite(ts)) continue;
    const key = bucketKey(ts, mode);
    if (!keySet.has(key)) continue;
    const model = String(r["model"] || "未知模型");
    const source = String(r["source"] || "chat");
    const api = String(r["api"] || "chat").trim() || "chat";
    const endpoint = String(r["endpoint"] || "").trim() || UNKNOWN_ENDPOINT;
    const p = intOrZero(r["prompt"]);
    const c = intOrZero(r["completion"]);
    const tot = intOrZero(r["total"] || (p + c));
    const cached = intOrZero(r["cached"]);

    ingest(key, model, source, api, endpoint, p, c, tot, cached, 1);
    calls.push({
      ts, api, endpoint, model, source, prompt: p, completion: c,
      total: tot, cached,
    });

    const timing = isDictLocal(r["timing"]) ? (r["timing"] as Dict) : {};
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
    if (isDictLocal(obs)) obsRows.push(obs);
  }

  const rows = [...table.entries()].map(([k, v]) => {
    const [bucket, model] = k.split("\u0000");
    return { bucket, model, ...v };
  });
  rows.sort((a, b) =>
    (a.bucket === b.bucket ? 0 : a.bucket < b.bucket ? 1 : -1)
    || (a.model === b.model ? 0 : a.model < b.model ? 1 : -1));
  const mapRows = (map: Map<string, Bucket>, field: string): Dict[] =>
    [...map.entries()]
      .map(([k, v]) => ({ [field]: k, ...v }))
      .sort((a, b) => intOrZero(b["total"]) - intOrZero(a["total"]));
  const dailyRows = keys.map((k) => ({ bucket: k, ...daily[k] }));
  calls.sort((a, b) => intOrZero(b["ts"]) - intOrZero(a["ts"]));

  return {
    mode,
    span,
    labels: keys,
    models,
    series,
    daily: dailyRows,
    summary,
    derived: derived(summary as unknown as Dict, dailyRows as unknown as Array<Record<string, unknown>>),
    rows,
    by_model: mapRows(byModel, "model"),
    by_source: Object.fromEntries(bySource),
    by_endpoint: mapRows(byEndpoint, "endpoint"),
    by_api: mapRows(byApi, "api"),
    calls: calls.slice(0, callLimit),
    calls_total: calls.length + archivedCalls,
    call_stats: percentiles(roundPrompts),
    retry_stats: { retries: retryCount, rounds: retryRounds },
    obs_stats: obsStats(obsRows),
  };
}

const TODAY_CACHE: { at: number; total: number } = { at: 0, total: 0 };

/** 今天已经用掉的 token（带缓存，避免每轮请求都扫全量流水）。 */
export function todayTotal(ttl = 60): number {
  const now = Date.now() / 1000;
  if (now - TODAY_CACHE.at < ttl) return TODAY_CACHE.total;
  const today = bucketKey(now, "day");
  let total = 0;
  for (const r of loadUsage()) {
    const ts = Number(r["ts"] ?? 0);
    if (!Number.isFinite(ts)) continue;
    if (bucketKey(ts, "day") !== today) continue;
    total += intOrZero(r["total"]);
  }
  // 今天已经轮转走的部分也要算进来
  for (const r of loadArchivedUsage()) {
    if (String(r["bucket"] ?? "") !== today) continue;
    total += intOrZero(r["total"]);
  }
  TODAY_CACHE.at = now;
  TODAY_CACHE.total = total;
  return total;
}
