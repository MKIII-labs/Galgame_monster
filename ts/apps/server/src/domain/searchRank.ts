/**
 * 联网搜索的结果层（P0）：canonical 去重 + 页面级排序。
 * 对齐 app/search_rank.py。
 *
 * 不引入向量模型，先用可解释的轻量特征：
 * - 词法覆盖：标题 / 摘要 / 域名命中查询词（中文按二字片段）
 * - 域名权威先验：官方文档 / GitHub / 学术 / 政府等加权，内容农场降权
 * - 时效：按意图（新闻 / 文档 / 通用）做不同衰减
 * - 结构：摘要长度、数字、BLUF（前 100 字命中查询词）
 * - 来源类型：文档类优先官方文档 / 代码站，新闻类优先新闻站
 * - 域名多样性：同一域名最多 2 条，避免一屏全是同一个站
 *
 * 排序只负责「把更可能被引用的页面排前面」，不丢弃结果；
 * 最终条数仍由调用方（searchMulti）按配置截断。
 *
 * 语义排序：本地向量模型就绪时（domain/embed.ts，Python 辅助进程）追加
 * query ↔ title+snippet 余弦；模型缺失 / 关闭配置时回退纯词法。
 */

import * as embed from "./embed.ts";
import { loadConfig } from "./config.ts";

type Dict = Record<string, unknown>;

const TRACK_PARAMS = new Set([
  "fbclid", "gclid", "yclid", "msclkid", "igshid", "mc_cid", "mc_eid",
  "ref_src", "ref_url", "spm", "scm", "from_source", "share_token",
]);

/** 命中即给较高权威分（官方文档 / 规范 / 代码站） */
const AUTH_HIGH = [
  "docs.python.org", "developer.mozilla.org", "nodejs.org", "react.dev",
  "vuejs.org", "rust-lang.org", "go.dev", "learn.microsoft.com",
  "docs.github.com", "kubernetes.io", "postgresql.org", "sqlite.org",
  "w3.org", "ietf.org", "rfc-editor.org", "docs.oracle.com", "dev.mysql.com",
  "help.aliyun.com", "docs.pingcap.com", "support.huaweicloud.com",
  "docs.aws.amazon.com",
];
const AUTH_MED = [
  "github.com", "stackoverflow.com", "arxiv.org", "wikipedia.org",
  "python.org", "mozilla.org", "openai.com", "anthropic.com", "deepseek.com",
  "readthedocs.io", "npmjs.com", "pypi.org", "crates.io",
  "cloud.tencent.com", "developer.aliyun.com", "segmentfault.com",
];
const AUTH_LOW = [
  "baijiahao.baidu.com", "hao123.com", "zhidao.baidu.com", "51cto.com",
];
const NEWS_HOSTS = [
  "reuters.com", "apnews.com", "bbc.com", "bbc.co.uk", "nytimes.com",
  "theguardian.com", "wsj.com", "bloomberg.com", "cnbc.com", "finance.sina.com.cn",
  "caixin.com", "thepaper.cn", "36kr.com", "jiemian.com", "ithome.com",
];

const CJK_RE = /[\u4e00-\u9fff]{2,}/g;
const LATIN_RE = /[a-z0-9][a-z0-9_+.#-]{1,}/g;

function asStr(v: unknown): string {
  return v === null || v === undefined ? "" : String(v);
}

function round4(v: number): number {
  return Math.round(v * 10000) / 10000;
}

/** URL 的主机名（小写）；解析失败返回空串。 */
export function hostOf(url: unknown): string {
  try {
    return new URL(asStr(url).trim()).hostname.toLowerCase();
  } catch {
    return "";
  }
}

/** 去掉 tracking 参数 / 片段 / www / 末尾斜杠 / AMP 后缀，做去重键。 */
export function canonicalUrl(url: unknown): string {
  const s = asStr(url).trim();
  if (!s) return "";
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    return s;
  }
  let host = u.hostname.toLowerCase();
  if (host.startsWith("www.")) host = host.slice(4);
  if (u.port && !((u.protocol === "http:" && u.port === "80")
    || (u.protocol === "https:" && u.port === "443"))) {
    host += ":" + u.port;
  }
  let path = u.pathname.replace(/\/+$/, "") || "/";
  path = path.replace(/\/amp\/?$/i, "") || "/";
  const pairs: Array<[string, string]> = [];
  u.searchParams.forEach((value, key) => {
    if (!value) return; // 对齐 keep_blank_values=False
    const lk = key.toLowerCase();
    if (lk.startsWith("utm_") || TRACK_PARAMS.has(lk)) return;
    pairs.push([key, value]);
  });
  pairs.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));
  const qs = pairs.map(([k, v]) => `${encodeURIComponent(k).replace(/%20/g, "+")}=${encodeURIComponent(v).replace(/%20/g, "+")}`).join("&");
  const scheme = u.protocol.replace(/:$/, "") || "https";
  return `${scheme}://${host}${path}${qs ? "?" + qs : ""}`;
}

function dedupeKey(url: unknown, title: unknown = ""): string {
  const c = canonicalUrl(url);
  if (c) return c.replace(/^https?:\/\//i, "");
  const t = asStr(title).trim().toLowerCase().replace(/\s+/g, " ");
  return t ? "title:" + t.slice(0, 120) : "";
}

/** 查询词集合：拉丁词 + 中文二字片段（不依赖分词器）。 */
export function queryTerms(query: unknown): Set<string> {
  const s = asStr(query).toLowerCase();
  const terms = new Set<string>();
  for (const m of s.matchAll(LATIN_RE)) terms.add(m[0]);
  for (const m of s.matchAll(CJK_RE)) {
    const seg = m[0];
    for (let i = 0; i < seg.length - 1; i += 1) terms.add(seg.slice(i, i + 2));
  }
  return terms;
}

function authority(url: unknown, intent = ""): number {
  const h = hostOf(url);
  if (!h) return 0;
  if (AUTH_HIGH.some((x) => h === x || h.endsWith("." + x))) return 1;
  if (h.endsWith(".gov") || h.endsWith(".edu")) return 0.85;
  if (AUTH_MED.some((x) => h === x || h.endsWith("." + x))) return 0.75;
  if (AUTH_LOW.some((x) => h === x || h.startsWith(x))) return -0.45;
  if (intent === "docs" && (h.endsWith(".io") || h.endsWith(".dev"))) return 0.2;
  if (h.endsWith(".org")) return 0.15;
  return 0;
}

/** 标题命中权重最高，摘要次之，域名再次；返回 0–1。 */
function coverage(item: Dict, terms: Set<string>): number {
  if (!terms.size) return 0.5;
  const title = asStr(item["title"]).toLowerCase();
  const snippet = asStr(item["snippet"]).toLowerCase();
  const host = hostOf(item["url"]);
  let hit = 0;
  for (const t of terms) {
    if (title.includes(t)) hit += 1;
    else if (snippet.includes(t)) hit += 0.6;
    else if (t && host.includes(t)) hit += 0.4;
  }
  const denom = Math.max(1, Math.min(terms.size, 12));
  return Math.min(1, hit / denom);
}

function parseDate(value: unknown): Date | null {
  const s = asStr(value).trim();
  if (!s) return null;
  const now = Date.now();
  if (/^\d+$/.test(s)) {
    return new Date(now - Number.parseInt(s, 10) * 86400000); // You.com 的 page_age 可能是「天数」
  }
  const m = /(\d+)\s*(hour|hours|day|days|week|weeks|month|months|year|years)/i.exec(s);
  if (m) {
    const n = Number.parseInt(m[1], 10);
    const unit = m[2].toLowerCase();
    const days: Record<string, number> = {
      hour: 1 / 24, hours: 1 / 24, day: 1, days: 1,
      week: 7, weeks: 7, month: 30, months: 30,
      year: 365, years: 365,
    };
    return new Date(now - n * (days[unit] ?? 0) * 86400000);
  }
  const dt = new Date(s.replace("Z", "+00:00"));
  return Number.isNaN(dt.getTime()) ? null : dt;
}

function freshnessScore(item: Dict, intent: string, freshness: string): number {
  const dt = parseDate(item["published_at"] ?? item["last_updated"]);
  if (dt === null) return intent === "fresh" || intent === "news" ? 0.45 : 0.5;
  const age = Math.max(0, (Date.now() - dt.getTime()) / 86400000);
  if (intent === "fresh" || intent === "news" || freshness) {
    const windows: Record<string, number> = { day: 1, week: 7, month: 30, year: 365 };
    const window = windows[freshness || "week"] ?? 7;
    if (age <= window) return 1;
    if (age <= window * 4) return 0.6;
    if (age <= window * 12) return 0.3;
    return 0.1;
  }
  if (age <= 30) return 0.9;
  if (age <= 365) return 0.7;
  return 0.4;
}

function structureScore(item: Dict, terms: Set<string>): number {
  const title = asStr(item["title"]);
  const snippet = asStr(item["snippet"]);
  let score = 0;
  if (/(官方|文档|documentation|docs|api|reference|guide|教程|手册)/i.test(title)) score += 0.4;
  if (/\d/.test(snippet)) score += 0.2;
  if (snippet.length >= 80) score += 0.2;
  const head = snippet.slice(0, 120).toLowerCase();
  if (terms.size && [...terms].some((t) => head.includes(t))) score += 0.2; // BLUF
  return Math.min(1, score);
}

function sourceType(item: Dict, intent: string): number {
  const h = hostOf(item["url"]);
  if (!h) return 0;
  if (intent === "docs") {
    const all = [...AUTH_HIGH, ...AUTH_MED];
    if (all.some((x) => h === x || h.endsWith("." + x))) return 1;
    return h.endsWith(".io") || h.endsWith(".dev") || h.endsWith(".org") ? 0.3 : 0;
  }
  if (intent === "fresh" || intent === "news") {
    return NEWS_HOSTS.some((x) => h === x || h.endsWith("." + x)) ? 0.8 : 0;
  }
  if (intent === "academic") {
    return h.endsWith(".edu") || h.endsWith(".org") || h === "arxiv.org" ? 1 : 0.2;
  }
  return 0;
}

/** 按 canonical URL（没有 URL 时按标题）去重，保留先出现的一条。 */
export function dedupe(items: unknown[]): Dict[] {
  const out: Dict[] = [];
  const seen = new Set<string>();
  for (const it of items ?? []) {
    if (!it || typeof it !== "object" || Array.isArray(it)) continue;
    const row = it as Dict;
    const url = asStr(row["url"]).trim();
    const key = dedupeKey(url, row["title"]);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    if (url) {
      const copy: Dict = { ...row };
      copy["canonical_url"] = canonicalUrl(url);
      out.push(copy);
    } else {
      out.push(row);
    }
  }
  return out;
}

/**
 * 本地向量相似度（对齐 Python 的 _semantic_scores）：
 * query 全文（≤600 字）与 title+snippet（≤800 字）的余弦。
 * 模型未就绪 / 关闭配置 / 调用失败时返回 null，排序回退纯词法。
 */
export async function semanticScoresAsync(
  queries: unknown[], rows: Dict[],
): Promise<number[] | null> {
  try {
    if (loadConfig()["search_semantic_rank"] === false) return null;
    if (!embed.modelReady()) return null;
    const qtext = (queries ?? []).map((q) => String(q ?? "")).join(" ").slice(0, 600).trim();
    const texts = rows.map((it) => (
      String(it["title"] ?? "") + " " + String(it["snippet"] ?? "")
    ).slice(0, 800));
    if (!qtext || !texts.length) return null;
    const vecs = await embed.embedTexts([qtext, ...texts]);
    if (!vecs || vecs.length !== texts.length + 1) return null;
    const qv = vecs[0];
    return vecs.slice(1).map((dv) => embed.cosine(qv, dv));
  } catch {
    return null;
  }
}

/**
 * 按相关性 / 权威 / 时效 / 结构 / 多样性排序；不丢结果。
 *
 * semantic=false 强制纯词法；传 number[] 可注入外部相似度（对齐 Python 可选参数）。
 */
export function rankHits(
  items: unknown[],
  queries: unknown[],
  intent = "general",
  freshness = "",
  maxItems: number | null = null,
  semantic: number[] | false | null = null,
): Dict[] {
  const terms = new Set<string>();
  for (const q of queries ?? []) {
    for (const t of queryTerms(q)) terms.add(t);
  }
  const rows = dedupe(items);
  // 语义相似度由异步调用方预先算好注入（模型未就绪时传 null → 纯词法）
  const sem: number[] | null = semantic !== false && Array.isArray(semantic) ? semantic : null;
  const scored: Array<{ score: number; idx: number; item: Dict }> = [];
  rows.forEach((it, idx) => {
    const cov = coverage(it, terms);
    const auth = authority(it["url"], intent);
    const fresh = freshnessScore(it, intent, freshness);
    const struct = structureScore(it, terms);
    const stype = sourceType(it, intent);
    let qrank = 0;
    if (it["_qrank"] !== undefined && it["_qrank"] !== null) {
      const n = Math.trunc(Number(it["_qrank"]));
      qrank = Number.isFinite(n) ? Math.max(0, n) : 0;
    }
    const prank = 1 / (1 + qrank);
    let score: number;
    if (sem !== null) {
      const sim = Math.max(0, Number(sem[idx] ?? 0) || 0);
      score = 0.28 * cov + 0.22 * sim + 0.2 * Math.max(0, auth)
        + 0.12 * fresh + 0.08 * struct + 0.06 * stype + 0.04 * prank;
      it["rank_semantic"] = round4(sim);
    } else {
      score = 0.35 * cov + 0.2 * Math.max(0, auth) + 0.15 * fresh
        + 0.1 * struct + 0.1 * stype + 0.1 * prank;
    }
    if (auth < 0) score += auth * 0.3;
    it["rank_score"] = round4(score);
    const reasons: string[] = [];
    if (cov >= 0.5) reasons.push("query");
    if (sem !== null && Number(it["rank_semantic"] ?? 0) >= 0.55) reasons.push("semantic");
    if (auth >= 0.75) reasons.push("authority");
    if (auth < 0) reasons.push("low-authority");
    if (fresh >= 0.9 && (intent === "fresh" || intent === "news")) reasons.push("fresh");
    if (struct >= 0.6) reasons.push("structure");
    it["rank_reason"] = reasons.join("+");
    scored.push({ score, idx, item: it });
  });
  scored.sort((a, b) => b.score - a.score || a.idx - b.idx);
  const picked: Dict[] = [];
  const hostN = new Map<string, number>();
  for (const { item } of scored) {
    const h = hostOf(item["url"]);
    const n = hostN.get(h) ?? 0;
    if (h && n >= 2) continue;
    hostN.set(h, n + 1);
    picked.push(item);
  }
  // 域名上限导致的空位用剩余结果补齐，保证条数不打折
  if (maxItems && picked.length < maxItems) {
    const chosen = new Set<Dict>(picked);
    for (const { item } of scored) {
      if (chosen.has(item)) continue;
      picked.push(item);
      chosen.add(item);
      if (picked.length >= maxItems) break;
    }
  }
  return maxItems ? picked.slice(0, maxItems) : picked;
}

/**
 * 给「引擎链换源」用的廉价质量分：0 = 明显跑题，1 = 高度相关。
 * 查询词太少（如单字 / 纯符号）时无法判断，直接给 1，避免误换源。
 */
export function providerQuality(items: unknown[], query: unknown): number {
  const rows = (items ?? []).filter((it): it is Dict => Boolean(it) && typeof it === "object" && !Array.isArray(it));
  if (!rows.length) return 0;
  const terms = queryTerms(query);
  if (!terms.size) return 1;
  const head = rows.slice(0, 10);
  const cover = Math.max(...head.map((it) => coverage(it, terms)));
  const auth = Math.max(...head.map((it) => Math.max(0, authority(it["url"]))));
  return Math.min(1, cover * 0.8 + auth * 0.2);
}
