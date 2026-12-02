/** 断点摘要 parity 的 TS 侧执行器。 */
import { resumeBrief } from "../apps/server/src/api/chat.ts";

type Dict = Record<string, unknown>;

const c = JSON.parse(process.env.RESUME_CASE ?? "{}") as Dict;
process.stdout.write("###RESULT###" + JSON.stringify(resumeBrief((c["msg"] as Dict) ?? {})));
