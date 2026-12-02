/**
 * 非流式轻量调用：对齐 app/llm.py 的 _pick_light_model / _quick_chat。
 *
 * 用于摘要 / 记忆挑选 / GAL 判定等「要快、要不打扰」的请求：
 * 同一 prompt 短时间命中缓存；并发上限 5；只对网络异常与 5xx 重试；
 * usage 计入用量流水（source 标注来源）。
 */
import {
  apiKind, effectiveThinkMode, hybridOn, isLocalUrl, loadConfig, normalizeContent,
  resolveEndpoint, thinkingPayload,
} from "../config.ts";
import {
  anthropicBody, anthropicHeaders, anthropicUrl, textOf, usageOf,
} from "./providers.ts";
import { recordLlmUsage } from "../usage.ts";

type Dict = Record<string, unknown>;

const QUICK_CONCURRENCY = 5;
const QUICK_CACHE_TTL = 600;
const QUICK_CACHE_MAX = 128;

interface CacheItem {
  ts: number;
  text: string;
}

const CACHE = new Map<string, CacheItem>();
let ACTIVE = 0;
const WAITERS: Array<() => void> = [];

async function withSemaphore<T>(fn: () => Promise<T>): Promise<T> {
  while (ACTIVE >= QUICK_CONCURRENCY) {
    await new Promise<void>((resolve) => WAITERS.push(resolve));
  }
  ACTIVE += 1;
  try {
    return await fn();
  } finally {
    ACTIVE -= 1;
    const next = WAITERS.shift();
    if (next) next();
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** Python json.dumps(sort_keys=True) 的稳定序列化（缓存键用）。 */
function stableKey(v: unknown): string {
  if (Array.isArray(v)) return "[" + v.map(stableKey).join(",") + "]";
  if (v && typeof v === "object") {
    const row = v as Dict;
    return "{" + Object.keys(row).sort()
      .map((k) => JSON.stringify(k) + ":" + stableKey(row[k])).join(",") + "}";
  }
  return JSON.stringify(v) ?? "null";
}

function cacheKeyOf(apiUrl: string, apiModel: string, messages: unknown, maxTokens: number): string {
  return stableKey({ u: apiUrl, m: apiModel, msgs: messages, mt: Math.trunc(maxTokens || 0) });
}

function cacheGet(key: string): string | null {
  const item = CACHE.get(key);
  if (!item) return null;
  if (Date.now() / 1000 - item.ts > QUICK_CACHE_TTL) {
    CACHE.delete(key);
    return null;
  }
  // move_to_end：删了再插，保持最近使用在尾部
  CACHE.delete(key);
  CACHE.set(key, item);
  return item.text;
}

function cachePut(key: string, text: string): void {
  if (!String(text ?? "").trim()) return;
  CACHE.delete(key);
  CACHE.set(key, { ts: Date.now() / 1000, text });
  while (CACHE.size > QUICK_CACHE_MAX) {
    const first = CACHE.keys().next();
    if (first.done) break;
    CACHE.delete(first.value);
  }
}

/**
 * 轻量模型选择：混合关闭时指向本地服务的 light 不参与；
 * ide-complete 默认不切本地（350ms 防抖 + 3–5s 超时容易被拖慢）。
 */
export function pickLightModel(cfg: Dict, useLight = true, source = ""): string {
  const lm = useLight ? String(cfg["light_model"] ?? "").trim() : "";
  if (!lm) return "";
  if (!hybridOn(cfg) && isLocalUrl(cfg["light_url"])) return "";
  if (source === "ide-complete" && isLocalUrl(cfg["light_url"])
    && !cfg["hybrid_ide_complete"]) {
    return "";
  }
  return lm;
}

export class QuickChatError extends Error {
  status: number;
  response: { text: string };

  constructor(status: number, body: string) {
    super(`HTTP ${status}: ${body}`);
    this.name = "QuickChatError";
    this.status = status;
    this.response = { text: body };
  }
}

export interface QuickChatOptions {
  apiKey: string;
  apiUrl: string;
  apiModel: string;
  messages: Dict[];
  maxTokens?: number;
  source?: string;
  /** 读超时（秒），默认 60（对齐 requests timeout 的读超时） */
  timeoutSec?: number;
  tries?: number;
  useCache?: boolean;
  temperature?: number;
  useLight?: boolean;
  stop?: { isSet(): boolean } | null;
  cfg?: Dict;
}

interface FetchOutcome {
  status: number;
  body: string;
}

/** 一次 HTTP POST（带停止 / 超时中断）。 */
async function postOnce(
  url: string,
  headers: Record<string, string>,
  payload: Dict,
  timeoutSec: number,
  stop: { isSet(): boolean } | null,
): Promise<FetchOutcome> {
  if (stop?.isSet()) throw new Error("stopped");
  const ac = new AbortController();
  let stopped = false;
  const timer = setTimeout(() => ac.abort(new Error("timeout")), Math.max(1, timeoutSec) * 1000);
  const poll = stop ? setInterval(() => {
    if (stop.isSet()) {
      stopped = true;
      ac.abort(new Error("stopped"));
    }
  }, 100) : null;
  try {
    const resp = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
      signal: ac.signal,
    });
    const body = await resp.text();
    return { status: resp.status, body };
  } finally {
    clearTimeout(timer);
    if (poll) clearInterval(poll);
    if (stopped) throw new Error("stopped");
  }
}

/** 一次非流式聊天调用；失败抛 QuickChatError（用户点停止时返回空串）。 */
export async function quickChat(opts: QuickChatOptions): Promise<string> {
  const cfg = opts.cfg ?? loadConfig();
  const source = opts.source ?? "gal";
  const maxTokens = Math.trunc(opts.maxTokens ?? 96) || 96;
  const tries = Math.max(1, Math.trunc(opts.tries ?? 2));
  const useCache = opts.useCache !== false;
  const temperature = opts.temperature ?? 0.2;
  if (opts.stop?.isSet()) return "";

  let apiUrl = opts.apiUrl;
  let apiKey = opts.apiKey;
  let apiModel = opts.apiModel;
  let apiName = "chat";
  const lm = pickLightModel(cfg, opts.useLight !== false, source);
  if (lm) {
    apiModel = lm;
    apiName = "light";
    const lightUrl = String(cfg["light_url"] ?? "").trim();
    const lightKey = String(cfg["light_api_key"] ?? "").trim();
    if (lightUrl) apiUrl = lightUrl;
    if (lightKey) apiKey = lightKey;
  }

  const body: Dict = {
    model: apiModel,
    messages: opts.messages,
    stream: false,
    max_tokens: maxTokens,
    temperature,
  };
  Object.assign(body, thinkingPayload(
    effectiveThinkMode(apiUrl, cfg), false, cfg["chat_think_level"] || "high",
  ));

  const cacheKey = cacheKeyOf(apiUrl, apiModel, opts.messages, maxTokens);
  if (useCache) {
    const cached = cacheGet(cacheKey);
    if (cached !== null) return cached;
  }

  const kind = apiKind(apiName === "light" ? "light" : "chat", cfg);
  // light 分支用的是配置里的原始 light_url（可能没补 /v1/chat/completions）
  if (apiName === "light" && kind === "openai") apiUrl = resolveEndpoint(apiUrl);

  let outcome: FetchOutcome | null = null;
  let lastErr: unknown = null;
  for (let i = 0; i < tries; i += 1) {
    try {
      outcome = await withSemaphore(() => postOnce(
        kind === "anthropic" ? anthropicUrl(apiUrl) : apiUrl,
        kind === "anthropic"
          ? anthropicHeaders(apiKey)
          : {
            Authorization: `Bearer ${apiKey}`,
            "Content-Type": "application/json; charset=utf-8",
          },
        kind === "anthropic"
          ? anthropicBody(apiModel, opts.messages, {
            max_tokens: maxTokens, temperature: null, stream: false,
          })
          : body,
        opts.timeoutSec ?? 60,
        opts.stop ?? null,
      ));
      if (outcome.status < 500) break;
    } catch (e) {
      lastErr = e;
      if (String((e as Error).message) === "stopped") return "";
      if (i === tries - 1) throw e;
    }
    if (i < tries - 1) await sleep(500 * (i + 1));
  }
  if (!outcome) {
    throw lastErr ?? new Error("请求失败");
  }
  if (outcome.status >= 400) throw new QuickChatError(outcome.status, outcome.body);

  let data: Dict;
  try {
    data = JSON.parse(outcome.body) as Dict;
  } catch {
    data = {};
  }
  let txt: string;
  if (kind === "anthropic") {
    txt = textOf(data);
    const usage = usageOf(data["usage"]);
    recordLlmUsage(usage, apiModel, source, apiName, apiUrl);
  } else {
    recordLlmUsage((data["usage"] as unknown) ?? {}, apiModel, source, apiName, apiUrl);
    const choices = Array.isArray(data["choices"]) ? (data["choices"] as Dict[]) : [];
    const ch = choices[0] ?? {};
    const msgRaw = ch["message"];
    const msg = msgRaw && typeof msgRaw === "object" ? (msgRaw as Dict) : {};
    txt = normalizeContent(msg["content"]);
  }
  if (String(txt ?? "").trim() && useCache) cachePut(cacheKey, txt);
  return txt;
}
