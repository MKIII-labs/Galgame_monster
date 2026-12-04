/**
 * 会话事实一致性：只报告「文件与命令」章节里同一 key 被改写的情况。
 */
import { expect, test } from "bun:test";
import {
  asFacts, conflictBlock, diffFacts, extractFacts,
} from "../../apps/server/src/domain/sessionFacts.ts";

const OLD = `## 目标
完成 B 组

## 文件与命令
- ts/a.ts：旧实现
- \`bun test tests/unit\`：通过

## 关键决定与理由
- 先做低风险项`;

const NEW = `## 目标
完成 B 组

## 文件与命令
- ts/a.ts：新实现
- \`bun test tests/unit\`：通过
- ts/b.ts：新增

## 关键决定与理由
- 先做低风险项`;

test("只从文件与命令章节提取事实", () => {
  const facts = extractFacts(OLD);
  expect(facts.length).toBe(2);
  expect(facts[0].key).toContain("ts/a.ts");
  expect(facts.some((f) => f.key.includes("先做低风险项"))).toBe(false);
});

test("同一 key 值变化才算冲突", () => {
  const conflicts = diffFacts(extractFacts(OLD), extractFacts(NEW), 100);
  expect(conflicts.length).toBe(1);
  expect(conflicts[0].key).toContain("ts/a.ts");
  expect(conflicts[0].before).toContain("旧实现");
  expect(conflicts[0].after).toContain("新实现");
  expect(conflicts[0].at).toBe(100);
});

test("冲突提示只展示最近 24 小时内的条目", () => {
  const block = conflictBlock({
    session_memory_conflicts: diffFacts(extractFacts(OLD), extractFacts(NEW), 1000),
  }, 1200);
  expect(block).toContain("ts/a.ts");
  expect(block).toContain("旧实现 → 新实现");
  expect(conflictBlock({ session_memory_conflicts: [] }, 1200)).toBe("");
  expect(conflictBlock({
    session_memory_conflicts: [{ key: "x", before: "a", after: "b", at: 1 }],
  }, 90000)).toBe("");
});

test("从会话字段读回事实时过滤坏行", () => {
  expect(asFacts([{ key: "a", value: "b" }, null, { key: "", value: "x" }]))
    .toEqual([{ key: "a", value: "b" }]);
});
