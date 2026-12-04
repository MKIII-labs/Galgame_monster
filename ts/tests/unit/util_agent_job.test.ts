/** 只读巡检：NO_FINDINGS 判定（对齐 app/agent_job.py 的 _findings）。 */
import { describe, expect, test } from "bun:test";
import { findingsOf, NO_FINDINGS, READONLY_TOOLS } from "../../apps/server/src/domain/agentJob.ts";

describe("agent job", () => {
  test("NO_FINDINGS：只有首行且整段很短才算无发现", () => {
    expect(findingsOf(NO_FINDINGS)).toBe(false);
    expect(findingsOf("NO_FINDINGS（今天无变化）")).toBe(false);
    expect(findingsOf("`NO_FINDINGS`")).toBe(false);
    expect(findingsOf("**NO_FINDINGS**。")).toBe(false);
    expect(findingsOf("NO FINDINGS")).toBe(false);
    expect(findingsOf("no_findings")).toBe(false);
    expect(findingsOf("")).toBe(false);
  });

  test("长篇报告里顺带提到 NO_FINDINGS 仍算有发现", () => {
    expect(findingsOf("NO_FINDINGS\n" + "x".repeat(100))).toBe(true);
    expect(findingsOf("发现 3 个问题：\n- a\n- b")).toBe(true);
  });

  test("只读工具白名单固定五项", () => {
    expect(READONLY_TOOLS).toEqual([
      "list_dir", "read_file", "search_files", "search_code", "repo_map",
    ]);
  });
});
