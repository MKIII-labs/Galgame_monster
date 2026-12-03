/** 验收契约 parity 的 TS 侧执行器（与 dump_accept_case.py 对偶）。 */
import {
  acceptanceCriteria, acceptanceExpect, acceptanceHandle, acceptanceNormCriterion,
  acceptanceScope, acceptanceStatusText, normTool, planAcceptGaps, planAcceptHint,
  planDoneMilestones, planFingerprint,
} from "../apps/server/src/domain/agent/acceptance.ts";

type Dict = Record<string, unknown>;

const c = JSON.parse(process.env.ACCEPT_CASE ?? "{}") as Dict;
const s = (c["session"] ?? {}) as Dict;
const out: unknown[] = [];

for (const step of (Array.isArray(c["steps"]) ? (c["steps"] as Dict[]) : [])) {
  const op = step["op"];
  const args = (step["args"] as Dict) ?? {};
  try {
    if (op === "handle") {
      out.push(await acceptanceHandle(s, args, {
        sandbox: "", agentOn: false, scope: (step["scope"] as string) ?? "",
      }));
    } else if (op === "norm_tool") {
      out.push(normTool(args["tool"]));
    } else if (op === "norm_criterion") {
      out.push([...acceptanceNormCriterion(args["c"], Number(args["i"] || 1))]);
    } else if (op === "expect") {
      out.push([...acceptanceExpect(args["exp"] ?? {}, args["text"] ?? "")]);
    } else if (op === "status") {
      out.push(acceptanceStatusText(s));
    } else if (op === "criteria") {
      out.push(acceptanceCriteria(s, (step["scope"] as string) ?? null));
    } else if (op === "scope") {
      out.push(acceptanceScope(args["plan"]));
    } else if (op === "fingerprint") {
      out.push(planFingerprint(args["plan"]));
    } else if (op === "done_ms") {
      out.push(planDoneMilestones(args["plan"]));
    } else if (op === "gaps") {
      out.push(planAcceptGaps(args["plan"] ?? {}, (args["criteria"] as Dict[]) ?? []));
    } else if (op === "hint") {
      out.push(planAcceptHint((args["gaps"] as Array<[string, string, string]>) ?? []));
    } else {
      out.push({ error: `unknown op ${String(op)}` });
    }
  } catch (e) {
    out.push({ error: (e as Error).message });
  }
}
process.stdout.write("###RESULT###" + JSON.stringify({ out, session: s }));
