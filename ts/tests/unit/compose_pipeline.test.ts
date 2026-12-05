/** Phase 5：链路灰度（v1 / v2 / canary）与澄清问题拆分。 */
import { describe, expect, test } from "bun:test";
import { pickPipeline } from "../../apps/server/src/api/compose/router.ts";
import { candidateCount, looksLikeClarify, questionsOf, rankRubric } from "../../apps/server/src/api/compose.ts";

describe("compose 灰度链路", () => {
  test("默认走 v2", () => {
    expect(pickPipeline({}, "abc")).toBe("v2");
    expect(pickPipeline({ compose_pipeline: "v2" }, "abc")).toBe("v2");
  });

  test("配置 v1 可整体回滚", () => {
    expect(pickPipeline({ compose_pipeline: "v1" }, "abc")).toBe("v1");
  });

  test("canary 按比例且同 key 稳定", () => {
    const at0 = pickPipeline({ compose_pipeline: "canary", compose_canary_ratio: 0 }, "k");
    const at100 = pickPipeline({ compose_pipeline: "canary", compose_canary_ratio: 100 }, "k");
    expect(at0).toBe("v1");
    expect(at100).toBe("v2");
    const samples = Array.from({ length: 20 }, (_, i) =>
      pickPipeline({ compose_pipeline: "canary", compose_canary_ratio: 50 }, `key-${i}`));
    expect(samples.some((x) => x === "v1")).toBe(true);
    expect(samples.some((x) => x === "v2")).toBe(true);
    expect(pickPipeline({ compose_pipeline: "canary", compose_canary_ratio: 50 }, "key-3"))
      .toBe(pickPipeline({ compose_pipeline: "canary", compose_canary_ratio: 50 }, "key-3"));
  });
});

describe("双候选与评审排序", () => {
  test("默认单候选，配置 2 才多生成一版", () => {
    expect(candidateCount({})).toBe(1);
    expect(candidateCount({ compose_candidates: 1 })).toBe(1);
    expect(candidateCount({ compose_candidates: 2 })).toBe(2);
    expect(candidateCount({ compose_candidates: 9 })).toBe(2);
  });

  test("可执行性与事实优先于口吻", () => {
    const base = {
      goal_preserved: 4, factual_grounding: 4, actionability: 4,
      structure: 4, voice: 3, clarification_fit: 4,
    };
    expect(rankRubric({ ...base, actionability: 3 }))
      .toBeLessThan(rankRubric(base));
    expect(rankRubric({ ...base, factual_grounding: 2 }))
      .toBeLessThan(rankRubric({ ...base, voice: 0 }));
    expect(rankRubric({ ...base, goal_preserved: 2 }))
      .toBeLessThan(rankRubric({ ...base, structure: 1 }));
  });
});

describe("澄清文本识别", () => {
  test("纯问题文本判为澄清", () => {
    expect(looksLikeClarify("请补充：\n1. 要读哪篇论文？\n2. 想看哪些方面？")).toBe(true);
    expect(looksLikeClarify("1. 要读哪篇论文？\n2. 需要什么产出？")).toBe(true);
  });

  test("结构化指令不误判", () => {
    expect(looksLikeClarify(
      "目标：修复登录页按钮\n\n对象与范围：web/login.js\n\n验收：点击后能提交",
    )).toBe(false);
    expect(looksLikeClarify("这是一段很长的说明，只有一个问题？后面还有很多内容。".repeat(3)))
      .toBe(false);
  });
});

describe("澄清问题拆分", () => {
  test("编号与列表逐条拆开", () => {
    expect(questionsOf("请补充：\n1. 要查看的对象？\n2. 希望我做什么？"))
      .toEqual(["要查看的对象？", "希望我做什么？"]);
    expect(questionsOf("- 哪个文件\n- 哪一版")).toEqual(["哪个文件", "哪一版"]);
  });

  test("单行多问按问号拆，最多 5 条", () => {
    expect(questionsOf("要做哪个页面？改成什么样？")).toEqual(["要做哪个页面？", "改成什么样？"]);
    expect(questionsOf("a？b？c？d？e？f？").length).toBe(5);
  });

  test("没有结构时不编造问题", () => {
    expect(questionsOf("请补充信息")).toEqual([]);
  });
});
