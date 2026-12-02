/**
 * 工具调用守卫：对齐 app/agent/base.py 的 repeat_guard / window_hits /
 * failure_signature / failure_streak，以及 tools_exec.py 的 call_signature。
 *
 * 目的：识别「原地打转」与「同一目标连续失败」，避免无限重试同一件事。
 */
type Dict = Record<string, unknown>;

export const REPEAT_LIMIT = 5;
export const LOOP_WINDOW = 24;
export const LOOP_WINDOW_LIMIT = 4;
export const LOOP_WINDOW_LIMIT_CMD = 3;
export const LOOP_EXEMPT = new Set([
  "acceptance", "list_steps", "read_tool_result", "sleep", "ask_user",
  "image_compare", "image_analyze",
]);

const FAIL_KEYS = [
  "path", "target", "command", "argv", "pattern", "query", "url",
  "batch", "token", "id", "cwd",
];

function isDict(v: unknown): v is Dict {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

/** Python json.dumps(v, sort_keys=True, ensure_ascii=False) 的近似。 */
function sortedDumps(v: unknown): string {
  if (Array.isArray(v)) return "[" + v.map(sortedDumps).join(", ") + "]";
  if (isDict(v)) {
    const keys = Object.keys(v).sort();
    return "{" + keys.map((k) => JSON.stringify(k) + ": " + sortedDumps(v[k])).join(", ") + "}";
  }
  if (typeof v === "string") return JSON.stringify(v);
  if (v === null || v === undefined) return "null";
  if (typeof v === "boolean") return v ? "true" : "false";
  if (typeof v === "number") return Number.isFinite(v) ? String(v) : "null";
  return JSON.stringify(v);
}

/** 工具调用的稳定指纹：同名 + 同参数（键排序）。 */
export function callSignature(name: string, args: unknown): string {
  return `${name || ""}|${sortedDumps(isDict(args) ? args : {})}`;
}

export interface RepeatState {
  sig: string;
  n: number;
}

/** 连续相同调用守卫：中间夹一次不同调用就重新计数。 */
export function repeatGuard(state: RepeatState, sig: string, limit = REPEAT_LIMIT): boolean {
  const lim = Number.isFinite(limit) ? Math.trunc(limit) : REPEAT_LIMIT;
  if (lim <= 0) return false;
  if (sig === state.sig) state.n += 1;
  else {
    state.sig = sig;
    state.n = 1;
  }
  return state.n >= lim;
}

export interface LoopState {
  hist: string[];
}

/** 滑动窗口重复：最近 window 次调用里同一指纹出现 >= limit 次。 */
export function windowHits(
  state: LoopState,
  sig: string,
  window = LOOP_WINDOW,
  limit = LOOP_WINDOW_LIMIT,
): boolean {
  const w = Math.max(2, Math.trunc(window || LOOP_WINDOW));
  const lim = Math.max(2, Math.trunc(limit || LOOP_WINDOW_LIMIT));
  state.hist.push(sig);
  if (state.hist.length > w) state.hist = state.hist.slice(-w);
  return state.hist.filter((x) => x === sig).length >= lim;
}

/** 一次成功的写入 = 有进展：清空窗口。 */
export function resetLoopWindow(state: LoopState): void {
  state.hist = [];
}

/** 失败归因指纹：忽略 viewport / timeout / start / limit 这类表面参数。 */
export function failureSignature(name: string, args: unknown, err = ""): string {
  const a = isDict(args) ? args : {};
  const picked: Dict = {};
  for (const k of FAIL_KEYS) if (k in a) picked[k] = a[k];
  const m = /(SANDBOX_DENIED|NOT_FOUND|TIMEOUT|INVALID_ARG|PERMISSION|TOOL_ERROR)/.exec(err);
  return `${name || ""}|${sortedDumps(picked)}|${m ? m[1] : ""}`;
}

export interface FailState {
  key: string;
  n: number;
}

/** 同一目标连续失败的次数。 */
export function failureStreak(state: FailState, key: string, limit = 2): number {
  const lim = Number.isFinite(limit) ? Math.trunc(limit) : 2;
  if (lim <= 0) return 0;
  if (key && key === state.key) state.n += 1;
  else {
    state.key = key;
    state.n = 1;
  }
  return state.n;
}
