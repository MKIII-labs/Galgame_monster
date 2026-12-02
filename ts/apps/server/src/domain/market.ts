/**
 * 插件市场：DSH 生态只读索引 + 官方插件市场索引（对齐 app/market.py）。
 *
 * DSH 数据来自公开 JSON，服务端分页 + 6 小时缓存；官方索引从
 * config.plugin_index_url 拉取，留空时读随包 resources/plugins/market.json。
 */
import { mkdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DATA_DIR, RESOURCES_DIR, readJson, writeJson } from "@gm/shared";
import { loadConfig } from "./config.ts";

type Dict = Record<string, unknown>;

const CACHE_FILE = resolve(DATA_DIR, "cache", "dsh_plugins.json");
const DSH_INDEX_URL = "https://awesome-dsh-plugin.com/plugins.json";
const DSH_TTL = 6 * 3600;
const DSH_MAX_PAGE = 60;
const DSH_MAX_BYTES = 32 * 1024 * 1024;

const PLUGIN_INDEX_FILE = resolve(RESOURCES_DIR, "plugins", "market.json");
const PLUGIN_INDEX_CACHE = resolve(DATA_DIR, "cache", "plugin_index.json");
const PLUGIN_INDEX_TTL = 3600;
const PLUGIN_INDEX_MAX_BYTES = 2 * 1024 * 1024;
const PLUGIN_ID_RE = /^[A-Za-z0-9_-]{1,40}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;

function isDict(v: unknown): v is Dict {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function intOr(v: unknown, fallback: number): number {
  const n = typeof v === "number" ? v : Number.parseInt(String(v ?? ""), 10);
  return Number.isFinite(n) ? Math.trunc(n) : fallback;
}

async function fetchJson(url: string, timeoutMs: number, maxBytes: number): Promise<unknown> {
  const resp = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  const buf = new Uint8Array(await resp.arrayBuffer());
  if (buf.length > maxBytes) throw new Error("索引文件过大");
  return JSON.parse(new TextDecoder().decode(buf));
}

// ---------------- DSH 索引 ----------------

function cleanItem(p: unknown): Dict | null {
  if (!isDict(p)) return null;
  let desc = p["description"];
  if (isDict(desc)) {
    desc = { zh: String(desc["zh"] ?? ""), en: String(desc["en"] ?? "") };
  } else if (desc === null || desc === undefined) {
    desc = { zh: "", en: "" };
  } else {
    desc = { zh: String(desc), en: "" };
  }
  const caps = Array.isArray(p["capabilities"]) ? (p["capabilities"] as unknown[]) : [];
  return {
    name: String(p["name"] ?? ""),
    owner: String(p["owner"] ?? ""),
    url: String(p["url"] ?? ""),
    page: String(p["page"] ?? ""),
    category: String(p["category"] ?? ""),
    description: desc,
    npm: p["npm"] ?? null,
    version: p["version"] ?? null,
    stars: p["stars"] ?? null,
    downloads: p["downloads"] ?? null,
    capabilities: caps.slice(0, 8).map((c) => String(c)),
    install: String(p["install"] ?? ""),
    added: String(p["added"] ?? ""),
  };
}

function categoryLabels(raw: unknown): Dict {
  const out: Dict = {};
  if (isDict(raw)) {
    for (const [k, v] of Object.entries(raw)) {
      out[String(k)] = isDict(v) ? String(v["zh"] || v["en"] || k) : String(v ?? k);
    }
  }
  return out;
}

function loadDshCache(): Dict | null {
  const cached = readJson<unknown>(CACHE_FILE, null);
  return isDict(cached) && isDict(cached["data"]) ? cached : null;
}

async function dshIndex(force = false): Promise<[Dict, Dict]> {
  const now = Date.now() / 1000;
  if (!force) {
    const cached = loadDshCache();
    if (cached && now - Number(cached["at"] ?? 0) < DSH_TTL) {
      return [cached["data"] as Dict, { stale: false, cached_at: cached["at"] ?? 0 }];
    }
  }
  try {
    const data = await fetchJson(DSH_INDEX_URL, 20_000, DSH_MAX_BYTES);
    if (!isDict(data) || !Array.isArray(data["plugins"])) {
      throw new Error("返回格式不是插件索引");
    }
    mkdirSync(dirname(CACHE_FILE), { recursive: true });
    writeJson(CACHE_FILE, { at: now, data });
    return [data, { stale: false, cached_at: now }];
  } catch (err) {
    const cached = loadDshCache();
    if (cached) {
      return [cached["data"] as Dict, {
        stale: true, error: (err as Error).message, cached_at: cached["at"] ?? 0,
      }];
    }
    throw new Error(`拉取 DSH 插件索引失败：${(err as Error).message}`);
  }
}

export async function dshPage(opts: {
  q?: unknown; category?: unknown; page?: unknown; size?: unknown; force?: boolean;
} = {}): Promise<Dict> {
  const [data, meta] = await dshIndex(Boolean(opts.force));
  const items = (Array.isArray(data["plugins"]) ? data["plugins"] : []) as unknown[];
  const query = String(opts.q ?? "").trim().toLowerCase();
  const cat = String(opts.category ?? "").trim();

  const hit = (p: Dict): boolean => {
    if (cat && String(p["category"] ?? "") !== cat) return false;
    if (!query) return true;
    const desc = p["description"];
    const hay = [
      String(p["name"] ?? ""), String(p["owner"] ?? ""), String(p["npm"] ?? ""),
      isDict(desc) ? String(desc["zh"] ?? "") : String(desc ?? ""),
      isDict(desc) ? String(desc["en"] ?? "") : "",
    ].join(" ").toLowerCase();
    return hay.includes(query);
  };

  const rows = items.filter((p): p is Dict => isDict(p) && hit(p));
  const size = Math.max(6, Math.min(DSH_MAX_PAGE, intOr(opts.size, 24)));
  const page = Math.max(1, intOr(opts.page, 1));
  const start = (page - 1) * size;
  const chunk = rows.slice(start, start + size).map(cleanItem).filter(Boolean);
  return {
    items: chunk,
    total: rows.length,
    page,
    size,
    categories: categoryLabels(data["categories"]),
    updated: String(data["updated"] ?? ""),
    count: intOr(data["count"], items.length),
    stale: Boolean(meta["stale"]),
    error: meta["error"] || "",
    cached_at: meta["cached_at"] || 0,
  };
}

// ---------------- 官方插件市场 ----------------

function cleanPlugin(it: unknown): Dict | null {
  if (!isDict(it)) return null;
  const pid = String(it["id"] ?? "").trim();
  if (!PLUGIN_ID_RE.test(pid)) return null;
  let url = String(it["url"] ?? "").trim();
  if (url && !url.toLowerCase().startsWith("https://")) url = "";
  let sha = String(it["sha256"] ?? "").trim().toLowerCase();
  if (!SHA256_RE.test(sha)) sha = "";
  const perms = Array.isArray(it["permissions"]) ? (it["permissions"] as unknown[]) : [];
  return {
    id: pid,
    name: String(it["name"] || pid),
    version: String(it["version"] ?? ""),
    author: String(it["author"] ?? ""),
    description: String(it["description"] ?? ""),
    permissions: perms.slice(0, 12).map((x) => String(x)),
    homepage: String(it["homepage"] ?? ""),
    url,
    sha256: sha,
    size: Math.max(0, intOr(it["size"], 0)),
  };
}

function validateIndex(data: unknown): { items: Dict[]; updated: string } {
  if (!isDict(data) || !Array.isArray(data["items"])) {
    throw new Error("索引格式不对（需要 items 数组）");
  }
  const items: Dict[] = [];
  const seen = new Set<string>();
  for (const it of data["items"]) {
    const row = cleanPlugin(it);
    if (row && !seen.has(String(row["id"]))) {
      seen.add(String(row["id"]));
      items.push(row);
    }
  }
  return { items, updated: String(data["updated"] ?? "") };
}

export async function pluginIndex(force = false): Promise<Dict> {
  const cfg = loadConfig();
  const url = String(cfg["plugin_index_url"] ?? "").trim();
  if (!url) {
    try {
      const raw = JSON.parse(readFileSync(PLUGIN_INDEX_FILE, "utf8")) as unknown;
      return { ...validateIndex(raw), stale: false, source: "local", error: "" };
    } catch (err) {
      return {
        items: [], updated: "", stale: false, source: "local",
        error: `读取随包索引失败：${(err as Error).message}`,
      };
    }
  }

  const ttl = Math.max(0, intOr(cfg["plugin_index_ttl"], PLUGIN_INDEX_TTL));
  const now = Date.now() / 1000;
  const cached = (): Dict | null => {
    const c = readJson<unknown>(PLUGIN_INDEX_CACHE, null);
    return isDict(c) && c["url"] === url && isDict(c["data"]) ? c : null;
  };
  const ok = (data: Dict, stale = false, error = ""): Dict =>
    ({ ...data, stale, source: "remote", error });

  if (!force) {
    const c = cached();
    if (c && now - Number(c["at"] ?? 0) < ttl) return ok(c["data"] as Dict);
  }
  try {
    if (!url.toLowerCase().startsWith("https://")) {
      throw new Error("索引地址必须是 https://");
    }
    const data = validateIndex(await fetchJson(url, 15_000, PLUGIN_INDEX_MAX_BYTES));
    mkdirSync(dirname(PLUGIN_INDEX_CACHE), { recursive: true });
    writeJson(PLUGIN_INDEX_CACHE, { at: now, url, data });
    return ok(data);
  } catch (err) {
    const c = cached();
    if (c) return ok(c["data"] as Dict, true, (err as Error).message);
    throw new Error(`拉取插件市场索引失败：${(err as Error).message}`);
  }
}
