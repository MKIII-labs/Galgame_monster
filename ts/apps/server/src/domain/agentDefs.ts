/**
 * 子代理定义：对齐 app/agent_defs.py。
 *
 * 定义文件是 data/agents/<id>.md（frontmatter + 提示词），与 SKILL.md 同一套语法；
 * v1 只读团队：只允许只读工具，写入工具需 permission: write。
 * 读取优先级：项目 .trae/agents > 本应用 data/agents > 用户级 ~/.trae-cn/agents > 内置。
 */
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DATA_DIR } from "@gm/shared";
import legacy from "../../../../packages/shared/src/generated/legacy-static.json";
import { parse } from "./skills.ts";

type Dict = Record<string, unknown>;

interface BuiltinSpec {
  name: string;
  description: string;
  tools: string[];
  model: string;
  max_turns: number;
  permission?: string;
  prompt: string;
}

const DEFS = legacy.agent_defs as unknown as {
  builtins: Record<string, BuiltinSpec>;
  aliases: Record<string, string>;
  read_only_tools: string[];
  write_tools: string[];
  default_max_turns: number;
  max_turns_limit: number;
};

export const AGENTS_DIR = join(DATA_DIR, "agents");
export const USER_AGENTS_DIR = join(homedir(), ".trae-cn", "agents");
export const PROJECT_AGENTS_REL = join(".trae", "agents");
const ID_RE = /^[A-Za-z0-9_-]{1,32}$/;

const READ_ONLY_TOOLS = new Set(DEFS.read_only_tools);
export const WRITE_TOOLS = new Set(DEFS.write_tools);
export const ALLOWED_TOOLS = new Set([...READ_ONLY_TOOLS, ...WRITE_TOOLS]);
const BUILTINS = DEFS.builtins;
const ALIASES = DEFS.aliases;
const DEFAULT_MAX_TURNS = DEFS.default_max_turns;
const MAX_TURNS_LIMIT = DEFS.max_turns_limit;

export interface AgentSpec {
  id: string;
  name: string;
  description: string;
  tools: string[];
  effective_tools: string[];
  disallowed_tools: string[];
  mcp_servers: string[];
  model: string;
  max_turns: number;
  permission: string;
  enabled: boolean;
  prompt: string;
  builtin: boolean;
  path: string;
  text?: string;
  error?: string;
}

/** 可直接展示给用户的定义错误。 */
export class AgentDefError extends Error {}

function agentsDir(): string {
  mkdirSync(AGENTS_DIR, { recursive: true });
  return AGENTS_DIR;
}

function agentPath(aid: string): string {
  return join(agentsDir(), aid + ".md");
}

function toolsList(raw: unknown): string[] {
  const text = String(raw ?? "").trim().replace(/^\[/, "").replace(/\]$/, "");
  const out: string[] = [];
  for (const part of text.split(/[\s,，]+/)) {
    const p = part.trim().replace(/^['"]+|['"]+$/g, "");
    if (p && !out.includes(p)) out.push(p);
  }
  return out;
}

/** 逗号分隔的名单（MCP server 名可能含空格，不能按空白切）。 */
function csvList(raw: unknown): string[] {
  const text = String(raw ?? "").trim().replace(/^\[/, "").replace(/\]$/, "");
  const out: string[] = [];
  for (const part of text.split(/[,，]/)) {
    const p = part.trim().replace(/^['"]+|['"]+$/g, "");
    if (p && !out.includes(p)) out.push(p);
  }
  return out;
}

/** frontmatter 解析会把键转小写；camelCase 字段要兼容两种写法。 */
function metaGet(meta: Dict, key: string, fallback: unknown = null): unknown {
  if (key in meta) return meta[key];
  const low = key.toLowerCase();
  return low in meta ? meta[low] : fallback;
}

function render(meta: Dict, prompt: unknown): string {
  const lines = ["---"];
  for (const key of ["name", "description", "tools", "disallowedTools", "model",
    "max_turns", "permission", "mcpServers", "enabled"]) {
    let val = metaGet(meta, key);
    if (Array.isArray(val)) val = val.join(", ");
    if (val === null || val === undefined || val === "") continue;
    lines.push(`${key}: ${String(val)}`);
  }
  lines.push("---", "", String(prompt ?? "").trim());
  return lines.join("\n") + "\n";
}

function normalize(
  aid: string,
  metaIn: Dict,
  body: unknown,
  builtin = false,
  path = "",
): AgentSpec {
  const meta = metaIn && typeof metaIn === "object" ? metaIn : {};
  if (!ID_RE.test(aid)) {
    throw new AgentDefError("id 只能包含字母、数字、下划线和短横线（≤32）");
  }
  const name = String(meta["name"] || aid).trim().slice(0, 40);
  const desc = String(meta["description"] || "").trim().slice(0, 200);
  const tools = toolsList(meta["tools"]);
  if (!tools.length) throw new AgentDefError(`${aid} 缺少 tools`);
  const disallowed = toolsList(metaGet(meta, "disallowedTools"));
  const effective = tools.filter((t) => !disallowed.includes(t));
  if (!effective.length) {
    throw new AgentDefError(`${aid} 的 tools 与 disallowedTools 抵消后为空`);
  }
  const mcpServers = csvList(metaGet(meta, "mcpServers"));
  const permission = String(meta["permission"] || "readonly").trim().toLowerCase();
  if (permission !== "readonly" && permission !== "write") {
    throw new AgentDefError(`permission 只能是 readonly / write：${permission}`);
  }
  const allowed = new Set(READ_ONLY_TOOLS);
  if (permission === "write") for (const t of WRITE_TOOLS) allowed.add(t);
  const bad = tools.filter((t) => !allowed.has(t));
  if (bad.length) {
    throw new AgentDefError(`权限 ${permission} 不允许这些工具：${bad.join("、")}`);
  }
  const turnsRaw = Number.parseInt(String(meta["max_turns"] || DEFAULT_MAX_TURNS), 10);
  let turns = Number.isFinite(turnsRaw) ? turnsRaw : DEFAULT_MAX_TURNS;
  turns = Math.max(1, Math.min(turns, MAX_TURNS_LIMIT));
  const prompt = String(body ?? "").trim();
  if (!prompt) {
    throw new AgentDefError(`${aid} 缺少系统提示词（frontmatter 之后的正文）`);
  }
  const enabled = !["false", "0", "no"]
    .includes(String(meta["enabled"] || "true").trim().toLowerCase());
  return {
    id: aid,
    name,
    description: desc,
    tools,
    effective_tools: effective,
    disallowed_tools: disallowed,
    mcp_servers: mcpServers,
    model: String(meta["model"] || "").trim().slice(0, 80),
    max_turns: turns,
    permission,
    enabled,
    prompt,
    builtin,
    path: path || agentPath(aid),
  };
}

function builtinSpec(aid: string): AgentSpec {
  const spec = BUILTINS[aid];
  const meta: Dict = {
    name: spec.name,
    description: spec.description,
    tools: spec.tools,
    model: spec.model,
    max_turns: spec.max_turns,
    permission: spec.permission || "readonly",
    enabled: "true",
  };
  const obj = normalize(aid, meta, spec.prompt, true);
  obj.text = render(meta, spec.prompt);
  obj.path = "";
  return obj;
}

/** 代理目录，按优先级从高到低：项目 > 本应用 data/agents > 用户级。 */
function scopeDirs(sandbox = ""): string[] {
  const dirs: string[] = [];
  const sb = String(sandbox ?? "").trim();
  if (sb) dirs.push(join(sb, PROJECT_AGENTS_REL));
  dirs.push(AGENTS_DIR, USER_AGENTS_DIR);
  return dirs;
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function isDir(path: string): boolean {
  try {
    return existsSync(path) && statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** 对齐 Python 文本模式的 universal newlines：\r\n / \r → \n。 */
function readText(path: string): string {
  return readFileSync(path, "utf8").replace(/\r\n?/g, "\n");
}

function readAgentFile(path: string, aid: string): AgentSpec {
  let raw: string;
  try {
    raw = readText(path);
  } catch (err) {
    throw new AgentDefError(`读取 ${aid} 失败：${(err as Error).message}`);
  }
  const { meta, body } = parse(raw);
  const obj = normalize(aid, meta, body, false, path);
  obj.text = raw;
  return obj;
}

/** 按 id 取代理；项目 > data/agents > 用户级 > 内置；不存在 / 已停用返回 null。 */
export function getAgent(aidIn: unknown, sandbox = ""): AgentSpec | null {
  const aid = String(aidIn ?? "").trim();
  if (!ID_RE.test(aid)) return null;
  for (const folder of scopeDirs(sandbox)) {
    const path = join(folder, aid + ".md");
    if (!isFile(path)) continue;
    const obj = readAgentFile(path, aid);
    return obj.enabled ? obj : null;
  }
  const alias = ALIASES[aid];
  if (alias) return getAgent(alias, sandbox);
  if (aid in BUILTINS) {
    const obj = builtinSpec(aid);
    return obj.enabled ? obj : null;
  }
  return null;
}

/** 内置 + 项目 / 本应用 / 用户文件；高优先级同名覆盖低优先级。 */
export function listAgents(sandbox = ""): AgentSpec[] {
  const rows = new Map<string, AgentSpec>();
  for (const aid of Object.keys(BUILTINS)) rows.set(aid, builtinSpec(aid));
  for (const folder of scopeDirs(sandbox).reverse()) {
    if (!isDir(folder)) continue;
    let names: string[] = [];
    try {
      names = readdirSync(folder).sort();
    } catch {
      continue;
    }
    for (const fn of names) {
      if (!fn.endsWith(".md")) continue;
      const aid = fn.slice(0, -3);
      if (!ID_RE.test(aid)) continue;
      const path = join(folder, fn);
      try {
        rows.set(aid, readAgentFile(path, aid));
      } catch (err) {
        rows.set(aid, {
          id: aid, name: aid, description: "", tools: [],
          effective_tools: [], disallowed_tools: [], mcp_servers: [],
          model: "", max_turns: DEFAULT_MAX_TURNS, permission: "readonly", enabled: false,
          prompt: "", builtin: false, text: "", path,
          error: (err as Error).message,
        });
      }
    }
  }
  return [...rows.keys()].sort().map((k) => rows.get(k)!);
}

function writeText(path: string, text: string): void {
  // Python 文本模式在 Windows 上把 \n 写成 \r\n，保持一致
  const body = process.platform === "win32" ? text.replace(/\n/g, "\r\n") : text;
  writeFileSync(path, body, "utf8");
}

export function saveAgent(
  aidIn: unknown,
  text: unknown,
  create = false,
  oldIdIn = "",
): AgentSpec {
  const aid = String(aidIn ?? "").trim();
  if (!ID_RE.test(aid)) {
    throw new AgentDefError("id 只能包含字母、数字、下划线和短横线（≤32）");
  }
  const { meta, body } = parse(String(text ?? ""));
  const obj = normalize(aid, meta, body, aid in BUILTINS);
  if (create && (isFile(agentPath(aid)) || aid in BUILTINS)) {
    throw new AgentDefError(`id 已存在：${aid}`);
  }
  const old = String(oldIdIn ?? "").trim();
  if (old && old !== aid && (isFile(agentPath(aid)) || aid in BUILTINS)) {
    throw new AgentDefError(`目标 id 已存在：${aid}`);
  }
  writeText(agentPath(aid), String(text ?? ""));
  if (old && old !== aid && ID_RE.test(old)) {
    const oldPath = agentPath(old);
    if (isFile(oldPath)) rmSync(oldPath, { force: true }); // 改名：删掉旧的自定义文件
  }
  obj.text = String(text ?? "");
  return obj;
}

/** 启用 / 停用；内置代理会落一份用户文件来保存开关。 */
export function setAgentEnabled(aidIn: unknown, enabled: unknown): AgentSpec {
  const aid = String(aidIn ?? "").trim();
  if (!ID_RE.test(aid)) throw new AgentDefError("id 不合法");
  const path = agentPath(aid);
  let meta: Dict;
  let body: string;
  if (isFile(path)) {
    const { meta: m, body: b } = parse(readText(path));
    meta = m;
    body = b;
  } else if (aid in BUILTINS) {
    const { meta: m, body: b } = parse(builtinSpec(aid).text ?? "");
    meta = m;
    body = b;
  } else {
    throw new AgentDefError(`找不到子代理：${aid}`);
  }
  meta["enabled"] = enabled ? "true" : "false";
  const text = render(meta, body);
  const obj = normalize(aid, meta, body, aid in BUILTINS);
  writeText(path, text);
  obj.text = text;
  return obj;
}

/** 删除用户覆盖；内置代理会回退到默认定义。 */
export function deleteAgent(aidIn: unknown): boolean {
  const aid = String(aidIn ?? "").trim();
  if (!ID_RE.test(aid)) return false;
  const path = agentPath(aid);
  if (!isFile(path)) return false;
  rmSync(path, { force: true });
  return true;
}
