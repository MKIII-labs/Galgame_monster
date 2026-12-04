/**
 * 工具日志崩溃恢复：结果未知的调用只提示一次，读类工具与已完成的调用不进入提示。
 */
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as journal from "../../apps/server/src/domain/toolJournal.ts";

const DIR = mkdtempSync(join(tmpdir(), "gm-journal-"));

afterAll(() => {
  rmSync(DIR, { recursive: true, force: true });
});

test("崩溃恢复提示只给一次：acknowledgePending 后不再重复", () => {
  const sid = "s_recover_once";
  journal.intent(sid, "c1", "write_file", { path: "a.txt" }, DIR);
  expect(journal.pending(sid, DIR)).toHaveLength(1);

  const text = journal.pendingText(sid, DIR);
  expect(text).toContain("write_file");
  expect(journal.acknowledgePending(sid, DIR)).toBe(1);

  expect(journal.pending(sid, DIR)).toHaveLength(0);
  expect(journal.pendingText(sid, DIR)).toBe("");
  expect(journal.acknowledgePending(sid, DIR)).toBe(0);
});

test("读类工具与已有 outcome 的调用不进入恢复提示", () => {
  const sid = "s_recover_filter";
  journal.intent(sid, "c2", "read_file", { path: "a.txt" }, DIR);
  journal.intent(sid, "c3", "write_file", { path: "b.txt" }, DIR);
  journal.outcome(sid, "c3", true, "", 10, DIR);

  expect(journal.pending(sid, DIR)).toHaveLength(0);
  expect(journal.acknowledgePending(sid, DIR)).toBe(0);
});
