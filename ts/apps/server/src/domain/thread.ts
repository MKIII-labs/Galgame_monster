/**
 * 结构化会话线程账本（Thread Ledger，P0-1）。
 *
 * 与 events.jsonl（消息缓存变更日志）分开：这里记录模型视角的语义事件，
 * tool_call / tool_result 是一等公民并共享 callId；支持投影、回放、分叉与断点状态。
 * 旧会话没有 thread.jsonl 时由 synthesizeLegacy 生成最小 user/assistant 事件兜底。
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { SESSIONS_ROOT } from "@gm/shared";
import { intOf, isDict } from "@gm/shared/util";
import { safeSid } from "./events.ts";
import { logStorageFailure } from "./logger.ts";
import { formatToolResultMessage, msgText, TOOL_MSG_PREFIX } from "./context.ts";
type Dict = Record<string, unknown>;

export const THREAD_VERSION = 1;
export type ThreadEventType =
  | "turn/start"
  | "turn/end"
  | "user/message"
  | "assistant/message"
  | "tool/call"
  | "tool/result"
  | "approval/requested"
  | "approval/resolved"
  | "plan/update"
  | "compaction"
  | "step/checkpoint";
export interface ThreadEvent {
  v: number;
  seq: number;
  ts: number;
  type: ThreadEventType;
  data: Dict;
}
export interface ToolPair {
  callId: string;
  name: string;
  args: Dict;
  results: Array<{
    content: string;
    ok?: boolean;
    status?: string;
    traceId?: string;
    part?: number;
  }>;
}
export interface ThreadResumeState {
  turn: number;
  open: boolean;
  pendingCalls: Array<{ callId: string; name: string; args: Dict }>;
  lastUser: string;
  lastAssistant: string;
  lastToolResult: string;
  lastCheckpoint: { turn: number; round: number; phase: string; step: number; tools: number; at: number } | null;
  eventCount: number;
}
const ARGS_MAX = 20000;
const SUMMARY_MAX = 8000;
const SEQ = new Map<string, number>();
let seqCounter = 0;
function nextSeq(sid: string): number {
  const base = Date.now() * 1000 + (seqCounter++ % 1000);
  const last = SEQ.get(sid) ?? 0;
  const n = base > last ? base : last + 1;
  SEQ.set(sid, n);
  return n;
}
function str(v: unknown): string {
  return v == null ? "" : String(v);
}
export function threadPathOf(sid: unknown): string {
  return resolve(SESSIONS_ROOT, safeSid(sid), "thread.jsonl");
}
export function exists(sid: unknown): boolean {
  const key = safeSid(sid);
  return !!key && existsSync(threadPathOf(key));
}
/** 追加一条语义事件；失败只记日志，不影响聊天主流程。返回 seq（0 表示失败）。 */
export function append(sid: unknown, type: ThreadEventType, data: Dict = {}): number {
  const key = safeSid(sid);
  if (!key) return 0;
  try {
    const ev: ThreadEvent = {
      v: THREAD_VERSION, seq: nextSeq(key), ts: Math.round(Date.now()) / 1000, type, data: data ?? {},
    };
    const path = threadPathOf(key);
    mkdirSync(dirname(path), { recursive: true });
    appendFileSync(path, JSON.stringify(ev) + "\n", "utf8");
    return ev.seq;
  } catch (err) {
    logStorageFailure("thread", err, { sid: key, type });
    return 0;
  }
}
/** 读取本会话全部事件；缺文件 / 坏行静默跳过（崩溃可能留下半行）。 */
export function load(sid: unknown): ThreadEvent[] {
  const key = safeSid(sid);
  if (!key) return [];
  let text = "";
  try {
    text = readFileSync(threadPathOf(key), "utf8");
  } catch {
    return [];
  }
  const out: ThreadEvent[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    try {
      const obj = JSON.parse(line) as unknown;
      if (!isDict(obj)) continue;
      const type = str(obj["type"]);
      if (!type) continue;
      const data = isDict(obj["data"]) ? (obj["data"] as Dict) : {};
      out.push({
        v: intOf(obj["v"], THREAD_VERSION),
        seq: Number(obj["seq"]) || 0,
        ts: Number(obj["ts"]) || 0,
        type: type as ThreadEventType,
        data,
      });
    } catch {
      /* 跳过坏行 */
    }
  }
  return out;
}
// ---------------------------------------------------------------- 写入封装
export function turnStart(sid: unknown, opts: { turn: number; kind?: string }): number {
  return append(sid, "turn/start", {
    turn: intOf(opts.turn, 0), ...(opts.kind ? { kind: opts.kind } : {}),
  });
}
export function turnEnd(sid: unknown, opts: { turn: number; reason?: string; messageIndex?: number }): number {
  return append(sid, "turn/end", {
    turn: intOf(opts.turn, 0), reason: opts.reason || "completed",
    ...(opts.messageIndex !== undefined && Number.isFinite(opts.messageIndex)
      ? { messageIndex: Math.trunc(opts.messageIndex) } : {}),
  });
}
export function userMessage(sid: unknown, opts: {
  turn: number; messageIndex?: number; content: unknown; source?: string;
}): number {
  return append(sid, "user/message", {
    turn: intOf(opts.turn, 0),
    ...(opts.messageIndex !== undefined && Number.isFinite(opts.messageIndex)
      ? { messageIndex: Math.trunc(opts.messageIndex) } : {}),
    content: str(opts.content),
    source: opts.source || "human",
  });
}
export function assistantMessage(sid: unknown, opts: {
  turn: number; step?: number; content: unknown; final?: boolean; messageIndex?: number; interrupted?: boolean;
}): number {
  return append(sid, "assistant/message", {
    turn: intOf(opts.turn, 0), step: intOf(opts.step, 0), content: str(opts.content),
    final: opts.final !== false,
    ...(opts.messageIndex !== undefined && Number.isFinite(opts.messageIndex)
      ? { messageIndex: Math.trunc(opts.messageIndex) } : {}),
    ...(opts.interrupted ? { interrupted: true } : {}),
  });
}
function sanitizeArgs(args: unknown): { value: Dict; clipped: boolean; chars: number } {
  const obj = isDict(args) ? (args as Dict) : {};
  let text = "";
  try {
    text = JSON.stringify(obj);
  } catch {
    return { value: {}, clipped: true, chars: 0 };
  }
  if (text.length <= ARGS_MAX) return { value: obj, clipped: false, chars: text.length };
  return {
    value: { _clipped: true, _chars: text.length, _preview: text.slice(0, ARGS_MAX) },
    clipped: true, chars: text.length,
  };
}
export function toolCall(sid: unknown, opts: {
  turn: number; step?: number; callId: string; name: string; args?: unknown;
}): number {
  const callId = str(opts.callId).trim() || "call_unknown";
  const name = str(opts.name).trim() || "unknown";
  const { value, clipped, chars } = sanitizeArgs(opts.args);
  return append(sid, "tool/call", {
    turn: intOf(opts.turn, 0), step: intOf(opts.step, 0), callId, name, args: value,
    ...(clipped ? { args_clipped: true, args_chars: chars } : {}),
  });
}
export function toolResult(sid: unknown, opts: {
  turn: number; step?: number; callId: string; name: string; content: unknown;
  ok?: boolean; status?: string; part?: number; traceId?: string;
  spilled?: boolean; ms?: number; write?: boolean; round?: number;
  /** 系统控制类结果（审批拒绝 / 计划确认 / ask_user 等）不是外部不可信数据。 */
  trusted?: boolean;
}): number {
  const callId = str(opts.callId).trim() || "call_unknown";
  const name = str(opts.name).trim() || "unknown";
  return append(sid, "tool/result", {
    turn: intOf(opts.turn, 0), step: intOf(opts.step, 0), callId, name,
    content: str(opts.content), untrusted: opts.trusted !== true,
    ...(opts.ok !== undefined ? { ok: Boolean(opts.ok) } : {}),
    ...(opts.status ? { status: opts.status } : {}),
    ...(opts.part !== undefined ? { part: Math.max(0, Math.trunc(opts.part)) } : {}),
    ...(opts.traceId ? { trace_id: opts.traceId } : {}),
    ...(opts.spilled ? { spilled: true } : {}),
    ...(opts.ms !== undefined ? { ms: Math.max(0, Math.trunc(opts.ms)) } : {}),
    ...(opts.write !== undefined ? { write: Boolean(opts.write) } : {}),
    ...(opts.round !== undefined ? { round: Math.trunc(opts.round) } : {}),
  });
}
export function approvalRequested(sid: unknown, opts: {
  turn: number; approvalId: string; callId?: string; tool: string; args?: unknown; reason?: string; source?: string;
}): number {
  const { value, clipped, chars } = sanitizeArgs(opts.args);
  return append(sid, "approval/requested", {
    turn: intOf(opts.turn, 0), approvalId: str(opts.approvalId), tool: str(opts.tool),
    ...(opts.callId ? { callId: str(opts.callId) } : {}),
    args: value, reason: str(opts.reason), source: str(opts.source || "local"),
    ...(clipped ? { args_clipped: true, args_chars: chars } : {}),
  });
}
export function approvalResolved(sid: unknown, opts: {
  turn: number; approvalId: string; callId?: string; tool: string; allowed: boolean; source?: string;
}): number {
  return append(sid, "approval/resolved", {
    turn: intOf(opts.turn, 0), approvalId: str(opts.approvalId), tool: str(opts.tool),
    ...(opts.callId ? { callId: str(opts.callId) } : {}),
    allowed: Boolean(opts.allowed), ...(opts.source ? { source: str(opts.source) } : {}),
  });
}
export function planUpdate(sid: unknown, opts: { turn: number; plan: unknown }): number {
  return append(sid, "plan/update", {
    turn: intOf(opts.turn, 0), plan: isDict(opts.plan) ? (opts.plan as Dict) : {},
  });
}
export function compaction(sid: unknown, opts: {
  turn: number; before?: number; after?: number; upto?: number; summary?: unknown;
}): number {
  const summary = str(opts.summary);
  return append(sid, "compaction", {
    turn: intOf(opts.turn, 0),
    ...(opts.before !== undefined ? { before: intOf(opts.before, 0) } : {}),
    ...(opts.after !== undefined ? { after: intOf(opts.after, 0) } : {}),
    ...(opts.upto !== undefined ? { upto: intOf(opts.upto, 0) } : {}),
    ...(summary ? { summary: summary.slice(0, SUMMARY_MAX), summary_chars: summary.length } : {}),
  });
}
/** Turn Runner 的步骤级检查点：记录在工具执行后的阶段边界，供断点诊断与后续 resume。 */
export function checkpoint(sid: unknown, opts: {
  turn: number; round?: number; phase?: string; step?: number; tools?: number; meta?: Dict;
}): number {
  const meta = isDict(opts.meta) ? (opts.meta as Dict) : {};
  return append(sid, "step/checkpoint", {
    turn: intOf(opts.turn, 0),
    ...(opts.round !== undefined ? { round: intOf(opts.round, 0) } : {}),
    ...(opts.phase ? { phase: String(opts.phase) } : {}),
    ...(opts.step !== undefined ? { step: intOf(opts.step, 0) } : {}),
    ...(opts.tools !== undefined ? { tools: intOf(opts.tools, 0) } : {}),
    ...(Object.keys(meta).length ? { meta } : {}),
  });
}
// ---------------------------------------------------------------- 投影 / 配对 / 断点
export interface ProjectOptions {
  includeTools?: boolean;
  /** final（默认）：只取最终 assistant 消息；all：包含中间 step 产出的 assistant 消息。 */
  assistantMode?: "final" | "all";
}
/** 把事件流投影为模型消息（用于回放 / 评测 / 后续上下文重建）。 */
export function projectModelMessages(events: ThreadEvent[], opts: ProjectOptions = {}): Dict[] {
  const out: Dict[] = [];
  const mode = opts.assistantMode ?? "final";
  for (const ev of events ?? []) {
    const d = ev.data ?? {};
    if (ev.type === "user/message") {
      const content = str(d["content"]);
      if (content) out.push({ role: "user", content });
    } else if (ev.type === "assistant/message") {
      if (mode === "final" && d["final"] !== true) continue;
      const content = str(d["content"]);
      if (content) out.push({ role: "assistant", content });
    } else if (ev.type === "tool/result" && opts.includeTools !== false) {
      const content = str(d["content"]);
      const trusted = d["untrusted"] === false;
      out.push({
        role: "user",
        content: trusted
          ? `${TOOL_MSG_PREFIX}\n${content}`
          : formatToolResultMessage(d["name"], d["callId"], content),
      });
    }
  }
  return out;
}
/** 按 callId 配对 tool/call 与 tool/result；未配对调用也会保留在结果中。 */
export function toolPairs(events: ThreadEvent[]): ToolPair[] {
  const byId = new Map<string, ToolPair>();
  const order: ToolPair[] = [];
  for (const ev of events ?? []) {
    const d = ev.data ?? {};
    if (ev.type === "tool/call") {
      const id = str(d["callId"]) || `missing_${order.length}`;
      let pair = byId.get(id);
      if (!pair) {
        pair = { callId: id, name: str(d["name"]) || "unknown", args: isDict(d["args"]) ? (d["args"] as Dict) : {}, results: [] };
        byId.set(id, pair);
        order.push(pair);
      }
    } else if (ev.type === "tool/result") {
      const id = str(d["callId"]);
      let pair = byId.get(id);
      if (!pair) {
        pair = { callId: id, name: str(d["name"]) || "unknown", args: {}, results: [] };
        byId.set(id, pair);
        order.push(pair);
      }
      pair.results.push({
        content: str(d["content"]),
        ...(typeof d["ok"] === "boolean" ? { ok: d["ok"] } : {}),
        ...(str(d["status"]) ? { status: str(d["status"]) } : {}),
        ...(str(d["trace_id"]) ? { traceId: str(d["trace_id"]) } : {}),
        ...(d["part"] !== undefined ? { part: Math.max(0, intOf(d["part"], 0)) } : {}),
      });
    }
  }
  return order;
}
/** 最近一轮的断点状态：未结束的轮次与未配对工具调用（P0-2 恢复循环的输入）。 */
export function resumeState(events: ThreadEvent[]): ThreadResumeState {
  const openTurns = new Set<number>();
  const calls = new Map<string, { callId: string; name: string; args: Dict; turn: number }>();
  let lastTurn = 0;
  let lastUser = "";
  let lastAssistant = "";
  let lastToolResult = "";
  let lastCheckpoint: ThreadResumeState["lastCheckpoint"] = null;
  for (const ev of events ?? []) {
    const d = ev.data ?? {};
    const turn = intOf(d["turn"], 0);
    if (turn > lastTurn) lastTurn = turn;
    if (ev.type === "turn/start") {
      if (turn > 0) openTurns.add(turn);
    } else if (ev.type === "turn/end") {
      if (turn > 0) openTurns.delete(turn);
    } else if (ev.type === "user/message") {
      const content = str(d["content"]);
      if (content) lastUser = content;
    } else if (ev.type === "assistant/message") {
      const content = str(d["content"]);
      if (content) lastAssistant = content;
    } else if (ev.type === "tool/call") {
      const callId = str(d["callId"]) || `call_${calls.size + 1}`;
      calls.set(callId, {
        callId, name: str(d["name"]) || "unknown", args: isDict(d["args"]) ? (d["args"] as Dict) : {}, turn,
      });
    } else if (ev.type === "tool/result") {
      const callId = str(d["callId"]);
      if (callId) calls.delete(callId);
      lastToolResult = str(d["content"]);
    } else if (ev.type === "step/checkpoint") {
      lastCheckpoint = {
        turn, round: intOf(d["round"], 0), phase: str(d["phase"]), step: intOf(d["step"], 0),
        tools: intOf(d["tools"], 0), at: ev.ts,
      };
    }
  }
  const openTurn = openTurns.size ? Math.max(...openTurns) : 0;
  const pendingCalls = [...calls.values()]
    .filter((c) => openTurns.size === 0 || openTurns.has(c.turn))
    .map(({ callId, name, args }) => ({ callId, name, args }));
  return {
    turn: openTurn || lastTurn, open: openTurns.size > 0,
    pendingCalls, lastUser, lastAssistant, lastToolResult, lastCheckpoint, eventCount: (events ?? []).length,
  };
}
// ---------------------------------------------------------------- 分叉 / 旧会话兜底
function makeEvent(type: ThreadEventType, data: Dict, ts = Date.now() / 1000): ThreadEvent {
  return { v: THREAD_VERSION, seq: 0, ts, type, data };
}
/** 从旧会话消息合成最小账本（仅 user/assistant 文本，不伪造工具结果）。 */
export function synthesizeLegacy(messages: unknown[], upto?: number): ThreadEvent[] {
  const list = Array.isArray(messages) ? messages : [];
  const end = upto === undefined ? list.length : Math.max(0, Math.min(list.length, Math.trunc(upto)));
  const out: ThreadEvent[] = [];
  let turn = 0;
  for (let i = 0; i < end; i += 1) {
    const m = list[i];
    if (!isDict(m)) continue;
    const role = str(m["role"]);
    if (role === "user") {
      turn += 1;
      const content = msgText(m as Dict);
      if (content) out.push(makeEvent("user/message", {
        turn, messageIndex: i, content, source: "legacy", synthetic: true,
      }));
    } else if (role === "assistant") {
      const content = msgText(m as Dict);
      const t = turn || 1;
      if (content) out.push(makeEvent("assistant/message", {
        turn: t, step: 0, messageIndex: i, content, final: true, synthetic: true,
      }));
    }
  }
  return out;
}
function filterForkEvents(events: ThreadEvent[], upto: number): ThreadEvent[] {
  const turnInfo = new Map<number, { user?: number; assistant?: number }>();
  for (const ev of events) {
    const d = ev.data ?? {};
    const t = intOf(d["turn"], 0);
    if (!t) continue;
    const info = turnInfo.get(t) ?? {};
    if (ev.type === "user/message" && Number.isFinite(Number(d["messageIndex"]))) {
      info.user = Number(d["messageIndex"]);
    } else if (ev.type === "assistant/message" && d["final"] === true && Number.isFinite(Number(d["messageIndex"]))) {
      info.assistant = Number(d["messageIndex"]);
    }
    turnInfo.set(t, info);
  }
  const turnAllowed = (t: number): boolean => {
    const info = turnInfo.get(t);
    if (!info) return true;
    if (info.user === undefined) return info.assistant !== undefined && info.assistant < upto;
    return info.user < upto && (info.assistant === undefined || info.assistant < upto);
  };
  const out: ThreadEvent[] = [];
  for (const ev of events) {
    const d = ev.data ?? {};
    if (ev.type === "user/message" || ev.type === "assistant/message") {
      const mi = Number(d["messageIndex"]);
      if (!Number.isFinite(mi) || mi < upto) out.push(ev);
      continue;
    }
    const t = intOf(d["turn"], 0);
    if (t > 0) {
      if (turnAllowed(t)) out.push(ev);
    } else {
      out.push(ev);
    }
  }
  return out;
}
function writeEvents(sid: string, events: ThreadEvent[]): number {
  if (!events.length) return 0;
  const path = threadPathOf(sid);
  mkdirSync(dirname(path), { recursive: true });
  const lines = events.map((ev) => JSON.stringify({
    v: THREAD_VERSION, seq: nextSeq(sid), ts: Number(ev.ts) || Math.round(Date.now()) / 1000,
    type: ev.type, data: ev.data ?? {},
  }));
  writeFileSync(path, lines.join("\n") + "\n", "utf8");
  return lines.length;
}
export interface ForkOptions {
  upto?: number;
  legacyMessages?: unknown[];
}
/**
 * 把源会话的账本前缀复制到分叉出的新会话。
 * 有源账本时按 messageIndex / turn 过滤；旧会话没有账本时由 legacyMessages 合成最小事件。
 */
export function forkThread(fromSid: unknown, toSid: unknown, opts: ForkOptions = {}): number {
  const from = safeSid(fromSid);
  const to = safeSid(toSid);
  if (!from || !to || from === to) return 0;
  try {
    const upto = Math.max(0, Math.trunc(Number(opts.upto ?? 0)) || 0);
    const events = load(from);
    if (events.length) {
      return writeEvents(to, filterForkEvents(events, upto));
    }
    if (opts.legacyMessages && opts.legacyMessages.length) {
      return writeEvents(to, synthesizeLegacy(opts.legacyMessages, upto || opts.legacyMessages.length));
    }
    return 0;
  } catch (err) {
    logStorageFailure("thread_fork", err, { from, to });
    return 0;
  }
}
