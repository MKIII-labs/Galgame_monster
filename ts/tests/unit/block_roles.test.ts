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
  expect(blocks[2]["rv"]).toBe(5);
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
  expect(blocks[2]["rv"]).toBe(5);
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

test("finish 边界交付优先于更长的旧稿：旧稿收进过程，定稿正文保留", () => {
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
  expect(blocks[3]["role"]).toBe("answer");      // finish 前紧邻定稿
  expect(blocks[6]["role"]).toBe("answer");      // finish 后收尾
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
