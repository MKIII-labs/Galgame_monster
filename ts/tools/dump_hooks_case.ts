/** 生命周期钩子 parity/集成用的 TS 侧执行器（GM_DATA_DIR 由父进程隔离）。 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CONFIG_FILE } from "../packages/shared/src/index.ts";
import * as hooks from "../apps/server/src/domain/hooks.ts";

type Dict = Record<string, unknown>;

const c = JSON.parse(process.env.HOOKS_CASE ?? "{}") as Dict;
mkdirSync(String(c["dir"] ?? "."), { recursive: true });
writeFileSync(CONFIG_FILE, JSON.stringify(c["config"] ?? {}, null, 2), "utf8");
hooks.clearCache();

const out: Dict = {
  enabled: hooks.enabled(),
  prompt: await hooks.promptContext("hello", "s1"),
  before: await hooks.beforeTool("write_file", { path: "a.txt" }, String(c["dir"] ?? ""), "s1"),
  after: await hooks.afterTool("write_file", { path: "a.txt" }, true, "ok", String(c["dir"] ?? ""), "s1"),
  session: await hooks.sessionStart("s1", String(c["dir"] ?? "")),
  stop: await hooks.stopHook("s1", String(c["dir"] ?? "")),
};
out["exists"] = Boolean(join(String(c["dir"] ?? "."), "hook.js"));
process.stdout.write("###RESULT###" + JSON.stringify(out));
