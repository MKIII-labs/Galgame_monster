/**
 * 完整工具结果 trace：会话级 JSONL，供轨迹面板「看完整结果」与事后复盘 / 审计。
 * 逐函数对齐 app/tool_trace.py。
 *
 * 为什么单独存：轨迹事件里的结果会按 trajectory_max_field 截断，
 * 事后无法还原模型当时看到的全文；trace 只追加、不进模型上下文、失败静默。
 */
import { randomBytes } from "node:crypto";
import {
  appendFileSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync,
} from "node:fs";
import { join } from "node:path";
import { DATA_DIR } from "@gm/shared";

type Dict = Record<string, unknown>;

export const TRACE_DIR = join(DATA_DIR, "tool_trace");
const MAX_BYTES = 32 * 1024 * 1024; // 单会话超过 32MB 滚动一份 .1.jsonl

/** 对齐 Python _safe_sid：只保留字母数字与 -_，空值兜底 unknown。 */
function safeSid(sid: unknown): string {
  const s = String(sid ?? "").replace(/[^A-Za-z0-9_-]/g, "");
  return s || "unknown";
}

function pathOf(sid: unknown): string {
  return join(TRACE_DIR, safeSid(sid) + ".jsonl");
}

function oldPath(sid: unknown): string {
  return pathOf(sid) + ".1";
}

/** 追加一条完整结果，返回 trace_id；失败返回空串（不影响主流程）。 */
export function record(
  sid: unknown,
  tool: unknown,
  args: unknown,
  result: unknown,
  ok = true,
  ms = 0,
): string {
  const text = String(result ?? "");
  const tid = randomBytes(8).toString("hex");
  const entry = {
    ts: Date.now() / 1000,
    trace_id: tid,
    tool: String(tool ?? ""),
    args: args && typeof args === "object" && !Array.isArray(args) ? args : {},
    ok: Boolean(ok),
    ms: Math.trunc(Number(ms) || 0),
    result: text,
    result_chars: text.length,
  };
  try {
    mkdirSync(TRACE_DIR, { recursive: true });
    const p = pathOf(sid);
    try {
      if (statSync(p).size >= MAX_BYTES) {
        const old = oldPath(sid);
        try {
          unlinkSync(old);
        } catch {
          /* 上一份可能不存在 */
        }
        renameSync(p, old);
      }
    } catch {
      /* 文件还不存在 */
    }
    appendFileSync(p, JSON.stringify(entry) + "\n", "utf8");
    return tid;
  } catch {
    return "";
  }
}

/** 按 trace_id 取回完整记录（当前文件 + 上一份滚动文件）；找不到返回 null。 */
export function load(sid: unknown, traceId: unknown): Dict | null {
  const tid = String(traceId ?? "");
  if (!tid) return null;
  for (const p of [pathOf(sid), oldPath(sid)]) {
    let text: string;
    try {
      text = readFileSync(p, "utf8");
    } catch {
      continue;
    }
    for (const line of text.split(/\r?\n/)) {
      const raw = line.trim();
      if (!raw) continue;
      try {
        const d = JSON.parse(raw) as unknown;
        if (d && typeof d === "object" && !Array.isArray(d)
          && (d as Dict)["trace_id"] === tid) {
          return d as Dict;
        }
      } catch {
        /* 半行 / 坏行跳过 */
      }
    }
  }
  return null;
}
