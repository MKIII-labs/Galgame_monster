/** 工具守卫：调用指纹 / 失败熔断。 */
import { describe, expect, test } from "bun:test";
import { callSignature, failureSignature, failureStreak } from "../../apps/server/src/domain/agent/guard.ts";

describe("工具守卫", () => {
  test("callSignature 键排序", () => {
    expect(callSignature("read_file", { b: 2, a: 1 }))
      .toBe('read_file|{"a": 1, "b": 2}');
    expect(callSignature("read_file", { path: "a.txt" }))
      .toBe('read_file|{"path": "a.txt"}');
  });

  test("failureSignature 忽略表面参数，failureStreak 连续计数", () => {
    const s1 = failureSignature("read_file", { path: "a", timeout: 10 }, "❌ 【工具错误】NOT_FOUND");
    const s2 = failureSignature("read_file", { path: "a", timeout: 30 }, "x NOT_FOUND y");
    expect(s1).toBe(s2);
    const st = { key: "", n: 0 };
    expect(failureStreak(st, s1)).toBe(1);
    expect(failureStreak(st, s2)).toBe(2);
    expect(failureStreak(st, "other")).toBe(1);
  });
});
