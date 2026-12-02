/**
 * 账户余额查询（对齐 app/balance.py）：内置 DeepSeek，其它厂商可自定义余额地址。
 */
import { getApiConf, loadConfig } from "./config.ts";
import type { Dict } from "./mobile/types.ts";

const DEEPSEEK_BALANCE_PATH = "/user/balance";

// 搜索服务商的内置余额接口（能用搜索 Key 直接查的）
const SEARCH_BALANCE: Record<string, string> = {
  bocha: "https://api.bochaai.com/v1/fund/remaining",
  tavily: "https://api.tavily.com/usage",
};

function searchConf(): [string, string, string] {
  const cfg = loadConfig();
  const provider = String(cfg["search_provider"] ?? "auto").trim() || "auto";
  const key = String(cfg["search_api_key"] ?? "").trim();
  const url = String(cfg["search_balance_url"] ?? "").trim()
    || SEARCH_BALANCE[provider] || "";
  return [provider, key, url];
}

/** 余额接口地址：优先自定义，其次按 API 地址自动识别 DeepSeek。 */
export function balanceEndpoint(provider: string): string {
  if (provider === "search") {
    const [, , url] = searchConf();
    return url;
  }
  const cfg = loadConfig();
  const custom = String(cfg[`${provider}_balance_url`] ?? "").trim();
  if (custom) return custom;
  const apiUrl = getApiConf(provider)[1];
  if (apiUrl.toLowerCase().includes("deepseek")) {
    try {
      const parsed = new URL(apiUrl);
      if (parsed.protocol && parsed.host) {
        return `${parsed.protocol}//${parsed.host}${DEEPSEEK_BALANCE_PATH}`;
      }
    } catch {
      return "";
    }
  }
  return "";
}

function searchItems(provider: string, data: unknown): [Dict[], boolean | null] {
  const items: Dict[] = [];
  let isAvailable: boolean | null = null;
  if (!data || typeof data !== "object" || Array.isArray(data)) return [items, isAvailable];
  const row = data as Dict;
  if (provider === "bocha") {
    const inner = row["data"];
    const rem = inner && typeof inner === "object" && !Array.isArray(inner)
      ? (inner as Dict)["remaining"] : null;
    if (rem !== null && rem !== undefined) {
      items.push({ label: "余额", total: `${rem} 元`, granted: "", topped: "" });
      const n = Number(rem);
      if (Number.isFinite(n)) isAvailable = n > 0;
    }
    return [items, isAvailable];
  }
  if (provider === "tavily") {
    const k = row["key"] && typeof row["key"] === "object" && !Array.isArray(row["key"])
      ? row["key"] as Dict : {};
    const a = row["account"] && typeof row["account"] === "object" && !Array.isArray(row["account"])
      ? row["account"] as Dict : {};
    if (Object.keys(k).length) {
      items.push({
        label: "本 Key 已用",
        total: `${k["usage"] ?? "?"} / ${k["limit"] ?? "?"} 次`, granted: "", topped: "",
      });
      const used = Number(k["usage"] ?? 0);
      const limit = Number(k["limit"] ?? 0);
      if (Number.isFinite(used) && Number.isFinite(limit)) isAvailable = used < limit;
    }
    if (Object.keys(a).length) {
      const plan = String(a["current_plan"] ?? "");
      items.push({
        label: "账户",
        total: `${a["plan_usage"] ?? "?"} / ${a["plan_limit"] ?? "?"} 次`
          + (plan ? `（${plan}）` : ""),
        granted: "",
        topped: "",
      });
    }
    return [items, isAvailable];
  }
  return [items, isAvailable];
}

function unsupported(provider: string): Dict {
  if (provider === "search") {
    const [sp] = searchConf();
    if (sp === "auto") {
      return {
        ok: false, supported: false,
        error: "自动模式走各引擎的免注册额度，没有统一余额；"
          + "填了 Key 的引擎请到各自控制台查看用量",
      };
    }
    if (sp === "volc") {
      return {
        ok: false, supported: false,
        error: "豆包搜索没有搜索 Key 级别的余额接口；"
          + "请在火山引擎控制台 → 费用中心查看（每月免费 500 次）",
      };
    }
    return {
      ok: false, supported: false,
      error: "该搜索服务商未内置余额查询；如厂商提供，请填写「余额查询地址」",
    };
  }
  return {
    ok: false, supported: false,
    error: "该接口未内置余额查询；如厂商提供，请在下方填写「余额查询地址」",
  };
}

/** 查询余额；返回 {ok, supported, items, is_available, raw, error}。 */
export async function queryBalance(providerInput: unknown): Promise<Dict> {
  const provider = String(providerInput || "chat");
  const url = balanceEndpoint(provider);
  if (!url) return unsupported(provider);

  let apiKey: string;
  if (provider === "search") {
    apiKey = searchConf()[1];
  } else {
    apiKey = getApiConf(provider)[0];
  }
  if (!apiKey) return { ok: false, supported: true, error: "尚未配置 API 密钥" };

  let data: unknown;
  try {
    const resp = await fetch(url, {
      headers: { Authorization: `Bearer ${apiKey}`, Accept: "application/json" },
      signal: AbortSignal.timeout(15_000),
    });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    data = await resp.json();
  } catch (e) {
    return { ok: false, supported: true, error: `查询失败：${(e as Error).message}` };
  }

  const items: Dict[] = [];
  let isAvailable: boolean | null = null;
  if (provider === "search") {
    const [rows, available] = searchItems(searchConf()[0], data);
    items.push(...rows);
    isAvailable = available;
  }
  if (data && typeof data === "object" && !Array.isArray(data)) {
    const row = data as Dict;
    if (Array.isArray(row["balance_infos"])) {
      // DeepSeek：{is_available, balance_infos:[{currency,total_balance,...}]}
      if (typeof row["is_available"] === "boolean") isAvailable = row["is_available"];
      for (const b of row["balance_infos"]) {
        if (b && typeof b === "object" && !Array.isArray(b)) {
          const item = b as Dict;
          items.push({
            label: item["currency"] ?? "",
            total: item["total_balance"] ?? "",
            granted: item["granted_balance"] ?? "",
            topped: item["topped_up_balance"] ?? "",
          });
        }
      }
    }
    if (!items.length) {
      // 通用兜底：尝试搬出常见数值字段
      for (const k of ["total_balance", "balance", "available", "remaining",
        "credit", "quota", "credits"]) {
        const v = row[k];
        if (k in row && v !== null && v !== undefined
          && typeof v !== "object") {
          items.push({ label: k, total: v, granted: "", topped: "" });
        }
      }
    }
    if (!items.length) {
      return { ok: true, supported: true, items, is_available: isAvailable, raw: data };
    }
  }
  return { ok: true, supported: true, items, is_available: isAvailable };
}
