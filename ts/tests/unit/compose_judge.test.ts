/** 独立评审门槛与修复提示。 */
import { describe, expect, test } from "bun:test";
import { buildQualityRepairPrompt, judgeFailed } from "../../apps/server/src/api/compose/judge.ts";
import type { JudgeResult } from "../../apps/server/src/api/compose/judge.ts";

const GOOD: JudgeResult = {
  rubric: {
    goal_preserved: 4, factual_grounding: 4, actionability: 4,
    structure: 4, voice: 4, clarification_fit: 4,
  },
  reason: "ok",
};

describe("compose 独立评审", () => {
  test("硬维度或总分不足才判失败", () => {
    expect(judgeFailed(GOOD.rubric)).toBe(false);
    expect(judgeFailed({ ...GOOD.rubric, actionability: 2 })).toBe(true);
    expect(judgeFailed({ ...GOOD.rubric, goal_preserved: 2 })).toBe(true);
    expect(judgeFailed({ ...GOOD.rubric, voice: 1, structure: 2, clarification_fit: 2 })).toBe(true);
  });

  test("质量修复提示带评审问题与 schema", () => {
    const p = buildQualityRepairPrompt("上一版指令", {
      ...GOOD,
      rubric: { ...GOOD.rubric, actionability: 2 },
      reason: "缺验收",
    }, ["web/login.js"], "rewrite");
    expect(p).toContain("actionability=2/4");
    expect(p).toContain("缺验收");
    expect(p).toContain("web/login.js");
    expect(p).toContain('"rubric"');
  });
});
