import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "gm-tool-raw-"));
writeFileSync(join(root, "big.txt"), "x".repeat(30000));

afterAll(() => {
  try {
    rmSync(root, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
});

test("runReadTool raw 保留全文，默认仍按 20k 截断", async () => {
  const rt = await import("../../apps/server/src/domain/agent/runTool.ts");
  const raw = rt.runReadTool(root, "read_file", { path: "big.txt" }, {}, { raw: true });
  const clipped = rt.runReadTool(root, "read_file", { path: "big.txt" });
  expect(raw.length).toBeGreaterThan(20000);
  expect(clipped.length).toBeLessThanOrEqual(20040);
  expect(clipped).toContain("结果过长已截断");
});
