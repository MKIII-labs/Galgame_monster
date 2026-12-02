/** 用量聚合 parity 的 TS 侧执行器。 */
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

type Dict = Record<string, unknown>;

// 先写流水，再动态 import（DATA_DIR 已由父进程设置）
const c = JSON.parse(process.env.USAGE_CASE ?? "{}") as Dict;
const { USAGE_FILE } = await import("../packages/shared/src/index.ts");
const { aggregateUsage, todayTotal } = await import("../apps/server/src/domain/usage.ts");

mkdirSync(dirname(USAGE_FILE), { recursive: true });
writeFileSync(USAGE_FILE, "", "utf8");
for (const row of (Array.isArray(c["rows"]) ? c["rows"] : [])) {
  appendFileSync(USAGE_FILE, JSON.stringify(row) + "\n", "utf8");
}
const out = {
  agg: aggregateUsage(String(c["mode"] ?? "day"), Number(c["span"] ?? 30), Number(c["call_limit"] ?? 200)),
  today: todayTotal(),
};
process.stdout.write("###RESULT###" + JSON.stringify(out));
