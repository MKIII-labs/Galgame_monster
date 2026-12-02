/** 工具结果落盘（spill）。 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";

type Spill = typeof import("../../apps/server/src/domain/agent/spill.ts");

async function loadSpill(): Promise<Spill> {
  return await import("../../apps/server/src/domain/agent/spill.ts");
}

describe("spill", () => {
  test("save / load / meta / valid", async () => {
    const { save, load, meta, valid } = await loadSpill();
    const dir = mkdtempSync(join(tmpdir(), "gm-spill-"));
    try {
      const loc = save("s1", "read_file", "hello\nworld", dir);
      expect(valid(loc)).toBe(true);
      expect(loc.startsWith("sp_")).toBe(true);
      expect(load(loc, dir)).toBe("hello\nworld");
      const m = meta(loc, dir) as Record<string, unknown>;
      expect(m["tool"]).toBe("read_file");
      expect(m["chars"]).toBe(11);
      expect(m["session"]).toBe("s1");
      expect(load("sp_zzz", dir)).toBeNull();
      expect(valid("nope")).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("keyLines 只挑报错/失败/警告行", async () => {
    const { keyLines } = await loadSpill();
    const text = "start\nERROR: boom\nall good\n失败：超时\nwarning: x\n";
    expect(keyLines(text)).toEqual(["ERROR: boom", "失败：超时", "warning: x"]);
  });

  test("findOffsets 字面量 / 正则 / 零命中", async () => {
    const { findOffsets } = await loadSpill();
    const text = "alpha\nbeta line\n" + "z".repeat(50);
    const [total, hits] = findOffsets(text, "beta", false, false, 1, 20);
    expect(total).toBe(1);
    expect(hits[0].line).toBe(2);
    expect(hits[0].offset).toBe(6);
    expect(hits[0].before).toEqual(["alpha"]);

    const [t2, h2] = findOffsets(text, "BETA", true, true, 0, 20);
    expect(t2).toBe(1);
    expect(h2[0].text).toBe("beta line");

    expect(findOffsets(text, "nope")[0]).toBe(0);
    expect(() => findOffsets(text, "(", true)).toThrow();
  });

  test("gc 按文件数淘汰最旧", async () => {
    const { save, load, gc } = await loadSpill();
    const dir = mkdtempSync(join(tmpdir(), "gm-spill-gc-"));
    try {
      const a = save("s", "t", "a".repeat(10), dir, 0, 0);
      await Bun.sleep(5);
      save("s", "t", "b".repeat(10), dir, 0, 0);
      await Bun.sleep(5);
      const c = save("s", "t", "c".repeat(10), dir, 0, 0);
      gc(dir, 2, 0);
      expect(load(a, dir)).toBeNull();
      expect(load(c, dir)).toBe("c".repeat(10));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
