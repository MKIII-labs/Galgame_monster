/**
 * 命令执行：对齐 app/agent/tools_exec.py 的 argv 收敛 / 白名单 / 沙箱 cwd /
 * 超时 / 输出清洗 / 风险分级 / 执行结果文本。
 *
 * 只覆盖 run_command（前台一次性命令）；持久 shell 在 shell.ts、
 * OS 沙箱在 sandboxWin.ts；命令外联审计在 netwatch.ts（Windows ETW）。
 */
import { spawn as cpSpawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { CommandGateAbort, withCommandSlot, withScriptSlot } from "./commandGate.ts";
import {
  mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, extname, isAbsolute, join } from "node:path";
import { cleanSandbox } from "../agent.ts";
import { WRITE_TOOLS } from "../agentDefs.ts";
import { loadConfig } from "../config.ts";
import { NetWatcher, summary as netSummary } from "./netwatch.ts";
import { callSignature } from "./guard.ts";
import { isSecretPath, secretAllowed, secretDenyText } from "./approval.ts";
import { registerUndo } from "./undoStore.ts";
import { runWriteTool } from "./writeTools.ts";
import { realPath, relPath, resolvePath, SandboxError } from "./sandbox.ts";
import * as sandboxWin from "../sandboxWin.ts";
import type { CodeDeps, CodeProcEvent, CodeProcess } from "../codeMode.ts";
type Dict = Record<string, unknown>;
export const CMD_DEFAULT_TIMEOUT = 60;
const CMD_MAX_TIMEOUT = 600;
const CMD_MAX_OUTPUT = 20000;
/** 可执行白名单（不在名单里的一律拒绝） */
const CMD_ALLOW_EXES = new Set(["python", "python3", "py", "node", "nodejs", "npm", "npx",
  "pnpm", "yarn", "bun", "deno", "pip", "pip3", "git", "pytest", "ruff", "go", "gofmt", "cargo", "rustc", "rustfmt",
  "java", "javac", "mvn", "mvnw", "gradle", "gradlew", "dotnet", "make", "cmake", "ninja", "meson",
  "gcc", "g++", "clang", "clang++", "cc", "c++", "tsc", "eslint", "prettier", "vite", "webpack", "rollup",
  "php", "composer", "ruby", "bundle", "swift", "dart", "flutter", "kotlinc", "scala", "sbt", ]);
const ALLOW_EXES_SORTED = [...CMD_ALLOW_EXES].sort();
/** 即使进了白名单也永远拒绝：换壳执行 / 删除 / 联网下载 / 计划任务 */
const CMD_DENY_EXES = new Set(["cmd", "powershell", "pwsh", "bash", "sh", "rm", "del", "erase",
  "format", "reg", "curl", "wget", "certutil", "mshta", "bitsadmin", "schtasks", "shutdown", "taskkill", ]);
/** 只对字符串形式的 cmd 拒绝串联 / 重定向 / 变量展开 */
const CMD_META_CHARS = ["|", "&", ";", ">", "<", "`", "$(", "%COMSPEC%"];
const CMD_ENV_DROP = /(key|token|secret|password|passwd|cookie|credential|auth)/i;
const CMD_GIT_READONLY = new Set(["status", "log", "diff", "show", "rev-parse", "ls-files",
  "describe", "blame", "shortlog", "whatchanged", ]);
const CMD_GIT_MEDIUM = new Set(["add", "commit", "stash", "branch"]);
const CMD_NPM_HIGH = new Set(["install", "i", "ci", "add", "update", "publish", "link",
  "uninstall", "remove", "rm", "exec", "x", "dlx", ]);
/** 内联执行：不落盘就能跑任意代码，等于绕过可执行白名单 */
const CMD_INLINE_FLAGS: Record<string, string[]> = {
  python: ["-c", "-"], python3: ["-c", "-"], py: ["-c", "-"], node: ["-e", "-p", "-"], nodejs: ["-e", "-p", "-"],
};
const CMD_INLINE_PREFIX = ["--eval=", "--print="];
/** -m 只放行这些模块（对齐 Python sorted(CMD_ALLOW_MODULES)） */
const CMD_ALLOW_MODULES = ["compileall", "json.tool", "pip", "pytest", "unittest"];
/** 解释器要执行的脚本必须落在沙箱内，且扩展名合法 */
const CMD_SCRIPT_EXTS: Record<string, string[]> = {
  python: [".py"], python3: [".py"], py: [".py"], node: [".js", ".mjs", ".cjs"], nodejs: [".js", ".mjs", ".cjs"],
};
const CMD_VERSION_FLAGS = new Set(["--version", "-version", "-v", "-V", "-h", "--help"]);
/** 退出码 0 时也出现的「假报错」 */
const CMD_NOISE_PREFIXES = ["exception in module register():", "warning: ignoring invalid distribution", ];
const SHELL_MODES = ["strict", "standard", "trusted"] as const;
export const SHELL_DEFAULT = "strict";
/** 持久 shell 的默认 / 最大等待秒数（对齐 tools_exec.SHELL_WAIT_*）。 */
export const SHELL_WAIT_DEFAULT = 8;
export const SHELL_WAIT_MAX = 60;
interface CmdSegment {
  argv: string[];
  redirect: string;
  target: string;
}
export interface CmdPlan {
  shell: boolean;
  argv: string[] | null;
  cmd: string;
  segments: CmdSegment[];
}
function stripQuotes(s: string): string {
  return s.replace(/^"+|"+$/g, "").replace(/^'+|'+$/g, "");
}
function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
/** Python int() 的近似：无法解析时回落默认值。 */
function toInt(v: unknown, fallback: number): number {
  if (v === null || v === undefined || v === "") return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? Math.trunc(n) : fallback;
}
/** shlex.split(cmd, posix=False) 的近似：引号保留在 token 里。 */
function shlexSplit(cmd: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quote = "";
  for (const ch of cmd) {
    if (quote) {
      cur += ch;
      if (ch === quote) quote = "";
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (cur) {
        out.push(cur);
        cur = "";
      }
      continue;
    }
    cur += ch;
  }
  if (quote) throw new Error("No closing quotation");
  if (cur) out.push(cur);
  return out;
}
/** 可执行文件名：去目录、转小写、去 .exe。 */
export function exeName(raw: unknown): string {
  const name = basename(String(raw ?? "")).toLowerCase();
  return name.endsWith(".exe") ? name.slice(0, -4) : name;
}
export function normalizeShellMode(raw: unknown): string {
  const m = String(raw ?? "").trim().toLowerCase();
  return (SHELL_MODES as readonly string[]).includes(m) ? m : SHELL_DEFAULT;
}
/** 命令参数：argv 数组优先，否则取 cmd / command 字符串。 */
function argText(args: Dict): string {
  const raw = args["argv"];
  const v = typeof raw === "string" ? raw : (args["cmd"] || args["command"] || "");
  return String(v ?? "").trim();
}
function cmdInlineError(exe: string, rest: string[]): string {
  const bad = CMD_INLINE_FLAGS[exe];
  if (!bad) return "";
  for (const tok of rest) {
    const t = String(tok);
    if (bad.includes(t) || CMD_INLINE_PREFIX.some((p) => t.startsWith(p))) {
      const exts = CMD_SCRIPT_EXTS[exe] ?? [".py"];
      return `不允许内联执行代码（${exe} ${t}）：请把代码写成沙箱内的 ${exts.join("/")} 文件再运行`;
    }
  }
  return "";
}
function cmdScriptError(exe: string, rest: string[], root: unknown): string {
  const exts = CMD_SCRIPT_EXTS[exe];
  if (root === null || root === undefined || !root || !exts) return "";
  const strs = rest.map((t) => String(t));
  // 纯版本 / 帮助查询（python --version、py -3 --version）不需要脚本
  if (strs.length && strs.every((t) => t.startsWith("-")) && strs.some((t) => CMD_VERSION_FLAGS.has(t))) return "";
  if (strs.includes("-m")) {
    const i = strs.indexOf("-m");
    const mod = i + 1 < strs.length ? strs[i + 1] : "";
    if (!mod || mod.startsWith("-")) return "参数 -m 后面缺少模块名";
    if (!CMD_ALLOW_MODULES.includes(mod)) {
      return `-m 只允许：${CMD_ALLOW_MODULES.join("、")}（其它模块等价于内联执行代码）`;
    }
    return "";
  }
  let script = "";
  for (const tok of strs) {
    if (!tok.startsWith("-")) {
      script = tok;
      break;
    }
  }
  if (!script) return "请给出要执行的脚本（不支持交互式解释器）";
  let p: string;
  try {
    p = resolvePath(root, script);
  } catch (e) {
    return "只能执行沙箱内的脚本：" + script;
  }
  if (!isFile(p)) return "脚本不存在：" + script;
  if (!exts.some((ext) => p.toLowerCase().endsWith(ext))) {
    return `脚本扩展名必须是 ${exts.join(" / ")}：${script}`;
  }
  return "";
}
/** 把参数收敛成 argv；不合法时返回 [null, 原因]。 */
export function cmdArgv(argsIn: unknown, root: unknown = null): [string[] | null, string] {
  const args = isDict(argsIn) ? argsIn : {};
  const raw = args["argv"];
  let argv: string[] = [];
  let fromString = false;
  if (Array.isArray(raw) && raw.length) {
    argv = raw.map((x) => String(x)).filter((x) => x !== "");
  } else {
    const cmd = argText(args);
    if (!cmd) return [null, "缺少 argv（命令与参数数组）"];
    if (/[\r\n\u0000]/.test(cmd)) return [null, "不支持换行 / 控制字符串联命令"];
    fromString = true;
    try {
      argv = shlexSplit(cmd).map(stripQuotes);
    } catch (e) {
      return [null, "命令无法解析：" + (e as Error).message];
    }
  }
  if (!argv.length) return [null, "命令为空"];
  if (fromString) {
    for (const tok of argv) {
      if (CMD_META_CHARS.some((m) => tok.includes(m))) return [null, "不支持管道 / 重定向 / 命令串联：" + tok];
    }
  }
  const exe = exeName(argv[0]);
  if (CMD_DENY_EXES.has(exe)) return [null, "该命令被禁止执行：" + exe];
  if (!CMD_ALLOW_EXES.has(exe)) return [null, "只允许执行：" + ALLOW_EXES_SORTED.join("、")];
  const rest = argv.slice(1);
  const problem = cmdInlineError(exe, rest) || cmdScriptError(exe, rest, root);
  if (problem) return [null, problem];
  return [argv, ""];
}
/** strict 启动前补全可执行文件路径（Windows 的 npm.cmd 需要）。 */
function resolveArgv(argv: string[]): string[] {
  if (!argv.length) return argv;
  const exe = String(argv[0]);
  if (isAbsolute(exe)) return argv.slice();
  let found = "";
  try {
    const bun = (globalThis as { Bun?: { which?: (n: string) => string | null } }).Bun;
    const w = bun?.which?.(exe);
    if (typeof w === "string") found = w;
  } catch {
    /* ignore */
  }
  return found ? [found, ...argv.slice(1).map(String)] : argv.slice();
}
/** 拆 `|` 与每段末尾的重定向，逐段过白名单。 */
function pipePlan(cmd: string, root: unknown): [CmdSegment[] | null, string] {
  const segments: CmdSegment[] = [];
  for (let seg of String(cmd).split("|")) {
    seg = seg.trim();
    if (!seg) return [null, "管道两侧不能为空"];
    const m = /(>>?)\s*("[^"]+"|'[^']+'|\S+)\s*$/.exec(seg);
    let redirect = "";
    let target = "";
    if (m) {
      redirect = m[1];
      const rawTarget = stripQuotes(m[2].trim());
      seg = seg.slice(0, m.index).trim();
      try {
        target = resolvePath(root, rawTarget);
      } catch (e) {
        return [null, "重定向目标必须在沙箱内：" + (e as Error).message];
      }
    }
    if (seg.includes(">") || seg.includes("|")) return [null, "重定向只能出现在每一段的末尾：" + seg.slice(0, 80)];
    if (!seg) return [null, "重定向前面缺少命令"];
    if (/["'][^"']*[|>][^"']*["']/.test(seg)) return [null, "引号内不允许管道或重定向：" + seg.slice(0, 80)];
    const [argv, err] = cmdArgv({ argv: seg }, root);
    if (err) return [null, `第 ${segments.length + 1} 段：${err}`];
    segments.push({ argv: argv as string[], redirect, target });
  }
  return [segments, ""];
}
/** 把一条含管道 / 重定向的命令拆成可逐段校验的计划。 */
function shellPlan(cmd: string, root: unknown, shellMode: string): [CmdPlan | null, string] {
  // 换行在 shlexSplit 里只是空白、在真正 shell 里却是命令分隔符：先拒绝，避免校验与执行解析不一致
  if (/[\r\n\u0000]/.test(cmd)) return [null, "命令里不允许换行 / 控制字符：" + cmd.slice(0, 120)];
  for (const tok of ["`", "$(", "<", "%COMSPEC%"]) {
    if (cmd.includes(tok)) {
      return [null, `该模式不允许 '${tok}'：${cmd.slice(0, 120)}`];
    }
  }
  if (cmd.replace(/&&/g, "").includes("&")) return [null, "不支持后台执行符 &：" + cmd.slice(0, 120)];
  if (shellMode !== "trusted" && cmd.includes(";")) {
    return [null, "该模式不允许 ; 串联命令：" + cmd.slice(0, 120)];
  }
  if (root === null || root === undefined) return [null, "缺少沙箱根目录"];
  const parts = shellMode === "trusted"
    ? cmd.split(/\s*(?:&&|\|\||;)\s*/)
    : [cmd];
  const segments: CmdSegment[] = [];
  for (const part of parts) {
    if (!part.trim()) return [null, "命令串联处为空"];
    const [sub, err] = pipePlan(part.trim(), root);
    if (err) return [null, err];
    segments.push(...(sub as CmdSegment[]));
  }
  return [{ shell: true, cmd, segments, argv: null }, ""];
}
/** 把工具参数收敛成可执行计划（argv 直跑 / 交给 shell 解释）。 */
export function cmdPlan(argsIn: unknown, root: unknown = null, shellMode = "strict",): [CmdPlan | null, string] {
  const mode = normalizeShellMode(shellMode);
  const args = isDict(argsIn) ? argsIn : {};
  const raw = args["argv"];
  if (Array.isArray(raw) && raw.length) {
    const [argv, err] = cmdArgv(args, root);
    return err ? [null, err] : [{ shell: false, argv, cmd: "", segments: [] }, ""];
  }
  const cmd = argText(args);
  if (!cmd) return [null, "缺少 argv（命令与参数数组）"];
  if (mode === "strict") {
    const [argv, err] = cmdArgv(args, root);
    return err ? [null, err] : [{ shell: false, argv, cmd: "", segments: [] }, ""];
  }
  return shellPlan(cmd, root, mode);
}
/** 完全放权：命令原样执行，不做白名单 / 内联 / 管道校验。 */
export function cmdPlanUnrestricted(argsIn: unknown): [CmdPlan | null, string] {
  const args = isDict(argsIn) ? argsIn : {};
  const raw = args["argv"];
  if (Array.isArray(raw) && raw.length) {
    const argv = raw.map((x) => String(x)).filter((x) => x !== "");
    if (!argv.length) return [null, "命令为空"];
    return [{ shell: false, argv, cmd: "", segments: [] }, ""];
  }
  const cmd = argText(args);
  if (!cmd) return [null, "缺少 argv（命令与参数数组）"];
  return [{ shell: true, cmd, segments: [], argv: null }, ""];
}
/** 命令风险分级：readonly（只读）/ normal（跑代码）/ high（安装、联网、改历史）。 */
export function cmdKind(argv: string[]): "readonly" | "normal" | "high" {
  const exe = exeName(argv[0] ?? "");
  const rest = argv.slice(1).map((a) => String(a).toLowerCase());
  const sub = rest[0] ?? "";
  if (exe === "git") {
    if (CMD_GIT_READONLY.has(sub)) return "readonly";
    if (CMD_GIT_MEDIUM.has(sub)) return "normal";
    return "high";
  }
  if (exe === "npm" || exe === "npx") {
    if (["--version", "-v", "ls", "list", "view"].includes(sub)) return "readonly";
    if (exe === "npx" || CMD_NPM_HIGH.has(sub)) return "high";
    return "normal";
  }
  if (exe === "pip" || exe === "pip3") {
    if (["install", "uninstall", "download"].includes(sub)) return "high";
    return ["list", "show", "freeze", "--version", "-v"].includes(sub) ? "readonly" : "normal";
  }
  if (["python", "python3", "py", "node", "nodejs"].includes(exe)) {
    if (rest.length === 1 && ["--version", "-v", "-version"].includes(rest[0])) return "readonly";
    if (rest.includes("-m")) {
      const i = rest.indexOf("-m");
      const mod = i + 1 < rest.length ? rest[i + 1] : "";
      if (mod === "pip" || mod === "ensurepip") return "high";
      if (mod === "pytest" && rest.includes("--collect-only")) return "readonly";
    }
    return "normal";
  }
  if (exe === "pytest") return rest.includes("--collect-only") || rest.includes("--version") ? "readonly" : "normal";
  if (exe === "ruff") return rest.length && ["check", "--version"].includes(rest[0]) ? "readonly" : "normal";
  if (["pnpm", "yarn", "bun"].includes(exe)) {
    if (["install", "i", "add", "update", "upgrade", "publish", "link"].includes(sub)) return "high";
    return "normal";
  }
  if (exe === "go") {
    if (["get", "install"].includes(sub)) return "high";
    return "normal";
  }
  if (exe === "cargo") {
    if (["add", "install", "publish", "yank"].includes(sub)) return "high";
    return "normal";
  }
  if (["mvn", "mvnw", "gradle", "gradlew"].includes(exe)) return ["deploy", "publish"].includes(sub) ? "high" : "normal";
  if (exe === "dotnet") {
    if (["add", "restore", "nuget", "tool"].includes(sub)) return "high";
    return "normal";
  }
  return "normal";
}
/** 完全放权时仍需确认的高危 git 命令（覆盖工作区 / 改写历史）。 */
export function dangerousGit(plan: CmdPlan | null): boolean {
  if (!plan) return false;
  const argvs: string[][] = [];
  if (plan.argv) argvs.push(plan.argv.map(String));
  const cmd = String(plan.cmd ?? "");
  if (cmd) {
    for (const seg of cmd.split(/(?:&&|\|\||;|\||\r?\n)/)) {
      const toks = seg.trim().split(/\s+/).filter(Boolean);
      if (toks.length) argvs.push(toks);
    }
  }
  for (const argv of argvs) {
    if (argv.length && exeName(argv[0]) === "git" && cmdKind(argv) === "high") return true;
  }
  return false;
}
/** 透传给子进程的环境变量：名字里带 key/token/secret… 的一律不传。 */
export function cmdEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (CMD_ENV_DROP.test(k)) continue;
    env[k] = v;
  }
  env["PYTHONIOENCODING"] = "utf-8";
  env["PYTHONUTF8"] = "1";
  env["PYTHONUNBUFFERED"] = "1";
  delete env["NODE_OPTIONS"];
  return env;
}
/**
 * 子进程输出收集器：只保留头尾固定额度，避免长命令把整份输出堆进内存。
 * 未超限时 text() 与原文完全一致；超限时格式与 cleanOutput 的省略提示一致。
 */
export class OutputCollector {
  static readonly HEAD_MAX = 11800;
  static readonly TAIL_MAX = 7800;
  private head = "";
  private tail = "";
  private total = 0;
  push(text: string): void {
    const s = String(text ?? "");
    if (!s) return;
    this.total += s.length;
    let rest = s;
    if (this.head.length < OutputCollector.HEAD_MAX) {
      const take = OutputCollector.HEAD_MAX - this.head.length;
      if (rest.length <= take) {
        this.head += rest;
        return;
      }
      this.head += rest.slice(0, take);
      rest = rest.slice(take);
    }
    if (rest.length >= OutputCollector.TAIL_MAX) {
      this.tail = rest.slice(-OutputCollector.TAIL_MAX);
    } else {
      this.tail += rest;
      if (this.tail.length > OutputCollector.TAIL_MAX) this.tail = this.tail.slice(-OutputCollector.TAIL_MAX);
    }
  }
  get length(): number {
    return this.total;
  }
  text(): string {
    if (this.total <= this.head.length + this.tail.length) return this.head + this.tail;
    const omitted = this.total - this.head.length - this.tail.length;
    return this.head
      + `\n…（输出过长，中间省略 ${omitted} 字）…\n`
      + this.tail;
  }
}
/** 去 ANSI / 统一换行 / 头 12k + 尾 8k 截断。 */
export function cleanOutput(raw: string): string {
  if (!raw) return "";
  let text = raw.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
  text = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n").trim();
  if (text.length > CMD_MAX_OUTPUT) {
    const head = 12000;
    const tail = 8000;
    const cut = text.length - head - tail;
    text = text.slice(0, head) + `\n…（输出过长，中间省略 ${cut} 字）…\n` + text.slice(-tail);
  }
  return text;
}
/** 退出码 0 时过滤掉「假报错」行（失败时保留全部输出）。 */
function stripCmdNoise(text: string, returncode: number | null): string {
  if (returncode !== 0 || !text) return text;
  const lines = text.split(/\r\n|\r|\n/);
  const kept = lines.filter((ln) => {
    const low = ln.trim().toLowerCase();
    return !CMD_NOISE_PREFIXES.some((p) => low.startsWith(p));
  });
  return kept.length === lines.length ? text : kept.join("\n").trim();
}
/** 超时后连同子进程一起杀掉（否则 pytest / node 的子进程会残留）。 */
function killTree(pid: number | undefined): void {
  if (!pid) return;
  try {
    if (process.platform === "win32") {
      cpSpawn("taskkill", ["/T", "/F", "/PID", String(pid)], {
        stdio: "ignore", windowsHide: true,
      });
    } else {
      try {
        process.kill(-pid, "SIGKILL");
      } catch {
        process.kill(pid, "SIGKILL");
      }
    }
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      /* ignore */
    }
  }
}
/** 清洗模型给的 cwd 伪影（多余引号 / 尾随 ] } , ;）。 */
export function cleanCwd(raw: unknown): string {
  let s = String(raw ?? ".").trim();
  for (let i = 0; i < 2; i++) {
    s = s.trim().replace(/^["'`]+|["'`]+$/g, "").replace(/[ \]},;]+$/g, "");
  }
  return s || ".";
}
/** 命令参数里直接点名了密钥文件 → 返回相对路径（否则空串）。 */
function cmdSecretHit(root: unknown, argsIn: unknown): string {
  const args = isDict(argsIn) ? argsIn : {};
  const raw = args["argv"];
  let toks: string[];
  if (Array.isArray(raw) && raw.length) {
    toks = raw.map((x) => String(x));
  } else {
    const cmd = typeof raw === "string"
      ? raw
      : String(args["cmd"] || args["command"] || "");
    try {
      toks = shlexSplit(cmd);
    } catch {
      toks = cmd.split(/\s+/);
    }
  }
  for (const tok of toks) {
    const t = String(tok).trim().replace(/^["']+|["']+$/g, "");
    if (!isSecretPath(t)) continue;
    if (isAbsolute(t)) return relPath(root, t);
    let rel = t.replace(/\\/g, "/");
    while (rel.startsWith("./")) rel = rel.slice(2);
    return rel;
  }
  return "";
}
/** 从单个参数里取出「可能是路径」的值（支持 --out=path 形式）。 */
function pathToken(tok: unknown): string {
  let s = String(tok ?? "").trim().replace(/^["']+|["']+$/g, "");
  if (!s) return "";
  if (s.includes("=") && !s.startsWith("\\\\") && !s.startsWith("/") && !/^[A-Za-z]:[\\/]/.test(s)) {
    s = s.split("=").slice(1).join("=").trim().replace(/^["']+|["']+$/g, "");
  }
  if (!s || s.length > 400) return "";
  if (/^[A-Za-z]:[\\/]/.test(s) || s.startsWith("\\\\")) return s;
  if (s.startsWith("..") || s.includes("/..") || s.includes("\\..")) return s;
  return "";
}
/** 命令参数里指向沙箱外的路径（供「越界需要授权」使用）。 */
export function outsidePaths(sandbox: unknown, argsIn: unknown, plan: CmdPlan | null = null, shellMode = "standard",
  text: string | null = null,): string[] {
  const a = isDict(argsIn) ? argsIn : {};
  let tokens: string[] = [];
  if (text !== null && text !== undefined) {
    try {
      tokens = shlexSplit(String(text));
    } catch {
      tokens = [];
    }
  } else {
    let p = plan;
    if (!p) {
      const [pp, err] = cmdPlan(a, sandbox, shellMode);
      if (err) return [];
      p = pp;
    }
    if (!p) return [];
    if (p.shell) {
      for (const seg of p.segments) tokens.push(...seg.argv);
      if (p.cmd) {
        try {
          tokens.push(...shlexSplit(p.cmd));
        } catch {
          /* ignore */
        }
      }
    } else {
      tokens.push(...(p.argv ?? []));
    }
  }
  const root = realPath(String(sandbox ?? ""));
  const out: string[] = [];
  for (const tok of tokens) {
    const val = pathToken(tok);
    if (!val) continue;
    try {
      resolvePath(sandbox, val);
      continue;
    } catch (e) {
      if (!(e instanceof SandboxError) || !String(e.message).includes("越出沙箱")) continue;
    }
    const p = realPath(isAbsolute(val) ? val : join(root, val));
    if (!out.includes(p)) out.push(p);
  }
  return out;
}
interface RunCommandOptions {
  shellMode?: string;
  unrestricted?: boolean;
  stop?: { isSet(): boolean } | null;
  /** 设置里的默认超时（0 表示不限，调用方按 -1 传入） */
  defaultTimeout?: number;
  onOutput?: ((chunk: string) => void) | null;
  /** OS 沙箱回落普通执行时的提示（每条进程只提示一次）。 */
  warn?: ((message: string) => void) | null;
}
let osSandboxWarned = false;
function warnUnisolated(warn?: ((message: string) => void) | null): void {
  if (osSandboxWarned || !warn) return;
  osSandboxWarned = true;
  try {
    warn("[sandbox] OS 沙箱未启用，已退回普通执行；可在配置里关闭 agent_os_sandbox 跳过这项检查");
  } catch {
    /* 提示失败不能影响命令 */
  }
}
/** 在沙箱内执行一条前台命令，返回结果文本（对齐 _t_run_command）。 */
export async function runCommand(sandbox: unknown, argsIn: unknown, opts: RunCommandOptions = {},): Promise<string> {
  try {
    return await withCommandSlot(opts.stop, () => runCommandInner(sandbox, argsIn, opts));
  } catch (e) {
    if (e instanceof CommandGateAbort) return "⏹ 已按你的要求终止命令（排队中已取消）。";
    throw e;
  }
}
async function runCommandInner(sandbox: unknown, argsIn: unknown, opts: RunCommandOptions = {},): Promise<string> {
  const args = isDict(argsIn) ? argsIn : {};
  const root = cleanSandbox(sandbox);
  const [plan, err] = opts.unrestricted
    ? cmdPlanUnrestricted(args)
    : cmdPlan(args, sandbox, opts.shellMode ?? SHELL_DEFAULT);
  if (err || !plan) return "❌ " + (err || "命令为空");
  const display = plan.shell ? String(plan.cmd ?? "") : (plan.argv ?? []).join(" ");
  // 秘密文件护栏：命令直接点名 .env / 私钥这类文件时不执行
  const sec = cmdSecretHit(root, args);
  if (sec && !secretAllowed(root, [sec])) return secretDenyText(sec);
  let workdir: string;
  try {
    workdir = resolvePath(sandbox, cleanCwd(args["cwd"]));
  } catch (e) {
    return "❌ " + (e as Error).message;
  }
  if (!isDir(workdir)) return "❌ 工作目录不存在：" + relDisplay(root, workdir);
  let timeout = toInt(args["timeout"] || opts.defaultTimeout || CMD_DEFAULT_TIMEOUT, CMD_DEFAULT_TIMEOUT);
  if (timeout < 0) timeout = 0;                       // -1 = 不限：等到它自己结束，或用户点停止
  else if (timeout === 0) timeout = CMD_DEFAULT_TIMEOUT;
  else timeout = Math.min(timeout, CMD_MAX_TIMEOUT);
  const t0 = Date.now();
  // OS 级沙箱（agent_os_sandbox）：Windows 上把命令关进 AppContainer。
  // 容器 / 授权不可用时由 sandboxWin 明确回落普通子进程，不假装隔离成功。
  if (process.platform === "win32") {
    let osSandbox = true;
    try {
      osSandbox = loadConfig()["agent_os_sandbox"] !== false;
    } catch {
      /* 读不到配置时保持默认开启 */
    }
    if (osSandbox && sandboxWin.available()) {
      try {
        const res = await sandboxWin.runRestricted(plan.shell ? [] : (plan.argv ?? []), workdir, {
            env: cmdEnv(), timeout, stop: opts.stop ?? null, onLine: opts.onOutput ?? null,
            shellCmd: plan.shell ? display : null,
          },);
        if (!res.isolated) warnUnisolated(opts.warn);
        const body = cleanOutput(res.output);
        // sandboxWin.run 里停止只回 -1（不带 stopped 标记），这里按 stop 标志还原语义
        if (res.stopped || (res.code === -1 && opts.stop?.isSet())) {
          return `⏹ 已按你的要求终止命令。\n命令：${display}\n${body}`;
        }
        const used = (Date.now() - t0) / 1000;
        const verdict = res.code === 0 ? "成功" : "失败";
        const head = `命令：${display}\n工作目录：${relDisplay(root, workdir)}`
          + `\n结论：${verdict}（退出码：${res.code ?? -1}，用时 ${used.toFixed(1)}s）`;
        return head + (body ? "\n输出：\n" + stripCmdNoise(body, res.code) : "\n输出：（空）");
      } catch (e) {
        const msg = (e as Error).message || String(e);
        if (msg.includes("超时")) {
          return `❌ 命令超时（${timeout}s）已被终止。\n命令：${display}`;
        }
        return "❌ " + msg;
      }
    }
  }
  const exe = plan.shell
    ? (process.env.ComSpec || (process.platform === "win32" ? "cmd.exe" : "/bin/sh"))
    : resolveArgv(plan.argv ?? [])[0];
  const argv = plan.shell
    ? (process.platform === "win32" ? ["/d", "/c", display] : ["-c", display])
    : resolveArgv(plan.argv ?? []).slice(1);
  const output = new OutputCollector();
  const decoder = new TextDecoder("utf-8");
  const onData = (buf: Buffer): void => {
    const text = decoder.decode(buf, { stream: true });
    if (!text) return;
    output.push(text);
    try {
      opts.onOutput?.(text);
    } catch {
      /* 推流失败不能影响命令 */
    }
  };
  let child: ChildProcess;
  try {
    child = cpSpawn(exe, argv, {
      cwd: workdir, env: cmdEnv(), windowsHide: true,
      // POSIX 下自成进程组，超时/停止时 process.kill(-pid) 才能真正杀掉孙进程
      detached: process.platform !== "win32", stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (e) {
    return "❌ 无法启动命令：" + (e as Error).message;
  }
  child.stdout?.on("data", onData);
  child.stderr?.on("data", onData);
  const spawnErr = await new Promise<Error | null>((resolve) => {
    let done = false;
    child.once("spawn", () => {
      if (!done) {
        done = true;
        resolve(null);
      }
    });
    child.once("error", (e) => {
      if (!done) {
        done = true;
        resolve(e);
      }
    });
  });
  if (spawnErr) {
    const code = (spawnErr as NodeJS.ErrnoException).code;
    const shown = plan.shell ? display : (plan.argv?.[0] ?? display);
    if (code === "ENOENT") {
      return `❌ 找不到命令：${shown}（可能没装，或不在 PATH 里）`;
    }
    return "❌ 无法启动命令：" + spawnErr.message;
  }
  // 外联审计（只观察，不拦截）：采集失败静默，绝不影响命令本身
  let audit: NetWatcher | null = null;
  try {
    if (process.platform === "win32" && loadConfig()["agent_net_audit"] !== false) {
      audit = new NetWatcher(child.pid ?? 0).start();
    }
  } catch {
    audit = null;
  }
  const auditTail = (): string => {
    if (!audit) return "";
    const note = netSummary(audit.stop());
    audit = null;
    return note ? "\n\n【外联审计】" + note : "";
  };
  const deadline = timeout ? t0 + timeout * 1000 : null;
  let killReason = "";
  let code: number | null = null;
  let closed = false;
  child.once("close", (c) => {
    code = c;
    closed = true;
  });
  while (!closed) {
    if (opts.stop?.isSet()) killReason = "stop";
    else if (deadline !== null && Date.now() >= deadline) killReason = "timeout";
    if (killReason) {
      killTree(child.pid);
      const until = Date.now() + 5000;
      while (!closed && Date.now() < until) await sleep(100);
      break;
    }
    await sleep(100);
  }
  output.push(decoder.decode());
  let body = cleanOutput(output.text());
  if (killReason === "stop") {
    return `⏹ 已按你的要求终止命令。\n命令：${display}\n${body}${auditTail()}`;
  }
  if (killReason === "timeout") {
    return `❌ 命令超时（${timeout}s）已被终止。\n命令：${display}\n${body}${auditTail()}`;
  }
  body = stripCmdNoise(body, code);
  const used = (Date.now() - t0) / 1000;
  const verdict = code === 0 ? "成功" : "失败";
  const head = `命令：${display}\n工作目录：${relDisplay(root, workdir)}`
    + `\n结论：${verdict}（退出码：${code ?? -1}，用时 ${used.toFixed(1)}s）`;
  return head + (body ? "\n输出：\n" + body : "\n输出：（空）") + auditTail();
}
/** 展示用相对路径：沙箱根返回 "."（对齐 os.path.relpath）。 */
function relDisplay(root: unknown, p: string): string {
  return relPath(root, p) || ".";
}
// ------------------------------------------------------------ run_script
export interface ScriptStats {
  calls: number;
  seconds: number;
  aborted: boolean;
  exit_code: number;
  ok: boolean;
}
export interface RunScriptOptions {
  /** 用户点停止 / 超时中断。 */
  stop?: { isSet(): boolean } | null;
  /** 脚本日志（gm.log）实时推给前端。 */
  emit?: (obj: Dict) => void;
  /** 会话 id：脚本内写入登记撤销快照用。 */
  sid?: string;
  /** 完全放权（approval_mode=full）：脚本内写 / 命令不再看设置开关。 */
  unrestricted?: boolean;
  /** 覆盖「允许脚本写入」（工作流 script 节点用）；缺省按放权 / 设置开关。 */
  allowWrite?: boolean;
  /** 覆盖「允许脚本执行命令」；缺省按放权 / 设置开关。 */
  allowCmd?: boolean;
  /** 脚本内写 / 命令的审批回调，由主循环注入（与 run_command 共用一套判定）。 */
  approveTool?: (tool: string, args: Dict) => [boolean, string] | Promise<[boolean, string]>;
  /** 覆盖脚本超时（秒）；缺省用 args.timeout。 */
  timeout?: unknown;
  /** 可注入的 Python 进程创建 / 工具执行器（单测用）。 */
  deps?: CodeDeps;
}
function emptyScriptStats(): ScriptStats {
  return { calls: 0, seconds: 0, aborted: false, exit_code: 0, ok: false };
}
/** run_script 入口：统一经过脚本并发闸（内部命令走命令池）。 */
export async function runScript(sandboxIn: unknown, argsIn: unknown, opts: RunScriptOptions = {},
): Promise<[string, ScriptStats]> {
  try {
    return await withScriptSlot(opts.stop, () => runScriptInner(sandboxIn, argsIn, opts));
  } catch (e) {
    if (e instanceof CommandGateAbort) {
      return ["⏹ 已按你的要求终止脚本（排队中已取消）。", {...emptyScriptStats(), aborted: true,
      }];
    }
    throw e;
  }
}
/**
 * run_script：模型写一段 Python 脚本批量编排工具调用（对齐 code_mode.run）。
 *
 * 脚本执行必须是真的 Python（gm 桥接模块是 Python 源码），所以这里不伪装纯 JS：
 * 缺省由 codeMode 起 `python -u script.py`；单测可通过 deps.spawn 注入假进程。
 * 写文件 / 执行命令仍受设置开关与审批回调双重约束。
 */
async function runScriptInner(sandboxIn: unknown, argsIn: unknown, opts: RunScriptOptions = {},
): Promise<[string, ScriptStats]> {
  const args = isDict(argsIn) ? argsIn : {};
  const code = String(args["code"] ?? "");
  if (!code.trim()) return ["❌ run_script：code 为空", emptyScriptStats()];
  const sandbox = cleanSandbox(sandboxIn);
  if (!sandbox) return ["❌ run_script：需要先设置 Agent 沙箱目录", emptyScriptStats()];
  let allowWrite = opts.unrestricted === true;
  let allowCmd = opts.unrestricted === true;
  try {
    const cfg = loadConfig();
    allowWrite = allowWrite || cfg["code_mode_allow_write"] === true;
    allowCmd = allowCmd || cfg["code_mode_allow_cmd"] === true;
  } catch {
    /* 配置读不到时按只读处理 */
  }
  if (opts.allowWrite !== undefined) allowWrite = Boolean(opts.allowWrite);
  if (opts.allowCmd !== undefined) allowCmd = Boolean(opts.allowCmd);
  // 动态导入：codeMode 静态依赖 exec.runCommand，避免模块初始化时的循环引用。
  const cm = await import("../codeMode.ts");
  return cm.run(sandbox, code, {
    caps: { sid: opts.sid, approveTool: opts.approveTool, allowOutside: true }, stop: opts.stop ?? null, emit: opts.emit,
    timeout: opts.timeout ?? args["timeout"] ?? 0, allowWrite, allowCmd, allowOutside: true, deps: opts.deps,
  });
}
// -------------------------------------------------- run_workflow_script
/**
 * wf 桥接模块（对齐 app/workflow_script.py 的 _WF_BRIDGE_SRC）。
 * 脚本里 import wf 后可用 call / parallel / workflow / agent / agents / pipeline / log。
 */
const WF_BRIDGE_SRC = `
import itertools
import json
import os
import sys
import threading

_LOCK = threading.Lock()
_IDS = itertools.count(1)

class ToolError(RuntimeError):
    def __init__(self, message, code="TOOL_FAILED", tool=""):
        super().__init__(message)
        self.code = code
        self.tool = tool

def _send(obj):
    with _LOCK:
        sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\\n")
        sys.stdout.flush()

def _wait(rid, kind):
    while True:
        line = sys.stdin.readline()
        if not line:
            raise RuntimeError("wf bridge closed")
        obj = json.loads(line)
        if obj.get("type") == kind and obj.get("id") == rid:
            return obj

def _catalog():
    try:
        p = os.path.join(os.path.dirname(__file__), "tools.json")
        with open(p, "r", encoding="utf-8") as f:
            return json.load(f).get("tools") or []
    except Exception:
        return []

def tools():
    return _catalog()

def help(name):
    for it in _catalog():
        if str(it.get("name") or "") == str(name):
            return it
    return {}

def log(*parts):
    _send({"type": "log", "text": " ".join(str(p) for p in parts)})

def call(tool, **kwargs):
    rid = next(_IDS)
    _send({"type": "call", "id": rid, "tool": str(tool), "args": kwargs})
    obj = _wait(rid, "result")
    if not obj.get("ok"):
        raise ToolError(obj.get("error") or "tool failed",
                        obj.get("code") or "TOOL_FAILED", str(tool))
    return obj.get("result") or ""

def _parallel(calls, workers=4, detail=False):
    items = []
    for it in calls or []:
        if isinstance(it, (list, tuple)) and it:
            items.append({"tool": str(it[0]),
                          "args": it[1] if len(it) > 1 and isinstance(it[1], dict) else {}})
        elif isinstance(it, dict):
            items.append({"tool": str(it.get("tool") or ""),
                          "args": it.get("args") or {}})
    rid = next(_IDS)
    _send({"type": "parallel", "id": rid, "calls": items,
           "workers": int(workers or 4)})
    obj = _wait(rid, "results")
    rows = obj.get("items") or []
    if detail:
        return rows
    return [(it.get("result") or "") if it.get("ok") else None for it in rows]

def parallel(calls, workers=4):
    return _parallel(calls, workers=workers, detail=False)

def parallel_detail(calls, workers=4):
    return _parallel(calls, workers=workers, detail=True)

def _workflow(spec, detail=False):
    rid = next(_IDS)
    _send({"type": "workflow", "id": rid, "spec": spec})
    obj = _wait(rid, "workflow_result")
    if not obj.get("ok"):
        raise ToolError(obj.get("error") or "workflow failed",
                        obj.get("code") or "WORKFLOW_FAILED", "workflow")
    return (obj.get("data") or {}) if detail else (obj.get("text") or "")

def workflow(spec):
    return _workflow(spec, detail=True)

def workflow_text(spec):
    return _workflow(spec, detail=False)

def _agents(payload):
    rid = next(_IDS)
    _send({"type": "agents", "id": rid, "payload": payload})
    obj = _wait(rid, "agents_result")
    if not obj.get("ok"):
        raise ToolError(obj.get("error") or "agents failed",
                        obj.get("code") or "AGENTS_FAILED", "agents")
    return obj.get("text") or ""

def agent(name, task, goal="", verify=False):
    """跑一个命名子代理，返回结论文本（写权限跟随代理定义，写入仍走审批）。"""
    return _agents({"agents": [{"agent": str(name), "task": str(task)}],
                    "goal": str(goal or ""), "verify": bool(verify)})

def agents(items, goal="", verify=False):
    """并行跑多个命名子代理；items 形如 [{"agent": "reviewer", "task": "..."}]。"""
    return _agents({"agents": items, "goal": str(goal or ""),
                    "verify": bool(verify)})

def pipeline(names, task, goal=""):
    """串行交接：上一阶段的结论作为下一阶段的背景。"""
    return _agents({"pipeline": [str(x) for x in (names or [])],
                    "task": str(task), "goal": str(goal or "")})
`;
import { isDict, isDir, isFile } from "@gm/shared/util";
const WF_DEFAULT_TIMEOUT = 300;
const WF_MAX_TIMEOUT = 600;
const WF_MAX_WORKFLOWS = 16;
const WF_MAX_AGENT_CALLS = 8;
export interface WorkflowScriptStats extends ScriptStats {
  workflows: number;
  agents: number;
}
export interface RunWorkflowScriptOptions extends RunScriptOptions {
  /** 预算：code_max_calls / workflow_script_max / agent_script_agent_calls。 */
  caps?: Dict;
  /** 脚本内 wf.workflow(spec)：未接线时明确回 WORKFLOW_UNAVAILABLE。 */
  runWorkflow?: ((spec: Dict) => Dict | Promise<Dict>) | null;
  /** 脚本内 wf.agent / wf.agents / wf.pipeline：未接线时明确回 AGENT_UNAVAILABLE。 */
  runAgents?: ((payload: Dict) => Dict | Promise<Dict>) | null;
}
function emptyWorkflowStats(): WorkflowScriptStats {
  return {
    calls: 0, workflows: 0, agents: 0, seconds: 0, aborted: false, exit_code: 0, ok: false,
  };
}
/** wf 桥接目录：写 wf.py（内容变化时）与 tools.json。 */
function ensureWfBridge(catalog: Dict[] | null, dir?: string): string {
  const d = dir || join(tmpdir(), "gm_wf_bridge");
  try {
    mkdirSync(d, { recursive: true });
    const p = join(d, "wf.py");
    let old = "";
    try {
      old = readFileSync(p, "utf8");
    } catch {
      old = "";
    }
    if (old !== WF_BRIDGE_SRC) writeFileSync(p, WF_BRIDGE_SRC, "utf8");
  } catch {
    /* 写不进去时由子进程报 ImportError，父进程仍可继续 */
  }
  if (catalog !== null) {
    try {
      writeFileSync(join(d, "tools.json"), JSON.stringify({ tools: catalog }), "utf8");
    } catch {
      /* ignore */
    }
  }
  return d;
}
/** 工作流结果 → 人话摘要（对齐 workflow_script._wf_text）。 */
function wfText(resIn: unknown): string {
  const res = isDict(resIn) ? resIn : {};
  const steps = Array.isArray(res["steps"]) ? (res["steps"] as unknown[]) : [];
  const lines = [`工作流 ${String(res["id"] ?? "?")}：${String(res["status"] ?? "?")}`];
  for (const st of steps.slice(0, 20)) {
    if (!isDict(st)) continue;
    const out = String(st["output"] ?? st["error"] ?? "").replace(/\n/g, " ").slice(0, 160);
    lines.push(`- ${String(st["id"] ?? "?")} [${String(st["status"] ?? "?")}] ${out}`);
  }
  if (res["error"]) lines.push("错误：" + String(res["error"]).slice(0, 300));
  return lines.join("\n");
}
const WF_QUEUE_TIMEOUT = Symbol("wf_timeout");
/** 极简异步队列：对齐 Python queue.Queue.get(timeout)。 */
class WfQueue<T> {
  private items: T[] = [];
  private waiters: Array<(v: T | typeof WF_QUEUE_TIMEOUT) => void> = [];
  push(value: T): void {
    const waiter = this.waiters.shift();
    if (waiter) waiter(value);
    else this.items.push(value);
  }
  get(timeoutMs: number): Promise<T | typeof WF_QUEUE_TIMEOUT> {
    if (this.items.length) return Promise.resolve(this.items.shift() as T);
    return new Promise((resolve) => {
      let done = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const waiter = (value: T | typeof WF_QUEUE_TIMEOUT): void => {
        if (done) return;
        done = true;
        if (timer) clearTimeout(timer);
        resolve(value);
      };
      timer = setTimeout(() => {
        if (done) return;
        const idx = this.waiters.indexOf(waiter);
        if (idx >= 0) this.waiters.splice(idx, 1);
        done = true;
        resolve(WF_QUEUE_TIMEOUT);
      }, Math.max(1, Math.trunc(timeoutMs)));
      this.waiters.push(waiter);
    });
  }
}
/**
 * run_workflow_script：脚本里编排工具调用（对齐 workflow_script.run）。
 *
 * 复用 codeMode 的护栏源码 / 最小环境 / 工具目录 / Python 进程抽象，
 * 只把 gm 桥接换成 wf 桥接；wf 协议里的 workflow / agents 由调用方注入，
 * 未接线时像 Python 一样明确回 *_UNAVAILABLE，而不是假装成功。
 */
export async function runWorkflowScript(sandboxIn: unknown, argsIn: unknown, opts: RunWorkflowScriptOptions = {},
): Promise<[string, WorkflowScriptStats]> {
  const args = isDict(argsIn) ? argsIn : {};
  let code = String(args["code"] ?? "");
  if (!code.trim()) return ["❌ run_workflow_script：code 为空", emptyWorkflowStats()];
  if (!/^\s*(?:import\s+wf\b|from\s+wf\s+import\b)/m.test(code)) code = "import wf  # run_workflow_script 自动注入\n" + code;
  const sandbox = cleanSandbox(sandboxIn);
  if (!sandbox) return ["❌ run_workflow_script：需要先设置 Agent 沙箱目录", emptyWorkflowStats()];
  let allowWrite = opts.unrestricted === true;
  let allowCmd = opts.unrestricted === true;
  try {
    const cfg = loadConfig();
    allowWrite = allowWrite || cfg["code_mode_allow_write"] === true;
    allowCmd = allowCmd || cfg["code_mode_allow_cmd"] === true;
  } catch {
    /* 配置读不到时按只读处理 */
  }
  if (opts.allowWrite !== undefined) allowWrite = Boolean(opts.allowWrite);
  if (opts.allowCmd !== undefined) allowCmd = Boolean(opts.allowCmd);
  // 动态导入：codeMode 静态依赖 exec.runCommand，避免模块初始化时的循环引用。
  const cm = await import("../codeMode.ts");
  const rt = await import("./runTool.ts");
  const deps: CodeDeps = opts.deps ?? {};
  const caps = opts.caps ?? {};
  let timeout = toInt(opts.timeout ?? args["timeout"], 0) || WF_DEFAULT_TIMEOUT;
  timeout = Math.max(1, Math.min(timeout, WF_MAX_TIMEOUT));
  const allowed = new Set<string>(cm.ALLOWED_TOOLS);
  if (allowWrite) for (const t of WRITE_TOOLS) allowed.add(t);
  if (allowCmd) for (const t of cm.RUN_TOOLS) allowed.add(t);
  let maxCalls = toInt(caps["code_max_calls"], 0) || cm.MAX_CALLS;
  if (maxCalls < 0) maxCalls = cm.MAX_CALLS;
  let maxWf = toInt(caps["workflow_script_max"], 0) || WF_MAX_WORKFLOWS;
  maxWf = Math.max(1, maxWf);
  let maxAgents = caps["agent_script_agent_calls"] === undefined || caps["agent_script_agent_calls"] === null
    ? WF_MAX_AGENT_CALLS
    : toInt(caps["agent_script_agent_calls"], WF_MAX_AGENT_CALLS);
  if (maxAgents < 0) maxAgents = WF_MAX_AGENT_CALLS;
  const catalog = deps.catalog !== undefined ? deps.catalog : cm.toolCatalog(allowed);
  const bridge = ensureWfBridge(catalog, deps.bridgeDir);
  let work = "";
  try {
    mkdirSync(deps.workRoot || tmpdir(), { recursive: true });
    work = mkdtempSync(join(deps.workRoot || tmpdir(), "gm_wf_run_"));
  } catch (e) {
    return [`❌ run_workflow_script：创建临时目录失败：${(e as Error).message}`,
      emptyWorkflowStats()];
  }
  const script = join(work, "script.py");
  code = cm.GUARD_SRC + "\n" + code;
  try {
    writeFileSync(script, code, "utf8");
  } catch (e) {
    rmSync(work, { recursive: true, force: true });
    return [`❌ run_workflow_script：写入脚本失败：${(e as Error).message}`,
      emptyWorkflowStats()];
  }
  const python = deps.python || process.env["GM_PYTHON"] || "python";
  const env = cm.cleanEnv(bridge, sandbox, allowWrite, allowCmd, true, [work]);
  const spawnFn = deps.spawn ?? cm.spawnPythonProcess;
  let proc: CodeProcess;
  try {
    proc = await spawnFn({ argv: [python, "-u", script], cwd: sandbox, env, script });
  } catch (e) {
    rmSync(work, { recursive: true, force: true });
    return [`❌ run_workflow_script：启动失败：${(e as Error).message}`,
      emptyWorkflowStats()];
  }
  const queue = new WfQueue<CodeProcEvent>();
  const outputs: string[] = [];
  const errors: string[] = [];
  const calls: Array<{ tool: string; ok: boolean; brief: string }> = [];
  const workflows: Array<[string, string, number]> = [];
  const agentCalls: Array<[string[], boolean]> = [];
  const t0 = Date.now() / 1000;
  let aborted = false;
  let doneStreams = 0;
  proc.onEvent((ev) => queue.push(ev));
  const reply = (obj: Dict): void => {
    try {
      proc.write(JSON.stringify(obj) + "\n");
    } catch {
      /* 进程已退出 */
    }
  };
  const execTool = async (tool: string, a: Dict): Promise<[boolean, string, string]> => {
    if (!allowed.has(tool)) {
      return [false,
        `❌ 不允许在脚本里调用 ${tool}（本次脚本允许：${[...allowed].sort().join("、")}）`,
        "TOOL_NOT_ALLOWED"];
    }
    try {
      const gate = opts.approveTool;
      if (gate && (WRITE_TOOLS.has(tool) || cm.RUN_TOOLS.has(tool) || cm.SHELL_TOOLS.has(tool))) {
        const [ok, why] = await gate(tool, a);
        if (!ok) return [false, `❌ 脚本内 ${tool} 未获批准：${why || "用户拒绝"}`, "TOOL_DENIED"];
      }
      let text: string;
      if (cm.RUN_TOOLS.has(tool)) {
        text = await runCommand(sandbox, a);
      } else if (cm.SHELL_TOOLS.has(tool)) {
        text = "❌ run_workflow_script 内暂不支持持久 shell（shell）；请用 run_command。";
      } else if (tool === "check_code") {
        const { runExtraTool } = await import("./extraTools.ts");
        const res = await runExtraTool(sandbox, tool, a);
        text = res?.text ?? "❌ check_code 执行失败";
      } else if (WRITE_TOOLS.has(tool)) {
        const res = runWriteTool(sandbox, tool, a);
        if (res) {
          text = res.text;
          if (res.undo && opts.sid) {
            try {
              registerUndo(opts.sid, res.undo, tool, sandbox);
            } catch {
              /* ignore */
            }
          }
        } else {
          text = `❌ 【工具错误】NOT_FOUND\n原因：未知工具：${tool}`;
        }
      } else {
        text = rt.runReadTool(sandbox, tool, a);
      }
      const ok = !text.replace(/^\s+/, "").startsWith("❌");
      return [ok, text, ok ? "" : "TOOL_FAILED"];
    } catch (e) {
      return [false, `❌ ${tool} 执行失败：${(e as Error).message ?? e}`, "TOOL_ERROR"];
    }
  };
  const runOne = async (tool: string, a: Dict): Promise<Dict> => {
    const [ok, text, code] = await execTool(tool, a);
    return { tool, ok, text, result: text, code, error: ok ? "" : text };
  };
  const execParallel = async (items: Array<{ tool: string; args: Dict }>, workers: number,): Promise<Dict[]> => {
    if (!items.length) return [];
    if (items.some((it) => !cm.ALLOWED_TOOLS.has(it.tool))) {
      const out: Dict[] = [];
      for (const it of items) out.push(await runOne(it.tool, it.args));
      return out;
    }
    const limit = Math.min(Math.max(1, workers), items.length, cm.MAX_PARALLEL);
    const out: Dict[] = new Array(items.length);
    let next = 0;
    const worker = async (): Promise<void> => {
      while (next < items.length) {
        const idx = next;
        next += 1;
        const it = items[idx] as { tool: string; args: Dict };
        out[idx] = await runOne(it.tool, it.args);
      }
    };
    await Promise.all(Array.from({ length: limit }, () => worker()));
    return out;
  };
  while (doneStreams < 2) {
    if (opts.stop?.isSet()) {
      aborted = true;
      break;
    }
    if (Date.now() / 1000 - t0 > timeout) {
      aborted = true;
      break;
    }
    const ev = await queue.get(200);
    if (ev === WF_QUEUE_TIMEOUT) continue;
    if (ev.type === "stdout_end" || ev.type === "stderr_end") {
      doneStreams += 1;
      continue;
    }
    if (ev.type === "error") {
      errors.push(`⚠ 读取失败：${ev.error.message}`);
      continue;
    }
    if (ev.type === "stderr") {
      if (ev.line.trim()) errors.push(ev.line);
      continue;
    }
    const line = ev.line;
    if (!line.trim()) continue;
    let obj: Dict | null = null;
    if (line.startsWith("{")) {
      try {
        const parsed: unknown = JSON.parse(line);
        obj = isDict(parsed) ? parsed : null;
      } catch {
        obj = null;
      }
    }
    if (obj && obj["type"] === "call") {
      const tool = String(obj["tool"] ?? "");
      const a = isDict(obj["args"]) ? obj["args"] : {};
      if (maxCalls && calls.length >= maxCalls) {
        reply({
          type: "result", id: obj["id"], ok: false, code: "TOOL_BUDGET",
          error: `工具调用超过上限 ${maxCalls} 次`,
        });
        continue;
      }
      const [ok, text, code] = await execTool(tool, a);
      calls.push({ tool, ok, brief: cm.clipText(text.split(/\s+/).filter(Boolean).join(" "), 80) });
      reply({ type: "result", id: obj["id"], ok, code, result: text });
      continue;
    }
    if (obj && obj["type"] === "parallel") {
      const rawItems = Array.isArray(obj["calls"]) ? (obj["calls"] as unknown[]) : [];
      const items: Array<{ tool: string; args: Dict }> = [];
      for (const it of rawItems) {
        if (!isDict(it)) continue;
        items.push({
          tool: String(it["tool"] ?? ""), args: isDict(it["args"]) ? it["args"] : {},
        });
      }
      const workers = Math.max(1, Math.min(toInt(obj["workers"], 4), cm.MAX_PARALLEL));
      // 批量调用同样受 maxCalls 预算约束：超出的部分直接回 TOOL_BUDGET，不执行
      const remaining = maxCalls > 0 ? Math.max(0, maxCalls - calls.length) : items.length;
      const rows = await execParallel(items.slice(0, remaining), workers);
      for (const it of rows) {
        calls.push({
          tool: String(it["tool"] ?? ""), ok: Boolean(it["ok"]),
          brief: cm.clipText(String(it["text"] ?? "").split(/\s+/).filter(Boolean).join(" "), 80),
        });
      }
      if (items.length > remaining) {
        const over = `工具调用超过上限 ${maxCalls} 次`;
        for (let k = remaining; k < items.length; k += 1) {
          rows.push({
            tool: items[k].tool, ok: false, text: over, result: over, code: "TOOL_BUDGET", error: over,
          });
        }
      }
      reply({ type: "results", id: obj["id"], items: rows });
      continue;
    }
    if (obj && obj["type"] === "workflow") {
      const spec = isDict(obj["spec"]) ? obj["spec"] : {};
      if (workflows.length >= maxWf) {
        reply({
          type: "workflow_result", id: obj["id"], ok: false,
          code: "WORKFLOW_BUDGET", error: `工作流次数超过上限 ${maxWf}`,
        });
        continue;
      }
      const fn = opts.runWorkflow;
      if (typeof fn !== "function") {
        reply({
          type: "workflow_result", id: obj["id"], ok: false, code: "WORKFLOW_UNAVAILABLE", error: "当前环境不支持在脚本里运行工作流",
        });
        continue;
      }
      let res: Dict;
      try {
        res = (await fn(spec)) || {};
      } catch (e) {
        res = { ok: false, status: "failed", error: (e as Error).message };
      }
      workflows.push([String(res["id"] ?? "?"), String(res["status"] ?? "?"),
        Array.isArray(res["steps"]) ? (res["steps"] as unknown[]).length : 0, ]);
      const ok = Boolean(res["ok"]);
      reply({
        type: "workflow_result", id: obj["id"], ok, text: wfText(res), data: res, code: ok ? "" : "WORKFLOW_FAILED",
        error: ok ? "" : String(res["error"] ?? ""),
      });
      continue;
    }
    if (obj && obj["type"] === "agents") {
      const payload = isDict(obj["payload"]) ? obj["payload"] : {};
      if (maxAgents > 0 && agentCalls.length >= maxAgents) {
        reply({
          type: "agents_result", id: obj["id"], ok: false,
          code: "AGENT_BUDGET", error: `子代理调用超过上限 ${maxAgents} 次`,
        });
        continue;
      }
      const fn = opts.runAgents;
      if (typeof fn !== "function") {
        reply({
          type: "agents_result", id: obj["id"], ok: false, code: "AGENT_UNAVAILABLE",
          error: "当前环境不支持在脚本里调用子代理（检查设置 → 子代理 → 脚本编排）",
        });
        continue;
      }
      let res: Dict;
      try {
        res = (await fn(payload)) || {};
      } catch (e) {
        res = { ok: false, error: (e as Error).message };
      }
      const ok = Boolean(res["ok"]);
      const text = String(res["text"] ?? (ok ? "" : res["error"] ?? "子代理没有结果"));
      const names: string[] = [];
      for (const it of Array.isArray(payload["agents"]) ? (payload["agents"] as unknown[]) : []) {
        if (isDict(it) && it["agent"]) names.push(String(it["agent"]));
      }
      for (const it of Array.isArray(payload["pipeline"]) ? (payload["pipeline"] as unknown[]) : []) {
        names.push(String(it));
      }
      agentCalls.push([names, ok]);
      reply({
        type: "agents_result", id: obj["id"], ok, text, code: ok ? "" : "AGENTS_FAILED", error: ok ? "" : text,
      });
      continue;
    }
    if (obj && obj["type"] === "log") {
      opts.emit?.({ type: "script_log", text: String(obj["text"] ?? "").slice(0, 500) });
      continue;
    }
    outputs.push(line);
  }
  for (let i = 0; i < 10 && proc.poll() === null; i += 1) await sleep(100);
  if (proc.poll() === null) proc.kill();
  proc.close?.();
  const rc = proc.poll() ?? -1;
  const cost = Date.now() / 1000 - t0;
  rmSync(work, { recursive: true, force: true });
  const out = cm.clipText(outputs.join("\n").trim(), cm.MAX_OUTPUT);
  const err = cm.clipText(cm.trimGuardTrace(errors.join("\n").trim()), 2000);
  const failed = aborted || rc !== 0;
  const status = aborted ? "已中止" : (failed ? "执行失败" : "执行完成");
  const lines = [
    `${failed ? "❌ " : ""}【run_workflow_script】${status}（${cost.toFixed(1)} 秒，`
      + `${calls.length} 次工具调用，${workflows.length} 个工作流，${agentCalls.length} 次子代理）`,
  ];
  lines.push("---- 输出 ----\n" + (out || "（没有 print 输出）"));
  if (workflows.length) {
    lines.push("---- 工作流 ----\n" + workflows.slice(0, 12)
      .map((w) => `- ${w[0]} ${w[1]}（${w[2]} 步）`).join("\n"));
  }
  if (agentCalls.length) {
    lines.push("---- 子代理 ----\n" + agentCalls.slice(0, 12)
      .map(([names, ok]) => `- ${names.join("、") || "?"}${ok ? "" : "（失败）"}`).join("\n"));
  }
  if (calls.length) {
    const shown = calls.slice(0, cm.MAX_SUMMARY);
    lines.push("---- 工具调用 ----\n" + shown
      .map((c) => `- ${c.tool}${c.ok ? "" : "（失败）"} → ${c.brief}`).join("\n"));
  }
  if (err) lines.push("---- 错误输出 ----\n" + err);
  if (aborted) {
    lines.push(opts.stop?.isSet() ? "（用户已停止）" : `（超过 ${timeout} 秒超时）`);
  }
  return [lines.join("\n\n"), {
    calls: calls.length, workflows: workflows.length, agents: agentCalls.length, seconds: cost, aborted, exit_code: rc,
    ok: !failed,
  }];
}
/** 输出末尾是否已回到 PowerShell 提示符（对齐 tools_exec._shell_idle）。 */
export function shellIdle(text: unknown): boolean {
  const raw = String(text ?? "");
  const tail = raw.slice(-1200).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "")
    .slice(-400);
  return /(?:^|\n)PS [A-Za-z]:\\[^>\r\n]*>\s*$/m.test(tail);
}
/** run_command 里引用的脚本文件（mtime+size 指纹，对齐 _script_stamp）。 */
export function scriptStamp(root: unknown, args: unknown): string {
  const a = isDict(args) ? args : {};
  const argv = a["argv"];
  if (!Array.isArray(argv)) return "";
  const out: string[] = [];
  for (const tok of argv) {
    const t = String(tok ?? "");
    if (!t || t.startsWith("-") || t.includes(" ")) continue;
    if (![".py", ".js", ".mjs", ".ps1", ".sh"].includes(extname(t).toLowerCase())) continue;
    const p = isAbsolute(t) ? t : join(String(root ?? ""), t);
    try {
      const st = statSync(p, { bigint: true });
      out.push(`${t}:${String(st.mtimeNs)}:${String(st.size)}`);
    } catch {
      continue;
    }
    if (out.length >= 3) break;
  }
  return out.join(",");
}
/**
 * 工具调用指纹（对齐 tools_exec.call_signature）：run_command 额外带上脚本指纹，
 * 改了脚本再跑算一次新调用。chat.ts 目前只调 guard.callSignature，未接线。
 */
export function callSignatureWithScript(root: unknown, name: string, args: unknown): string {
  const sig = callSignature(name, args);
  if (root && name === "run_command") {
    const stamp = scriptStamp(root, args);
    if (stamp) return `${sig}|${stamp}`;
  }
  return sig;
}
