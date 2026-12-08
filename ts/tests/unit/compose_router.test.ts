/** 策略路由：clarify / rewrite / brief、领域与语言。 */
import { describe, expect, test } from "bun:test";
import {
  needsQualityExpansion, needsStructureBrief, routeCompose, routePromptBlock, taskKindOf,
} from "../../apps/server/src/api/compose/router.ts";

const noCtx = {
  requestedStyle: "auto" as const,
  hasRefs: false, hasActiveFile: false, hasSelection: false, hasAttachments: false,
};

describe("compose 路由", () => {
  test("指代不明且无上下文 → clarify", () => {
    const r = routeCompose("帮我把那个按钮改一下", noCtx);
    expect(r.mode).toBe("clarify");
    expect(r.domain).toBe("code");
  });

  test("多步骤需求 → brief", () => {
    const r = routeCompose("把登录页按钮修好，顺便加个 loading，再补测试，最后更新文档", noCtx);
    expect(r.mode).toBe("brief");
  });

  test("有当前文件 + 明确动作 → rewrite / code", () => {
    const r = routeCompose("把这个按钮改一下，点了没反应", {
      ...noCtx, hasActiveFile: true, hasSelection: true,
    });
    expect(r.mode).toBe("rewrite");
    expect(r.domain).toBe("code");
  });

  test("英文输入 → language=en", () => {
    const r = routeCompose("Fix the login button, it doesn't respond", noCtx);
    expect(r.language).toBe("en");
  });

  test("文档指代但没附件 → clarify；已贴原文 → rewrite", () => {
    expect(routeCompose("把文档里的第二章改短一点", noCtx).mode).toBe("clarify");
    expect(routeCompose(
      "产品介绍原文：我们的工具支持本地部署。把它改得更专业，150 字以内", noCtx,
    ).mode).toBe("rewrite");
  });

  test("用户显式 task → brief；危险操作 → clarify", () => {
    expect(routeCompose("整理一下导出需求", { ...noCtx, requestedStyle: "task" }).mode).toBe("brief");
    expect(routeCompose("删除所有文件", noCtx).mode).toBe("clarify");
  });

  test("设计成品 + 质量词 → brief，并要求展开质量维度", () => {
    const sample = "做一个增强海盗模组的宣传页面，输出 html，"
      + "内容要足够高质量，页面要现代化，且体现游戏和模组风格";
    expect(needsQualityExpansion(sample)).toBe(true);
    expect(routeCompose(sample, noCtx).mode).toBe("brief");
    expect(needsQualityExpansion("做一个登录页")).toBe(false);
  });

  test("真实任务类型与检查清单", () => {
    expect(taskKindOf("帮我看看怎么整理/清理一下C盘")).toBe("cleanup");
    expect(taskKindOf("做一次上传github前的检查")).toBe("pre_commit");
    expect(taskKindOf("你来写一份我的简历，可以对我提问来补充信息")).toBe("resume");
    expect(taskKindOf("你帮我读一下论文，让我快速了解")).toBe("paper");
    expect(taskKindOf("整理一下会话记忆/和用户画像这两个知识库")).toBe("knowledge");
    expect(taskKindOf("你去看看b站博主可可味有哪些视频")).toBe("content_list");
    const block = routePromptBlock({
      mode: "rewrite", domain: "other", language: "zh", confidence: 0.7,
      reason: "test", kind: "pre_commit",
    });
    expect(block).toContain("lint 与单元测试");
    expect(block).toContain(".gitignore");
  });

  test("显示结构 / 信息层级类任务 → rewrite，不因指代反复追问", () => {
    const s = "这次针对这个显示结构研究后做一次更新和优化，主要目的是让信息结构更清晰，"
      + "现在的优化后都堆成一坨，非常不适合观看";
    expect(needsStructureBrief(s)).toBe(true);
    expect(routeCompose(s, noCtx).mode).toBe("rewrite");
    // 短小的样式微调不该套 8 段任务单
    expect(needsStructureBrief("调整按钮间距")).toBe(false);
  });

  test("帮我看看怎么…是明确任务，不再误判为缺对象", () => {
    expect(routeCompose("帮我看看怎么整理/清理一下C盘", noCtx).mode).toBe("rewrite");
    expect(routeCompose("帮我看看这个", noCtx).mode).toBe("clarify");
  });

  test("routePromptBlock 带模式与语言约束", () => {
    const block = routePromptBlock({
      mode: "brief", domain: "code", language: "en", confidence: 0.8, reason: "test",
    });
    expect(block).toContain("mode=brief");
    expect(block).toContain("五问");
    expect(block).toContain("MUST be written in English");
  });
});
