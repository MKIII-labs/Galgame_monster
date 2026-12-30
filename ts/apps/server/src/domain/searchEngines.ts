/**
 * 免注册搜索 / 抓页引擎链。
 *
 * 三个 keyless 引擎按序尝试，失败自动换下一个：
 * - firecrawl  /v2/search + /v2/scrape（云端跑浏览器，能读 JS 渲染页面）
 * - keenable   /v1/search/public（每小时 1000 次 / IP）
 * - youcom     /v1/agents/search（每天 100 次 / IP）
 *
 * 配额 / 鉴权失败会把该引擎冷却一段时间（data/cache/search_engines.json），
 * 冷却期内直接跳过，不再浪费一次请求。
 */
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { DATA_DIR, readJson, writeJson } from "@gm/shared";
import { loadConfig } from "./config.ts";
import { providerQuality } from "./searchRank.ts";
import { arrOf, asStr } from "@gm/shared/util";
type Dict = Record<string, unknown>;
const STATE_FILE = join(DATA_DIR, "cache", "search_engines.json");
const FIRECRAWL_BASE = "https://api.firecrawl.dev";
const KEENABLE_BASE = "https://api.keenable.ai";
const YOUCOM_URL = "https://api.you.com/v1/agents/search";
const CHAIN = ["firecrawl", "keenable", "youcom"] as const;
const ENV_KEYS: Record<string, string> = {
  firecrawl: "FIRECRAWL_API_KEY", keenable: "KEENABLE_API_KEY", youcom: "YOUCOM_API_KEY",
};
const SNIPPET_MAX = 600; // Firecrawl 的 description 是整页 markdown，必须截断
export const DEFAULT_TIMEOUT = 20;
export const SCRAPE_TIMEOUT = 30;
const QUOTA_COOLDOWN = 3600; // 配额 / 鉴权失败后冷却多久（秒）
const QUALITY_MIN = 0.18; // 引擎结果与查询的最低相关度；低于它先换源，但会留作兜底
/** kind: quota（额度）、auth（鉴权）、network（超时 / 5xx / 其它）、disabled、all。 */
class EngineError extends Error {
  kind: string;
  ttl: number;
  constructor(message: string, kind = "network", ttl = QUOTA_COOLDOWN) {
    super(message);
    this.name = "EngineError";
    this.kind = kind;
    this.ttl = ttl;
  }
}
function dictOf(v: unknown): Dict {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Dict) : {};
}
/** 每个引擎的 Key：设置页优先，其次环境变量（与 modsearch 一致）。 */
export function engineKeys(cfg: Dict = loadConfig()): Record<string, string> {
  const raw = dictOf(cfg["search_engine_keys"]);
  const out: Record<string, string> = {};
  for (const [name, env] of Object.entries(ENV_KEYS)) {
    out[name] = (asStr(raw[name]) || process.env[env] || "").trim();
  }
  return out;
}
/** 引擎是否参与自动链；缺省 true。 */
export function engineEnabled(cfg: Dict = loadConfig()): Record<string, boolean> {
  const raw = dictOf(cfg["search_engine_enabled"]);
  const out: Record<string, boolean> = {};
  for (const name of CHAIN) out[name] = raw[name] === undefined ? true : Boolean(raw[name]);
  return out;
}
/** modsearch 总开关；关闭后引擎链与云端抓页都不再调用。 */
export function modsearchEnabled(cfg: Dict = loadConfig()): boolean {
  return cfg["search_modsearch_enabled"] === undefined ? true : Boolean(cfg["search_modsearch_enabled"]);
}
// ---------------------------------------------------------------- 冷却
function state(): Dict {
  return dictOf(readJson<unknown>(STATE_FILE, null));
}
/** 这个引擎还有多少秒处于冷却；0 = 可用。 */
export function cooldownLeft(name: string): number {
  const cooling = dictOf(state()["cooling"]);
  const until = Number(cooling[name] ?? 0);
  return Math.max(0, (Number.isFinite(until) ? until : 0) - Date.now() / 1000);
}
function setCooldown(name: string, ttl = QUOTA_COOLDOWN): void {
  const cur = state();
  const cooling = dictOf(cur["cooling"]);
  cooling[name] = Date.now() / 1000 + Math.max(60, Math.trunc(Number(ttl) || QUOTA_COOLDOWN));
  cur["cooling"] = cooling;
  try {
    mkdirSync(dirname(STATE_FILE), { recursive: true });
    writeJson(STATE_FILE, cur);
  } catch {
    /* 冷却只是优化，写失败不影响搜索 */
  }
}
// ---------------------------------------------------------------- 请求
async function call(method: string, url: string, payload: unknown = null, headers: Record<string, string> = {},
  timeout = DEFAULT_TIMEOUT, params: Record<string, unknown> | null = null,): Promise<unknown> {
  let target = url;
  if (params) {
    const u = new URL(url);
    for (const [k, v] of Object.entries(params)) u.searchParams.set(k, String(v));
    target = u.href;
  }
  let resp: Response;
  try {
    resp = await fetch(target, {
      method, headers, body: payload === null ? undefined : JSON.stringify(payload),
      signal: AbortSignal.timeout(Math.max(1, timeout) * 1000),
    });
  } catch (e) {
    throw new EngineError(`网络错误：${(e as Error).message}`, "network");
  }
  if (resp.status >= 500) throw new EngineError(`服务端 ${resp.status}`, "network");
  if (resp.status === 401 || resp.status === 403) throw new EngineError(`鉴权失败（HTTP ${resp.status}）`, "auth");
  if (resp.status === 402 || resp.status === 429) throw new EngineError(`额度用尽（HTTP ${resp.status}）`, "quota");
  if (resp.status >= 400) {
    let body = "";
    try {
      body = (await resp.text()).slice(0, 200);
    } catch {
      body = "";
    }
    throw new EngineError(`请求失败（HTTP ${resp.status}）：${body}`, "network");
  }
  try {
    return (await resp.json()) as unknown;
  } catch {
    throw new EngineError("返回内容不是 JSON", "network");
  }
}
function item(title: unknown, url: unknown, snippet: unknown): Dict {
  let host = "";
  try {
    host = new URL(asStr(url)).hostname || "";
  } catch {
    host = "";
  }
  let text = asStr(snippet).trim();
  if (text.length > SNIPPET_MAX) text = text.slice(0, SNIPPET_MAX) + "…";
  return { title: asStr(title).trim(), url: asStr(url).trim(), site: host, snippet: text };
}
function limitOf(count: unknown, fallback: number, max: number): number {
  const n = Math.trunc(Number(count || fallback));
  return Number.isFinite(n) ? Math.max(1, Math.min(n, max)) : fallback;
}
// ---------------------------------------------------------------- 引擎
async function firecrawlSearch(query: string, count = 8, key = ""): Promise<Dict[]> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (key) headers["authorization"] = "Bearer " + key;
  const limit = limitOf(count, 8, 20);
  const data = await call("POST", FIRECRAWL_BASE + "/v2/search", {
    query, limit, sources: ["web"], timeout: DEFAULT_TIMEOUT * 1000,
  }, headers);
  const rows = arrOf(dictOf(dictOf(data)["data"])["web"]);
  return rows
    .filter((r): r is Dict => Boolean(r) && typeof r === "object" && !Array.isArray(r) && Boolean((r as Dict)["url"]))
    .map((r) => item(r["title"], r["url"], r["description"]));
}
async function keenableSearch(query: string, count = 8, key = ""): Promise<Dict[]> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  let url: string;
  if (key) {
    headers["x-api-key"] = key;
    url = KEENABLE_BASE + "/v1/search";
  } else {
    // keyless 端点要求用这个 header 标明调用方
    headers["x-keenable-title"] = "galgame-monster";
    url = KEENABLE_BASE + "/v1/search/public";
  }
  const limit = limitOf(count, 8, 50);
  const data = await call("POST", url, { query, max_results: limit }, headers);
  const out: Dict[] = [];
  for (const raw of arrOf(dictOf(data)["results"])) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const r = raw as Dict;
    if (!r["url"]) continue;
    const it = item(r["title"], r["url"], r["snippet"] ?? r["description"]);
    if (r["published_at"]) it["published_at"] = asStr(r["published_at"]);
    out.push(it);
  }
  return out;
}
/** You.com 目前只有 keyless 端点；key 参数留空即可（保留签名便于以后接 keyed）。 */
async function youcomSearch(query: string, count = 8, _key = ""): Promise<Dict[]> {
  const limit = limitOf(count, 8, 50);
  const data = await call("GET", YOUCOM_URL, null, { accept: "application/json" },
    DEFAULT_TIMEOUT, { query, count: limit });
  const out: Dict[] = [];
  for (const raw of arrOf(dictOf(dictOf(data)["results"])["web"])) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const r = raw as Dict;
    if (!r["url"]) continue;
    const snippets = r["snippets"];
    const snippet = Array.isArray(snippets) && snippets.length ? snippets[0] : r["description"];
    const it = item(r["title"], r["url"], snippet);
    if (r["page_age"]) it["published_at"] = asStr(r["page_age"]);
    out.push(it);
  }
  return out;
}
type EngineFn = (query: string, count: number, key: string) => Promise<Dict[]>;
const ENGINES: Record<string, EngineFn> = {
  firecrawl: firecrawlSearch, keenable: keenableSearch, youcom: youcomSearch,
};
// ---------------------------------------------------------------- 自动链
/**
 * 按 CHAIN 顺序检索；失败或结果明显跑题时换下一个。
 *
 * 全失败时抛 EngineError（带每个引擎的原因）；如果所有引擎都只给了低质量结果，
 * 返回其中质量最高的一组 —— 有结果总比空手好。
 */
export async function autoSearch(query: string, count = 8, cfg: Dict = loadConfig()): Promise<Dict[]> {
  if (!modsearchEnabled(cfg)) throw new EngineError("modsearch 已关闭（设置 → 联网与检索）", "disabled");
  const keys = engineKeys(cfg);
  const enabled = engineEnabled(cfg);
  const errors: string[] = [];
  let best: Dict[] | null = null;
  let bestQ = -1;
  let bestName = "";
  for (const name of CHAIN) {
    if (enabled[name] === false) continue;
    const wait = cooldownLeft(name);
    if (wait > 0) {
      errors.push(`${name} 冷却中（还剩 ${Math.floor(wait / 60) + 1} 分钟）`);
      continue;
    }
    let items: Dict[];
    try {
      items = await ENGINES[name](query, count, keys[name] ?? "");
    } catch (e) {
      errors.push(`${name}: ${(e as Error).message}`);
      if (e instanceof EngineError && (e.kind === "quota" || e.kind === "auth")) setCooldown(name, e.ttl);
      continue;
    }
    if (!items.length) {
      errors.push(`${name}: 没有结果`);
      continue;
    }
    let quality: number;
    try {
      quality = providerQuality(items, query);
    } catch {
      quality = 1;
    }
    if (quality >= QUALITY_MIN) {
      for (const it of items) it["engine"] = name;
      if (errors.length) console.log(`[搜索] 已降级到 ${name}（${errors.join("；")}）`);
      return items;
    }
    // 明显跑题：先记下最优的一组，继续试后面的引擎
    errors.push(`${name}: 结果与查询相关度低（${quality.toFixed(2)}）`);
    if (quality > bestQ) {
      best = items;
      bestQ = quality;
      bestName = name;
    }
  }
  if (best) {
    for (const it of best) it["engine"] = bestName;
    console.log(`[搜索] 引擎结果相关度都偏低，返回最优的一组（${errors.join("；")}）`);
    return best;
  }
  throw new EngineError("免注册引擎都没能返回结果 → " + errors.join("；"), "all");
}
export interface CloudFetchOutcome {
  text: string;
  /** 失败原因（成功时为空串），用于界面提示与诊断。 */
  reason: string;
}
/**
 * Firecrawl 云端抓页（带失败原因）；不可用 / 失败时 text 为空串。
 *
 * 私网判断由调用方（search.ts）负责：这里只保证不把 Key 写进日志。
 */
export async function cloudFetchDetailed(url: unknown, timeout = SCRAPE_TIMEOUT, key = "", cfg: Dict = loadConfig(),
): Promise<CloudFetchOutcome> {
  const target = asStr(url).trim();
  if (!target.toLowerCase().startsWith("http")) return { text: "", reason: "URL 无效" };
  if (!modsearchEnabled(cfg)) return { text: "", reason: "modsearch 已关闭" };
  const wait = cooldownLeft("firecrawl");
  if (wait > 0) return { text: "", reason: `冷却中（${Math.min(99, Math.floor(wait / 60) + 1)} 分钟）` };
  const realKey = key || engineKeys(cfg)["firecrawl"] || "";
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (realKey) headers["authorization"] = "Bearer " + realKey;
  let data: unknown;
  try {
    data = await call("POST", FIRECRAWL_BASE + "/v2/scrape", {
      url: target, formats: ["markdown"], onlyMainContent: true,
      maxAge: 0, // 不读多天缓存：查资料不能拿到旧页面
      storeInCache: false, // 也不写进对方缓存 / 索引
      skipTlsVerification: false, timeout: Math.max(1000, Math.trunc(timeout * 1000)),
    }, headers, timeout);
  } catch (e) {
    if (e instanceof EngineError && (e.kind === "quota" || e.kind === "auth")) setCooldown("firecrawl", e.ttl);
    const msg = e instanceof EngineError ? e.message : "请求失败";
    return { text: "", reason: String(msg || "请求失败").slice(0, 100) };
  }
  const d = dictOf(dictOf(data)["data"]);
  const md = asStr(d["markdown"]).trim();
  return md ? { text: md, reason: "" } : { text: "", reason: "返回空正文" };
}
/** Firecrawl 云端抓页，返回 markdown；不可用 / 失败返回空串（调用方回落本地）。 */
export async function cloudFetch(url: unknown, timeout = SCRAPE_TIMEOUT, key = "", cfg: Dict = loadConfig(),
): Promise<string> {
  return (await cloudFetchDetailed(url, timeout, key, cfg)).text;
}
