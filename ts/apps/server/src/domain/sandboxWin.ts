/**
 * Windows AppContainer 命令沙箱编排（对齐 app/sandbox_win.py）。
 *
 * 迁移范围：
 * - 路径 / 权限 / 工具链白名单 / 超时 / 停止 / 输出采集等编排逻辑；
 * - SID 解析、ACL 授权、Electron 目录补权限通过「可注入的外部命令 runner」
 *   完成（默认 spawn 调 icacls / powershell），单元测试不会真的改 ACL；
 * - AppContainer 启动用 PowerShell + Add-Type 的 CreateProcess（属性列表里写
 *   SECURITY_CAPABILITIES）实现，见 `runRestricted()`；
 * - 容器化不可用时明确返回「AppContainer 未启用，回落普通子进程」，不假装隔离成功。
 *
 * 未迁移：交互式 Shell 的 AppContainer 会话（需要控制台句柄重定向），
 * `ShellSession` 仍用普通 PowerShell 子进程。
 */
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import {
  existsSync, mkdirSync, realpathSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join } from "node:path";
import { loadConfig } from "./config.ts";

type Dict = Record<string, unknown>;

export const PROFILE_NAME = "GalgameMonster.Agent";
export const CAP_INTERNET = "S-1-15-3-1";
export const PERM_READ = "RX";
export const PERM_WRITE = "M";

const ERROR_ALREADY_EXISTS = 183;
/** 内置组「所有应用程序包」：Chromium 要求 AppContainer 可访问的安装目录同时给它读权限 */
const ALL_APP_PACKAGES = "S-1-15-2-1";
const SHELL_BUFFER = 200_000;

export class SandboxError extends Error {}

export interface CommandResult {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: Error;
}

export interface CommandOptions {
  timeoutMs?: number;
  cwd?: string;
  env?: Record<string, string>;
}

/** 可注入的外部命令执行器（icacls / powershell 等）。 */
export type CommandRunner = (
  cmd: string,
  args: string[],
  opts?: CommandOptions,
) => Promise<CommandResult>;

export interface SandboxDeps {
  runner?: CommandRunner;
  /** 直接指定 AppContainer SID（测试用；正常由 PowerShell 解析）。 */
  sid?: string;
  /** 是否允许一次 UAC 提权；缺省读配置 agent_sandbox_elevate。 */
  elevate?: boolean;
  /** 覆盖工具链目录（测试用）。 */
  toolchain?: string[];
}

let sidCache = "";
let aclState: { failed: boolean; reason: string; okRoots: Set<string> } = {
  failed: false, reason: "", okRoots: new Set<string>(),
};

/** 清空 SID / ACL 缓存（测试用）。 */
export function resetSandboxState(): void {
  sidCache = "";
  aclState = { failed: false, reason: "", okRoots: new Set<string>() };
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

// ============================================================
// 外部命令
// ============================================================

/** 超时后连同子进程一起杀掉（防止遗留后台进程）。 */
function killTree(pid: number | undefined): void {
  if (!pid) return;
  try {
    if (process.platform === "win32") {
      spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
        stdio: "ignore", windowsHide: true,
      });
    } else {
      process.kill(pid, "SIGKILL");
    }
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      /* 进程已退出 */
    }
  }
}

/** 默认执行器：spawn 子进程并采集输出；失败也返回结果，不抛异常。 */
export const spawnCommandRunner: CommandRunner = (cmd, args, opts = {}) => new Promise((resolve) => {
  let stdout = "";
  let stderr = "";
  let settled = false;
  const finish = (result: CommandResult): void => {
    if (settled) return;
    settled = true;
    resolve(result);
  };
  let child: ChildProcess;
  try {
    child = spawn(cmd, args, {
      cwd: opts.cwd || undefined,
      env: opts.env,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (e) {
    finish({ status: null, stdout: "", stderr: "", error: e as Error });
    return;
  }
  child.stdout?.setEncoding("utf8");
  child.stderr?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => { stdout += chunk; });
  child.stderr?.on("data", (chunk: string) => { stderr += chunk; });
  const timeoutMs = Math.max(1000, Number(opts.timeoutMs) || 30000);
  const timer = setTimeout(() => {
    killTree(child.pid);
    finish({
      status: -1, stdout, stderr,
      error: new Error(`命令超时（${Math.round(timeoutMs / 1000)} 秒）`),
    });
  }, timeoutMs);
  child.on("error", (e) => {
    clearTimeout(timer);
    finish({ status: null, stdout, stderr, error: e });
  });
  child.on("close", (code) => {
    clearTimeout(timer);
    finish({ status: code, stdout, stderr });
  });
});

// ============================================================
// 可用性 / SID
// ============================================================

/** 当前机器能否使用 AppContainer（TS 侧只做平台判断，不触发任何系统调用）。 */
export function available(): boolean {
  if (process.platform !== "win32") return false;
  if (process.env["GM_SANDBOX_DISABLE"] === "1") return false;
  return true;
}

/** PowerShell + Add-Type 解析 AppContainer SID（未迁移项：不再用 ctypes）。 */
const SID_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "$src = @'",
  "using System;",
  "using System.Runtime.InteropServices;",
  "public static class GmAppContainer {",
  '  [DllImport("userenv.dll", CharSet = CharSet.Unicode, SetLastError = true)]',
  "  public static extern int CreateAppContainerProfile(string name, string displayName,",
  "    string description, IntPtr capabilities, int capabilityCount, out IntPtr sid);",
  '  [DllImport("userenv.dll", CharSet = CharSet.Unicode, SetLastError = true)]',
  "  public static extern int DeriveAppContainerSidFromAppContainerName(string name, out IntPtr sid);",
  '  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]',
  "  public static extern bool ConvertSidToStringSid(IntPtr sid, out IntPtr text);",
  '  [DllImport("kernel32.dll")]',
  "  public static extern IntPtr LocalFree(IntPtr memory);",
  "}",
  "'@",
  "Add-Type -TypeDefinition $src -Language CSharp",
  "$sid = [IntPtr]::Zero",
  `$rc = [GmAppContainer]::CreateAppContainerProfile('${PROFILE_NAME}', '${PROFILE_NAME}', ` +
    "'Galgame Monster Agent', [IntPtr]::Zero, 0, [ref]$sid)",
  `if ($rc -ne 0 -and ($rc -band 0xFFFF) -ne ${ERROR_ALREADY_EXISTS}) { ` +
    'throw "创建 AppContainer 失败（错误码 $rc）" }',
  "if ($sid -eq [IntPtr]::Zero) {",
  `  $rc = [GmAppContainer]::DeriveAppContainerSidFromAppContainerName('${PROFILE_NAME}', [ref]$sid)`,
  '  if ($rc -ne 0) { throw "获取 AppContainer SID 失败（错误码 $rc）" }',
  "}",
  "$text = [IntPtr]::Zero",
  'if (-not [GmAppContainer]::ConvertSidToStringSid($sid, [ref]$text)) { throw "AppContainer SID 转换失败" }',
  "try { [Runtime.InteropServices.Marshal]::PtrToStringUni($text) }",
  "finally { [GmAppContainer]::LocalFree($text) | Out-Null }",
].join("\n");

/** 返回 AppContainer SID 字符串；失败抛 SandboxError。 */
export async function sidString(deps: SandboxDeps = {}): Promise<string> {
  const injected = String(deps.sid ?? "").trim();
  if (injected) return injected;
  if (sidCache) return sidCache;
  const runner = deps.runner ?? spawnCommandRunner;
  const res = await runner("powershell", [
    "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", SID_SCRIPT,
  ], { timeoutMs: 60000 });
  if (res.error || res.status !== 0) {
    const why = (res.error?.message || res.stderr || "PowerShell 未返回结果").trim();
    throw new SandboxError("获取 AppContainer SID 失败：" + why.slice(0, 300));
  }
  const text = (res.stdout || "").split(/\r?\n/).map((s) => s.trim()).filter(Boolean).pop() ?? "";
  if (!/^S-\d+-\d+-\d+/.test(text)) {
    throw new SandboxError("获取 AppContainer SID 失败：返回内容不是合法 SID");
  }
  sidCache = text;
  return text;
}

// ============================================================
// ACL 授权
// ============================================================

/** 这个路径的 ACL 里是否已有 AppContainer SID 的 ACE。 */
export async function hasGrant(
  path: string, sid: string, deps: SandboxDeps = {},
): Promise<boolean> {
  const runner = deps.runner ?? spawnCommandRunner;
  try {
    const res = await runner("icacls", [String(path)], { timeoutMs: 30000 });
    if (res.error) return false;
    return (res.stdout || "").toLowerCase().includes(sid.toLowerCase());
  } catch {
    return false;
  }
}

async function grantNow(
  paths: string[], perm: string, recursive = true, deps: SandboxDeps = {},
): Promise<boolean> {
  const sid = await sidString(deps);
  const runner = deps.runner ?? spawnCommandRunner;
  const todo: string[] = [];
  for (const p of paths) {
    if (!p || !existsSync(p)) continue;
    if (await hasGrant(p, sid, deps)) continue;
    todo.push(p);
  }
  for (const p of todo) {
    const args = [String(p), "/grant", `*${sid}:(OI)(CI)${perm}`, "/Q"];
    if (recursive) args.push("/T");
    try {
      const res = await runner("icacls", args, { timeoutMs: 900000 });
      if (res.error || res.status !== 0) return false;
    } catch {
      return false;
    }
  }
  return true;
}

/** 用一次 UAC 提权给多个路径授权；用户取消返回 false。 */
async function grantElevated(
  paths: string[], perm: string, recursive = true, deps: SandboxDeps = {},
): Promise<boolean> {
  const sid = await sidString(deps);
  const lines = ["@echo off"];
  for (const p of paths) {
    if (!p || !existsSync(p)) continue;
    lines.push(`icacls "${p}" /grant *${sid}:(OI)(CI)${perm}${recursive ? " /T" : ""} /Q`);
  }
  if (lines.length === 1) return true;
  const bat = join(tmpdir(), `gm_grant_${Date.now()}.bat`);
  try {
    writeFileSync(bat, lines.join("\r\n") + "\r\n", "utf8");
    const ps = `Start-Process -FilePath '${bat.replace(/'/g, "''")}' `
      + "-Verb RunAs -Wait -WindowStyle Hidden";
    const runner = deps.runner ?? spawnCommandRunner;
    const res = await runner("powershell", [
      "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", ps,
    ], { timeoutMs: 1800000 });
    if (res.error || res.status !== 0) return false;
  } catch {
    return false;
  } finally {
    try {
      rmSync(bat, { force: true });
    } catch {
      /* 临时文件可能已被系统清理 */
    }
  }
  for (const p of paths) {
    if (!p || !existsSync(p)) continue;
    if (!(await hasGrant(p, sid, deps))) return false;
  }
  return true;
}

function normCase(path: string): string {
  return process.platform === "win32" ? path.toLowerCase() : path;
}

function realPath(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    try {
      return realpathSync(path);
    } catch {
      return path;
    }
  }
}

function isDir(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** 按 PATH / PATHEXT 找可执行文件（Bun.which 优先）。 */
function which(name: string): string {
  try {
    const bun = (globalThis as { Bun?: { which?: (n: string) => string | null } }).Bun;
    const found = bun?.which?.(name);
    if (typeof found === "string" && found) return found;
  } catch {
    /* 非 Bun 运行时 */
  }
  const dirs = String(process.env["PATH"] ?? "").split(delimiter).filter(Boolean);
  const exts = process.platform === "win32"
    ? String(process.env["PATHEXT"] ?? ".EXE;.CMD;.BAT").split(";").filter(Boolean)
    : [""];
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = join(dir, name + (name.toLowerCase().endsWith(ext.toLowerCase()) ? "" : ext));
      if (existsSync(candidate)) return candidate;
    }
  }
  return "";
}

/** 需要读执行权限的工具链目录（Python / Node / venv / 包管理器）。 */
export function toolchainPaths(deps: SandboxDeps = {}): string[] {
  if (deps.toolchain) {
    return uniqueDirs(deps.toolchain);
  }
  const out: string[] = [];
  const push = (p: string): void => {
    if (p) out.push(p);
  };
  // 当前运行时（bun / node）
  push(dirname(process.execPath));
  for (const exe of ["python", "python3", "node", "npm", "npx", "git", "py"]) {
    const found = which(exe);
    if (!found) continue;
    const p = realPath(found);
    push(dirname(p));
    if (["scripts", "bin"].includes(basename(dirname(p)).toLowerCase())) {
      push(dirname(dirname(p)));
    }
  }
  for (const key of ["CONDA_PREFIX", "VIRTUAL_ENV", "PYTHONHOME"]) {
    const val = process.env[key];
    if (val) push(val);
  }
  return uniqueDirs(out);
}

function uniqueDirs(paths: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const p of paths) {
    if (!p || !isDir(p)) continue;
    const key = normCase(realPath(p));
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(p);
  }
  return out;
}

function elevateAllowed(deps: SandboxDeps): boolean {
  if (deps.elevate !== undefined) return Boolean(deps.elevate);
  try {
    const cfg: Dict = loadConfig() ?? {};
    return Boolean(cfg["agent_sandbox_elevate"]);
  } catch {
    return false;                       // 配置读不到按不安全的方向处理
  }
}

/** 给项目内的 Electron 安装目录补 ALL APPLICATION PACKAGES 读权限（失败静默）。 */
async function fixElectronInstall(root: string, deps: SandboxDeps): Promise<void> {
  const dist = join(root, "desktop", "node_modules", "electron", "dist");
  if (!isDir(dist)) return;
  try {
    const runner = deps.runner ?? spawnCommandRunner;
    const probe = await runner("icacls", [dist], { timeoutMs: 30000 });
    const text = (probe.stdout || "").toLowerCase();
    if (text.includes(ALL_APP_PACKAGES.toLowerCase()) || text.includes("all application packages")) {
      return;
    }
    await runner("icacls", [
      dist, "/grant", `*${ALL_APP_PACKAGES}:(OI)(CI)(${PERM_READ})`, "/T", "/C", "/Q",
    ], { timeoutMs: 900000 });
  } catch {
    /* 不能拖垮命令 */
  }
}

/**
 * 确保沙箱根（读写）与工具链（读执行）已授权。
 *
 * 返回 [ok, message]。缺少授权时先试当前权限；只有显式允许提权时才走 UAC，
 * 否则直接返回失败，由调用方退回普通执行。
 */
export async function ensureAcls(
  root: unknown, deps: SandboxDeps = {},
): Promise<[boolean, string]> {
  const elevate = deps.elevate === undefined ? elevateAllowed(deps) : Boolean(deps.elevate);
  if (aclState.failed) return [false, aclState.reason];

  const fail = (msg: string): [boolean, string] => {
    aclState.failed = true;
    aclState.reason = msg;
    return [false, msg];
  };

  try {
    await sidString(deps);
  } catch (e) {
    return fail((e as Error).message);
  }
  const real = root ? realPath(String(root)) : "";
  if (!real || !isDir(real)) {
    return fail("沙箱目录不存在：" + (real || "（空）"));
  }
  // 同一个沙箱根已经授权过就不再重查（首次递归授权可能耗时数分钟）
  if (aclState.okRoots.has(real)) return [true, ""];
  const readPaths = toolchainPaths(deps);
  if (!(await grantNow([real], PERM_WRITE, true, deps))) {
    if (!elevate || !(await grantElevated([real], PERM_WRITE, true, deps))) {
      return fail("没有权限给沙箱目录授权（未提权，避免 UAC 弹窗）");
    }
  }
  // 必须在授权沙箱根之后立刻补 Electron 的读权限
  await fixElectronInstall(real, deps);
  if (readPaths.length && !(await grantNow(readPaths, PERM_READ, true, deps))) {
    if (!elevate || !(await grantElevated(readPaths, PERM_READ, true, deps))) {
      return fail("没有权限给工具链目录授权（未提权，避免 UAC 弹窗）");
    }
  }
  aclState.okRoots.add(real);
  return [true, ""];
}

/** 给沙箱外路径追加授权（越界命令获准后调用）。默认不提权。 */
export async function grantExtra(
  paths: unknown[],
  perm = PERM_READ,
  deps: SandboxDeps = {},
): Promise<boolean> {
  const elevate = deps.elevate === undefined ? elevateAllowed(deps) : Boolean(deps.elevate);
  const todo = (paths || [])
    .map((p) => String(p ?? ""))
    .filter((p) => p && existsSync(p))
    .map((p) => realPath(p));
  if (!todo.length) return true;
  if (await grantNow(todo, perm, true, deps)) return true;
  return elevate ? grantElevated(todo, perm, true, deps) : false;
}

// ============================================================
// 启动与执行
// ============================================================

export interface ProcessResult {
  code: number;
  output: string;
  /** 是否因超时被终止 */
  timedOut?: boolean;
  /** 是否因用户停止被终止 */
  stopped?: boolean;
}

export interface ProcessOptions {
  cwd: string;
  env?: Record<string, string>;
  timeout: number;
  stop?: { isSet(): boolean } | null;
  onLine?: ((text: string) => void) | null;
}

/** 可注入的普通子进程执行器（AppContainer 未迁移时的回退路径）。 */
export type ProcessRunner = (argv: string[], opts: ProcessOptions) => Promise<ProcessResult>;

/** 默认执行器：spawn + 采集输出 + 超时 / 停止杀进程树。 */
export const spawnProcessRunner: ProcessRunner = (argv, opts) => new Promise((resolve) => {
  const [exe, ...rest] = argv;
  const chunks: string[] = [];
  const decoder = new TextDecoder("utf-8");
  let settled = false;
  const finish = (code: number, extra: { timedOut?: boolean; stopped?: boolean } = {}): void => {
    if (settled) return;
    settled = true;
    try {
      opts.onLine?.(decoder.decode());
    } catch {
      /* 推流失败不能影响命令 */
    }
    resolve({ code, output: chunks.join(""), ...extra });
  };
  let child: ChildProcess;
  try {
    child = spawn(String(exe ?? ""), rest, {
      cwd: opts.cwd || undefined,
      env: opts.env,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (e) {
    resolve({ code: -1, output: `启动失败：${(e as Error).message}` });
    return;
  }
  child.stdout?.on("data", (buf: Buffer) => {
    const text = decoder.decode(buf, { stream: true });
    if (!text) return;
    chunks.push(text);
    try {
      opts.onLine?.(text);
    } catch {
      /* ignore */
    }
  });
  child.stderr?.on("data", (buf: Buffer) => {
    const text = decoder.decode(buf, { stream: true });
    if (!text) return;
    chunks.push(text);
    try {
      opts.onLine?.(text);
    } catch {
      /* ignore */
    }
  });
  let closed = false;
  child.on("error", (e) => {
    chunks.push(`\n启动失败：${e.message}`);
    closed = true;
    finish(-1);
  });
  child.on("close", (c) => {
    closed = true;
    finish(c ?? -1);
  });
  void (async () => {
    const deadline = opts.timeout > 0 ? Date.now() + opts.timeout * 1000 : null;
    while (!closed) {
      if (opts.stop?.isSet()) {
        killTree(child.pid);
        await sleep(300);
        finish(-1, { stopped: true });
        return;
      }
      if (deadline !== null && Date.now() >= deadline) {
        killTree(child.pid);
        await sleep(300);
        finish(-1, { timedOut: true });
        return;
      }
      await sleep(100);
    }
  })();
});

function resolveExe(exe: string): string {
  if (isAbsolute(exe)) return exe;
  return which(exe) || exe;
}

export interface RunOptions {
  env?: Record<string, string> | null;
  timeout?: number;
  stop?: { isSet(): boolean } | null;
  onLine?: ((text: string) => void) | null;
  shellCmd?: string | null;
  allowNetwork?: boolean;
  /** 普通子进程执行器（测试注入；默认 spawnProcessRunner）。 */
  processRunner?: ProcessRunner;
}

/**
 * 在沙箱里执行一条命令，返回 [exit_code, output]。
 *
 * 这里是普通子进程路径（最小环境由调用方传入），保留工作目录校验、超时与
 * 停止逻辑；超时抛 SandboxError（与 Python 一致）。
 * 需要真正的 AppContainer 隔离时用 `runRestricted()`（失败会回落到本函数）。
 */
export async function run(
  argv: string[], cwd: string, opts: RunOptions = {},
): Promise<[number, string]> {
  const workdir = cwd ? realPath(cwd) : "";
  if (!workdir || !isDir(workdir)) {
    throw new SandboxError("工作目录不存在：" + (workdir || cwd || "（空）"));
  }
  let command: string[];
  if (opts.shellCmd !== null && opts.shellCmd !== undefined) {
    const comspec = join(process.env["SystemRoot"] || "C:\\Windows", "System32", "cmd.exe");
    command = [comspec, "/c", String(opts.shellCmd)];
  } else {
    if (!argv || !argv.length) return [2, ""];
    command = [resolveExe(String(argv[0])), ...argv.slice(1).map((a) => String(a))];
  }
  let env = opts.env === undefined || opts.env === null ? undefined : { ...opts.env };
  if (env) {
    const temp = join(workdir, ".gm-tmp");
    try {
      // 让沙箱内程序把临时文件落在工作目录，避免写入系统 TEMP
      mkdirSync(temp, { recursive: true });
    } catch {
      /* ignore */
    }
    env["TEMP"] = temp;
    env["TMP"] = temp;
  }
  const timeout = opts.timeout === undefined ? 60 : Math.max(0, Number(opts.timeout) || 0);
  const runner = opts.processRunner ?? spawnProcessRunner;
  const res = await runner(command, {
    cwd: workdir,
    env,
    timeout,
    stop: opts.stop ?? null,
    onLine: opts.onLine ?? null,
  });
  if (res.stopped) return [-1, res.output];
  if (res.timedOut) throw new SandboxError(`命令超时（${timeout} 秒）`);
  return [res.code, res.output];
}

// ============================================================
// AppContainer 启动（PowerShell + Add-Type）
// ============================================================

/** 启动器输出的约定标记：成功时给退出码，失败时给原因。 */
const AC_EXIT_MARK = "GM_AC_EXIT:";
const AC_FAIL_MARK = "GM_AC_FAIL:";
const AC_SCRIPT_FLAGS = [
  "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command",
];

/**
 * AppContainer 启动器：用 CreateProcess 的 PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES
 * 把命令放进 AppContainer，stdout / stderr 句柄直接继承，输出回到本进程的管道。
 *
 * 参数走环境变量（GM_AC_*）：既不经过命令行二次转义，也避免父进程的密钥进入子进程。
 */
const AC_LAUNCH_SCRIPT = `$ErrorActionPreference = 'Stop'
$sidText = $env:GM_AC_SID
$cmdline = $env:GM_AC_CMDLINE
$cwd = $env:GM_AC_CWD
$net = $env:GM_AC_NET -eq '1'
if (-not $sidText -or -not $cmdline) { [Console]::Out.WriteLine('GM_AC_FAIL:缺少启动参数'); exit 0 }
$src = @'
using System;
using System.Runtime.InteropServices;

public static class GmAppContainerLaunch {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct STARTUPINFO {
    public int cb;
    public string lpReserved;
    public string lpDesktop;
    public string lpTitle;
    public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
    public short wShowWindow;
    public short cbReserved2;
    public IntPtr lpReserved2;
    public IntPtr hStdInput, hStdOutput, hStdError;
  }
  [StructLayout(LayoutKind.Sequential)]
  public struct STARTUPINFOEX { public STARTUPINFO si; public IntPtr attrList; }
  [StructLayout(LayoutKind.Sequential)]
  public struct PROCESS_INFORMATION { public IntPtr hProcess, hThread; public int pid, tid; }
  [StructLayout(LayoutKind.Sequential)]
  public struct SECURITY_CAPABILITIES { public IntPtr AppContainerSid; public IntPtr Capabilities; public int CapabilityCount; public int Reserved; }
  [StructLayout(LayoutKind.Sequential)]
  public struct SID_AND_ATTRIBUTES { public IntPtr Sid; public uint Attributes; }

  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern bool ConvertStringSidToSid(string sid, out IntPtr p);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, int flags, ref IntPtr size);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool UpdateProcThreadAttribute(IntPtr list, uint flags, IntPtr attr, IntPtr value, IntPtr size, IntPtr prev, IntPtr ret);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern void DeleteProcThreadAttributeList(IntPtr list);
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern bool CreateProcess(string app, string cmd, IntPtr pa, IntPtr ta, bool inherit, uint flags, IntPtr env, string cwd, ref STARTUPINFOEX si, out PROCESS_INFORMATION pi);
  [DllImport("kernel32.dll")]
  static extern uint WaitForSingleObject(IntPtr h, uint ms);
  [DllImport("kernel32.dll")]
  static extern bool GetExitCodeProcess(IntPtr h, out uint code);
  [DllImport("kernel32.dll")]
  static extern bool CloseHandle(IntPtr h);
  [DllImport("kernel32.dll")]
  static extern IntPtr LocalFree(IntPtr h);
  [DllImport("kernel32.dll")]
  static extern IntPtr GetStdHandle(int which);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool SetHandleInformation(IntPtr h, uint mask, uint flags);

  public static int Run(string sidText, string cmdline, string cwd, bool network) {
    IntPtr sid = IntPtr.Zero;
    if (!ConvertStringSidToSid(sidText, out sid)) throw new Exception("AppContainer SID 解析失败");
    IntPtr capSid = IntPtr.Zero;
    IntPtr capArray = IntPtr.Zero;
    IntPtr list = IntPtr.Zero;
    IntPtr capsPtr = IntPtr.Zero;
    try {
      IntPtr listSize = new IntPtr(0);
      InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref listSize);
      list = Marshal.AllocHGlobal(listSize);
      if (!InitializeProcThreadAttributeList(list, 1, 0, ref listSize)) throw new Exception("初始化沙箱属性失败");
      SECURITY_CAPABILITIES caps = new SECURITY_CAPABILITIES();
      caps.AppContainerSid = sid;
      caps.Capabilities = IntPtr.Zero;
      caps.CapabilityCount = 0;
      if (network && ConvertStringSidToSid("S-1-15-3-1", out capSid)) {
        SID_AND_ATTRIBUTES item = new SID_AND_ATTRIBUTES();
        item.Sid = capSid;
        item.Attributes = 4;
        capArray = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(SID_AND_ATTRIBUTES)));
        Marshal.StructureToPtr(item, capArray, false);
        caps.Capabilities = capArray;
        caps.CapabilityCount = 1;
      }
      capsPtr = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(SECURITY_CAPABILITIES)));
      Marshal.StructureToPtr(caps, capsPtr, false);
      if (!UpdateProcThreadAttribute(list, 0, new IntPtr(0x00020009), capsPtr,
            new IntPtr(Marshal.SizeOf(typeof(SECURITY_CAPABILITIES))), IntPtr.Zero, IntPtr.Zero)) {
        throw new Exception("写入沙箱 capability 失败");
      }
      IntPtr hIn = GetStdHandle(-10);
      IntPtr hOut = GetStdHandle(-11);
      IntPtr hErr = GetStdHandle(-12);
      IntPtr[] handles = new IntPtr[] { hIn, hOut, hErr };
      foreach (IntPtr h in handles) {
        if (h != IntPtr.Zero && h != new IntPtr(-1)) SetHandleInformation(h, 1, 1);
      }
      STARTUPINFOEX si = new STARTUPINFOEX();
      si.si.cb = Marshal.SizeOf(typeof(STARTUPINFOEX));
      si.si.dwFlags = 0x100;
      si.si.hStdInput = hIn;
      si.si.hStdOutput = hOut;
      si.si.hStdError = hErr;
      si.attrList = list;
      PROCESS_INFORMATION pi;
      if (!CreateProcess(null, cmdline, IntPtr.Zero, IntPtr.Zero, true,
            0x00080000 | 0x08000000, IntPtr.Zero, cwd, ref si, out pi)) {
        throw new Exception("CreateProcess 失败（" + Marshal.GetLastWin32Error() + "）");
      }
      WaitForSingleObject(pi.hProcess, 4294967295);
      uint code = 0;
      GetExitCodeProcess(pi.hProcess, out code);
      CloseHandle(pi.hProcess);
      CloseHandle(pi.hThread);
      return (int)code;
    } finally {
      if (capsPtr != IntPtr.Zero) Marshal.FreeHGlobal(capsPtr);
      if (capArray != IntPtr.Zero) Marshal.FreeHGlobal(capArray);
      if (capSid != IntPtr.Zero) LocalFree(capSid);
      if (list != IntPtr.Zero) { DeleteProcThreadAttributeList(list); Marshal.FreeHGlobal(list); }
      if (sid != IntPtr.Zero) LocalFree(sid);
    }
  }
}
'@
Add-Type -TypeDefinition $src -Language CSharp
try {
  $code = [GmAppContainerLaunch]::Run($sidText, $cmdline, $cwd, $net)
  [Console]::Out.WriteLine("GM_AC_EXIT:$code")
} catch {
  [Console]::Out.WriteLine('GM_AC_FAIL:' + $_.Exception.Message)
}
`;

/** Windows 命令行转义（CreateProcess 按 CommandLineToArgvW 解析参数）。 */
function winQuoteArg(arg: string): string {
  if (arg !== "" && !/\s|"/.test(arg)) return arg;
  let out = '"';
  let slashes = 0;
  for (const ch of Array.from(arg)) {
    if (ch === "\\") {
      slashes += 1;
      continue;
    }
    if (ch === '"') {
      out += "\\".repeat(slashes * 2 + 1) + '"';
    } else {
      out += "\\".repeat(slashes) + ch;
    }
    slashes = 0;
  }
  return out + "\\".repeat(slashes * 2) + '"';
}

/** argv / shellCmd → 一条 CreateProcess 命令行。 */
function buildCommandLine(argv: string[], shellCmd?: string | null): string {
  if (shellCmd !== null && shellCmd !== undefined) {
    const comspec = join(process.env["SystemRoot"] || "C:\\Windows", "System32", "cmd.exe");
    return `${winQuoteArg(comspec)} /d /s /c "${String(shellCmd)}"`;
  }
  if (!argv || !argv.length) throw new SandboxError("没有可执行的命令");
  return [resolveExe(String(argv[0])), ...argv.slice(1).map((a) => String(a))]
    .map(winQuoteArg).join(" ");
}

/** 启动器环境：只带系统必需变量 + 调用方的最小环境，API key 等不会进入沙箱。 */
function launcherEnv(
  workdir: string,
  extra: Record<string, string> | null | undefined,
  inject: Record<string, string>,
): Record<string, string> {
  const env: Record<string, string> = {};
  // LOCALAPPDATA 必须有：CreateProcess 创建 AppContainer 进程时缺它会报
  // ERROR_ENVVAR_NOT_FOUND(203)；其余是系统路径 / 用户目录，不含密钥。
  for (const key of [
    "SystemRoot", "windir", "PATH", "PATHEXT", "COMSPEC", "PSModulePath",
    "LOCALAPPDATA", "USERPROFILE", "APPDATA", "PROGRAMDATA",
    "PROGRAMFILES", "PROGRAMFILES(X86)", "COMMONPROGRAMFILES",
    "HOMEDRIVE", "HOMEPATH", "USERNAME",
    "NUMBER_OF_PROCESSORS", "PROCESSOR_ARCHITECTURE", "OS",
  ]) {
    const val = process.env[key];
    if (val) env[key] = val;
  }
  env["SystemRoot"] = env["SystemRoot"] || "C:\\Windows";
  env["windir"] = env["windir"] || env["SystemRoot"];
  const temp = join(workdir, ".gm-tmp");
  try {
    mkdirSync(temp, { recursive: true });
  } catch {
    /* ignore */
  }
  env["TEMP"] = temp;
  env["TMP"] = temp;
  return Object.assign(env, extra ?? {}, inject);
}

/** 从启动器输出里抠出退出码，并去掉约定标记。 */
function parseLauncherOutput(stdout: string, stderr: string): {
  code: number | null; output: string; fail: string;
} {
  let code: number | null = null;
  let fail = "";
  const kept: string[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    if (line.startsWith(AC_EXIT_MARK)) {
      const n = Number(line.slice(AC_EXIT_MARK.length).trim());
      code = Number.isFinite(n) ? Math.trunc(n) : null;
    } else if (line.startsWith(AC_FAIL_MARK)) {
      fail = line.slice(AC_FAIL_MARK.length).trim();
    } else {
      kept.push(line);
    }
  }
  return { code, output: kept.join("\n") + stderr, fail };
}

export interface RestrictedRun extends ProcessResult {
  /** true 表示确实在 AppContainer 内执行；false 表示已回落普通子进程。 */
  isolated: boolean;
  /** 未隔离时的原因（固定前缀「AppContainer 未启用，回落普通子进程」）。 */
  reason: string;
}

export interface RestrictedRunOptions extends RunOptions {
  /** SID / ACL / PowerShell 启动器使用的外部命令执行器（测试注入）。 */
  commandRunner?: CommandRunner;
  /** 直接指定 AppContainer SID（测试用）。 */
  sid?: string;
}

/**
 * 在 AppContainer 里执行命令，返回退出码与输出。
 *
 * 顺序对齐 Python：SID → 沙箱根/工具链 ACL → PowerShell 启动器。
 * 任何一步做不到（非 Windows / 被禁用 / 无授权 / 启动器失败）都回落
 * 普通子进程，并在 `reason` 里明确写出「AppContainer 未启用，回落普通子进程」，
 * 不会假装隔离成功。
 */
export async function runRestricted(
  argv: string[], cwd: string, opts: RestrictedRunOptions = {},
): Promise<RestrictedRun> {
  const workdir = cwd ? realPath(cwd) : "";
  if (!workdir || !isDir(workdir)) {
    throw new SandboxError("工作目录不存在：" + (workdir || cwd || "（空）"));
  }
  const timeout = opts.timeout === undefined ? 60 : Math.max(0, Number(opts.timeout) || 0);
  const deps: SandboxDeps = { runner: opts.commandRunner, sid: opts.sid };
  const fallback = async (why: string): Promise<RestrictedRun> => {
    const [code, output] = await run(argv, cwd, opts);
    return {
      code, output, isolated: false,
      reason: "AppContainer 未启用，回落普通子进程：" + String(why || "未知原因").slice(0, 300),
    };
  };

  if (!available()) {
    return fallback(process.platform !== "win32"
      ? "当前平台不是 Windows"
      : "GM_SANDBOX_DISABLE=1 已关闭沙箱");
  }
  let commandLine: string;
  try {
    commandLine = buildCommandLine(argv, opts.shellCmd);
  } catch (e) {
    return fallback((e as Error).message);
  }
  let sid: string;
  try {
    sid = await sidString(deps);
  } catch (e) {
    return fallback((e as Error).message);
  }
  const [aclOk, aclMsg] = await ensureAcls(workdir, deps);
  if (!aclOk) return fallback(aclMsg || "目录授权失败");

  const env = launcherEnv(workdir, opts.env, {
    GM_AC_SID: sid,
    GM_AC_CMDLINE: commandLine,
    GM_AC_CWD: workdir,
    GM_AC_NET: opts.allowNetwork === false ? "0" : "1",
  });
  const runner = opts.commandRunner ?? spawnCommandRunner;
  const res = await runner("powershell", [...AC_SCRIPT_FLAGS, AC_LAUNCH_SCRIPT], {
    timeoutMs: (timeout > 0 ? timeout : 3600) * 1000 + 60000,
    env,
  });
  if (res.error && /超时/.test(res.error.message)) {
    throw new SandboxError(`命令超时（${timeout} 秒）`);
  }
  const parsed = parseLauncherOutput(res.stdout || "", res.stderr || "");
  if (res.error || res.status !== 0 || parsed.code === null) {
    const why = parsed.fail || res.error?.message || res.stderr
      || `启动器退出码 ${res.status ?? -1}`;
    return fallback(String(why).trim() || "启动器没有返回结果");
  }
  return { code: parsed.code, output: parsed.output, isolated: true, reason: "" };
}

// ============================================================
// 持久 shell
// ============================================================

export const SHELL_AGENT = [
  "powershell.exe", "-NoLogo", "-NoProfile", "-NoExit",
  "-Command", "Remove-Module PSReadLine -ErrorAction SilentlyContinue",
];

export interface ShellSnapshot {
  text: string;
  off: number;
  alive: boolean;
  cwd: string;
  truncated: boolean;
}

/**
 * 持久 shell（管道模式，接口对齐 terminal.Terminal 与 Python 的 ShellSession）。
 * 交互式会话没有接 AppContainer（控制台句柄重定向未迁移）：这里直接用普通
 * PowerShell 子进程，需要隔离的一次性命令请走 `runRestricted()`。
 */
export class ShellSession {
  sid: string;
  tid: string;
  cwd: string;
  alive = true;
  lastActive: number;
  private buf = "";
  private base = 0;
  private proc: ChildProcess | null = null;

  constructor(
    sid: string, cwd: string, env?: Record<string, string> | null,
    _cols = 120, _rows = 30,
  ) {
    this.sid = sid;
    this.tid = "ac_" + Math.random().toString(16).slice(2, 12);
    this.cwd = cwd;
    this.lastActive = Date.now();
    this.start(env ?? null);
  }

  private start(env: Record<string, string> | null): void {
    try {
      this.proc = spawn(SHELL_AGENT[0] ?? "powershell.exe", SHELL_AGENT.slice(1), {
        cwd: realPath(this.cwd),
        env: env ?? undefined,
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch {
      this.alive = false;
      return;
    }
    this.proc.stdout?.on("data", (buf: Buffer) => {
      const text = buf.toString("utf8");
      this.buf += text;
      if (this.buf.length > SHELL_BUFFER) {
        const cut = this.buf.length - SHELL_BUFFER;
        this.base += cut;
        this.buf = this.buf.slice(cut);
      }
    });
    this.proc.stderr?.on("data", (buf: Buffer) => {
      this.buf += buf.toString("utf8");
    });
    this.proc.on("close", () => {
      this.alive = false;
    });
    this.proc.on("error", () => {
      this.alive = false;
    });
  }

  snapshot(since = 0): ShellSnapshot {
    const start = Math.max(0, Math.trunc(Number(since) || 0) - this.base);
    return {
      text: this.buf.slice(start),
      off: this.base + this.buf.length,
      alive: this.alive,
      cwd: this.cwd,
      truncated: Math.trunc(Number(since) || 0) < this.base,
    };
  }

  write(text: unknown): boolean {
    if (!this.alive || !this.proc?.stdin) return false;
    try {
      this.proc.stdin.write(String(text ?? ""));
      this.lastActive = Date.now();
      return true;
    } catch {
      return false;
    }
  }

  resize(_cols: number, _rows: number): boolean {
    return true;
  }

  interrupt(): boolean {
    this.kill();
    return true;
  }

  kill(): void {
    this.alive = false;
    const proc = this.proc;
    this.proc = null;
    if (!proc) return;
    try {
      if (process.platform === "win32") {
        spawn("taskkill", ["/PID", String(proc.pid), "/T", "/F"], {
          stdio: "ignore", windowsHide: true,
        });
      } else {
        proc.kill("SIGKILL");
      }
    } catch {
      try {
        proc.kill();
      } catch {
        /* 进程已退出 */
      }
    }
  }
}
