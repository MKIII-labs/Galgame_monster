/**
 * 离线检索评测：金标 → 排序 / 引用指标必须达到默认阈值。
 */
import { expect, test } from "bun:test";
import {
  defaultGoldenPath, evaluate, loadCases,
} from "../../apps/server/src/domain/searchEval.ts";

test("金标评测：默认阈值全部通过", () => {
  const cases = loadCases(defaultGoldenPath());
  expect(cases.length).toBeGreaterThanOrEqual(10);
  const res = evaluate(cases);
  expect(res.metrics.cases).toBe(cases.length);
  expect(res.metrics.domain_hit).toBeGreaterThanOrEqual(0.8);
  expect(res.metrics.citation_ok).toBe(1);
  expect(res.metrics.unsupported_ok).toBeGreaterThanOrEqual(0.9);

  const bad = res.cases.find((r) => r.id === "bad_citation");
  expect(bad?.bad).toEqual([9]);
  expect(bad?.bad_ok).toBe(true);
  const numeric = res.cases.find((r) => r.id === "numeric_mismatch");
  expect(numeric?.unsupported).toBe(1);
  expect(numeric?.unsupported_ok).toBe(true);
});
