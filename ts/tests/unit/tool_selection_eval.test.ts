/**
 * 工具选择评估集（审计项 B5）：数据集完整性 + 工具描述重叠 lint。
 *
 * 数据集覆盖易混工具（read_file / read_files / search_code / search_files /
 * explore / delegate / image_compare / geometry_compare 等），
 * 描述重叠用 token Jaccard 监控：语义相近的工具描述不该越来越像。
 */
import { expect, test } from "bun:test";
import casesFixture from "../fixtures/tool_selection_cases.json";
import { agentToolSchemas } from "../../apps/server/src/domain/agent/schemas.ts";
import {
  buildToolIndex,
  descriptionOverlaps,
  parseCases,
  type ToolSelectionCase,
} from "../../tools/tool_selection_eval.ts";

type Dict = Record<string, unknown>;

/** 描述 Jaccard 阈值：超过即视为高风险重叠。 */
const OVERLAP_THRESHOLD = 0.82;

/**
 * 允许的高重叠工具对：生命周期 / 正反动作本来就是同一套词，
 * 靠动词区分（undo/redo、status/result/cancel）。新增例外必须在这里显式登记。
 */
const ALLOWED_OVERLAPS: Array<[string, string]> = [
  ["undo_step", "redo_step"],
  ["update_plan", "plan_patch"],
  ["explore_status", "explore_result"],
  ["explore_status", "explore_cancel"],
  ["explore_result", "explore_cancel"],
  ["explore_cancel", "explore_followup"],
  ["workflow_resume", "workflow_cancel"],
  ["workflow_status", "workflow_resume"],
  ["workflow_status", "workflow_cancel"],
];

function overlapKey(a: string, b: string): string {
  return [a, b].sort().join("~");
}

function schemaNames(): Set<string> {
  const names = new Set<string>();
  for (const schema of agentToolSchemas({}) as Dict[]) {
    const fn = schema["function"];
    if (!fn || typeof fn !== "object") continue;
    const name = String((fn as Dict)["name"] ?? "").trim();
    if (name) names.add(name);
  }
  return names;
}

test("工具选择数据集：结构完整、工具名都在 schema 里、task 不重复", () => {
  const cases: ToolSelectionCase[] = parseCases(casesFixture);
  expect(cases.length).toBeGreaterThanOrEqual(25);
  expect(cases.length).toBeLessThanOrEqual(40);

  const known = schemaNames();
  const tasks = new Set<string>();
  for (const item of cases) {
    expect(item.task.trim().length).toBeGreaterThan(0);
    expect(Array.isArray(item.expect)).toBe(true);
    expect(item.expect.length).toBeGreaterThan(0);
    for (const name of [...item.expect, ...item.forbid]) {
      expect(known.has(name)).toBe(true);
    }
    const key = item.task.trim();
    expect(tasks.has(key)).toBe(false);
    tasks.add(key);
  }
});

test("工具描述重叠 lint：Jaccard 超过阈值且不在允许列表就失败", () => {
  const index = buildToolIndex(agentToolSchemas({}) as Dict[]);
  const allowed = new Set(ALLOWED_OVERLAPS.map(([a, b]) => overlapKey(a, b)));

  // 允许列表本身要指向真实工具，避免改名后静默失效
  const known = new Set(index.docs.map((doc) => doc.name));
  for (const [a, b] of ALLOWED_OVERLAPS) {
    expect(known.has(a)).toBe(true);
    expect(known.has(b)).toBe(true);
  }

  const risky = descriptionOverlaps(index, OVERLAP_THRESHOLD)
    .filter((pair) => !allowed.has(overlapKey(pair.a, pair.b)))
    .map((pair) => `${pair.a} ~ ${pair.b} = ${pair.score.toFixed(3)}`);
  expect(risky).toEqual([]);
});
