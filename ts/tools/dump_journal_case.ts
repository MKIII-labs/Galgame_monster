/** 工具执行日志 parity 的 TS 侧执行器。 */
import * as journal from "../apps/server/src/domain/toolJournal.ts";

type Dict = Record<string, unknown>;

const c = JSON.parse(process.env.JOURNAL_CASE ?? "{}") as Dict;
const out: unknown[] = [];
for (const step of (Array.isArray(c["steps"]) ? (c["steps"] as Dict[]) : [])) {
  const op = step["op"];
  const sid = step["sid"] || "s_j";
  if (op === "intent") {
    out.push(journal.intent(sid, step["call_id"], step["tool"], step["args"]));
  } else if (op === "outcome") {
    journal.outcome(sid, step["call_id"], step["ok"] ?? true,
      String(step["error"] ?? ""), Number(step["result_chars"] ?? 0));
    out.push(null);
  } else if (op === "load") {
    out.push(journal.load(sid));
  } else if (op === "pending") {
    out.push(journal.pending(sid, undefined, step["side_effect_only"] !== false));
  } else if (op === "pending_text") {
    out.push(journal.pendingText(sid));
  } else {
    out.push({ error: `unknown op ${String(op)}` });
  }
}
process.stdout.write("###RESULT###" + JSON.stringify(out));
