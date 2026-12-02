/**
 * 提醒调度（对齐 app/scheduler.py）：时间解析 / 开关 / 任务 CRUD。
 * tick 的触发链路在 tasks-api 集成测试里覆盖；这里只测不依赖共享 DATA_DIR 的部分，
 * 避免与其他单测文件的临时目录互相污染。
 */
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dataDir = mkdtempSync(join(tmpdir(), "gm-sched-test-"));
const tasksFile = join(dataDir, "tasks.json");
writeFileSync(tasksFile, JSON.stringify({ items: [] }));

afterAll(() => {
  try {
    rmSync(dataDir, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
});

const load = () => import("../../apps/server/src/domain/scheduler.ts");

function localStamp(d: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
    + ` ${p(d.getHours())}:${p(d.getMinutes())}`;
}

test("parseAt：epoch 与三种字符串格式", async () => {
  const sch = await load();
  expect(sch.parseAt(1700000000)).toBe(1700000000);
  const d = new Date(2026, 10, 29, 12, 30, 0, 0);
  expect(sch.parseAt("2026-11-29 12:30")).toBe(d.getTime() / 1000);
  expect(sch.parseAt("2026-11-29T12:30")).toBe(d.getTime() / 1000);
  expect(sch.parseAt("2026/11/29 12:30")).toBe(d.getTime() / 1000);
  expect(sch.parseAt("2026-02-30 10:00")).toBeNull();
  expect(sch.parseAt("abc")).toBeNull();
  expect(sch.parseAt("")).toBeNull();
  expect(sch.parseAt(0)).toBeNull();
  expect(sch.parseAt(-5)).toBeNull();
});

test("switchOn：缺失默认开，关闭值识别", async () => {
  const sch = await load();
  expect(sch.switchOn("reminders_enabled", true, { reminders_enabled: false })).toBe(false);
  expect(sch.switchOn("reminder_inapp_enabled", true, { reminder_inapp_enabled: "off" }))
    .toBe(false);
  expect(sch.switchOn("reminder_system_enabled", true, { reminder_system_enabled: "NO" }))
    .toBe(false);
  expect(sch.switchOn("some_flag", false, { some_flag: true })).toBe(true);
  expect(sch.switchOn("missing_flag", true, {})).toBe(true);
  expect(sch.switchOn("missing_flag", false, {})).toBe(false);
});

test("任务 CRUD（非 reminder 不触碰系统通知）", async () => {
  const sch = await load();
  sch.configureScheduler(tasksFile);
  writeFileSync(tasksFile, JSON.stringify({ items: [] }));

  const task = sch.addTask("s_test", 1900000000, "开会", "chat");
  expect(String(task["id"]).startsWith("t_")).toBe(true);
  expect(task["title"]).toBe("提醒：开会");
  expect(task["created_at"]).toBeGreaterThan(0);
  expect(sch.listTasks().length).toBe(1);
  expect(sch.findTask(task["id"])?.["text"]).toBe("开会");

  const off = sch.setEnabled(task["id"], false);
  expect(off?.["enabled"]).toBe(false);
  expect(sch.findTask("nope")).toBeNull();
  expect(sch.removeTask(task["id"])).toBe(true);
  expect(sch.removeTask(task["id"])).toBe(false);
  expect(sch.listTasks().length).toBe(0);

  const stamp = localStamp(new Date(1900000000 * 1000));
  expect(sch.parseAt(stamp)).not.toBeNull();
});
