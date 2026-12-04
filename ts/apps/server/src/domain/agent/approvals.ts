/**
 * 写入审批：对齐 app/agent/approval.py 的 normalize_approval / judge_write /
 * new_approval / wait_approval / resolve_approval / approval_remember。
 *
 * 只覆盖写文件相关的判定；命令 / Git / Computer / MCP 的审批留待后续。
 */
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, relative } from "node:path";
import { fnmatch, loadEffectiveRules, matchRules, rulesPath } from "./rules.ts";
import { cleanSandbox } from "../agent.ts";
import { realPath, resolvePath, SandboxError } from "./sandbox.ts";
import {
  cmdArgv, cmdKind, cmdPlan, cmdPlanUnrestricted, cleanCwd, dangerousGit, outsidePaths,
  SHELL_DEFAULT,
} from "./exec.ts";
import type { CmdPlan } from "./exec.ts";
import { COMPUTER_TOOLS } from "./registry.ts";
import { isSecretPath } from "./approval.ts";
import { GIT_WRITE_TOOLS, WRITE_TOOLS } from "./toolMeta.ts";

export { WRITE_TOOLS } from "./toolMeta.ts";

type Dict = Record<string, unknown>;

const APPROVAL_MODES = ["ask", "ai", "full", "custom"];
const APPROVAL_DEFAULT = "ai";
const APPROVAL_ALIASES: Record<string, string> = {
  auto: "ai", always: "ai", once: "ask",
};
const APPROVAL_TIMEOUT = 600_000;
// 写入 / Git 提交的分类统一由 toolMeta 维护（见 domain/agent/toolMeta.ts）

export function normalizeApproval(mode: unknown): string {
  let m = String(mode ?? "").trim().toLowerCase();
  m = APPROVAL_ALIASES[m] ?? m;
  return APPROVAL_MODES.includes(m) ? m : APPROVAL_DEFAULT;
}

/** 覆盖类参数：1 / true / yes / on 都算开启。 */
function truthyFlag(v: unknown): boolean {
  return ["1", "true", "yes", "on"].includes(String(v ?? "").trim().toLowerCase());
}

/** 写入工具最终覆盖的绝对路径（copy_file 的目标是 to，可能是目录）。 */
function writeTargetAbs(sandbox: unknown, name: string, args: Dict): string {
  try {
    return resolvePath(sandbox, name === "copy_file" ? args["to"] : args["path"]);
  } catch {
    return "";
  }
}

/** 写入类工具在沙箱内的相对路径（给规则匹配用）。 */
function writeRelPaths(sandbox: unknown, name: string, args: Dict): string[] {
  let keys: string[] = ["path"];
  if (name === "move_file" || name === "copy_file") keys = ["from", "to"];
  else if (name === "archify") keys = ["output", "candidate_path"];
  const root = realPath(cleanSandbox(sandbox));
  const out: string[] = [];
  for (const key of keys) {
    const raw = args[key];
    if (!raw) continue;
    try {
      const p = resolvePath(sandbox, raw);
      out.push(relative(root, p).replace(/\\/g, "/"));
    } catch (e) {
      if (!(e instanceof SandboxError)) throw e;
    }
  }
  return out;
}

/** 判断一次写入要不要先问用户：返回 [decision, reason]。 */export function judgeWrite(
  sandbox: unknown,
  name: string,
  argsIn: unknown,
  mode: unknown,
): [string, string] {
  const args = argsIn && typeof argsIn === "object" && !Array.isArray(argsIn)
    ? (argsIn as Dict) : {};
  const m = normalizeApproval(mode);
  if (m === "full") return ["allow", ""];
  if (m === "ask") return ["ask", "手动审批：写入前需你确认"];
  const rels = writeRelPaths(sandbox, name, args);
  const [rules, err] = loadEffectiveRules(sandbox);
  if (err) return ["ask", err];
  const [hit, pat] = matchRules(rules, rels);
  if (hit === "deny") return ["deny", "规则禁止：" + pat];
  if (hit === "ask") return ["ask", "规则要求确认：" + pat];
  if (hit === "allow") return ["allow", ""];
  if (m === "custom") {
    return ["ask", "自定义规则未覆盖：" + (rels[0] || name)];
  }
  // mode == "ai"：只拦高风险动作
  if (name === "delete_file") return ["ask", "删除不可撤销（回滚也可能因快照过期失效）"];
  if (name === "move_file") return ["ask", "移动 / 重命名会改变其他地方对它的引用"];
  if (name === "lsp_rename") return ["ask", "语义重命名会一次改动多个文件"];
  if (name === "write_file") {
    let p: string;
    try {
      p = resolvePath(sandbox, args["path"]);
    } catch (e) {
      if (e instanceof SandboxError) return ["allow", ""];
      throw e;
    }
    if (existsSync(p)) return ["ask", "会整个覆盖已有文件（原内容被整体替换），确认是否继续"];
  }
  // copy_file / download_file 只有显式 overwrite=true 才会覆盖；recover_file 本身就在回写旧版本
  if (name === "copy_file" || name === "download_file") {
    if (truthyFlag(args["overwrite"])) {
      const p = writeTargetAbs(sandbox, name, args);
      if (p && existsSync(p)) {
        return ["ask", "会覆盖已有文件（overwrite=true），确认是否继续"];
      }
    }
  }
  if (name === "recover_file" && !truthyFlag(args["dry_run"])) {
    return ["ask", "恢复历史版本会覆盖当前文件，确认是否继续"];
  }
  return ["allow", ""];
}

/**
 * 命令规则：pattern 用 glob 匹配整条命令（如 "python -m pytest*"）。
 * 与 Python 一致，两边都先转小写。
 */
function matchCommandRules(rules: { commands: { allow: string[]; ask: string[]; deny: string[] } }, text: string): [string, string] {
  const low = String(text ?? "").toLowerCase();
  for (const kind of ["deny", "ask", "allow"] as const) {
    for (const pat of rules.commands[kind]) {
      if (fnmatch(low, String(pat).toLowerCase())) return [kind, pat];
    }
  }
  return ["", ""];
}

/**
 * 判断一条命令要不要先问用户：对齐 judge_command。
 * ai 档按风险判定：只读与普通命令直接放行，安装 / 联网 / 破坏性 Git 才问；
 * unrestricted（完全放权）跳过白名单 / 内联 / 管道限制，但高危 git 仍要问。
 */
export function judgeCommand(
  sandbox: unknown,
  argsIn: unknown,
  mode: unknown,
  shellMode = SHELL_DEFAULT,
  unrestricted = false,
  interactive = true,
): [string, string] {
  const args = argsIn && typeof argsIn === "object" && !Array.isArray(argsIn)
    ? (argsIn as Dict) : {};
  const m = normalizeApproval(mode);
  if (unrestricted || m === "full") {
    const [plan, err] = cmdPlanUnrestricted(args);
    if (err) return ["deny", err];
    if (dangerousGit(plan)) {
      return interactive
        ? ["ask", "高危 git 命令（可能覆盖工作区或改写历史），需你确认"]
        : ["deny", "高危 git 命令在无人值守模式下被拒绝"];
    }
    return ["allow", ""];
  }
  const [plan, err] = cmdPlan(args, sandbox, shellMode);
  if (err || !plan) return ["deny", err || "命令为空"];
  if (m === "ask") return ["ask", "手动审批：执行命令前需你确认"];
  const text = plan.shell ? String(plan.cmd ?? "") : (plan.argv ?? []).join(" ");
  const [rules, rerr] = loadEffectiveRules(sandbox);
  if (rerr) return ["ask", rerr];
  const [hit, pat] = matchCommandRules(rules, text);
  if (hit === "deny") return ["deny", "规则禁止：" + pat];
  if (hit === "ask") return ["ask", "规则要求确认：" + pat];
  const outside = outsidePaths(sandbox, args, plan, shellMode);
  if (outside.length) {
    return ["ask", `命令要访问沙箱外路径：${outside.slice(0, 3).join("、")}（允许后会临时授权）`];
  }
  if (hit === "allow") return ["allow", ""];
  if (m === "custom") return ["ask", "自定义规则未覆盖该命令：" + text];
  const kind = plan.shell ? worstKind(plan) : cmdKind(plan.argv ?? []);
  if (kind === "readonly") return ["allow", ""];
  if (kind === "high") return ["ask", "安装 / 联网 / 改仓库历史类命令，需人工确认"];
  return ["allow", ""];
}

/** 管道取「最危险那一段」：一段是 pip install，整条就该问。 */
function worstKind(plan: CmdPlan): "readonly" | "normal" | "high" {
  let kind: "readonly" | "normal" | "high" = "readonly";
  for (const seg of plan.segments) {
    const k = cmdKind(seg.argv);
    if (k === "high") return "high";
    if (k === "normal") kind = "normal";
  }
  return kind;
}

// ---------------------------------------------------------------- 持久 shell

/** 持久 shell 的自主度（对齐 Trae 的 AutoRunCommandsConfigV2 / command_policy）。 */
export const SHELL_AUTONOMY_MODES = ["ask", "whitelist", "auto"];
export const SHELL_AUTONOMY_DEFAULT = "whitelist";

/** 内置只读白名单：glob 匹配「单段命令」（已按 ; | && 换行拆开）。 */
export const SHELL_ALLOW_DEFAULT = [
  "dir", "dir *", "ls", "ls *", "gci", "gci *", "get-childitem*",
  "cat", "cat *", "type", "type *", "gc *", "get-content*",
  "get-item *", "get-itemproperty*", "test-path*", "resolve-path*",
  "pwd", "get-location*", "where.exe*", "get-command*",
  "get-psdrive*", "get-volume*", "get-disk*", "get-partition*",
  "get-process*", "get-service*",
  "select-string*", "sls *", "findstr*", "rg", "rg *", "grep *",
  "select-object*", "sort-object*", "where-object*", "group-object*",
  "measure-object*", "format-table*", "format-list*",
  "git status*", "git diff*", "git log*", "git show*", "git branch*",
  "git rev-parse*", "git ls-files*", "git remote*", "git config --get*",
  "node --version*", "node -v*", "python --version*", "python -v*",
  "py --version*", "npm ls*", "npm list*", "npm view*",
  "pip list*", "pip show*", "pip freeze*",
  "ruff check*", "ruff --version*", "pytest --collect-only*",
];

const SHELL_BAD_RE = /[><$`{}()&]/;

export function normalizeShellAutonomy(raw: unknown): string {
  const m = String(raw ?? "").trim().toLowerCase();
  return SHELL_AUTONOMY_MODES.includes(m) ? m : SHELL_AUTONOMY_DEFAULT;
}

function shellPatterns(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw.map((x) => String(x)).filter(Boolean);
  const text = String(raw ?? "").trim();
  return text ? text.split(/\r?\n/).map((x) => x.trim()).filter(Boolean) : [];
}

/** 把命令行拆成段（; | 换行，&&），引号内与括号 / 脚本块内的分隔符不拆。 */
export function splitShellCommand(cmd: unknown): string[] {
  const segs: string[] = [];
  let buf = "";
  let quote = "";
  let depth = 0;
  const s = String(cmd ?? "");
  let i = 0;
  while (i < s.length) {
    const ch = s[i];
    if (quote) {
      buf += ch;
      if (ch === quote) quote = "";
      i += 1;
      continue;
    }
    if (ch === "'" || ch === "\"") {
      quote = ch;
      buf += ch;
      i += 1;
      continue;
    }
    if ("({[".includes(ch)) {
      depth += 1;
      buf += ch;
      i += 1;
      continue;
    }
    if (")}]".includes(ch)) {
      depth = Math.max(0, depth - 1);
      buf += ch;
      i += 1;
      continue;
    }
    if (depth === 0 && (ch === ";" || ch === "\n" || ch === "|")) {
      segs.push(buf);
      buf = "";
      i += 1;
      continue;
    }
    if (ch === "&" && i + 1 < s.length && s[i + 1] === "&") {
      segs.push(buf);
      buf = "";
      i += 2;
      continue;
    }
    buf += ch;
    i += 1;
  }
  segs.push(buf);
  return segs.map((x) => x.trim()).filter(Boolean);
}

/** 去掉引号里的内容，只留会被 shell 解释的部分（危险字符只看这里）。 */
function unquoted(text: unknown): string {
  let out = "";
  let quote = "";
  for (const ch of String(text ?? "")) {
    if (quote) {
      if (ch === quote) quote = "";
      continue;
    }
    if (ch === "'" || ch === "\"") {
      quote = ch;
      continue;
    }
    out += ch;
  }
  return out;
}

function shellTokens(seg: unknown): string[] {
  const out: string[] = [];
  for (const m of String(seg ?? "").matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)) {
    const t = m[1] || m[2] || m[3];
    if (t) out.push(t);
  }
  return out;
}

/** 单段命令能否免审批。返回 [ok, reason]。 */
function shellSegmentAllowed(seg: string, allow: string[], deny: string[]): [boolean, string] {
  const low = String(seg ?? "").toLowerCase();
  for (const pat of deny) {
    if (pat && fnmatch(low, String(pat).toLowerCase())) {
      return [false, "命中禁止清单：" + pat];
    }
  }
  if (SHELL_BAD_RE.test(unquoted(seg))) {
    return [false, "含重定向 / 子表达式 / 脚本块 / 命令串联"];
  }
  for (const pat of (allow.length ? allow : SHELL_ALLOW_DEFAULT)) {
    if (pat && fnmatch(low, String(pat).toLowerCase())) {
      for (const t of shellTokens(seg)) {
        if (t.startsWith("-")) continue;
        if (isSecretPath(t)) return [false, "要读取密钥 / 凭据文件：" + t];
      }
      return [true, ""];
    }
  }
  return [false, "不在只读白名单：" + String(seg).slice(0, 80)];
}

export interface ShellJudgeOptions {
  unrestricted?: boolean;
  interactive?: boolean;
  sandbox?: unknown;
  args?: unknown;
  autonomy?: unknown;
  allow?: unknown;
  deny?: unknown;
}

/**
 * 持久 shell 的审批预判：对齐 judge_shell。
 *
 * 非执行动作（read / status / close / interrupt）只是取输出 / 收尾，不需要确认。
 * 执行动作按「持久 shell 自主度」判定：ask 每次都问；whitelist 只读命令段全部
 * 命中白名单才放行（默认）；auto 不做分析直接放行。
 */
export function judgeShell(mode: unknown, opts: ShellJudgeOptions = {}): [string, string] {
  const a = opts.args && typeof opts.args === "object" && !Array.isArray(opts.args)
    ? (opts.args as Dict) : {};
  const action = String(a["action"] || "run").trim().toLowerCase();
  if (["read", "status", "close", "interrupt"].includes(action)) return ["allow", ""];
  if (opts.unrestricted) return ["allow", ""];
  const m = normalizeApproval(mode);
  if (m === "full") return ["allow", ""];
  if (opts.interactive === false) return ["deny", "无人值守模式下不自动执行持久 shell"];
  if (m === "ask") return ["ask", "手动审批：持久 shell 可执行任意命令，需你确认"];
  if (opts.args === undefined) return ["ask", "持久 shell 属于高危操作（任意命令），需要确认"];
  if (m === "custom") {
    return ["ask", "自定义规则未覆盖该命令：" + String(a["command"] || "")];
  }
  if (action === "input") return ["ask", "向运行中的进程写输入可能执行任意命令，需要确认"];
  const cmd = String(a["command"] || "").trim();
  const segs = splitShellCommand(cmd);
  if (!segs.length) return ["ask", "持久 shell 缺少 command"];
  const allow = shellPatterns(opts.allow);
  const deny = shellPatterns(opts.deny);
  const autoMode = normalizeShellAutonomy(opts.autonomy);
  if (autoMode === "ask") return ["ask", "持久 shell：按你的设置，每次执行都要确认"];
  if (autoMode === "auto") {
    for (const seg of segs) {
      for (const pat of deny) {
        if (pat && fnmatch(seg.toLowerCase(), String(pat).toLowerCase())) {
          return ["ask", "命中禁止清单：" + pat + "（需要你确认）"];
        }
      }
    }
    return ["allow", ""];
  }
  // 用户自己写的白名单：必须每一段都命中才放行。
  // 以前用整条命令匹配，`git *` 会把 `git show x && rm -rf y` 整串放过去。
  if (allow.length) {
    const cmdLow = cmd.toLowerCase();
    for (const pat of deny) {
      if (pat && fnmatch(cmdLow, String(pat).toLowerCase())) {
        return ["ask", "命中禁止清单：" + pat];
      }
    }
    const allowPats = allow.map((p) => String(p).toLowerCase()).filter(Boolean);
    for (const seg of segs) {
      const segLow = seg.toLowerCase();
      for (const pat of deny) {
        if (pat && fnmatch(segLow, String(pat).toLowerCase())) {
          return ["ask", "命中禁止清单：" + pat + "（分段检查）"];
        }
      }
    }
    if (allowPats.length && segs.every((seg) => (
      allowPats.some((pat) => fnmatch(seg.toLowerCase(), pat))
    ))) {
      return ["allow", ""];
    }
  }
  for (const seg of segs) {
    const [ok, why] = shellSegmentAllowed(seg, allow, deny);
    if (!ok) return ["ask", "持久 shell：" + why];
  }
  return ["allow", ""];
}

/** Python json.dumps(v, sort_keys=True, ensure_ascii=False) 的近似。 */
function sortedPyDumps(v: unknown): string {
  if (v === null || v === undefined) return "null";
  if (v === true) return "true";
  if (v === false) return "false";
  if (typeof v === "number") return Number.isFinite(v) ? String(v) : "NaN";
  if (typeof v === "string") return JSON.stringify(v);
  if (Array.isArray(v)) return "[" + v.map(sortedPyDumps).join(", ") + "]";
  if (v && typeof v === "object") {
    const row = v as Dict;
    return "{" + Object.keys(row).sort()
      .map((k) => JSON.stringify(k) + ": " + sortedPyDumps(row[k])).join(", ") + "}";
  }
  return JSON.stringify(v);
}

/** 工具规则用的参数摘要：命令取整条，文件类取路径，其余取紧凑 JSON。 */
function toolArgBrief(name: string, argsIn: unknown): string {
  const args = argsIn && typeof argsIn === "object" && !Array.isArray(argsIn)
    ? (argsIn as Dict) : {};
  if (name === "run_command") {
    const argv = args["argv"];
    if (Array.isArray(argv)) return argv.map((x) => String(x)).join(" ");
    return String(args["cmd"] || args["command"] || "");
  }
  for (const key of ["path", "to", "from", "query", "server", "tool", "url"]) {
    if (args[key]) return String(args[key]);
  }
  try {
    return sortedPyDumps(args);
  } catch {
    return String(args);
  }
}

/**
 * 按 deny > ask > allow 匹配工具级规则，返回 [档位, 命中的 pattern]。
 * 语法：`mcp__fs__read_*`（只匹配工具名）/ `run_command:git push*`（工具名 + 参数摘要）。
 */
function matchToolRules(
  rules: { tools: { allow: string[]; ask: string[]; deny: string[] } },
  name: string,
  args: unknown,
): [string, string] {
  const nm = String(name ?? "").trim().toLowerCase();
  const brief = toolArgBrief(name, args).trim().toLowerCase();
  for (const kind of ["deny", "ask", "allow"] as const) {
    for (const pat of rules.tools[kind]) {
      const p = String(pat ?? "").trim();
      if (!p) continue;
      const idx = p.indexOf(":");
      const tname = (idx >= 0 ? p.slice(0, idx) : p).trim().toLowerCase();
      if (!fnmatch(nm, tname)) continue;
      const targ = (idx >= 0 ? p.slice(idx + 1) : "").trim().toLowerCase();
      if (idx >= 0 && targ && !fnmatch(brief, targ)) continue;
      return [kind, pat];
    }
  }
  return ["", ""];
}

/** 只查工具级规则；decision 为空表示未命中。deny 是硬拦截。 */
export function judgeToolRule(sandbox: unknown, name: string, args: unknown): [string, string] {
  const [rules, err] = loadEffectiveRules(sandbox);
  if (err) return ["", ""];
  const [kind, pat] = matchToolRules(rules, name, args);
  if (kind === "deny") return ["deny", "规则禁止：" + pat];
  if (kind === "ask") return ["ask", "规则要求确认：" + pat];
  if (kind === "allow") return ["allow", ""];
  return ["", ""];
}

/**
 * 「始终允许」：把这一条写成项目规则（`.gm/agent-rules.json`），返回 [ok, note]。
 * 只写最窄的匹配，绝不写成工具级通配。
 */
export function rememberApprovalRule(
  sandbox: unknown,
  name: string,
  argsIn: unknown,
): [boolean, string] {
  const root = cleanSandbox(sandbox);
  if (!root) return [false, "没有沙箱目录，无法写项目规则"];
  const path = rulesPath(root);
  const args = argsIn && typeof argsIn === "object" && !Array.isArray(argsIn)
    ? (argsIn as Dict) : {};
  let raw: Dict = {};
  if (path && existsSync(path)) {
    try {
      const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return [false, "现有规则文件不是 JSON 对象，已跳过写入"];
      }
      raw = parsed as Dict;
    } catch (e) {
      return [false, "现有规则文件读不出来，已跳过写入：" + (e as Error).message];
    }
  }
  const nm = String(name ?? "").trim();
  if (!nm) return [false, "缺少工具名"];
  if (nm === "shell") return [false, "持久 shell 等于任意命令执行，不支持「始终允许」"];
  if (nm.startsWith("computer_")) return [false, "浏览器 / 桌面操作不支持「始终允许」"];
  let section: string;
  let rule: string;
  if (WRITE_TOOLS.has(nm) || GIT_WRITE_TOOLS.has(nm)) {
    const rels = writeRelPaths(root, nm, args);
    const brief = String(rels[0] || toolArgBrief(nm, args)).trim();
    section = "tools";
    rule = nm + (brief ? ":" + brief : "");
  } else if (nm === "run_command") {
    const brief = toolArgBrief(nm, args).trim();
    if (!brief) return [false, "拿不到命令内容"];
    const [plan, perr] = cmdPlan(args, root, "strict");
    if (perr || !plan) return [false, "命令解析失败，未写入规则：" + (perr || "")];
    if (plan.shell || dangerousGit(plan) || cmdKind(plan.argv ?? []) === "high") {
      return [false, "安装 / 联网 / 改仓库历史类命令不支持「始终允许」"];
    }
    section = "commands";
    rule = brief.endsWith("*") ? brief : brief + "*";
  } else {
    const brief = toolArgBrief(nm, args).trim();
    section = "tools";
    rule = nm + (brief ? ":" + brief : "");
  }
  const secRaw = raw[section];
  const sec: Dict = secRaw && typeof secRaw === "object" && !Array.isArray(secRaw)
    ? (secRaw as Dict) : {};
  raw[section] = sec;
  const list = Array.isArray(sec["allow"]) ? (sec["allow"] as unknown[]) : [];
  sec["allow"] = list;
  if (list.map((x) => String(x)).includes(rule)) {
    return [true, "这条规则已经存在：" + rule];
  }
  list.push(rule);
  try {
    const parent = dirname(path);
    if (parent) mkdirSync(parent, { recursive: true });
    const tmp = path + ".tmp";
    writeFileSync(tmp, JSON.stringify(raw, null, 2), "utf8");
    renameSync(tmp, path);
  } catch (e) {
    return [false, "规则写入失败：" + (e as Error).message];
  }
  return [true, "已写入规则：" + rule];
}

interface Pending {
  aid: string;
  sid: string;
  tool: string;
  args: Dict;
  reason: string;
  ok: boolean | null;
  remember: boolean;
  ts: number;
  /** 连接断开 / 主动停止：等待方应立即返回 null，而不是当成用户拒绝。 */
  cancelled?: boolean;
}

const PENDING = new Map<string, Pending>();
const APPROVE_REMEMBER = new Set<string>();

export function newApproval(sid: string, tool: string, args: Dict, reason = ""): string {
  const aid = "p_" + randomBytes(5).toString("hex");
  PENDING.set(aid, {
    aid, sid, tool, args, reason: String(reason || ""),
    ok: null, remember: false, ts: Date.now() / 1000,
  });
  return aid;
}

export function resolveApproval(aid: string, ok: boolean, remember = false): boolean {
  const item = PENDING.get(aid);
  if (!item) return false;
  item.ok = Boolean(ok);
  item.remember = Boolean(remember && ok);
  return true;
}

/** 取消某会话还在等待的审批（连接断开 / 停止时用）；返回被取消的 aid。 */
export function cancelPendingApprovals(sid?: unknown): string[] {
  const want = String(sid ?? "").trim();
  const out: string[] = [];
  for (const [aid, item] of PENDING) {
    if (item.ok !== null) continue;
    if (want && item.sid !== want) continue;
    item.cancelled = true;
    item.ok = false;
    out.push(aid);
  }
  return out;
}

export function getApproval(aid: string): Pending | null {
  return PENDING.get(aid) ?? null;
}

const BRIEF_KEYS = [
  "path", "src", "dst", "argv", "cmd", "command", "cwd", "action",
  "query", "url", "server", "tool", "name", "symbol", "new_name",
  "message", "summary", "agent",
];

/** 快照用的参数摘要：只保留卡片上会展示的字段，不把整份文件内容塞给前端。 */
export function briefArgs(args: unknown): Dict {
  if (!args || typeof args !== "object" || Array.isArray(args)) return {};
  const src = args as Dict;
  const out: Dict = {};
  for (const key of BRIEF_KEYS) {
    if (!(key in src)) continue;
    const val = src[key];
    if (Array.isArray(val)) {
      out[key] = val.slice(0, 40).map((x) => String(x).slice(0, 200));
    } else if (typeof val === "string") {
      out[key] = val.slice(0, 500);
    } else if (typeof val === "number" || typeof val === "boolean" || val === null) {
      out[key] = val;
    }
  }
  return out;
}

/** 仍在等用户点「允许 / 拒绝」的审批（断线 / 刷新后重建审批卡用）。 */
export function pendingApprovals(sid?: unknown): Dict[] {
  const want = String(sid ?? "").trim();
  const rows: Dict[] = [];
  for (const [aid, item] of PENDING) {
    if (item.ok !== null) continue;
    if (want && item.sid !== want) continue;
    rows.push({
      kind: "approval", sid: item.sid, aid, name: item.tool,
      args: briefArgs(item.args), reason: item.reason, at: item.ts,
    });
  }
  rows.sort((a, b) => Number(a["at"] ?? 0) - Number(b["at"] ?? 0));
  return rows;
}

const WRITE_LABEL: Record<string, string> = {
  write_file: "新建或覆盖文件",
  download_file: "下载文件到沙箱",
  doc_create: "生成 Word / Excel / PDF 文档",
  edit_file: "修改已有文件",
  make_dir: "新建目录",
  move_file: "移动或重命名",
  delete_file: "删除文件",
  lsp_rename: "语义重命名（可能改多个文件）",
  recover_file: "从写后快照恢复文件",
};

/** Computer Use 的动作摘要（审批卡与工具卡共用）。 */
function computerText(name: string, args: Dict): string {
  if (name === "computer_open") return "打开网页：" + (args["url"] || "（未指定）");
  if (name === "computer_see") return "查看页面元素";
  if (name === "computer_act") {
    const act = args["action"] || "?";
    const ref = args["ref"];
    const val = args["value"];
    let pos = "";
    if (args["x"] !== null && args["x"] !== undefined
      && args["y"] !== null && args["y"] !== undefined) {
      pos = ` (${args["x"]},${args["y"]})`;
    }
    let tail = "";
    if (act === "type") tail = ` 输入 ${String(val || "").length} 字`;
    else if (act === "press") tail = " 按键 " + (val || "Enter");
    else if (act === "scroll") tail = " " + (val || 600) + " 像素";
    return `操作页面：${act}${ref ? ` [${ref}]` : ""}${pos}${tail}`;
  }
  if (name === "computer_read") return "读取页面：" + (args["kind"] || "console");
  if (name === "computer_shot") return "截图并让视觉模型描述当前页面";
  if (name === "computer_windows") return "列出可操作的桌面窗口";
  if (name === "computer_resize") {
    if (args["reset"]) return "恢复浏览器视口";
    return `设置浏览器视口：${args["width"] ?? "?"}×${args["height"] ?? "?"}`;
  }
  if (name === "computer_tabs") return "浏览器标签页：" + (args["action"] || "list");
  return name;
}

/** 零成本的本地摘要：这次操作是什么、风险多高（供审批卡「先看一眼」）。 */
export function describeCall(nameIn: unknown, argsIn: unknown): Dict {
  const name = String(nameIn ?? "");
  const args: Dict = argsIn && typeof argsIn === "object" && !Array.isArray(argsIn)
    ? (argsIn as Dict) : {};
  if (name === "run_command") {
    const [argv, err] = cmdArgv(args);
    if (err || !argv) {
      return {
        kind: "command", risk: "高风险", argv: [],
        text: "命令无法解析：" + (err || ""),
      };
    }
    const kind = cmdKind(argv);
    const risk = kind === "readonly" ? "只读" : kind === "normal" ? "一般" : "高风险";
    const cwd = cleanCwd(args["cwd"]);
    return {
      kind: "command", risk, argv,
      text: `执行 ${argv.join(" ")}（工作目录 ${cwd}，风险 ${risk}）`,
    };
  }
  if (name === "shell") {
    const act = String(args["action"] || "run").trim().toLowerCase();
    if (act === "run") {
      return {
        kind: "command", risk: "一般",
        text: "持久 shell 执行：" + (args["command"] || "（未提供命令）"),
      };
    }
    const labels: Record<string, string> = {
      read: "继续取输出", status: "查看终端状态", close: "关闭 shell",
      interrupt: "中断当前命令", input: "向终端写入输入",
    };
    return {
      kind: "command", risk: ["read", "status"].includes(act) ? "只读" : "一般",
      text: "持久 shell：" + (labels[act] ?? act),
    };
  }
  if (name === "render_check") {
    return {
      kind: "read", risk: "只读",
      text: `渲染自检：${args["path"] || "（未指定路径）"}（视口 ${args["viewport"] || "1280x800"}`
        + `${args["screenshot"] ? "，含截图描述" : ""}）`,
    };
  }
  if (name === "audio_probe") {
    return { kind: "read", risk: "只读", text: "音频自检：" + (args["path"] || "（未指定路径）") };
  }
  if (name === "audio_compare") {
    return {
      kind: "read", risk: "只读",
      text: `音频对比：${args["a"] || "？"} → ${args["b"] || "？"}`,
    };
  }
  if (name === "see_image") {
    return { kind: "read", risk: "只读", text: "看图：" + (args["path"] || "（未指定路径）") };
  }
  if (name === "read_tool_result") {
    return {
      kind: "read", risk: "只读",
      text: `精读结果 ${args["handle"] || "？"}（第 ${args["start"] || 0}–${args["end"] || "…"} 字）`,
    };
  }
  if (name === "find_symbol") {
    return { kind: "read", risk: "只读", text: "查符号：" + (args["name"] || "（未指定）") };
  }
  if (name === "check_code") {
    return { kind: "read", risk: "只读", text: "语法体检：" + (args["path"] || "沙箱根目录") };
  }
  if (name === "lsp_diagnostics") {
    return { kind: "read", risk: "只读", text: "类型检查：" + (args["path"] || "沙箱根目录") };
  }
  if (name === "lsp_definition") {
    return {
      kind: "read", risk: "只读",
      text: `跳转定义：${args["path"] || "？"}:${args["line"] || "？"}`,
    };
  }
  if (name === "lsp_references") {
    return {
      kind: "read", risk: "只读",
      text: "查找引用：" + (args["symbol"] || args["path"] || "？"),
    };
  }
  if (name === "lsp_rename") {
    return {
      kind: "write", risk: "写入",
      text: `重命名 ${args["symbol"] || "？"} → ${args["new_name"] || "？"}`,
    };
  }
  if (name === "git_status") return { kind: "read", risk: "只读", text: "查看 Git 状态" };
  if (name === "git_diff") {
    return { kind: "read", risk: "只读", text: "查看改动：" + (args["path"] || "？") };
  }
  if (name === "git_log") return { kind: "read", risk: "只读", text: "查看提交历史" };
  if (name === "git_commit") {
    const msg = String(args["message"] ?? "").trim().replace(/\n/g, " ").slice(0, 60);
    return { kind: "write", risk: "写入", text: "Git 提交：" + (msg || "（无提交信息）") };
  }
  if (COMPUTER_TOOLS.has(name)) {
    return { kind: "computer", risk: "其他", text: computerText(name, args) };
  }
  if (WRITE_TOOLS.has(name)) {
    const path = String(args["path"] || args["src"] || args["dst"] || "").trim();
    return {
      kind: "write",
      risk: name === "delete_file" ? "高风险" : "写入",
      text: `${WRITE_LABEL[name] ?? name}：${path || "（未指定路径）"}`,
    };
  }
  return { kind: "tool", risk: "其他", text: name };
}

/** 等待用户点「允许 / 拒绝」：True=允许 / False=拒绝 / null=超时或被停止。 */
export async function waitApproval(
  aid: string,
  stop?: { isSet(): boolean } | null,
  timeoutMs = APPROVAL_TIMEOUT,
): Promise<boolean | null> {
  const item = PENDING.get(aid);
  if (!item) return null;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (item.ok !== null) break;
    if (item.cancelled) break;
    if (stop?.isSet()) break;
    await new Promise((r) => setTimeout(r, 200));
  }
  PENDING.delete(aid);
  if (item.cancelled) return null;
  if (item.remember) {
    APPROVE_REMEMBER.add(aid);
    if (APPROVE_REMEMBER.size > 200) {
      APPROVE_REMEMBER.clear();
      APPROVE_REMEMBER.add(aid);
    }
  }
  return item.ok;
}

/** 取出并清除「本轮都允许」标记（必须在 waitApproval 之后调用）。 */
export function approvalRemember(aid: string): boolean {
  return APPROVE_REMEMBER.delete(aid);
}
