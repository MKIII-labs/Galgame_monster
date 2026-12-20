/**
 * 工具面一致性：schema / 注册表 / 写入审批三处新增工具时必须同步。
 * 同名 schema 会被去重静默丢弃，这里提前把问题暴露在单测里。
 */
import { expect, test } from "bun:test";
import {
  agentToolSchemas, dedupeToolSchemas, readOnlyToolSchemas,
} from "../../apps/server/src/domain/agent/schemas.ts";
import { isKnownTool } from "../../apps/server/src/domain/agent/registry.ts";
import { WRITE_TOOLS } from "../../apps/server/src/domain/agent/approvals.ts";

type Dict = Record<string, unknown>;

// 只由聊天主循环内部处理的工具：不在 registry 的 TOOLS 里，但确实可用
const INTERNAL = new Set(["finish", "skill_read", "skill_asset"]);

function names(list: Dict[]): string[] {
  return list.map((s) => {
    const fn = s["function"];
    return fn && typeof fn === "object" ? String((fn as Dict)["name"] ?? "") : "";
  }).filter(Boolean);
}

const CASES: Array<[string, Dict[]]> = [
  ["agent", agentToolSchemas({})],
  ["readonly", readOnlyToolSchemas({})],
];

for (const [label, list] of CASES) {
  test(`${label} schema 无重名且都能被注册表识别`, () => {
    const list4 = names(list);
    expect(new Set(list4).size).toBe(list4.length);
    const unknown = [...new Set(list4.filter((n) => !INTERNAL.has(n) && !isKnownTool(n)))];
    expect(unknown).toEqual([]);
    for (const schema of list) {
      const fn = schema["function"] as Dict;
      expect(typeof fn?.["name"]).toBe("string");
      expect(String(fn?.["description"] ?? "").trim().length > 0).toBe(true);
      const params = fn?.["parameters"] as Dict;
      expect(params?.["type"]).toBe("object");
    }
  });
}

test("写入审批集合里的工具都有对应 schema", () => {
  const known = new Set(names(agentToolSchemas({})));
  const missing = [...WRITE_TOOLS].filter((n) => !known.has(n));
  expect(missing).toEqual([]);
});

test("dedupe 保留第一份定义并跳过重复", () => {
  const a = { type: "function", function: { name: "dup_tool", description: "a", parameters: {} } };
  const b = { type: "function", function: { name: "dup_tool", description: "b", parameters: {} } };
  const c = { type: "function", function: { name: "other", description: "c", parameters: {} } };
  const out = dedupeToolSchemas([a, b, c]);
  expect(out.length).toBe(2);
  expect((out[0]["function"] as Dict)["description"]).toBe("a");
});

test("Agent 计划 / 验收总开关关闭时隐藏对应工具 schema", () => {
  const base = names(agentToolSchemas({}));
  expect(base).toContain("update_plan");
  expect(base).toContain("plan_patch");
  expect(base).toContain("acceptance");

  const noPlan = names(agentToolSchemas({ agent_plan_enabled: false }));
  expect(noPlan).not.toContain("update_plan");
  expect(noPlan).not.toContain("plan_patch");
  expect(noPlan).toContain("acceptance");

  const noAcceptance = names(agentToolSchemas({ agent_acceptance_enabled: false }));
  expect(noAcceptance).not.toContain("acceptance");
  expect(noAcceptance).toContain("update_plan");
  expect(noAcceptance).toContain("plan_patch");

  const neither = names(agentToolSchemas({
    agent_plan_enabled: false, agent_acceptance_enabled: false,
  }));
  expect(neither).not.toContain("update_plan");
  expect(neither).not.toContain("acceptance");
  expect(neither).toContain("finish");
});
