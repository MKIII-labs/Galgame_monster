/**
 * 压缩编排：对齐 app/context.py 的 compress_history / _apply_summary /
 * _range_fp / _session_memory_ready 与压缩登记表（begin/end/cancel）。
 *
 * 还没迁移的依赖（hooks.pre_compact、task_state.text、save_summary /
 * flush_summary_memory、后台预压缩）在这一层留空，等对应模块移植后接入。
 */
import { createHash } from "node:crypto";
import {
  COMPRESS_KEEP_RATIO, COMPRESS_MSG_CHARS, isToolMsg, localCompress, msgText,
  apiCompress, clampKeepFrom, historyTokens, keepFromByTokens, manualKeepBudget,
  noteCompressResult, compressBlocked, sessionContext, splitSummary,
  workingSetTokens, calibrateRatio,
} from "./context.ts";
import type { ApiCompressOptions } from "./context.ts";
import {
  getApiConf, hybridOn, isLocalUrl, lightChatIsLocal, lightChatMode, loadConfig,
  requestBudget,
} from "./config.ts";
import {
  compressMarksFor, findSession, invalidateCompression, loadSessions, mutateSession,
  saveSession, trimCompressMarks,
} from "./sessions.ts";
import type { Session } from "@gm/shared";
import { estimateTokens } from "./tokens.ts";
import { pyDumps } from "./llm/providers.ts";
import * as hooks from "./hooks.ts";
import * as taskState from "./taskState.ts";
import { applyMemoryOps } from "./knowledge.ts";

type Dict = Record<string, unknown>;

export const SUMMARY_MAX_TOKENS = 2048;
export const SESSION_MEMORY_MAX_AGE = 6 * 3600;
export const SESSION_MEMORY_MIN_CHARS = 200;

function isDict(v: unknown): v is Dict {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

/** Python int() 在非法值上抛错的语义 → 返回 NaN。 */
function pyIntT(v: unknown): number {
  if (v === null || v === undefined || v === "") return NaN;
  if (typeof v === "boolean") return v ? 1 : 0;
  if (typeof v === "string" && !/^\s*[+-]?\d+\s*$/.test(v)) return NaN;
  const n = Number(v);
  return Number.isFinite(n) ? Math.trunc(n) : NaN;
}

/** Python float() 在非法值上抛错的语义 → 返回 NaN。 */
function pyFloatT(v: unknown): number {
  if (v === null || v === undefined || v === "") return NaN;
  if (typeof v === "boolean") return v ? 1 : 0;
  const n = Number(v);
  return Number.isFinite(n) ? n : NaN;
}

/** Python `int(x or default)`。 */
function intOrFallback(v: unknown, fallback: number): number {
  if (!v) return fallback;
  const n = pyIntT(v);
  return Number.isFinite(n) ? n : fallback;
}

/** 被压缩区间的内容指纹：期间编辑 / 删除过这段，摘要就必须作废。 */
export function rangeFingerprint(msgs: unknown[], upto: unknown): string {
  const h = createHash("sha1");
  const limit = Math.max(0, Math.trunc(Number(upto) || 0));
  for (const m of (msgs ?? []).slice(0, limit)) {
    if (!isDict(m)) {
      h.update(String(m ?? ""), "utf8");
      h.update(Buffer.from([1]));
      continue;
    }
    h.update(String(m["role"] ?? ""), "utf8");
    h.update(Buffer.from([0]));
    h.update(msgText(m), "utf8");
    h.update(Buffer.from([1]));
  }
  return h.digest("hex");
}

/** 会话工作记忆能否直接当压缩摘要复用。 */
export function sessionMemoryReady(
  s: Dict,
  keepFrom: number,
  nowSec = Date.now() / 1000,
): string {
  const text = String(s["session_memory"] ?? "").trim();
  if (text.length < SESSION_MEMORY_MIN_CHARS) return "";
  const upto = pyIntT(s["session_memory_upto"] ?? 0);
  const at = pyFloatT(s["session_memory_at"] ?? 0);
  if (!Number.isFinite(upto) || !Number.isFinite(at)) return "";
  if (upto < Math.trunc(keepFrom || 0) || at <= 0) return "";
  if (nowSec - at > SESSION_MEMORY_MAX_AGE) return "";
  const fp = String(s["session_memory_fp"] ?? "");
  if (fp && fp !== rangeFingerprint((s["messages"] as unknown[]) ?? [], upto)) return "";
  return text;
}

/** 把一份摘要写入会话字段，并补上「历史对话已被压缩」分隔线。 */
export function applySummary(
  s: Dict,
  summary: string,
  keepFrom: number,
  points: string[],
  msgs: unknown[],
  cut: number,
  stage = "auto",
): boolean {
  // 必须在写 summary_* 之前取旧标记（否则本次压缩会被当成旧摘要再补一条）
  let marks = s["compress_marks"];
  if (!Array.isArray(marks) || !marks.length) marks = compressMarksFor(s);
  const list = [...(marks as Dict[])];
  const now = Date.now() / 1000;
  s["summary"] = summary;
  s["summary_upto"] = keepFrom;
  s["summary_at"] = now;
  s["summary_stage"] = String(stage || "auto");
  s["summary_mem"] = points;
  list.push({
    at: Math.trunc(now * 1000),
    index: msgs.length,
    upto: keepFrom,
    count: Math.max(0, keepFrom - cut),
  });
  s["compress_marks"] = list;
  trimCompressMarks(s);
  return true;
}

// ---------------- 压缩登记（后台 / 同步 / 手动共用） ----------------

interface CancelFlag {
  isSet(): boolean;
  set(): void;
}

const COMPRESSING = new Set<string>();
const CANCEL = new Map<string, CancelFlag>();

export function compressBusy(sid: unknown): boolean {
  return COMPRESSING.has(String(sid ?? ""));
}

export function beginCompress(sid: unknown): boolean {
  const id = String(sid ?? "");
  if (!id) return false;
  if (COMPRESSING.has(id)) return false;
  COMPRESSING.add(id);
  let flag = false;
  CANCEL.set(id, { isSet: () => flag, set: () => { flag = true; } });
  return true;
}

export function endCompress(sid: unknown): void {
  const id = String(sid ?? "");
  COMPRESSING.delete(id);
  CANCEL.delete(id);
}

export function cancelCompress(sid: unknown): boolean {
  const ev = CANCEL.get(String(sid ?? ""));
  if (!ev) return false;
  ev.set();
  return true;
}

export function compressStopEvent(sid: unknown): CancelFlag | null {
  return CANCEL.get(String(sid ?? "")) ?? null;
}

export interface CompressHistoryOptions {
  systemPrompt?: string;
  stop?: { isSet(): boolean } | null;
  preferLocal?: boolean;
  keepRatio?: number | null;
  stage?: string;
  cfg?: Dict;
  /** 测试用：注入「当前时间」 */
  nowSec?: number;
}

/**
 * 把较早的对话总结成摘要，写入 s.summary / s.summary_upto。
 * 成功返回 true；可压缩消息不足或调用失败返回 false。
 */
export async function compressHistory(
  s: Dict,
  opts: CompressHistoryOptions = {},
): Promise<boolean> {
  const cfg = opts.cfg ?? loadConfig();
  const stop = opts.stop ?? null;
  const systemPrompt = opts.systemPrompt ?? "";
  const nowSec = opts.nowSec ?? Date.now() / 1000;
  const sid = s["id"];
  if (stop?.isSet()) return false;
  const msgs = (s["messages"] as unknown[]) ?? [];
  const cut = Math.trunc(Number(s["summary_upto"]) || 0);
  const inputWindow = manualKeepBudget(msgs as Dict[], cut, systemPrompt, cfg);

  // 保留比例 / 摘要上限：主配置 → 本地 / 混合覆盖 → 工作集 → 显式参数
  let keepRatio = COMPRESS_KEEP_RATIO;
  let sumTokens = SUMMARY_MAX_TOKENS;
  {
    const kr = pyFloatT(cfg["compress_keep_ratio"] || COMPRESS_KEEP_RATIO);
    const st = pyIntT(cfg["compress_summary_tokens"] || SUMMARY_MAX_TOKENS);
    if (Number.isFinite(kr) && Number.isFinite(st)) {
      keepRatio = kr;
      sumTokens = st;
    }
  }
  if (lightChatIsLocal(cfg)) {
    const kr = pyFloatT(cfg["local_keep_ratio"] || 0.35);
    const st = pyIntT(cfg["local_summary_tokens"] || 2048);
    if (Number.isFinite(kr) && Number.isFinite(st)) {
      keepRatio = kr;
      sumTokens = st;
    }
  } else if (hybridOn(cfg)) {
    const kr = pyFloatT(cfg["hybrid_keep_ratio"] || keepRatio);
    const st = pyIntT(cfg["hybrid_summary_tokens"] || sumTokens);
    if (Number.isFinite(kr) && Number.isFinite(st)) {
      keepRatio = kr;
      sumTokens = st;
    }
  }
  // 工作集模式：保留预算就是工作集本身，不再按窗口比例打折
  if (workingSetTokens(cfg) > 0 && !lightChatIsLocal(cfg)) keepRatio = 1.0;
  if (opts.keepRatio !== null && opts.keepRatio !== undefined) {
    const kr = pyFloatT(opts.keepRatio);
    if (Number.isFinite(kr)) keepRatio = kr;
  }

  let keepFrom = keepFromByTokens(
    msgs as Dict[], cut, inputWindow, keepRatio, calibrateRatio(s, systemPrompt),
  );
  keepFrom = clampKeepFrom(msgs as Dict[], cut, keepFrom);
  if (keepFrom <= cut) return false;

  // 会话工作记忆已覆盖这段且没过期：直接复用，省掉一次摘要调用
  const sm = sessionMemoryReady(s, keepFrom, nowSec);
  if (sm) {
    const ok = applySummary(s, sm, keepFrom, [], msgs, cut, opts.stage ?? "auto");
    noteCompressResult(sid, ok, nowSec);
    return ok;
  }

  const [apiKey, apiUrl, apiModel] = getApiConf("chat", cfg);
  if (!apiKey) return false;

  const lines: string[] = [];
  // PreCompact：钩子可以在压缩前追加「必须保住」的内容
  try {
    const pre = await hooks.preCompact(String(s["id"] ?? ""), String(s["sandbox"] ?? ""));
    for (const c of pre.contexts ?? []) lines.push("【hook 追加】" + c);
  } catch {
    /* 钩子坏了不能拦住压缩 */
  }
  if (s["summary"]) lines.push("【已有摘要】" + String(s["summary"]));
  const goal = isDict(s["task_goal"]) ? (s["task_goal"] as Dict) : {};
  const goalText = String(goal["text"] ?? "").trim();
  if (goalText) {
    lines.push("【当前任务目标（pin）】" + goalText.slice(0, 2000));
  } else if (cut > 0) {
    const firstUser = (msgs as Dict[]).find(
      (m) => isDict(m) && m["role"] === "user" && msgText(m).trim() && !isToolMsg(m),
    );
    if (firstUser) lines.push("【用户最初请求（pin）】" + msgText(firstUser).slice(0, 2000));
  }
  const acc = isDict(s["acceptance"]) ? (s["acceptance"] as Dict) : {};
  const crit = Array.isArray(acc["criteria"])
    ? (acc["criteria"] as unknown[]).filter(isDict) : [];
  if (crit.length) {
    lines.push("【验收项（pin）】" + crit.slice(0, 8).map(
      (c) => String(c["text"] ?? "").slice(0, 80),
    ).join("；"));
  }
  // 计划卡的最新版本挂在最后一条带 plan 的 assistant 消息上（s.plan 是旧字段，兜底）
  let plan: Dict | null = null;
  for (let i = msgs.length - 1; i >= 0; i -= 1) {
    const m = msgs[i];
    if (isDict(m) && m["role"] === "assistant" && isDict(m["plan"])
      && Array.isArray((m["plan"] as Dict)["steps"])
      && ((m["plan"] as Dict)["steps"] as unknown[]).length) {
      plan = m["plan"] as Dict;
      break;
    }
  }
  if (!plan && isDict(s["plan"])) plan = s["plan"] as Dict;
  if (plan) {
    try {
      lines.push("【当前计划（pin）】" + pyDumps(plan).slice(0, 1500));
    } catch {
      /* ignore */
    }
  }
  // 任务状态（最近改动 / 未解决错误 / 素材 / 视觉基线 / 决策）：原样 pin
  const led = taskState.text(s, 2000);
  if (led) lines.push(led);

  const replay: Dict[] = [];
  for (const raw of msgs.slice(cut, keepFrom)) {
    if (!isDict(raw)) continue;
    let text = msgText(raw).trim();
    if (!text) continue;
    if (text.length > COMPRESS_MSG_CHARS) {
      text = text.slice(0, COMPRESS_MSG_CHARS)
        + `…（后略 ${text.length - COMPRESS_MSG_CHARS} 字）`;
    }
    replay.push({
      role: raw["role"] === "assistant" ? "assistant" : "user",
      content: text,
    });
  }
  if (!replay.length && !lines.length) return false;

  const localLight = hybridOn(cfg) && isLocalUrl(cfg["light_url"])
    && String(cfg["light_model"] ?? "").trim() !== "";
  const rangeTokens = replay.reduce(
    (n, m) => n + estimateTokens(String(m["content"] ?? "")), 0,
  );
  const localMax = intOrFallback(
    cfg[lightChatIsLocal(cfg) ? "local_max_range_tokens" : "hybrid_local_max_range_tokens"],
    12000,
  );
  const allowLocal = rangeTokens <= Math.max(2000, localMax) || lightChatMode(cfg);
  let raw: string | null = null;
  if (localLight && (opts.preferLocal ?? true) && allowLocal) {
    raw = await localCompress({
      apiKey, apiUrl, apiModel, lines, replay, cfg, stop,
    });
    const fallbackRaw = "hybrid_fallback_api" in cfg ? cfg["hybrid_fallback_api"] : true;
    if (raw === null && (lightChatMode(cfg) || !fallbackRaw)) {
      noteCompressResult(sid, false, nowSec);
      return false;
    }
  } else if (localLight && lightChatMode(cfg)) {
    // 主对话就是 light，没有别的模型可回退：宁可这一轮不压
    noteCompressResult(sid, false, nowSec);
    return false;
  }
  if (raw === null) {
    const apiOpts: ApiCompressOptions = {
      apiKey, apiUrl, apiModel, systemPrompt, lines, replay, sumTokens,
      stop, useLight: !localLight, cfg,
    };
    raw = await apiCompress(apiOpts);
  }
  if (!raw) {
    noteCompressResult(sid, false, nowSec);
    return false;
  }
  if (stop?.isSet()) return false;
  const [summary, points] = splitSummary(raw);
  if (!summary) {
    noteCompressResult(sid, false, nowSec);
    return false;
  }
  const origChars = replay.reduce((n, m) => n + String(m["content"] ?? "").length, 0);
  if (origChars && summary.length > origChars) {
    noteCompressResult(sid, false, nowSec);
    return false;
  }
  const ok = applySummary(
    s, summary, keepFrom, points, msgs, cut, opts.stage ?? "auto",
  );
  noteCompressResult(sid, ok, nowSec);
  return ok;
}

/** 撤销压缩：清空摘要与压缩点，让原文重新进入上下文。返回恢复的条数。 */
export function restoreSummary(s: Dict): number {
  if (!s["summary"] && !Math.trunc(Number(s["summary_upto"]) || 0)) return 0;
  return invalidateCompression(s);
}

const SUMMARY_FIELDS = [
  "summary", "summary_upto", "summary_at", "summary_stage", "summary_mem",
];

/** 把摘要字段合并到磁盘上的最新会话（只覆盖摘要相关字段）。 */
export function saveSummary(sid: unknown, s: Dict): Dict | null {
  const key = String(sid ?? "");
  if (!key) return null;
  const up = Math.trunc(Number(s["summary_upto"]) || 0);
  // 压缩期间用户可能编辑 / 删除了「被压缩的那一段」：区间变了就整体作废
  if (up > 0) {
    const data = loadSessions(false);
    const live = findSession(data, key) as unknown as Dict | null;
    if (live && rangeFingerprint((live["messages"] as unknown[]) ?? [], up)
      !== rangeFingerprint((s["messages"] as unknown[]) ?? [], up)) {
      invalidateCompression(s);
      return null;
    }
  }
  const [cur, err] = mutateSession(key, (sess: Session) => {
    const row = sess as unknown as Dict;
    for (const k of SUMMARY_FIELDS) {
      if (k in s) row[k] = s[k];
    }
    const marks = s["compress_marks"];
    if (Array.isArray(marks)) {
      const curMarks = row["compress_marks"];
      if (Array.isArray(curMarks) && curMarks.length) {
        // 压缩期间可能又完成了一次压缩：按 at 去重，别覆盖磁盘上的新标记
        const seen = new Set(
          curMarks.filter(isDict).map((m) => String(m["at"] ?? "")),
        );
        const merged = [...curMarks];
        for (const m of marks) {
          if (isDict(m) && !seen.has(String(m["at"] ?? ""))) {
            merged.push(m);
            seen.add(String(m["at"] ?? ""));
          }
        }
        row["compress_marks"] = merged;
      } else {
        row["compress_marks"] = marks;
      }
    }
    const total = ((row["messages"] as unknown[]) ?? []).length;
    row["summary_upto"] = Math.min(Math.trunc(Number(row["summary_upto"]) || 0), total);
    trimCompressMarks(row);
    row["updated_at"] = Date.now() / 1000;
    return "";
  });
  if (err) return null;
  return (cur as unknown as Dict | null) ?? null;
}

/**
 * 把压缩时产出的「记忆要点」写进本会话记忆。
 * 必须在 saveSummary 之后执行：applyMemoryOps 会重新读盘，早于保存会被旧数据覆盖。
 */
export function flushSummaryMemory(sid: unknown): number {
  const key = String(sid ?? "");
  if (!key) return 0;
  const data = loadSessions(false);
  const s = findSession(data, key) as unknown as Dict | null;
  if (!s) return 0;
  const raw = s["summary_mem"];
  delete s["summary_mem"];
  const points = Array.isArray(raw) ? raw : [];
  if (!points.length) return 0;
  const allow = s["ai_write"] !== false;
  saveSession(s as unknown as Session); // 先落盘去掉暂存字段
  if (!allow) return 0;
  try {
    const mem = isDict(s["memory"]) ? (s["memory"] as Dict) : {};
    const old = ((mem["nodes"] as unknown[]) ?? []).filter(
      (n): n is Dict => isDict(n) && String(n["category"] ?? "") === "历史摘要" && !!n["id"],
    );
    const ops: Dict[] = old.map((n) => ({ scope: "session", op: "delete", id: n["id"] }));
    for (const p of points) {
      ops.push({
        scope: "session", op: "add",
        title: String(p).slice(0, 60), content: String(p), category: "历史摘要",
      });
    }
    const { counts } = applyMemoryOps(key, [], ops);
    return Object.values(counts ?? {}).reduce((n, x) => n + x, 0);
  } catch (e) {
    console.log(`[压缩] 写入会话记忆失败：${(e as Error).message}`);
    return 0;
  }
}

export interface MaybePrecompressOptions {
  systemTokens?: number;
  extraTokens?: number;
  systemPrompt?: string;
  background?: boolean;
  cfg?: Dict;
}

/**
 * 占用达到 `request_budget()` 时压缩：默认后台执行，本轮请求不等待。
 * 返回是否真的起了任务。
 */
export async function maybePrecompress(
  sid: unknown,
  opts: MaybePrecompressOptions = {},
): Promise<boolean> {
  const key = String(sid ?? "");
  if (!key) return false;
  if (!beginCompress(key)) return false;
  const stop = compressStopEvent(key);
  const work = async (): Promise<void> => {
    try {
      const cfg = opts.cfg ?? loadConfig();
      const s = findSession(loadSessions(false), key) as unknown as Dict | null;
      if (!s) return;
      if (compressBlocked(key)) return;
      const budget = requestBudget(cfg);
      if (budget <= 0) return;
      const used = sessionContext(s, "").used
        + Math.trunc(opts.systemTokens ?? 0) + Math.trunc(opts.extraTokens ?? 0);
      if (used < budget) {
        // 渐进折叠：到窗口预算的 80% 先轻压一档，保留更多近期原文
        let cr = pyFloatT(cfg["history_collapse_ratio"] || 0);
        if (!Number.isFinite(cr)) cr = 0.8;
        if (cr <= 0 || used < budget * cr) return;
        let kr = pyFloatT(cfg["history_collapse_keep_ratio"] || 0.32);
        if (!Number.isFinite(kr)) kr = 0.32;
        const last = pyFloatT(s["summary_at"] || 0);
        const lastAt = Number.isFinite(last) ? last : 0;
        if (s["summary_stage"] === "collapse" && lastAt
          && Date.now() / 1000 - lastAt < 600) {
          return;
        }
        const ok = await compressHistory(s, {
          systemPrompt: opts.systemPrompt ?? "",
          stop,
          keepRatio: kr,
          stage: "collapse",
          cfg,
        });
        if (!ok) return;
      } else {
        const ok = await compressHistory(s, {
          systemPrompt: opts.systemPrompt ?? "",
          stop,
          stage: "auto",
          cfg,
        });
        if (!ok) return;
      }
      saveSummary(key, s);
      flushSummaryMemory(key);
    } catch (e) {
      console.log(`[压缩] 后台预压缩失败：${(e as Error).message}`);
    } finally {
      endCompress(key);
    }
  };
  if (opts.background === false) {
    await work();
    return true;
  }
  void work();
  return true;
}

/**
 * 省费模式：历史原文超过「工作集」时后台压到工作集以内。
 * 返回是否真的起了任务。
 */
export async function maybeCompactWorkingSet(
  sid: unknown,
  opts: { systemPrompt?: string; stop?: { isSet(): boolean } | null; background?: boolean; cfg?: Dict } = {},
): Promise<boolean> {
  const key = String(sid ?? "");
  if (!key) return false;
  const cfg = opts.cfg ?? loadConfig();
  if (workingSetTokens(cfg) <= 0) return false;
  if (!beginCompress(key)) return false;
  const stop = opts.stop ?? compressStopEvent(key);
  const work = async (): Promise<void> => {
    try {
      const s = findSession(loadSessions(false), key) as unknown as Dict | null;
      if (!s) return;
      if (compressBlocked(key)) return;
      if (historyTokens(s, cfg) <= workingSetTokens(cfg)) return;
      if (!(await compressHistory(s, { systemPrompt: opts.systemPrompt ?? "", stop, cfg }))) {
        return;
      }
      saveSummary(key, s);
      flushSummaryMemory(key);
    } catch (e) {
      console.log(`[压缩] 工作集压缩失败：${(e as Error).message}`);
    } finally {
      endCompress(key);
    }
  };
  if (opts.background === false) {
    await work();
    return true;
  }
  void work();
  return true;
}
