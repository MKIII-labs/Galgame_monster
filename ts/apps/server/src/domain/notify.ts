/**
 * Windows 系统级提醒（对齐 app/notify.py）：注册/删除计划任务，让程序没开时也能到点弹通知。
 *
 * 两条实测结论保持不变：
 * 1. 创建计划任务不需要管理员，用 PowerShell Register-ScheduledTask 即可；
 * 2. 必须带 -AllowStartIfOnBatteries / -DontStopIfGoingOnBatteries，否则笔记本电池供电时会被静默跳过。
 * 中文标题/正文不经过命令行，改用 UTF-8 JSON 载荷文件。
 */
import { existsSync, mkdirSync, rmSync } from "node:fs";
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

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

/** 把通知内容写成 UTF-8 JSON，供 notify.ps1 读取；返回绝对路径。 */
export function writePayload(taskId: unknown, title: string, text: string): string {
  mkdirSync(NOTIFY_DIR, { recursive: true });
  const path = join(NOTIFY_DIR, `${String(taskId)}.json`);
  writeJson(path, { title, text });
  return path;
}

export function payloadPath(taskId: unknown): string {
  return join(NOTIFY_DIR, `${String(taskId)}.json`);
}

export function taskName(taskId: unknown): string {
  return TASK_PREFIX + String(taskId);
}

/** 注册一次性计划任务；返回 [ok, 输出]。 */
export function register(
  taskId: unknown, at: Date, title: string, text: string,
): [boolean, string] {
  const payload = writePayload(taskId, title, text);
  const atStr = `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`
    + `T${pad(at.getHours())}:${pad(at.getMinutes())}:${pad(at.getSeconds())}`;
  const name = taskName(taskId);
  const ps = "$ErrorActionPreference='Stop';"
    + "$act=New-ScheduledTaskAction -Execute 'powershell.exe' "
    + `-Argument '-NoProfile -ExecutionPolicy Bypass -File "${PS1}" -Payload "${payload}"';`
    + `$trg=New-ScheduledTaskTrigger -Once -At ([datetime]'${atStr}');`
    + "$set=New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries "
    + "-DontStopIfGoingOnBatteries -StartWhenAvailable;"
    + `Register-ScheduledTask -TaskName '${name}' -Action $act -Trigger $trg `
    + "-Settings $set -Force | Out-Null;"
    + "Write-Output 'OK'";
  const [ok, out] = runPs(ps);
  return [ok && out.includes("OK"), out];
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
