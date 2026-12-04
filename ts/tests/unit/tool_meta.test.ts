/**
 * 工具分类元数据：写 / 预取 / Git / 命令集合只维护一处，避免新增工具漏改。
 */
import { expect, test } from "bun:test";
import { agentToolSchemas } from "../../apps/server/src/domain/agent/schemas.ts";
import {
  EXTRA_WRITE_TOOLS, FORMAT_TOOLS, GIT_READ_TOOLS, GIT_WRITE_TOOLS, PREFETCH_READ_TOOLS, READ_BEFORE_WRITE,
  REVIEW_READ_TOOLS, RUN_TOOLS, SELF_CHECK_TOOLS, SHELL_TOOLS, WRITE_TOOLS,
} from "../../apps/server/src/domain/agent/toolMeta.ts";
import * as approvals from "../../apps/server/src/domain/agent/approvals.ts";

const SCHEMA_NAMES = new Set<string>(
  agentToolSchemas({}).map((s) => String(((s as Record<string, unknown>)["function"] as Record<string, unknown>)?.["name"] ?? "")),
);

function subset(child: Set<string>, parent: Set<string>): string[] {
  return [...child].filter((x) => !parent.has(x));
}

test("写入审批复用同一份 WRITE_TOOLS", () => {
  expect(approvals.WRITE_TOOLS).toBe(WRITE_TOOLS);
});

test("分类集合关系一致", () => {
  expect(subset(READ_BEFORE_WRITE, WRITE_TOOLS)).toEqual([]);
  expect(subset(SELF_CHECK_TOOLS, WRITE_TOOLS)).toEqual([]);
  expect(subset(FORMAT_TOOLS, WRITE_TOOLS)).toEqual([]);
  expect(subset(EXTRA_WRITE_TOOLS, WRITE_TOOLS)).toEqual([]);
  expect([...GIT_READ_TOOLS].filter((x) => GIT_WRITE_TOOLS.has(x))).toEqual([]);
  expect([...WRITE_TOOLS].filter((x) => RUN_TOOLS.has(x) || SHELL_TOOLS.has(x))).toEqual([]);
});

test("集合里的工具都有 schema（Git 提交等内部写操作除外）", () => {
  const sets = [
    WRITE_TOOLS, PREFETCH_READ_TOOLS, REVIEW_READ_TOOLS,
    RUN_TOOLS, SHELL_TOOLS, GIT_READ_TOOLS,
  ];
  for (const set of sets) {
    expect(subset(set, SCHEMA_NAMES)).toEqual([]);
  }
});
