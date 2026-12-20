/**
 * /api/compose 提示词：结构保持规则。
 *
 * 不调用模型；只锁定「轻改按输入结构保持、深度具体化必须分行」的约束
 * 不会在后续改动中丢失。
 */
import { describe, expect, test } from "bun:test";
import {
  buildComposePrompt, composeRuleFor, pickRelevantTips,
} from "../../apps/server/src/api/compose.ts";

describe("compose 提示词：结构保持", () => {
  test("polish / shorten / expand 都要求保持输入结构", () => {
    for (const action of ["polish", "shorten", "expand"]) {
      const rule = composeRuleFor(action, "", false, "auto");
      expect(rule).toBeTruthy();
      expect(rule).toContain("保持输入结构");
      expect(rule).toContain("相同行数");
      expect(rule).toContain("\\n");
    }
  });

  test("translate 与 check.rewrite 也保留分行", () => {
    expect(composeRuleFor("translate", "英文", false, "auto")).toContain("原文几行");
    const check = composeRuleFor("check", "", false, "auto");
    expect(check).toContain("分点");
    expect(check).toContain("\\n");
  });

  test("spec 固定四行", () => {
    const rule = composeRuleFor("spec", "", false, "auto") || "";
    expect(rule).toContain("分成这四行");
    expect(rule).toContain("验收标准");
  });

  test("deep/trae 单段输入必须拆成 3–5 段，不能压成一整段", () => {
    const deep = composeRuleFor("deep", "", false, "trae") || "";
    expect(deep).toContain("提示词优化器");
    expect(deep).toContain("分点");
    expect(deep).toContain("编号");
    expect(deep).toContain("3–5 段");
    expect(deep).toContain("禁止把整条指令压成一整段");
    expect(deep).toContain("\\n");
    // 不能再出现「单段输出保持一段」的旧约束
    expect(deep).not.toContain("不要强行分点");
  });

  test("deep/task 五问各占一行并带标签", () => {
    const task = composeRuleFor("deep", "", false, "task") || "";
    expect(task).toContain("五问各占一行");
    expect(task).toContain("分成 5 行");
    expect(task).toContain("禁止把五项合并成一段");
    expect(task).toContain("\\n");
  });

  test("deep 的澄清结果至少两行", () => {
    const deep = composeRuleFor("deep", "", false, "trae") || "";
    expect(deep).toContain("2–4 行澄清请求");
  });

  test("显示结构类任务使用 8 段任务单，并要求给出设计结论", () => {
    const rule = composeRuleFor("deep", "", false, "trae", true);
    expect(rule).toContain("对象与入口");
    expect(rule).toContain("诊断与目标");
    expect(rule).toContain("方案要点");
    expect(rule).toContain("不懂设计");
    expect(rule).toContain("禁止把本规则的句子原样抄进 text");
    expect(rule).toContain("每步一行");
    expect(rule).toContain("不要从工作区");
    expect(rule).toContain("组间距 24px");
    expect(rule).toContain("组内条目 12px");
    expect(rule).toContain("信息完整性");
    expect(rule).toContain("不要要求用户提供");
    expect(rule).toContain("1200 字");
    const prompt = buildComposePrompt(rule || "", "deep", "优化信息层级", { structure: true });
    expect(prompt).toContain("对象与入口");
    expect(prompt).not.toContain("示例（只学结构与口径");
  });

  test("结构任务第二遍补设计结论，不回到普通第二遍规则", () => {
    const refine = composeRuleFor("deep", "", true, "trae", true) || "";
    expect(refine).toContain("第二遍");
    expect(refine).toContain("方案要点");
    expect(refine).not.toContain("只补上一版缺少的约束");
  });

  test("轻改各动作有独立的质量约束", () => {
    const polish = composeRuleFor("polish", "", false, "auto") || "";
    expect(polish).toContain("轻改");
    expect(polish).toContain("1.6 倍");
    expect(polish).toContain("不要插在句子中间");
    expect(polish).not.toContain("验收标准：");

    const shorten = composeRuleFor("shorten", "", false, "auto") || "";
    expect(shorten).toContain("50–70%");
    expect(shorten).toContain("数字");
    expect(shorten).toContain("否定");

    const expand = composeRuleFor("expand", "", false, "auto") || "";
    expect(expand).toContain("可执行细节");
    expect(expand).toContain("1.5–2.5 倍");
    expect(expand).toContain("原文几条");

    const spec = composeRuleFor("spec", "", false, "auto") || "";
    expect(spec).toContain("验收标准");
    expect(spec).toContain("默认");

    const translate = composeRuleFor("translate", "英文", false, "auto") || "";
    expect(translate).toContain("URL");
    expect(translate).toContain("专有名词");
  });

  test("轻改提示词可携带最小事实", () => {
    const prompt = buildComposePrompt("轻改", "polish", "把这个按钮改一下", {
      ctxBlock: "\n\n<facts>\n[f2] kind=active_file source=editor value=web/settings.js\n</facts>",
    });
    expect(prompt).toContain("<facts>");
    expect(prompt).toContain("web/settings.js");
  });

  test("第二遍具体化也要求保持分行", () => {
    const refine = composeRuleFor("deep", "", true, "trae") || "";
    expect(refine).toContain("第二遍");
    expect(refine).toContain("不要合并成一段");
  });

  test("deep 的 auto 使用 trae 规则", () => {
    const auto = composeRuleFor("deep", "", false, "auto") || "";
    expect(auto).toContain("提示词优化器");
    expect(auto).toContain("3–5 段");
  });

  test("Trae 激进扩写：总述 + 编号清单，且不走保守 3–5 段与澄清示例", () => {
    const rule = composeRuleFor("deep", "", false, "trae", false, true) || "";
    expect(rule).toContain("激进扩写");
    expect(rule).toContain("具体要求如下");
    expect(rule).toContain("编号");
    expect(rule).toContain("测试与边界场景");
    expect(rule).not.toContain("3–5 段");
    const refine = composeRuleFor("deep", "", true, "trae", false, true) || "";
    expect(refine).toContain("第二遍");
    expect(refine).toContain("编号要求清单");
    const prompt = buildComposePrompt(rule, "deep", "帮我写个登录功能", { style: "trae", aggressive: true });
    expect(prompt).toContain('"style": "trae"');
    expect(prompt).toContain("总述 + 具体要求如下");
    expect(prompt).not.toContain("示例（信息不足时；不要硬扩写）");
  });

  test("只优化指令，不直接执行任务", () => {
    const rule = composeRuleFor("deep", "", false, "task") || "";
    const p = buildComposePrompt(rule, "deep", "你来写一份我的简历", { style: "task" });
    expect(p).toContain("你是在优化指令，不是执行指令");
    expect(p).toContain("不要提前产出");
  });

  test("质量要求展开规则进入提示词", () => {
    const rule = composeRuleFor("deep", "", false, "task") || "";
    const p = buildComposePrompt(rule, "deep", "做一个宣传页面，要高质量、现代化", {
      style: "task", quality: true,
    });
    expect(p).toContain("质量要求展开");
    expect(p).toContain("视觉语言");
    expect(p).toContain("响应式");
  });

  test("buildComposePrompt 保留原文与 JSON 输出约束", () => {
    const rule = composeRuleFor("polish", "", false, "auto") || "";
    const prompt = buildComposePrompt(rule, "polish", "1. 改登录页\n2. 加测试");
    expect(prompt).toContain("1. 改登录页");
    expect(prompt).toContain("2. 加测试");
    expect(prompt).toContain('"text"');
  });

  test("deep 要求 rubric，不再让模型自评分", () => {
    const rule = composeRuleFor("deep", "", false, "trae") || "";
    const prompt = buildComposePrompt(rule, "deep", "帮我看看这个", { style: "trae" });
    expect(prompt).toContain('"rubric"');
    expect(prompt).toContain("goal_preserved");
    expect(prompt).toContain("factual_grounding");
    expect(prompt).not.toContain("score_before");
  });

  test("deep 提示词可携带事实区块", () => {
    const rule = composeRuleFor("deep", "", false, "trae") || "";
    const prompt = buildComposePrompt(rule, "deep", "改一下这个按钮", {
      style: "trae",
      ctxBlock: "\n\n<facts>\n[f1] kind=active_file source=editor value=web/composer.js\n</facts>",
    });
    expect(prompt).toContain("<facts>");
    expect(prompt).toContain("web/composer.js");
  });

  test("第二遍使用专用规则，不再重复完整扩写规则", () => {
    const refine = composeRuleFor("deep", "", true, "trae") || "";
    expect(refine).toContain("第二遍");
    expect(refine).toContain("只补");
    expect(refine).toContain("本次固定使用 trae 风格");
    expect(refine).not.toContain("单段输入：拆成 3–5 段");
    expect(refine).not.toContain("提示词优化器");
  });

  test("deep 提示词包含优先级与 few-shot", () => {
    const rule = composeRuleFor("deep", "", false, "trae") || "";
    const prompt = buildComposePrompt(rule, "deep", "帮我改一下这个按钮", { style: "trae" });
    expect(prompt).toContain("优先级");
    expect(prompt).toContain("示例");
    expect(prompt).toContain("clarify");
  });

  test("表达复盘只挑与本次输入相关的条目", () => {
    const tips = [
      { prev: "把登录页按钮改一下", fix: "我是指设置页" },
      { prev: "今天天气怎么样", fix: "不是问天气" },
    ];
    const got = pickRelevantTips("登录页按钮点击没反应", tips, 2);
    expect(got).toHaveLength(1);
    expect(String(got[0]["prev"])).toContain("登录页");
  });
});
