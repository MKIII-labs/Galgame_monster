/**
 * 使用时长接口冒烟：
 * 心跳累计 → /api/activity/stats 汇总 → CSV / JSON 导出；
 * 同时覆盖缺 session、非法状态两个 400 分支。
 *
 * 用法（仓库根目录）：bun run ts/tests/integration/activity-api.ts
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ROOT } from "../../packages/shared/src/paths.ts";

type Dict = Record<string, unknown>;

const TOKEN = "activity-api-token";
const dataDir = mkdtempSync(join(tmpdir(), "gm-activity-api-"));

const proc = Bun.spawn({
  cmd: [process.execPath, "apps/server/src/index.ts"],
  cwd: resolve(ROOT, "ts"),
  env: { ...process.env, GM_PORT: "0", GM_TOKEN: TOKEN, GM_DATA_DIR: dataDir },
  stdout: "pipe",
  stderr: "inherit",
});

async function waitPort(): Promise<number> {
  const reader = proc.stdout.getReader();
  const dec = new TextDecoder();
  let buf = "";
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    const chunk = await reader.read();
    if (chunk.done) break;
    buf += dec.decode(chunk.value, { stream: true });
    const m = /serving (\d+)/.exec(buf);
    if (m) {
      reader.releaseLock();
      return Number(m[1]);
    }
  }
  throw new Error(`server 未就绪：\n${buf}`);
}

const failures: string[] = [];
function check(name: string, cond: boolean, detail = ""): void {
  if (!cond) failures.push(`${name}${detail ? "：" + detail : ""}`);
}

async function post(base: string, path: string, body: Dict): Promise<Dict> {
  const res = await fetch(`${base}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Auth-Token": TOKEN },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  const data = await res.json() as Dict;
  data["__status"] = res.status;
  return data;
}

async function get(base: string, path: string): Promise<Dict> {
  const res = await fetch(`${base}${path}`, {
    headers: { "X-Auth-Token": TOKEN },
    signal: AbortSignal.timeout(30_000),
  });
  const data = await res.json() as Dict;
  data["__status"] = res.status;
  return data;
}

async function main(): Promise<void> {
  const port = await waitPort();
  const base = `http://127.0.0.1:${port}`;
  const session = "s_activity_api";
  const t0 = Date.now() - 60_000;

  const p1 = await post(base, "/api/activity/ping", {
    session, state: "active", category: "chat", ts: t0, seq: 1,
  });
  check("首次心跳只建基线", p1["__status"] === 200 && p1["counted"] === 0, JSON.stringify(p1));

  const p2 = await post(base, "/api/activity/ping", {
    session, state: "active", category: "chat", ts: t0 + 10_000, seq: 2,
  });
  check("10 秒心跳累加", p2["ok"] === true && Number(p2["counted"]) >= 9.9,
    JSON.stringify(p2));

  const p3 = await post(base, "/api/activity/ping", {
    session, state: "active", category: "code", ts: t0 + 20_000, seq: 3,
  });
  check("分类切换前一段仍记到原分类", Number(p3["counted"]) >= 9.9, JSON.stringify(p3));

  const p4 = await post(base, "/api/activity/ping", {
    session, state: "hidden", category: "code", ts: t0 + 28_000,
    stop_at: t0 + 25_000, seq: 4,
  });
  check("暂停按 stop_at 截止", Number(p4["counted"]) >= 4.9, JSON.stringify(p4));

  const all = await get(base, "/api/activity/stats?range=all");
  check("统计接口成功", all["__status"] === 200 && all["ok"] === true, JSON.stringify(all));
  const totals = (all["totals"] ?? {}) as Dict;
  check("累计约 25 秒", Number(totals["all"]) >= 24.5, JSON.stringify(totals));
  const cats = (all["categories"] ?? []) as Array<Dict>;
  const chat = cats.find((row) => row["key"] === "chat");
  const code = cats.find((row) => row["key"] === "code");
  check("分类时长：对话约 20 秒", Number(chat?.["seconds"] ?? 0) >= 19.9, JSON.stringify(cats));
  check("分类时长：切换前的区间仍记到原分类", Number(code?.["seconds"] ?? 0) >= 4.9,
    JSON.stringify(cats));

  const week = await get(base, "/api/activity/stats?range=week");
  const series = (week["series"] ?? {}) as Dict;
  check("本周趋势为 7 天", (series["points"] as unknown[] ?? []).length === 7,
    JSON.stringify(series));

  const csvRes = await fetch(`${base}/api/activity/export?range=all&format=csv`, {
    headers: { "X-Auth-Token": TOKEN },
  });
  const csv = await csvRes.text();
  check("CSV 导出成功", csvRes.status === 200
    && (csvRes.headers.get("content-type") ?? "").includes("text/csv"), csvRes.status + "");
  check("CSV 含中文表头与分类", csv.includes("日期,小时,分类,秒数,分钟")
    && csv.includes("写代码"), csv.slice(0, 120));

  const jsonRes = await fetch(`${base}/api/activity/export?range=all&format=json`, {
    headers: { "X-Auth-Token": TOKEN },
  });
  const exported = await jsonRes.json() as Dict;
  check("JSON 导出含明细", jsonRes.status === 200
    && Array.isArray(exported["rows"]) && (exported["rows"] as unknown[]).length > 0,
    JSON.stringify(exported).slice(0, 160));

  const missing = await post(base, "/api/activity/ping", { state: "active" });
  check("缺 session 返回 400", missing["__status"] === 400, JSON.stringify(missing));

  const badState = await post(base, "/api/activity/ping", { session, state: "nope" });
  check("非法状态返回 400", badState["__status"] === 400, JSON.stringify(badState));
}

try {
  await main();
} finally {
  try { proc.kill(); } catch { /* ignore */ }
  try { rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
  catch { /* ignore */ }
}

if (failures.length) {
  for (const failure of failures) console.error("FAIL " + failure);
  console.log(`0 pass / ${failures.length} fail`);
  process.exit(1);
}
console.log("12 pass / 0 fail");
