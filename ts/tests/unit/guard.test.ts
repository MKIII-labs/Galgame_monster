/** 工具守卫：连续重复 / 滑动窗口 / 失败熔断。 */
import { describe, expect, test } from "bun:test";
import {
  LOOP_WINDOW_LIMIT, REPEAT_LIMIT, callSignature, failureSignature, failureStreak,
  repeatGuard, resetLoopWindow, windowHits,
} from "../../apps/server/src/domain/agent/guard.ts";

describe("工具守卫", () => {
  test("callSignature 键排序", () => {
    expect(callSignature("read_file", { b: 2, a: 1 }))
      .toBe('read_file|{"a": 1, "b": 2}');
    expect(callSignature("read_file", { path: "a.txt" }))
      .toBe('read_file|{"path": "a.txt"}');
  });

  test("repeatGuard 只统计连续相同", () => {
    const st = { sig: "", n: 0 };
    const a = "a";
    expect(repeatGuard(st, a)).toBe(false); // 1
    expect(repeatGuard(st, a)).toBe(false); // 2
    expect(repeatGuard(st, "b")).toBe(false); // b 打断，重置为 1
    expect(st.n).toBe(1);
    for (let i = 2; i < REPEAT_LIMIT; i++) expect(repeatGuard(st, "b")).toBe(false);
    expect(repeatGuard(st, "b")).toBe(true); // 第 5 次
  });

  test("repeatGuard limit=0 不拦", () => {
    const st = { sig: "", n: 0 };
    for (let i = 0; i < 10; i++) expect(repeatGuard(st, "x", 0)).toBe(false);
  });

  test("windowHits 抓交错循环，reset 后清零", () => {
    const st = { hist: [] as string[] };
    expect(windowHits(st, "a")).toBe(false);
    expect(windowHits(st, "b")).toBe(false);
    expect(windowHits(st, "a")).toBe(false);
    expect(windowHits(st, "b")).toBe(false);
    expect(windowHits(st, "a")).toBe(false);
    expect(windowHits(st, "b")).toBe(false);
    expect(windowHits(st, "a")).toBe(true); // a 第 4 次 → 拦截
    resetLoopWindow(st);
    expect(windowHits(st, "a")).toBe(false);
    expect(LOOP_WINDOW_LIMIT).toBe(4);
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
