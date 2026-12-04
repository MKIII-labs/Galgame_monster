/**
 * 使用时长统计的纯函数：
 * - 本地日期 / 小时；
 * - 今日 / 本周（周一起）/ 本月 / 累计边界；
 * - 分类与范围回退；
 * - CSV 中文表头与转义。
 *
 * 需要数据库的累加、持久化与接口行为放在
 * ts/tests/integration/activity-api.ts（会启动独立后端进程）。
 */
import { expect, test } from "bun:test";
import {
  activityBounds,
  activityCsv,
  dayKey,
  hourOf,
  normalizeCategory,
  normalizeRange,
} from "../../apps/server/src/domain/activityTime.ts";

function localMs(y: number, m: number, d: number, h = 0, min = 0, s = 0): number {
  return new Date(y, m - 1, d, h, min, s, 0).getTime();
}

test("本地日期与小时按本地时区取", () => {
  const ts = localMs(2026, 12, 4, 9, 5);
  expect(dayKey(ts)).toBe("2026-12-04");
  expect(hourOf(ts)).toBe(9);
});

test("今日 / 本周 / 本月边界：周一为起点", () => {
  const now = localMs(2026, 12, 4, 15, 30);      // 周五
  expect(activityBounds("day", now)).toMatchObject({
    from: "2026-12-04", to: "2026-12-05",
  });
  expect(activityBounds("week", now)).toMatchObject({
    from: "2026-11-30", to: "2026-12-07",
  });
  expect(activityBounds("month", now)).toMatchObject({
    from: "2026-12-01", to: "2027-01-01",
  });
  expect(activityBounds("all", now)).toMatchObject({ from: "", to: "" });
});

test("未知分类 / 范围回退到 other / day", () => {
  expect(normalizeCategory("code")).toBe("code");
  expect(normalizeCategory("nope")).toBe("other");
  expect(normalizeRange("month")).toBe("month");
  expect(normalizeRange("nope")).toBe("day");
});

test("CSV 导出含 UTF-8 BOM、中文表头与逗号转义", () => {
  const csv = activityCsv([
    { date: "2026-12-04", hour: 9, category: "chat", label: "对话与问答", seconds: 60 },
    { date: "2026-12-04", hour: 10, category: "code", label: "写代码,含逗号", seconds: 30 },
  ]);
  expect(csv.charCodeAt(0)).toBe(0xfeff);
  expect(csv).toContain("日期,小时,分类,秒数,分钟");
  expect(csv).toContain("2026-12-04,09,对话与问答,60.0,1.0");
  expect(csv).toContain('"写代码,含逗号"');
});
