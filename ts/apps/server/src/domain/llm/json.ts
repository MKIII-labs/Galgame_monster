/**
 * 模型输出 JSON 的统一提取与调用：
 * - stripFence：剥掉整体包裹的 Markdown 代码围栏；
 * - extractJson：从纯 JSON / 围栏 / 正文夹带里取出合法 JSON 值；
 * - llmJson：走 quickChat 请求模型并解析 JSON，可选轻量模型自动回退与格式纠正重试。
 *
 * 面试、知识库记忆挑选、模拟盘决策、搜索引用校验、IDE 审阅共用这里，避免各写一份。
 */
import { getApiConf, hybridOn, isLocalUrl, loadConfig } from "../config.ts";
import { quickChat } from "./quick.ts";

type Dict = Record<string, unknown>;
export type JsonKind = "any" | "object" | "array";

/** 去掉整体包裹的 ``` 围栏。 */
export function stripFence(text: unknown): string {
  let t = String(text ?? "").trim();
  if (t.startsWith("```")) {
    const nl = t.indexOf("\n");
    t = nl >= 0 ? t.slice(nl + 1) : "";
  }
  const tail = t.replace(/\s+$/, "");
  if (tail.endsWith("```")) t = tail.slice(0, -3);
  return t.trim();
}

/** 从指定位置解析一个完整 JSON 值（等价 Python JSONDecoder.raw_decode 的宽松版）。 */
function decodeAt(s: string, start: number): unknown {
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < s.length; i += 1) {
    const ch = s[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === "{" || ch === "[") depth += 1;
    else if (ch === "}" || ch === "]") {
      depth -= 1;
      if (depth === 0) {
        try {
          return JSON.parse(s.slice(start, i + 1));
        } catch {
          return undefined;
        }
      }
    }
  }
  return undefined;
}

function matchesKind(v: unknown, kind: JsonKind): boolean {
  if (kind === "object") return !!v && typeof v === "object" && !Array.isArray(v);
  if (kind === "array") return Array.isArray(v);
  return v !== undefined && v !== null;
}

/** 从模型输出里尽力提取 JSON：纯 JSON / ```json 围栏 / 正文夹一段 JSON。 */
export function extractJson(text: unknown, kind: JsonKind = "any"): unknown {
  let s = String(text ?? "").trim();
  if (!s) return null;
  const candidates: string[] = [s];
  if (s.startsWith("```")) {
    candidates.unshift(s.replace(/^```[a-zA-Z]*\s*/, "").replace(/\s*```$/, "").trim());
  }
  const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) candidates.unshift(fence[1].trim());
  for (const c of candidates) {
    if (!c) continue;
    try {
      const v = JSON.parse(c) as unknown;
      if (matchesKind(v, kind)) return v;
    } catch {
      /* 继续尝试片段 */
    }
  }
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (kind === "object" && ch !== "{") continue;
    if (kind === "array" && ch !== "[") continue;
    if (kind === "any" && ch !== "{" && ch !== "[") continue;
    const v = decodeAt(s, i);
    if (v !== undefined && matchesKind(v, kind)) return v;
  }
  return null;
}

export interface LlmJsonOptions {
  system?: string;
  user?: string;
  /** 直接给 messages 时忽略 system / user */
  messages?: Dict[];
  maxTokens?: number;
  temperature?: number;
  source?: string;
  cfg?: Dict;
  /** true / false 指定轻量模型；"auto" 按配置探测并在失败时回退主模型 */
  useLight?: boolean | "auto";
  useCache?: boolean;
  timeoutSec?: number;
  tries?: number;
  /** 解析失败时附带纠正提示再请求一次 */
  retry?: boolean;
  retryPrompt?: string;
  kind?: JsonKind;
  /** 日志前缀，例如「面试」「记忆」 */
  logTag?: string;
  /** 上游调用异常时直接抛出（默认吞掉返回 null） */
  throwOnError?: boolean;
}

const DEFAULT_RETRY_PROMPT = "上面的输出不是合法 JSON。请只输出一个合法 JSON 对象，"
  + "不要代码围栏、不要解释、不要前后缀。";

/** 调用聊天模型并解析 JSON；无密钥 / 网络失败 / 解析失败都返回 null（throwOnError 除外）。 */
export async function llmJson(opts: LlmJsonOptions): Promise<unknown> {
  const cfg = opts.cfg ?? loadConfig();
  const [apiKey, apiUrl, apiModel] = getApiConf("chat", cfg);
  if (!apiKey) return null;
  const baseMessages: Dict[] = opts.messages
    ? opts.messages.slice()
    : [
      { role: "system", content: opts.system ?? "" },
      { role: "user", content: opts.user ?? "" },
    ];
  let attempts: boolean[] = [false];
  if (opts.useLight === "auto") {
    const lm = String(cfg["light_model"] ?? "").trim();
    const lightUsable = Boolean(lm) && (hybridOn(cfg) || !isLocalUrl(cfg["light_url"]));
    attempts = lightUsable ? [true, false] : [false];
  } else if (typeof opts.useLight === "boolean") {
    attempts = [opts.useLight];
  }
  const tag = opts.logTag || opts.source || "llm-json";
  const kind = opts.kind ?? "any";
  const source = opts.source || "llm-json";
  const ask = (messages: Dict[], useLight: boolean) => quickChat({
    apiKey,
    apiUrl,
    apiModel,
    messages,
    maxTokens: opts.maxTokens ?? 1800,
    temperature: opts.temperature ?? 0.2,
    useCache: opts.useCache,
    useLight,
    source,
    timeoutSec: opts.timeoutSec,
    tries: opts.tries,
    cfg,
  });

  for (const useLight of attempts) {
    let text = "";
    try {
      text = await ask(baseMessages, useLight);
    } catch (e) {
      if (opts.throwOnError) throw e;
      console.log(`[${tag}] 模型调用失败：${(e as Error).message}`);
      continue;
    }
    const got = extractJson(text, kind);
    if (got !== null) return got;
    if (!opts.retry) continue;
    const retryMessages: Dict[] = baseMessages.concat([
      { role: "assistant", content: String(text ?? "").slice(0, 4000) },
      { role: "user", content: opts.retryPrompt || DEFAULT_RETRY_PROMPT },
    ]);
    try {
      const text2 = await ask(retryMessages, useLight);
      return extractJson(text2, kind);
    } catch (e) {
      if (opts.throwOnError) throw e;
      console.log(`[${tag}] 模型纠正重试失败：${(e as Error).message}`);
      return null;
    }
  }
  return null;
}
