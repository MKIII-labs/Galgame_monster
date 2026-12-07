/**
 * 阅读器单段译文校验纯函数单测：硬/软问题分类与修复提示。
 */
import { expect, test } from "bun:test";
import {
  repairPrompt,
  validateBlock,
} from "../../apps/server/src/domain/reader_validate.ts";
import type { ValidateIssue } from "../../apps/server/src/domain/reader_validate.ts";

function codes(issues: ValidateIssue[]): string[] {
  return issues.map((i) => i.code);
}

test("空译文：empty hard，且安全处理 null / 非字符串", () => {
  const issues = validateBlock({ src: "Hello world", dst: "   " });
  expect(issues).toEqual([{ code: "empty", hard: true }]);

  const safe = validateBlock({
    src: null as unknown as string,
    dst: undefined as unknown as string,
  });
  expect(codes(safe)).toEqual(["empty"]);
  expect(safe[0].hard).toBe(true);
});

test("占位符不一致：placeholder hard", () => {
  const issues = validateBlock({
    src: "See ⟦F1⟧ and ⟦F2⟧.",
    dst: "看这里。",
  });
  expect(issues.some((i) => i.code === "placeholder" && i.hard)).toBe(true);
});

test("解释性话术：meta hard", () => {
  const issues = validateBlock({
    src: "This is a sentence.",
    dst: "根据原文，这里是译文。",
    lang: "zh",
  });
  expect(issues.some((i) => i.code === "meta" && i.hard)).toBe(true);
  expect(issues.some((i) => i.code === "untranslated")).toBe(false);
});

test("未翻译：无 CJK 或拉丁占比过高 → untranslated hard", () => {
  const echo = validateBlock({
    src: "Hello world",
    dst: "Hello world",
    lang: "zh",
  });
  expect(echo.some((i) => i.code === "untranslated" && i.hard)).toBe(true);

  const longLatin =
    "This is a long English paragraph that keeps going without any Chinese translation at all.";
  const latin = validateBlock({ src: longLatin, dst: longLatin, lang: "zh" });
  expect(latin.some((i) => i.code === "untranslated" && i.hard)).toBe(true);
});

test("长度异常：短原文译文过长 / 长原文译文过短 → length hard", () => {
  const tooLong = validateBlock({ src: "Hi", dst: "这是一个很长很长的翻译结果" });
  expect(tooLong.some((i) => i.code === "length" && i.hard)).toBe(true);

  const src = "This is a fairly long source sentence for the ratio check.";
  const tooShort = validateBlock({ src, dst: "太短" });
  expect(tooShort.some((i) => i.code === "length" && i.hard)).toBe(true);
});

test("数字 / 引用丢失：number / citation soft", () => {
  const issues = validateBlock({
    src: "The value is 42 in [12] and Theorem 3.",
    dst: "值见下文。",
  });
  const numbers = issues.filter((i) => i.code === "number");
  const citations = issues.filter((i) => i.code === "citation");
  expect(numbers.some((i) => i.detail === "42" && i.hard === false)).toBe(true);
  expect(citations.some((i) => i.detail === "[12]" && i.hard === false)).toBe(true);
  expect(citations.some((i) => i.detail === "Theorem 3" && i.hard === false)).toBe(
    true,
  );
  expect(numbers.every((i) => i.hard === false)).toBe(true);
  expect(citations.every((i) => i.hard === false)).toBe(true);
});

test("标题编号：heading 未保留编号 → heading_number hard", () => {
  const lost = validateBlock({
    src: "3.2 Results",
    dst: "结果",
    block: { kind: "heading" },
  });
  expect(lost.some((i) => i.code === "heading_number" && i.hard)).toBe(true);

  const kept = validateBlock({
    src: "3.2 Results",
    dst: "3.2 结果",
    block: { kind: "heading" },
  });
  expect(kept.some((i) => i.code === "heading_number")).toBe(false);
});

test("术语未命中：term_miss hard；译名命中则无此问题", () => {
  const terms = [{ src: "neural network", dst: "神经网络" }];
  const miss = validateBlock({
    src: "The neural network works.",
    dst: "它运行良好。",
    terms,
  });
  expect(miss.some((i) => i.code === "term_miss" && i.hard)).toBe(true);

  const hit = validateBlock({
    src: "The neural network works.",
    dst: "神经网络运行良好。",
    terms,
  });
  expect(hit.some((i) => i.code === "term_miss")).toBe(false);
});

test("repairPrompt：逐条列出问题并要求只重译当前段落、保留占位符/编号/术语", () => {
  const prompt = repairPrompt([
    { code: "empty", hard: true },
    { code: "placeholder", hard: true },
    { code: "term_miss", hard: true, detail: "neural network → 神经网络" },
  ]);
  expect(prompt).toContain("只重译当前段落");
  expect(prompt).toContain("占位符");
  expect(prompt).toContain("编号");
  expect(prompt).toContain("术语");
  expect(prompt).toContain("neural network");
  expect(prompt.split("\n").length).toBeGreaterThanOrEqual(4);
  expect(repairPrompt([])).toBe("");
});
