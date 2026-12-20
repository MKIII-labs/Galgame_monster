/**
 * P0 视觉验收闭环单测：render 报告解析、acceptance 机检项、质量闸门 HTML 视觉审计。
 * 只测纯函数与内存工具日志，不启动浏览器、不调模型。
 */
import { expect, test } from "bun:test";
import {
  acceptanceHandle, renderResidualIssues,
} from "../../apps/server/src/domain/agent/acceptance.ts";
import {
  buildFacts, designAudit, mergeReport,
} from "../../apps/server/src/domain/qualityGate.ts";

type Dict = Record<string, unknown>;

const CLEAN_DESKTOP = [
  "【渲染自检】index.html · 视口 1440×900 · DOM 120 节点 · 文档高 5200px",
  "运行时错误：无",
  "溢出首屏（1）：",
  "  - div.wrap 右/下 1200/5200",
  "截图：.gm/screenshots/render_desktop.png",
  "（已将 1 张截图附到本轮上下文：第 1 张：.gm/screenshots/render_desktop.png；请直接看图核查）",
].join("\n");

const CLEAN_MOBILE = [
  "【渲染自检】index.html · 视口 390×844 · DOM 120 节点 · 文档高 6200px",
  "运行时错误：无",
  "溢出首屏（1）：",
  "  - div.wrap 右/下 380/6200",
  "截图：.gm/screenshots/render_mobile.png",
  "（已将 1 张截图附到本轮上下文：第 1 张：.gm/screenshots/render_mobile.png；请直接看图核查）",
].join("\n");

const BAD_MOBILE = [
  "【渲染自检】index.html · 视口 390×844 · DOM 120 节点 · 文档高 6200px",
  "运行时错误：无",
  "溢出首屏（1）：",
  "  - section#s1 右/下 420/2400",
  "字号过小（1）：",
  "  - 11px「副标题」",
  "截图：.gm/screenshots/render_mobile.png",
].join("\n");

function report(extra: Dict = {}): Dict {
  return {
    verdict: "pass",
    criteria: [{ criterion: "文件存在", passed: true, evidence: "docs/r/index.html:1" }],
    gaps: [],
    next_action: "无",
    ...extra,
  };
}

test("renderResidualIssues：长页面纵向溢出不算问题，横向溢出才算", () => {
  expect(renderResidualIssues(CLEAN_DESKTOP)).toEqual([]);
  expect(renderResidualIssues(CLEAN_MOBILE)).toEqual([]);
  const bad = renderResidualIssues(BAD_MOBILE);
  expect(bad.some((x) => x.includes("横向溢出"))).toBe(true);
  expect(bad.some((x) => x.includes("字号过小"))).toBe(true);
});

test("renderResidualIssues：运行时错误、点击区、对比度、遮挡都能识别", () => {
  const txt = [
    "【渲染自检】a.html · 视口 1440×900 · DOM 10 节点 · 文档高 900px",
    "运行时 / 控制台（1 条，最多列 10）：",
    "  - error: Uncaught TypeError: x is not a function @ page.html:10",
    "被遮挡（2）：",
    "  - button.go ← 被 div.mask 挡住",
    "对比度不足（1）：",
    "  - 2.1「说明文字」",
    "点击区过小（1）：",
    "  - button.close 18×18",
    "【视觉 QA】a.html · 视口 1440x900",
    "控制台错误 1 · 警告 0 · 资源失败 2",
  ].join("\n");
  const got = renderResidualIssues(txt);
  expect(got.some((x) => x.includes("运行时错误"))).toBe(true);
  expect(got.some((x) => x.includes("被遮挡"))).toBe(true);
  expect(got.some((x) => x.includes("对比度不足"))).toBe(true);
  expect(got.some((x) => x.includes("点击区过小"))).toBe(true);
  expect(got.some((x) => x.includes("控制台错误 1"))).toBe(true);
  expect(got.some((x) => x.includes("资源失败 2"))).toBe(true);
});

test("designAudit：两个视口都有干净自检 + 截图才算通过", () => {
  const log: Dict[] = [
    { tool: "write_file", args: { path: "docs/r/index.html" }, ok: true },
    { tool: "render_check", args: { path: "docs/r/index.html", viewport: "1440x900" }, ok: true, result: CLEAN_DESKTOP },
    { tool: "render_check", args: { path: "docs/r/index.html", viewport: "390x844" }, ok: true, result: CLEAN_MOBILE },
  ];
  expect(designAudit(log, ["docs/r/index.html"])).toEqual([]);
});

test("designAudit：缺手机视口 / 未处理警告 / 关闭截图 / 写入后未复测都拦", () => {
  const write: Dict = { tool: "write_file", args: { path: "docs/r/index.html" }, ok: true };
  const desktop: Dict = {
    tool: "render_check", args: { path: "docs/r/index.html", viewport: "1440x900" },
    ok: true, result: CLEAN_DESKTOP,
  };
  const missingMobile = designAudit([write, desktop], []);
  expect(missingMobile.some((x) => x.includes("缺少手机视口"))).toBe(true);

  const badMobile = designAudit([
    write, desktop,
    {
      tool: "render_check", args: { path: "docs/r/index.html", viewport: "390x844" },
      ok: true, result: BAD_MOBILE,
    },
  ], []);
  expect(badMobile.some((x) => x.includes("仍有渲染自检问题") && x.includes("字号过小"))).toBe(true);

  const noShot = designAudit([
    write,
    {
      tool: "render_check",
      args: { path: "docs/r/index.html", viewport: "1440x900", screenshot: false },
      ok: true,
      result: CLEAN_DESKTOP.replace(/截图：.*\n?/, "").replace(/（已将.*/, ""),
    },
    {
      tool: "render_check",
      args: { path: "docs/r/index.html", viewport: "390x844", screenshot: false },
      ok: true,
      result: CLEAN_MOBILE.replace(/截图：.*\n?/, "").replace(/（已将.*/, ""),
    },
  ], []);
  expect(noShot.some((x) => x.includes("没有真实截图核查"))).toBe(true);

  const stale = designAudit([
    write,
    {
      tool: "render_check", args: { path: "docs/r/index.html", viewport: "1440x900" },
      ok: true, result: CLEAN_DESKTOP,
    },
    {
      tool: "render_check", args: { path: "docs/r/index.html", viewport: "390x844" },
      ok: true, result: CLEAN_MOBILE,
    },
    { tool: "edit_file", args: { path: "docs/r/index.html" }, ok: true },
  ], []);
  expect(stale.some((x) => x.includes("写入后没有做浏览器渲染自检"))).toBe(true);
});

test("qualityGate：HTML 视觉验收缺口作为客观硬伤，模型说通过也没用", () => {
  const facts = buildFacts({
    toolLog: [{ tool: "write_file", args: { path: "docs/r/index.html" }, ok: true }],
    changedFiles: ["docs/r/index.html"],
  });
  expect((facts["design_issues"] as string[]).length).toBeGreaterThan(0);
  const merged = mergeReport(report(), facts);
  expect(merged["verdict"]).toBe("fail");
  expect(merged["passed"]).toBe(false);
  expect((merged["gaps"] as string[]).some((g) => g.includes("没有做浏览器渲染自检"))).toBe(true);
});

test("acceptance：no_render_issues 机检项按真实报告判定", async () => {
  const okState: Dict = {};
  await acceptanceHandle(okState, {
    action: "set",
    criteria: [{
      id: "r1", text: "桌面端无渲染问题",
      check: { tool: "render_check", args: { path: "index.html", viewport: "1440x900", screenshot: true } },
      expect: { no_render_issues: true },
    }],
  }, { sandbox: "/tmp", agentOn: true, scope: "" });
  await acceptanceHandle(okState, { action: "run" }, {
    sandbox: "/tmp", agentOn: true, scope: "",
    runTool: async () => CLEAN_DESKTOP,
  });
  const okCriteria = ((okState["acceptance"] as Dict)["criteria"] as Dict[]);
  expect(okCriteria[0]["status"]).toBe("passed");

  const badState: Dict = {};
  await acceptanceHandle(badState, {
    action: "set",
    criteria: [{
      id: "r1", text: "手机端无渲染问题",
      check: { tool: "render_check", args: { path: "index.html", viewport: "390x844", screenshot: true } },
      expect: { no_render_issues: true },
    }],
  }, { sandbox: "/tmp", agentOn: true, scope: "" });
  await acceptanceHandle(badState, { action: "run" }, {
    sandbox: "/tmp", agentOn: true, scope: "",
    runTool: async () => BAD_MOBILE,
  });
  const badCriteria = ((badState["acceptance"] as Dict)["criteria"] as Dict[]);
  expect(badCriteria[0]["status"]).toBe("failed");
  expect(String(badCriteria[0]["evidence"])).toContain("渲染自检仍有问题");
});

test("acceptance：视觉自检项不允许 screenshot:false", async () => {
  const state: Dict = {};
  const [text] = await acceptanceHandle(state, {
    action: "set",
    criteria: [{
      id: "r1", text: "视觉检查",
      check: { tool: "visual_check", args: { path: "index.html", screenshot: false } },
      expect: {},
    }],
  }, { sandbox: "", agentOn: false, scope: "" });
  expect(text).toContain("不能传 screenshot:false");
});
