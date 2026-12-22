/**
 * 服务端 block 语义：text 是过程旁白还是最终答案。
 * 关键场景：跨步骤的纯文本轮次（纠偏 / 审批 / 重试）也要归到旁白。
 */
import { expect, test } from "bun:test";
import { annotateBlockRoles } from "../../apps/server/src/domain/chat/blockRoles.ts";

type Dict = Record<string, unknown>;

const text = (s: string, step = 1): Dict => ({ kind: "text", text: s, step });
const tool = (i: number, step = 1): Dict => ({ kind: "tool", i, step });
const reasoning = (step = 1): Dict => ({ kind: "reasoning", text: "想", step });
const names = (...rows: string[]): Dict[] => rows.map((tool) => ({ tool }));

test("工具链：最后一段文本是 answer，其余是 narration", () => {
  const blocks = [text("先看", 1), tool(0, 1), text("再改", 2), tool(1, 2), text("完成", 3)];
  annotateBlockRoles(blocks, names("read_file", "write_file"));
  expect(blocks[0]["role"]).toBe("narration");
  expect(blocks[2]["role"]).toBe("narration");
  expect(blocks[4]["role"]).toBe("answer");
});

test("跨步骤纯文本轮次：前一轮是 narration，最后一轮是 answer", () => {
  const blocks = [text("先说明", 1), text("再说明", 2), text("最终答案", 3)];
  annotateBlockRoles(blocks, []);
  expect(blocks[0]["role"]).toBe("narration");
  expect(blocks[1]["role"]).toBe("narration");
  expect(blocks[2]["role"]).toBe("answer");
});

test("同一轮多段文本：没有后续过程时都保留为 answer", () => {
  const blocks = [text("第一段", 1), text("第二段", 1)];
  annotateBlockRoles(blocks, []);
  expect(blocks[0]["role"]).toBe("answer");
  expect(blocks[1]["role"]).toBe("answer");
});

test("reasoning 也算过程：其前面的文本是 narration", () => {
  const blocks = [text("说明", 1), reasoning(1)];
  annotateBlockRoles(blocks, []);
  expect(blocks[0]["role"]).toBe("narration");
});

test("ask_user 停止扫描：提问前的说明留在正文", () => {
  const blocks = [text("想问你", 1), tool(0, 1), tool(1, 1)];
  annotateBlockRoles(blocks, names("ask_user", "read_file"));
  expect(blocks[0]["role"]).toBe("answer");
});

test("finish 不算过程：完成声明前的文本是 answer", () => {
  const blocks = [text("完成了", 1), tool(0, 1)];
  annotateBlockRoles(blocks, names("finish"));
  expect(blocks[0]["role"]).toBe("answer");
});

test("工具索引缺失时按 answer 兜底，不抛异常", () => {
  const blocks = [text("说明", 1), tool(9, 1)];
  expect(() => annotateBlockRoles(blocks, [])).not.toThrow();
  expect(blocks[0]["role"]).toBe("answer");
});

test("finish 后的收尾不把已交付正文打回过程", () => {
  const blocks = [
    text("过程说明", 1), tool(0, 1),
    text("整理结果", 33), tool(1, 33),
    reasoning(34), text("整理收尾了", 34),
  ];
  annotateBlockRoles(blocks, names("read_file", "finish"));
  expect(blocks[0]["role"]).toBe("narration");
  expect(blocks[2]["role"]).toBe("answer");
  expect(blocks[5]["role"]).toBe("answer");
  expect(blocks[2]["rv"]).toBe(7);
});

test("多次 finish：只保留最后一次的交付正文，旧稿仍在过程", () => {
  const blocks = [
    text("旧稿", 23), tool(0, 23),
    reasoning(24), tool(1, 24),
    text("最终交付", 33), tool(2, 33),
    reasoning(34), text("收尾", 34),
  ];
  annotateBlockRoles(blocks, names("finish", "edit_file", "finish"));
  expect(blocks[0]["role"]).toBe("narration");
  expect(blocks[4]["role"]).toBe("answer");
  expect(blocks[7]["role"]).toBe("answer");
});

test("finish 前被 reasoning 隔开的结构化长正文仍是 answer", () => {
  const blocks = [
    text("先核对", 1), tool(0, 1),
    text("## 方案\n\n| 页 | 秒 |\n|---|---|\n| P5 | 100 |", 2),
    reasoning(3), text("完成", 3), tool(1, 3),
  ];
  annotateBlockRoles(blocks, names("read_file", "finish"));
  expect(blocks[0]["role"]).toBe("narration");
  expect(blocks[2]["role"]).toBe("answer");
  expect(blocks[4]["role"]).toBe("answer");
  expect(blocks[2]["rv"]).toBe(7);
});

test("同一轮多版结构化草稿：只保留最完整的一版为正文", () => {
  const base = "## 结论\n\n" + "第一版内容。".repeat(60);
  const draft2 = base + "\n\n补充：更完整的第二版。".repeat(20);
  const blocks = [
    text(base, 16), tool(0, 16),
    reasoning(32), text(draft2, 32), tool(1, 32),
    reasoning(33), text("验收通过", 33), tool(2, 33),
  ];
  annotateBlockRoles(blocks, names("read_file", "finish", "finish"));
  expect(blocks[0]["role"]).toBe("narration");   // 旧草稿
  expect(blocks[3]["role"]).toBe("answer");      // 最完整的一版
  expect(blocks[6]["role"]).toBe("answer");      // 收尾
});

test("同一轮两份不同答案：相似度低，各自保留为正文", () => {
  const ansA = "## 结论：岗位不满足线上要求\n\n" + "这家公司招的是线下上门家教。".repeat(30);
  const ansB = "## 结论：公开渠道查不到报名通知\n\n" + "只找到去年的旧通知，年份对不上。".repeat(30);
  const blocks = [
    text(ansA, 1), tool(0, 1),
    text(ansB, 2), tool(1, 2),
  ];
  annotateBlockRoles(blocks, names("read_file", "finish"));
  expect(blocks[0]["role"]).toBe("answer");
  expect(blocks[2]["role"]).toBe("answer");
});

test("finish 边界优先于更长旧稿：近似定稿只保留最完整的一版", () => {
  const core = "今晚 ODE 作业，本周美赛准备，周末家教，月底期末考试，按紧急程度排列。";
  const oldDraft = "## 结论\n\n" + core.repeat(20) + "\n\n旧稿补充。";
  const finishDraft = "## 结论\n\n" + core.repeat(18) + "\n\n定稿补充。";
  const tailDraft = "## 结论\n\n" + core.repeat(19) + "\n\n收尾补充。";
  const blocks = [
    text(oldDraft, 12), reasoning(12),
    reasoning(13), text(finishDraft, 13), tool(0, 13),
    reasoning(14), text(tailDraft, 14),
  ];
  annotateBlockRoles(blocks, names("finish"));
  expect(blocks[0]["role"]).toBe("narration");   // 更早的旧稿
  expect(blocks[3]["role"]).toBe("narration");   // 边界上的近似草稿让位给最完整版
  expect(blocks[6]["role"]).toBe("answer");      // 最完整的一版正文
});

test("长计划在前、finish 边界只有「完成」元描述：主计划保留为正文", () => {
  const plan = "# 7 天计划\n\n| 天 | 主题 |\n|---|---|\n| Day 1 | 泛型 |\n\n"
    + "详细安排与练习。".repeat(120);
  const meta = "## 完成\n\n已在回复正文直接交付完整计划，未创建文件。";
  const tail = "计划已完整交付，无需继续操作。";
  const blocks = [
    text(plan, 1), tool(0, 1),
    reasoning(3), text(meta, 3), tool(1, 3),
    reasoning(4), text(tail, 4),
  ];
  annotateBlockRoles(blocks, names("memory_apply", "finish"));
  expect(blocks[0]["role"]).toBe("answer");
  expect(blocks[3]["role"]).toBe("narration");
  expect(blocks[6]["role"]).toBe("narration");
});

test("复核结论与收尾说明不挤掉正式缺陷报告", () => {
  const report = "已修复并验证完成，以下是汇报。\n\n## 1) 缺陷清单\n\n| # | 位置 | 缺陷 |\n|---|---|---|\n| 1 | calc.py | add |\n\n"
    + "验证结果与命令。".repeat(80);
  const review = "复核结论是「无阻断问题」，只列出三条非阻断建议。\n\n- 建议一\n- 建议二\n- 建议三";
  const wrap = "任务已经收尾，最终状态如下：\n\n- 改动：calc.py 两处\n- 验证：pytest 通过";
  const blocks = [
    text(report, 7), tool(0, 7),
    reasoning(8), text(review, 8), tool(1, 8),
    reasoning(9), text(wrap, 9),
  ];
  annotateBlockRoles(blocks, names("finish", "finish"));
  expect(blocks[0]["role"]).toBe("answer");
  expect(blocks[3]["role"]).toBe("narration");
  expect(blocks[6]["role"]).toBe("narration");
});

test("finish 前后两份高度相似的结构化报告：只留一份正文", () => {
  const body = "## 一、结论摘要\n\n费用上升 5.82%。\n\n## 二、对比表格\n\n| 部门 | Q1 | Q2 |\n|---|---|---|\n| 研发 | 150000 | 165000 |\n\n## 三、异常发现\n\n"
    + "运营增幅最大。".repeat(40);
  const report = "交付完成：report.md 已写入。\n\n" + body;
  const copy = "报告已交付：report.md 共 73 行。\n\n" + body + "\n\n补充一句说明。";
  const blocks = [text(report, 1), tool(0, 1), reasoning(2), text(copy, 2)];
  annotateBlockRoles(blocks, names("finish"));
  const answers = blocks.filter((b) => b["kind"] === "text" && b["role"] === "answer");
  expect(answers.length).toBe(1);
  expect(blocks[0]["role"]).toBe("narration");
  expect(blocks[3]["role"]).toBe("answer");
});

test("最后一次 finish 后还有生产工具：退回位置规则", () => {
  const blocks = [
    text("旧稿", 1), tool(0, 1),
    text("中间说明", 2), tool(1, 2),
    text("最终答案", 3),
  ];
  annotateBlockRoles(blocks, names("finish", "read_file"));
  expect(blocks[0]["role"]).toBe("narration");
  expect(blocks[2]["role"]).toBe("narration");
  expect(blocks[4]["role"]).toBe("answer");
});

test("阶段性完整回答后继续调用工具：回答仍是 answer，后续工具属于下一阶段", () => {
  const answer = "先给结论：" + "今晚只做三分钟收尾，明天再继续，先把拉格朗日乘数的梯度方向看明白。".repeat(12);
  const blocks = [
    text(answer, 1), tool(0, 1),
    reasoning(2), text("继续处理。", 2), tool(1, 3),
  ];
  annotateBlockRoles(blocks, names("memory_apply", "finish"));
  expect(blocks[0]["role"]).toBe("answer");
  expect(blocks[0]["rv"]).toBe(7);
  expect(blocks[3]["role"]).toBe("narration");
});

test("复核结论：通过（冒号）作为收尾不占第二份正文", () => {
  const report = "## 1. 根因\n\n配置缺失。\n\n## 2. 修复\n\n- 补充说明\n\n## 3. 验证\n\n| 检查 | 结果 |\n|---|---|\n| 读取 | 通过 |";
  const blocks = [
    text("我先读取文件。", 1), tool(0, 1),
    text("已读取，以下是报告。\n\n" + report, 2), tool(1, 2),
    reasoning(3), text("复核结论：通过，无需返工。\n\n本轮只读取了文件，没有新增改动。", 3),
  ];
  annotateBlockRoles(blocks, names("read_file", "finish"));
  expect(blocks[0]["role"]).toBe("narration");
  expect(blocks[2]["role"]).toBe("answer");
  expect(blocks[5]["role"]).toBe("narration");
});
