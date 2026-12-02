/** 任务台账 parity 的 TS 侧执行器。 */
import { text as ledgerText } from "../apps/server/src/domain/taskState.ts";

type Dict = Record<string, unknown>;

const c = JSON.parse(process.env.TASK_CASE ?? "{}") as Dict;
const s = (c["session"] ?? {}) as Dict;
const maxChars = c["max_chars"];
const out = maxChars === null || maxChars === undefined
  ? ledgerText(s)
  : ledgerText(s, Number(maxChars));
process.stdout.write("###RESULT###" + JSON.stringify({ text: out, session: s }));
