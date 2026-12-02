/**
 * 查询级检索缓存（P1）：对齐 app/search_cache.py。
 *
 * 缓存的是「服务商原始结果」，不含排序分：同一 provider + 检索式 + 条数在 TTL 内
 * 直接复用，排序仍按本轮 intent / freshness 重新算。时效类查询 TTL 自动缩短，
 * 避免把「昨天的股价」缓存一整天。
 *
 * 差异：Python 用 threading.Lock 保护读写；Bun 是单线程事件循环，
 * 同步读写本身不会交错，因此不额外加锁。
 */
import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { DATA_DIR, readJson, writeJson } from "@gm/shared";

type Dict = Record<string, unknown>;

export const CACHE_FILE = join(DATA_DIR, "cache", "search_cache.json");
export const MAX_ENTRIES = 600;

function load(): Dict {
  const data = readJson<unknown>(CACHE_FILE, {});
  return data && typeof data === "object" && !Array.isArray(data) ? (data as Dict) : {};
}

function save(data: Dict): void {
  try {
    mkdirSync(dirname(CACHE_FILE), { recursive: true });
    writeJson(CACHE_FILE, data);
  } catch {
    /* 缓存失败不能影响搜索 */
  }
}

/** 缓存键：provider|url|小写检索式|条数 的 sha1。 */
export function cacheKey(provider: unknown, url: unknown, query: unknown, count: unknown): string {
  const raw = `${String(provider ?? "")}|${String(url ?? "")}|${String(query ?? "").trim().toLowerCase()}|${String(count ?? "")}`;
  return createHash("sha1").update(raw, "utf8").digest("hex");
}

/** 时效类缩短，文档类放长；defaultTtl 来自设置里的 search_cache_ttl。 */
export function ttlFor(intent = "general", freshness = "", defaultTtl: unknown = 3600): number {
  let base = Number.parseInt(String(defaultTtl || 3600), 10);
  if (!Number.isFinite(base)) base = 3600;
  base = Math.max(60, base);
  if (freshness === "hour" || freshness === "day" || intent === "fresh" || intent === "news") {
    return Math.min(base, 15 * 60);
  }
  if (intent === "docs" || intent === "academic" || intent === "howto") {
    return Math.min(Math.max(base, 60 * 60), 12 * 3600);
  }
  return Math.min(base, 6 * 3600);
}

/** 命中返回 items；未命中 / 过期 / 关闭返回 null。 */
export function get(
  provider: unknown, url: unknown, query: unknown, count: unknown, enabled = true,
): unknown[] | null {
  if (!enabled) return null;
  const k = cacheKey(provider, url, query, count);
  const now = Date.now() / 1000;
  const data = load();
  const rec = data[k];
  if (!rec || typeof rec !== "object" || Array.isArray(rec)) return null;
  const row = rec as Dict;
  let ts = Number(row["ts"] ?? 0);
  if (!Number.isFinite(ts)) ts = 0;
  let ttl = Number(row["ttl"] ?? 0);
  if (!Number.isFinite(ttl)) ttl = 0;
  if (!ts || !ttl || now - ts > ttl) {
    delete data[k];
    save(data);
    return null;
  }
  const items = row["items"];
  return Array.isArray(items) ? items : null;
}

export function put(
  provider: unknown, url: unknown, query: unknown, count: unknown,
  items: unknown[], ttl: unknown = 3600,
): void {
  if (!items || !items.length) return;
  const k = cacheKey(provider, url, query, count);
  const now = Date.now() / 1000;
  let data = load();
  // 清过期 + 控制条目数
  for (const key of Object.keys(data)) {
    const rec = data[key];
    if (!rec || typeof rec !== "object" || Array.isArray(rec)) {
      delete data[key];
      continue;
    }
    const row = rec as Dict;
    const ts = Number(row["ts"] ?? 0);
    const t = Number(row["ttl"] ?? 0);
    if (!Number.isFinite(ts) || !Number.isFinite(t) || now - ts > t) delete data[key];
  }
  let ttlNum = Number.parseInt(String(ttl || 3600), 10);
  if (!Number.isFinite(ttlNum)) ttlNum = 3600;
  data[k] = { ts: now, ttl: Math.max(60, ttlNum), items: items.slice(0, 30) };
  if (Object.keys(data).length > MAX_ENTRIES) {
    const keep = Object.entries(data)
      .sort((a, b) => {
        const ta = Number((a[1] as Dict)["ts"] ?? 0);
        const tb = Number((b[1] as Dict)["ts"] ?? 0);
        return (Number.isFinite(tb) ? tb : 0) - (Number.isFinite(ta) ? ta : 0);
      })
      .slice(0, MAX_ENTRIES);
    data = Object.fromEntries(keep);
  }
  save(data);
}

export function clear(): void {
  save({});
}
