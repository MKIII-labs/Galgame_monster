/**
 * Computer Use · Windows 原生接口（对齐 app/computer/winapi.py）。
 *
 * 不引入原生 Node 模块：所有 Win32 / .NET 调用都通过 PowerShell 完成，
 * PowerShell 脚本内嵌为字符串。请求可以经 `setPowerShellRunner` 或
 * `ctx.runner` 注入替换，测试不会碰到真实桌面。
 *
 * 返回值约定：拿不到 / 参数非法 / 权限不足时返回安全默认值（false / 0 /
 * null / ""），不抛未捕获异常；桌面层再把默认值翻译成可读错误。
 */
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";

type Dict = Record<string, unknown>;

/** PowerShell 输出标记：脚本把结果 JSON 写在最后一行，避免混入警告信息。 */
export const PS_MARK = "__GM_PS__";

/** 单次 PowerShell 输出上限，防止异常进程把内存打满。 */
const MAX_PS_OUTPUT = 8 * 1024 * 1024;

export interface PsResult {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: Error;
}

/** 可注入的 PowerShell 执行器。 */
export type PowerShellRunner = (
  script: string,
  opts?: { timeoutMs?: number },
) => Promise<PsResult>;

export interface PsCtx {
  runner?: PowerShellRunner;
  timeoutMs?: number;
}

/** PowerShell 命令行参数（脚本从 stdin 之外的地方传入，无需再包一层引号）。 */
export function powershellArgs(script: string): string[] {
  return [
    "-NoProfile", "-NonInteractive", "-STA", "-ExecutionPolicy", "Bypass",
    "-Command", script,
  ];
}

/** 默认执行器：调用 Windows PowerShell（powershell.exe）。 */
export const defaultPowerShellRunner: PowerShellRunner = (script, opts = {}) => {
  if (process.platform !== "win32") {
    return Promise.resolve({
      status: null,
      stdout: "",
      stderr: "",
      error: new Error("PowerShell 仅在 Windows 上可用"),
    });
  }
  const timeoutMs = Math.max(1000, opts.timeoutMs ?? 15000);
  return new Promise<PsResult>((resolve) => {
    let settled = false;
    const finish = (result: PsResult): void => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    let child: ChildProcess;
    try {
      child = spawn("powershell.exe", powershellArgs(script), {
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (e) {
      finish({ status: null, stdout: "", stderr: "", error: e as Error });
      return;
    }
    let stdout = "";
    let stderr = "";
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      if (stdout.length < MAX_PS_OUTPUT) stdout += chunk;
    });
    child.stderr?.on("data", (chunk: string) => {
      if (stderr.length < MAX_PS_OUTPUT) stderr += chunk;
    });
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        /* ignore */
      }
      finish({
        status: null,
        stdout,
        stderr,
        error: new Error(`PowerShell 执行超时（${timeoutMs}ms）`),
      });
    }, timeoutMs);
    child.on("error", (e) => {
      clearTimeout(timer);
      finish({ status: null, stdout, stderr, error: e as Error });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      finish({ status: code, stdout, stderr });
    });
  });
};

let customRunner: PowerShellRunner | null = null;

/** 注入 / 清除 PowerShell 执行器（测试用；传 null 恢复默认）。 */
export function setPowerShellRunner(fn: PowerShellRunner | null): void {
  customRunner = fn;
}

/** 当前是否处于注入 runner 的环境（测试 / 嵌入）；桌面层据此避免注册全局热键。 */
export function hasCustomPowerShellRunner(): boolean {
  return customRunner !== null;
}

export function resolvePowerShellRunner(ctx: PsCtx = {}): PowerShellRunner {
  return ctx.runner ?? customRunner ?? defaultPowerShellRunner;
}

/** 执行 PowerShell；runner 抛错也折叠成 PsResult。 */
export async function runPowerShell(script: string, ctx: PsCtx = {}): Promise<PsResult> {
  const runner = resolvePowerShellRunner(ctx);
  try {
    return await runner(script, { timeoutMs: ctx.timeoutMs });
  } catch (e) {
    return { status: null, stdout: "", stderr: "", error: e as Error };
  }
}

/** 从最后一行标记里取 JSON；没有标记或 JSON 损坏时返回 null。 */
export function parseMarkedJson<T = unknown>(
  stdout: string, mark: string = PS_MARK,
): T | null {
  const lines = String(stdout ?? "").split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i] ?? "";
    if (!line.startsWith(mark)) continue;
    const raw = line.slice(mark.length).trim();
    try {
      return JSON.parse(raw) as T;
    } catch {
      return null;
    }
  }
  return null;
}

/** 执行并解析标记 JSON。 */
export async function runPowerShellJson<T = unknown>(
  script: string, ctx: PsCtx = {},
): Promise<T | null> {
  const res = await runPowerShell(script, ctx);
  return parseMarkedJson<T>(res.stdout);
}

/** 生成「把变量 $__gm_v 编码成一行 JSON」的脚本尾巴。 */
function emit(expr: string): string {
  return `$__gm_v=${expr}; `
    + `Write-Output ('${PS_MARK}' + (ConvertTo-Json -InputObject $__gm_v -Compress -Depth 20));`;
}

function toInt(value: unknown): number | null {
  if (typeof value === "number") {
    return Number.isFinite(value) ? Math.trunc(value) : null;
  }
  const text = String(value ?? "").trim();
  if (!/^[+-]?\d+$/.test(text)) return null;
  const n = Number(text);
  return Number.isFinite(n) ? n : null;
}

function toHwnd(value: unknown): number | null {
  const n = toInt(value);
  return n !== null && n > 0 ? n : null;
}

function toPid(value: unknown): number | null {
  const n = toInt(value);
  return n !== null && n > 0 ? n : null;
}

function toCoord(value: unknown): number | null {
  return toInt(value);
}

/** C# P/Invoke 片段：窗口、坐标、鼠标、类名。 */
const WIN_CS = `using System;
using System.Text;
using System.Runtime.InteropServices;
public static class GmWin {
  [StructLayout(LayoutKind.Sequential)]
  public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
  [StructLayout(LayoutKind.Sequential)]
  public struct POINT { public int X; public int Y; }
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern void SwitchToThisWindow(IntPtr hWnd, bool fAltTab);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern IntPtr SetFocus(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, IntPtr lpdwProcessId);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);
  [DllImport("user32.dll")] public static extern IntPtr WindowFromPoint(POINT p);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT r);
  [DllImport("user32.dll")] public static extern bool GetClientRect(IntPtr hWnd, out RECT r);
  [DllImport("user32.dll")] public static extern bool ClientToScreen(IntPtr hWnd, ref POINT p);
  [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr hWnd, uint flags);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr hWnd, StringBuilder sb, int max);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint flags, uint dx, uint dy, int data, UIntPtr extra);
  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr hWnd);
}`;

/** 包一层 Add-Type + try/catch，单次脚本内完成 P/Invoke 调用。 */
function winScript(body: string): string {
  return [
    "$ErrorActionPreference='Stop';",
    "$__gm_v=$null;",
    "Add-Type -TypeDefinition @'",
    WIN_CS,
    "'@;",
    "try {",
    body,
    "} catch { }",
    emit("$__gm_v"),
  ].join("\n");
}

/** 进程 → 可执行文件完整路径；拿不到返回空串。 */
export async function exeOf(pid: unknown, ctx: PsCtx = {}): Promise<string> {
  const id = toPid(pid);
  if (id === null) return "";
  const script = [
    "$ErrorActionPreference='SilentlyContinue';",
    "$__gm_v='';",
    "try {",
    `  $__gm_p=Get-Process -Id ${id} -ErrorAction SilentlyContinue;`,
    "  if ($__gm_p -and $__gm_p.Path) { $__gm_v=[string]$__gm_p.Path }",
    "} catch { }",
    emit("$__gm_v"),
  ].join("\n");
  const value = await runPowerShellJson<unknown>(script, ctx);
  return typeof value === "string" ? value : "";
}

const TOKEN_CS = `using System;
using System.Runtime.InteropServices;
public static class GmTok {
  [DllImport("kernel32.dll", SetLastError = true)] public static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
  [DllImport("kernel32.dll", SetLastError = true)] public static extern bool CloseHandle(IntPtr h);
  [DllImport("advapi32.dll", SetLastError = true)] public static extern bool OpenProcessToken(IntPtr h, uint access, out IntPtr token);
  [DllImport("advapi32.dll", SetLastError = true)] public static extern bool GetTokenInformation(IntPtr token, int cls, IntPtr info, int len, out int need);
}`;

/** 目标进程是否以管理员身份运行（提权窗口的 SendInput 会被 UIPI 丢弃）。 */
export async function isElevated(pid: unknown, ctx: PsCtx = {}): Promise<boolean> {
  const id = toPid(pid);
  if (id === null) return false;
  const script = [
    "$ErrorActionPreference='SilentlyContinue';",
    "$__gm_v=$false;",
    "Add-Type -TypeDefinition @'",
    TOKEN_CS,
    "'@;",
    `$__gm_h=[GmTok]::OpenProcess(0x1000,$false,${id});`,
    "if ($__gm_h -ne [IntPtr]::Zero) {",
    "  $__gm_t=[IntPtr]::Zero;",
    "  if ([GmTok]::OpenProcessToken($__gm_h,0x0008,[ref]$__gm_t)) {",
    "    $__gm_buf=[Runtime.InteropServices.Marshal]::AllocHGlobal(4);",
    "    try {",
    "      $__gm_need=0;",
    "      if ([GmTok]::GetTokenInformation($__gm_t,20,$__gm_buf,4,[ref]$__gm_need)) {",
    "        $__gm_v=([Runtime.InteropServices.Marshal]::ReadInt32($__gm_buf) -ne 0)",
    "      }",
    "    } finally {",
    "      [Runtime.InteropServices.Marshal]::FreeHGlobal($__gm_buf);",
    "      [GmTok]::CloseHandle($__gm_t) | Out-Null",
    "    }",
    "  }",
    "  [GmTok]::CloseHandle($__gm_h) | Out-Null",
    "}",
    emit("$__gm_v"),
  ].join("\n");
  const value = await runPowerShellJson<unknown>(script, ctx);
  return value === true;
}

/** 把窗口带到前台（失败也不抛）。 */
export async function setForeground(hwnd: unknown, ctx: PsCtx = {}): Promise<boolean> {
  const h = toHwnd(hwnd);
  if (h === null) return false;
  const script = winScript([
    `$__gm_h=[IntPtr]${h};`,
    "[GmWin]::ShowWindow($__gm_h,9) | Out-Null;",
    "$__gm_v=[bool]([GmWin]::SetForegroundWindow($__gm_h))",
  ].join("\n"));
  return (await runPowerShellJson<unknown>(script, ctx)) === true;
}

/** 更强势地把窗口带到前台（坐标动作前用）。 */
export async function forceForeground(hwnd: unknown, ctx: PsCtx = {}): Promise<boolean> {
  const h = toHwnd(hwnd);
  if (h === null) return false;
  const body = [
    `$__gm_h=[IntPtr]${h};`,
    "$__gm_v=$false;",
    "if ([GmWin]::GetForegroundWindow() -eq $__gm_h) {",
    "  $__gm_v=$true",
    "} else {",
    "  [GmWin]::ShowWindow($__gm_h,9) | Out-Null;",
    "  [GmWin]::SwitchToThisWindow($__gm_h,$true);",
    "  $__gm_self=[GmWin]::GetCurrentThreadId();",
    "  $__gm_att=@();",
    "  $__gm_t=[GmWin]::GetWindowThreadProcessId($__gm_h,[IntPtr]::Zero);",
    "  if ($__gm_t -and $__gm_t -ne $__gm_self) {",
    "    if ([GmWin]::AttachThreadInput($__gm_self,$__gm_t,$true)) { $__gm_att += $__gm_t }",
    "  }",
    "  try {",
    "    [GmWin]::BringWindowToTop($__gm_h) | Out-Null;",
    "    [GmWin]::SetForegroundWindow($__gm_h) | Out-Null;",
    "    [GmWin]::SetFocus($__gm_h) | Out-Null",
    "  } finally {",
    "    foreach ($__gm_x in $__gm_att) {",
    "      [GmWin]::AttachThreadInput($__gm_self,$__gm_x,$false) | Out-Null",
    "    }",
    "  }",
    "  $__gm_v=([GmWin]::GetForegroundWindow() -eq $__gm_h)",
    "}",
  ].join("\n");
  return (await runPowerShellJson<unknown>(winScript(body), ctx)) === true;
}

/** 把窗口提到最前（不要求前台权限）。 */
export async function raiseWindow(hwnd: unknown, ctx: PsCtx = {}): Promise<boolean> {
  const h = toHwnd(hwnd);
  if (h === null) return false;
  const script = winScript([
    `$__gm_h=[IntPtr]${h};`,
    "[GmWin]::ShowWindow($__gm_h,9) | Out-Null;",
    "[GmWin]::SetWindowPos($__gm_h,[IntPtr]::new(-1),0,0,0,0,0x0001 -bor 0x0002 -bor 0x0040) | Out-Null;",
    "[GmWin]::SetWindowPos($__gm_h,[IntPtr]::new(-2),0,0,0,0,0x0001 -bor 0x0002 -bor 0x0040) | Out-Null;",
    "$__gm_v=$true",
  ].join("\n"));
  return (await runPowerShellJson<unknown>(script, ctx)) === true;
}

/** 最小化窗口（ShowWindow SW_MINIMIZE）。 */
export async function minimizeWindow(hwnd: unknown, ctx: PsCtx = {}): Promise<boolean> {
  const h = toHwnd(hwnd);
  if (h === null) return false;
  const script = winScript([
    `$__gm_h=[IntPtr]${h};`,
    "$__gm_v=[bool]([GmWin]::ShowWindow($__gm_h,6))",
  ].join("\n"));
  return (await runPowerShellJson<unknown>(script, ctx)) === true;
}

/** 坐标点上的窗口句柄（0 = 拿不到）。 */
export async function windowAt(x: unknown, y: unknown, ctx: PsCtx = {}): Promise<number> {
  const px = toCoord(x);
  const py = toCoord(y);
  if (px === null || py === null) return 0;
  const script = winScript([
    "$__gm_p=[GmWin+POINT]::new();",
    `$__gm_p.X=${px}; $__gm_p.Y=${py};`,
    "$__gm_v=[long]([GmWin]::WindowFromPoint($__gm_p))",
  ].join("\n"));
  const value = await runPowerShellJson<unknown>(script, ctx);
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

export type Rect = [number, number, number, number];

/** 窗口矩形 [left, top, right, bottom]；拿不到返回 null。 */
export async function windowRect(hwnd: unknown, ctx: PsCtx = {}): Promise<Rect | null> {
  const h = toHwnd(hwnd);
  if (h === null) return null;
  const script = winScript([
    `$__gm_h=[IntPtr]${h};`,
    "$__gm_r=[GmWin+RECT]::new();",
    "if ([GmWin]::GetWindowRect($__gm_h,[ref]$__gm_r)) {",
    "  $__gm_v=@($__gm_r.Left,$__gm_r.Top,$__gm_r.Right,$__gm_r.Bottom)",
    "}",
  ].join("\n"));
  const value = await runPowerShellJson<unknown>(script, ctx);
  if (!Array.isArray(value) || value.length !== 4) return null;
  const rect = value.map((v) => toInt(v));
  if (rect.some((v) => v === null)) return null;
  return rect as Rect;
}

export type Size = [number, number];
export type Point = [number, number];

/** 客户区尺寸 [w, h]；拿不到返回 null。 */
export async function clientSize(hwnd: unknown, ctx: PsCtx = {}): Promise<Size | null> {
  const h = toHwnd(hwnd);
  if (h === null) return null;
  const script = winScript([
    `$__gm_h=[IntPtr]${h};`,
    "$__gm_r=[GmWin+RECT]::new();",
    "if ([GmWin]::GetClientRect($__gm_h,[ref]$__gm_r)) {",
    "  $__gm_v=@($__gm_r.Right,$__gm_r.Bottom)",
    "}",
  ].join("\n"));
  const value = await runPowerShellJson<unknown>(script, ctx);
  if (!Array.isArray(value) || value.length !== 2) return null;
  const size = value.map((v) => toInt(v));
  if (size.some((v) => v === null)) return null;
  return size as Size;
}

/** 客户区左上角在屏幕上的位置；拿不到返回 null。 */
export async function clientOrigin(hwnd: unknown, ctx: PsCtx = {}): Promise<Point | null> {
  const h = toHwnd(hwnd);
  if (h === null) return null;
  const script = winScript([
    `$__gm_h=[IntPtr]${h};`,
    "$__gm_p=[GmWin+POINT]::new(); $__gm_p.X=0; $__gm_p.Y=0;",
    "if ([GmWin]::ClientToScreen($__gm_h,[ref]$__gm_p)) {",
    "  $__gm_v=@($__gm_p.X,$__gm_p.Y)",
    "}",
  ].join("\n"));
  const value = await runPowerShellJson<unknown>(script, ctx);
  if (!Array.isArray(value) || value.length !== 2) return null;
  const pt = value.map((v) => toInt(v));
  if (pt.some((v) => v === null)) return null;
  return pt as Point;
}

/** 取顶层窗口（坐标命中子控件时归一）；0 = 拿不到。 */
export async function rootWindow(hwnd: unknown, ctx: PsCtx = {}): Promise<number> {
  const h = toHwnd(hwnd);
  if (h === null) return 0;
  const script = winScript([
    `$__gm_h=[IntPtr]${h};`,
    "$__gm_v=[long]([GmWin]::GetAncestor($__gm_h,2))",
  ].join("\n"));
  const value = await runPowerShellJson<unknown>(script, ctx);
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/** 当前前台窗口句柄（0 = 拿不到）。 */
export async function foregroundHwnd(ctx: PsCtx = {}): Promise<number> {
  const script = winScript(
    "$__gm_v=[long]([GmWin]::GetForegroundWindow())",
  );
  const value = await runPowerShellJson<unknown>(script, ctx);
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/** 窗口类名（自绘界面常见 Qt5QWindowIcon / MMUIRenderSubWindowHW 之类）。 */
export async function className(hwnd: unknown, ctx: PsCtx = {}): Promise<string> {
  const h = toHwnd(hwnd);
  if (h === null) return "";
  const script = winScript([
    `$__gm_h=[IntPtr]${h};`,
    "$__gm_sb=[System.Text.StringBuilder]::new(256);",
    "if ([GmWin]::GetClassName($__gm_h,$__gm_sb,256) -gt 0) {",
    "  $__gm_v=$__gm_sb.ToString()",
    "} else {",
    "  $__gm_v=''",
    "}",
  ].join("\n"));
  const value = await runPowerShellJson<unknown>(script, ctx);
  return typeof value === "string" ? value : "";
}

/** 把文本放进剪贴板（Unicode 安全，中文输入用它 + Ctrl+V）。 */
export async function setClipboardText(text: unknown, ctx: PsCtx = {}): Promise<boolean> {
  const data = String(text ?? "");
  if (!data) return false;
  const b64 = Buffer.from(data, "utf8").toString("base64");
  const script = [
    "$ErrorActionPreference='SilentlyContinue';",
    "$__gm_v=$false;",
    "try {",
    `  $__gm_s=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64}'));`,
    "  for ($__gm_i=0; $__gm_i -lt 5 -and -not $__gm_v; $__gm_i++) {",
    "    try { Set-Clipboard -Value $__gm_s -ErrorAction Stop; $__gm_v=$true } catch { Start-Sleep -Milliseconds 60 }",
    "  }",
    "  if (-not $__gm_v) {",
    "    try { Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.Clipboard]::SetText($__gm_s); $__gm_v=$true } catch { }",
    "  }",
    "} catch { }",
    emit("$__gm_v"),
  ].join("\n");
  return (await runPowerShellJson<unknown>(script, ctx)) === true;
}

/** 真实鼠标点击（UIA Pattern 不可用时的兜底）。 */
export async function sendClick(x: unknown, y: unknown, ctx: PsCtx = {}): Promise<boolean> {
  const px = toCoord(x);
  const py = toCoord(y);
  if (px === null || py === null) return false;
  const script = winScript([
    `[GmWin]::SetCursorPos(${px},${py}) | Out-Null;`,
    "[GmWin]::mouse_event(0x0002,0,0,0,[UIntPtr]::Zero);",
    "[GmWin]::mouse_event(0x0004,0,0,0,[UIntPtr]::Zero);",
    "$__gm_v=$true",
  ].join("\n"));
  return (await runPowerShellJson<unknown>(script, ctx)) === true;
}

/** 移动鼠标到指定坐标。 */
export async function sendMove(x: unknown, y: unknown, ctx: PsCtx = {}): Promise<boolean> {
  const px = toCoord(x);
  const py = toCoord(y);
  if (px === null || py === null) return false;
  const script = winScript(
    `$__gm_v=[bool]([GmWin]::SetCursorPos(${px},${py}))`,
  );
  return (await runPowerShellJson<unknown>(script, ctx)) === true;
}

/** 在指定坐标滚动鼠标滚轮（delta 为负数表示向下）。 */
export async function sendWheel(
  x: unknown, y: unknown, delta: unknown, ctx: PsCtx = {},
): Promise<boolean> {
  const px = toCoord(x);
  const py = toCoord(y);
  const d = toCoord(delta);
  if (px === null || py === null || d === null) return false;
  const script = winScript([
    `[GmWin]::SetCursorPos(${px},${py}) | Out-Null;`,
    `[GmWin]::mouse_event(0x0800,0,0,${d},[UIntPtr]::Zero);`,
    "$__gm_v=$true",
  ].join("\n"));
  return (await runPowerShellJson<unknown>(script, ctx)) === true;
}

export interface CaptureResult {
  ok: boolean;
  width: number;
  height: number;
  error: string;
}

/**
 * 用 System.Drawing 把窗口客户区保存为 PNG。
 * 截图坐标因此与「客户区左上角 (0,0)」一致，和快照坐标可以直接对齐。
 */
export async function captureWindowPng(
  hwnd: unknown, path: string, ctx: PsCtx = {},
): Promise<CaptureResult> {
  const h = toHwnd(hwnd);
  const out = String(path ?? "");
  if (h === null || !out) {
    return { ok: false, width: 0, height: 0, error: "窗口句柄或保存路径无效" };
  }
  const escaped = out.replace(/'/g, "''");
  const script = [
    "$ErrorActionPreference='Stop';",
    "$__gm_v=[pscustomobject]@{ok=$false;width=0;height=0;error=''};",
    "Add-Type -TypeDefinition @'",
    WIN_CS,
    "'@;",
    "Add-Type -AssemblyName System.Drawing;",
    "try {",
    `  $__gm_h=[IntPtr]${h};`,
    "  $__gm_cr=[GmWin+RECT]::new();",
    "  [GmWin]::GetClientRect($__gm_h,[ref]$__gm_cr) | Out-Null;",
    "  $__gm_p=[GmWin+POINT]::new(); $__gm_p.X=0; $__gm_p.Y=0;",
    "  if (-not [GmWin]::ClientToScreen($__gm_h,[ref]$__gm_p)) { throw '无法读取客户区位置' }",
    "  $__gm_w=$__gm_cr.Right; $__gm_hh=$__gm_cr.Bottom;",
    "  if ($__gm_w -le 0 -or $__gm_hh -le 0) {",
    "    $__gm_wr=[GmWin+RECT]::new();",
    "    [GmWin]::GetWindowRect($__gm_h,[ref]$__gm_wr) | Out-Null;",
    "    $__gm_p.X=$__gm_wr.Left; $__gm_p.Y=$__gm_wr.Top;",
    "    $__gm_w=$__gm_wr.Right-$__gm_wr.Left; $__gm_hh=$__gm_wr.Bottom-$__gm_wr.Top",
    "  }",
    "  if ($__gm_w -le 0 -or $__gm_hh -le 0) { throw '窗口尺寸不可用' }",
    "  $__gm_bmp=[System.Drawing.Bitmap]::new($__gm_w,$__gm_hh);",
    "  $__gm_g=[System.Drawing.Graphics]::FromImage($__gm_bmp);",
    "  $__gm_g.CopyFromScreen($__gm_p.X,$__gm_p.Y,0,0,[System.Drawing.Size]::new($__gm_w,$__gm_hh));",
    `  $__gm_bmp.Save('${escaped}',[System.Drawing.Imaging.ImageFormat]::Png);`,
    "  $__gm_g.Dispose(); $__gm_bmp.Dispose();",
    "  $__gm_v=[pscustomobject]@{ok=$true;width=$__gm_w;height=$__gm_hh;error=''}",
    "} catch {",
    "  $__gm_v=[pscustomobject]@{ok=$false;width=0;height=0;error=[string]$_.Exception.Message}",
    "}",
    emit("$__gm_v"),
  ].join("\n");
  const value = await runPowerShellJson<Dict>(script, ctx);
  if (!value || value["ok"] !== true) {
    return {
      ok: false,
      width: 0,
      height: 0,
      error: typeof value?.["error"] === "string" ? value["error"] : "",
    };
  }
  return {
    ok: true,
    width: toInt(value["width"]) ?? 0,
    height: toInt(value["height"]) ?? 0,
    error: "",
  };
}

const HOTKEY_MARK = "__GM_HOTKEY__";
const HOTKEY_CS = `using System;
using System.Runtime.InteropServices;
public static class GmHot {
  [DllImport("user32.dll", SetLastError = true)] public static extern bool RegisterHotKey(IntPtr hWnd, int id, uint mods, uint vk);
  [DllImport("user32.dll", SetLastError = true)] public static extern bool UnregisterHotKey(IntPtr hWnd, int id);
  [DllImport("user32.dll")] public static extern int GetMessage(out MSG msg, IntPtr hWnd, uint min, uint max);
  [StructLayout(LayoutKind.Sequential)]
  public struct MSG {
    public IntPtr hwnd; public uint message; public UIntPtr wParam; public IntPtr lParam;
    public uint time; public int ptX; public int ptY; public uint lPrivate;
  }
}`;

const HOTKEY_SCRIPT = [
  "$ErrorActionPreference='Stop';",
  "Add-Type -TypeDefinition @'",
  HOTKEY_CS,
  "'@;",
  // MOD_CONTROL | MOD_ALT | MOD_SHIFT | MOD_NOREPEAT, VK_ESCAPE
  "if (-not [GmHot]::RegisterHotKey([IntPtr]::Zero,1,([uint32](0x0001 -bor 0x0002 -bor 0x0004 -bor 0x4000)),0x1B)) { exit 1 }",
  "$__gm_m=[GmHot+MSG]::new();",
  "while ([GmHot]::GetMessage([ref]$__gm_m,[IntPtr]::Zero,0,0) -gt 0) {",
  `  if ($__gm_m.message -eq 0x0312) { [Console]::Out.WriteLine('${HOTKEY_MARK}'); [Console]::Out.Flush() }`,
  "}",
  "[GmHot]::UnregisterHotKey([IntPtr]::Zero,1) | Out-Null",
].join("\n");

export interface HotkeyCtx {
  /** 注入长驻进程启动器（测试用，默认 node:child_process.spawn）。 */
  spawn?: typeof spawn;
}

let hotkeyProc: ChildProcess | null = null;

/**
 * 注册全局急停热键 Ctrl+Alt+Shift+Esc（常驻 PowerShell 消息循环）。
 *
 * Python 版用 daemon 线程 + GetMessage；这里用独立子进程，按一次打印一行，
 * 再在 Node 侧回调。返回 true 表示进程已启动（注册失败时进程会自行退出）。
 */
export function registerStopHotkey(
  onPress: () => void, ctx: HotkeyCtx = {},
): boolean {
  if (process.platform !== "win32") return false;
  if (hotkeyProc) return true;
  const spawner = ctx.spawn ?? spawn;
  try {
    const child = spawner("powershell.exe", [
      "-NoProfile", "-NonInteractive", "-STA", "-ExecutionPolicy", "Bypass",
      "-Command", HOTKEY_SCRIPT,
    ], {
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
    });
    hotkeyProc = child;
    let buffer = "";
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      buffer += chunk;
      let idx = buffer.indexOf("\n");
      while (idx >= 0) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (line === HOTKEY_MARK) {
          try {
            onPress();
          } catch {
            /* ignore */
          }
        }
        idx = buffer.indexOf("\n");
      }
    });
    child.on("error", () => {
      hotkeyProc = null;
    });
    child.on("close", () => {
      hotkeyProc = null;
    });
    return true;
  } catch {
    hotkeyProc = null;
    return false;
  }
}
