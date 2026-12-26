/**
 * 工具调用守卫：失败签名、连续失败计数与调用签名。
 *
 * 目的：识别「同一目标连续失败」，避免无限重试同一件事。
 */
import { isDict, pyDumps } from "@gm/shared/util";
type Dict = Record<string, unknown>;
const FAIL_KEYS = ["path", "target", "command", "argv", "pattern", "query", "url", "batch", "token", "id", "cwd", ];
const sortedDumps = (v: unknown): string => pyDumps(v, { sortKeys: true, nanNull: true });
/** 工具调用的稳定指纹：同名 + 同参数（键排序）。 */
export function callSignature(name: string, args: unknown): string {
  return `${name || ""}|${sortedDumps(isDict(args) ? args : {})}`;
}
/** 失败归因指纹：忽略 viewport / timeout / start / limit 这类表面参数。 */
export function failureSignature(name: string, args: unknown, err = ""): string {
  const a = isDict(args) ? args : {};
  const picked: Dict = {};
  for (const k of FAIL_KEYS) if (k in a) picked[k] = a[k];
  const m = /(SANDBOX_DENIED|NOT_FOUND|TIMEOUT|INVALID_ARG|PERMISSION|TOOL_ERROR)/.exec(err);
  return `${name || ""}|${sortedDumps(picked)}|${m ? m[1] : ""}`;
}
interface FailState {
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
