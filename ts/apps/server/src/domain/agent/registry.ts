/**
 * 工具注册表（静态部分）：对齐 app/agent/groups.py 的 TOOLS / FILE_TOOLS /
 * TOOL_ALIASES，与 app/tool_meta.py 的 normalize，以及 app/agent/dispatch.py 的
 * normalize_tool_name / normalize_args。
 *
 * 数据由迁移期导出（legacy-static.json.agent），工具清单变化时重新导出即可。
 */
import legacyJson from "../../../../../packages/shared/src/generated/legacy-static.json";
import { getCapability } from "../capabilities.ts";
import { isDict } from "@gm/shared/util";

type Dict = Record<string, unknown>;

interface AgentStatic {
  tools: string[];
  file_tools: string[];
  computer_tools: string[];
  aliases: Record<string, string>;
  cap_namespaces: string[];
  capability_ids: string[];
  meta: Record<
    string,
    { desc: string; actions: Record<string, [string, string[], string | null]>; params: Dict }
  >;
  max_calls_per_round: number;
}

const A = (legacyJson as unknown as { agent: AgentStatic }).agent;

const TOOLS = new Set(A.tools);
const FILE_TOOLS = new Set(A.file_tools);
const COMPUTER_TOOLS = new Set(A.computer_tools);
const ALIASES = A.aliases;
const CAP_NAMESPACES = new Set(A.cap_namespaces);
const CAP_IDS = new Set(A.capability_ids);
const META = A.meta;
/** 插件运行时注册的工具（TS 侧暂为空；插件迁移后再接） */
const PLUGIN_TOOLS = new Set<string>();

export const MAX_CALLS_PER_ROUND = A.max_calls_per_round || 10;

const EXTRA_RAW_TOOLS = new Set([
  "run_command", "render_check", "web_search", "audio_probe", "audio_compare",
  "see_image", "image_compare", "image_analyze", "read_tool_result",
  "find_symbol", "check_code", "set_reminder", "ask_user",
]);

const MCP_LIST = new Set(["mcp_list_servers", "mcp_list_tools", "mcp_list_resources", "mcp_read_resource"]);

/** 把模型写的工具名收敛到注册表里的规范名；认不出就原样返回。 */
export function normalizeToolName(name: unknown): string {
  const raw = String(name ?? "").trim();
  if (!raw) return "";
  const rawLow = raw.toLowerCase();
  if (rawLow.startsWith("mcp__")) return raw;
  if (MCP_LIST.has(rawLow)) return rawLow;
  const low = rawLow.replace(/-/g, "_").replace(/ /g, "_");
  if (low in ALIASES) return ALIASES[low];
  if (FILE_TOOLS.has(raw) || EXTRA_RAW_TOOLS.has(raw) || COMPUTER_TOOLS.has(raw)) return raw;
  if (raw.includes(".") && !raw.startsWith(".")) {
    if (getCapability(raw)) return raw;
    if (getCapability(rawLow)) return rawLow;
    if (CAP_IDS.has(raw)) return raw;
    if (CAP_IDS.has(rawLow)) return rawLow;
    return raw;
  }
  if (getCapability(raw)) return raw;
  if (CAP_IDS.has(raw)) return raw;
  if (CAP_IDS.has(low)) return low;
  const dotted = low.replace(/_/g, ".");
  if (getCapability(dotted)) return dotted;
  if (CAP_IDS.has(dotted)) return dotted;
  if (low.endsWith("_tool")) {
    const cand = low.slice(0, -5);
    if (CAP_IDS.has(cand) || FILE_TOOLS.has(cand)) return cand;
  }
  return raw;
}

/** 兼容常见参数别名与字符串形式的 arguments（OpenAI 风格）。 */
export function normalizeArgs(tool: string, argsIn: unknown): Dict {
  let args: unknown = argsIn;
  if (typeof args === "string") args = loadsLoose(args);
  if (!isDict(args)) return {};
  const out: Dict = {};
  for (const [key, val] of Object.entries(args)) {
    const k0 = String(key);
    const lk = k0.toLowerCase();
    let k = k0;
    if (tool === "skill_asset" && (lk === "path" || lk === "file")) {
      k = "file";
    } else if (["file", "filename", "file_name", "filepath", "file_path"].includes(lk)) {
      k = "path";
    } else if (["dir", "directory", "folder"].includes(lk) && (tool === "list_dir" || tool === "make_dir")) {
      k = "path";
    } else if (["q", "query", "keyword", "keywords"].includes(lk)) {
      if (tool === "web_search") k = "queries";
      else if (tool === "search_files") k = "pattern";
      else k = lk;
    } else if (["old_string", "old_text", "oldtext", "find"].includes(lk)) {
      k = "old";
    } else if (["new_string", "new_text", "newtext"].includes(lk)) {
      k = "new";
    } else if (["src", "source", "from_path"].includes(lk)) {
      k = "from";
    } else if (["dst", "dest", "destination", "to_path", "to"].includes(lk)) {
      k = tool === "skill_asset" ? "dest" : "to";
    } else if (["text", "body", "data"].includes(lk) && tool === "write_file") {
      k = "content";
    } else if (["start_line", "offset"].includes(lk) && tool === "read_file") {
      k = "start";
    }
    out[k] = val;
  }

  if (tool === "web_search") {
    const q = out["queries"];
    if (typeof q === "string") out["queries"] = [q];
    else if (Array.isArray(q)) out["queries"] = q.map((x) => String(x)).filter((x) => x.trim());
  }
  if (tool === "ask_user" && isDict(out["questions"])) out["questions"] = [out["questions"]];
  if (tool === "list_dir" && !out["path"]) out["path"] = ".";
  if (tool === "set_reminder" && !out["text"] && out["content"]) out["text"] = out["content"];

  for (const k of ["start", "limit", "page", "pages", "qty", "count", "remind_before"]) {
    if (!(k in out)) continue;
    const v = out[k];
    if (typeof v === "boolean") out[k] = v ? 1 : 0;
    else if (typeof v === "number" && Number.isFinite(v)) out[k] = Math.trunc(v);
    else if (typeof v === "string" && /^[+-]?\d+$/.test(v.trim())) out[k] = Number.parseInt(v, 10);
  }
  return out;
}

function _terminal(vals: Dict): Dict {
  const out: Dict = { ...vals };
  const op = out["op"];
  out["action"] = op ? op : "run";
  delete out["op"];
  return out;
}

function _note(vals: Dict): Dict {
  const out: Dict = { ...vals };
  const op = out["op"];
  out["action"] = op ? op : "add";
  delete out["op"];
  return out;
}

function _find(vals: Dict): Dict {
  const out: Dict = { ...vals };
  const sym = out["symbol"];
  const val = sym ? sym : out["query"];
  out["name"] = val ?? null;
  delete out["symbol"];
  return out;
}

const MAPPERS: Record<string, (v: Dict) => Dict> = {
  terminal: _terminal,
  note: _note,
  find: _find,
};

/** meta 调用 → [legacy_name, args]；不是 meta / action 不合法时返回 null。 */
export function metaNormalize(name: unknown, args: unknown): [string, Dict] | null {
  const meta = META[String(name ?? "").trim().toLowerCase()];
  if (!meta || !isDict(args)) return null;
  const action = String(args["action"] ?? "").trim().toLowerCase();
  if (!action || !(action in meta.actions)) return null;
  const [legacy, , mapper] = meta.actions[action];
  const out: Dict = {};
  for (const [k, v] of Object.entries(args)) if (k !== "action") out[k] = v;
  const fn = mapper ? MAPPERS[mapper] : undefined;
  return [legacy, fn ? fn(out) : out];
}

/** 这个工具名是不是真的存在（用于判断正文里的裸 JSON 是否算调用）。 */
export function isKnownTool(name: unknown): boolean {
  const raw = String(name ?? "").trim();
  if (!raw) return false;
  if (raw.toLowerCase() in META) return true;
  let n: string;
  try {
    n = normalizeToolName(raw);
  } catch {
    return false;
  }
  if (TOOLS.has(n) || COMPUTER_TOOLS.has(n)) return true;
  if (n.startsWith("mcp__") || PLUGIN_TOOLS.has(n)) return true;
  if (n === "web_search" || n === "set_reminder" || n === "delegate") return true;
  if (n.includes(".")) return CAP_NAMESPACES.has(n.split(".", 1)[0].toLowerCase());
  return CAP_IDS.has(n);
}

/** 对齐 app/mem_tool.py 的 _loads_loose：容忍前后杂质与尾逗号。 */
export function loadsLoose(raw: unknown): unknown {
  const s = String(raw ?? "").trim();
  if (!s) return null;
  try {
    return JSON.parse(s);
  } catch {
    /* fallthrough */
  }
  const i = s.indexOf("{");
  const j = s.lastIndexOf("}");
  if (i >= 0 && j > i) {
    const frag = s.slice(i, j + 1);
    for (const cand of [frag, frag.replace(/,\s*([}\]])/g, "$1")]) {
      try {
        return JSON.parse(cand);
      } catch {
        continue;
      }
    }
  }
  return null;
}

export function firstArg(d: Dict, keys: string[]): unknown {
  for (const k of keys) {
    if (k in d && d[k] !== null && d[k] !== "") return d[k];
  }
  return null;
}

export { TOOLS, FILE_TOOLS, COMPUTER_TOOLS, META };
