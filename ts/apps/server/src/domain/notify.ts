/**
 * Windows 系统级提醒（对齐 app/notify.py）：注册/删除计划任务，让程序没开时也能到点弹通知。
 *
 * 两条实测结论保持不变：
 * 1. 创建计划任务不需要管理员，用 PowerShell Register-ScheduledTask 即可；
 * 2. 必须带 -AllowStartIfOnBatteries / -DontStopIfGoingOnBatteries，否则笔记本电池供电时会被静默跳过。
 * 中文标题/正文不经过命令行，改用 UTF-8 JSON 载荷文件。
 */
import { existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DATA_DIR, ROOT, writeJson } from "@gm/shared";

export const NOTIFY_DIR = join(DATA_DIR, "notify");
const PS1 = join(ROOT, "scripts", "notify.ps1");
const TASK_PREFIX = "Galgame_monster_Reminder_";

function runPs(script: string): [boolean, string] {
  try {
    const proc = Bun.spawnSync([
      "powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", script,
    ], { stdout: "pipe", stderr: "pipe", timeout: 30_000 });
    const out = (new TextDecoder().decode(proc.stdout)
      + new TextDecoder().decode(proc.stderr)).trim();
    return [(proc.exitCode ?? 1) === 0, out];
  } catch (e) {
    return [false, `${(e as Error).name}: ${(e as Error).message}`];
  }
}

/** 异步版：不阻塞事件循环（配置保存后的批量同步走这里）。 */
async function runPsAsync(script: string): Promise<[boolean, string]> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const proc = Bun.spawn([
      "powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", script,
    ], { stdout: "pipe", stderr: "pipe" });
    timer = setTimeout(() => {
      try {
        proc.kill();
      } catch {
        /* ignore */
      }
    }, 30_000);
    const [out, err, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return [code === 0, (out + err).trim()];
  } catch (e) {
    return [false, `${(e as Error).name}: ${(e as Error).message}`];
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

/** 把通知内容写成 UTF-8 JSON，供 notify.ps1 读取；返回绝对路径。 */
export function writePayload(
  taskId: unknown, title: string, text: string, repeat = "",
): string {
  mkdirSync(NOTIFY_DIR, { recursive: true });
  const path = join(NOTIFY_DIR, `${String(taskId)}.json`);
  writeJson(path, { title, text, repeat });
  return path;
}

export function payloadPath(taskId: unknown): string {
  return join(NOTIFY_DIR, `${String(taskId)}.json`);
}

export function taskName(taskId: unknown): string {
  return TASK_PREFIX + String(taskId);
}

export interface RegisterItem {
  id: string;
  at: Date;
  title: string;
  text: string;
  repeat?: string;
}

function repeatOf(v: string | undefined): string {
  return v === "daily" || v === "weekly" ? v : "";
}

function registerCall(name: string): string {
  return `Register-ScheduledTask -TaskName '${name}' `
    + "-Action $act -Trigger $trg -Settings $set -Force | Out-Null;";
}

/** 单个任务的载荷 + Action / Trigger / Settings 构造语句（不含 Register 调用）。 */
function taskSetup(item: RegisterItem, rep: string): string {
  const payload = writePayload(item.id, item.title, item.text, rep);
  const at = item.at;
  const atStr = `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`
    + `T${pad(at.getHours())}:${pad(at.getMinutes())}:${pad(at.getSeconds())}`;
  // 重复提醒直接用系统触发器，程序关闭期间也能每天 / 每周继续弹；
  // 一次性任务仍用 -Once，由 notify.ps1 或调度器收尾时注销。
  const trigger = rep === "daily"
    ? `$trg=New-ScheduledTaskTrigger -Daily -At ([datetime]'${atStr}');`
    : rep === "weekly"
      ? "$trg=New-ScheduledTaskTrigger -Weekly "
        + `-DaysOfWeek $(([datetime]'${atStr}').DayOfWeek) -At ([datetime]'${atStr}');`
      : `$trg=New-ScheduledTaskTrigger -Once -At ([datetime]'${atStr}');`;
  return "$act=New-ScheduledTaskAction -Execute 'powershell.exe' "
    + `-Argument '-NoProfile -ExecutionPolicy Bypass -File "${PS1}" -Payload "${payload}"';`
    + trigger
    + "$set=New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries "
    + "-DontStopIfGoingOnBatteries -StartWhenAvailable;";
}

/** 注册计划任务；repeat 为 daily / weekly 时建重复触发器，否则一次性。返回 [ok, 输出]。 */
export function register(
  taskId: unknown, at: Date, title: string, text: string, repeat = "",
): [boolean, string] {
  const item: RegisterItem = {
    id: String(taskId), at, title, text, repeat: repeatOf(repeat),
  };
  const ps = "$ErrorActionPreference='Stop';" + taskSetup(item, item.repeat ?? "")
    + registerCall(taskName(taskId))
    + "Write-Output 'OK'";
  const [ok, out] = runPs(ps);
  return [ok && out.includes("OK"), out];
}

/**
 * 批量注册：所有任务拼进**一次** PowerShell，避免 N 条提醒起 N 个进程。
 * 每个任务独立 try/catch 并输出 `OK:<id>` / `FAIL:<id>`，返回注册失败的 id 集合。
 */
export async function registerMany(items: RegisterItem[]): Promise<Set<string>> {
  const failed = new Set<string>();
  if (!items.length) return failed;
  let ps = "$ErrorActionPreference='Stop';";
  for (const item of items) {
    let setup = "";
    try {
      setup = taskSetup(item, repeatOf(item.repeat));
    } catch {
      failed.add(item.id);
      continue;
    }
    const name = taskName(item.id).replace(/'/g, "''");
    const tag = item.id.replace(/'/g, "''");
    ps += "try {" + setup + registerCall(name)
      + `Write-Output 'OK:${tag}';`
      + `} catch { Write-Output 'FAIL:${tag}'; }`;
  }
  const [, out] = await runPsAsync(ps);
  const lines = new Set(out.split(/\r?\n/).map((l) => l.trim()));
  for (const item of items) {
    if (!lines.has(`OK:${item.id}`)) failed.add(item.id);
  }
  return failed;
}

/** 删除计划任务（不存在也算成功）。 */
export function unregister(taskId: unknown): [boolean, string] {
  const name = taskName(taskId);
  const ps = "$ErrorActionPreference='SilentlyContinue';"
    + `Unregister-ScheduledTask -TaskName '${name}' -Confirm:$false;`
    + "Write-Output 'OK'";
  const [ok, out] = runPs(ps);
  return [ok && out.includes("OK"), out];
}

/** 批量删除计划任务，并清掉对应的载荷文件。 */
export async function unregisterMany(taskIds: unknown[]): Promise<void> {
  const ids = taskIds.map(String).filter(Boolean);
  if (!ids.length) return;
  const names = ids.map((id) => `'${taskName(id).replace(/'/g, "''")}'`).join(",");
  const ps = "$ErrorActionPreference='SilentlyContinue';"
    + `@(${names}) | ForEach-Object { Unregister-ScheduledTask -TaskName $_ -Confirm:$false };`
    + "Write-Output 'OK'";
  await runPsAsync(ps);
  ids.forEach(cleanupPayload);
}

/** 清掉本应用注册但不在 keep 里的计划任务与载荷（启动时清理历史残留）。 */
export async function prune(keepIds: Iterable<unknown>): Promise<void> {
  const keep = Array.from(keepIds).map(String).filter(Boolean);
  const keepPs = keep.map((id) => `'${id.replace(/'/g, "''")}'`).join(",");
  const ps = "$ErrorActionPreference='SilentlyContinue';"
    + `$prefix='${TASK_PREFIX}';`
    + `$keep=@(${keepPs});`
    + "Get-ScheduledTask -TaskName ($prefix+'*') -ErrorAction SilentlyContinue "
    + "| Where-Object { $keep -notcontains $_.TaskName.Substring($prefix.Length) } "
    + "| ForEach-Object { Unregister-ScheduledTask -TaskName $_.TaskName -Confirm:$false };"
    + "Write-Output 'OK'";
  await runPsAsync(ps);
  try {
    readdirSync(NOTIFY_DIR).forEach((name) => {
      if (!name.endsWith(".json")) return;
      const id = name.slice(0, -5);
      if (!keep.includes(id)) rmSync(join(NOTIFY_DIR, name), { force: true });
    });
  } catch {
    /* 目录不存在 / 读取失败忽略 */
  }
}

export function cleanupPayload(taskId: unknown): void {
  try {
    rmSync(payloadPath(taskId), { force: true });
  } catch {
    /* ignore */
  }
}

/** 本机是否具备「系统级提醒」的条件（Windows + 有 notify.ps1）。 */
export function available(): boolean {
  return process.platform === "win32" && existsSync(PS1);
}
