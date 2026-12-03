/** acceptance(action="run")：异步 runner 能接通扩展工具，命令类仍留人工。 */
import { expect, test } from "bun:test";
import { acceptanceHandle } from "../../apps/server/src/domain/agent/acceptance.ts";

type Dict = Record<string, unknown>;

test("run：异步 runner 执行检查工具，run_command 留人工", async () => {
  const s: Dict = {
    acceptance: {
      criteria: [
        {
          id: "a1", text: "类型检查通过",
          check: { tool: "check_code", args: { path: "." } },
          expect: { contains: "通过" }, status: "pending",
        },
        {
          id: "a2", text: "命令验证",
          check: { tool: "run_command", args: { command: "pytest" } },
          expect: {}, status: "pending",
        },
      ],
    },
  };
  const seen: string[] = [];
  const [text, changed] = await acceptanceHandle(s, { action: "run" }, {
    sandbox: "C:/tmp", agentOn: true, scope: "",
    runTool: async (tool) => {
      seen.push(tool);
      return "✅ 通过";
    },
  });
  const criteria = ((s["acceptance"] as Dict)["criteria"] as Dict[]);
  expect(changed).toBe(true);
  expect(seen).toEqual(["check_code"]);
  expect(criteria[0]["status"]).toBe("passed");
  expect(criteria[1]["status"]).toBe("manual");
  expect(text).toContain("a1");
});

test("run：runner 返回 null 时明确失败，不假装通过", async () => {
  const s: Dict = {
    acceptance: {
      criteria: [{
        id: "a1", text: "视觉检查",
        check: { tool: "visual_check", args: {} },
        expect: {}, status: "pending",
      }],
    },
  };
  await acceptanceHandle(s, { action: "run" }, {
    sandbox: "C:/tmp", agentOn: true, scope: "",
    runTool: async () => null,
  });
  const c = ((s["acceptance"] as Dict)["criteria"] as Dict[])[0];
  expect(c["status"]).toBe("failed");
  expect(String(c["evidence"])).toContain("工具不可用");
});
