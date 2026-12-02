/** 轨迹 parity 的 TS 侧执行器（与 dump_traj_case.py 使用同一套脚本）。 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import {
  assistant, build, cellDetail, compact, context, header, iterEvents, newTurn,
  pathOf, review, search, stepEnd, stepStart, todo, tool, toolDetail, turnEnd, turnIndex, user,
} from "../apps/server/src/domain/trajectory.ts";

type Dict = Record<string, unknown>;
type Ev = { v: number; seq: string; ts: number; type: string; data: Dict };

const SID = "s_parity";
const READ_SID = "s_parity_read";

const SYS1 = "# 规则\n不要编造。\n## 工具\n可用 read_file。\n【时间】2026-11-29";
const SYS2 = SYS1 + "\n## 新增\n改了一段";
const TOOLS = [
  { type: "function", function: { name: "read_file" } },
  { type: "function", function: { name: "write_file" } },
];

function writerCase(): void {
  const t1 = newTurn(SID);
  header(SID, t1, 0, { model: "m1", provider: "p1", system: SYS1, tools: TOOLS });
  user(SID, t1, "帮我读 a.txt", { kind: "human" });
  context(SID, t1, "memory", "记住：用户喜欢简洁", "长期记忆");
  stepStart(SID, t1, 1);
  assistant(SID, t1, 1, "好的，先读文件", "先看看内容", {
    prompt_tokens: 100, completion_tokens: 20, reasoning_tokens: 5,
    prompt_tokens_details: { cached_tokens: 40 },
  }, { start: 1000.0, first: 1000.5, end: 1002.0, first_ms: 500 });
  tool(SID, t1, 1, {
    tool: "read_file", args: { path: "a.txt" }, result: "文件内容",
    ok: true, trace_id: "t1", ms: 12, write: false,
  });
  todo(SID, t1, {
    revision: 2,
    steps: [{ text: "读", status: "done" }, { text: "写", status: "pending" }],
  });
  review(SID, t1, { verdict: "pass" });
  compact(SID, t1, 12, 5, 300);
  header(SID, t1, 1, { model: "m1", provider: "p1", system: SYS2, tools: TOOLS });
  stepEnd(SID, t1, 1);
  turnEnd(SID, t1, "completed");

  const t2 = newTurn(SID);
  user(SID, t2, "第二个问题", { kind: "human" });
  stepStart(SID, t2, 1);
  tool(SID, t2, 1, {
    tool: "write_file", args: { path: "b.txt" }, result: "错误：没有权限",
    ok: false, trace_id: "t2", ms: 3, write: true, error: "没有权限",
  });
  assistant(SID, t2, 1, "失败了", "", { prompt_tokens: 50, completion_tokens: 5 });
  turnEnd(SID, t2, "error");
}

function normalize(events: Ev[]): Ev[] {
  return events.map((ev, i) => ({
    ...ev, seq: String((i + 1) * 1000), ts: 1000 + i,
  }));
}

function findCell(view: Dict, pred: (c: Dict) => boolean): Dict {
  for (const t of (view["turns"] as Dict[]) ?? []) {
    for (const g of (t["groups"] as Dict[]) ?? []) {
      for (const c of (g["cells"] as Dict[]) ?? []) {
        if (pred(c)) return c;
      }
    }
  }
  return {};
}

function main(): void {
  const mode = process.env.TRAJ_MODE ?? "writer";
  writerCase();
  const events = normalize(iterEvents(SID) as unknown as Ev[]);
  if (mode === "writer") {
    process.stdout.write("###RESULT###" + JSON.stringify({ events }));
    return;
  }

  const path = pathOf(READ_SID);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, events.map((ev) => JSON.stringify(ev)).join("\n") + "\n", "utf8");

  const view = build(READ_SID, undefined, 8);
  const searchA = search(READ_SID, "a.txt");
  delete searchA["rev"];
  const searchErr = search(READ_SID, "", undefined, "", true);
  delete searchErr["rev"];
  const sysCell = findCell(view, (c) => c["kind"] === "system");
  const partCell = findCell(view, (c) => c["kind"] === "context" && Boolean(c["seg"]));
  const toolCell = findCell(view, (c) => c["kind"] === "tool" && Boolean(c["callId"]));
  const res = {
    build: view,
    turns: turnIndex(READ_SID),
    search: searchA,
    search_err: searchErr,
    cell_sys: cellDetail(READ_SID, sysCell["refs"] ?? {}, "system"),
    cell_part: cellDetail(READ_SID, partCell["refs"] ?? {}, "context", partCell["seg"]),
    cell_tool: cellDetail(
      READ_SID, toolCell["refs"] ?? {}, "tool", undefined,
      toolCell["schemaRef"] ?? 0, String(toolCell["toolName"] ?? ""),
    ),
    tool_detail: toolDetail(READ_SID, "", String(toolCell["callId"] ?? "")),
  };
  process.stdout.write("###RESULT###" + JSON.stringify(res));
}

main();
