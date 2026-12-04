/**
 * 工具执行日志：对齐 app/tool_journal.py。
 *
 * 执行前落 intent、执行后落 outcome；重启时「有 intent 没 outcome」= 结果未知，
 * 必须让模型先核实外部状态，不能盲目重试有副作用的操作。
 */
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { SESSIONS_ROOT } from "@gm/shared";

type Dict = Record<string, unknown>;

const SID_RE = /[^A-Za-z0-9_-]/g;

const WRITE_TOOLS = new Set([
  "write_file", "edit_file", "make_dir", "multi_edit", "apply_patch",
  "move_file", "copy_file", "delete_file", "notebook_edit",
  "recover_file", "lsp_rename",
]);
const RUN_TOOLS = new Set(["run_command", "shell"]);
const GIT_WRITE_TOOLS = new Set(["git_commit", "split_commit"]);

function safeSid(sid: unknown): string {
  return String(sid ?? "").trim().replace(SID_RE, "_").slice(0, 80);
}

export function pathOf(sid: unknown, dataDir?: string): string {
  const base = resolve(dataDir ?? SESSIONS_ROOT, safeSid(sid));
  return resolve(base, "tool_journal.jsonl");
}

function append(sid: unknown, obj: Dict, dataDir?: string): void {
  try {
    const p = pathOf(sid, dataDir);
    mkdirSync(dirname(p), { recursive: true });
    appendFileSync(p, JSON.stringify(obj) + "\n", "utf8");
  } catch (e) {
    console.log(`[工具日志] 写入失败（不影响主流程）：${(e as Error).message}`);
  }
}

function pyDumpsSorted(v: unknown): string {
  if (v === null || v === undefined) return "null";
  if (v === true) return "true";
  if (v === false) return "false";
  if (typeof v === "number") return Number.isFinite(v) ? String(v) : "NaN";
  if (typeof v === "string") return JSON.stringify(v);
  if (Array.isArray(v)) return "[" + v.map(pyDumpsSorted).join(", ") + "]";
  if (typeof v === "object") {
    return "{" + Object.keys(v as Dict).sort()
      .map((k) => JSON.stringify(k) + ": " + pyDumpsSorted((v as Dict)[k])).join(", ") + "}";
  }
  return JSON.stringify(v);
}

function argsHash(args: unknown): string {
  let raw: string;
  try {
    raw = pyDumpsSorted(args ?? {});
  } catch {
    raw = String(args);
  }
  return createHash("sha1").update(raw, "utf8").digest("hex").slice(0, 16);
}

/** 这个工具是否可能改变外部状态。读类工具不算。 */
export function sideEffecting(tool: unknown): boolean {
  const t = String(tool ?? "");
  return WRITE_TOOLS.has(t) || RUN_TOOLS.has(t) || GIT_WRITE_TOOLS.has(t);
}

/** 工具执行前调用；返回本次调用的 call_id。 */
export function intent(
  sid: unknown,
  callId: unknown,
  tool: unknown,
  args: unknown = null,
  dataDir?: string,
  decision = "",
  source = "",
): string {
  const cid = String(callId ?? "").trim() || "c_" + String(process.hrtime.bigint());
  const row: Dict = {
    ts: Date.now() / 1000,
    type: "intent",
    call_id: cid,
    tool: String(tool ?? ""),
    args_hash: argsHash(args),
    side_effecting: sideEffecting(tool),
  };
  if (decision) row["decision"] = String(decision);
  if (source) row["source"] = String(source);
  append(sid, row, dataDir);
  return cid;
}

export function outcome(
  sid: unknown,
  callId: unknown,
  ok = true,
  error = "",
  resultChars = 0,
  dataDir?: string,
  decision = "",
  source = "",
): void {
  const row: Dict = {
    ts: Date.now() / 1000,
    type: "outcome",
    call_id: String(callId ?? ""),
    ok: Boolean(ok),
    error: String(error ?? "").slice(0, 500),
    result_chars: Math.trunc(Number(resultChars) || 0),
  };
  if (decision) row["decision"] = String(decision);
  if (source) row["source"] = String(source);
  append(sid, row, dataDir);
}

/** 读回本会话的工具日志；坏行跳过。 */
export function load(sid: unknown, dataDir?: string): Dict[] {
  const p = pathOf(sid, dataDir);
  if (!existsSync(p)) return [];
  const out: Dict[] = [];
  let text = "";
  try {
    text = readFileSync(p, "utf8");
  } catch {
    return out;
  }
  for (const line of text.split(/\r?\n/)) {
    const body = line.trim();
    if (!body) continue;
    try {
      const item = JSON.parse(body);
      if (item && typeof item === "object" && !Array.isArray(item)) out.push(item as Dict);
    } catch {
      continue;
    }
  }
  return out;
}

/** 返回「有 intent、没有 outcome」的调用。 */
export function pending(
  sid: unknown,
  dataDir?: string,
  sideEffectOnly = true,
): Dict[] {
  const intents = new Map<string, Dict>();
  const done = new Set<string>();
  const recovered = new Set<string>();
  for (const item of load(sid, dataDir)) {
    const typ = item["type"];
    const cid = String(item["call_id"] ?? "");
    if (typ === "intent" && cid) intents.set(cid, item);
    else if (typ === "outcome" && cid) done.add(cid);
    else if (typ === "recovered" && cid) recovered.add(cid);
  }
  const out: Dict[] = [];
  for (const [cid, item] of intents) {
    if (done.has(cid) || recovered.has(cid)) continue;
    if (sideEffectOnly && !item["side_effecting"]) continue;
    out.push(item);
  }
  out.sort((a, b) => Number(a["ts"] ?? 0) - Number(b["ts"] ?? 0));
  return out;
}

/**
 * 已把「结果未知」提示交给模型后调用：标记这些调用已核对，
 * 避免进程重启后每一轮都重复告警。返回本次标记的条数。
 */
export function acknowledgePending(
  sid: unknown,
  dataDir?: string,
  reason = "已提示模型核实外部状态",
): number {
  const items = pending(sid, dataDir);
  for (const item of items) {
    const cid = String(item["call_id"] ?? "");
    if (!cid) continue;
    append(sid, {
      ts: Date.now() / 1000,
      type: "recovered",
      call_id: cid,
      reason: String(reason ?? ""),
    }, dataDir);
  }
  return items.length;
}

/** 给模型看的一段恢复提示；没有未知结果时返回空串。 */
export function pendingText(sid: unknown, dataDir?: string): string {
  const items = pending(sid, dataDir);
  if (!items.length) return "";
  const names = items.slice(0, 8).map(
    (it) => `${String(it["tool"] ?? "") || "工具"}（${String(it["call_id"] ?? "?")}）`,
  );
  const more = items.length <= 8 ? "" : `，另有 ${items.length - 8} 个`;
  return "【工具结果未知】上次运行在以下工具执行期间中断，无法确认是否已经生效：\n"
    + names.map((n) => "- " + n).join("\n") + more + "\n"
    + "这些调用可能有副作用。不要直接重试；先读文件 / 查状态 / 看输出，"
    + "确认外部状态后再决定是否重做。";
}
