/** 提醒开关决策与旧提醒下一次触发时间（不启动 PowerShell）。 */
import { expect, test } from "bun:test";
import { planSwitchTasks } from "../../apps/server/src/domain/scheduler.ts";
import { nextOccurrenceAt } from "../../apps/server/src/domain/calendar.ts";
import { systemRemindersOn } from "../../apps/server/src/domain/reminderSwitches.ts";

type Dict = Record<string, unknown>;

test("systemRemindersOn：总开关与系统通知都开才算开", () => {
  expect(systemRemindersOn({ reminders_enabled: true, reminder_system_enabled: true }))
    .toBe(true);
  expect(systemRemindersOn({ reminders_enabled: false, reminder_system_enabled: true }))
    .toBe(false);
  expect(systemRemindersOn({ reminders_enabled: true, reminder_system_enabled: "off" }))
    .toBe(false);
  expect(systemRemindersOn({})).toBe(true);
});

test("planSwitchTasks：关闭总开关时全部注销，启用时只同步启用项", () => {
  const tasks: Dict[] = [
    { id: "t_a", kind: "reminder", enabled: true, paused: false },
    { id: "t_b", kind: "reminder", enabled: false, paused: false },
    { id: "t_c", kind: "reminder", enabled: true, paused: true },
    { id: "t_d", kind: "chat", enabled: true, paused: false },
  ];
  expect(planSwitchTasks(tasks, true)).toEqual({
    sync: ["t_a"], remove: ["t_b", "t_c"],
  });
  expect(planSwitchTasks(tasks, false)).toEqual({
    sync: [], remove: ["t_a", "t_b", "t_c"],
  });
});

test("nextOccurrenceAt：一次性看未来，重复事项找下一次", () => {
  const now = Date.now() / 1000;
  expect(nextOccurrenceAt({ start_at: now + 600, end_at: now + 660 }, now))
    .toBeCloseTo(now + 600, 3);
  expect(nextOccurrenceAt({ start_at: now - 7200, end_at: now - 7140 }, now))
    .toBe(0);

  const base = new Date((now - 3 * 86400) * 1000);
  base.setHours(9, 0, 0, 0);
  const next = nextOccurrenceAt({
    start_at: base.getTime() / 1000,
    end_at: base.getTime() / 1000 + 60,
    rrule: "FREQ=DAILY",
  }, now);
  expect(next).toBeGreaterThan(now);
  expect(next).toBeLessThanOrEqual(now + 2 * 86400);
});
