/**
 * /api/compose 提示词：结构保持规则。
 *
 * 不调用模型；只锁定「轻改按输入结构保持、深度具体化必须分行」的约束
 * 不会在后续改动中丢失。
 */
import { describe, expect, test } from "bun:test";
import { buildComposePrompt, composeRuleFor } from "../../apps/server/src/api/compose.ts";

describe("compose 提示词：结构保持", () => {
  test("polish / shorten / expand 都要求保持输入结构", () => {
    for (const action of ["polish", "shorten", "expand"]) {
      const rule = composeRuleFor(action, "", false, "auto");
      expect(rule).toBeTruthy();
      expect(rule).toContain("保持输入结构");
      expect(rule).toContain("相同行数");
      expect(rule).toContain("\\n");
    }
  });

  test("translate 与 check.rewrite 也保留分行", () => {
    expect(composeRuleFor("translate", "英文", false, "auto")).toContain("原文几行");
    const check = composeRuleFor("check", "", false, "auto");
    expect(check).toContain("分点");
    expect(check).toContain("\\n");
  });

  test("spec 固定四行", () => {
    expect(composeRuleFor("spec", "", false, "auto")).toContain("正好四段");
  });

  test("deep/trae 单段输入必须拆成 3–5 段，不能压成一整段", () => {
    const deep = composeRuleFor("deep", "", false, "trae") || "";
    expect(deep).toContain("提示词优化器");
    expect(deep).toContain("分点");
    expect(deep).toContain("编号");
    expect(deep).toContain("3–5 段");
    expect(deep).toContain("禁止把整条指令压成一整段");
    expect(deep).toContain("\\n");
    // 不能再出现「单段输出保持一段」的旧约束
    expect(deep).not.toContain("不要强行分点");
  });

  test("deep/task 五问各占一行并带标签", () => {
    const task = composeRuleFor("deep", "", false, "task") || "";
    expect(task).toContain("五问各占一行");
    expect(task).toContain("分成 5 行");
    expect(task).toContain("禁止把五项合并成一段");
    expect(task).toContain("\\n");
  });

  test("deep 的澄清结果至少两行", () => {
    const deep = composeRuleFor("deep", "", false, "trae") || "";
    expect(deep).toContain("2–4 行澄清请求");
  });

  test("第二遍具体化也要求保持分行", () => {
    const refine = composeRuleFor("deep", "", true, "trae") || "";
    expect(refine).toContain("第二遍");
    expect(refine).toContain("不要合并成一段");
  });

  test("deep 的 auto 使用 trae 规则", () => {
    const auto = composeRuleFor("deep", "", false, "auto") || "";
    expect(auto).toContain("提示词优化器");
    expect(auto).toContain("3–5 段");
  });

  test("buildComposePrompt 保留原文与 JSON 输出约束", () => {
    const rule = composeRuleFor("polish", "", false, "auto") || "";
    const prompt = buildComposePrompt(rule, "polish", "1. 改登录页\n2. 加测试");
    expect(prompt).toContain("1. 改登录页");
    expect(prompt).toContain("2. 加测试");
    expect(prompt).toContain('"text"');
  });
});
