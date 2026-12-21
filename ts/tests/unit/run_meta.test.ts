/** Run Meta 数据契约单测：计划阶段 / 工具语义阶段 / 产物 / 复核 / 旧消息退化。 */
import { expect, test } from "bun:test";
import { buildRunMeta } from "../../apps/server/src/domain/chat/runMeta.ts";

test("run_meta：优先计划目标与步骤，汇总产物 / 复核 / 时长", () => {
  const meta = buildRunMeta({
    plan: {
      goal: "修复 calc.py 的缺陷并验证",
      steps: [
        { id: "S1", text: "复现失败", status: "done" },
        { id: "S2", text: "修复实现", status: "done" },
        { id: "S3", text: "回归验证", status: "doing" },
      ],
    },
    tools: [
      { tool: "read_files", args: { paths: ["calc.py"] }, ok: true },
      { tool: "multi_edit", args: { path: "calc.py" }, ok: true },
      { tool: "write_file", args: { path: "report.md" }, ok: true },
      { tool: "run_command", args: { argv: ["pytest"] }, ok: true },
      { tool: "finish", args: { summary: "已修复并验证" }, ok: true },
    ],
    blocks: [{ kind: "text", role: "answer", text: "## 缺陷清单\n已修复 5 处，pytest 3 passed。" }],
    reviews: [{ passed: true }, { passed: true }],
    endReason: { kind: "done", title: "任务完成", summary: "修复完成" },
    timing: { total_ms: 12345 },
  });
  expect(meta.version).toBe(1);
  expect(meta.goal).toBe("修复 calc.py 的缺陷并验证");
  expect(meta.title).toBe("修复 calc.py 的缺陷并验证");
  expect(meta.status).toBe("done");
  expect(meta.steps).toBe(4); // finish 不计入步骤
  expect(meta.duration_ms).toBe(12345);
  expect(meta.phases.map((p) => [p.id, p.title, p.status, p.steps])).toEqual([
    ["S1", "定位", "done", 1],
    ["S2", "修改", "done", 1],
    ["S3", "验证", "doing", 1],
  ]);
  expect(meta.artifacts).toEqual([
    { path: "calc.py", action: "edit" },
    { path: "report.md", action: "write" },
  ]);
  expect(meta.reviews).toEqual({ count: 2, passed: true });
  expect(meta.summary).toContain("已修复 5 处");
  expect(meta.tldr).toEqual(["修复完成"]);
});

test("run_meta：无计划且无用户任务时标题用动作链（箭头 + 结果动词）", () => {
  const meta = buildRunMeta({
    tools: [
      { tool: "read_files", args: { paths: ["calc.py", "test_calc.py"] }, ok: true },
      { tool: "multi_edit", args: { path: "calc.py", edits: [] }, ok: true },
      { tool: "run_command", args: { argv: ["python", "-m", "pytest", "-q"] }, ok: true, result: "输出：\n3 passed in 0.01s" },
    ],
    endReason: { kind: "done", title: "任务完成" },
  });
  expect(meta.title).toBe("读取 2 个文件 → 修改 calc.py → pytest 3 passed");
  const withTask = buildRunMeta({
    task: "修复 calc.py 的缺陷",
    tools: [{ tool: "read_files", args: { paths: ["calc.py"] }, ok: true }],
    endReason: { kind: "done", title: "任务完成" },
  });
  expect(withTask.title).toBe("修复 calc.py 的缺陷");
});

test("run_meta：TL;DR 保留原始 Markdown，不删字符、不硬截断、不拆公式", () => {
  const raw = "题目：讨论含参变量反常积分 $\\displaystyle\\int_0^{+\\infty}\\frac{\\cos xy}{\\sqrt{x}}\\,\\mathrm{d}x$。\n\n"
    + "```text\nkeep _a_ and *b*\n```";
  const meta = buildRunMeta({
    endReason: { kind: "done", summary: raw },
    finalText: "正文首段。",
  });
  expect(meta.tldr).toEqual([raw]);
  expect(meta.tldr_source).toBe("summary");
  expect(meta.tldr[0]).toContain("\\int_0");
  expect(meta.tldr[0]).toContain("```text");
});

test("run_meta：没有结束原因摘要时 TL;DR 留空，由后台 AI 摘要补齐", () => {
  const answer = "## 结论\n\n第一段含 $a_1+b_1$。\n\n```js\nconst x_1 = 1;\n```\n\n第四块不进入摘要。";
  const meta = buildRunMeta({
    blocks: [{ kind: "text", role: "answer", text: answer }],
    endReason: { kind: "done" },
  });
  expect(meta.summary).toContain("$a_1+b_1$");
  expect(meta.summary).toContain("```js\nconst x_1 = 1;\n```");
  expect(meta.summary).not.toContain("第四块");
  expect(meta.tldr).toEqual([]);
  expect(meta.tldr_source).toBe("");
  const prefixed = buildRunMeta({
    endReason: { kind: "done", summary: "本轮由模型声明完成：已完成 $a_1$。" },
  });
  expect(prefixed.tldr).toEqual(["已完成 $a_1$。"]);
  expect(prefixed.tldr_source).toBe("summary");
});

test("run_meta：无计划时按工具语义生成阶段；旧消息退化为单阶段", () => {
  const derived = buildRunMeta({
    tools: [
      { tool: "read_file", args: { path: "a.txt" }, ok: true },
      { tool: "run_command", args: {}, ok: false },
      { tool: "run_command", args: {}, ok: true },
      { tool: "memory_apply", args: {}, ok: true },
    ],
    endReason: { kind: "done" },
    timing: {},
  });
  expect(derived.title).toBeTruthy();
  expect(derived.phases.map((p) => [p.title, p.steps, p.status])).toEqual([
    ["读取", 1, "done"],
    ["验证", 2, "warn"],
    ["记忆", 1, "done"],
  ]);
  const legacy = buildRunMeta({ endReason: { kind: "done" } });
  expect(legacy.phases).toEqual([{ id: "run", title: "执行过程", status: "done", steps: 0 }]);
  expect(legacy.goal).toBe("");
  expect(legacy.reviews).toEqual({ count: 0, passed: null });
});

test("run_meta：停止 / 失败状态与复核不通过", () => {
  const meta = buildRunMeta({
    stopped: true,
    endReason: { kind: "stopped", title: "已停止" },
    reviews: [{ passed: true }, { passed: false }],
    finalText: "任务只完成了一半",
  });
  expect(meta.status).toBe("stopped");
  expect(meta.title).toBe("已停止");
  expect(meta.summary).toContain("一半");
  expect(meta.tldr).toEqual([]);
  expect(meta.tldr_source).toBe("");
  expect(meta.reviews.passed).toBe(false);
  expect(meta.phases[0].status).toBe("blocked");
});
