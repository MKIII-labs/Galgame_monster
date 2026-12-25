/**
 * 只读检索工具隔离子进程：灾难性正则被硬超时 kill，主事件循环不被阻塞。
 */
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { extractBareCalls } from "../../apps/server/src/domain/llm/text.ts";
import { runReadToolAsync } from "../../apps/server/src/domain/agent/runTool.ts";

const root = mkdtempSync(join(tmpdir(), "gm-read-iso-"));
// 多行灾难性输入：每行回溯约 0.4s，8 行足以超过 1s 隔离超时
writeFileSync(join(root, "victim.txt"), ("a".repeat(50) + "X\n").repeat(8));
writeFileSync(join(root, "normal.txt"), "hello needle world\n");

afterAll(() => {
  try {
    rmSync(root, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
});

test("search_files 灾难性正则：子进程超时被杀，主事件循环持续运转", async () => {
  const old = process.env["GM_READ_TOOL_TIMEOUT_MS"];
  process.env["GM_READ_TOOL_TIMEOUT_MS"] = "1000";
  let ticks = 0;
  const timer = setInterval(() => { ticks += 1; }, 25);
  try {
    const t0 = Date.now();
    const text = await runReadToolAsync(root, "search_files", { pattern: "(a+)+$" });
    const elapsed = Date.now() - t0;
    expect(text).toContain("TIMEOUT");
    expect(text).toContain("已终止子进程");
    expect(elapsed).toBeLessThan(8000);
    // 子进程卡住期间主事件循环仍能跑定时器，说明同步回溯没有占住主线程
    expect(ticks).toBeGreaterThanOrEqual(3);
  } finally {
    clearInterval(timer);
    if (old === undefined) delete process.env["GM_READ_TOOL_TIMEOUT_MS"];
    else process.env["GM_READ_TOOL_TIMEOUT_MS"] = old;
  }
}, 15000);

test("search_files 正常检索仍可用（隔离子进程结果透传）", async () => {
  const text = await runReadToolAsync(root, "search_files", { pattern: "needle" });
  expect(text).toContain("normal.txt");
  expect(text).not.toContain("TIMEOUT");
}, 15000);

test("extractBareCalls 大输入有界：仍能摘出末尾裸调用且不卡顿", () => {
  const filler = ("const a = { x: 1 }; ".repeat(2000));
  const big = filler + '\n{"calls":[{"tool":"read_file","args":{"path":"a.txt"}}]}';
  const t0 = Date.now();
  const [before, block] = extractBareCalls(big);
  expect(Date.now() - t0).toBeLessThan(1500);
  expect(block).toContain('"read_file"');
  expect(before.length).toBeLessThan(big.length);
});
