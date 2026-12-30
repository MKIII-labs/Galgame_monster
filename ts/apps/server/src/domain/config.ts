/**
 * 配置读取与派生判断：默认值、接口配置、输出上限、思考参数与上下文限制。
 *
 * 默认值来自迁移期导出的 legacy-static.json，运行时不再依赖 Python。
 */
import { cloneContainers, readJsonCopy, writeJson, writeJsonAsync } from "@gm/shared";
import { CONFIG_FILE } from "@gm/shared";
import legacy from "../../../../packages/shared/src/generated/legacy-static.json";
type Dict = Record<string, unknown>;
export const DEFAULT_CONFIG = Object.assign({}, legacy.default_config, {
  // 单次输出上限默认放宽到 128000（原 8192 对长回复/思考模型偏小）；设置页不再限制最大值。
  chat_max_tokens: 128000,
  // 原生视觉：每回合工具附图上限（0 = 不限）；可在设置里修改。
  agent_native_vision_max: 8,
  // 验收子代理默认关闭：仍可定义验收项，需要 finish 前独立复核时在设置里开启。
  agent_acceptance_review: false,
  backup_auto_enabled: true,
  backup_auto_interval_hours: 6,
  backup_auto_min_interval_minutes: 60,
  backup_auto_idle_minutes: 10,
  backup_auto_keep_recent: 6,
  backup_auto_keep_daily: 7,
  backup_auto_keep_weekly: 4,
  backup_auto_max_gb: 8,
  backup_pre_restore_keep: 3,
  backup_trash_days: 7,
  backup_extra_dir: "",
  // 通知：免打扰与静默时段；事件 × 通道矩阵（notify_<事件>_<通道>）由旧开关迁移而来
  notify_dnd: false,
  notify_quiet_enabled: false,
  notify_quiet_start: "22:00",
  notify_quiet_end: "08:00",
  notify_done_banner: true,
  notify_done_sound: true,
  notify_done_center: true,
  notify_ask_banner: true,
  notify_ask_sound: true,
  notify_ask_center: true,
  notify_error_banner: true,
  notify_error_sound: true,
  notify_error_center: true,
  notify_remind_banner: true,
  notify_remind_sound: true,
  notify_remind_center: true,
}) as Dict;
const NOTIFY_EVENTS = ["done", "ask", "error", "remind"];
const NOTIFY_CHANNELS = ["banner", "sound", "center"];
function switchFlag(v: unknown, def = true): boolean {
  if (v === undefined || v === null) return def;
  if (typeof v === "string") return !["false", "0", "no", "off"].includes(v.trim().toLowerCase());
  return Boolean(v);
}
/** 旧通知开关（notify_banner / notify_sound / notify_done 等）一次性迁移到事件 × 通道矩阵；已有新键不覆盖。 */
function migrateNotifyMatrix(data: Dict): void {
  const eventOn = (ev: string): boolean => (ev === "remind" ? true : switchFlag(data["notify_" + ev], true));
  for (const ev of NOTIFY_EVENTS) {
    for (const ch of NOTIFY_CHANNELS) {
      const key = `notify_${ev}_${ch}`;
      if (key in data) continue;
      const master = ch === "center" ? true : switchFlag(data["notify_" + ch], true);
      data[key] = eventOn(ev) && master;
    }
  }
}
const API_PROVIDERS = legacy.api_providers as Record<
  string, { url_default: string; model_default: string; protocol_default: string }
>;
const LIST_KEYS = legacy.list_keys as string[];
/** 旧版键名兼容：deepseek_* / dashscope_* → chat_* / vision_* */
const LEGACY_PREFIXES: Array<[string, string]> = [["deepseek", "chat"], ["dashscope", "vision"], ];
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
  migrateNotifyMatrix(data);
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
/** 落盘配置：规整列表型字段；写失败抛错（对齐 save_config）。 */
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
  const out: Dict = { ...cfg };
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
export function resolveEndpoint(url: unknown): string {
  let u = String(url ?? "").trim();
  if (!u) return u;
  const base = u.replace(/\/+$/, "");
  if (base.endsWith("/chat/completions")) return base;
  if (base.endsWith("/v1")) return base + "/chat/completions";
  return base + "/v1/chat/completions";
}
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
    || API_PROVIDERS[provider]?.url_default || "";
  return url.toLowerCase().includes("anthropic") ? "anthropic" : "openai";
}
/** 返回 [key, url, model]。 */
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
/** 视觉接口的协议（openai / native）。 */
export function getApiProtocol(provider: string, cfg: Dict = loadConfig()): string {
  const p = API_PROVIDERS[provider];
  return String(cfg[`${provider}_protocol`] ?? "").trim() || p?.protocol_default || "";
}
/** 识图优先走聊天模型还是视觉 API。 */
export function useChatForVision(cfg: Dict = loadConfig()): boolean {
  if (lightChatIsLocal(cfg)) return false;
  if (Boolean(cfg["vision_prefer_api"])) return false;
  return Boolean(getApiConf("chat", cfg)[0]);
}
interface ProviderEntry {
  name: string;
  kind: "openai" | "anthropic";
  key: string;
  url: string;
  model: string;
}
/** 主配置 + chat_fallback 预设（只含配置完整的项）。 */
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
/** 单次请求真正生效的输出上限：`min(chat_max_tokens, 窗口 × chat_output_window_ratio)`。 */
export function effectiveOutputCap(limit: number | null = null, cfg: Dict = loadConfig()): number {
  let lim = limit;
  if (lim === null) lim = contextLimits(cfg).limit;
  let cap = Number.parseInt(String(cfg["chat_max_tokens"] ?? 0), 10) || 0;
  let ratio = Number.parseFloat(String(cfg["chat_output_window_ratio"] ?? 0.25));
  if (!Number.isFinite(ratio)) ratio = 0.25;
  if (lim > 0 && ratio > 0) {
    const byRatio = Math.max(1, Math.min(lim, Math.trunc(lim * Math.min(1, ratio))));
    cap = cap <= 0 ? byRatio : Math.min(cap, byRatio);
  }
  return Math.max(0, cap);
}
/** 可用提示词预算：`min(窗口 × compress_ratio, 窗口 − 输出上限)`；发送前 `已用 + 输出上限 > 窗口` 时同步压缩。 */
export function requestBudget(cfg: Dict = loadConfig()): number {
  const { limit } = contextLimits(cfg);
  if (limit <= 0) return 0; // 不限窗口 = 没有提示词预算，压缩不触发
  let ratio = Number(cfg["compress_ratio"] || 0.8);
  if (!Number.isFinite(ratio) || ratio <= 0 || ratio >= 1) ratio = 0.8;
  const out = effectiveOutputCap(limit, cfg);
  const byRatio = Math.trunc(limit * ratio);
  const byWindow = Math.max(0, limit - out);
  return Math.max(0, Math.min(byRatio, byWindow));
}
/** 上下文窗口：只认用户填的 chat_context_limit（0 = 不限）。 */
function modelContextLimit(cfg: Dict = loadConfig()): number {  const n = Number.parseInt(String(cfg["chat_context_limit"] ?? 0), 10);
  return Math.max(0, Number.isFinite(n) ? n : 0);
}
interface ContextLimits {
  limit: number;
}
/** 思考参数模式：off / openai / deepseek / ollama；配置为空时按接口地址自动判断。 */
export function effectiveThinkMode(url: unknown, cfg: Dict = loadConfig()): string {
  const mode = String(cfg["chat_think_mode"] ?? "").trim();
  if (mode === "off" || mode === "openai" || mode === "deepseek") return mode;
  if (isLocalUrl(url)) return "ollama";
  return String(url ?? "").toLowerCase().includes("deepseek") ? "deepseek" : "openai";
}
/** 生成思考相关请求参数。 */
export function thinkingPayload(mode: string, enabled: boolean, level: unknown): Dict {
  const lv = String(level ?? "high").trim() || "high";
  if (mode === "off") return {};
  if (mode === "ollama") return { reasoning_effort: enabled ? lv : "none" };
  if (mode === "openai") return enabled ? { reasoning_effort: lv } : {};
  const out: Dict = { thinking: { type: enabled ? "enabled" : "disabled" } };
  if (enabled) out["reasoning_effort"] = lv;
  return out;
}
/** 多模态数组只拼 text 片段。 */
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
/**（不传 model：取当前 chat 模型，但窗口不看模型名）。 */
export function contextLimits(cfg: Dict = loadConfig()): ContextLimits {
  let limit = modelContextLimit(cfg);
  if (lightChatIsLocal(cfg)) {
    const n = Number.parseInt(String(cfg["local_context_limit"] ?? 12000), 10);
    limit = Number.isFinite(n) ? n : 12000;
  } else if (hybridOn(cfg) && !lightChatMode(cfg)) {
    const hl = Number.parseInt(String(cfg["hybrid_context_limit"] ?? 0), 10) || 0;
    if (hl > 0) limit = hl;
  }
  return { limit: limit > 0 ? limit : 0 };
}
