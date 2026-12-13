/**
 * 并行探索子代理（可信侦察队）：对齐 app/explore.py。
 *
 * - run / followup：派 1–12 个侦察兵，各自独立上下文，只读工具走 runReadTool；
 * - 结论里的「文件:行号」会重新读取核对；调研场景把来源 URL 与本批搜索结果比对；
 * - 支持可机检的验收条件（cites>=N / sources>=N / cross>=N / answers>=N /
 *   contains:x / not_contains:x / evidence>=0.x）；
 * - 子会话落盘 data/subagents/<batch>.jsonl（整批快照追加一行，恢复时 last-wins）；
 * - 后台批次 startBackground 立即返回批次号，用 status / result / cancel 取用。
 *
 * 已知差异：
 * - agent.native_tool_schemas 的 meta 工具收敛：TS 没有 tool_meta，这里只按旧工具名
 *   过滤 agentToolSchemas()；MCP 工具按角色声明的 mcpServers 过滤并可直接执行。
 * - 并发：受限 worker 池（默认 4，可配 subagent_max_parallel），整批超时后
 *   通过 stop 让在途任务在下一个检查点退出；后台批次状态落盘 jobs.jsonl。
 */
import { randomBytes } from "node:crypto";
import {
  appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync,
} from "node:fs";
import { dirname, join, normalize, resolve, sep } from "node:path";
import { DATA_DIR } from "@gm/shared";
import { getAgent, listAgents } from "./agentDefs.ts";
import type { AgentSpec } from "./agentDefs.ts";
import { agentToolSchemas } from "./agent/schemas.ts";
import { isMcpTool, runMcpTool, runReadTool } from "./agent/runTool.ts";
import * as mcp from "./mcp.ts";
import * as worktree from "./agent/worktree.ts";
import { effectiveThinkMode, loadConfig, providerChain, thinkingPayload } from "./config.ts";
import { estimateMessagesTokens, TOOL_MSG_PREFIX, trimToolResults } from "./context.ts";
import { streamChat } from "./llm/stream.ts";
import { pyRoundTo } from "./tokens.ts";

type Dict = Record<string, unknown>;

export const MAX_QUESTIONS = 12;
export const MAX_DEPTH = 5; // 子代理最多再往下派 5 层（根 depth=0）
export const MAX_TOTAL = 100; // 一棵子代理树最多派几个（0 = 不限）
export const MAX_SUB_ROUNDS = 30; // 兜底轮次；实际取配置 subagent_max_rounds（0 = 不限）
export const SUB_TIMEOUT = 180.0; // 单个侦察兵最长多久
export const CRITIC_TIMEOUT = 180.0; // 反证者同样给足时间
export const TOTAL_TIMEOUT = 360.0; // 一批侦察兵最长多久
// 子代理的容错（对齐主循环）：链路抖动先在同一家重试，换服务商兜底
export const SUB_RETRIES = 1;
export const SUB_RETRY_BACKOFF = 1.0;
export const SUB_MAX_PROVIDERS = 4;
// 链路抖动：同一家重试有意义
const SUB_RETRY_STATES = new Set([
  "idle", "timeout", "network", "eof", "upload", "error",
  "server", "rate_limit", "http", "empty",
]);
// 这家服务商不行：不重试同一家，直接换下一家
const SUB_SWITCH_STATES = new Set(["billing", "auth", "not_found", "bad_request"]);
export const SEARCH_RESULT_CHARS = 9000; // 调研员单次搜索结果的回灌上限
export const FOLLOWUP_TTL = 600; // 子会话内存保留秒数；0 = 关闭
export const MAX_BATCHES = 32;
export const WRITE_MAX = 8; // 一批子代理最多写几次（防审批轰炸）

// 角色中文名：前端不再维护第二份映射，避免自定义/内置角色回退成英文 id。
export const ROLE_LABELS: Record<string, string> = {
  searcher: "外部调研", reader: "精读", finder: "定位", worker: "落地",
  critic: "反证者", researcher: "资料调研员", reviewer: "代码审查员",
  "fidelity-reviewer": "还原复核员", implementer: "实现者",
  planner: "规划师", explorer: "探索者", tester: "测试工程师",
  debugger: "调试员", security: "安全审查员", documenter: "文档编写员",
  explainer: "代码讲解员",
};

export const VERIFY_EVIDENCE = true;

// 子代理允许写的工具：只给「建 / 改」，删除 / 移动仍留给主代理
const SUB_WRITE_TOOLS = ["write_file", "edit_file", "make_dir"];

// 真 fork 的边界声明：父历史只是背景，子代理不要接着回答父对话
const FORK_NOTE = "下面是父会话到此刻为止的真实对话记录。你是从这段对话里分叉出来的侦察兵，"
  + "不是主代理：不要接着回答父对话里的问题，也不要复述这些内容；"
  + "读完最后给你的任务后，只围绕分配给你的问题检索与阅读。";

// 交回主代理前的“交付清单”：只要求内容不漏，不规定标题格式。
const DELIVERY_CHECKLIST = "【交回主代理前自检（不要求固定格式，但不要漏）】\n"
  + "1. 结果：你实际完成了什么 / 得出了什么结论。\n"
  + "2. 证据：每条关键结论的证据（文件:行号、命令输出或 URL）。\n"
  + "3. 未完成 / 未验证：没做的、没跑的、不确定的、假设；没有就写「无」。\n"
  + "4. 产物：改动的文件、生成的路径、批次 / ID。\n"
  + "5. 下一步：主代理应接着做什么（可选）。";

const ROLE_CHECKLIST: Record<string, string> = {
  critic: "结论（支持 / 反驳 / 无法判断）、依据、冲突、修正建议。",
  searcher: "每条结论的来源 URL；来源冲突；未查清项。",
  finder: "入口 / 定义 / 调用链的位置；证据行号；没找到的部分。",
  reader: "关键事实、分支 / 边界；证据行号；没读到的范围。",
  worker: "改了哪些文件、关键改动行、执行过的验证、未验证项。",
  researcher: "每条结论的来源 URL；来源冲突；未查清项。",
  reviewer: "问题清单 + 证据 + 没检查的范围。",
  security: "问题清单 + 证据 + 没检查的范围。",
  planner: "步骤 + 风险 / 假设 + 需要用户拍板的点。",
  implementer: "改了哪些文件、关键改动行、执行过的验证、未验证项。",
  tester: "覆盖了什么、缺什么、建议用例。",
  debugger: "症状、假设、证据、根因、修复、复验方式。",
  documenter: "改了哪些文件 / 段落、未验证项。",
  explainer: "调用关系、数据流、关键设计 + 证据。",
  "fidelity-reviewer": "指标 / 差距 + 证据 + 无法判断的部分。",
};

// 子代理自己在结论里提到这些词，说明可能发现了矛盾 → 自动追加反证者
const CONFLICT_WORDS = ["冲突", "矛盾", "不一致", "对不上", "说法不同", "与…不符", "相反"];

// 原生通道降级时换回文本协议：对齐 app/agent/prompt.py 的 _proto_block(False)
// （未迁移：提示词模块整体未移植，这里内联同一段文本）
const PROTO_BLOCK_TEXT = "需要调用工具时，在回复**末尾**追加一个 ```tool 代码块（用户看不到它，"
  + "不要向用户解释这个格式）：\n```tool\n{\"calls\":[{\"tool\":\"工具名\",\"args\":{...}}]}\n```\n"
  + "后端会执行它并把结果回给你，然后你可以继续调用或给出最终回答。"
  + "**一次可以放多个 calls，按顺序执行**；不需要工具时就不要输出这个块。";

const SKIP_WORDS = new Set([
  "the", "and", "for", "with", "this", "that", "from", "app",
  "src", "def", "class", "import", "return", "true", "false", "none",
]);

const BATCH_ID_RE = /^ex_[0-9a-f]{8}$/;

// ---------------------------------------------------------------- 基础工具

function str(v: unknown): string {
  return v == null ? "" : String(v);
}

function isDict(v: unknown): v is Dict {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function isFile(p: string): boolean {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

/** Python int()：None / 非法字符串 / 非有限数 → fallback。 */
function pyInt(v: unknown, fallback: number): number {
  if (typeof v === "boolean") return v ? 1 : 0;
  if (typeof v === "number") return Number.isFinite(v) ? Math.trunc(v) : fallback;
  if (typeof v === "string" && /^\s*[+-]?\d+\s*$/.test(v)) return Number.parseInt(v, 10);
  return fallback;
}

/** `Number(x) || 0` 的近似：用于 usage 这类「缺失按 0」的数值。 */
function numOr0(v: unknown): number {
  if (typeof v === "number") return Number.isFinite(v) ? Math.trunc(v) : 0;
  if (typeof v === "string" && v.trim() !== "") {
    const n = Number(v);
    return Number.isFinite(n) ? Math.trunc(n) : 0;
  }
  return 0;
}

function clip(text: unknown, n: number): string {
  const t = String(text ?? "").trim();
  if (t.length <= n) return t;
  return t.slice(0, Math.max(0, n - 1)).replace(/\s+$/, "") + "…";
}

function nowSec(): number {
  return performance.now() / 1000;
}

const sleepMs = (ms: number): Promise<void> =>
  new Promise((r) => setTimeout(r, Math.max(0, Math.trunc(ms))));

function msgOf(e: unknown): string {
  if (e instanceof Error) return e.message;
  return String(e ?? "");
}

/** Python json.dumps(v, sort_keys=True, ensure_ascii=False) 的近似。 */
function stableJson(v: unknown): string {
  if (Array.isArray(v)) return "[" + v.map(stableJson).join(", ") + "]";
  if (isDict(v)) {
    return "{" + Object.keys(v).sort()
      .map((k) => JSON.stringify(k) + ": " + stableJson(v[k])).join(", ") + "}";
  }
  if (typeof v === "string") return JSON.stringify(v);
  if (v === null || v === undefined) return "null";
  if (typeof v === "boolean") return v ? "true" : "false";
  if (typeof v === "number") return Number.isFinite(v) ? String(v) : "null";
  return JSON.stringify(v);
}

function safeLoadConfig(): Dict {
  try {
    return loadConfig();
  } catch {
    return {};
  }
}

/** Python `int(cfg.get(key, missing_default) or 0)`：缺失走默认，假值走 0。 */
function cfgInt(cfg: Dict, key: string, missingDefault: number): number {
  const v = Object.prototype.hasOwnProperty.call(cfg, key) ? cfg[key] : missingDefault;
  if (!v) return 0;
  return pyInt(v, 0);
}

function newBatchId(): string {
  return "ex_" + randomBytes(4).toString("hex");
}

// ---------------------------------------------------------------- 角色与提示词

/** 角色显示名：自定义 name 优先，其次是内置中文名，最后才是 id。 */
export function roleLabel(role: unknown, custom?: RoleSpec | null): string {
  const name = String(custom?.name ?? "").trim();
  const r = String(role ?? "");
  if (name && name !== r) return name;
  return ROLE_LABELS[r] ?? (name || r || "子代理");
}

function groupOf(ctx: ExploreCtx | null | undefined): string {
  return String(ctx?.group || "探索小队");
}

/** 按角色给子代理的交付自检清单；不要求固定标题，只要求信息不漏。 */
export function deliveryChecklist(role: unknown): string {
  const r = String(role ?? "").trim();
  const extra = ROLE_CHECKLIST[r] ?? "";
  if (extra) return DELIVERY_CHECKLIST + "\n角色补充：" + extra;
  return DELIVERY_CHECKLIST + "\n角色补充：按你的角色，补上主代理决策需要的信息。";
}

// ---------------------------------------------------------------- 参数收敛

export interface RoleSpec {
  name?: string;
  tools?: string[];
  disallowed_tools?: string[];
  mcp_servers?: string[];
  prompt?: string;
  model?: string;
  allow_write?: boolean;
  max_turns?: number;
}

export interface NormalizedPlan {
  goal: string;
  questions: Dict[];
  verify: boolean;
  allow_write: boolean;
  research: boolean;
  deliverable: string;
  acceptance: string[];
}

/** 兼容 snake_case / camelCase 两种参数名（模型两种都可能写）。 */
function pick(args: Dict, snake: string, camel: string): unknown {
  if (snake in args) return args[snake];
  return args[camel];
}

function strList(v: unknown): string[] {
  if (typeof v === "string") return [v.trim()].filter(Boolean);
  if (!Array.isArray(v)) return [];
  return v.map((x) => String(x ?? "").trim()).filter(Boolean);
}

function acceptanceOf(args: Dict): string[] {
  let acc = args["acceptance"];
  if (typeof acc === "string") acc = [acc];
  return (Array.isArray(acc) ? acc : [])
    .filter((a) => String(a ?? "").trim())
    .slice(0, 4)
    .map((a) => clip(a, 120));
}

/** 把模型给的工具参数收敛成结构；失败返回 [null, 原因]。 */
export function normalizeArgs(
  argsIn: unknown,
  maxQuestions = MAX_QUESTIONS,
): [NormalizedPlan | null, string] {
  const args: Dict = isDict(argsIn) ? argsIn : {};
  const goal = clip(args["goal"] ?? "", 200);
  // 资料调研模式：只上网查外部事实，不写文件（与 allow_write 互斥）
  const research = Boolean(pick(args, "research", "research"));
  const allowWrite = Boolean(pick(args, "allow_write", "allowWrite")) && !research;
  let qs = args["questions"];
  if (isDict(qs)) qs = [qs];
  if (!Array.isArray(qs) || !qs.length) {
    return [null, `缺少 questions：请给出 1–${maxQuestions} 个要查清的问题`];
  }
  const out: Dict[] = [];
  qs.slice(0, maxQuestions).forEach((q, i) => {
    let ask = "";
    let scope: string[] = [];
    let hints: string[] = [];
    if (typeof q === "string") {
      ask = q.trim();
    } else if (isDict(q)) {
      ask = String(q["ask"] ?? q["question"] ?? "").trim();
      scope = strList(q["scope"]);
      hints = strList(q["hint_files"] ?? q["hintFiles"]).map((s) => s.replace(/\\/g, "/"));
    } else {
      return;
    }
    if (!ask) return;
    out.push({
      id: `q${i + 1}`,
      ask: clip(ask, 300),
      scope: scope.slice(0, 4),
      hint_files: hints.slice(0, 6),
      role: research
        ? "searcher"
        : (allowWrite ? "worker" : (i === 0 ? "finder" : "reader")),
    });
  });
  if (!out.length) return [null, "questions 里没有可用的问题文本"];
  return [{
    goal: goal || String(out[0]["ask"]),
    questions: out,
    verify: Boolean(args["verify"]),
    allow_write: allowWrite,
    research,
    deliverable: clip(pick(args, "deliverable", "deliverable") ?? "", 200),
    acceptance: acceptanceOf(args),
  }, ""];
}

/** delegate 专用：{agents:[{agent, task}], goal} -> 和 questions 同构的结构。 */
export function normalizeAgents(
  argsIn: unknown,
  maxAgents = MAX_QUESTIONS,
): [NormalizedPlan | null, string] {
  const args: Dict = isDict(argsIn) ? argsIn : {};
  const raw = args["agents"];
  if (!Array.isArray(raw) || !raw.length) {
    return [null, `缺少 agents：请给出 1–${maxAgents} 个 {agent, task}`];
  }
  const out: Dict[] = [];
  raw.slice(0, maxAgents).forEach((item, i) => {
    if (!isDict(item)) return;
    const aid = String(item["agent"] ?? item["role"] ?? "").trim();
    const task = String(item["task"] ?? item["ask"] ?? "").trim();
    if (!aid || !task) return;
    out.push({
      id: `a${i + 1}`, ask: clip(task, 300), role: aid,
      scope: [], hint_files: [],
    });
  });
  if (!out.length) return [null, "agents 里没有可用的 agent / task"];
  return [{
    goal: clip(args["goal"] ?? out[0]["ask"], 200),
    questions: out,
    verify: Boolean(args["verify"]),
    allow_write: false,
    research: false,
    deliverable: clip(args["deliverable"] ?? "", 200),
    acceptance: acceptanceOf(args),
  }, ""];
}

// ---------------------------------------------------------------- 工具 schema

function schemaName(s: Dict): string {
  const fn = isDict(s["function"]) ? s["function"] : {};
  return String(fn["name"] ?? "");
}

function webSearchSchema(): Dict {
  return {
    type: "function",
    function: {
      name: "web_search",
      description: "联网搜索：1–3 个关键词式检索式。结果里的 [n] 是台账全局编号",
      parameters: {
        type: "object",
        properties: { queries: { type: "array", items: { type: "string" } } },
        required: ["queries"],
        additionalProperties: false,
      },
    },
  };
}

interface BuildSchemaOpts {
  allowed: Iterable<string>;
  disallowed?: Iterable<string>;
  searchReady?: boolean;
  /** 子代理 frontmatter / 角色声明的 MCP server；未声明则不下发任何 MCP 工具。 */
  mcpServers?: string[];
}

/**
 * 按旧工具名过滤原生工具 schema，并按角色声明的 MCP server 追加对应工具。
 *
 * MCP 工具只保留 `mcp__<server>__*` 且 server 在 `mcpServers` 里的条目；
 * 未声明 server 的角色一个 MCP 工具都拿不到（对齐 Python 的 allowed_mcp_servers）。
 */
async function buildAgentSchemas(opts: BuildSchemaOpts): Promise<Dict[]> {
  const allow = new Set(opts.allowed);
  const deny = new Set(opts.disallowed ?? []);
  const out = agentToolSchemas().filter((s) => {
    const n = schemaName(s);
    return allow.has(n) && !deny.has(n);
  });
  if (opts.searchReady) out.push(webSearchSchema());
  const servers = (opts.mcpServers ?? [])
    .map((s) => String(s ?? "").trim()).filter(Boolean);
  if (servers.length) {
    try {
      for (const s of servers) mcp.activate(s);
      const prefixes = servers.map((s) => mcp.serverPrefix(s)).filter(Boolean);
      for (const s of await mcp.toolSchemas()) {
        const n = schemaName(s);
        if (n.startsWith("mcp__") && !prefixes.some((p) => n.startsWith(p))) continue;
        if (deny.has(n)) continue;
        out.push(s);
      }
    } catch {
      /* MCP 不可用时不影响内置工具 */
    }
  }
  return out;
}

/** 子代理可用的工具 schema 并集（对齐 build_schemas）。 */
export async function buildSchemas(
  research = false,
  extraTools: Iterable<string> = [],
  sandbox = "",
): Promise<Dict[]> {
  try {
    const extra = new Set(extraTools);
    const names = new Set<string>();
    for (const spec of listAgents(sandbox)) {
      for (const t of spec.effective_tools ?? []) names.add(t);
    }
    for (const t of extra) names.add(t);
    return await buildAgentSchemas({
      allowed: names,
      searchReady: Boolean(research || extra.has("web_search")),
    });
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------- 预算 / 缓存 / 白板

/** 一批子代理共享的 token 预算；total=0 表示不限。 */
export class Budget {
  total: number;
  used = 0;

  constructor(total: unknown = 0) {
    this.total = Math.max(0, pyInt(total ?? 0, 0));
  }

  spend(n: unknown): void {
    this.used += Math.max(0, pyInt(n ?? 0, 0));
  }

  exhausted(): boolean {
    return Boolean(this.total && this.used >= this.total);
  }
}

/** 同一轮里所有子代理共享的只读结果缓存：同一文件只读一次。 */
export class ReadCache {
  readonly sandbox: string;
  readonly allowOutside: boolean;
  readonly maxEntries: number;
  private items = new Map<string, string>();

  constructor(sandbox: unknown, allowOutside = false, maxEntries: unknown = 24) {
    this.sandbox = String(sandbox ?? "");
    this.allowOutside = Boolean(allowOutside);
    this.maxEntries = Math.max(4, pyInt(maxEntries, 24));
  }

  call(name: string, argsIn: unknown): string {
    const args: Dict = isDict(argsIn) ? argsIn : {};
    const key = name + "|" + stableJson(args);
    const hit = this.items.get(key);
    if (hit !== undefined) return hit;
    // 对齐 Python agent.run_tool：只读工具走 runReadTool（TS 侧已内置 allow_outside）
    const text = runReadTool(this.sandbox, name, args);
    this.items.set(key, text);
    while (this.items.size > this.maxEntries) {
      const first = this.items.keys().next();
      if (first.done) break;
      this.items.delete(first.value);
    }
    return text;
  }
}

const PATH_HIT_SRC = "([A-Za-z0-9_./\\\\-]+\\.(?:py|js|ts|tsx|jsx|json|md|html|css|txt"
  + "|yml|yaml|toml|ini|cfg))(?::\\d+)?";

/** 同一批侦察兵共享的「已定位文件」白板：三个人不重复找同一批文件。 */
export class Blackboard {
  readonly maxFiles: number;
  files = new Map<string, string>();
  version = 0;

  constructor(maxFiles: unknown = 24) {
    this.maxFiles = Math.max(4, pyInt(maxFiles, 24));
  }

  note(name: string, argsIn: unknown, out: unknown): boolean {
    const text = String(out ?? "");
    const args: Dict = isDict(argsIn) ? argsIn : {};
    let changed = false;
    if (name === "read_file") {
      const p = relPathOf(args["path"]);
      if (p && !this.files.has(p)) {
        const first = text.split(/\r\n|\r|\n/).map((x) => x.trim()).find(Boolean) ?? "";
        this.files.set(p, clip(first, 50));
        changed = true;
      }
    } else if (["search_code", "search_files", "find_symbol", "repo_map"].includes(name)) {
      const re = new RegExp(PATH_HIT_SRC, "g");
      const m = text.matchAll(re);
      for (const hit of m) {
        const p = relPathOf(hit[1]);
        if (p && !this.files.has(p)) {
          this.files.set(p, "");
          changed = true;
        }
      }
    } else if (["write_file", "edit_file", "make_dir"].includes(name)) {
      const p = relPathOf(args["path"]);
      if (p) {
        this.files.set(p, "（本批已写入）");
        changed = true;
      }
    }
    if (changed) {
      while (this.files.size > this.maxFiles) {
        const first = this.files.keys().next();
        if (first.done) break;
        this.files.delete(first.value);
      }
      this.version += 1;
    }
    return changed;
  }

  brief(limit = 8): [string, number] {
    const items = [...this.files.entries()].slice(-limit);
    const ver = this.version;
    if (!items.length) return ["", ver];
    return [
      "队友已定位：" + items.map(([p, s]) => p + (s ? `（${s}）` : "")).join("；"),
      ver,
    ];
  }
}

// ---------------------------------------------------------------- 证据核对

/** Python str.lstrip("./")：去掉开头的 . 与 /。 */
function relPathOf(v: unknown): string {
  return String(v ?? "").replace(/\\/g, "/").replace(/^[./]+/, "");
}

/** 对齐 os.path.abspath + normcase 的沙箱边界判断；越界返回 null。 */
function sandboxPath(sandbox: unknown, rel: unknown): string | null {
  const root = resolve(String(sandbox ?? "") || ".");
  const full = resolve(root, String(rel ?? ""));
  const win = process.platform === "win32";
  const rootN = win ? root.toLowerCase() : root;
  const fullN = win ? full.toLowerCase() : full;
  if (fullN !== rootN && !fullN.startsWith(rootN + sep)) return null;
  return full;
}

function readLines(full: string, start: number, end: number): string[] | null {
  let lines: string[];
  try {
    lines = readFileSync(full, "utf8").split(/\r?\n/);
  } catch {
    return null;
  }
  if (lines.length && lines[lines.length - 1] === "") lines.pop();
  if (start < 1 || start > lines.length) return [];
  return lines.slice(Math.max(0, start - 1), Math.min(lines.length, Math.max(start, end)));
}

/** 抽出结论里的「文件:行号」，同一文件同一行只算一次。 */
export function claims(text: unknown): Array<{ path: string; start: number; end: number }> {
  const out: Array<{ path: string; start: number; end: number }> = [];
  const seen = new Set<string>();
  const re = /([A-Za-z0-9_./\\-]+\.([A-Za-z0-9]{1,8})):(\d+)(?:-(\d+))?/g;
  const body = String(text ?? "");
  let m: RegExpExecArray | null = re.exec(body);
  while (m) {
    const p = relPathOf(m[1]);
    const s = Number.parseInt(m[3], 10);
    const e = Number.parseInt(m[4] ?? String(s), 10);
    const key = `${p}:${s}`;
    if (!seen.has(key)) {
      seen.add(key);
      out.push({ path: p, start: s, end: Math.max(s, e) });
      if (out.length >= 12) break;
    }
    m = re.exec(body);
  }
  return out;
}

function sentenceOf(text: unknown, claim: { path: string; start: number }): string {
  const pat = `${claim.path}:${Math.trunc(claim.start)}`;
  for (const ln of String(text ?? "").split(/\r\n|\r|\n/)) {
    if (ln.includes(pat)) return ln;
  }
  return "";
}

/** 重新读取被引用的行，核对引用是否真实存在、标识符是否对得上。 */
export function verifyEvidence(text: unknown, sandbox: unknown): Dict {
  let checked = 0;
  let ok = 0;
  const missing: string[] = [];
  const weak: string[] = [];
  for (const c of claims(text)) {
    checked += 1;
    const full = sandboxPath(sandbox, c.path);
    if (!full || !isFile(full)) {
      missing.push(`${c.path}:${c.start}`);
      continue;
    }
    const rows = readLines(full, c.start, c.end);
    if (!rows || !rows.length) {
      missing.push(`${c.path}:${c.start}`);
      continue;
    }
    const window = rows.join("");
    const sent = sentenceOf(text, c);
    const toks: string[] = [];
    const idre = /`([^`\n]{2,60})`|([A-Za-z_][A-Za-z0-9_]{2,40})/g;
    let m: RegExpExecArray | null = idre.exec(sent);
    while (m) {
      const t = String(m[1] || m[2] || "").trim();
      if (t.length >= 3 && !SKIP_WORDS.has(t.toLowerCase())) toks.push(t);
      m = idre.exec(sent);
    }
    if (toks.length && !toks.some((t) => window.includes(t))) {
      weak.push(`${c.path}:${c.start}`);
      continue;
    }
    ok += 1;
  }
  return {
    checked, ok, missing, weak,
    score: checked ? pyRoundTo(ok / checked, 2) : 1.0,
  };
}

function urlMatches(text: unknown): string[] {
  const re = /https?:\/\/[^\s)<>\]"'，。；]+/g;
  const out: string[] = [];
  const body = String(text ?? "");
  let m: RegExpExecArray | null = re.exec(body);
  while (m) {
    out.push(m[0]);
    m = re.exec(body);
  }
  return out;
}

/** 核对结论里引用的 URL 是否真的来自本批搜索结果（防编造链接）。 */
export function verifySources(text: unknown, urls: Iterable<string> | null | undefined): Dict {
  const known = new Set<string>();
  for (const u of urls ?? []) known.add(String(u ?? "").replace(/\/+$/, ""));
  let checked = 0;
  let ok = 0;
  const missing: string[] = [];
  for (const raw of urlMatches(text)) {
    const u = raw.replace(/[.,;]+$/, "").replace(/\/+$/, "");
    checked += 1;
    let hit = known.has(u);
    if (!hit) {
      for (const k of known) {
        if (!k) continue;
        if (u.startsWith(k) || k.startsWith(u)) {
          hit = true;
          break;
        }
      }
    }
    if (hit) ok += 1;
    else missing.push(u);
  }
  return {
    checked, ok, missing, weak: [],
    score: checked ? pyRoundTo(ok / checked, 2) : 1.0,
  };
}

function domainsOf(text: unknown): Set<string> {
  const out = new Set<string>();
  for (const u of urlMatches(text)) {
    const m = /^https?:\/\/([^/]+)/.exec(u);
    if (m) out.add(m[1].toLowerCase());
  }
  return out;
}

/** 可机检的验收条件；无法识别的规则只提示、不判失败。 */
export function checkAcceptance(acceptance: unknown, results: Dict[]): Dict {
  const texts = results
    .filter((r) => r["ok"] && r["text"])
    .map((r) => String(r["text"]));
  const joined = texts.join("\n");
  const files = new Set<string>();
  for (const r of results) {
    for (const c of claims(r["text"])) files.add(c.path);
  }
  const checks: Dict[] = [];
  for (const rawRule of Array.isArray(acceptance) ? acceptance : []) {
    const rule = String(rawRule ?? "").trim();
    if (!rule) continue;
    const low = rule.toLowerCase();
    let ok = true;
    let detail = "";
    let m = /^cites\s*>=\s*(\d+)$/.exec(low);
    if (m) {
      const need = Number.parseInt(m[1], 10);
      ok = files.size >= need;
      detail = `引用文件 ${files.size}/${need}`;
    } else if ((m = /^sources\s*>=\s*(\d+)$/.exec(low))) {
      const need = Number.parseInt(m[1], 10);
      const urls = new Set<string>();
      for (const t of texts) for (const u of urlMatches(t)) urls.add(u);
      ok = urls.size >= need;
      detail = `引用来源 ${urls.size}/${need}`;
    } else if ((m = /^cross\s*>=\s*(\d+)$/.exec(low))) {
      const need = Number.parseInt(m[1], 10);
      const doms = new Set<string>();
      for (const t of texts) for (const d of domainsOf(t)) doms.add(d);
      ok = doms.size >= need;
      detail = `独立站点 ${doms.size}/${need}`;
    } else if ((m = /^answers\s*>=\s*(\d+)$/.exec(low))) {
      const need = Number.parseInt(m[1], 10);
      ok = texts.length >= need;
      detail = `有结论 ${texts.length}/${need}`;
    } else if (low.startsWith("contains:")) {
      const need = rule.split(":").slice(1).join(":").trim();
      ok = Boolean(need) && joined.includes(need);
      detail = `包含「${need}」`;
    } else if (low.startsWith("not_contains:")) {
      const need = rule.split(":").slice(1).join(":").trim();
      ok = Boolean(need) && !joined.includes(need);
      detail = `不含「${need}」`;
    } else if (low.startsWith("evidence>=")) {
      const raw = Number.parseFloat(low.split(">=").slice(1).join(">="));
      const need = Number.isFinite(raw) ? raw : 0.8;
      const scores: number[] = [];
      for (const r of results) {
        const ev = isDict(r["evidence"]) ? r["evidence"] : {};
        const s = ev["score"];
        if (typeof s === "number" && Number.isFinite(s)) scores.push(s);
      }
      const avg = scores.length
        ? pyRoundTo(scores.reduce((n, s) => n + s, 0) / scores.length, 2)
        : 0.0;
      ok = avg >= need;
      detail = `证据均分 ${avg.toFixed(2)}/${need.toFixed(2)}`;
    } else {
      detail = "无法机检（已忽略）";
    }
    checks.push({ rule, ok, detail });
  }
  return { passed: checks.every((c) => c["ok"]), checks };
}

// ---------------------------------------------------------------- 子会话落盘

function batchDir(): string {
  return join(DATA_DIR, "subagents");
}

function batchPath(batch: string): string | null {
  if (!BATCH_ID_RE.test(batch)) return null;
  return join(batchDir(), batch + ".jsonl");
}

/** 磁盘恢复：取最后一行有效快照（last-wins）。 */
function loadBatch(batch: string): Dict | null {
  const p = batchPath(batch);
  if (!p || !existsSync(p)) return null;
  try {
    const lines = readFileSync(p, "utf8").split(/\r?\n/).filter((x) => x.trim());
    if (!lines.length) return null;
    const rec = JSON.parse(lines[lines.length - 1]) as unknown;
    if (!isDict(rec) || !isDict(rec["items"])) return null;
    return rec;
  } catch {
    return null;
  }
}

/** 整批快照追加一行；恢复时取最后一行（last-wins）。 */
function persist(batch: string, rec: BatchRecord): void {
  const p = batchPath(batch);
  if (!p) return;
  try {
    mkdirSync(batchDir(), { recursive: true });
    const line = JSON.stringify({
      t: rec.t,
      goal: rec.goal || "",
      user_goal: rec.user_goal || "",
      parent_brief: rec.parent_brief || "",
      session: rec.session || "",
      items: rec.items || {},
    });
    appendFileSync(p, line + "\n", "utf8");
  } catch (e) {
    console.log(`[子代理] 子会话落盘失败：${msgOf(e)}`);
  }
}

/** 磁盘上的子会话按 mtime 清理：ttl*4（至少 1 小时）。 */
function gcFiles(ttl: number): void {
  try {
    const d = batchDir();
    const cutoff = Date.now() / 1000 - Math.max(ttl * 4, 3600);
    for (const n of readdirSync(d)) {
      if (!n.endsWith(".jsonl")) continue;
      const p = join(d, n);
      try {
        if (statSync(p).mtimeMs / 1000 < cutoff) unlinkSync(p);
      } catch {
        /* ignore */
      }
    }
  } catch {
    /* 目录不存在等：忽略 */
  }
}

// ---------------------------------------------------------------- 内部类型

export type Emit = (ev: Dict) => void;

/** 对齐 Python stop_event：只需要 is_set()。 */
export interface StopEvent {
  isSet(): boolean;
}

export interface ChatResult {
  visible?: string;
  tool_calls?: Array<{ tool?: string; args?: Dict; id?: string }>;
  reasoning?: string;
  usage?: Dict;
  stream_state?: string;
  error?: string;
  native_fallback?: boolean;
}

export type ChatFn = (
  ctx: ExploreCtx,
  messages: Dict[],
  schemas: Dict[],
  stop: StopEvent | null,
  model?: string,
) => Promise<ChatResult>;

export type WriteToolFn = (
  name: string,
  args: Dict,
) => [boolean, string] | Promise<[boolean, string]>;

export type SearchFn = (
  queries: string[],
) => [boolean, string] | Promise<[boolean, string]>;

interface ChainEntry {
  name: string;
  kind: "openai" | "anthropic" | null;
  key: string;
  url: string;
  model: string;
}

export interface ExploreCtx {
  sandbox?: string;
  apiKey?: string;
  apiUrl?: string;
  model?: string;
  thinkLevel?: string;
  group?: string;
  goal?: string;
  userGoal?: string;
  parentBrief?: string;
  forkPrefix?: Dict[];
  forkTokens?: number;
  sessionId?: string;
  roles?: Record<string, RoleSpec>;
  allowWrite?: boolean;
  allowOutside?: boolean;
  verifyEvidence?: boolean;
  nestedWrite?: boolean;
  maxDepth?: number;
  maxAgents?: number;
  depth?: number;
  maxTotal?: number;
  ttl?: number;
  budget?: number;
  emit?: Emit;
  stop?: StopEvent | null;
  writeTool?: WriteToolFn | null;
  searchFn?: SearchFn | null;
  onResult?: (r: Dict) => void;
  chatFn?: ChatFn;
  webUrls?: Set<string>;
  backgroundMax?: number;
  backgroundTtl?: number;
  maxParallel?: number;
  worktreeIsolation?: string;
  worktreeWriteTool?: ((sandbox: string) => unknown) | null;
  worktreeApply?: ((payload: Dict) => Dict | Promise<Dict>) | null;
  writeMax?: number;
  writeIsolation?: string;
  writeBatch?: string;
  writeCount?: [number];
  writeConflicts?: [number];
  spawnCount?: [number];
  budgetObj?: Budget;
  schemas?: Dict[];
  board?: Blackboard;
  subMaxTokens?: number;
  subMaxRounds?: number;
  deliverable?: string;
  research?: boolean;
  resultBrief?: string;
  worktreeEnabled?: boolean;
  worktreeIsolated?: Dict | null;
  /** 内部：本批服务商链缓存（对齐 Python ctx["_sub_chain"]） */
  _subChain?: ChainEntry[];
}

interface BatchItem {
  role?: string;
  ask?: string;
  messages?: Dict[];
}

interface BatchRecord {
  t: number;
  goal: string;
  user_goal: string;
  parent_brief: string;
  session: string;
  research?: boolean;
  roles?: Record<string, RoleSpec>;
  items: Record<string, BatchItem>;
}

const BATCHES = new Map<string, BatchRecord>();

// ---------------------------------------------------------------- 写冲突护栏

// 对齐 app/write_guard.py：同一批次的写者表 + 跨批次「最近写者」
const WRITE_GUARD_MAX_BATCHES = 64;
const WRITE_RECENT_TTL = 120.0;
interface OwnerRow { owner: string; ts: number; all: string[] }

const WRITE_OWNERS = new Map<string, Map<string, OwnerRow>>();
const WRITE_RECENT = new Map<string, { owner: string; ts: number }>();

function normWritePath(path: unknown): string {
  const p = String(path ?? "").trim().replace(/\\/g, "/");
  if (!p) return "";
  let n = normalize(p).replace(/\\/g, "/");
  if (n.startsWith("./")) n = n.slice(2);
  return n;
}

/** 这次写入会动到哪些路径（只取能确定的目标，目录类不参与冲突）。 */
function writePathsOf(tool: string, argsIn: unknown): string[] {
  const name = String(tool ?? "");
  const args: Dict = isDict(argsIn) ? argsIn : {};
  if (name === "make_dir" || name === "asset_convert" || name === "asset_inline") return [];
  const pairs: string[] = [];
  if (name === "move_file" || name === "copy_file") {
    for (const k of ["from", "to", "src", "dst", "path", "source", "target"]) {
      const v = args[k];
      if (v) pairs.push(String(v));
    }
  } else {
    const v = args["path"] || args["file"];
    if (v) pairs.push(String(v));
  }
  const out: string[] = [];
  for (const p of pairs) {
    const n = normWritePath(p);
    if (n && !out.includes(n)) out.push(n);
  }
  return out;
}

function gcWriteGuard(_now: number): void {
  if (WRITE_OWNERS.size <= WRITE_GUARD_MAX_BATCHES) return;
  const rows = [...WRITE_OWNERS.entries()].map(([k, v]) => {
    let latest = 0;
    for (const r of v.values()) latest = Math.max(latest, r.ts);
    return [k, latest] as const;
  }).sort((a, b) => a[1] - b[1]);
  const drop = Math.max(0, WRITE_OWNERS.size - WRITE_GUARD_MAX_BATCHES);
  for (const [k] of rows.slice(0, drop)) WRITE_OWNERS.delete(k);
}

/** 登记一次写入：[ok, 本批次前一个写者, 最近写者]。 */
function claimWrite(
  batch: string,
  path: string,
  owner: string,
  mode = "serial",
): [boolean, string, string] {
  const m = String(mode || "serial").trim().toLowerCase();
  const rel = normWritePath(path);
  if (m === "off" || !batch || !rel) return [true, "", ""];
  const who = String(owner ?? "");
  const now = Date.now() / 1000;
  gcWriteGuard(now);
  let rows = WRITE_OWNERS.get(batch);
  if (!rows) {
    rows = new Map();
    WRITE_OWNERS.set(batch, rows);
  }
  const prev = rows.get(rel);
  const prevOwner = String(prev?.owner ?? "");
  const recent = WRITE_RECENT.get(rel);
  const recentOwner = recent && now - recent.ts <= WRITE_RECENT_TTL ? recent.owner : "";
  if (m === "strict" && prevOwner && prevOwner !== who) return [false, prevOwner, recentOwner];

  const seen = new Set<string>(prev?.all ?? []);
  seen.add(who);
  rows.set(rel, { owner: who, ts: now, all: [...seen] });
  WRITE_RECENT.set(rel, { owner: who, ts: now });
  return [
    true,
    prevOwner && prevOwner !== who ? prevOwner : "",
    recentOwner && recentOwner !== who ? recentOwner : "",
  ];
}

/** 同一批次里被多个代理写过的路径（用于汇总 write_conflicts）。 */
function writeConflicts(batch: string): Array<[string, string[]]> {
  const rows = WRITE_OWNERS.get(String(batch ?? ""));
  const out: Array<[string, string[]]> = [];
  if (!rows) return out;
  for (const [path, rec] of rows) {
    const owners = [...new Set(rec.all ?? [])].sort();
    if (owners.length > 1) out.push([path, owners]);
  }
  return out.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
}

// ---------------------------------------------------------------- 子会话缓存

function gcBatches(ttl?: number | null): void {
  const t = ttl === undefined || ttl === null ? FOLLOWUP_TTL : Math.max(0, pyInt(ttl, 0));
  const now = Date.now() / 1000;
  if (t <= 0) {
    BATCHES.clear();
    return;
  }
  for (const [k, v] of [...BATCHES.entries()]) {
    if (now - v.t > t) BATCHES.delete(k);
  }
  while (BATCHES.size > MAX_BATCHES) {
    let oldest = "";
    let oldestT = Number.POSITIVE_INFINITY;
    for (const [k, v] of BATCHES) {
      if (v.t < oldestT) {
        oldestT = v.t;
        oldest = k;
      }
    }
    BATCHES.delete(oldest);
  }
  gcFiles(t);
}

/** 从磁盘冷恢复：要求 items 非空（对齐 _load_batch）。 */
function loadBatchRecord(batch: string): BatchRecord | null {
  const rec = loadBatch(batch);
  if (!rec) return null;
  const items = rec["items"];
  if (!isDict(items) || !Object.keys(items).length) return null;
  return {
    t: numOr0(rec["t"]),
    goal: str(rec["goal"]),
    user_goal: str(rec["user_goal"]),
    parent_brief: str(rec["parent_brief"]),
    session: str(rec["session"]),
    items: items as Record<string, BatchItem>,
  };
}

/** 把这一批子会话（含它们读过的工具结果）留下来，供 followup 追问。 */
function rememberBatch(
  batch: string,
  goal: string,
  ctx: ExploreCtx,
  results: Dict[],
  ttl: number,
): void {
  const items: Record<string, BatchItem> = {};
  for (const r of results) {
    const msgs = Array.isArray(r["messages"]) ? (r["messages"] as Dict[]) : [];
    if (msgs.length >= 2) {
      items[String(r["id"] ?? "?")] = {
        role: String(r["role"] ?? "reader"),
        ask: String(r["ask"] ?? ""),
        messages: msgs,
      };
    }
  }
  if (!Object.keys(items).length) return;
  const rec: BatchRecord = {
    t: Date.now() / 1000,
    goal,
    user_goal: String(ctx.userGoal ?? ""),
    parent_brief: String(ctx.parentBrief ?? ""),
    session: String(ctx.sessionId ?? ""),
    research: Boolean(ctx.research),
    roles: ctx.roles ?? {},
    items,
  };
  BATCHES.set(batch, rec);
  persist(batch, rec);
  gcBatches(ttl);
}

// ---------------------------------------------------------------- 任务提示词

function taskPrompt(
  q: Dict,
  goal: unknown,
  userGoal: unknown,
  brief = "",
  parentBrief = "",
  deliverable = "",
): string {
  const parts: string[] = [];
  if (parentBrief) {
    // 轻量 fork：让子代理知道主对话做到哪了；明确「只读参考、不要复述」
    parts.push("父对话最近进展（只读参考，不要复述，也不要据此回答问题）：\n" + parentBrief);
  }
  parts.push(
    "用户的原始请求（仅供参考，不要直接回答它）：" + (str(userGoal) || "（略）"),
    "这一批探索的总目标：" + str(goal),
    "你负责的问题：" + str(q["ask"]),
  );
  const scope = Array.isArray(q["scope"]) ? (q["scope"] as unknown[]) : [];
  if (scope.length) parts.push("优先范围：" + scope.map((s) => str(s)).join("、"));
  const hints = Array.isArray(q["hint_files"]) ? (q["hint_files"] as unknown[]) : [];
  if (hints.length) parts.push("已知线索（优先看这些）：" + hints.map((s) => str(s)).join("、"));
  if (deliverable) parts.push("交付形态：" + deliverable);
  const role = str(q["role"]);
  if (role === "critic") {
    parts.push("下面是其它侦察兵的结论，请核对它们引用的证据：\n" + (brief || "（没有结论）"));
    parts.push("只核对、不重新探索；严格按系统要求的四行格式输出。");
  } else if (role === "worker") {
    parts.push("要求：可以检索与阅读；需要改代码就用 write_file / edit_file，"
      + "每次写入都会经过用户审批；被拒绝就停下说明，不要换写法绕过。"
      + "结论里列出改了哪些文件、关键改动在哪些行。");
  } else if (role === "searcher") {
    parts.push("要求：只用 web_search 联网查外部资料；不要读本地文件、不要写。"
      + "每条结论后面带来源 URL；找不到就写「未查清」并列出还缺什么。");
  } else {
    parts.push("要求：只做检索与阅读；不要写文件、不要执行命令；"
      + "每条结论后面标「文件:行号」；"
      + "查不到就直说，不要猜。");
  }
  return parts.join("\n");
}

/** 给反证者看的结论清单（只保留结论，避免把整段原文再喂一遍）。 */
function resultBrief(results: Dict[]): string {
  const lines: string[] = [];
  for (const r of results) {
    const state = r["ok"] ? "" : `（${str(r["error"]) || "未完成"}）`;
    lines.push(`[${str(r["id"]) || "?"}/${str(r["role"]) || "?"}]${state} ${str(r["text"]) || "（无结论）"}`);
  }
  return clip(lines.join("\n"), 2200);
}

function looksConflicted(results: Dict[]): boolean {
  for (const r of results) {
    const t = str(r["text"]);
    if (CONFLICT_WORDS.some((w) => t.includes(w))) return true;
  }
  return false;
}

function targetOf(_name: string, argsIn: unknown): string {
  const args: Dict = isDict(argsIn) ? argsIn : {};
  for (const k of ["query", "pattern", "path", "name", "target"]) {
    const v = args[k];
    if (v) return clip(v, 60);
  }
  return "";
}

/** 子代理调用失败的统一返回结构（shape 与 streamChat 对齐）。 */
function subResult(state: string, error = ""): ChatResult {
  return {
    visible: "", tool_calls: [], reasoning: "", usage: {},
    stream_state: state, error,
  };
}

// ---------------------------------------------------------------- 子代理模型调用

/** 子代理的尝试顺序：配置里的服务商链，最后兜底当前主服务商。 */
function subChain(ctx: ExploreCtx): ChainEntry[] {
  if (ctx._subChain && ctx._subChain.length) return ctx._subChain;
  let out: ChainEntry[] = [];
  try {
    for (const p of providerChain(loadConfig())) {
      if (p.key && p.url && !out.some((x) => x.key === p.key && x.url === p.url)) {
        out.push({ name: p.name, kind: p.kind, key: p.key, url: p.url, model: p.model });
      }
    }
  } catch {
    out = []; // 配置坏了就只用主服务商
  }
  const key = String(ctx.apiKey ?? "");
  const url = String(ctx.apiUrl ?? "");
  if (key && url && !out.some((x) => x.key === key && x.url === url)) {
    out.push({ name: "main", kind: null, key, url, model: String(ctx.model ?? "") });
  }
  out = out.slice(0, SUB_MAX_PROVIDERS);
  ctx._subChain = out;
  return out;
}

/** 退避等待；期间用户点停止就立刻返回 true。 */
async function subSleep(stop: StopEvent | null | undefined, seconds: number): Promise<boolean> {
  if (!stop) {
    await sleepMs(seconds * 1000);
    return false;
  }
  const deadline = Date.now() + seconds * 1000;
  while (Date.now() < deadline) {
    if (stop.isSet()) return true;
    await sleepMs(Math.min(100, Math.max(0, deadline - Date.now())));
  }
  return stop.isSet();
}

/** 默认用主聊天模型跑子代理；thinking 关掉，省钱也更快。 */
async function defaultChat(
  ctx: ExploreCtx,
  messages: Dict[],
  schemas: Dict[],
  stop: StopEvent | null,
  model = "",
): Promise<ChatResult> {
  const maxTokens = pyInt(ctx.subMaxTokens ?? 0, 0);
  let rr: ChatResult | null = null;
  for (const p of subChain(ctx)) {
    for (let attempt = 0; attempt <= SUB_RETRIES; attempt += 1) {
      if (stop?.isSet()) return rr ?? subResult("stopped");
      try {
        const res = await streamChat(p.key, p.url, model || p.model || ctx.model || "", messages, {
          think: thinkingPayload(effectiveThinkMode(p.url), false, ctx.thinkLevel || "high"),
          shouldStop: stop ? () => stop.isSet() : undefined,
          allowTool: true,
          tools: schemas,
          maxTokens,
          // streamChat 只有 idle/stall 看门狗：子代理显式不限，避免长思考被误杀
          idleTimeout: 0,
          stallTimeout: 0,
          kind: p.kind,
        });
        rr = res as unknown as ChatResult;
      } catch (e) {
        rr = subResult("error", msgOf(e));
      }
      const st = str(rr?.stream_state);
      if (!SUB_RETRY_STATES.has(st) && !SUB_SWITCH_STATES.has(st)) return rr; // 正常完成 / 停止 / 超窗
      if (str(rr?.visible).trim()) return rr; // 已经有正文：重发会重复输出
      const more = attempt < SUB_RETRIES && SUB_RETRY_STATES.has(st);
      console.log(`[子代理] ${p.name} 第${attempt + 1}次失败 state=${st}，${more ? "重试" : "换下一家"}`);
      if (more) {
        if (await subSleep(stop, SUB_RETRY_BACKOFF * 2 ** attempt)) return rr;
        continue;
      }
      break;
    }
  }
  return rr ?? subResult("error", "没有可用的服务商");
}

/** 对齐 app/context.py real_used_tokens：真实 prompt + 之后新增的估算。 */
function realUsedTokens(lastPrompt: unknown, messages: Dict[], since = 0, calib = 1.0): number {
  const base = numOr0(lastPrompt);
  if (base <= 0) return 0;
  const idx = Math.max(0, pyInt(since, 0));
  const added = idx < messages.length ? estimateMessagesTokens(messages.slice(idx)) : 0;
  let k = Number(calib || 1.0);
  if (!Number.isFinite(k)) k = 1.0;
  return base + Math.trunc(added * Math.max(1.0, k));
}

// ---------------------------------------------------------------- 角色配置

/** 对齐 app/agent_defs.py 的 role_spec。 */
function roleSpecOf(spec: AgentSpec): RoleSpec {
  return {
    name: spec.name || spec.id || "",
    tools: [...(spec.effective_tools.length ? spec.effective_tools : spec.tools)],
    disallowed_tools: [...spec.disallowed_tools],
    mcp_servers: [...spec.mcp_servers],
    prompt: spec.prompt || "",
    model: spec.model || "",
    allow_write: spec.permission === "write",
    max_turns: spec.max_turns,
  };
}

/** 这个子代理有没有可能写文件（角色带写工具 + 本批允许写）。 */
function canWrite(q: Dict, ctx: ExploreCtx): boolean {
  const role = str(q["role"]);
  const custom = (ctx.roles ?? {})[role];
  if (custom) {
    const tools = new Set(custom.tools ?? []);
    const allowed = Boolean(ctx.allowWrite) || Boolean(custom.allow_write);
    return allowed && SUB_WRITE_TOOLS.some((t) => tools.has(t));
  }
  let spec: AgentSpec | null = null;
  try {
    spec = getAgent(role, ctx.sandbox ?? "");
  } catch {
    spec = null; // 定义坏了按不可写处理
  }
  const tools = new Set(spec ? roleSpecOf(spec).tools ?? [] : []);
  const allowed = Boolean(ctx.allowWrite);
  return allowed && SUB_WRITE_TOOLS.some((t) => tools.has(t));
}

/**
 * 是否给可写子代理开 worktree：off / auto（≥2 个写者）/ always。
 */
function worktreeEnabled(ctx: ExploreCtx, writers: number): boolean {
  const mode = str(ctx.worktreeIsolation || "off").trim().toLowerCase();
  if (mode !== "auto" && mode !== "always") return false;
  if (mode === "auto" && writers < 2) return false;
  if (!ctx.sandbox) return false;
  return typeof ctx.worktreeWriteTool === "function"
    && typeof ctx.worktreeApply === "function";
}

/** 给一个可写子代理建隔离工作区；失败返回 null（退回共享沙箱）。 */
function openWorktree(q: Dict, ctx: ExploreCtx, emit: Emit, depth: number): Dict | null {
  if (depth > 0 || !canWrite(q, ctx)) return null;
  const build = ctx.worktreeWriteTool;
  if (typeof build !== "function") return null;
  const shared = str(ctx.sandbox);
  const wt = worktree.create(shared, q["id"] || "agent", str(ctx.writeBatch));
  if (!wt.ok) {
    emit({
      type: "subagent_step", id: q["id"], tool: "worktree", group: groupOf(ctx),
      target: `回退到共享沙箱（${wt.error || "不可用"}）`,
    });
    return null;
  }
  let writeTool: unknown;
  try {
    writeTool = build(wt.sandbox);
  } catch (e) {
    worktree.remove(wt);
    emit({
      type: "subagent_step", id: q["id"], tool: "worktree", group: groupOf(ctx),
      target: `回退到共享沙箱（${msgOf(e)}）`,
    });
    return null;
  }
  emit({
    type: "worktree_start", id: q["id"], role: q["role"],
    name: wt.name, base: (wt.base || "").slice(0, 8),
  });
  return { wt, sandbox: wt.sandbox, shared, writeTool };
}

/** 收集改动 → 交给主循环回写（审批 / 撤销）→ 清理工作区。 */
async function finishWorktree(
  q: Dict,
  ctx: ExploreCtx,
  iso: Dict,
  emit: Emit,
  ok: boolean,
): Promise<Dict> {
  const wt = (iso["wt"] ?? null) as worktree.WorktreeState | null;
  const info: Dict = {
    name: wt?.name ?? str(iso["name"]), path: wt ? worktree.display(wt) : "",
    files: [], applied: false, skipped: "", error: "",
    patch_path: wt?.patchPath ?? "",
  };
  try {
    if (!wt || !wt.ok) {
      info["error"] = "隔离工作区不存在";
      return info;
    }
    const files = worktree.changes(wt);
    if (!files.length) {
      info["skipped"] = "隔离工作区里没有改动";
      return info;
    }
    info["files"] = files;
    if (files.some((f) => f.outside)) {
      info["error"] = "改动落在沙箱外，已跳过回写";
      return info;
    }
    const made = worktree.patch(wt);
    if (made.error) {
      info["error"] = made.error;
      return info;
    }
    if (!made.data.length) {
      info["skipped"] = "没有可回写的补丁";
      return info;
    }
    if (!ok) {
      info["skipped"] = "子代理未正常收尾，改动未回写（补丁已保留）";
      return info;
    }
    const fn = ctx.worktreeApply;
    if (typeof fn !== "function") {
      info["skipped"] = "没有配置回写回调";
      return info;
    }
    const res = await fn({
      agent: q["id"], role: q["role"], sandbox: iso["shared"] || "",
      repo: wt.repo, rel: wt.rel, files, patch: made.data,
      patch_path: wt.patchPath, batch: str(ctx.writeBatch),
    });
    if (!isDict(res)) {
      info["error"] = "回写失败：没有回调结果";
    } else if (res["applied"]) {
      info["applied"] = true;
      info["undo"] = res["undo"] ?? "";
      info["skipped"] = res["note"] ?? "";
    } else {
      info["skipped"] = res["reason"] ?? res["error"] ?? "未回写";
      if (res["conflict"]) info["conflict"] = true;
      if (res["error"] && !res["reason"]) info["error"] = res["error"];
    }
  } catch (e) {
    info["error"] = `回写失败：${msgOf(e)}`;
  } finally {
    try {
      worktree.remove(wt);
    } catch {
      /* ignore */
    }
    const rows = Array.isArray(info["files"]) ? (info["files"] as worktree.WorktreeFile[]) : [];
    emit({
      type: "worktree_done", id: q["id"],
      applied: Boolean(info["applied"]),
      files: rows.map((f) => ({
        path: f.path, status: f.status, add: f.add, del: f.del,
      })),
      skipped: str(info["skipped"]), error: str(info["error"]),
    });
  }
  return info;
}

// ---------------------------------------------------------------- 单个侦察兵

async function runOne(
  q: Dict,
  ctx: ExploreCtx,
  cache: ReadCache,
  budget: Budget,
  emit: Emit,
  stop: StopEvent | null,
  seedMessages: Dict[] | null = null,
): Promise<Dict> {
  const t0 = nowSec();
  const role = str(q["role"]);
  const custom = (ctx.roles ?? {})[role];
  let tools: string[] = [];
  let disallowed: string[] = [];
  // 角色 frontmatter.mcpServers：只把这些 server 的 mcp__ 工具下发给它
  let mcpServers: string[] = [];
  let basePrompt = "";
  let agentModel = "";
  let maxRounds: number;

  // 轮次：配置 0 = 不限（用一个极大值让 while 条件永远成立，仍受超时 / 预算约束）
  const cfgRounds = pyInt(ctx.subMaxRounds ?? 0, 0);
  const roundCap = cfgRounds > 0 ? cfgRounds : 10 ** 9;

  if (custom) {
    tools = [...(custom.tools ?? [])];
    disallowed = [...(custom.disallowed_tools ?? [])];
    mcpServers = [...(custom.mcp_servers ?? [])];
    basePrompt = String(custom.prompt ?? "");
    agentModel = String(custom.model ?? "");
    maxRounds = Math.max(1, pyInt(custom.max_turns || roundCap, roundCap));
  } else {
    let spec: AgentSpec | null;
    try {
      spec = getAgent(role, ctx.sandbox ?? "");
    } catch (e) {
      return {
        id: q["id"] ?? role, role, ask: q["ask"] ?? "", ok: false, text: "",
        error: `代理定义读取失败：${msgOf(e)}`, files: [], sources: [],
      };
    }
    if (!spec) {
      return {
        id: q["id"] ?? role, role, ask: q["ask"] ?? "", ok: false, text: "",
        error: `未知或已停用的子代理：${role}`, files: [], sources: [],
      };
    }
    const roleCfg = roleSpecOf(spec);
    tools = [...(roleCfg.tools ?? [])];
    disallowed = [...(roleCfg.disallowed_tools ?? [])];
    mcpServers = [...(roleCfg.mcp_servers ?? [])];
    basePrompt = String(roleCfg.prompt ?? "");
    agentModel = String(roleCfg.model ?? "");
    maxRounds = Math.max(1, pyInt(roleCfg.max_turns || roundCap, roundCap));
  }
  basePrompt += "\n\n【边界】读取可用**绝对路径**指向沙箱外文件；秘密文件、本项目 data/ 与"
    + "禁止目录仍然拒绝，写入仍然只能在沙箱内。";
  basePrompt += "\n\n" + deliveryChecklist(role);

  const depth = Math.max(0, pyInt(ctx.depth ?? 0, 0));
  const maxDepthRaw = ctx.maxDepth !== undefined && ctx.maxDepth !== null ? ctx.maxDepth : MAX_DEPTH;
  const maxDepth = Math.max(0, pyInt(maxDepthRaw, MAX_DEPTH));

  // 每个子代理只拿到自己角色被授权的工具 schema
  let schemas: Dict[];
  try {
    schemas = await buildAgentSchemas({
      allowed: tools,
      disallowed,
      searchReady: tools.includes("web_search"),
      mcpServers,
    });
  } catch {
    schemas = (ctx.schemas ?? []).filter((s) => tools.includes(schemaName(s)));
  }

  const messages: Dict[] = [{ role: "system", content: basePrompt }];
  if (seedMessages) {
    // 追问：沿用子会话的历史（含已读片段），换掉 system 以放宽读权限
    for (const m of seedMessages) if (m["role"] !== "system") messages.push(m);
  } else {
    const fork = ctx.forkPrefix ?? [];
    if (fork.length) {
      // 真 fork：父会话的完整对话前缀 + 边界声明，再接本次任务
      messages.push({ role: "user", content: FORK_NOTE });
      for (const m of fork) messages.push({ ...m });
    }
    messages.push({
      role: "user",
      content: taskPrompt(
        q, ctx.goal ?? "", ctx.userGoal ?? "", ctx.resultBrief ?? "",
        ctx.parentBrief ?? "", ctx.deliverable ?? "",
      ),
    });
  }

  const hardTimeout = role === "critic" ? CRITIC_TIMEOUT : SUB_TIMEOUT;
  emit({
    type: "subagent_start", id: q["id"], role,
    name: roleLabel(role, custom), group: groupOf(ctx),
    ask: q["ask"], depth,
    fork: Boolean(ctx.forkPrefix?.length) || Boolean(seedMessages),
    prefix_tokens: pyInt(ctx.forkTokens ?? 0, 0),
  });

  // worktree 隔离：可写子代理拿一份独立工作区，跑完产补丁交回主沙箱
  let iso: Dict | null = null;
  if (ctx.worktreeEnabled) iso = openWorktree(q, ctx, emit, depth);
  if (iso) {
    ctx = { ...ctx }; // 只改这个子代理的沙箱，不污染同批其他人
    ctx.sandbox = str(iso["sandbox"]);
    ctx.writeTool = iso["writeTool"] as ExploreCtx["writeTool"];
    ctx.worktreeIsolated = iso;
    cache = new ReadCache(ctx.sandbox, Boolean(ctx.allowOutside));
  }

  /** 写入走主循环的审批回调；本批次数用尽直接拒绝（0 = 不限）。 */
  const writeTool = async (name: string, args: Dict): Promise<[boolean, string]> => {
    const raw = ctx.writeMax;
    const cap = raw === undefined || raw === null ? WRITE_MAX : pyInt(raw, WRITE_MAX);
    const counter = ctx.writeCount;
    if (cap > 0 && counter && counter[0] >= cap) {
      return [false, `本批写入已达上限 ${cap} 次`];
    }
    let mode = str(ctx.writeIsolation || "serial").trim().toLowerCase();
    if (ctx.worktreeIsolated) mode = "off"; // 各写各的副本，同文件不构成冲突
    const batch = ctx.writeBatch || "";
    const warn: string[] = [];
    for (const p of writePathsOf(name, args)) {
      const [okw, prevOwner, recentOwner] = claimWrite(batch, p, str(q["id"]), mode);
      if (!okw) {
        return [false, `写冲突：${p} 在本批次里已由 ${prevOwner} 修改。`
          + "严格写隔离拒绝了第二次写入；请改为提出补丁建议，"
          + "或让主代理串行处理这个文件。"];
      }
      const who = prevOwner || recentOwner;
      if (who) warn.push(`${p} 刚由 ${who} 修改`);
    }
    if (warn.length && counter) {
      const conflicts = ctx.writeConflicts;
      if (conflicts) conflicts[0] += warn.length;
    }
    if (counter) counter[0] += 1;
    const fn = ctx.writeTool;
    if (typeof fn !== "function") return [false, "写入未配置"];
    let okw: boolean;
    let out: string;
    try {
      const res = await fn(name, args);
      okw = Boolean(res[0]);
      out = String(res[1] ?? "");
    } catch (e) {
      return [false, `写入失败：${msgOf(e)}`];
    }
    if (warn.length) {
      out = `（并行写提醒：${warn.join("、")}；如果改的是同一处，先重读确认没覆盖对方的改动）\n${out}`;
    }
    return [okw, out];
  };

  let rounds = 0;
  const used: string[] = [];
  let text = "";
  let err = "";
  let toldFallback = false;
  let rr: ChatResult | null = null; // 最近一次调用结果（收尾时用来给出失败原因）
  let tok = 0; // 这个侦察兵自己烧了多少 token
  const board = ctx.board;
  let lastBoard = 0;
  const chatFn = ctx.chatFn ?? defaultChat;

  // 独立上下文：每个侦察兵只看自己的 messages，超预算就折自己的旧结果
  const ctxBudget = cfgInt(safeLoadConfig(), "subagent_context_tokens", 60000);
  let lastPrompt = 0;
  let msgsAtCall = 0;
  let tokRatio = 1.0;

  try {
    while (rounds < maxRounds) {
      if (stop?.isSet()) {
        err = "用户已停止";
        break;
      }
      if (budget.exhausted()) {
        err = "探索预算用完";
        break;
      }
      if (nowSec() - t0 > hardTimeout) {
        err = "超时";
        break;
      }
      rr = agentModel
        ? await chatFn(ctx, messages, schemas, stop, agentModel)
        : await chatFn(ctx, messages, schemas, stop);
      rounds += 1;
      const usage = isDict(rr.usage) ? rr.usage : {};
      budget.spend(usage["total_tokens"]);
      tok += numOr0(usage["total_tokens"]);
      const promptTokens = numOr0(usage["prompt_tokens"]);
      if (promptTokens > 0) {
        // 用真实 prompt_tokens 校准本地估算；记录「发请求时的消息数」
        const estNow = estimateMessagesTokens(messages);
        if (estNow > 0) {
          const ratio = promptTokens / estNow;
          if (ratio >= 0.2 && ratio <= 8) tokRatio = ratio;
        }
        lastPrompt = promptTokens;
        msgsAtCall = messages.length;
      }
      if (rr.native_fallback && !toldFallback) {
        toldFallback = true;
        messages[0]["content"] = String(messages[0]["content"] ?? "") + "\n\n" + PROTO_BLOCK_TEXT;
      }
      const calls = Array.isArray(rr.tool_calls) ? rr.tool_calls : [];
      if (calls.length) {
        if (rr.visible) messages.push({ role: "assistant", content: rr.visible });
        const results: string[] = [];
        for (const call of calls) {
          const name = str(call?.tool).trim();
          const args = isDict(call?.args) ? call.args : {};
          const mcpAllowed = mcpServers.length > 0 && isMcpTool(name)
            && mcpServers.some((sv) => name.startsWith(mcp.serverPrefix(sv)));
          if (!tools.includes(name) && !mcpAllowed) {
            results.push(`【${name}】不在你的可用范围内，请改用：${tools.join("、")}`);
            continue;
          }
          emit({
            type: "subagent_step", id: q["id"], tool: name,
            group: groupOf(ctx), target: targetOf(name, args),
          });
          used.push(name);
          if (name === "explore") {
            // 嵌套侦察：子代理可以再派下级；深度 / 总数 / 预算三重限制
            if (depth >= maxDepth) {
              results.push(`【explore】嵌套深度已到上限（${maxDepth} 层），请直接给出结论。`);
              continue;
            }
            const rawCap = ctx.maxTotal;
            const cap = rawCap === undefined || rawCap === null ? MAX_TOTAL : pyInt(rawCap, MAX_TOTAL);
            const counter = ctx.spawnCount;
            if (cap > 0 && counter && counter[0] >= cap) {
              results.push(`【explore】本批子代理总数已到上限（${cap} 个）。`);
              continue;
            }
            if (counter) counter[0] += 1;
            const subArgs: Dict = { ...args };
            if (!ctx.nestedWrite) subArgs["allow_write"] = false;
            const subCtx: ExploreCtx = {
              ...ctx,
              depth: depth + 1,
              budgetObj: budget,
              allowWrite: Boolean(ctx.nestedWrite),
              emit: (o: Dict) => emit({ ...o, depth: depth + 1 }),
              ttl: 0, // 嵌套批次不缓存，避免磁盘膨胀
            };
            delete subCtx.schemas; // 按子批的 research 重建
            delete subCtx.forkPrefix;
            delete subCtx.forkTokens;
            delete subCtx.board;
            const subRes = await run(subArgs, subCtx);
            if (!subRes["ok"]) {
              results.push(`【explore】${str(subRes["error"]) || "子代理没有结果"}`);
            } else {
              results.push("【explore】\n" + formatResults(subRes));
            }
            continue;
          }
          if (name === "web_search") {
            const fn = ctx.searchFn;
            if (typeof fn !== "function") {
              results.push("【web_search】本批没有联网检索能力；请如实说明未查清，不要编造来源。");
              continue;
            }
            const queries = Array.isArray(args["queries"]) ? args["queries"] as unknown[] : [];
            let okw: boolean;
            let out: string;
            try {
              const res = await fn(queries.map((x) => String(x)));
              okw = Boolean(res[0]);
              out = String(res[1] ?? "");
            } catch (e) {
              okw = false;
              out = `搜索失败：${msgOf(e)}`;
            }
            if (!okw) out = "❌ " + out;
            results.push("【web_search】\n" + out.slice(0, SEARCH_RESULT_CHARS));
            continue;
          }
          if (SUB_WRITE_TOOLS.includes(name)) {
            if (!(ctx.allowWrite || (custom && custom.allow_write))) {
              results.push(`【${name}】本批探索没有开启写入，请只做检索与阅读。`);
              continue;
            }
            const [okw, out] = await writeTool(name, args);
            const body = okw ? out : "❌ " + out;
            board?.note(name, args, body);
            results.push(`【${name}】\n${body}`);
            continue;
          }
          let out: string;
          if (isMcpTool(name)) {
            try {
              out = await runMcpTool(name, args);
            } catch (e) {
              out = `工具执行失败：${msgOf(e)}`;
            }
          } else {
            try {
              out = cache.call(name, args);
            } catch (e) {
              out = `工具执行失败：${msgOf(e)}`;
            }
          }
          board?.note(name, args, out);
          results.push(`【${name}】\n${out}`);
        }
        for (const r of results) {
          messages.push({ role: "user", content: TOOL_MSG_PREFIX + "\n" + r });
        }
        if (board) {
          const [brief, ver] = board.brief();
          if (brief && ver !== lastBoard) {
            lastBoard = ver;
            messages.push({ role: "user", content: "【" + brief + "】" });
          }
        }
        // 独立窗口的压力控制：真实输入 + 本轮新增估算超预算就折自己的旧结果
        if (ctxBudget > 0 && lastPrompt > 0) {
          const realNow = realUsedTokens(lastPrompt, messages, msgsAtCall, tokRatio);
          if (realNow >= ctxBudget) {
            trimToolResults(
              messages,
              Math.max(1000, Math.trunc(ctxBudget / Math.max(1.0, tokRatio))),
              2,
              240,
            );
          }
        }
        continue;
      }
      text = str(rr.visible).trim();
      break;
    }
  } catch (e) {
    err = `子代理失败：${msgOf(e)}`;
  }

  // 证据硬校验：代码场景核对「文件:行号」，调研场景核对来源 URL；对不上就重试一次
  let evidence: Dict | null = null;
  const searcher = role === "searcher" || tools.includes("web_search");
  const verifyOn = searcher || ctx.verifyEvidence !== false;
  if (text && !err && verifyOn) {
    const verify = (t: string): Dict =>
      (searcher
        ? verifySources(t, ctx.webUrls ?? new Set<string>())
        : verifyEvidence(t, ctx.sandbox ?? ""));
    evidence = verify(text);
    let fixed = 0;
    while ((evidence["missing"] as string[]).length && fixed < 1
      && rounds < maxRounds
      && !stop?.isSet()
      && !budget.exhausted()
      && nowSec() - t0 <= hardTimeout) {
      fixed += 1;
      messages.push({ role: "assistant", content: text });
      const missing = (evidence["missing"] as string[]).slice(0, 4).join("、");
      const fixMsg = searcher
        ? `以下来源 URL 不在本批搜索结果里：${missing}\n只引用搜索实际返回过的链接；查不到就写「未查清」。`
        : `以下引用无法对应到实际文件/行号：${missing}\n请重新读取核对后重给结论；`
          + "不要引用不存在的行，也不要把整个文件贴回来。";
      messages.push({ role: "user", content: fixMsg });
      try {
        rr = agentModel
          ? await chatFn(ctx, messages, schemas, stop, agentModel)
          : await chatFn(ctx, messages, schemas, stop);
      } catch (e) {
        err = `证据重试失败：${msgOf(e)}`;
        break;
      }
      rounds += 1;
      const usage = isDict(rr.usage) ? rr.usage : {};
      budget.spend(usage["total_tokens"]);
      tok += numOr0(usage["total_tokens"]);
      const newText = str(rr.visible).trim();
      if (!newText) break;
      text = newText;
      evidence = verify(text);
    }
    if ((evidence["missing"] as string[]).length && !err) {
      const missing = (evidence["missing"] as string[]).slice(0, 3).join("、");
      err = searcher ? `来源无法核对：${missing}` : `引用无法核对：${missing}`;
    }
  }

  const ms = Math.trunc((nowSec() - t0) * 1000);
  text = text.trim();
  if (!text && !err) {
    // 把上游的失败状态带出来，排查时分得清是断流、限流还是用户停止
    const st = str(rr?.stream_state);
    err = st && st !== "done" ? `没有得出结论（上游 ${st}）` : "没有得出结论";
  }
  const ok = Boolean(text) && !err;
  emit({
    type: "subagent_done", id: q["id"], role,
    name: roleLabel(role, custom), group: groupOf(ctx), ok,
    ms, rounds, tools: used.length, chars: text.length, tokens: tok,
    evidence: evidence ? evidence["score"] : undefined,
    missing: evidence ? (evidence["missing"] as string[]).length : 0,
    preview: text.slice(0, 400), error: err,
  });
  const out: Dict = {
    id: q["id"], role, ask: q["ask"], ok, text, error: err, ms, rounds,
    tools: used, evidence, messages,
  };
  // 隔离工作区留到整批跑完再回写（见 settleWorktrees）
  if (ctx.worktreeIsolated) out["_wt"] = ctx.worktreeIsolated;
  return out;
}

/** 整批跑完后逐个回写隔离工作区，再把结果塞回各子代理的记录。 */
async function settleWorktrees(results: Dict[], ctx: ExploreCtx, emit: Emit): Promise<void> {
  for (const r of results) {
    const iso = r["_wt"];
    delete r["_wt"];
    if (!iso) continue;
    r["worktree"] = await finishWorktree(
      { id: r["id"], role: r["role"] },
      ctx,
      isDict(iso) ? iso : {},
      emit,
      Boolean(r["ok"]),
    );
  }
}

function notifyResult(ctx: ExploreCtx, r: Dict): void {
  const cb = ctx.onResult;
  if (typeof cb !== "function") return;
  try {
    cb(r);
  } catch {
    /* 回调失败不影响批次 */
  }
}

/** 并发跑一批侦察兵；seeds 给定时按 id 复用已有子会话。 */
async function runMany(
  questions: Dict[],
  ctx: ExploreCtx,
  cache: ReadCache,
  budget: Budget,
  emit: Emit,
  stop: StopEvent | null,
  seeds: Record<string, Dict[]> | null = null,
): Promise<Dict[]> {
  const t0 = nowSec();
  const results: Dict[] = [];
  // 整批超时后置位：在途任务会在下一次 stop 检查时退出，不再空跑到各自超时
  let expired = false;
  const batchStop: StopEvent | null = stop
    ? { isSet: () => expired || stop.isSet() }
    : { isSet: () => expired };
  if (questions.length === 1) {
    const q = questions[0];
    const r = await runOne(q, ctx, cache, budget, emit, batchStop, (seeds ?? {})[str(q["id"])] ?? null);
    results.push(r);
    notifyResult(ctx, r);
    return results;
  }
  // 受限 worker 池：最多 maxParallel 个同时在跑；每个任务都收敛成 {r} 或 {err}
  const settled: Array<{ r?: Dict; err?: string } | null> = new Array(questions.length).fill(null);
  const maxParallel = Math.max(1, Math.min(
    questions.length, pyInt(ctx.maxParallel ?? 4, 4),
  ));
  let cursor = 0;
  const worker = async (): Promise<void> => {
    while (!batchStop.isSet()) {
      const i = cursor;
      cursor += 1;
      if (i >= questions.length) return;
      const q = questions[i];
      try {
        const r = await runOne(q, ctx, cache, budget, emit, batchStop,
          (seeds ?? {})[str(q["id"])] ?? null);
        if (!settled[i]) settled[i] = { r };
      } catch (e) {
        if (!settled[i]) settled[i] = { err: `失败：${msgOf(e)}` };
      }
    }
  };
  const remain = Math.max(1000, (TOTAL_TIMEOUT - (nowSec() - t0)) * 1000);
  await Promise.race([
    Promise.all(Array.from({ length: maxParallel }, () => worker())),
    sleepMs(remain),
  ]);
  if (settled.some((x) => !x)) expired = true;
  const snap = settled.slice();
  questions.forEach((q, i) => {
    const item = snap[i];
    if (item?.r) {
      results.push(item.r);
      notifyResult(ctx, item.r);
      return;
    }
    const errText = item?.err ?? "批次超时";
    emit({
      type: "subagent_done", id: q["id"], role: q["role"],
      name: roleLabel(q["role"]), group: groupOf(ctx), ok: false,
      ms: Math.trunc((nowSec() - t0) * 1000),
      rounds: 0, tools: 0, chars: 0, error: errText,
    });
    const failed: Dict = {
      id: q["id"], role: q["role"], ask: q["ask"], ok: false, text: "",
      error: errText, ms: 0, rounds: 0, tools: [],
    };
    results.push(failed);
    notifyResult(ctx, failed);
  });
  return results;
}

// ---------------------------------------------------------------- 公开入口

/** 执行一批探索。ctx 需要 sandbox / apiKey / apiUrl / model / emit / stop。 */
export async function run(payload: unknown, ctxIn: ExploreCtx = {}): Promise<Dict> {
  const args: Dict = isDict(payload) ? payload : {};
  let ctx: ExploreCtx = { ...ctxIn };
  // 子代理的预算从配置读一次，随 ctx 传给每个侦察兵（嵌套批次自然继承）
  const lim = safeLoadConfig();
  ctx.subMaxTokens = cfgInt(lim, "subagent_max_tokens", 0);
  ctx.subMaxRounds = cfgInt(lim, "subagent_max_rounds", MAX_SUB_ROUNDS);
  ctx.maxParallel = cfgInt(lim, "subagent_max_parallel", 4);

  const depth = Math.max(0, pyInt(ctx.depth ?? 0, 0));
  const maxDepthRaw = ctx.maxDepth !== undefined && ctx.maxDepth !== null ? ctx.maxDepth : MAX_DEPTH;
  const maxDepth = Math.max(0, pyInt(maxDepthRaw, MAX_DEPTH));
  if (depth > maxDepth) {
    return {
      ok: false, error: `子代理嵌套深度已到上限（${maxDepth} 层）`,
      results: [], goal: "", tokens: 0, ms: 0, batch: "",
    };
  }
  let limit = ctx.maxAgents || MAX_QUESTIONS;
  limit = Math.max(1, Math.min(pyInt(limit, MAX_QUESTIONS), MAX_QUESTIONS));

  const useAgents = Array.isArray(args["agents"]);
  const [norm, err] = useAgents ? normalizeAgents(args, limit) : normalizeArgs(args, limit);
  if (err || !norm) {
    return { ok: false, error: err || "参数不合法", results: [], goal: "", tokens: 0, ms: 0 };
  }

  ctx = { ...ctx };
  ctx.depth = depth;
  ctx.maxDepth = maxDepth;
  if (!ctx.spawnCount) ctx.spawnCount = [0];
  ctx.goal = norm.goal;
  ctx.research = Boolean(norm.research);
  if (ctx.research && typeof ctx.searchFn !== "function") {
    return {
      ok: false, error: "资料调研需要联网搜索，但本轮没有可用的搜索配置",
      results: [], goal: norm.goal, tokens: 0, ms: 0,
    };
  }
  ctx.deliverable = norm.deliverable || "";
  // 直接 run({agents}) 时没经过 delegate：按定义补齐角色配置
  if (useAgents && !ctx.roles) {
    try {
      const roles: Record<string, RoleSpec> = {};
      for (const item of (args["agents"] as unknown[]) ?? []) {
        if (!isDict(item)) continue;
        const aid = String(item["agent"] ?? item["role"] ?? "").trim();
        if (!aid || aid in roles) continue;
        const spec = getAgent(aid, ctx.sandbox ?? "");
        if (spec) roles[aid] = roleSpecOf(spec);
      }
      if (Object.keys(roles).length) ctx.roles = roles;
    } catch {
      /* 定义坏了按未知角色处理 */
    }
  }
  if (!ctx.chatFn) ctx.chatFn = defaultChat;
  const extraTools = new Set<string>();
  for (const spec of Object.values(ctx.roles ?? {})) {
    for (const t of spec?.tools ?? []) extraTools.add(t);
  }
  if (!ctx.schemas) ctx.schemas = await buildSchemas(Boolean(ctx.research), extraTools, ctx.sandbox ?? "");
  if (!ctx.webUrls) ctx.webUrls = new Set();
  if (!ctx.board) ctx.board = new Blackboard();
  if (ctx.verifyEvidence === undefined) ctx.verifyEvidence = VERIFY_EVIDENCE;
  if (!ctx.writeCount) ctx.writeCount = [0];
  // 并行写隔离：同一批次共享一个写者表
  if (!ctx.writeBatch) ctx.writeBatch = randomBytes(6).toString("hex");
  if (!ctx.writeConflicts) ctx.writeConflicts = [0];
  // 写入需要同时满足：模型要求写 + 设置允许 + 主循环提供了审批回调
  ctx.allowWrite = Boolean(norm.allow_write) && ctx.allowWrite !== false
    && typeof ctx.writeTool === "function";

  const emit = ctx.emit ?? (() => {});
  const budget = ctx.budgetObj ?? new Budget(pyInt(ctx.budget, 0));
  const cache = new ReadCache(ctx.sandbox ?? "", Boolean(ctx.allowOutside));
  const questions = norm.questions.slice(0, limit);
  // 写隔离开不开：auto = 本批有 ≥2 个可写子代理时才建 worktree（单写者没冲突）
  ctx.worktreeEnabled = worktreeEnabled(ctx, questions.filter((q) => canWrite(q, ctx)).length);
  const stop = ctx.stop ?? null;

  const t0 = nowSec();
  const results = await runMany(questions, ctx, cache, budget, emit, stop);
  await settleWorktrees(results, ctx, emit);

  // 反证者：主代理明确要求（verify），或侦察兵自己提到矛盾时追加一个
  const verify = Boolean(norm.verify) || looksConflicted(results);
  if (verify && results.some((r) => str(r["text"]).trim())) {
    ctx.resultBrief = resultBrief(results);
    const criticQ: Dict = {
      id: "critic", ask: "核对以上结论与证据", scope: [], hint_files: [], role: "critic",
    };
    results.push(await runOne(criticQ, ctx, cache, budget, emit, stop));
  }

  const acceptance = checkAcceptance(norm.acceptance, results);
  const ms = Math.trunc((nowSec() - t0) * 1000);
  emit({
    type: "subagent_all", n: results.length, ms, group: groupOf(ctx),
    tokens: budget.used, ok: results.filter((r) => r["ok"]).length,
    accept: acceptance["passed"],
  });

  const ttl = Math.max(
    0,
    pyInt(ctx.ttl !== undefined && ctx.ttl !== null ? ctx.ttl : FOLLOWUP_TTL, FOLLOWUP_TTL),
  );
  let batch = "";
  if (ttl > 0) {
    batch = newBatchId();
    rememberBatch(batch, norm.goal, ctx, results, ttl);
    // 子代理全部失败：不给无法追问的批次号
    if (!BATCHES.has(batch)) batch = "";
  }
  return {
    ok: results.some((r) => r["ok"]),
    results,
    goal: norm.goal,
    tokens: budget.used,
    ms,
    batch,
    ttl,
    acceptance,
    writes: (ctx.writeCount ?? [0])[0],
    write_conflicts: writeConflicts(ctx.writeBatch ?? "").length,
    verify: results.some((r) => r["role"] === "critic"),
  };
}

/** 在已缓存的子会话上追问：复用它们读过的上下文，只补问一轮。 */
export async function followup(payload: unknown, ctxIn: ExploreCtx = {}): Promise<Dict> {
  const args: Dict = isDict(payload) ? payload : {};
  const batch = str(args["batch"]).trim();
  const out: Dict = { ok: false, results: [], goal: "", batch, tokens: 0, ms: 0 };
  if (!batch) {
    out["error"] = "缺少 batch：用 explore 结果里给出的批次号";
    return out;
  }
  const ttl = Math.max(
    0,
    pyInt(ctxIn.ttl !== undefined && ctxIn.ttl !== null ? ctxIn.ttl : FOLLOWUP_TTL, FOLLOWUP_TTL),
  );
  if (ttl <= 0) {
    out["error"] = "子会话追问已关闭（agent_explore_ttl=0），请重新 explore";
    return out;
  }
  gcBatches(ttl);
  let rec = BATCHES.get(batch) ?? null;
  if (!rec) {
    rec = loadBatchRecord(batch); // 进程重启后从磁盘冷恢复
    if (rec) BATCHES.set(batch, rec);
  }
  if (!rec) {
    out["error"] = `批次 ${batch} 不存在（子会话文件已被清理），请重新 explore`;
    return out;
  }
  const recd = rec;

  let qs = args["questions"];
  if (isDict(qs)) qs = [qs];
  const items: Array<{ ask: string; target: string }> = [];
  for (const q of (Array.isArray(qs) ? qs : []).slice(0, MAX_QUESTIONS)) {
    let ask = "";
    let target = "";
    if (typeof q === "string") {
      ask = q.trim();
    } else if (isDict(q)) {
      ask = String(q["ask"] ?? q["question"] ?? "").trim();
      target = String(q["id"] ?? q["target"] ?? "").trim();
    } else {
      continue;
    }
    if (ask) items.push({ ask: clip(ask, 300), target });
  }
  if (!items.length) {
    out["error"] = "缺少 questions：请给出要追问的问题";
    return out;
  }

  let ctx: ExploreCtx = { ...ctxIn };
  ctx.goal = recd.goal || "追问";
  if (ctx.userGoal === undefined || ctx.userGoal === null) ctx.userGoal = recd.user_goal || "";
  if (ctx.parentBrief === undefined || ctx.parentBrief === null) {
    ctx.parentBrief = recd.parent_brief || "";
  }
  if (!ctx.roles) ctx.roles = recd.roles ?? {};
  if (!ctx.chatFn) ctx.chatFn = defaultChat;
  const research = Boolean(recd.research);
  ctx.research = research;
  const extra = new Set<string>();
  for (const spec of Object.values(ctx.roles ?? {})) {
    for (const t of spec?.tools ?? []) extra.add(t);
  }
  if (!ctx.schemas) ctx.schemas = await buildSchemas(research, extra, ctx.sandbox ?? "");
  if (!ctx.webUrls) ctx.webUrls = new Set();
  if (ctx.verifyEvidence === undefined) ctx.verifyEvidence = VERIFY_EVIDENCE;
  if (ctx.allowWrite === undefined) ctx.allowWrite = false;

  const emit = ctx.emit ?? (() => {});
  const budget = new Budget(pyInt(ctx.budget, 0));
  const cache = new ReadCache(ctx.sandbox ?? "", Boolean(ctx.allowOutside));
  const stop = ctx.stop ?? null;
  const keys = Object.keys(recd.items);
  if (!keys.length) {
    out["error"] = `批次 ${batch} 不存在（子会话文件已被清理），请重新 explore`;
    return out;
  }

  const seeds: Record<string, Dict[]> = {};
  const questions: Dict[] = [];
  items.forEach((it, i) => {
    const key = it.target in recd.items ? it.target : keys[i % keys.length];
    const item = recd.items[key];
    const qid = `${key}+${i + 1}`;
    let itemRole = String(item.role || "reader");
    let custom: RoleSpec | undefined = (ctx.roles ?? {})[itemRole];
    if (!custom && itemRole !== "searcher") {
      itemRole = "reader";
      custom = undefined;
    }
    const isWeb = itemRole === "searcher"
      || Boolean(custom && (custom.tools ?? []).includes("web_search"));
    const tail = isWeb
      ? "只补充新增信息；仍按「结论 + 来源 URL」输出；查不到就说未查清。"
      : "只补充新增信息；仍按「结论 + 文件:行号」输出；查不到就说查不到。";
    seeds[qid] = [
      ...(item.messages ?? []),
      {
        role: "user",
        content: `追问（沿用你已读过的内容，不要从头重新探索）：${it.ask}\n${tail}`,
      },
    ];
    questions.push({ id: qid, ask: it.ask, scope: [], hint_files: [], role: itemRole });
  });

  const t0 = nowSec();
  const results = await runMany(questions, ctx, cache, budget, emit, stop, seeds);
  const ms = Math.trunc((nowSec() - t0) * 1000);

  // 追问后的子会话继续留在同一批次里，可以接着问（TTL 续期）
  const live = BATCHES.get(batch);
  if (live) {
    live.t = Date.now() / 1000;
    for (const r of results) {
      const base = str(r["id"]).split("+")[0];
      if (r["messages"] && base in live.items) {
        live.items[base] = {
          role: str(r["role"]) || "reader",
          ask: str(r["ask"]),
          messages: r["messages"] as Dict[],
        };
      }
    }
    persist(batch, live);
  }
  emit({
    type: "subagent_all", n: results.length, ms,
    group: str(ctx.group) || "追问",
    tokens: budget.used, ok: results.filter((r) => r["ok"]).length,
  });
  return {
    ok: results.some((r) => r["ok"]),
    results,
    goal: recd.goal || "",
    tokens: budget.used,
    ms,
    batch,
    ttl,
  };
}

/** 追问结果压成给主模型看的一段文本。 */
export function formatFollowup(res: unknown): string {
  const r: Dict = isDict(res) ? res : {};
  const results = Array.isArray(r["results"]) ? (r["results"] as Dict[]) : [];
  if (!results.length) return `【追问】${str(r["error"]) || "没有结果"}`;
  const lines: string[] = [
    `【子代理追问】${str(r["batch"])}（${results.length} 条 · ${numOr0(r["tokens"])} token · `
    + `${(numOr0(r["ms"]) / 1000).toFixed(1)}s）`,
  ];
  for (const x of results) {
    const state = x["ok"] ? "" : `（${str(x["error"]) || "未完成"}）`;
    lines.push(`[${str(x["id"]) || "?"}]${state} ${str(x["text"]) || "（无结论）"}`);
  }
  return lines.join("\n");
}

// ---------------------------------------------------------------- 结果汇总

function roleLine(r: Dict): string {
  const state = r["ok"] ? "" : `（${str(r["error"]) || "未完成"}）`;
  let tag = "";
  const ev = isDict(r["evidence"]) ? r["evidence"] : {};
  if (ev["checked"]) {
    tag = `（证据 ${Number(ev["ok"]) || 0}/${Number(ev["checked"]) || 0}`;
    if (ev["weak"]) tag += `，${(ev["weak"] as unknown[]).length} 条待核对`;
    tag += "）";
  }
  const wt = isDict(r["worktree"]) ? r["worktree"] : {};
  if (Object.keys(wt).length) {
    const files = Array.isArray(wt["files"]) ? wt["files"] as unknown[] : [];
    if (wt["applied"]) {
      tag += `（隔离工作区：${files.length} 个文件已回写`;
      tag += wt["undo"] ? "，可撤销）" : "）";
    } else if (files.length) {
      tag += `（隔离工作区：${files.length} 个文件未回写：${str(wt["skipped"]) || str(wt["error"]) || "已跳过"}）`;
    } else {
      tag += `（隔离工作区：${str(wt["error"]) || str(wt["skipped"]) || "无改动"}）`;
    }
  }
  return `[${str(r["id"]) || "?"}/${str(r["role"]) || "?"}]${state} ${str(r["text"]) || "（无结论）"}${tag}`;
}

/** 拼成给主模型看的一段文本（不截断）。 */
export function formatResults(res: Dict): string {
  const results = Array.isArray(res["results"]) ? res["results"] as Dict[] : [];
  if (!results.length) return `【探索】${str(res["error"]) || "没有结果"}`;
  const critic = results.find((r) => r["role"] === "critic");
  let warn = "";
  if (critic) {
    const ct = str(critic["text"]);
    if (ct.includes("反驳") || ct.includes("无法判断")
      || (ct.includes("冲突：") && !ct.includes("冲突：无"))) {
      warn = "⚠ 复核发现反驳或冲突，先看 [critic] 再行动。\n";
    }
  }
  const lines: string[] = [
    warn + `【探索小队】${str(res["goal"])}（${results.length} 个子代理 · `
    + `${Number(res["tokens"]) || 0} token · ${((Number(res["ms"]) || 0) / 1000).toFixed(1)}s`
    + (res["writes"] ? ` · 写入 ${Number(res["writes"])} 次` : "")
    + (res["write_conflicts"] ? ` · 写冲突 ${Number(res["write_conflicts"])} 处` : "")
    + "）",
  ];
  for (const r of results) lines.push(roleLine(r));
  const acc = isDict(res["acceptance"]) ? res["acceptance"] : {};
  const checks = Array.isArray(acc["checks"]) ? acc["checks"] as Dict[] : [];
  if (checks.length) {
    if (acc["passed"]) {
      lines.push(`验收：通过（${checks.map((c) => `${str(c["rule"])} ${str(c["detail"])}`).join("；")}）`);
    } else {
      lines.push("⚠ 验收未过：" + checks
        .filter((c) => !c["ok"])
        .map((c) => `${str(c["rule"])} ✗ ${str(c["detail"])}`).join("；"));
    }
  }
  if (res["batch"]) {
    lines.push(`（批次 ${str(res["batch"])}｜${Number(res["ttl"]) || 0} 秒内可用 explore_followup 直接追问细节，别重新探索）`);
  }
  if (results.some((r) => isDict(r["evidence"]) && r["evidence"]["checked"])) {
    lines.push("提示：带证据的结论已核对来源；需要展开某个文件时再用 read_file 精读。");
  } else {
    lines.push("提示：本轮没有可核对的引用证据；需要展开某个文件时再用 read_file 精读。");
  }
  return lines.join("\n");
}

// ============================================================
// 后台批次：启动后立即返回，status / result / cancel 取用
// ============================================================

interface Job {
  batch: string;
  status: string;
  started: number;
  finished: number;
  result: Dict | null;
  error: string;
  /** 取消标记（等价 Python threading.Event） */
  cancel: boolean;
  done: number;
  total: number;
  partial: Dict[];
}

const JOBS = new Map<string, Job>();
const JOBS_FILE = join(DATA_DIR, "subagents", "jobs.jsonl");
let JOBS_LOADED = false;

/** 后台批次状态追加落盘（一行一个快照，读取时 last-wins）。 */
function persistJob(rec: Job): void {
  try {
    mkdirSync(dirname(JOBS_FILE), { recursive: true });
    appendFileSync(JOBS_FILE, JSON.stringify({
      batch: rec.batch, status: rec.status, started: rec.started,
      finished: rec.finished, done: rec.done, total: rec.total,
      partial: rec.partial, error: rec.error,
    }) + "\n", "utf8");
  } catch {
    /* 落盘失败不能影响任务本身 */
  }
}

/** 启动时把上次残留的 running 批次标成 interrupted，避免永远显示在跑。 */
function loadPersistedJobs(): void {
  if (JOBS_LOADED) return;
  JOBS_LOADED = true;
  try {
    if (!existsSync(JOBS_FILE)) return;
    for (const line of readFileSync(JOBS_FILE, "utf8").split("\n")) {
      if (!line.trim()) continue;
      let o: unknown;
      try {
        o = JSON.parse(line);
      } catch {
        continue;
      }
      if (!isDict(o)) continue;
      const batch = str(o["batch"]);
      if (!batch) continue;
      const rec: Job = {
        batch,
        status: str(o["status"]) || "done",
        started: Number(o["started"]) || 0,
        finished: Number(o["finished"]) || 0,
        result: null,
        error: str(o["error"]),
        cancel: false,
        done: pyInt(o["done"], 0),
        total: pyInt(o["total"], 0),
        partial: Array.isArray(o["partial"]) ? (o["partial"] as Dict[]) : [],
      };
      if (rec.status === "running") {
        rec.status = "interrupted";
        rec.error = rec.error || "进程重启，后台批次已中断";
        rec.finished = rec.finished || Date.now() / 1000;
      }
      JOBS.set(batch, rec);
    }
  } catch {
    /* 文件损坏就当没有历史批次 */
  }
}

function invalid(batch: string): Dict {
  return { ok: false, error: `批次号不合法：'${batch}'` };
}

function combinedStop(rec: Job, parent: StopEvent | null | undefined): StopEvent {
  return { isSet: () => rec.cancel || Boolean(parent?.isSet()) };
}

/** 清理过期的已完成任务；ttl<=0 不清理。 */
function gcJobs(ttl: unknown): void {
  const t = pyInt(ttl, 0);
  if (t <= 0) return;
  const now = Date.now() / 1000;
  for (const [b, j] of [...JOBS.entries()]) {
    if (j.finished && now - j.finished > t) JOBS.delete(b);
  }
}

/** 启动一批后台侦察，立即返回批次号；结果用 status / result 取。 */
export function startBackground(payload: unknown, ctx: ExploreCtx = {}): Dict {
  loadPersistedJobs();
  const cap = ctx.backgroundMax === undefined || ctx.backgroundMax === null
    ? 0
    : pyInt(ctx.backgroundMax, 0);
  const running = [...JOBS.values()].filter((j) => j.status === "running").length;
  if (cap > 0 && running >= cap) {
    return { ok: false, error: `后台子代理并发已满（${cap}）` };
  }
  const args: Dict = isDict(payload) ? payload : {};
  const [norm] = Array.isArray(args["agents"])
    ? normalizeAgents(args, MAX_QUESTIONS)
    : normalizeArgs(args, MAX_QUESTIONS);
  const batch = newBatchId();
  const rec: Job = {
    batch, status: "running", started: Date.now() / 1000, finished: 0,
    result: null, error: "", cancel: false, partial: [], done: 0,
    total: norm ? norm.questions.length : 0,
  };
  JOBS.set(batch, rec);
  persistJob(rec);

  const emit = ctx.emit ?? (() => {});
  const parentStop = ctx.stop ?? null;

  const onResult = (r: Dict): void => {
    rec.done += 1;
    rec.partial = [
      ...rec.partial,
      { id: r["id"], role: r["role"], ok: Boolean(r["ok"]), text: clip(r["text"], 300) },
    ].slice(-10);
    persistJob(rec);
  };

  const runJob = async (): Promise<void> => {
    const safeEmit = (o: Dict): void => {
      try {
        emit(o);
      } catch {
        /* 主回合结束后 SSE 连接已关闭，后台事件不能把任务带崩 */
      }
    };
    try {
      const subCtx: ExploreCtx = {
        ...ctx,
        stop: combinedStop(rec, parentStop),
        onResult,
        emit: safeEmit,
      };
      delete subCtx.schemas;
      const res = await run(args, subCtx);
      rec.result = res;
      if (rec.status !== "cancelled") { // 取消状态不被收尾覆盖
        rec.status = res["ok"] ? "done" : "failed";
        rec.error = res["ok"] ? "" : str(res["error"]);
      }
    } catch (e) {
      rec.status = "failed";
      rec.error = msgOf(e);
    } finally {
      rec.finished = Date.now() / 1000;
      persistJob(rec);
      safeEmit({
        type: "explore_done", batch, status: rec.status,
        ms: Math.trunc((rec.finished - rec.started) * 1000),
      });
      gcJobs(ctx.backgroundTtl);
    }
  };
  void runJob();
  return { ok: true, batch, status: "running" };
}

/** 查看后台批次：状态 + 已完成的部分结果。 */
export function status(batchRaw: unknown): Dict {
  loadPersistedJobs();
  const batch = str(batchRaw).trim();
  if (!BATCH_ID_RE.test(batch)) return invalid(batch);
  const rec = JOBS.get(batch);
  if (rec) {
    return {
      ok: true, batch, status: rec.status, done: rec.done, total: rec.total,
      partial: [...rec.partial], error: rec.error,
      ms: Math.trunc(((rec.finished || Date.now() / 1000) - rec.started) * 1000),
    };
  }
  const disk = loadBatch(batch);
  if (disk) {
    return {
      ok: true, batch, status: "done", done: 0,
      total: Object.keys((disk["items"] as Dict) ?? {}).length,
      partial: [], ms: 0, error: "",
    };
  }
  return { ok: false, error: `找不到批次 ${batch}` };
}

/** 取后台批次的完整汇总；还在跑就返回 running。 */
export function result(batchRaw: unknown): Dict {
  loadPersistedJobs();
  const batch = str(batchRaw).trim();
  if (!BATCH_ID_RE.test(batch)) return invalid(batch);
  const rec = JOBS.get(batch);
  if (rec && rec.status === "running") {
    return {
      ok: false, status: "running", error: "批次还在运行；先用 explore_status 看进度",
    };
  }
  let res: Dict | null = rec?.result ?? null;
  let st = rec?.status ?? "";
  const err = rec?.error ?? "";
  if (!res) {
    const disk = loadBatch(batch);
    if (disk) {
      const items: Dict[] = [];
      for (const [k, v] of Object.entries((disk["items"] as Dict) ?? {})) {
        if (!isDict(v)) continue;
        let text = "";
        const messages = Array.isArray(v["messages"]) ? v["messages"] as Dict[] : [];
        for (let i = messages.length - 1; i >= 0; i -= 1) {
          const m = messages[i];
          if (m["role"] === "assistant" && str(m["content"]).trim()) {
            text = str(m["content"]);
            break;
          }
        }
        items.push({
          id: k, role: str(v["role"]) || "reader", ask: str(v["ask"]),
          ok: Boolean(text), text,
        });
      }
      res = {
        ok: items.length > 0, results: items, goal: str(disk["goal"]),
        tokens: 0, ms: 0, batch,
      };
      st = "done";
    } else {
      return {
        ok: false, status: st || "unknown",
        error: err || `找不到批次 ${batch}`,
      };
    }
  }
  return {
    ok: true,
    status: st || "done",
    batch: str(res["batch"]) || batch,
    text: formatResults(res),
    tokens: Number(res["tokens"]) || 0,
    ms: Number(res["ms"]) || 0,
  };
}

/** 取消还在跑的后台批次；已完成 / 已取消的返回原因。 */
export function cancel(batchRaw: unknown): Dict {
  loadPersistedJobs();
  const batch = str(batchRaw).trim();
  if (!BATCH_ID_RE.test(batch)) return invalid(batch);
  const rec = JOBS.get(batch);
  if (!rec) return { ok: false, error: `找不到批次 ${batch}` };
  if (rec.status !== "running") {
    return { ok: false, error: `批次已经结束（${rec.status}）` };
  }
  rec.status = "cancelled";
  rec.cancel = true;
  persistJob(rec);
  return { ok: true, batch, status: "cancelled" };
}

/** 所有后台批次（含已完成）。 */
export function listJobs(): Dict[] {
  const now = Date.now() / 1000;
  return [...JOBS.values()].map((j) => ({
    batch: j.batch,
    status: j.status,
    done: j.done,
    total: j.total,
    ms: Math.trunc(((j.finished || now) - j.started) * 1000),
  }));
}

/** 给主模型的一行后台批次摘要（不注入结果，只提示去取）。 */
export function formatJobs(): string {
  const jobs = listJobs();
  if (!jobs.length) return "";
  const parts: string[] = [];
  for (const j of jobs.slice(-6)) {
    const extra = j["total"] ? ` ${j["done"]}/${j["total"]}` : "";
    parts.push(`${str(j["batch"])} ${str(j["status"])}${extra}`);
  }
  return "后台子代理：" + parts.join("；")
    + "（用 explore_status / explore_result 取，取消用 explore_cancel）";
}
