/**
 * 配置读取与派生判断：对齐 app/config.py 的 default_config / load_config /
 * get_api_conf / context_limits 依赖的那几个判断函数。
 *
 * 默认值来自迁移期导出的 legacy-static.json（app 常量），运行时不再依赖 Python。
 */
import { cloneContainers, readJsonCopy, writeJson, writeJsonAsync } from "@gm/shared";
import { CONFIG_FILE } from "@gm/shared";
import legacy from "../../../../packages/shared/src/generated/legacy-static.json";

type Dict = Record<string, unknown>;

export const DEFAULT_CONFIG = legacy.default_config as Dict;
const API_PROVIDERS = legacy.api_providers as Record<
  string,
  { url_default: string; model_default: string; protocol_default: string }
>;
const OBSOLETE_KEYS = new Set(legacy.obsolete_keys as string[]);
const LIST_KEYS = legacy.list_keys as string[];
/** reserve 上限（对齐 app/config.py MAX_RESERVE） */
export const MAX_RESERVE = 32000;

/** 旧版键名兼容：deepseek_* / dashscope_* → chat_* / vision_* */
const LEGACY_PREFIXES: Array<[string, string]> = [
  ["deepseek", "chat"],
  ["dashscope", "vision"],
];
const LEGACY_SUFFIXES = ["api_key", "url", "model", "protocol", "presets"];

export function defaultConfig(): Dict {
  return cloneContainers(DEFAULT_CONFIG);
}

export function loadConfig(): Dict {
  const raw = readJsonCopy<unknown>(CONFIG_FILE, null);
  const data: Dict = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Dict) : {};
  for (const [oldName, newName] of LEGACY_PREFIXES) {
    for (const suf of LEGACY_SUFFIXES) {
      const ok = `${oldName}_${suf}`;
      const nk = `${newName}_${suf}`;
      if (ok in data && !data[nk]) data[nk] = data[ok];
    }
  }
  for (const [key, val] of Object.entries(DEFAULT_CONFIG)) {
    if (!(key in data)) data[key] = cloneContainers(val);
  }
  return data;
}

/** 列表型配置统一成数组：兼容旧客户端的换行 / 逗号分隔字符串。 */
function listValue(value: unknown): string[] {
  let parts: string[];
  if (typeof value === "string") {
    parts = value.split(/[\s,;，；]+/);
  } else if (Array.isArray(value)) {
    parts = [];
    for (const item of value) {
      if (typeof item === "string") parts.push(...item.split(/[\s,;，；]+/));
      else if (item) parts.push(String(item));
    }
  } else {
    return [];
  }
  return parts.map((p) => p.trim()).filter(Boolean);
}

/** 落盘配置：清掉废弃键、规整列表型字段；写失败抛错（对齐 save_config）。 */
export function saveConfig(cfg: Dict): void {
  const out = normalizedConfig(cfg);
  if (!writeJson(CONFIG_FILE, out)) throw new Error("写入配置失败");
}

/** 异步版保存：重试退避不阻塞事件循环；设置页热路径优先用它。 */
export async function saveConfigAsync(cfg: Dict): Promise<void> {
  const out = normalizedConfig(cfg);
  if (!(await writeJsonAsync(CONFIG_FILE, out))) throw new Error("写入配置失败");
}

function normalizedConfig(cfg: Dict): Dict {
  const out: Dict = {};
  for (const [k, v] of Object.entries(cfg)) {
    if (!OBSOLETE_KEYS.has(k)) out[k] = v;
  }
  for (const k of LIST_KEYS) {
    if (k in out) out[k] = listValue(out[k]);
  }
  return out;
}

export function isLocalUrl(url: unknown): boolean {  const u = String(url ?? "").toLowerCase();
  return Boolean(u) && (u.includes("11434") || u.includes("ollama"));
}

export function hybridOn(cfg: Dict = loadConfig()): boolean {
  return ["on", "light"].includes(String(cfg["hybrid_mode"] ?? "off").trim().toLowerCase());
}

export function lightChatMode(cfg: Dict = loadConfig()): boolean {
  return String(cfg["hybrid_mode"] ?? "off").trim().toLowerCase() === "light";
}

export function lightChatIsLocal(cfg: Dict = loadConfig()): boolean {
  return lightChatMode(cfg) && isLocalUrl(cfg["light_url"]);
}

/** 对齐 app/config.py resolve_endpoint */
export function resolveEndpoint(url: unknown): string {
  let u = String(url ?? "").trim();
  if (!u) return u;
  const base = u.replace(/\/+$/, "");
  if (base.endsWith("/chat/completions")) return base;
  if (base.endsWith("/v1")) return base + "/chat/completions";
  return base + "/v1/chat/completions";
}

/** 对齐 app/providers.py kind_of */
export function apiKind(provider: string, cfg: Dict = loadConfig()): "openai" | "anthropic" {
  if (provider === "chat" && lightChatMode(cfg)) {
    const explicit = String(cfg["light_kind"] ?? "").trim().toLowerCase();
    if (explicit === "openai" || explicit === "anthropic") return explicit;
    return String(cfg["light_url"] ?? "").toLowerCase().includes("anthropic")
      ? "anthropic"
      : "openai";
  }
  const explicit = String(cfg[`${provider}_kind`] ?? "").trim().toLowerCase();
  if (explicit === "openai" || explicit === "anthropic") return explicit;
  const url = String(cfg[`${provider}_url`] ?? "").trim()
    || API_PROVIDERS[provider]?.url_default
    || "";
  return url.toLowerCase().includes("anthropic") ? "anthropic" : "openai";
}

/** 对齐 app/config.py get_api_conf：返回 [key, url, model]。 */
export function getApiConf(provider: string, cfg: Dict = loadConfig()): [string, string, string] {
  if (provider === "chat" && lightChatMode(cfg)) {
    const lu = String(cfg["light_url"] ?? "").trim();
    const lm = String(cfg["light_model"] ?? "").trim();
    if (!lu || !lm) return ["", "", ""];
    let lk = String(cfg["light_api_key"] ?? "").trim();
    if (!lk && isLocalUrl(lu)) lk = "ollama";
    const url = apiKind("light", cfg) === "openai" ? resolveEndpoint(lu) : lu;
    return [lk, url, lm];
  }
  const p = API_PROVIDERS[provider] ?? { url_default: "", model_default: "" };
  const key = String(cfg[`${provider}_api_key`] ?? "").trim();
  let url = String(cfg[`${provider}_url`] ?? "").trim() || p.url_default;
  const model = String(cfg[`${provider}_model`] ?? "").trim() || p.model_default;
  if (apiKind(provider, cfg) === "openai") url = resolveEndpoint(url);
  return [key, url, model];
}

/** 对齐 app/config.py get_api_protocol：视觉接口的协议（openai / native）。 */
export function getApiProtocol(provider: string, cfg: Dict = loadConfig()): string {
  const p = API_PROVIDERS[provider];
  return String(cfg[`${provider}_protocol`] ?? "").trim() || p?.protocol_default || "";
}

/** 对齐 app/config.py use_chat_for_vision：识图优先走聊天模型还是视觉 API。 */
export function useChatForVision(cfg: Dict = loadConfig()): boolean {
  if (lightChatIsLocal(cfg)) return false;
  if (Boolean(cfg["vision_prefer_api"])) return false;
  return Boolean(getApiConf("chat", cfg)[0]);
}

export interface ProviderEntry {
  name: string;
  kind: "openai" | "anthropic";
  key: string;
  url: string;
  model: string;
}

/** 对齐 app/config.py provider_chain：主配置 + chat_fallback 预设（只含配置完整的项）。 */
export function providerChain(cfg: Dict = loadConfig()): ProviderEntry[] {
  if (lightChatMode(cfg)) {
    const [key, url, model] = getApiConf("chat", cfg);
    return [{ name: "main", kind: apiKind("chat", cfg), key, url, model }];
  }
  const out: ProviderEntry[] = [];
  const [key, url, model] = getApiConf("chat", cfg);
  out.push({ name: "main", kind: apiKind("chat", cfg), key, url, model });
  const presets = cfg["chat_presets"];
  const names = cfg["chat_fallback"];
  for (const raw of Array.isArray(names) ? names : []) {
    const p = presets && typeof presets === "object" && !Array.isArray(presets)
      ? (presets as Dict)[String(raw)] : null;
    if (!p || typeof p !== "object" || Array.isArray(p)) continue;
    const row = p as Dict;
    let purl = String(row["url"] ?? "").trim();
    const pkey = String(row["key"] ?? row["api_key"] ?? "").trim();
    const pmodel = String(row["model"] ?? "").trim();
    if (!purl || !pmodel) continue;
    const kind = apiKindOfUrl(purl, row["kind"]);
    if (kind === "openai") purl = resolveEndpoint(purl);
    out.push({ name: String(raw), kind, key: pkey, url: purl, model: pmodel });
  }
  return out;
}

function apiKindOfUrl(url: unknown, explicit: unknown): "openai" | "anthropic" {
  const k = String(explicit ?? "").trim().toLowerCase();
  if (k === "openai" || k === "anthropic") return k;
  return String(url ?? "").toLowerCase().includes("anthropic") ? "anthropic" : "openai";
}

/** 单次请求真正生效的输出上限（对齐 app/context.py effective_output_cap）。 */
export function effectiveOutputCap(limit: number | null = null, cfg: Dict = loadConfig()): number {
  let lim = limit;
  if (lim === null) lim = contextLimits(cfg).limit;
  let cap = Number.parseInt(String(cfg["chat_max_tokens"] ?? 0), 10) || 0;
  let ratio = Number.parseFloat(String(cfg["chat_output_window_ratio"] ?? 0.25));
  if (!Number.isFinite(ratio)) ratio = 0.25;
  if (lim > 0 && ratio > 0) {
    const byRatio = Math.max(1024, Math.trunc(lim * Math.min(1, ratio)));
    cap = cap <= 0 ? byRatio : Math.min(cap, byRatio);
  }
  return Math.max(0, cap);
}

/** 可用提示词预算：`min(窗口*压缩阈值, 窗口 - 输出上限 - headroom)`。 */
export function requestBudget(cfg: Dict = loadConfig()): number {
  const { limit } = contextLimits(cfg);
  if (limit <= 0) return 0; // 不限窗口 = 没有提示词预算，压缩不触发
  let ratio = Number(cfg["compress_ratio"] || 0.8);
  if (!Number.isFinite(ratio)) ratio = 0.8;
  ratio = Math.max(0.3, Math.min(0.95, ratio));
  const out = effectiveOutputCap(limit, cfg);
  let headroom = 0;
  const rawHead = cfg["chat_output_headroom"];
  if (rawHead !== null && rawHead !== undefined && rawHead !== "") {
    const n = Number(rawHead);
    if (Number.isFinite(n)) headroom = Math.trunc(n);
  }
  const byRatio = Math.trunc(limit * ratio);
  const byWindow = limit - out - Math.max(0, headroom);
  // 小窗口保底不能超过窗口的一半，否则预算会大于窗口本身
  const floor = Math.max(512, Math.min(8000, Math.floor(limit / 2)));
  return Math.max(floor, Math.min(byRatio, byWindow));
}

/** 上下文窗口：只认用户填的 chat_context_limit（0 = 不限）。 */
export function modelContextLimit(cfg: Dict = loadConfig()): number {  const n = Number.parseInt(String(cfg["chat_context_limit"] ?? 0), 10);
  return Math.max(0, Number.isFinite(n) ? n : 0);
}

export interface ContextLimits {
  limit: number;
  reserve: number;
}

/** 思考参数模式：off / openai / deepseek / ollama；配置为空时按接口地址自动判断。 */
export function effectiveThinkMode(url: unknown, cfg: Dict = loadConfig()): string {
  const mode = String(cfg["chat_think_mode"] ?? "").trim();
  if (mode === "off" || mode === "openai" || mode === "deepseek") return mode;
  if (isLocalUrl(url)) return "ollama";
  return String(url ?? "").toLowerCase().includes("deepseek") ? "deepseek" : "openai";
}

/** 生成思考相关请求参数（对齐 app/config.py thinking_payload）。 */
export function thinkingPayload(mode: string, enabled: boolean, level: unknown): Dict {
  const lv = String(level ?? "high").trim() || "high";
  if (mode === "off") return {};
  if (mode === "ollama") return { reasoning_effort: enabled ? lv : "none" };
  if (mode === "openai") return enabled ? { reasoning_effort: lv } : {};
  const out: Dict = { thinking: { type: enabled ? "enabled" : "disabled" } };
  if (enabled) out["reasoning_effort"] = lv;
  return out;
}

/** 对齐 app/config.py normalize_content：多模态数组只拼 text 片段。 */
export function normalizeContent(content: unknown): string {
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const item of content) {
      if (item && typeof item === "object" && !Array.isArray(item)) {
        const t = (item as Dict)["text"];
        if (t) parts.push(String(t));
      } else if (typeof item === "string") {
        parts.push(item);
      }
    }
    return parts.join("\n");
  }
  return content === null || content === undefined ? "" : String(content);
}

/** 对齐 app/context.py context_limits（不传 model：取当前 chat 模型，但窗口不看模型名）。 */
export function contextLimits(cfg: Dict = loadConfig()): ContextLimits {
  let limit = modelContextLimit(cfg);
  if (lightChatIsLocal(cfg)) {
    const n = Number.parseInt(String(cfg["local_context_limit"] ?? 12000), 10);
    limit = Number.isFinite(n) ? n : 12000;
  } else if (hybridOn(cfg) && !lightChatMode(cfg)) {
    const hl = Number.parseInt(String(cfg["hybrid_context_limit"] ?? 0), 10) || 0;
    if (hl > 0) limit = hl;
  }
  if (limit <= 0) return { limit: 0, reserve: 0 };
  const raw = lightChatIsLocal(cfg) ? cfg["local_reserve_output"] : cfg["chat_reserve_output"];
  let reserve = 16384;
  if (raw !== null && raw !== undefined && raw !== "") {
    const n = Number.parseInt(String(raw), 10);
    if (Number.isFinite(n)) reserve = n;
  }
  if (reserve < 0) reserve = 0;
  reserve = Math.min(reserve, MAX_RESERVE, Math.max(0, Math.floor(limit / 2)));
  return { limit, reserve };
}
