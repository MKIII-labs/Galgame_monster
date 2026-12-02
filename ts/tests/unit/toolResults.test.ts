/** 工具结果去重 / 截断 / 精读。 */
import { describe, expect, test } from "bun:test";
import {
  dedupeToolResult, newToolStore, readToolResult, truncateToolResult,
} from "../../apps/server/src/domain/agent/toolResults.ts";

describe("toolResults", () => {
  test("短结果不去重；长结果重复时只回一行", () => {
    const seen = new Map() as Map<string, [number, string]>;
    expect(dedupeToolResult(seen, 1, "read_file", "short")).toEqual(["short", false]);
    const big = "x".repeat(300);
    const [first, dup1] = dedupeToolResult(seen, 2, "read_file", big);
    expect(first).toBe(big);
    expect(dup1).toBe(false);
    const [second, dup2] = dedupeToolResult(seen, 3, "read_file", big);
    expect(dup2).toBe(true);
    expect(second).toContain("与第 2 次工具结果（read_file）完全相同");
    expect(second).toContain("省略 300 字");
  });

  test("超长结果保头保尾并登记句柄，可精读", () => {
    const store = newToolStore();
    const text = "a".repeat(100) + "b".repeat(850) + "c".repeat(50);
    const out = truncateToolResult(store, text, false, "read_file", 300, 100, 50);
    expect(out.startsWith("a".repeat(100))).toBe(true);
    expect(out.endsWith("c".repeat(50))).toBe(true);
    expect(out).toContain("中间省略 850 字，共 1000 字；开头 100 字与结尾 50 字已回灌");
    expect(out).toContain("read_tool_result(handle=");
    const handle = /handle="([^"]+)"/.exec(out)?.[1] ?? "";
    expect(handle.startsWith("r")).toBe(true);
    expect(handle.length).toBe(11);

    const rr = readToolResult(store, { handle, start: 0, end: 10 });
    expect(rr.ok).toBe(true);
    expect(rr.brief).toBe("第 0–10 字 / 共 1000 字");
    expect(rr.text).toContain("aaaaaaaaaa");
  });

  test("句柄不存在 / 查询命中 / 没命中", () => {
    const store = newToolStore();
    const miss = readToolResult(store, { handle: "r000" });
    expect(miss.ok).toBe(false);
    expect(miss.text).toContain("不存在或已失效");

    const text = "alpha\nbeta line\n" + "z".repeat(400);
    store.handles.set("r123", { name: "read_file", text });
    const hit = readToolResult(store, { handle: "r123", query: "beta", context: 1 });
    expect(hit.ok).toBe(true);
    expect(hit.brief).toBe("命中 1 处");
    expect(hit.text).toContain("L2 [偏移 6] beta line");
    expect(hit.text).toContain("  ‹ alpha");

    const none = readToolResult(store, { handle: "r123", query: "nope" });
    expect(none.brief).toBe("没有命中");
  });

  test("截断句柄超过上限时淘汰最早的", () => {
    const store = newToolStore();
    for (let i = 0; i < 8; i++) {
      truncateToolResult(store, "q".repeat(400) + String(i), false, "read_file", 300, 100, 50);
    }
    expect(store.handles.size).toBe(6);
  });
});
