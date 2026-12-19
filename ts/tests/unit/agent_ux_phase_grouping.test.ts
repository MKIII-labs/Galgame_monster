/** Agent 输出 UX：时间线阶段分组纯函数回归（对齐 08 自动化门禁）。 */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import vm from "node:vm";

function loadChatProcess(): Record<string, any> {
  const ctx: Record<string, any> = {
    console,
    setTimeout,
    clearTimeout,
    document: { addEventListener() {}, querySelector() { return null; } },
  };
  ctx.window = ctx;
  vm.createContext(ctx);
  const file = new URL("../../../web/chat-process.js", import.meta.url);
  vm.runInContext(readFileSync(file, "utf8"), ctx);
  return ctx;
}

test("时间线阶段分组：短标签按节点语义归段", () => {
  const ctx = loadChatProcess();
  const phases = [
    { label: "定位", count: 1 },
    { label: "修改", count: 1 },
    { label: "验证", count: 1 },
  ];
  const cats = ["读取", "读取", "修改", "验证", "复核"];
  expect([...ctx.assignTimelinePhaseGroups(cats, phases)]).toEqual([0, 0, 1, 2, 2]);
});

test("时间线阶段分组：自由里程碑标题按开头动作词归桶，四阶段都保留节点", () => {
  const ctx = loadChatProcess();
  expect(ctx.phaseBucketOfLabel("取证：摸清真实实现与现状")).toBe("read");
  expect(ctx.phaseBucketOfLabel("参考：调研成熟产品")).toBe("read");
  expect(ctx.phaseBucketOfLabel("设计并产出独立方案 HTML")).toBe("edit");
  expect(ctx.phaseBucketOfLabel("验证与收尾")).toBe("verify");
  const phases = [
    { label: "取证：摸清真实实现与现状", count: 4 },
    { label: "参考：调研成熟产品", count: 1 },
    { label: "设计并产出独立方案 HTML", count: 4 },
    { label: "验证与收尾", count: 2 },
  ];
  // 开头读取段按 4:1 分给前两个阶段；编辑未结束前的验证先留在编辑阶段；末尾复查读取跟随当前阶段
  const cats = ["", "定位", "读取", "读取", "读取", "修改", "验证", "修改", "验证", "读取"];
  const got = [...ctx.assignTimelinePhaseGroups(cats, phases)];
  expect(got).toEqual([0, 0, 0, 0, 1, 2, 2, 2, 3, 3]);
  expect(new Set(got).size).toBe(4);
});

test("时间线阶段分组：工具卡按工具名归类", () => {
  const ctx = loadChatProcess();
  const card = {
    classList: { contains: (c: string) => c === "tool-card" },
    _toolName: "write_file",
  };
  expect(ctx.timelinePhaseCategory(card)).toBe("修改");
  const check = {
    classList: { contains: (c: string) => c === "tool-card" },
    _toolName: "render_check",
  };
  expect(ctx.timelinePhaseCategory(check)).toBe("验证");
  const phases = [
    { label: "定位", count: 1 },
    { label: "修改", count: 1 },
    { label: "验证", count: 1 },
  ];
  expect([...ctx.assignTimelinePhaseGroups(["读取", "修改", "验证"], phases)]).toEqual([0, 1, 2]);
});
