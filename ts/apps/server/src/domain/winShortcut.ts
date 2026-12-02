/**
 * Windows 快捷方式（.lnk）读写：对齐 app/win_shortcut.py。
 *
 * 为什么需要：任务栏按钮图标按 AppUserModelID 找「同 ID 的快捷方式」，
 * 只设窗口 icon 不够。Python 版用 ctypes 直调 COM（IShellLinkW + IPropertyStore）。
 *
 * TS 侧降级说明（未迁移）：
 * - .lnk 的基础字段（target / args / workdir / icon）通过 PowerShell 的
 *   WScript.Shell COM 对象读写（spawn），行为与 Python 的 IShellLinkW 等价；
 * - System.AppUserModel.ID 必须走 IPropertyStore，WScript.Shell 没有这个能力，
 *   因此 `aumid` 只做显式降级（不写入、不读回），并在返回说明里标注；
 * - SHChangeNotify 没有等价的命令行入口，只保留 ie4uinit 刷新缓存。
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";

/** 全新环境（没有任何已存在的快捷方式）时用的 ID；与 desktop/main.js 的兜底值一致。 */
export const AUMID = "GalgameMonster.Desktop";

export interface ProcResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

/** 可注入的命令执行器（测试用它替代真实 PowerShell / reg）。 */
export type CommandRunner = (cmd: string, args: string[]) => ProcResult;

export function spawnRunner(cmd: string, args: string[]): ProcResult {
  const r = spawnSync(cmd, args, {
    encoding: "utf8", windowsHide: true, timeout: 20_000,
  });
  const stderr = r.stderr ?? "";
  return {
    status: r.status,
    stdout: r.stdout ?? "",
    stderr: r.error ? `${stderr}${stderr ? "\n" : ""}${r.error.message}` : stderr,
  };
}

function isWindows(): boolean {
  return process.platform === "win32";
}

/** 开始菜单里的快捷方式路径。 */
export function startMenuLnk(appData = process.env.APPDATA ?? ""): string {
  return resolve(
    appData, "Microsoft", "Windows", "Start Menu", "Programs", "Galgame_monster.lnk",
  );
}

/** 任务栏上已固定的那条（如果用户固定过）。 */
export function pinnedLnk(appData = process.env.APPDATA ?? ""): string {
  return resolve(
    appData, "Microsoft", "Internet Explorer", "Quick Launch",
    "User Pinned", "TaskBar", "Galgame_monster.lnk",
  );
}

/** os.path.normcase(normpath(...)) 的近似：绝对化、统一反斜杠、小写。 */
function normPath(p: unknown): string {
  const raw = String(p ?? "").trim();
  if (!raw) return "";
  try {
    return resolve(raw).replace(/[\\/]+/g, "\\").replace(/\\+$/, "").toLowerCase();
  } catch {
    return raw.replace(/[\\/]+/g, "\\").toLowerCase();
  }
}

/** 比较两个路径是否相同（大小写 / 斜杠不敏感）。 */
export function samePath(a: unknown, b: unknown): boolean {
  return normPath(a) === normPath(b);
}

/** 参数比较：Python 用 normcase，等价于统一斜杠 + 小写。 */
function sameArgs(a: unknown, b: unknown): boolean {
  const norm = (v: unknown): string => String(v ?? "").replace(/\//g, "\\").toLowerCase();
  return norm(a) === norm(b);
}

/** "path,index" → "path"（Python 的 icon.split(",")[0]）。 */
export function iconBase(icon: unknown): string {
  return String(icon ?? "").split(",")[0];
}

/** PowerShell 单引号字符串转义。 */
export function psQuote(text: unknown): string {
  return `'${String(text ?? "").replace(/'/g, "''")}'`;
}

export interface ShortcutFields {
  target?: string;
  args?: string;
  workdir?: string;
  icon?: string;
  /** 未迁移：IPropertyStore 才能读，TS 侧恒为空 */
  aumid?: string;
}

/** 解析 PowerShell 输出的 JSON；失败返回 null。 */
export function parseShortcutJson(out: unknown): ShortcutFields | null {
  const s = String(out ?? "").trim();
  if (!s) return null;
  const lo = s.indexOf("{");
  const hi = s.lastIndexOf("}");
  if (lo < 0 || hi <= lo) return null;
  let data: unknown;
  try {
    data = JSON.parse(s.slice(lo, hi + 1));
  } catch {
    return null;
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const row = data as Record<string, unknown>;
  const out2: ShortcutFields = {};
  for (const key of ["target", "args", "workdir", "icon"] as const) {
    if (typeof row[key] === "string") out2[key] = row[key] as string;
  }
  return out2;
}

/** 读回快捷方式用的 PowerShell 命令（导出便于单测断言转义）。 */
export function buildReadCommand(lnk: string): [string, string[]] {
  const q = psQuote(lnk);
  const script = "$ErrorActionPreference='Stop';"
    + `if(-not (Test-Path -LiteralPath ${q})){exit 2};`
    + `$s=(New-Object -ComObject WScript.Shell).CreateShortcut(${q});`
    + "ConvertTo-Json -Compress -InputObject ([ordered]@{"
    + "target=$s.TargetPath;args=$s.Arguments;workdir=$s.WorkingDirectory;icon=$s.IconLocation})";
  return ["powershell", ["-NoProfile", "-NonInteractive", "-Command", script]];
}

/** 读回 {target, args, workdir, icon}；文件不存在或失败返回 {}。 */
export function readShortcut(lnk: string, runner: CommandRunner = spawnRunner): ShortcutFields {
  if (!isWindows() || !existsSync(lnk)) return {};
  try {
    const [cmd, args] = buildReadCommand(lnk);
    const r = runner(cmd, args);
    if (r.status !== 0) return {};
    return parseShortcutJson(r.stdout) ?? {};
  } catch {
    return {};
  }
}

/** 让资源管理器重新读取图标（不重启 explorer）。 */
export function refreshShellIcons(runner: CommandRunner = spawnRunner): void {
  if (!isWindows()) return;
  // 未迁移：SHChangeNotify(0x08000000) 需要 shell32 调用，改用 ie4uinit 重建缓存。
  try {
    runner("ie4uinit.exe", ["-show"]);
  } catch {
    /* 刷新失败不影响应用启动 */
  }
}

export interface EnsureResult {
  ok: boolean;
  note: string;
}

/**
 * 确保快捷方式存在、内容与期望一致。
 * 内容已经对就完全不碰文件；图标比 .lnk 新时重写一次并刷新外壳缓存。
 */
export function ensureShortcut(
  lnk: string,
  target: string,
  args = "",
  icon = "",
  aumid: string = AUMID,
  workdir = "",
  desc = "Galgame_monster",
  runner: CommandRunner = spawnRunner,
): EnsureResult {
  if (!isWindows()) return { ok: false, note: "非 Windows，跳过" };
  if (!target || !existsSync(target)) return { ok: false, note: `目标不存在：${target}` };

  const cur = readShortcut(lnk, runner);
  const same = Boolean(cur.target) && samePath(cur.target, target)
    && samePath(cur.workdir, workdir)
    && samePath(iconBase(cur.icon), icon)
    && sameArgs(cur.args, args);
  let iconNewer = false;
  try {
    if (icon && existsSync(icon) && existsSync(lnk)) {
      iconNewer = statSync(icon).mtimeMs > statSync(lnk).mtimeMs + 2000;
    }
  } catch {
    iconNewer = false;
  }
  if (same && !iconNewer) return { ok: true, note: "已存在" };

  try {
    const parent = dirname(lnk);
    if (parent) mkdirSync(parent, { recursive: true });
    const q = psQuote(lnk);
    const script = "$ErrorActionPreference='Stop';"
      + `$s=(New-Object -ComObject WScript.Shell).CreateShortcut(${q});`
      + `$s.TargetPath=${psQuote(target)};`
      + `$s.Arguments=${psQuote(args)};`
      + `$s.WorkingDirectory=${psQuote(workdir)};`
      + `$s.Description=${psQuote(desc)};`
      + (icon ? `$s.IconLocation=${psQuote(icon)};` : "")
      + "$s.Save()";
    const r = runner("powershell", ["-NoProfile", "-NonInteractive", "-Command", script]);
    if (r.status !== 0) {
      return { ok: false, note: `写入失败：${(r.stderr || r.stdout || "").trim()}` };
    }
  } catch (e) {
    return { ok: false, note: `写入失败：${(e as Error).message}` };
  }

  if (iconNewer) refreshShellIcons(runner);
  let note = iconNewer ? "已刷新图标" : "已创建";
  if (aumid) {
    note += "；AUMID 未迁移：WScript.Shell 不能写 System.AppUserModel.ID"
      + "（需 COM IPropertyStore），任务栏可能仍显示默认图标";
  }
  return { ok: true, note };
}

/**
 * 把 AUMID 注册到 HKCU，让通知中心显示自己的应用名 / 图标。
 * Python 用 winreg；这里用 reg.exe（spawn），失败只影响显示名。
 */
export function ensureAppIdentity(
  aumid: string = AUMID,
  name = "Galgame_monster",
  icon = "",
  runner: CommandRunner = spawnRunner,
): EnsureResult {
  if (!isWindows() || !aumid) return { ok: false, note: "非 Windows 或缺少 AUMID" };
  const keyPath = `HKCU\\Software\\Classes\\AppUserModelId\\${aumid}`;
  try {
    const r1 = runner("reg.exe", [
      "add", keyPath, "/v", "DisplayName", "/t", "REG_SZ", "/d", name, "/f",
    ]);
    if (r1.status !== 0) {
      return { ok: false, note: `写入失败：${(r1.stderr || r1.stdout || "").trim()}` };
    }
    if (icon && existsSync(icon)) {
      const r2 = runner("reg.exe", [
        "add", keyPath, "/v", "IconUri", "/t", "REG_SZ", "/d", icon, "/f",
      ]);
      if (r2.status !== 0) {
        return { ok: false, note: `写入失败：${(r2.stderr || r2.stdout || "").trim()}` };
      }
    }
    return { ok: true, note: keyPath };
  } catch (e) {
    return { ok: false, note: `写入失败：${(e as Error).message}` };
  }
}
