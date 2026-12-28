/**
 * 自动派发：纯函数。
 * 文件名排在 core.test.ts 之后（模块加载时可能读 DATA_DIR）。
 */
import { describe, expect, test } from "bun:test";
import {
  firstText, planNote, plannerBrief, plannerPlanArgs, planPrompt, planWorthy, readStreak,
  reviewPrompt, routeHint,
} from "../../apps/server/src/domain/autoDelegate.ts";

describe("auto delegate", () => {
  test("planWorthy：像任务才规划，继续/寒暄不规划", () => {
    expect(planWorthy("帮我实现一个登录页")).toBe(true);
    expect(planWorthy("修复这个 bug")).toBe(true);
    expect(planWorthy("继续")).toBe(false);
    expect(planWorthy("继续做刚才的事")).toBe(false);
    expect(planWorthy("?")).toBe(false);
    expect(planWorthy("你好")).toBe(false);
  });

  test("readStreak：写入后归零，派活后归零", () => {
    const log = [
      { tool: "read_file" },
      { tool: "search_code" },
      { tool: "read_file" },
      { tool: "list_dir" },
    ];
    expect(readStreak(log)).toBe(4);
    expect(readStreak([...log, { tool: "write_file", write: true }])).toBe(0);
    expect(readStreak([...log, { tool: "delegate" }])).toBe(0);
    expect(routeHint(log)).toContain("自动派发建议");
  });

  test("plannerPlanArgs：剥代码围栏、只取最外层 JSON", () => {
    const text = "说明\n```json\n{\"goal\":\"G\",\"steps\":[{\"text\":\"S\"}]}\n```\n尾巴";
    expect(plannerPlanArgs(text)).toEqual({ goal: "G", steps: [{ text: "S" }] });
    expect(plannerPlanArgs("not json")).toBeNull();
    expect(plannerPlanArgs("")).toBeNull();
  });

  test("planPrompt / planNote / plannerBrief / reviewPrompt", () => {
    const prompt = planPrompt("实现 X");
    expect(prompt).toContain("用户请求：\n实现 X");
    expect(prompt).toContain("可判定的完成判据");
    expect(prompt).toContain("事前验尸");
    expect(planNote("草案")).toContain("【规划者草案");
    const brief = plannerBrief(
      { risks: ["如果依赖服务不可用，则先本地缓存", "第二条"], decisions: ["选方案 A"] },
      { goal: "交付登录页", steps: [{ id: "S1", text: "实现登录表单", status: "pending" }] },
    );
    expect(brief).toContain("【当前计划】0/1");
    expect(brief).toContain("事前验尸风险：");
    expect(brief).toContain("需要用户拍板：选方案 A");
    const p = reviewPrompt("目标", "已改 a.ts", [
      { tool: "write_file", write: true, args: { path: "a.ts" } },
      { tool: "read_file", args: { path: "b.ts" } },
    ]);
    expect(p).toContain("- write_file a.ts");
    expect(p).not.toContain("read_file b.ts");
    expect(p).toContain("可交付 / 需修复");
  });

  test("firstText：从 delegate 结果里取第一条结论", () => {
    expect(firstText({ results: [{ text: "结论" }] })).toBe("结论");
    expect(firstText({ result: { results: [{ text: "内层" }] } })).toBe("内层");
    expect(firstText(null)).toBe("");
  });
});
