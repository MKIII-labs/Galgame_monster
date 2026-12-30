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

test("runReadTool raw 保留全文；默认按配置 tool_result_max 截断（不再固定 20k）", async () => {
  const rt = await import("../../apps/server/src/domain/agent/runTool.ts");
  const { loadConfig } = await import("../../apps/server/src/domain/config.ts");
  const rawLimit = loadConfig()["tool_result_max"];
  const limit = rawLimit === undefined || rawLimit === null
    ? 30000 : Math.max(0, Math.trunc(Number(rawLimit)) || 0);
  const raw = rt.runReadTool(root, "read_file", { path: "big.txt" }, {}, { raw: true });
  const out = rt.runReadTool(root, "read_file", { path: "big.txt" });
  expect(raw.length).toBeGreaterThan(20000);
  expect(raw).not.toContain("结果过长已截断");
  if (limit > 0 && raw.length > limit) {
    expect(out.length).toBeLessThanOrEqual(limit + 60);
    expect(out).toContain("结果过长已截断");
  } else {
    expect(out).toBe(raw);
  }
});
