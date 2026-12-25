/**
 * 笔记版本对比：Phase 4 起统一消费 DiffDocument（hunks + word_diff）→ rowsFromDoc，
 * 不再有手写 LCS / 1200 行退化。
 */
import { expect, test } from "bun:test";

const g = globalThis as unknown as Record<string, unknown>;
if (!g.window) g.window = globalThis;
if (!g.GMIDE) g.GMIDE = {};
// @ts-expect-error 浏览器脚本由页面直接加载，没有类型声明
await import("../../../web/ide-diff.js");
// @ts-expect-error 浏览器脚本由页面直接加载，没有类型声明
await import("../../../web/notes-diff.js");
const GMIDE = g.GMIDE as {
  diff: {
    rowsFromDoc: (doc: unknown) => {
      rows: Array<{
        kind: "same" | "add" | "del" | "gap";
        text: string;
        oldNo?: number;
        newNo?: number;
        segments?: Array<{ kind: "eq" | "add" | "del"; text: string }> | null;
      }>;
      hunkAt: number[];
    };
  };
};
const NoteDiff = g.NoteDiff as { rowsFromDoc: typeof GMIDE.diff.rowsFromDoc };

const DOC = {
  hunks: [{
    old_start: 1, new_start: 1, gap_before: 0,
    old: ["a", "b"], new: ["a", "x"],
    old_kinds: ["ctx", "del"], new_kinds: ["ctx", "ins"],
    word_diff: [{
      old_line: 2, new_line: 2,
      old_segments: [{ kind: "del", text: "b" }],
      new_segments: [{ kind: "add", text: "x" }],
    }],
  }],
  gap_after: 2,
};

test("DiffDocument → 统一行视图：same / del / add / gap 与行号", () => {
  const out = GMIDE.diff.rowsFromDoc(DOC);
  expect(out.hunkAt).toEqual([1]);
  expect(out.rows.map((r) => r.kind)).toEqual(["same", "del", "add", "gap"]);
  expect(out.rows[0]).toMatchObject({ text: "a", oldNo: 1, newNo: 1 });
  expect(out.rows[1]).toMatchObject({ text: "b", oldNo: 2 });
  expect(out.rows[1].segments?.[0]).toEqual({ kind: "del", text: "b" });
  expect(out.rows[2]).toMatchObject({ text: "x", newNo: 2 });
  expect(out.rows[2].segments?.[0]).toEqual({ kind: "add", text: "x" });
  expect(out.rows[3].kind).toBe("gap");
});

test("多个 hunk 带折叠提示，空文档给占位", () => {
  const two = GMIDE.diff.rowsFromDoc({
    hunks: [
      { old_start: 1, new_start: 1, gap_before: 0, old: ["a"], new: ["A"], old_kinds: ["del"], new_kinds: ["ins"] },
      { old_start: 10, new_start: 10, gap_before: 8, old: ["z"], new: ["Z"], old_kinds: ["del"], new_kinds: ["ins"] },
    ],
  });
  expect(two.rows.some((r) => r.kind === "gap" && /8 个隐藏/.test(r.text))).toBe(true);
  expect(two.hunkAt.length).toBe(2);
  const empty = GMIDE.diff.rowsFromDoc({ hunks: [] });
  expect(empty.rows.length).toBe(1);
  expect(empty.rows[0].kind).toBe("gap");
});

test("NoteDiff 门面与 GMIDE.diff.rowsFromDoc 输出一致", () => {
  const a = NoteDiff.rowsFromDoc(DOC);
  const b = GMIDE.diff.rowsFromDoc(DOC);
  expect(a).toEqual(b);
});
