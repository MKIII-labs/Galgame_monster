/**
 * explore 纯函数单测：参数收敛、验收机检、证据核对、白板 / 预算。
 * 只跑不依赖模型与真实 data/ 的部分；证据核对用临时目录。
 */
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  Blackboard, Budget, checkAcceptance, claims, deliveryChecklist, formatResults,
  normalizeAgents, normalizeArgs, roleLabel, run, verifyEvidence, verifySources,
} from "../../apps/server/src/domain/explore.ts";

test("normalizeArgs：字符串问题 → 第一条 finder，其余 reader", () => {
  const [plan, err] = normalizeArgs({ goal: "找入口", questions: ["入口在哪", "谁调用"] });
  expect(err).toBe("");
  expect(plan).not.toBeNull();
  expect(plan!.goal).toBe("找入口");
  expect(plan!.questions.map((q) => q["role"])).toEqual(["finder", "reader"]);
  expect(plan!.questions.map((q) => q["id"])).toEqual(["q1", "q2"]);
  expect(plan!.allow_write).toBe(false);
});

test("normalizeArgs：对象问题保留 scope / hint_files，research 走 searcher", () => {
  const [plan, err] = normalizeArgs({
    research: true,
    questions: [{ ask: "外部资料", scope: ["docs"], hint_files: ["a\\b.md"] }],
  });
  expect(err).toBe("");
  expect(plan!.research).toBe(true);
  expect(plan!.allow_write).toBe(false); // 与 research 互斥
  expect(plan!.questions[0]["role"]).toBe("searcher");
  expect(plan!.questions[0]["scope"]).toEqual(["docs"]);
  expect(plan!.questions[0]["hint_files"]).toEqual(["a/b.md"]);
});

test("normalizeArgs：缺问题 / 空问题文本返回原因", () => {
  expect(normalizeArgs({})[1]).toContain("缺少 questions");
  expect(normalizeArgs({ questions: [] })[1]).toContain("缺少 questions");
  expect(normalizeArgs({ questions: [{ ask: "  " }] })[1]).toBe("questions 里没有可用的问题文本");
});

test("normalizeAgents：按 agent / task 生成同构问题", () => {
  const [plan, err] = normalizeAgents({ agents: [{ agent: "reviewer", task: "看风险" }] });
  expect(err).toBe("");
  expect(plan!.questions[0]).toMatchObject({ id: "a1", role: "reviewer", ask: "看风险" });
  expect(plan!.allow_write).toBe(false);
  expect(normalizeAgents({ agents: [] })[1]).toContain("缺少 agents");
});

test("claims：同一文件同一行去重，最多 12 条", () => {
  const out = claims("a.ts:3 与 a.ts:3 与 b.py:10-12");
  expect(out).toEqual([
    { path: "a.ts", start: 3, end: 3 },
    { path: "b.py", start: 10, end: 12 },
  ]);
  const many = Array.from({ length: 20 }, (_, i) => `f${i}.ts:1`).join(" ");
  expect(claims(many)).toHaveLength(12);
});

test("verifyEvidence：引用真实存在的行算 ok，不存在的文件进 missing", () => {
  const dir = mkdtempSync(join(tmpdir(), "gm-explore-"));
  try {
    writeFileSync(join(dir, "foo.ts"), "line1\nconst foo = 1;\n", "utf8");
    const pass = verifyEvidence("见 foo.ts:2：const foo = 1", dir);
    expect(pass["checked"]).toBe(1);
    expect(pass["ok"]).toBe(1);
    expect(pass["missing"]).toEqual([]);
    expect(pass["score"]).toBe(1);

    const miss = verifyEvidence("见 gone.ts:3", dir);
    expect(miss["checked"]).toBe(1);
    expect(miss["missing"]).toEqual(["gone.ts:3"]);
    expect(miss["score"]).toBe(0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("verifySources：命中本批搜索结果才算通过（前缀也算）", () => {
  const known = new Set(["https://example.com/a"]);
  const hit = verifySources("来源 https://example.com/a/detail", known);
  expect(hit["ok"]).toBe(1);
  const miss = verifySources("来源 https://fake.test/x", known);
  expect(miss["missing"]).toEqual(["https://fake.test/x"]);
  expect(miss["score"]).toBe(0);
});

test("checkAcceptance：cites / sources / answers / contains / evidence 判定", () => {
  const results = [
    { ok: true, text: "见 a.ts:1 与 b.py:2，来源 https://x.test/p", evidence: { score: 0.9 } },
    { ok: true, text: "见 a.ts:5，来源 https://y.test/q", evidence: { score: 0.7 } },
  ];
  const ok = checkAcceptance(
    ["cites>=2", "sources>=2", "answers>=2", "contains:见", "not_contains:编造", "evidence>=0.8"],
    results,
  );
  expect(ok["passed"]).toBe(true);
  expect((ok["checks"] as unknown[]).length).toBe(6);

  const bad = checkAcceptance(["cites>=5", "not_contains:见", "无法识别规则"], results);
  expect(bad["passed"]).toBe(false);
  const checks = bad["checks"] as Array<Record<string, unknown>>;
  expect(checks[2]).toMatchObject({ ok: true, detail: "无法机检（已忽略）" });
});

test("formatResults：反证者提到反驳时给出警示与验收行", () => {
  const text = formatResults({
    results: [
      { id: "q1", role: "reader", ok: true, text: "结论", evidence: { checked: 1, ok: 1 } },
      { id: "critic", role: "critic", ok: true, text: "反驳：证据不足" },
    ],
    goal: "目标", tokens: 1000, ms: 2000,
    acceptance: { passed: false, checks: [{ rule: "cites>=2", ok: false, detail: "引用文件 1/2" }] },
    batch: "ex_00112233", ttl: 600,
  });
  expect(text).toContain("复核发现反驳或冲突");
  expect(text).toContain("[critic/critic] 反驳：证据不足");
  expect(text).toContain("⚠ 验收未过：cites>=2 ✗ 引用文件 1/2");
  expect(text).toContain("ex_00112233｜600 秒内");
});

test("Budget / Blackboard / 角色标签：与 Python 语义一致", () => {
  const b = new Budget(100);
  b.spend(40);
  expect(b.exhausted()).toBe(false);
  b.spend(60);
  expect(b.exhausted()).toBe(true);
  expect(new Budget(0).exhausted()).toBe(false); // 0 = 不限

  const board = new Blackboard();
  expect(board.note("read_file", { path: "src\\a.ts" }, "第一行内容\n第二行")).toBe(true);
  expect(board.note("read_file", { path: "./src/a.ts" }, "重复")).toBe(false);
  board.note("search_files", {}, "命中 app/x.py:12");
  const [brief] = board.brief();
  expect(brief).toContain("src/a.ts");
  expect(brief).toContain("app/x.py");

  expect(roleLabel("reader")).toBe("精读");
  expect(roleLabel("worker", { name: "自定义" })).toBe("自定义");
  expect(roleLabel("unknown")).toBe("unknown");
  expect(deliveryChecklist("critic")).toContain("角色补充：结论（支持 / 反驳 / 无法判断）");
});

test("run：mock chatFn 走完一轮并汇总（ttl=0 不落盘）", async () => {
  const events: string[] = [];
  const res = await run({ questions: ["入口在哪"] }, {
    ttl: 0,
    emit: (ev) => { events.push(String(ev["type"])); },
    chatFn: async () => ({
      visible: "结论：入口在模块里", tool_calls: [], usage: { total_tokens: 10, prompt_tokens: 5 },
      stream_state: "done",
    }),
  });
  expect(res["ok"]).toBe(true);
  expect(res["results"]).toHaveLength(1);
  expect(String((res["results"] as Array<Record<string, unknown>>)[0]["text"])).toContain("入口在");
  expect(res["batch"]).toBe(""); // ttl=0：不给可追问的批次号
  expect(res["ttl"]).toBe(0);
  expect(events).toContain("subagent_start");
  expect(events).toContain("subagent_all");
});

test("run：mock 工具调用 + 证据核对闭环", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gm-explore-run-"));
  try {
    writeFileSync(join(dir, "foo.ts"), "line1\nconst foo = 1;\n", "utf8");
    let round = 0;
    const res = await run({ agents: [{ agent: "reader", task: "入口在哪" }] }, {
      sandbox: dir,
      ttl: 0,
      // 用自定义角色固定工具集，避免依赖内置 finder 的工具白名单
      roles: { reader: { name: "精读", tools: ["read_file"], prompt: "只读" } },
      chatFn: async () => {
        round += 1;
        if (round === 1) {
          return {
            visible: "", usage: {},
            tool_calls: [{ tool: "read_file", args: { path: "foo.ts" } }],
            stream_state: "done",
          };
        }
        return {
          visible: "结论见 foo.ts:2：const foo = 1", tool_calls: [], usage: {},
          stream_state: "done",
        };
      },
    });
    expect(res["ok"]).toBe(true);
    const first = (res["results"] as Array<Record<string, unknown>>)[0];
    expect(first["tools"]).toContain("read_file");
    const ev = first["evidence"] as Record<string, unknown>;
    expect(ev["checked"]).toBe(1);
    expect(ev["ok"]).toBe(1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
