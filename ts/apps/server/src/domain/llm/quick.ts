/**
 * 非流式轻量调用：对齐 app/llm.py 的 _pick_light_model / _quick_chat。
 *
 * 用于摘要 / 记忆挑选 / GAL 判定等「要快、要不打扰」的请求：
 * 同一 prompt 短时间命中缓存；并发上限 5；只对网络异常与 5xx 重试；
 * usage 计入用量流水（source 标注来源）。
 */
import {
  effectiveThinkMode, loadConfig, normalizeContent, thinkingPayload,
} from "../config.ts";
import {
  anthropicBody, anthropicHeaders, anthropicUrl, textOf, upstreamJson, usageOf,
} from "./providers.ts";
import { auxTargets } from "./modelRouter.ts";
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
  /** OpenAI 兼容通道要求 JSON 对象输出（response_format）；不支持时自动去掉重试一次。 */
  json?: boolean;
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
      body: upstreamJson(payload),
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

  const targets = auxTargets(cfg, {
    apiKey: opts.apiKey, apiUrl: opts.apiUrl, apiModel: opts.apiModel,
  }, { useLight: opts.useLight, source });

  let lastErr: unknown = null;
  let lastOutcome: FetchOutcome | null = null;
  for (const target of targets) {
    if (opts.stop?.isSet()) return "";
    const { kind, key, url, model, name } = target;
    const body: Dict = {
      model,
      messages: opts.messages,
      stream: false,
      max_tokens: maxTokens,
      temperature,
    };
    Object.assign(body, thinkingPayload(
      effectiveThinkMode(url, cfg), false, cfg["chat_think_level"] || "high",
    ));
    if (opts.json && kind !== "anthropic") {
      body["response_format"] = { type: "json_object" };
    }

    const cacheKey = cacheKeyOf(url, model, opts.messages, maxTokens);
    if (useCache) {
      const cached = cacheGet(cacheKey);
      if (cached !== null) return cached;
    }

    const endpoint = kind === "anthropic" ? anthropicUrl(url) : url;
    const headers = kind === "anthropic"
      ? anthropicHeaders(key)
      : {
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json; charset=utf-8",
      };
    const send = () => postOnce(
      endpoint,
      headers,
      kind === "anthropic"
        ? anthropicBody(model, opts.messages, {
          max_tokens: maxTokens, temperature: null, stream: false,
        })
        : body,
      opts.timeoutSec ?? 60,
      opts.stop ?? null,
    );

    let outcome: FetchOutcome | null = null;
    for (let i = 0; i < tries; i += 1) {
      try {
        outcome = await withSemaphore(send);
        if (outcome.status < 500) break;
      } catch (e) {
        lastErr = e;
        if (String((e as Error).message) === "stopped") return "";
        if (i === tries - 1) break;
      }
      if (i < tries - 1) await sleep(500 * (i + 1));
    }
    // 部分 OpenAI 兼容服务不认 response_format：400 时去掉它重试一次。
    if (outcome && opts.json && kind !== "anthropic" && outcome.status === 400) {
      delete body["response_format"];
      try {
        outcome = await withSemaphore(send);
      } catch (e) {
        lastErr = e;
      }
    }
    if (!outcome) continue;               // 网络异常：换下一个候选模型
    lastOutcome = outcome;
    if (outcome.status >= 500) continue;  // 5xx：换下一个候选模型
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
      recordLlmUsage(usageOf(data["usage"]), model, source, name, url);
    } else {
      recordLlmUsage((data["usage"] as unknown) ?? {}, model, source, name, url);
      const choices = Array.isArray(data["choices"]) ? (data["choices"] as Dict[]) : [];
      const ch = choices[0] ?? {};
      const msgRaw = ch["message"];
      const msg = msgRaw && typeof msgRaw === "object" ? (msgRaw as Dict) : {};
      txt = normalizeContent(msg["content"]);
    }
    if (String(txt ?? "").trim() && useCache) cachePut(cacheKey, txt);
    return txt;
  }
  if (lastOutcome) throw new QuickChatError(lastOutcome.status, lastOutcome.body);
  throw lastErr ?? new Error("请求失败");
}
