/** stepctx 软提示纯函数：失败诊断 / 预算进度 / 计划体检 / 回标 / 就绪步骤 / 继承判定。 */
import { describe, expect, test } from "bun:test";
import {
  attemptMemoText, budgetHint, failDiagnose, planCanInherit, planHealthHint, planPendingLine,
  planReadyHint, planReplanHint, planRetroHint, planSyncGaps, planSyncHint,
  progressHint, readySteps, summarizeReasoning,
} from "../../apps/server/src/domain/chat/stepctx.ts";

const plan = {
  steps: [
    { id: "S1", text: "读文件", status: "done", milestone: "M1", deps: [] },
    { id: "S2", text: "改代码", status: "pending", milestone: "M1", deps: ["S1"], verify: "tsc" },
    { id: "S3", text: "写测试", status: "pending", milestone: "M1", deps: ["S2"] },
    { id: "S4", text: "收尾", status: "doing", milestone: "M2", deps: [] },
  ],
  milestones: [
    { id: "M1", title: "实现" },
    { id: "M2", title: "验收" },
  ],
};

describe("stepctx 软提示", () => {
  test("summarizeReasoning：最后两句 + 结论句，超长保尾部", () => {
    expect(summarizeReasoning("先看 A。所以需要改 B。")).toBe("先看 A。所以需要改 B。");
    const long = "x".repeat(300) + "。结论是改 C。";
    const got = summarizeReasoning(long, 20);
    expect(got.startsWith("…")).toBe(true);
    expect(got.endsWith("结论是改 C。")).toBe(true);
  });

  test("attemptMemoText：推理结论 + 已写正文尾部，正文优先且总量受限", () => {
    const memo = attemptMemoText("先看 A。所以需要改 B。", "第一段。第二段。");
    expect(memo).toContain("推理要点：");
    expect(memo).toContain("需要改 B");
    expect(memo).toContain("上次已写出的正文");
    expect(memo).toContain("第二段。");

    const huge = attemptMemoText("思".repeat(3000), "文".repeat(3000));
    expect(huge.length).toBeLessThanOrEqual(1400);
    // 正文尾部必须完整保留：它是「接着写」的依据
    expect(huge.endsWith("文")).toBe(true);
    expect(huge).toContain("…");
  });

  test("failDiagnose：按工具给具体建议，未知工具给通用分类", () => {
    expect(failDiagnose("edit_file", "old 片段不是唯一")).toContain("read_file");
    expect(failDiagnose("read_file", "No such file")).toContain("list_dir");
    expect(failDiagnose("run_command", "命令超时")).toContain("拆成更小的命令");
    expect(failDiagnose("unknown_tool", "x")).toContain("参数写错");
  });

  test("budgetHint / progressHint：只在特定轮次触发", () => {
    expect(budgetHint(7, 10)).toContain("还剩 3 轮");
    expect(budgetHint(6, 10)).toBe("");
    expect(budgetHint(3, 0)).toBe("");
    expect(progressHint(20)).toContain("第 20 轮");
    expect(progressHint(19)).toBe("");
  });

  test("planHealthHint：里程碑 / 连续失败 / 停滞 / 长期未更新", () => {
    expect(planHealthHint(plan, 0, 0, "实现")).toContain("里程碑「实现」");
    expect(planHealthHint(plan, 0, 2)).toContain("2 个工具失败");
    expect(planHealthHint(plan, 0, 0, "", 1)).toContain("连续 1 轮没有变化");
    expect(planHealthHint(plan, 6, 0)).toContain("6 轮没有更新计划");
    expect(planHealthHint(null, 6, 0)).toBe("");
  });

  test("planReplanHint：停滞 >= 2 才强制重写", () => {
    expect(planReplanHint(2)).toContain("update_plan");
    expect(planReplanHint(1)).toBe("");
  });

  test("readySteps：doing 优先，pending 依赖已完成，同里程碑优先", () => {
    const got = readySteps(plan, 3).map((s) => s["id"]);
    expect(got).toEqual(["S4", "S2"]);
  });

  test("planReadyHint：带 verify / 并行 / 切片建议", () => {
    const text = planReadyHint(plan, 3);
    expect(text).toContain("【本轮可执行】");
    expect(text).toContain("验证：tsc");
    expect(text).toContain("继续：");
    expect(text).toContain("可同一轮并行");
  });

  test("planRetroHint：全部完成且 retro 为空才催", () => {
    const done = {
      steps: [{ id: "S1", text: "a", status: "done" }],
      retro: "",
    };
    expect(planRetroHint(done)).toContain("收尾复盘");
    expect(planRetroHint({ ...done, retro: "已复盘" })).toBe("");
    expect(planRetroHint(plan)).toBe("");
  });

  test("planSyncGaps：正文说完成但计划没回标，排除否定与 0 FAIL", () => {
    expect(planSyncGaps(plan, "S2 已完成。")).toEqual(["S2"]);
    expect(planSyncGaps(plan, "S2 未完成。")).toEqual([]);
    expect(planSyncGaps(plan, "0 FAIL，S2 已通过。")).toEqual(["S2"]);
    expect(planSyncGaps(plan, "S1 已完成。")).toEqual([]);
    expect(planSyncHint(plan, "S2 已完成")).toContain("计划回标");
  });

  test("planPendingLine：点名未完成步骤并合并剩余数量", () => {
    const p = {
      steps: [
        { id: "S1", text: "a", status: "pending" },
        { id: "S2", text: "b", status: "doing" },
        { id: "S3", text: "c", status: "blocked" },
        { id: "S4", text: "d", status: "done" },
      ],
    };
    const text = planPendingLine(p, 2);
    expect(text).toBe("未完成：a；b。");
    const p2 = {
      steps: [
        { id: "S1", text: "a", status: "pending" },
        { id: "S2", text: "b", status: "pending" },
        { id: "S3", text: "c", status: "pending" },
      ],
    };
    expect(planPendingLine(p2, 2)).toContain("另有 1 步");
  });

  test("planCanInherit：继续 / 短指令继承，新任务与长句不继承", () => {
    expect(planCanInherit("继续")).toBe(true);
    expect(planCanInherit("继续吧")).toBe(true);
    expect(planCanInherit("好的")).toBe(true);
    expect(planCanInherit("随便说点什么")).toBe(false);
    expect(planCanInherit("再做一个新功能")).toBe(false);
    expect(planCanInherit("x".repeat(300))).toBe(false);
    expect(planCanInherit("", true)).toBe(true);
  });
});
