/**
 * 头像情绪状态的纯规则：非法状态不生效；等待不能覆盖“担心”；
 * 用户停止时不显示“满意”；瞬时状态有时长。
 */
import { expect, test } from "bun:test";

const g = globalThis as unknown as Record<string, unknown>;
if (!g.window) g.window = globalThis;
// @ts-expect-error 浏览器脚本由页面直接加载，没有类型声明
await import("../../../web/avatar-state.js");
const AS = (g.window as Record<string, unknown>).AvatarState as {
  STATES: string[];
  PRIORITY: Record<string, number>;
  TRANSIENT: Record<string, number>;
  resolve: (current: string, next: string, opts?: { stopped?: boolean }) => string;
  transientFor: (state: string) => number;
  isState: (state: string) => boolean;
};

test("9 个状态齐全且合法", () => {
  expect(AS.STATES).toEqual([
    "resting", "aware", "thinking", "working", "writing",
    "pleased", "concerned", "waiting", "welcome",
  ]);
  for (const s of AS.STATES) expect(AS.isState(s)).toBe(true);
  expect(AS.isState("sleeping")).toBe(false);
});

test("非法状态保持原样", () => {
  expect(AS.resolve("thinking", "sleeping")).toBe("thinking");
});

test("等待不覆盖担心", () => {
  expect(AS.resolve("concerned", "waiting")).toBe("concerned");
  expect(AS.resolve("thinking", "waiting")).toBe("waiting");
});

test("用户停止不显示满意", () => {
  expect(AS.resolve("writing", "pleased", { stopped: true })).toBe("resting");
  expect(AS.resolve("writing", "pleased", { stopped: false })).toBe("pleased");
});

test("瞬时状态时长", () => {
  expect(AS.transientFor("pleased")).toBe(1200);
  expect(AS.transientFor("welcome")).toBe(1500);
  expect(AS.transientFor("thinking")).toBe(0);
  expect(AS.transientFor("resting")).toBe(0);
});
