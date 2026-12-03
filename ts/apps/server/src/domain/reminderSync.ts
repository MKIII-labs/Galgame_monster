/**
 * 提醒开关 / 计划任务的一致性入口。
 *
 * 配置保存后调用 afterConfigSave：只有提醒相关键变了才同步，避免每次保存设置都跑 PowerShell。
 * 启动后调用 reconcileReminderTasks：恢复应保留的任务，清掉历史残留。
 */
import { resolve } from "node:path";
import { DATA_DIR, ROOT } from "@gm/shared";
import * as notify from "./notify.ts";
import { applySwitches } from "./scheduler.ts";
import { applySystemSwitch } from "./calendar.ts";
import { systemRemindersOn } from "./reminderSwitches.ts";

// 只有这两项影响 Windows 计划任务；应用内 / 日程开关不需要跑 PowerShell。
const REMINDER_KEYS = new Set([
  "reminders_enabled",
  "reminder_system_enabled",
]);

function syncAll(): Promise<Set<string>> {
  return (async () => {
    const keep = new Set<string>();
    if (!notify.available()) return keep;
    (await applySwitches()).forEach((id) => keep.add(id));
    (await applySystemSwitch()).forEach((key) => keep.add(key));
    return keep;
  })();
}

/** 计划任务名全局唯一，只有默认数据目录才允许做全量清理，避免测试 / 临时实例误删。 */
function canPruneGlobal(): boolean {
  return resolve(DATA_DIR) === resolve(ROOT, "data");
}

// 配置保存只触发同步、不等待结果：串行队列避免连续保存时多次 PowerShell 并发打架。
let queue: Promise<void> = Promise.resolve();

function enqueue(job: () => Promise<void>): void {
  queue = queue.then(job).catch((e) => {
    console.log(`[提醒] 同步系统计划任务失败：${(e as Error).message}`);
  });
}

/** 配置保存成功后调用；只处理提醒相关键，立即返回，同步在后台串行执行。 */
export function afterConfigSave(changed: readonly string[]): void {
  if (!changed.some((k) => REMINDER_KEYS.has(k))) return;
  enqueue(async () => {
    const keep = await syncAll();
    // 明确关掉系统提醒时，顺带清掉已删除 / 过期提醒残留的计划任务
    if (canPruneGlobal() && !systemRemindersOn()) await notify.prune(new Set());
    else if (canPruneGlobal() && keep.size) await notify.prune(keep);
  });
}

/** 启动后调用一次：恢复应保留的任务，并清掉删除 / 过期后残留的计划任务（后台执行）。 */
export function reconcileReminderTasks(): void {
  if (!notify.available()) return;
  enqueue(async () => {
    const keep = await syncAll();
    if (!canPruneGlobal()) return;
    // 空库且系统提醒仍开着时不清理：数据异常时宁可留下残留，也不能误删真实提醒。
    if (keep.size || !systemRemindersOn()) await notify.prune(keep);
  });
}
