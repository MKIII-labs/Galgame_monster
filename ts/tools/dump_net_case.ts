/** 网络白名单 / download_file 错误路径 parity 的 TS 侧执行器。 */
import { writeFileSync } from "node:fs";
import { CONFIG_FILE } from "../packages/shared/src/index.ts";
import { allowlist, checkHost, checkUrl } from "../apps/server/src/domain/agent/netPolicy.ts";
import { downloadFile } from "../apps/server/src/domain/agent/toolsWeb.ts";

type Dict = Record<string, unknown>;

const c = JSON.parse(process.env.NET_CASE ?? "{}") as Dict;
if ("config" in c) {
  writeFileSync(CONFIG_FILE, JSON.stringify(c["config"], null, 2), "utf8");
}
const out: unknown[] = [];
for (const step of (Array.isArray(c["steps"]) ? (c["steps"] as Dict[]) : [])) {
  const op = step["op"];
  if (op === "allowlist") {
    out.push(allowlist());
  } else if (op === "host") {
    out.push(checkHost(step["value"] || ""));
  } else if (op === "url") {
    out.push(checkUrl(step["value"] || ""));
  } else if (op === "download") {
    const res = await downloadFile(step["sandbox"] || "", step["args"] || {});
    out.push([res.text, Boolean(res.undo)]);
  } else {
    out.push({ error: `unknown op ${String(op)}` });
  }
}
process.stdout.write("###RESULT###" + JSON.stringify(out));
