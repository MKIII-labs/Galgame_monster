/**
 * 编排层纯逻辑单测：定义收敛、依赖图、模板渲染、条件判断、调度就绪与状态收敛。
 * 不跑真实模型 / 工具；执行路径只用注入的假 execNode。
 */
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

type Dict = Record<string, unknown>;

const dataDir = mkdtempSync(join(tmpdir(), "gm-orch-test-"));
process.env.GM_DATA_DIR = dataDir;

// 先设临时数据目录再加载模块（DATA_DIR 在 import 时求值）。
const orch = await import("../../apps/server/src/domain/orchestrator.ts");
const {
  normalize, checkGraph, render, whenOk, ready, settle,
  newId, valid, save, load, start,
} = orch;

afterAll(() => {
  try {
    rmSync(dataDir, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
});

test("normalize：缺少 steps / 重复 id / 非法类型 / 缺必填字段", () => {
  expect(normalize({})[1]).toContain("缺少 steps");
  expect(normalize({ steps: [] })[1]).toContain("缺少 steps");

  const [dup, dupErr] = normalize({
    steps: [
      { id: "a", type: "tool", tool: "read_file" },
      { id: "a", type: "tool", tool: "read_file" },
    ],
  });
  expect(dup).toBeNull();
  expect(dupErr).toContain("节点 id 重复：a");

  expect(normalize({ steps: [{ id: "a", type: "bogus" }] })[1])
    .toContain("type 不支持：bogus");
  expect(normalize({ steps: [{ id: "a", type: "tool" }] })[1]).toContain("缺少 tool");
  expect(normalize({ steps: [{ id: "a", type: "command" }] })[1]).toContain("缺少 argv");
  expect(normalize({ steps: [{ id: "a", type: "script" }] })[1]).toContain("缺少 code");
  expect(normalize({ steps: [{ id: "a", type: "explore" }] })[1]).toContain("缺少 questions");
});

test("normalize：默认串行 needs，显式 needs: [] 并行；预算与 fail_fast", () => {
  const [wf, err] = normalize({
    name: " 演示 ",
    steps: [
      { id: "s1", type: "tool", tool: "read_file", args: { path: "a" } },
      { type: "tool", tool: "read_file" },
      { id: "s3", type: "tool", tool: "read_file", needs: [] },
    ],
    budget: { tokens: -5, seconds: "30" },
    fail_fast: false,
  });
  expect(err).toBe("");
  const steps = wf!["steps"] as Dict[];
  expect(wf!["name"]).toBe("演示");
  expect(steps[1]["id"]).toBe("s2");
  expect(steps[1]["needs"]).toEqual(["s1"]);
  expect(steps[2]["needs"]).toEqual([]);
  expect(wf!["budget"]).toEqual({ tokens: 0, seconds: 30 });
  expect(wf!["fail_fast"]).toBe(false);
});

test("normalize：复合节点只收叶子子步骤，并校验必需字段 / 上限", () => {
  const [wf, err] = normalize({
    steps: [
      {
        id: "c", type: "condition", cond: "1 >= 1",
        then: [{ type: "final", template: "ok" }, { type: "loop", steps: [] }],
      },
      { id: "l", type: "loop", items: "[1,2]", steps: [{ type: "tool", tool: "read_file" }], max_iterations: 0 },
      { id: "m", type: "map", items: ["a"], node: { type: "tool", tool: "read_file" }, parallel: 99 },
    ],
  });
  expect(err).toBe("");
  const steps = wf!["steps"] as Dict[];
  const [c, l, m] = steps;
  expect((c["then"] as Dict[]).map((s) => s["id"])).toEqual(["c_t1"]);
  expect((c["then"] as Dict[])[0]["always"]).toBe(true);
  expect((l["steps"] as Dict[])[0]["id"]).toBe("l_l1");
  expect(l["max_iterations"]).toBe(20); // 0 → 20
  expect(m["parallel"]).toBe(16); // 上限 16

  expect(normalize({ steps: [{ id: "c", type: "condition" }] })[1])
    .toContain("需要 then 或 else");
  expect(normalize({ steps: [{ id: "l", type: "loop" }] })[1]).toContain("loop 缺少 steps");
  expect(normalize({ steps: [{ id: "m", type: "map", node: {} }] })[1]).toContain("map 缺少 node");
});

test("normalize：maxSteps 截断（至少保留 1 个）", () => {
  const spec = {
    steps: [
      { id: "a", type: "tool", tool: "read_file" },
      { id: "b", type: "tool", tool: "read_file" },
    ],
  };
  expect((normalize(spec, 1)[0]!["steps"] as Dict[])).toHaveLength(1);
  expect((normalize(spec, 0)[0]!["steps"] as Dict[])).toHaveLength(2); // 0 → MAX_STEPS
});

test("checkGraph：缺依赖 / 自依赖 / 成环 / 正常 DAG", () => {
  expect(checkGraph([{ id: "a", needs: ["b"] }])).toContain("依赖不存在的 b");
  expect(checkGraph([{ id: "a", needs: ["a"] }])).toContain("不能依赖自己");
  expect(checkGraph([
    { id: "a", needs: ["b"] }, { id: "b", needs: ["a"] },
  ])).toContain("成环");
  expect(checkGraph([
    { id: "a", needs: [] }, { id: "b", needs: ["a"] }, { id: "c", needs: ["a"] },
  ])).toBe("");
});

test("render：{{id.output}} / 状态字段 / __vars / 未解析引用原样保留", () => {
  const wf: Dict = {
    steps: [
      { id: "a", output: "hello", status: "done", error: "", exit_code: 0, ms: 12, tokens: 3 },
      { id: "b", output: null, status: "pending", error: null, exit_code: null, ms: 0, tokens: 0 },
    ],
    __sub: { sub: { output: "S" } },
  };
  expect(render("A={{a.output}}", wf)).toBe("A=hello");
  expect(render("{{ a.status }}/{{a.error}}/{{a.exit_code}}", wf)).toBe("done//0");
  expect(render("{{b.output}}|{{b.ms}}|{{b.tokens}}", wf)).toBe("|0|0");
  expect(render("{{c.output}}", wf)).toBe("{{c.output}}");
  expect(render("{{sub.output}}", wf)).toBe("S");
  expect(render("{{item}}-{{index}}", { ...wf, __vars: { item: "x", index: 2 } })).toBe("x-2");
  expect(render("{{a.output}}", {
    steps: [{ id: "a", output: "x".repeat(9000) }],
  })).toHaveLength(8000);
});

test("whenOk：布尔字面量 / 数值比较 / 逻辑组合 / contains", () => {
  const wf: Dict = { steps: [{ id: "a", output: "10", status: "done" }] };
  expect(whenOk("", wf)).toBe(true);
  expect(whenOk("true", wf)).toBe(true);
  expect(whenOk(" false ", wf)).toBe(false);
  expect(whenOk("0", wf)).toBe(false);
  expect(whenOk("no", wf)).toBe(false);
  expect(whenOk("{{a.output}} >= 5", wf)).toBe(true);
  expect(whenOk("{{a.output}} == 10", wf)).toBe(true);
  expect(whenOk("{{a.output}} != 9", wf)).toBe(true);
  expect(whenOk("alpha contains pha", wf)).toBe(true);
  expect(whenOk("false || true", wf)).toBe(true);
  expect(whenOk("true && false", wf)).toBe(false);
  expect(whenOk("!false", wf)).toBe(true);
  expect(whenOk("{{missing.output}}", wf)).toBe(false);
  expect(whenOk("'x' == \"x\"", wf)).toBe(true);
});

test("ready / settle：依赖失败跳过、when 条件跳过、状态收敛", () => {
  const wf: Dict = {
    steps: [
      { id: "a", type: "tool", status: "failed", needs: [], when: "" },
      { id: "b", type: "tool", status: "pending", needs: ["a"], always: false, when: "" },
      { id: "c", type: "tool", status: "pending", needs: ["a"], always: true, when: "" },
      { id: "d", type: "tool", status: "pending", needs: [], when: "false" },
      { id: "e", type: "tool", status: "running", needs: [], when: "" },
      { id: "f", type: "tool", status: "pending", needs: ["e"], when: "" },
    ],
  };
  const out = ready(wf);
  expect(out.map((s) => s["id"])).toEqual(["c"]);
  const steps = wf["steps"] as Dict[];
  expect(steps[1]["status"]).toBe("skipped");
  expect(steps[1]["output"]).toBe("（依赖失败，已跳过）");
  expect(steps[3]["status"]).toBe("skipped");
  expect(steps[3]["output"]).toBe("（条件不满足，已跳过）");
  expect(steps[5]["status"]).toBe("pending"); // 依赖还在跑
  expect(settle(wf)).toBe("failed");

  expect(settle({ steps: [{ status: "done" }, { status: "skipped" }] })).toBe("completed");
  expect(settle({ steps: [{ status: "pending" }] })).toBe("blocked");
});

test("save / load / valid / newId：wf_ 前缀与原子落盘", () => {
  const id = newId();
  expect(valid(id)).toBe(true);
  expect(valid("wf_XYZ")).toBe(false);
  expect(valid("bad")).toBe(false);

  const wf: Dict = { id, name: "落盘", status: "running", steps: [] };
  expect(save(wf)).toBe(true);
  expect(typeof wf["updated_at"]).toBe("number");
  const back = load(id);
  expect(back!["name"]).toBe("落盘");
  expect(load("wf_00000000")).toBeNull();
});

test("start：注入 execNode 执行、累计 token、失败节点后跳过下游", async () => {
  const events: Dict[] = [];
  const run = (node: Dict): Dict => {
    if (node["id"] === "bad") return { ok: false, error: "boom" };
    return { ok: true, output: `out:${String(node["id"])}`, tokens: 3 };
  };
  const wf = await start("s1", {
    name: "测试",
    steps: [
      { id: "a", type: "tool", tool: "read_file", needs: [] },
      { id: "bad", type: "tool", tool: "read_file", needs: [] },
      { id: "b", type: "tool", tool: "read_file", needs: ["bad"] },
    ],
  }, run, (ev) => { events.push(ev); });

  expect(wf["ok"]).toBe(false);
  expect(wf["status"]).toBe("failed");
  const steps = wf["steps"] as Dict[];
  expect(steps[0]["status"]).toBe("done");
  expect(steps[0]["output"]).toBe("out:a");
  expect(steps[1]["status"]).toBe("failed");
  expect(steps[1]["error"]).toBe("boom");
  expect(steps[2]["status"]).toBe("skipped");
  expect((wf["used"] as Dict)["tokens"]).toBe(3);
  expect(events.length).toBeGreaterThan(0);
});
