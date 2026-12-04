/**
 * 版本对比的逐行差异纯函数：相同行保留、新增/删除分别标记，
 * 超长文件退化为逐行配对并标记 truncated。
 */
import { expect, test } from "bun:test";

const g = globalThis as unknown as Record<string, unknown>;
if (!g.window) g.window = globalThis;
// @ts-expect-error 浏览器脚本由页面直接加载，没有类型声明
await import("../../../web/notes-diff.js");
const NoteDiff = g.NoteDiff as {
  diffLines: (a: string, b: string, max?: number) => {
    rows: Array<{ type: "same" | "add" | "del"; text: string }>;
    truncated: boolean;
  };
};

test("相同、新增、删除行", () => {
  const res = NoteDiff.diffLines("a\nb\nc", "a\nx\nc");
  expect(res.truncated).toBe(false);
  expect(res.rows.filter((r) => r.type === "same").length).toBe(2);
  expect(res.rows.filter((r) => r.type === "add").map((r) => r.text)).toEqual(["x"]);
  expect(res.rows.filter((r) => r.type === "del").map((r) => r.text)).toEqual(["b"]);
});

test("完全相同没有增删", () => {
  const res = NoteDiff.diffLines("a\nb", "a\nb");
  expect(res.rows.every((r) => r.type === "same")).toBe(true);
});

test("超过上限退化为逐行配对", () => {
  const res = NoteDiff.diffLines("a\nb\nc", "a\nb\nd", 2);
  expect(res.truncated).toBe(true);
  expect(res.rows.some((r) => r.type === "del" && r.text === "c")).toBe(true);
  expect(res.rows.some((r) => r.type === "add" && r.text === "d")).toBe(true);
});
