/**
 * 工具调用解析：对齐 app/agent/dispatch.py 的 normalize_call / parse_calls。
 * 只做「文本协议 → 统一调用结构」的转换，不执行任何工具。
 */
import {
  MAX_CALLS_PER_ROUND,
  firstArg,
  loadsLoose,
  metaNormalize,
  normalizeArgs,
  normalizeToolName,
} from "./registry.ts";

type Dict = Record<string, unknown>;
export interface ToolCall {
  tool: string;
  args: Dict;
  /** 原生 function calling 的调用 id（文本协议没有） */
  id?: string;
}

function isDict(v: unknown): v is Dict {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function stable(v: unknown): string {
  if (Array.isArray(v)) return "[" + v.map(stable).join(", ") + "]";
  if (isDict(v)) {
    const keys = Object.keys(v).sort();
    return "{" + keys.map((k) => JSON.stringify(k) + ": " + stable(v[k])).join(", ") + "}";
  }
  return JSON.stringify(v) ?? "null";
}

/** 把一条调用统一成 {tool, args}；兼容本项目 / OpenAI 风格。 */
export function normalizeCall(item: unknown, defaultTool = ""): ToolCall | null {
  if (!isDict(item)) return null;
  let tool = item["tool"] || item["name"] || defaultTool;
  let args = firstArg(item, ["args", "arguments", "parameters"]);
  const fn = item["function"];
  if (isDict(fn)) {
    tool = fn["name"] || tool;
    args = firstArg(fn, ["args", "arguments", "parameters"]) ?? args;
  }
  if (!tool) return null;
  const argsObj: Dict = isDict(args) ? args : (typeof args === "string" ? (loadsLoose(args) as Dict) : {});
  const safeArgs = isDict(argsObj) ? argsObj : {};

  const meta = metaNormalize(tool, safeArgs);
  if (meta) {
    const [legacy, mapped] = meta;
    return { tool: legacy, args: normalizeArgs(legacy, mapped) };
  }

  let name = String(tool);
  const lowTool = name.trim().toLowerCase();
  if (lowTool === "search") {
    if ("queries" in safeArgs
        || ("query" in safeArgs && !("pattern" in safeArgs) && !("glob" in safeArgs))) {
      name = "web_search";
    } else {
      name = "search_files";
    }
  } else if (["delete", "remove", "rm"].includes(lowTool)) {
    const hasPath = ["path", "file", "filename", "file_path"].some((k) => k in safeArgs);
    if ("id" in safeArgs && !hasPath) name = "calendar.delete";
    else name = "delete_file";
  } else if (["patch", "apply_patch"].includes(lowTool) && "patch" in safeArgs) {
    name = "apply_patch";
  } else if (["multi_edit", "multi"].includes(lowTool) && "edits" in safeArgs) {
    name = "multi_edit";
  } else if (["notebook_edit", "notebook"].includes(lowTool)) {
    name = "notebook_edit";
  }
  name = normalizeToolName(name);
  return { tool: name, args: normalizeArgs(name, args) };
}

function ndjsonObjects(text: unknown): Dict[] {
  const out: Dict[] = [];
  for (const raw of String(text ?? "").split(/\r\n|\r|\n/)) {
    const line = raw.trim().replace(/,$/, "");
    if (!line || line === "[" || line === "]") continue;
    try {
      const obj = JSON.parse(line);
      if (isDict(obj)) out.push(obj);
    } catch {
      continue;
    }
  }
  return out;
}

/** 把控制块内容解析成调用列表（去重、只取前 N 条）。 */
export function parseCalls(blockText: unknown): ToolCall[] {
  let raw = String(blockText ?? "").trim().replace(/^\s*(?:json|tool)\s*/i, "").trim();
  if (raw.startsWith("<")) raw = raw.replace(/^<[^>]*>/, "").trim();
  let data = loadsLoose(raw);
  if (isDict(data)) {
    if (Array.isArray(data["calls"])) data = data["calls"];
    else if (Array.isArray(data["tool_calls"])) data = data["tool_calls"];
    else if (isDict(data["function_call"])) data = [data["function_call"]];
    else if (isDict(data["function"])) data = [data];
    else data = [data];
  } else if (data === null) {
    data = ndjsonObjects(raw);
  }
  if (!Array.isArray(data)) return [];
  const out: ToolCall[] = [];
  const seen = new Set<string>();
  for (const item of data.slice(0, MAX_CALLS_PER_ROUND)) {
    const call = normalizeCall(item);
    if (!call) continue;
    const key = stable(call);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(call);
  }
  return out;
}
