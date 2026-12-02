/**
 * 工具协议：对齐 app/tool_protocol.py 的稳定错误码 / 恢复指令 / 结果包装。
 *
 * 成功结果保持原文；失败结果补 code + 恢复指令 + 可重发参数。
 */
import { pyDumps } from "../llm/providers.ts";

export const NOT_FOUND = "NOT_FOUND";
export const READ_REQUIRED = "READ_REQUIRED";
export const STALE_VERSION = "STALE_VERSION";
export const AMBIGUOUS = "AMBIGUOUS";
export const INVALID_ARG = "INVALID_ARG";
export const SANDBOX_DENIED = "SANDBOX_DENIED";
export const PERMISSION = "PERMISSION";
export const TIMEOUT = "TIMEOUT";
export const CANCELLED = "CANCELLED";
export const CONFLICT = "CONFLICT";
export const REPEAT = "REPEAT";
export const TOOL_ERROR = "TOOL_ERROR";

type Dict = Record<string, unknown>;

const TEXT_MAP: Array<[string, string]> = [
  ["未找到", NOT_FOUND],
  ["不存在", NOT_FOUND],
  ["沙箱", SANDBOX_DENIED],
  ["未知工具", NOT_FOUND],
  ["缺少", INVALID_ARG],
  ["参数", INVALID_ARG],
  ["多处出现", AMBIGUOUS],
  ["目标已存在", CONFLICT],
  ["拒绝覆盖", CONFLICT],
  ["超时", TIMEOUT],
  ["已停止", CANCELLED],
  ["权限", PERMISSION],
];

const ERR_PREFIXES = [
  "❌", "文件不存在", "源不存在", "目录不存在", "缺少 ",
  "未找到", "old 在多处出现", "目标是目录", "目标已存在",
  "拒绝覆盖", "沙箱拒绝", "工具执行出错", "未知工具",
];
const ZERO_HIT_PREFIXES = ["没有匹配", "未找到匹配", "无匹配", "没有搜索结果"];

const ARG_MAX_CHARS = 120;
const ARGS_MAX_CHARS = 600;

export function isError(text: unknown): boolean {
  const t = String(text ?? "").replace(/^\s+/, "");
  if (ZERO_HIT_PREFIXES.some((p) => t.startsWith(p))) return false;
  return ERR_PREFIXES.some((p) => t.startsWith(p));
}

export function codeOf(text: unknown): string {
  const t = String(text ?? "");
  for (const [key, code] of TEXT_MAP) {
    if (t.includes(key)) return code;
  }
  return TOOL_ERROR;
}

/** Python repr(str) 的近似：单引号优先；同时含单双引号时用单引号并转义。 */
function pyRepr(value: string): string {
  const quote = value.includes("'") && !value.includes('"') ? '"' : "'";
  let out = "";
  for (const ch of value) {
    if (ch === "\\") out += "\\\\";
    else if (ch === quote) out += "\\" + quote;
    else if (ch === "\n") out += "\\n";
    else if (ch === "\r") out += "\\r";
    else if (ch === "\t") out += "\\t";
    else if (ch.codePointAt(0)! < 0x20 || ch.codePointAt(0) === 0x7f) {
      out += "\\x" + ch.codePointAt(0)!.toString(16).padStart(2, "0");
    } else out += ch;
  }
  return quote + out + quote;
}

export function recoveryOf(code: string, name = "", args: Dict = {}): string {
  const p = String(args["path"] ?? args["from"] ?? "");
  if (code === NOT_FOUND) return `先 list_dir 确认路径，再重试 ${name || "工具"}`;
  if (code === READ_REQUIRED) return `先 read_file(path=${pyRepr(p)})，再重试 ${name || "写入"}`;
  if (code === STALE_VERSION) {
    return `文件在读取后已变化：重新 read_file(path=${pyRepr(p)})，确认最新内容后再重试 ${name || "写入"}`;
  }
  if (code === AMBIGUOUS) return "old 有多处匹配：给出更长、唯一的片段，或改用 write_file 整体覆盖";
  if (code === INVALID_ARG) return "检查必填参数与类型后重试";
  if (code === SANDBOX_DENIED) {
    return "改用沙箱内路径；确实要读外部文件时，请用户在界面开启「允许读取沙箱外」";
  }
  if (code === PERMISSION) return "检查文件权限，或关闭占用该文件的程序后重试";
  if (code === TIMEOUT) return "缩小命令范围，或调大 timeout 后重试";
  if (code === CONFLICT) return "换一个目标路径，或先删除 / 移动已有目标";
  if (code === CANCELLED) return "用户已停止：不要再重发，先汇报当前进度";
  return "根据原因修正参数后重试；不要原样重发";
}

function dumpValue(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return pyDumps(value);
  } catch {
    return String(value);
  }
}

function briefArgs(args: Dict | null | undefined, limit = ARGS_MAX_CHARS): string {
  const keep: Dict = {};
  for (const [key, val] of Object.entries(args ?? {})) {
    if (dumpValue(val).length > ARG_MAX_CHARS) continue;
    keep[key] = val;
  }
  if (!Object.keys(keep).length) return "";
  let out = "";
  try {
    out = pyDumps(keep);
  } catch {
    return "";
  }
  return out.length <= limit ? out : "";
}

export function toolError(code: string, message: unknown, name = "", args: Dict = {}): string {
  const rec = recoveryOf(code, name, args);
  const lines = [`❌ 【工具错误】${code}`, "原因：" + String(message ?? ""), "恢复：" + rec];
  const brief = briefArgs(args);
  if (brief) lines.push("重试参数：" + brief);
  return lines.join("\n");
}

/** 失败结果补协议信息；成功原样返回。 */
export function wrapToolResult(text: unknown, name = "", args: Dict = {}): string {
  if (!isError(text)) return String(text ?? "");
  return toolError(codeOf(text), text, name, args);
}
