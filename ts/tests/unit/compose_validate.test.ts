/** /api/compose 输出校验：结构、事实、rubric、修复提示。 */
import { describe, expect, test } from "bun:test";
import {
  buildRepairPrompt, diffStats, parseRubric, rubricScore, validateCompose,
} from "../../apps/server/src/api/compose/validate.ts";
import type { Rubric } from "../../apps/server/src/api/compose/validate.ts";

const FULL: Rubric = {
  goal_preserved: 4, factual_grounding: 4, actionability: 4,
  structure: 4, voice: 3, clarification_fit: 4,
};

function run(over: Partial<Parameters<typeof validateCompose>[0]>) {
  return validateCompose({
    action: "deep",
    style: "trae",
    original: "帮我改一下登录页",
    text: "目标：修改登录页\n\n范围：只改前端\n\n验收：按钮可点击",
    facts: [],
    rubric: FULL,
    rubricMissing: [],
    ...over,
  });
}

describe("compose 输出校验", () => {
  test("单段输入压成一整段会被判违规", () => {
    const r = run({ text: "修改登录页的按钮并补验收标准" });
    expect(r.violations.join("；")).toContain("3–5 段");
  });

  test("Trae 激进扩写：总述 + 编号清单通过，压成一段判违规", () => {
    const ok = run({
      aggressive: true,
      original: "帮我写个登录功能",
      text: "开发完整登录功能，覆盖前端、后端与安全。具体要求如下：\n"
        + "1. 前端交互：用户名/邮箱与密码输入、实时校验与错误提示。\n"
        + "2. 后端逻辑：凭证校验、会话与登录状态保持。\n"
        + "3. 测试要求：覆盖正常、错误密码、空表单与超长输入。",
    });
    expect(ok.violations).toHaveLength(0);
    const bad = run({ aggressive: true, original: "帮我写个登录功能", text: "帮我写个完整登录功能" });
    expect(bad.violations.join("；")).toContain("编号要求清单");
  });

  test("Trae 激进扩写允许比普通深改更长，不提示扩写成新需求", () => {
    const long = "开发完整登录功能，覆盖前端交互、后端验证与安全防护。具体要求如下：\n"
      + Array.from({ length: 6 }, (_, i) => `${i + 1}. 维度${i + 1}：` + "写清具体行为、错误处理与可观察结果；".repeat(8)).join("\n");
    expect(long.length).toBeGreaterThan(700);
    const r = run({ aggressive: true, original: "帮我写个登录功能", text: long });
    expect(r.violations).toHaveLength(0);
    expect(r.warnings.join("；")).not.toContain("长于原文");
    expect(r.warnings.join("；")).not.toContain("输出过长");
  });

  test("分成三段则通过", () => {
    expect(run({}).violations).toHaveLength(0);
  });

  test("任务单不足五行会被判违规", () => {
    const r = run({ style: "task", text: "1. 改登录页\n2. 给登录用户" });
    expect(r.violations.join("；")).toContain("五问");
  });

  test("分点结构丢失会被判违规", () => {
    const r = run({
      original: "1. 改登录页\n2. 加测试",
      text: "改登录页并加测试",
    });
    expect(r.violations.join("；")).toContain("分点结构丢失");
  });

  test("编造路径只提示、不拦", () => {
    const r = run({
      text: "目标：修改 web/login.js\n\n范围：只改前端\n\n验收：按钮可点击",
      facts: ["web/composer.js"],
    });
    expect(r.violations).toHaveLength(0);
    expect(r.warnings.join("；")).toContain("web/login.js");
  });

  test("要产出的 html / css 文件名不算编造路径", () => {
    const r = run({
      style: "task",
      original: "做一个模组宣传页面，输出 html",
      text: "1. 我要完成什么：产出 index.html\n2. 给谁用：玩家\n"
        + "3. 结果里必须包含什么：页面可打开\n4. 有什么限制：不改模组本体\n"
        + "5. 希望输出成什么形式：index.html 与 style.css",
    });
    expect(r.warnings.join("；")).not.toContain("index.html");
    expect(r.warnings.join("；")).not.toContain("style.css");
  });

  test("分段改写缺少指令要素只提示、不拦", () => {
    const r = run({
      original: "帮我看看怎么清理C盘",
      text: "清理 C 盘可以按以下步骤推进：\n\n1. 先摸清占用\n\n2. 删除临时文件\n\n3. 清理回收站",
    });
    expect(r.violations).toHaveLength(0);
    expect(r.warnings.join("；")).toContain("缺少指令结构");
  });

  test("执行结果 / 简历模板会被判违规", () => {
    const r = run({
      original: "你来写一份我的简历",
      text: "我先按通用简历结构分段起草\n\n一、基本信息\n\n姓名：[待补充]",
    });
    expect(r.violations.join("；")).toContain("不是给执行 AI 的指令");
    const p = buildRepairPrompt('{"text":"x"}', r.violations, "deep", "你来写一份我的简历");
    expect(p).toContain("把任务直接执行了");
    expect(p).toContain("不要保留简历模板");
  });

  test("代码围栏与 Markdown 标题会被判违规", () => {
    const r = run({ text: "```\n目标：x\n```\n\n# 标题\n\n验收：y" });
    expect(r.violations.join("；")).toContain("代码围栏");
    expect(r.violations.join("；")).toContain("Markdown 标题");
  });

  test("rubric 缺失会被判违规", () => {
    const r = run({ rubric: null, rubricMissing: ["voice"] });
    expect(r.violations.join("；")).toContain("rubric");
  });

  test("parseRubric 裁剪越界值并报告缺失", () => {
    const ok = parseRubric({ ...FULL, voice: 9 });
    expect(ok.rubric?.voice).toBe(4);
    const bad = parseRubric({ goal_preserved: 4 });
    expect(bad.rubric).toBeNull();
    expect(bad.missing).toContain("actionability");
  });

  test("rubricScore 折算 0–100", () => {
    expect(rubricScore(FULL)).toBe(96);
    expect(rubricScore(null)).toBe(0);
  });

  test("修复提示包含违规项与 schema", () => {
    const p = buildRepairPrompt('{"text":"x"}', ["输出包含代码围栏"], "deep");
    expect(p).toContain("输出包含代码围栏");
    expect(p).toContain('"rubric"');
    expect(p).toContain("不要 Markdown 围栏");
  });

  test("变更摘要：单段输入不把原文算成删减", () => {
    const s = diffStats("帮我改登录页", "目标：修改登录页\n\n验收：按钮可点击");
    expect(s.added).toBeGreaterThan(0);
    expect(s.removed).toBe(0);
  });

  test("变更摘要：多行输入缺行计入改写", () => {
    const s = diffStats("1. 改登录页\n2. 加测试", "1. 改登录页");
    expect(s.removed).toBe(1);
  });

  test("路由期望 clarify 时不允许输出改写", () => {
    const r = run({ style: "trae", expectedMode: "clarify" });
    expect(r.violations.join("；")).toContain("应澄清");
  });

  test("路由期望 brief 时必须输出任务单", () => {
    const r = run({ style: "trae", expectedMode: "brief" });
    expect(r.violations.join("；")).toContain("五问任务单");
  });

  test("英文输入输出中文会被判违规", () => {
    const r = run({ language: "en" });
    expect(r.violations.join("；")).toContain("英文");
  });

  test("spec 缺少验收标签会被判违规", () => {
    const r = run({
      action: "spec",
      original: "改设置页",
      text: "目标：改设置页\n改动范围：设置页\n不要动：后端",
    });
    expect(r.violations.join("；")).toContain("规格缺少：验收标准");
  });

  test("spec 里的未填写占位会提示", () => {
    const r = run({
      action: "spec",
      original: "改设置页",
      text: "目标：改设置页\n改动范围：设置页\n不要动：后端\n验收标准：原文未说明",
    });
    expect(r.warnings.join("；")).toContain("未填写的占位");
  });

  test("轻改扩写过多会提示", () => {
    const r = run({
      action: "polish",
      original: "改按钮",
      text: "请修改按钮的点击行为，并补充交互状态、异常提示、加载状态、禁用状态与移动端适配，"
        + "同时补充空状态、错误状态、成功提示、键盘操作、无障碍标签与响应式布局。",
    });
    expect(r.warnings.join("；")).toContain("轻改扩写过多");
  });

  test("精简没有变短会提示", () => {
    const r = run({
      action: "shorten",
      original: "这次发布需要先检查工作区并跑测试",
      text: "这次发布需要先检查工作区并跑测试",
    });
    expect(r.warnings.join("；")).toContain("没有变短");
  });

  test("扩写幅度太小会提示", () => {
    const r = run({
      action: "expand",
      original: "做个登录页",
      text: "做登录页",
    });
    expect(r.warnings.join("；")).toContain("扩写幅度较小");
  });

  test("翻译目标英文但中文更多会提示", () => {
    const r = run({
      action: "translate",
      target: "英文",
      original: "你好",
      text: "你好世界",
    });
    expect(r.warnings.join("；")).toContain("没有翻译完整");
  });
});
