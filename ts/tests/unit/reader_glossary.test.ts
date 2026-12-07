/**
 * 阅读器术语表纯函数单测：归一、三层合并、版本、预算挑选、译文校验。
 */
import { expect, test } from "bun:test";
import {
  canonicalTerm,
  checkTerms,
  glossaryVersion,
  mergeGlossary,
  selectTerms,
} from "../../apps/server/src/domain/reader_glossary.ts";
import type { GlossaryTerm } from "../../apps/server/src/domain/reader_glossary.ts";

test("canonicalTerm：空白折叠、连字符/下划线归一、小写", () => {
  expect(canonicalTerm("  Attention   Is-All\tYou_Need  ")).toBe(
    "attention is all you need",
  );
  expect(canonicalTerm("A__B--C")).toBe("a b c");
  expect(canonicalTerm("   ")).toBe("");
  expect(canonicalTerm("")).toBe("");
  expect(canonicalTerm(null)).toBe("");
  expect(canonicalTerm(123)).toBe("");
});

test("mergeGlossary：user > domain > auto，保留 layer/domain 并继承可选字段", () => {
  const merged = mergeGlossary({
    auto: [{ src: "Neural Network", dst: "神经网络A", variants: ["NN"] }],
    domain: [
      { src: "Neural-Network", dst: "神经网络D", locked: true, domain: "cs" },
    ],
    user: [{ src: "neural   network", dst: "神经网络U" }],
  });
  expect(merged.length).toBe(1);
  expect(merged[0].dst).toBe("神经网络U");
  expect(merged[0].layer).toBe("user");
  expect(merged[0].locked).toBe(true);
  expect(merged[0].domain).toBe("cs");
  expect(merged[0].variants).toEqual(["NN"]);
});

test("mergeGlossary：按 src 长度降序，同长度按字母序", () => {
  const merged = mergeGlossary({
    user: [
      { src: "b", dst: "乙" },
      { src: "alpha", dst: "甲" },
      { src: "longer term", dst: "长" },
      { src: "zz", dst: "双" },
      { src: "aa", dst: "双" },
    ],
  });
  expect(merged.map((t) => t.src)).toEqual([
    "longer term",
    "alpha",
    "aa",
    "zz",
    "b",
  ]);
});

test("glossaryVersion：稳定、与顺序无关、术语改动后变化，空表为 0", () => {
  const base: GlossaryTerm[] = [
    { src: "alpha", dst: "甲" },
    { src: "beta", dst: "乙", locked: true },
  ];
  const v = glossaryVersion(base);
  expect(v).toMatch(/^[0-9a-f]{12}$/);
  expect(glossaryVersion([...base].reverse())).toBe(v);
  expect(glossaryVersion([])).toBe("0");
  expect(
    glossaryVersion([
      { src: "alpha", dst: "丙" },
      { src: "beta", dst: "乙", locked: true },
    ]),
  ).not.toBe(v);
});

test("selectTerms：命中优先、锁定优先，预算按 src+dst+4 累加", () => {
  const pool: GlossaryTerm[] = [
    { src: "neural network", dst: "神经网络", locked: true },
    { src: "attention", dst: "注意力" },
    { src: "transformer", dst: "变换器" },
  ];
  // 大预算：命中项与未命中的候选都注入，保持原顺序
  expect(selectTerms(pool, "We use ATTENTION here.", 1000).map((t) => t.src)).toEqual([
    "neural network",
    "attention",
    "transformer",
  ]);
  // 小预算：只装得下命中项
  expect(selectTerms(pool, "We use ATTENTION here.", 25).map((t) => t.src)).toEqual([
    "attention",
  ]);
  // 命中项之间锁定优先：预算只够一个时保留锁定项
  const mix: GlossaryTerm[] = [
    { src: "beta", dst: "贝塔" },
    { src: "alpha", dst: "阿尔法", locked: true },
  ];
  expect(selectTerms(mix, "alpha beta", 12).map((t) => t.src)).toEqual(["alpha"]);
});

test("checkTerms：命中 / variants / 未命中，且只校验源文中出现的术语", () => {
  const terms: GlossaryTerm[] = [
    { src: "Neural Network", dst: "神经网络", variants: ["神经网"] },
    { src: "Transformer", dst: "变换器" },
  ];
  const hit = checkTerms("A neural network model.", "一个神经网络模型。", terms);
  expect(hit.ok).toBe(true);
  expect(hit.hits).toBe(1);
  expect(hit.misses).toEqual([]);

  const variant = checkTerms("The neural network works.", "神经网有效。", terms);
  expect(variant.ok).toBe(true);
  expect(variant.hits).toBe(1);

  const miss = checkTerms("The neural network works.", "它有效。", terms);
  expect(miss.ok).toBe(false);
  expect(miss.misses).toEqual([
    { term: "Neural Network", expected: "神经网络", actual: "" },
  ]);

  // Transformer 未出现在 src，不参与校验
  expect(checkTerms("nothing here", "这里没有", terms).misses.length).toBe(0);
});
