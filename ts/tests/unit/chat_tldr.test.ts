/** 后台 AI TL;DR 摘要：提示词截取 / 输出清理 / 公式成对校验 / 触发条件。 */
import { expect, test } from "bun:test";
import {
  cleanTldrOutput, clipPromptText, hasBalancedMathDelimiters, shouldSummarizeMessage, TLDR_PROMPT,
} from "../../apps/server/src/domain/chat/tldr.ts";

test("clipPromptText：短文本原样保留，长文本保留头尾", () => {
  expect(clipPromptText("短回答 $a_1$", 100)).toBe("短回答 $a_1$");
  const raw = Array.from({ length: 30 }, (_, i) => String(i % 10)).join("");
  const out = clipPromptText(raw, 12);
  expect(out).toContain("…");
  expect(out.startsWith("012345678")).toBe(true);
  expect(out.endsWith("789")).toBe(true);
});

test("hasBalancedMathDelimiters：只接受成对公式定界符", () => {
  expect(hasBalancedMathDelimiters("公式 $a_1+b_1$ 与 $$\\int_0^1 x\\,dx$$")).toBe(true);
  expect(hasBalancedMathDelimiters("\\(x\\to0\\) 和 \\[y=1\\]")).toBe(true);
  expect(hasBalancedMathDelimiters("价格 \\$5 不是公式")).toBe(true);
  expect(hasBalancedMathDelimiters("坏公式 $a_1 + b_1")).toBe(false);
  expect(hasBalancedMathDelimiters("坏行内 \\(x+1")).toBe(false);
});

test("cleanTldrOutput：去掉外层代码围栏和前缀，保留 Markdown/LaTeX", () => {
  expect(cleanTldrOutput("```markdown\n- 结论是 $a_1$。\n```")).toBe("- 结论是 $a_1$。");
  expect(cleanTldrOutput("TL;DR：**结果**是 $\\sqrt\\pi/2$。")).toBe("**结果**是 $\\sqrt\\pi/2$。");
  expect(cleanTldrOutput("被截断的 $a_1 + b_1")).toBe("");
  expect(cleanTldrOutput("   ")).toBe("");
});

test("shouldSummarizeMessage：只在没有显式摘要的长回答上触发", () => {
  const longText = "这是一个足够长的回答。".repeat(30) + " $x_1$";
  expect(TLDR_PROMPT).toContain("TL;DR");
  expect(shouldSummarizeMessage({ role: "assistant", content: longText })).toBe(true);
  expect(shouldSummarizeMessage({ role: "assistant", content: "短回答" })).toBe(false);
  expect(shouldSummarizeMessage({ role: "user", content: longText })).toBe(false);
  expect(shouldSummarizeMessage({ role: "assistant", content: longText, interrupted: true })).toBe(false);
  expect(shouldSummarizeMessage({
    role: "assistant", content: longText, end_reason: { kind: "network", text: "断线" },
  })).toBe(false);
  expect(shouldSummarizeMessage({
    role: "assistant", content: longText, end_reason: { kind: "done", summary: "显式摘要" },
  })).toBe(false);
  expect(shouldSummarizeMessage({
    role: "assistant", content: longText,
    run_meta: { tldr: ["显式摘要"], tldr_source: "summary" },
  })).toBe(false);
  // 已有 AI 摘要但回答继续输出（内容变化）时允许重新生成覆盖
  expect(shouldSummarizeMessage({
    role: "assistant", content: longText,
    run_meta: { tldr: ["旧 AI 摘要"], tldr_source: "ai" },
  })).toBe(true);
});
