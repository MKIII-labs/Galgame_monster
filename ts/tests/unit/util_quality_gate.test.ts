/**
 * 验收子代理单测：结构化解析、证据强制、客观硬伤与合并判定（无评分）。
 * 只覆盖可离线验证的纯函数与 mock 模型调用；不真的调模型。
 */
import { expect, test } from "bun:test";
import {
  allowedNames, buildBrief, buildFacts, mergeReport, normalizeChallenges,
  parseReport, planChecks, planHints, reviewText, run, toolLines,
  uncoveredChecks, unresolvedFailures, CHALLENGE_KINDS, DENY_TOOLS, MAX_ROUNDS,
  SOURCES,
} from "../../apps/server/src/domain/qualityGate.ts";

type Dict = Record<string, unknown>;

function report(extra: Dict = {}): Dict {
  return {
    verdict: "pass",
    criteria: [{ criterion: "文件存在", passed: true, evidence: "app/x.py:1" }],
    gaps: [],
    next_action: "无",
    ...extra,
  };
}

function readSchema(): Dict {
  return {
    type: "function",
    function: {
      name: "read",
      parameters: {
        type: "object",
        properties: { action: { type: "string", enum: ["list", "file", "search"] } },
      },
    },
  };
}

test("常量：来源 / 强度 / 申诉类型 / 禁用工具", () => {
  expect(SOURCES).toEqual(["user", "plan", "reviewer"]);
  expect(CHALLENGE_KINDS).toContain("env_impossible");
  expect(MAX_ROUNDS).toBe(12);
  expect(DENY_TOOLS.has("delegate")).toBe(true);
  expect(DENY_TOOLS.has("read_file")).toBe(false);
});

test("parseReport：读取代码块里的 JSON", () => {
  const text = "说明\n```json\n" + JSON.stringify(report()) + "\n```\n";
  const rep = parseReport(text);
  expect(rep).not.toBeNull();
  expect(rep!.verdict).toBe("pass");
  expect((rep!.criteria as Dict[])[0]["passed"]).toBe(true);
  expect("score" in rep!).toBe(false);
});

test("parseReport：通过但没证据按不通过计", () => {
  const rep = parseReport(JSON.stringify(report({
    criteria: [{ criterion: "测试通过", passed: true, evidence: "" }],
  })));
  const c = (rep!.criteria as Dict[])[0];
  expect(c["passed"]).toBe(false);
  expect(String(c["note"])).toContain("证据");
});

test("parseReport：形状不合法返回 null，verdict 非法回落 fail", () => {
  expect(parseReport("不是 JSON")).toBeNull();
  expect(parseReport("")).toBeNull();
  const rep = parseReport(JSON.stringify({ verdict: "??" }));
  expect(rep!.verdict).toBe("fail");
  expect("score" in rep!).toBe(false);
});

test("parseReport：标记来源并锁定用户要求", () => {
  const rep = parseReport(JSON.stringify(report({
    criteria: [{ criterion: "用户要求", passed: false, source: "user", severity: "advisory" }],
  })));
  const c = (rep!.criteria as Dict[])[0];
  expect(c["source"]).toBe("user");
  expect(c["severity"]).toBe("blocking");
  expect(c["locked"]).toBe(true);
});

test("unresolvedFailures：只有没被同名同参重试修复的失败才算", () => {
  const log = [
    { tool: "run_command", args: { argv: ["pytest"] }, ok: false, result: "FAIL" },
    { tool: "run_command", args: { argv: ["pytest"] }, ok: true, result: "ok" },
    { tool: "read_file", args: { path: "a.py" }, ok: false, result: "boom" },
  ];
  const bad = unresolvedFailures(log);
  expect(bad).toHaveLength(1);
  expect(bad[0]["tool"]).toBe("read_file");
});

test("unresolvedFailures：前提不成立的失败直接跳过", () => {
  const log = [
    {
      tool: "git_status", args: {}, ok: false,
      result: "fatal: not a git repository (or any of the parent directories): .git",
    },
    { tool: "open_preview", args: { url: "file:///x.html" }, ok: false, result: "❌ 只支持 http / https" },
  ];
  expect(unresolvedFailures(log)).toEqual([]);
});

test("planChecks / planHints：只收目标级条件，verify 只作参考", () => {
  const plan = {
    done_when: ["首页能打开"],
    milestones: [{ id: "M1", done_when: "接口返回 200" }],
    steps: [
      { id: "S1", verify: "跑 pytest 全绿" },
      { id: "S2", verify: "跑 pytest 全绿" },
    ],
  };
  const checks = planChecks(plan);
  expect(checks.map((x) => x["criterion"])).toEqual(["首页能打开", "接口返回 200"]);
  expect(checks.every((x) => x["source"] === "plan" && x["severity"] === "blocking")).toBe(true);
  expect(planHints(plan)).toEqual(["跑 pytest 全绿"]);
});

test("uncoveredChecks：允许轻微改写，缺失项保持原样", () => {
  const checks = [
    { criterion: "首页能打开", source: "plan", severity: "blocking" },
    { criterion: "接口返回 200", source: "plan", severity: "blocking" },
  ];
  const criteria = [{ criterion: "首页：能打开（自测）", passed: true }];
  expect(uncoveredChecks(checks, criteria).map((x) => x["criterion"]))
    .toEqual(["接口返回 200"]);
});

test("buildFacts：汇总客观事实", () => {
  const facts = buildFacts({
    toolLog: [{ tool: "write_file", args: {}, ok: false, result: "boom" }],
    plan: { steps: [{ id: "S1", status: "pending" }, { id: "S2", status: "done" }] },
    missingFiles: ["a.py", " "],
    pendingAccept: [{ id: "C1" }],
    written: 2,
    changedFiles: ["a.py", "b.py"],
  });
  expect(facts["unresolved"]).toHaveLength(1);
  expect(facts["missing_files"]).toEqual(["a.py"]);
  expect(facts["plan_pending"]).toEqual(["S1"]);
  expect(facts["accept_pending"]).toEqual(["C1"]);
  expect(facts["written"]).toBe(2);
  expect(facts["changed_files"]).toEqual(["a.py", "b.py"]);
});

test("mergeReport：客观硬伤强制判不通过", () => {
  const facts = buildFacts({
    toolLog: [{ tool: "write_file", args: { path: "a.py" }, ok: false }],
    plan: { steps: [{ id: "S1", status: "pending" }] },
    missingFiles: ["a.py"],
  });
  const merged = mergeReport(report(), facts);
  expect(merged["verdict"]).toBe("fail");
  expect(merged["passed"]).toBe(false);
  expect((merged["gaps"] as string[]).some((g) => g.includes("磁盘"))).toBe(true);
  expect((merged["gaps"] as string[]).some((g) => g.includes("没有修复"))).toBe(true);
});

test("mergeReport：干净报告保持通过", () => {
  const merged = mergeReport(report(), buildFacts());
  expect(merged["verdict"]).toBe("pass");
  expect(merged["passed"]).toBe(true);
});

test("mergeReport：blocking 验收项失败强制判不通过", () => {
  const merged = mergeReport(report({
    criteria: [{ criterion: "页面能打开", passed: false, evidence: "打不开" }],
  }), buildFacts());
  expect(merged["verdict"]).toBe("fail");
  expect(merged["passed"]).toBe(false);
});

test("mergeReport：漏核对计划条件判不通过", () => {
  const plan = {
    done_when: ["首页能打开", "接口返回 200"],
    steps: [{ id: "S1", status: "done", verify: "跑 pytest 全绿" }],
  };
  const facts = buildFacts({ plan });
  const covered = report({
    criteria: [
      { criterion: "首页能打开", passed: true, evidence: "index.html:1" },
      { criterion: "接口返回 200", passed: true, evidence: "$ curl → 200" },
      { criterion: "跑 pytest 全绿", passed: true, evidence: "$ pytest → 12 passed" },
    ],
  });
  expect(mergeReport(covered, facts)["passed"]).toBe(true);

  const partial = report({
    criteria: [{ criterion: "首页能打开", passed: true, evidence: "index.html:1" }],
  });
  const bad = mergeReport(partial, facts);
  expect(bad["verdict"]).toBe("fail");
  expect((bad["gaps"] as string[]).some((g) => g.includes("没有核对计划里的验收条件"))).toBe(true);
});

test("mergeReport：通过后清空 gaps 与下一步，建议另存", () => {
  const merged = mergeReport(
    report({ gaps: ["建议补一条现状说明"], next_action: "去补说明" }),
    buildFacts(),
  );
  expect(merged["passed"]).toBe(true);
  expect(merged["gaps"]).toEqual([]);
  expect(merged["next_action"]).toBe("");
  expect(merged["suggestions"]).toEqual(["建议补一条现状说明"]);
  expect(reviewText(merged)).not.toContain("建议补一条现状说明");
});

test("mergeReport：blocked 是终止态", () => {
  const merged = mergeReport(
    report({ verdict: "blocked", criteria: [], gaps: ["缺少参考图"], next_action: "等用户提供参考图" }),
    buildFacts(),
  );
  expect(merged["passed"]).toBe(false);
  expect(merged["terminal"]).toBe(true);
  expect(merged["verdict"]).toBe("blocked");
});

test("mergeReport：硬伤时不能保留「验收通过」的下一步文案", () => {
  const facts = buildFacts({
    toolLog: [{ tool: "computer_act", ok: false, result: "❌ 不支持的按键：enter" }],
  });
  const merged = mergeReport(
    report({ next_action: "本轮验收通过，无需返工；如需继续请另起任务" }), facts,
  );
  expect(merged["passed"]).toBe(false);
  expect(String(merged["next_action"])).not.toContain("验收通过");
  expect(String(merged["next_action"])).toContain("先修复");
  expect(reviewText(merged)).not.toContain("验收通过");
});

test("mergeReport：空报告不能因为「没有 blocking 失败项」判过", () => {
  const merged = mergeReport({ verdict: "fail", criteria: [], gaps: [] }, buildFacts());
  expect(merged["passed"]).toBe(false);
  expect(merged["verdict"]).toBe("fail");
});

test("mergeReport：advisory 失败只进建议，不否决交付", () => {
  const merged = mergeReport(report({
    criteria: [
      { criterion: "用户要求：页面能打开", passed: true, evidence: "index.html:1" },
      {
        criterion: "建议补移动端适配", passed: false,
        source: "reviewer", severity: "advisory",
      },
    ],
  }), buildFacts());
  expect(merged["passed"]).toBe(true);
  expect(merged["verdict"]).toBe("pass");
  expect((merged["suggestions"] as string[]).some((s) => s.includes("移动端"))).toBe(true);
});

test("mergeReport：计划条件不能被验收代理降级成 advisory", () => {
  const facts = buildFacts({ plan: { done_when: ["首页能打开"] } });
  const merged = mergeReport(report({
    criteria: [
      { criterion: "首页能打开", passed: false, source: "reviewer", severity: "advisory" },
    ],
  }), facts);
  expect(merged["passed"]).toBe(false);
  expect((merged["criteria"] as Dict[])[0]["severity"]).toBe("blocking");
});

test("mergeReport：接受的申诉把计划项降级为 advisory", () => {
  const facts = buildFacts({ plan: { done_when: ["接口返回 200"] } });
  const merged = mergeReport(report({
    verdict: "fail",
    criteria: [{ criterion: "接口返回 200", passed: false, evidence: "沙箱起不了服务" }],
    challenge_results: [{
      criterion: "接口返回 200", accepted: true, reason: "环境确实无法起服务",
    }],
  }), facts);
  expect(merged["passed"]).toBe(true);
  expect(merged["verdict"]).toBe("pass");
  expect((merged["criteria"] as Dict[])[0]["severity"]).toBe("advisory");
});

test("mergeReport：申诉被驳回后停止返工并交用户裁决", () => {
  const facts = buildFacts({ plan: { done_when: ["接口返回 200"] } });
  const merged = mergeReport(report({
    verdict: "fail",
    criteria: [{ criterion: "接口返回 200", passed: false, evidence: "$ curl → refused" }],
    challenge_results: [{
      criterion: "接口返回 200", accepted: false, reason: "可以用本地 stub 验证",
    }],
  }), facts);
  expect(merged["passed"]).toBe(false);
  expect(merged["arbitrate"]).toBe(true);
  expect(merged["terminal"]).toBe(true);
  expect(reviewText(merged)).toContain("申诉未被采纳");
});

test("mergeReport：申诉通过后删掉的计划项不算漏核对", () => {
  const facts = buildFacts({ plan: { done_when: ["接口返回 200"] } });
  const merged = mergeReport(report({
    verdict: "fail",
    criteria: [{ criterion: "首页能打开", passed: true, evidence: "index.html:1" }],
    challenge_results: [{
      criterion: "接口返回 200", accepted: true, reason: "环境无法起服务",
    }],
  }), facts);
  expect(merged["passed"]).toBe(true);
  expect(merged["verdict"]).toBe("pass");
});

test("mergeReport：漏答的申诉按未接受处理", () => {
  const facts = buildFacts({ plan: { done_when: ["接口返回 200"] } });
  facts["challenges"] = ["接口返回 200"];
  const merged = mergeReport(report({
    verdict: "fail",
    criteria: [{ criterion: "接口返回 200", passed: false, evidence: "$ curl → refused" }],
  }), facts);
  expect(merged["passed"]).toBe(false);
  expect(merged["arbitrate"]).toBe(true);
  expect(merged["terminal"]).toBe(true);
});

test("normalizeChallenges：拒绝用户项 / 重复申诉", () => {
  const crit = [
    { criterion: "用户要求：保存按钮可用", source: "user", severity: "blocking" },
    { criterion: "接口返回 200", source: "plan", severity: "blocking" },
  ];
  const [ok, errs] = normalizeChallenges(
    [{ criterion: "接口返回 200", type: "env_impossible", evidence: "本地没有服务" }], crit,
  );
  expect(ok).toHaveLength(1);
  expect(errs).toEqual([]);

  const [bad, berr] = normalizeChallenges(
    [{ criterion: "用户要求：保存按钮可用", type: "plan_drift", evidence: "用户没提" }], crit,
  );
  expect(bad).toEqual([]);
  expect(berr.some((e) => e.includes("用户明确要求"))).toBe(true);

  const used = { [String(ok[0]["key"])]: 1 };
  const [again, aerr] = normalizeChallenges(
    [{ criterion: "接口返回 200", type: "env_impossible", evidence: "本地没有服务" }], crit, used,
  );
  expect(again).toEqual([]);
  expect(aerr.some((e) => e.includes("已经申诉过"))).toBe(true);
});

test("toolLines / allowedNames：可用工具名与旧名兼容", () => {
  expect(toolLines([readSchema()])).toEqual(["- read（action: list / file / search）"]);
  const names = allowedNames([readSchema()]);
  expect(names.has("read")).toBe(true);
  expect(names.has("read_file")).toBe(true);
  expect(names.has("list_dir")).toBe(true);
  expect(names.has("search_files")).toBe(true);
  expect(names.has("run_command")).toBe(false);
  expect(names.has("delegate")).toBe(false);
});

test("buildBrief：完成声明不可当证据、无工具时只依据事实", () => {
  const brief = buildBrief({
    task: "做一个页面",
    planText: "S1 写文件",
    toolLog: [{ tool: "write_file", ok: true, result: "done" }],
    facts: buildFacts(),
    summary: "已经全部完成",
    answer: "完毕",
    sandbox: "/tmp",
    hasTools: false,
  });
  expect(brief).toContain("不能当证据");
  expect(brief).toContain("只能依据");
});

test("buildBrief：列出可用工具与申诉", () => {
  const brief = buildBrief({ task: "任务", tools: [readSchema()] });
  expect(brief).toContain("【可用工具（只能调用这些名字）】");
  expect(brief).toContain("- read（action: list / file / search）");

  const withCh = buildBrief({
    task: "任务",
    challenges: [{ criterion: "接口返回 200", type: "env_impossible", evidence: "本地无服务" }],
  });
  expect(withCh).toContain("【主模型的申诉");
  expect(withCh).toContain("challenge_results");
});

test("run：mock 模型走完一轮，旧工具名不被误拒", async () => {
  let n = 0;
  const called: Array<[string, Dict]> = [];
  const res = await run("任务", {
    schemas: [readSchema()],
    maxRounds: 4,
    chatFn: () => {
      n += 1;
      if (n === 1) {
        return {
          visible: "", usage: {},
          tool_calls: [{ tool: "read_file", args: { path: "a.py" } }],
        };
      }
      return { visible: JSON.stringify(report()), usage: {}, tool_calls: [] };
    },
    toolFn: (name, args) => {
      called.push([name, args]);
      return [true, "文件内容"];
    },
  });
  expect(called).toEqual([["read_file", { path: "a.py" }]]);
  expect(res.tools).toEqual(["read_file"]);
  expect(res.ok).toBe(true);
  expect(res.report!.verdict).toBe("pass");
});

test("run：输出不是 JSON 时给一次改正机会", async () => {
  let n = 0;
  const res = await run("任务", {
    maxRounds: 4,
    chatFn: () => {
      n += 1;
      if (n === 1) return { visible: "我先说说结论", usage: {}, tool_calls: [] };
      return { visible: JSON.stringify(report()), usage: {}, tool_calls: [] };
    },
  });
  expect(n).toBe(2);
  expect(res.ok).toBe(true);
  expect(res.rounds).toBe(2);
});

test("run：工具名不在可用范围时回灌提示，不执行", async () => {
  let n = 0;
  let called = 0;
  const res = await run("任务", {
    schemas: [readSchema()],
    maxRounds: 2,
    chatFn: () => {
      n += 1;
      if (n === 1) {
        return { visible: "", usage: {}, tool_calls: [{ tool: "delete_file", args: {} }] };
      }
      return { visible: JSON.stringify(report()), usage: {}, tool_calls: [] };
    },
    toolFn: () => {
      called += 1;
      return [true, "ok"];
    },
  });
  expect(called).toBe(0);
  expect(res.tools).toEqual([]);
  expect(res.ok).toBe(true);
});

test("reviewText：列出未通过项、证据与差距", () => {
  const txt = reviewText({
    verdict: "fail",
    criteria: [{ criterion: "页面能打开", passed: false, evidence: "" }],
    gaps: ["没有截图"],
    next_action: "补截图",
  });
  expect(txt).toContain("未通过");
  expect(txt).toContain("0/1 项通过");
  expect(txt).toContain("没有截图");
  expect(txt).toContain("下一步：补截图");
});
