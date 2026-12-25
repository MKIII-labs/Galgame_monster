/**
 * 一次流式聊天调用。
 *
 * - OpenAI 兼容 / Anthropic 原生两套流式事件；
 * - 原生工具调用按 index 累积，参数一闭合就提前交出（只读工具可先跑）；
 * - ```tool 文本协议由 ToolExtractor 摘除；
 * - 两个看门狗：原始数据（idle）与空转（stall）。
 */
import { loadConfig } from "../config.ts";
import type { ToolCall } from "../agent/calls.ts";
import { normalizeCall, parseCalls } from "../agent/calls.ts";
import { ToolExtractor } from "../agent/memoryExtractor.ts";
import {
  anthropicBody, anthropicHeaders, anthropicToolEvent, anthropicUrl, delta as anthropicDelta, isDone as anthropicIsDone,
  upstreamJson, mergeUsageInfo,
} from "./providers.ts";
import {
  detailMessage, errorMessage, extractBareCalls, httpFailure, looksLikeBilling, looksLikeContextOverflow,
  looksLikeRateLimit, parseRetryAfter, pseudoCallTagged, shortError, stripControlMarkers,
} from "./text.ts";
import { isDict } from "@gm/shared/util";
type Dict = Record<string, unknown>;
class BillingError extends Error {}
class UpstreamError extends Error {
  state: string;
  retryAfter: number;
  constructor(state: string, message: string, retryAfter = 0) {
    super(message);
    this.state = state;
    this.retryAfter = Math.max(0, Math.trunc(retryAfter || 0));
  }
}
interface StreamOpts {
  think?: Dict | null;
  shouldStop?: () => boolean;
  emit?: (ev: Dict) => void;
  onVisible?: (text: string) => void;
  allowTool?: boolean;
  tools?: unknown[] | null;
  maxTokens?: number | null;
  kind?: "openai" | "anthropic" | null;
  idleTimeout?: number | null;
  stallTimeout?: number | null;
  temperature?: number | null;
  onToolReady?: (call: ToolCall) => void;
}
interface StreamResult {
  visible: string;
  tool_block: string;
  tool_calls: ToolCall[];
  tool_closed: boolean;
  native_tools: boolean;
  native_fallback: boolean;
  pseudo_tool_tag: boolean;
  pseudo_call: boolean;
  failed: boolean;
  reasoning: string;
  usage: Dict;
  finish_reason: string | null;
  stream_state: string;
  retry_after: number;
  first_ms: number | null;
  diag: Dict;
  stopped: boolean;
}
interface NativeSlot {
  id: string;
  name: string;
  arguments: string;
}
const EARLY_READY_MAX = 200_000;
/** 子代理流式看门狗：优先用配置值，未配置 / 非法时回退 300s（避免卡死时无限等）。 */
export function subagentStreamTimeouts(): { idleTimeout: number; stallTimeout: number } {
  const cfg = loadConfig();
  const pick = (key: string): number => {
    const raw = Number(cfg[key] || 0);
    return Number.isFinite(raw) && raw > 0 ? raw : 300;
  };
  return { idleTimeout: pick("chat_stream_idle_timeout"), stallTimeout: pick("chat_stream_stall_timeout") };
}
function nowSec(): number {
  return performance.now() / 1000;
}
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
export async function streamChat(apiKey: string, apiUrl: string, apiModel: string, messages: unknown, opts: StreamOpts = {},
): Promise<StreamResult> {
  const emit = opts.emit ?? (() => {});
  const onVisible = opts.onVisible ?? (() => {});
  const cfg = loadConfig();
  let idleTimeout = opts.idleTimeout ?? Number(cfg["chat_stream_idle_timeout"] || 0);
  if (!Number.isFinite(idleTimeout)) idleTimeout = 0;
  let stallTimeout = opts.stallTimeout ?? Number(cfg["chat_stream_stall_timeout"] || 0);
  if (!Number.isFinite(stallTimeout)) stallTimeout = 0;
  const tReq = nowSec();
  emit({ type: "model_wait", timeout: Math.trunc(idleTimeout || 0), model: apiModel });
  let tData = tReq;
  let tProgress = tReq;
  let tFirst: number | null = null;
  let tHeaders: number | null = null;
  let tFirstData: number | null = null;
  let tLine: number | null = null;
  const req: Dict = {
    model: apiModel, messages, stream: true, stream_options: { include_usage: true },
  };
  const mt = Math.trunc(Number(opts.maxTokens) || 0);
  if (mt > 0) req["max_tokens"] = mt;
  if (opts.temperature !== null && opts.temperature !== undefined) {
    const t = Number(opts.temperature);
    if (Number.isFinite(t)) req["temperature"] = t;
  }
  if (opts.think) Object.assign(req, opts.think);
  const headers: Record<string, string> = {
    Authorization: `Bearer ${apiKey}`,
    "Content-Type": "application/json; charset=utf-8",
  };
  const kind = opts.kind ?? "openai";
  const cacheOn = cfg["anthropic_cache"] !== false;
  const allowTool = opts.allowTool ?? true;
  const tools = opts.tools ?? null;
  const controller = new AbortController();
  let abortReason: "stopped" | "idle" | "timeout" | null = null;
  async function post(withTools: boolean): Promise<Response> {
    let url: string;
    let body: Dict;
    let hdrs: Record<string, string>;
    if (kind === "anthropic") {
      body = anthropicBody(apiModel, messages, {
        max_tokens: mt, think: opts.think, stream: true, tools: withTools ? tools : null,
        temperature: opts.temperature ?? null, cache: cacheOn,
      });
      url = anthropicUrl(apiUrl);
      hdrs = anthropicHeaders(apiKey);
    } else {
      body = { ...req };
      if (withTools) {
        body["tools"] = tools;
        body["tool_choice"] = "auto";
      }
      url = apiUrl;
      hdrs = headers;
    }
    const res = await fetch(url, {
      method: "POST", headers: hdrs, body: upstreamJson(body), signal: controller.signal,
    });
    if (!res.ok) {
      const status = res.status;
      const retryAfter = parseRetryAfter(res.headers.get("Retry-After"));
      let detailRaw = "";
      try {
        detailRaw = (await res.text()).slice(0, 600);
      } catch {
        detailRaw = "";
      }
      const detail = detailRaw.toLowerCase();
      if (status === 402 || looksLikeBilling(detailRaw)) {
        const dm = detailMessage(detailRaw);
        throw new BillingError(
          dm.trim() ? `上游返回「${shortError(dm)}」` : `上游 HTTP ${status}`,
        );
      }
      const toolsRejected = status === 404 || status === 422
        || (status === 400 && (detail.includes("tool") || detail.includes("function")));
      if (withTools && tools && toolsRejected) {
        const err = new UpstreamError("__tools_rejected__", "");
        err.retryAfter = retryAfter;
        throw err;
      }
      if (status === 400 && looksLikeContextOverflow(detail)) {
        throw new UpstreamError("context", "🧹 上下文超出模型窗口（上游 400）。请先压缩历史，"
          + "或在「设置 → 上下文与记忆」里把上限调回真实窗口，让程序提前压缩。",);
      }
      const [state, msg] = httpFailure(status, detailRaw);
      throw new UpstreamError(state, msg, retryAfter);
    }
    return res;
  }
  const idleErrorText = (): string => `上游 ${Math.trunc(idleTimeout)} 秒没有任何响应数据，已中止本轮`
    + "（设置 chat_stream_idle_timeout 可调，0 = 不限）";
  /* 等响应头期间同样受 stop / idle 看门狗约束：
     以前超时检查只在拿到响应头后的读循环里，上游挂起时既停不了也不会超时；
     而且 tData 从请求发出前计，响应头慢于 idleTimeout 会在读到第一片前被误杀。 */
  async function postWatched(withTools: boolean): Promise<Response> {
    if (opts.shouldStop && opts.shouldStop()) {
      abortReason = "stopped";
      throw new Error("__stopped__");
    }
    let timer: ReturnType<typeof setTimeout> | null = null;
    const startedAt = nowSec();
    const guard = new Promise<never>((_, reject) => {
      const tick = (): void => {
        if (opts.shouldStop && opts.shouldStop()) {
          abortReason = "stopped";
          controller.abort();
          reject(new Error("__stopped__"));
          return;
        }
        if (idleTimeout > 0 && nowSec() - startedAt >= idleTimeout) {
          abortReason = "idle";
          streamEnd = "idle";
          controller.abort();
          emit({ type: "error", message: idleErrorText() });
          reject(new Error("__idle__"));
          return;
        }
        timer = setTimeout(tick, 200);
      };
      timer = setTimeout(tick, 200);
    });
    try {
      return await Promise.race([post(withTools), guard]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
  let reasoning: string[] = [];
  let usageInfo: Dict = {};
  let finishReason: string | null = null;
  let sawDone = false;
  let streamEnd: string | null = null;
  let retryAfter = 0;
  const nativeCalls = new Map<number, NativeSlot>();
  let nativeFellBack = false;
  const visibleParts: string[] = [];
  const toolMx = allowTool ? ToolExtractor() : null;
  let sent = 0;
  let statusCode = 0;
  const readySent = new Set<number>();
  const slotReady = (slot: NativeSlot | undefined): boolean => {
    const raw = String(slot?.arguments ?? "");
    if (!raw.trim() || !raw.replace(/\s+$/, "").endsWith("}")) return false;
    try {
      JSON.parse(raw);
      return true;
    } catch {
      return false;
    }
  };
  const flushReady = (beforeIdx: number | null = null): void => {
    if (!opts.onToolReady) return;
    for (const i of [...nativeCalls.keys()].sort((a, b) => a - b)) {
      if (beforeIdx !== null && i >= beforeIdx) break;
      if (readySent.has(i)) continue;
      const slot = nativeCalls.get(i)!;
      if (!slot.name) break;
      if (!slotReady(slot)) break;
      readySent.add(i);
      const call = normalizeCall({ function: { name: slot.name, arguments: slot.arguments || "{}" } });
      if (call) {
        try {
          opts.onToolReady(call);
        } catch {
          /* 预取失败不影响主流程 */
        }
      }
    }
  };
  let nData = 0;
  let nOther = 0;
  let nBytes = 0;
  let nMeaningful = 0;
  let nEmpty = 0;
  let nReasonChars = 0;
  let nContentChars = 0;
  const emptySamples: string[] = [];
  let tToolEmit = -1e9;
  let lastToolBytes = 0;
  const emitToolStream = (): void => {
    const total = [...nativeCalls.values()].reduce((n, s) => n + s.arguments.length, 0);
    const now = nowSec();
    if (now - tToolEmit >= 0.5 || total - lastToolBytes >= 16384) {
      const names = [...nativeCalls.values()].map((s) => s.name).filter(Boolean);
      emit({ type: "tool_stream", name: names[0] ?? "", bytes: total, calls: nativeCalls.size });
      tToolEmit = now;
      lastToolBytes = total;
    }
  };
  const handleLine = (rawLine: string): void => {
    const line = rawLine.replace(/\r$/, "").trim();
    tLine = nowSec();
    nBytes += Buffer.byteLength(rawLine, "utf8");
    if (!line.startsWith("data:")) {
      nOther++;
      return;
    }
    const chunk = line.slice(5).trim();
    if (tFirstData === null) tFirstData = nowSec();
    nData++;
    tData = nowSec();
    if (chunk === "[DONE]") {
      sawDone = true;
      streamEnd = "done";
      return;
    }
    let obj: unknown;
    try {
      obj = JSON.parse(chunk);
    } catch {
      nEmpty++;
      if (emptySamples.length < 2) emptySamples.push(chunk.slice(0, 300));
      return;
    }
    if (!isDict(obj)) return;
    if (obj["error"] !== null && obj["error"] !== undefined) {
      const msg = errorMessage(obj["error"]);
      if (looksLikeBilling(msg)) {
        streamEnd = "billing";
        emit({ type: "error", message: `💳 API 余额不足：上游返回「${shortError(msg)}」` });
      } else if (looksLikeRateLimit(msg)) {
        streamEnd = "rate_limit";
        emit({ type: "error", message: `🚦 请求过于频繁被限流：${shortError(msg)}` });
      } else if (looksLikeContextOverflow(msg)) {
        streamEnd = "context";
        emit({ type: "error", message: `🧹 上下文超出模型窗口：${shortError(msg)}` });
      } else {
        streamEnd = "error";
        emit({ type: "error", message: `❌ 上游返回错误：${shortError(msg)}` });
      }
      return;
    }
    let rPiece = "";
    let piece = "";
    let meaningful = false;
    if (kind === "anthropic") {
      if (anthropicIsDone(obj)) {
        sawDone = true;
        streamEnd = "done";
        return;
      }
      const tev = anthropicToolEvent(obj);
      if (tev) {
        const tk = tev["kind"];
        const ti = Number(tev["index"] ?? 0) || 0;
        if (tk === "start") {
          nativeCalls.set(ti, {
            id: String(tev["id"] ?? ""), name: String(tev["name"] ?? ""), arguments: "",
          });
          meaningful = true;
        } else if (tk === "delta") {
          if (!nativeCalls.has(ti)) nativeCalls.set(ti, { id: "", name: "", arguments: "" });
          nativeCalls.get(ti)!.arguments += String(tev["json"] ?? "");
          meaningful = true;
        }
        if (tk === "start" || tk === "delta") emitToolStream();
        if (tk === "start" || tk === "delta" || tk === "stop") {
          if (meaningful) {
            nMeaningful++;
            tProgress = nowSec();
          }
          return;
        }
      }
      const d = anthropicDelta(obj);
      if (!d) {
        nEmpty++;
        if (emptySamples.length < 2) emptySamples.push(chunk.slice(0, 300));
        return;
      }
      piece = d[0] || "";
      rPiece = d[1] || "";
      if (d[2]) finishReason = d[2];
      if (d[3]) {
        // message_start 带 input/cache，message_delta 只带 output_tokens：按字段合并而不是整体覆盖
        usageInfo = mergeUsageInfo(usageInfo, d[3]);
      }
      meaningful = Boolean(d[2] || rPiece || piece);
    } else {
      if (obj["usage"]) usageInfo = obj["usage"] as Dict;
      const choices = Array.isArray(obj["choices"]) ? (obj["choices"] as Dict[]) : [];
      if (!choices.length) {
        nEmpty++;
        if (emptySamples.length < 2) emptySamples.push(chunk.slice(0, 300));
        return;
      }
      const c0 = choices[0];
      if (c0["finish_reason"]) {
        finishReason = String(c0["finish_reason"]);
        meaningful = true;
      }
      const deltaObj = isDict(c0["delta"]) ? c0["delta"] : {};
      let hasTool = false;
      for (const tc of (deltaObj["tool_calls"] as Dict[]) ?? []) {
        hasTool = true;
        let idx = 0;
        try {
          idx = Math.trunc(Number(tc["index"] ?? 0)) || 0;
        } catch {
          idx = 0;
        }
        if (!nativeCalls.has(idx)) flushReady(idx);
        if (!nativeCalls.has(idx)) nativeCalls.set(idx, { id: "", name: "", arguments: "" });
        const slot = nativeCalls.get(idx)!;
        if (tc["id"]) slot.id = String(tc["id"]);
        const fn = isDict(tc["function"]) ? tc["function"] : {};
        if (fn["name"]) slot.name = String(fn["name"]);
        if (fn["arguments"]) {
          slot.arguments += String(fn["arguments"]);
          if (slot.arguments.length <= EARLY_READY_MAX && String(fn["arguments"]).replace(/\s+$/, "").endsWith("}")
              && slotReady(slot)) {
            flushReady();
          }
        }
      }
      if (hasTool) {
        meaningful = true;
        emitToolStream();
      }
      const rp = deltaObj["reasoning_content"] ?? deltaObj["reasoning"] ?? "";
      rPiece = typeof rp === "string" ? rp : "";
      piece = String(deltaObj["content"] ?? "");
    }
    if (meaningful) {
      nMeaningful++;
      tProgress = nowSec();
    } else {
      nEmpty++;
      if (emptySamples.length < 2) emptySamples.push(chunk.slice(0, 300));
    }
    nReasonChars += rPiece.length;
    nContentChars += piece.length;
    if ((rPiece || piece) && tFirst === null) tFirst = nowSec();
    if (rPiece) {
      reasoning.push(rPiece);
      emit({ type: "reasoning", text: rPiece });
    }
    if (piece) {
      const vis1 = toolMx ? toolMx.feed(piece) : piece;
      if (vis1) {
        sent += vis1.length;
        visibleParts.push(vis1);
        onVisible(vis1);
      }
    }
  };
  try {
    let res: Response;
    try {
      res = await postWatched(Boolean(tools));
    } catch (err) {
      if (err instanceof UpstreamError && err.state === "__tools_rejected__") {
        // 与 Python 一致：先标记降级，再发第二次（第二次失败也要保留这个标记）
        nativeFellBack = true;
        res = await postWatched(false);
      } else {
        throw err;
      }
    }
    tHeaders = nowSec();
    // 等响应头的时间单独计；首片数据从响应头到达后重新起表，避免头慢被误判 idle
    tData = tHeaders;
    statusCode = res.status;
    emit({ type: "model_ready", status: statusCode });
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    let done = false;
    // 挂起的读请求必须在超时后继续复用：每次 race 都新建 read() 会把慢到的那一片丢掉
    // （上游生成 tool_call 首片前常有百毫秒级停顿，一丢就是 name/id 整个分片）。
    let pendingRead: Promise<{ done: boolean; value?: Uint8Array }> | null = null;
    while (!done) {
      if (opts.shouldStop && opts.shouldStop()) {
        abortReason = "stopped";
        streamEnd = "stopped";
        controller.abort();
        break;
      }
      const now = nowSec();
      if (idleTimeout > 0 && now - tData >= idleTimeout) {
        abortReason = "idle";
        streamEnd = "idle";
        controller.abort();
        emit({ type: "error", message: idleErrorText() });
        break;
      }
      let stallCap = stallTimeout;
      // 思考模型（出现过 reasoning 或显式开启 think）：整条流都用放宽阈值，
      // 不能因为正文刚开始就回落到短阈值——答案开头 / 长公式常有几十秒停顿。
      if (stallTimeout > 0 && (nReasonChars > 0 || opts.think)) {
        stallCap = Math.max(stallTimeout, idleTimeout || stallTimeout);
      }
      if (stallTimeout > 0 && tFirstData !== null && now - tProgress >= stallCap) {
        abortReason = "idle";
        streamEnd = "idle";
        controller.abort();
        const msg = nReasonChars > 0
          ? `上游 ${Math.trunc(stallCap)} 秒没有新的思考或正文（已收到部分输出），已中止本轮`
            + "（设置 chat_stream_stall_timeout 可调，0 = 关）"
          : `上游 ${Math.trunc(stallCap)} 秒没有思考或正文（只收到空心跳），已中止本轮`
            + "（设置 chat_stream_stall_timeout 可调，0 = 关）";
        emit({ type: "error", message: msg });
        break;
      }
      if (!pendingRead) {
        pendingRead = reader.read().catch(() => ({ done: true, value: undefined }));
      }
      const raced = await Promise.race([pendingRead, sleep(200).then(() => null), ]);
      if (raced === null) continue;
      pendingRead = null;
      if (raced.done) {
        streamEnd = sawDone || finishReason ? "done" : "eof";
        break;
      }
      buf += decoder.decode(raced.value, { stream: true });
      let nl = buf.indexOf("\n");
      while (nl >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (line) handleLine(line);
        if (streamEnd) break;
        nl = buf.indexOf("\n");
      }
      if (streamEnd) break;
    }
    if (!streamEnd && buf) handleLine(buf);
    if (!streamEnd) streamEnd = sawDone || finishReason ? "done" : "eof";
    try {
      reader.releaseLock();
    } catch {
      /* ignore */
    }
  } catch (err) {
    if (err instanceof BillingError) {
      streamEnd = "billing";
      emit({ type: "error", message: `💳 API 余额不足：${err.message}` });
    } else if (err instanceof UpstreamError) {
      streamEnd = err.state;
      retryAfter = Math.trunc(err.retryAfter || 0);
      emit({ type: "error", message: err.message });
    } else if (controller.signal.aborted || abortReason) {
      if (abortReason === "stopped") streamEnd = "stopped";
      else if (abortReason === "idle") streamEnd = "idle";
      else {
        streamEnd = "timeout";
        emit({ type: "error", message: "上游长时间没有返回数据，请求超时" });
      }
    } else {
      const msg = String((err as Error)?.message ?? err);
      if (sent === 0 && nData === 0 && /write operation timed out|Broken pipe/i.test(msg)) {
        streamEnd = "upload";
        emit({ type: "error", message: "📤 请求发送中断（上行链路没有响应），本轮还没有产生任何内容" });
      } else {
        streamEnd = "network";
        emit({
          type: "error",
          message: `🌐 连不上接口地址，请检查网络 / 代理 / API 地址（${shortError(msg, 120)}）`,
        });
      }
    }
  }
  // ---- 收尾：原生调用收敛 + 文本协议块处理 ----
  const nativeParsed: ToolCall[] = [];
  for (const idx of [...nativeCalls.keys()].sort((a, b) => a - b)) {
    const slot = nativeCalls.get(idx)!;
    if (!slot.name) continue;
    const call = normalizeCall({ function: { name: slot.name, arguments: slot.arguments || "{}" } });
    if (call) {
      if (slot.id) call.id = slot.id;
      nativeParsed.push(call);
    }
  }
  let toolBlock = "";
  let toolCalls: ToolCall[] = [];
  const textToolsOk = !tools || nativeFellBack;
  let droppedTextCalls = false;
  if (toolMx) {
    toolMx.finish();
    const rest = toolMx.visibleText().slice(sent);
    if (rest) {
      visibleParts.push(rest);
      onVisible(rest);
    }
    toolBlock = toolMx.blockText;
    toolCalls = toolBlock ? normalizeCallList(toolBlock) : [];
    if (toolCalls.length && !textToolsOk) {
      droppedTextCalls = true;
      toolCalls = [];
    }
    if (!toolCalls.length) {
      const [before, bare] = extractBareCalls(visibleParts.join(""));
      const calls2 = bare ? normalizeCallList(bare) : [];
      if (calls2.length && textToolsOk) {
        toolBlock = bare;
        toolCalls = calls2;
      } else if (calls2.length) {
        toolBlock = bare;
        droppedTextCalls = true;
      }
      if (before !== visibleParts.join("")) {
        visibleParts.length = 0;
        visibleParts.push(before);
      }
    }
    if (toolBlock && !toolCalls.length && !toolMx.closed) {
      visibleParts.push(toolBlock);
      onVisible(toolBlock);
    }
  }
  if (nativeParsed.length) toolCalls = nativeParsed;
  const rawVisible = visibleParts.join("");
  const pseudoToolTag = new RegExp(
    "<\\s*/?\\s*(?:tool|tool_calls?|tool\\s+calls|tool调用|parameter|invoke|function_calls)(?:\\s[^<>]{0,60})?\\s*/?>", "i",
  ).test(rawVisible) || droppedTextCalls;
  const visFinal = stripControlMarkers(rawVisible);
  if (visFinal !== rawVisible) {
    visibleParts.length = 0;
    visibleParts.push(visFinal);
  }
  const reasonFinal = reasoning.join("");
  const failedStream = ["idle", "network", "upload", "timeout", "error", "eof"].includes(streamEnd ?? "eof");
  if (failedStream) {
    toolCalls = [];
    nativeParsed.length = 0;
  }
  if (streamEnd === "done" && !visFinal.trim()
      && !toolCalls.length && !toolBlock && !reasonFinal.trim()) {
    streamEnd = "empty";
  }
  const diag: Dict = {
    status: statusCode, headers_ms: tHeaders ? Math.trunc((tHeaders - tReq) * 1000) : null,
    first_data_ms: tFirstData ? Math.trunc((tFirstData - tReq) * 1000) : null, data_lines: nData, other_lines: nOther,
    bytes: nBytes, meaningful_lines: nMeaningful, empty_lines: nEmpty, reasoning_chars: nReasonChars,
    content_chars: nContentChars, tool_names: [...nativeCalls.values()].map((s) => s.name).filter(Boolean),
    tool_arg_bytes: [...nativeCalls.values()].reduce((n, s) => n + s.arguments.length, 0),
    last_line_age_ms: tLine ? Math.trunc((nowSec() - tLine) * 1000) : null,
    last_progress_age_ms: Math.trunc((nowSec() - tProgress) * 1000),
    samples: nMeaningful === 0 || streamEnd === "idle" ? emptySamples.slice(0, 2) : [],
  };
  return {
    visible: visFinal, tool_block: toolBlock, tool_calls: toolCalls, tool_closed: toolMx ? Boolean(toolMx.closed) : true,
    native_tools: Boolean(nativeParsed.length), native_fallback: nativeFellBack, pseudo_tool_tag: pseudoToolTag,
    pseudo_call: pseudoCallTagged(rawVisible), failed: failedStream, reasoning: reasonFinal, usage: usageInfo,
    finish_reason: finishReason, stream_state: streamEnd || "eof", retry_after: retryAfter,
    first_ms: tFirst ? Math.trunc((tFirst - tReq) * 1000) : null, diag,
    stopped: Boolean(opts.shouldStop && opts.shouldStop()),
  };
}
/** 文本协议块 → 调用列表（与 Python 的 agent.parse_calls 一致）。 */
function normalizeCallList(block: string): ToolCall[] {
  return parseCalls(block);
}
