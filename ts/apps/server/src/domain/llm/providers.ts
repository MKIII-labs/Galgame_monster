/**
 * 多服务商协议适配：对齐 app/providers.py。
 *
 * 只做「请求体 / 流式事件」的最薄转换；工具解析、记忆块、压缩等业务侧完全复用。
 */
import { stripLoneSurrogates } from "../textclip.ts";
import { isDict } from "@gm/shared/util";
const ANTHROPIC_VERSION = "2023-06-01";export const DEFAULT_MAX_TOKENS = 4096;
type Dict = Record<string, unknown>;
/**
 * 发给上游的 JSON 序列化：顺手把落单的 UTF-16 代理项换成 U+FFFD。
 *
 * 提示词里只要有一个被截断的 emoji（高位代理后面跟着换行转义），
 * DeepSeek 的 serde_json 就会报 `unexpected end of hex escape` 并 400 拒绝整个请求。
 * 各处的截断已经改用 clipText，这里是最后一道保险（工具结果 / 外部网页文本等）。
 */
export function upstreamJson(body: unknown): string {
  return JSON.stringify(body, (_key, value) => (typeof value === "string" ? stripLoneSurrogates(value) : value
  ));
}
/** Python json.dumps(ensure_ascii=False) 的等价实现（分隔符是 ", " / ": "）。 */
export function pyDumps(v: unknown): string {
  if (v === null || v === undefined) return "null";
  if (v === true) return "true";
  if (v === false) return "false";
  if (typeof v === "number") return Number.isFinite(v) ? String(v) : "NaN";
  if (typeof v === "string") return JSON.stringify(v);
  if (Array.isArray(v)) return "[" + v.map(pyDumps).join(", ") + "]";
  if (isDict(v)) {
    return "{" + Object.entries(v).map(([k, val]) => JSON.stringify(k) + ": " + pyDumps(val)).join(", ") + "}";
  }
  return JSON.stringify(v);
}
export function kindOf(url: unknown, cfgKind = ""): "openai" | "anthropic" {
  const k = String(cfgKind ?? "").trim().toLowerCase();
  if (k === "openai" || k === "anthropic") return k;
  return String(url ?? "").toLowerCase().includes("anthropic") ? "anthropic" : "openai";
}
export function anthropicUrl(url: unknown): string {
  let base = String(url ?? "").trim().replace(/\/+$/, "");
  if (!base) base = "https://api.anthropic.com";
  if (base.endsWith("/messages")) return base;
  if (base.endsWith("/v1")) return base + "/messages";
  return base + "/v1/messages";
}
export function anthropicHeaders(apiKey: unknown): Record<string, string> {
  return {
    "x-api-key": String(apiKey ?? ""), "anthropic-version": ANTHROPIC_VERSION,
    "Content-Type": "application/json; charset=utf-8",
  };
}
/** OpenAI 风格 content -> Anthropic content。 */
function toAnthropicContent(content: unknown): unknown {
  if (typeof content === "string") return content;
  if (content === null || content === undefined) return "";
  if (!Array.isArray(content)) return pyDumps(content);
  const blocks: unknown[] = [];
  for (const part of content) {
    if (!isDict(part)) {
      blocks.push({ type: "text", text: String(part) });
      continue;
    }
    const t = part["type"];
    if (t === "text") {
      blocks.push({ type: "text", text: String(part["text"] ?? "") });
    } else if (t === "image_url") {
      const src = part["image_url"];
      const url = String((isDict(src) ? src["url"] : src) ?? "");
      if (url.startsWith("data:")) {
        const comma = url.indexOf(",");
        const head = comma >= 0 ? url.slice(0, comma) : url;
        const data = comma >= 0 ? url.slice(comma + 1) : "";
        const mime = (head.slice(5).split(";")[0] || "image/png").trim();
        blocks.push({ type: "image", source: { type: "base64", media_type: mime, data } });
      } else if (url) {
        blocks.push({ type: "image", source: { type: "url", url } });
      }
    } else if (t === "image" && isDict(part["source"])) {
      blocks.push(part);
    } else {
      blocks.push({ type: "text", text: pyDumps(part) });
    }
  }
  return blocks;
}
function splitSystem(messages: unknown): [string, Array<Dict>] {
  const sysText: string[] = [];
  const conv: Array<Dict> = [];
  for (const m of Array.isArray(messages) ? messages : []) {
    if (!isDict(m)) continue;
    const role = m["role"];
    const content = m["content"];
    if (role === "system") {
      const text = typeof content === "string" ? content : pyDumps(content);
      if (text.trim()) sysText.push(text);
    } else if (role === "user" || role === "assistant") {
      conv.push({ role, content: toAnthropicContent(content) });
    }
  }
  return [sysText.join("\n\n"), conv];
}
function thinkingOf(think: unknown, maxTokens: number): Dict | null {
  if (!think) return null;
  let enabled = false;
  if (isDict(think)) {
    const t = isDict(think["thinking"]) ? (think["thinking"] as Dict) : {};
    enabled = t["type"] === "enabled" || Boolean(think["reasoning_effort"]);
  }
  if (!enabled) return null;
  const mt = Math.trunc(Number(maxTokens) || DEFAULT_MAX_TOKENS);
  const budget = Math.max(1024, Math.min(Math.trunc(mt / 2), 8192));
  return { type: "enabled", budget_tokens: budget };
}
function markLastCacheable(conv: Array<Dict>): boolean {
  for (let i = conv.length - 1; i >= 0; i--) {
    const content = conv[i]["content"];
    if (typeof content === "string") {
      if (!content.trim()) continue;
      conv[i]["content"] = [{ type: "text", text: content, cache_control: { type: "ephemeral" } }];
      return true;
    }
    if (Array.isArray(content) && content.length) {
      const last = content[content.length - 1];
      if (isDict(last)) {
        content[content.length - 1] = { ...last, cache_control: { type: "ephemeral" } };
        return true;
      }
      continue;
    }
  }
  return false;
}
interface AnthropicBodyOpts {
  max_tokens?: number;
  think?: unknown;
  stream?: boolean;
  tools?: unknown;
  tool_choice?: unknown;
  temperature?: number | null;
  cache?: boolean;
}
export function anthropicBody(model: string, messages: unknown, opts: AnthropicBodyOpts = {}): Dict {
  const [sysText, conv] = splitSystem(messages);
  const mt = Math.trunc(Number(opts.max_tokens) || 0) || DEFAULT_MAX_TOKENS;
  const body: Dict = { model, max_tokens: mt, messages: conv };
  if (opts.temperature !== null && opts.temperature !== undefined) {
    const t = Number(opts.temperature);
    if (Number.isFinite(t)) body["temperature"] = t;
  }
  if (opts.stream ?? true) body["stream"] = true;
  if (sysText) {
    body["system"] = opts.cache
      ? [{ type: "text", text: sysText, cache_control: { type: "ephemeral" } }]
      : sysText;
  }
  const th = thinkingOf(opts.think, mt);
  if (th) body["thinking"] = th;
  if (opts.tools) {
    const tools = (opts.tools as unknown[]).map((x) => toAnthropicTool(x))
      .filter((x): x is Dict => x !== null);
    if (tools.length) body["tools"] = tools;
  }
  if (opts.tool_choice) body["tool_choice"] = opts.tool_choice;
  if (opts.cache && (body["messages"] as Array<Dict>).length) markLastCacheable(body["messages"] as Array<Dict>);
  return body;
}
function toAnthropicTool(schema: unknown): Dict | null {
  if (!isDict(schema)) return null;
  const fn: Dict = isDict(schema["function"]) ? (schema["function"] as Dict) : schema;
  const name = String(fn["name"] ?? "").trim();
  if (!name) return null;
  const params = isDict(fn["parameters"]) ? fn["parameters"] : { type: "object", properties: {} };
  return {
    name, description: String(fn["description"] ?? ""), input_schema: params,
  };
}
export function anthropicToolEvent(obj: unknown): Dict | null {
  if (!isDict(obj)) return null;
  const t = obj["type"];
  let idx = Number.parseInt(String(obj["index"] ?? 0), 10);
  if (!Number.isFinite(idx)) idx = 0;
  if (t === "content_block_start") {
    const block = obj["content_block"];
    if (!isDict(block) || block["type"] !== "tool_use") return null;
    return {
      kind: "start", index: idx, id: String(block["id"] ?? ""), name: String(block["name"] ?? ""), json: "",
    };
  }
  if (t === "content_block_delta") {
    const d = obj["delta"];
    if (!isDict(d) || d["type"] !== "input_json_delta") return null;
    return { kind: "delta", index: idx, id: "", name: "", json: String(d["partial_json"] ?? "") };
  }
  if (t === "content_block_stop") {
    return { kind: "stop", index: idx, id: "", name: "", json: "" };
  }
  return null;
}
export function isDone(obj: unknown): boolean {
  return isDict(obj) && obj["type"] === "message_stop";
}
type Delta = [text: string, reasoning: string, finish: string | null, usage: unknown];
export function delta(obj: unknown): Delta | null {
  if (!isDict(obj)) return null;
  const t = obj["type"];
  if (t === "content_block_delta") {
    const d = isDict(obj["delta"]) ? (obj["delta"] as Dict) : {};
    const dt = d["type"];
    if (dt === "text_delta") return [String(d["text"] ?? ""), "", null, null];
    if (dt === "thinking_delta") return ["", String(d["thinking"] ?? ""), null, null];
    return null;
  }
  if (t === "message_delta") {
    const d = isDict(obj["delta"]) ? (obj["delta"] as Dict) : {};
    const fr = String(d["stop_reason"] ?? "");
    const mapped = fr
      ? ({ max_tokens: "length", end_turn: "stop", tool_use: "tool_calls" } as Dict)[fr] ?? fr
      : null;
    return ["", "", mapped as string | null, obj["usage"] ?? null];
  }
  if (t === "message_start") {
    const msg = isDict(obj["message"]) ? (obj["message"] as Dict) : {};
    return ["", "", null, msg["usage"] ?? null];
  }
  return null;
}
export function usageOf(raw: unknown, promptHint = 0): Dict {
  if (!isDict(raw)) return {};
  const cached = Math.trunc(Number(raw["cache_read_input_tokens"] || 0));
  const cacheWrite = Math.trunc(Number(raw["cache_creation_input_tokens"] || 0));
  let pin = Math.trunc(Number(raw["input_tokens"] || raw["prompt_tokens"] || 0));
  // Anthropic 的 input_tokens 不含缓存读写部分：命中计费口径按总输入（含缓存）算
  if (cached > 0 || cacheWrite > 0) pin += Math.max(0, cached) + Math.max(0, cacheWrite);
  if (!pin) pin = Math.trunc(Number(promptHint || 0));
  const pout = Math.trunc(Number(raw["output_tokens"] || raw["completion_tokens"] || 0));
  if (!pin && !pout) return {};
  const out: Dict = { prompt_tokens: pin, completion_tokens: pout, total_tokens: pin + pout };
  const hit = Math.max(0, cached || Math.trunc(Number(raw["prompt_cache_hit_tokens"] || 0)));
  if (hit > 0) out["prompt_tokens_details"] = { cached_tokens: hit };
  return out;
}
/** 合并分片 usage：Anthropic 的 input_tokens 在 message_start、output_tokens 在 message_delta，不能整体覆盖。 */
export function mergeUsageInfo(prevIn: unknown, raw: unknown): Dict {
  const prev = isDict(prevIn) ? prevIn : {};
  const u = usageOf(raw);
  if (!Object.keys(u).length) return { ...prev };
  const pin = Number(u["prompt_tokens"]) > 0
    ? Number(u["prompt_tokens"]) : Number(prev["prompt_tokens"] || 0);
  const pout = Number(u["completion_tokens"]) > 0
    ? Number(u["completion_tokens"]) : Number(prev["completion_tokens"] || 0);
  const out: Dict = {...prev, ...u, prompt_tokens: pin, completion_tokens: pout, total_tokens: pin + pout,
  };
  const det = isDict(u["prompt_tokens_details"])
    ? u["prompt_tokens_details"]
    : (isDict(prev["prompt_tokens_details"]) ? prev["prompt_tokens_details"] : null);
  if (det) out["prompt_tokens_details"] = det;
  return out;
}
export function textOf(data: unknown): string {
  if (!isDict(data)) return "";
  const out: string[] = [];
  for (const block of (data["content"] as unknown[]) ?? []) {
    if (isDict(block) && block["type"] === "text") out.push(String(block["text"] ?? ""));
  }
  return out.join("");
}
