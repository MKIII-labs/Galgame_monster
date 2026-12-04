/**
 * 会话记忆增量更新：模型只回变化章节，合并时必须保留未提及的旧章节。
 */
import { expect, test } from "bun:test";
import {
  mergeMemoryPatch, splitMemorySections,
} from "../../apps/server/src/domain/sessionMemory.ts";

const OLD = `## 目标
做完 P2

## 已完成
- P0
- P1

## 未完成与下一步
- P2`;

test("切分保留标题与正文", () => {
  const sections = splitMemorySections(OLD);
  expect(sections.map((s) => s.title)).toEqual(["目标", "已完成", "未完成与下一步"]);
  expect(sections[1].body).toContain("- P1");
});

test("补丁只替换提到的章节，其余原样保留", () => {
  const merged = mergeMemoryPatch(OLD, `## 已完成
- P0
- P1
- P2 部分

## 错误与修复
- 轮转前先聚合`);
  expect(merged).toContain("## 目标\n做完 P2");
  expect(merged).toContain("- P2 部分");
  expect(merged).not.toContain("- P1\n- P2\n"); // 旧「已完成」整节被替换
  expect(merged).toContain("## 错误与修复\n- 轮转前先聚合");
  expect(merged).toContain("## 未完成与下一步\n- P2");
});

test("没有有效章节时返回空串，交给上层整篇重写", () => {
  expect(mergeMemoryPatch(OLD, "")).toBe("");
  expect(mergeMemoryPatch(OLD, "改了一下" )).toBe("");
});
